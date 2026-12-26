-- ════════════════════════════════════════════════════════════════
-- Panel biura: stan, włączenie i wyłączenie flag `biuroEnabled`
-- i `pytaniaKlientaEnabled` (Z-160). Woła go scripts/ops/panel-biura.sh,
-- które dopisuje na początku zmienne psql:
--   zapis    0|1   1: zmiana obu flag w jednej transakcji, 0: tylko odczyt
--   cel      true|false   wartość obu flag po zmianie
--   warunki  0|1   1: sprawdź, czego brakuje do włączenia
--   firmy    0|1   1: wypisz firmy, na które operator ma spojrzeć
--   migracje 'NNNNN NNNNN …'   migracje z repo; puste: listy nie udało się odczytać
-- Runbook: docs/runbooks/panel-biura.md. Test na bazie: tests/rls-panel-biura-skrypt.test.ts.
--
-- Ostatnia linia to `@@wynik:…`. Bez niej skrypt wie, że odpowiedź się urwała.
-- Wydruk ma tylko liczby i id firm, bez nazw i NIP-ów.
-- ════════════════════════════════════════════════════════════════

\if :zapis
BEGIN;
\else
BEGIN READ ONLY;
\endif
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';

\if :zapis
-- Do końca transakcji nikt nie zmieni flag, na których opiera się decyzja.
SELECT count(*) AS zablokowane FROM (
  SELECT flag FROM public.global_feature_flags
   WHERE flag IN ('biuroEnabled', 'killFloAgent', 'pytaniaKlientaEnabled') ORDER BY flag FOR UPDATE
) AS z \gset
\endif

-- Brak wiersza znaczy „wyłączona”, tak samo jak w getGlobalFlagForExecution.
SELECT coalesce(bool_or(enabled) FILTER (WHERE flag = 'biuroEnabled'), false) AS biuro,
       coalesce(bool_or(enabled) FILTER (WHERE flag = 'pytaniaKlientaEnabled'), false) AS pytania,
       coalesce(bool_or(enabled) FILTER (WHERE flag = 'killFloAgent'), false) AS agent_stoi,
       count(*) FILTER (WHERE flag = 'biuroEnabled') = 1 AS jest_biuro,
       count(*) FILTER (WHERE flag = 'pytaniaKlientaEnabled') = 1 AS jest_pytania
  FROM public.global_feature_flags \gset

-- ─── Czego brakuje do włączenia ─────────────────────────────────
\set brak_migracji ''
\set sa_migracje true
\set gotowe true
\if :warunki
SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS sa_migracje \gset
\if :sa_migracje
SELECT coalesce(string_agg(m, ', ' ORDER BY m), '') AS brak_migracji
  FROM regexp_split_to_table(:'migracje', ' ') AS m
 WHERE m <> '' AND NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations AS s WHERE s.version = m) \gset
\endif
SELECT :'migracje' <> '' AND :'sa_migracje'::boolean AND :'brak_migracji' = ''
       AND :'jest_biuro'::boolean AND :'jest_pytania'::boolean AND NOT :'agent_stoi'::boolean AS gotowe \gset
\endif

-- ─── Zmiana ─────────────────────────────────────────────────────
SELECT :'biuro'::boolean = :'cel'::boolean AND :'pytania'::boolean = :'cel'::boolean AS bez_zmian \gset
\set wynik odmowa
\if :zapis
\if :bez_zmian
\set wynik bez-zmian
\elif :gotowe
WITH przed AS (
  SELECT flag, enabled FROM public.global_feature_flags WHERE flag IN ('biuroEnabled', 'pytaniaKlientaEnabled')
), zmiana AS (
  UPDATE public.global_feature_flags
     SET enabled = :'cel'::boolean, updated_at = now(), updated_by = 'operator: panel-biura.sh',
         note = 'Panel biura i pytania do klienta (Z-160): '
                || CASE WHEN :'cel'::boolean THEN 'włączone' ELSE 'wyłączone' END || ' razem skryptem panel-biura.sh.'
   WHERE flag IN ('biuroEnabled', 'pytaniaKlientaEnabled')
)
INSERT INTO public.audit_logs (action, entity_type, metadata)
SELECT 'ops.biuro.flags_changed', 'global_feature_flag',
       jsonb_build_object('wlaczone', :'cel'::boolean, 'poprzednio', jsonb_object_agg(flag, enabled), 'source', 'panel-biura.sh')
  FROM przed;
\set wynik zapisane
\endif
\endif

-- ─── Wydruk ─────────────────────────────────────────────────────
SELECT CASE count(*) FILTER (WHERE enabled)
         WHEN 2 THEN 'Panel biura i pytania do klienta: włączone'
         WHEN 0 THEN 'Panel biura i pytania do klienta: wyłączone'
         ELSE 'Panel biura i pytania do klienta: włączone niepełnie (jedna flaga z dwóch). Wyrównuje to wlacz --tak albo wylacz --tak.'
       END
  FROM public.global_feature_flags WHERE flag IN ('biuroEnabled', 'pytaniaKlientaEnabled');
SELECT '  ' || f.flag || ': '
       || CASE WHEN g.flag IS NULL THEN 'brak wiersza, czyli wyłączona'
               ELSE CASE WHEN g.enabled THEN 'włączona' ELSE 'wyłączona' END
                    || ' | zmiana ' || coalesce(to_char(g.updated_at AT TIME ZONE 'Europe/Warsaw', 'YYYY-MM-DD HH24:MI'), '-')
                    || ' | ' || coalesce(g.updated_by, 'nie wiadomo kto')
                    || ' | ' || regexp_replace(coalesce(g.note, 'bez notatki'), '\s+', ' ', 'g')
          END
  FROM (VALUES (1, 'biuroEnabled'), (2, 'pytaniaKlientaEnabled'), (3, 'killFloAgent')) AS f(lp, flag)
  LEFT JOIN public.global_feature_flags AS g ON g.flag = f.flag
 ORDER BY f.lp;

\if :warunki
\if :gotowe
\echo 'Do włączenia niczego nie brakuje.'
\else
\echo 'Do włączenia brakuje:'
SELECT '  - ' || p.powod
  FROM (VALUES
    (1, :'migracje' = '', 'Nie udało się odczytać listy migracji z repo, więc nie wiadomo, czy baza ma wszystkie.'),
    (2, NOT :'sa_migracje'::boolean, 'Baza nie ma spisu wgranych migracji.'),
    (3, :'brak_migracji' <> '', 'W bazie brakuje migracji z repo: ' || :'brak_migracji'
        || '. Na produkcji wgrywa je nocne wdrożenie, na lokalnej bazie pnpm db:local.'),
    (4, NOT :'jest_biuro'::boolean, 'Nie ma wiersza flagi biuroEnabled. Zakłada go migracja 00243.'),
    (5, NOT :'jest_pytania'::boolean, 'Nie ma wiersza flagi pytaniaKlientaEnabled. Zakłada go migracja 00276.'),
    (6, :'agent_stoi'::boolean, 'Włączona jest flaga killFloAgent, więc pytania do klienta by nie powstały (docs/runbooks/flo-incident.md).')
  ) AS p(lp, jest, powod)
 WHERE p.jest ORDER BY p.lp;
\endif
\endif

\if :firmy
\echo
SELECT to_regprocedure('public.biuro_firmy_z_odbiorca(uuid[])') IS NOT NULL AS sa_firmy \gset
\if :sa_firmy
\echo 'Firmy klientów biur (bez biur demo i firm usuniętych). Nie wstrzymują włączenia:'
WITH firmy AS (
  SELECT k.tenant_id AS id
    FROM public.biuro_klienci AS k
    JOIN public.biura AS b ON b.id = k.biuro_id
    JOIN public.tenants AS t ON t.id = k.tenant_id
   WHERE NOT b.demo AND t.deleted_at IS NULL
), pytania AS (
  -- Pięć rodzajów z RODZAJE_PYTAN_DO_KLIENTA; stany jak w stanPytan (lib/admin/biuro-pytania.ts).
  SELECT f.id, count(p.kind) AS wpisy, count(*) FILTER (WHERE p.enabled) AS wlaczone
    FROM firmy AS f
    LEFT JOIN public.flo_kind_flags AS p
      ON p.tenant_id = f.id
     AND p.kind IN ('expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle')
   GROUP BY f.id
), uwagi AS (
  SELECT 2 AS lp, f.id, '' AS dopisek FROM firmy AS f
   WHERE f.id NOT IN (SELECT public.biuro_firmy_z_odbiorca(ARRAY(SELECT id FROM firmy)))
  UNION ALL
  SELECT 3, p.id, CASE WHEN p.wpisy = 0 THEN ' (nieustawione)'
                       WHEN p.wpisy = 5 AND p.wlaczone = 0 THEN ' (wyłączone)'
                       ELSE ' (ustawione częściowo)' END
    FROM pytania AS p WHERE p.wlaczone < 5
  UNION ALL
  SELECT 4, f.id, '' FROM firmy AS f
    JOIN public.tenant_feature_flags AS m ON m.tenant_id = f.id AND m.ksiegowosc_enabled
), tytuly(lp, tytul) AS (VALUES
  (2, 'po stronie klienta nikt nie ma konta'),
  (3, 'pytania do klienta nie są włączone'),
  (4, 'włączony moduł składek (osobna decyzja przy każdej firmie, skrypt go nie zmienia)')
)
SELECT w.linia
  FROM (
    SELECT 1 AS lp, '' AS id, '  wszystkie: ' || count(*) AS linia FROM firmy
    UNION ALL
    SELECT t.lp, '', '  ' || t.tytul || ': ' || count(u.id) FROM tytuly AS t LEFT JOIN uwagi AS u ON u.lp = t.lp GROUP BY t.lp, t.tytul
    UNION ALL
    SELECT u.lp, u.id::text, '    ' || u.id || u.dopisek FROM uwagi AS u
  ) AS w
 ORDER BY w.lp, w.id;
\else
\echo 'Firm klientów biur nie sprawdzam: w bazie nie ma jeszcze funkcji z migracji 00273.'
\endif
\endif

\if :zapis
COMMIT;
\else
ROLLBACK;
SELECT CASE WHEN :'bez_zmian'::boolean THEN 'bez-zmian' WHEN :'gotowe'::boolean THEN 'gotowe' ELSE 'odmowa' END AS wynik \gset
\endif
\echo @@wynik::wynik
