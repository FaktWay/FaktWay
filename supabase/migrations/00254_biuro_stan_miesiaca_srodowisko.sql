-- ═══════════════════════════════════════════════════════════════
-- 00254: stan miesiąca klientów biura, poprawione liczby (zadanie Z-060).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Zmienia tylko funkcję biuro_stan_miesiaca
-- z 00244, bez tabel i danych. Wersję z jednym argumentem usuwa od razu: między
-- wgraniem a wdrożeniem panel biura pokaże błąd odczytu, co jest dopuszczalne,
-- bo flaga biuroEnabled jest wyłączona, a jej włączenie czeka w planie na to
-- zadanie. Przy włączonej fladze starą wersję
-- usunęłaby osobna migracja po wdrożeniu.
--
-- Co się zmienia wobec 00244:
--   1. p_ksef_environment (jak w 00185, bez wartości domyślnej): sprzedaż
--      i potwierdzenie KSeF liczą się tylko w tym środowisku, koszty w każdym.
--   2. Dokument jest jeden. Koszt, o który biuro pyta klienta, nie jest zarazem
--      kosztem do opisania, a kopia połączona z kosztem z KSeF (00215) nie jest
--      ani kosztem do opisania, ani powodem pytania expense.review.
--   3. Pytanie należy do dokładnie jednego miesiąca: daty wystawienia kosztu
--      z expenseId, potem pola month, a bez nich utworzenia karty w Polsce.
--   4. Otwarte pytania z wcześniejszych miesięcy są osobno: starsze_pytania
--      i najstarszy_miesiac_pytan.
--   5. Firma po ksef_certificate_expiry nie jest podłączona; granica ta sama co
--      w statusKsef (lib/dashboard/moi-klienci.ts). Datę oddaje
--      ksef_certyfikat_wygasl_o. Tak samo jak tam potrzebne są dane
--      dostępowe (has_ksef_credentials). Jedyny wyjątek to klienci biura
--      pokazowego (biura.demo): Z-026 celowo nie daje im danych, żeby zadania
--      w tle ich nie ruszały, a mają być podłączeni.
--   Wersji z jednym argumentem nie woła żadna inna funkcja w bazie ani kod
--   (pilnuje tego tests/unit/biuro-miesiac-migracja.test.ts).
-- ═══════════════════════════════════════════════════════════════

DROP FUNCTION IF EXISTS public.biuro_stan_miesiaca(DATE);

CREATE OR REPLACE FUNCTION public.biuro_stan_miesiaca(p_miesiac DATE, p_ksef_environment TEXT)
RETURNS TABLE (
  tenant_id UUID,
  nazwa TEXT,
  nip TEXT,
  rodzaj TEXT,
  pytania_otwarte BIGINT,
  najstarsze_pytanie_o TIMESTAMPTZ,
  starsze_pytania BIGINT,
  najstarszy_miesiac_pytan DATE,
  koszty_do_opisania BIGINT,
  dokumenty BIGINT,
  ksef_podlaczony BOOLEAN,
  ksef_certyfikat_wygasl_o TIMESTAMPTZ,
  dokumenty_komplet_o TIMESTAMPTZ,
  dokumenty_komplet_kto UUID,
  sprawdzone_wyjatki TEXT[],
  zatwierdzono_o TIMESTAMPTZ,
  zatwierdzil UUID,
  kwoty_wyslano_o TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_koniec DATE := (p_miesiac + INTERVAL '1 month')::date;
BEGIN
  -- IS DISTINCT FROM łapie też NULL i 'infinity' (dzień to wtedy NULL).
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'invalid_month' USING ERRCODE = '22023';
  END IF;
  IF p_ksef_environment IS NULL OR p_ksef_environment NOT IN ('test', 'demo', 'production') THEN
    RAISE EXCEPTION 'invalid_ksef_environment' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH firmy AS MATERIALIZED (
    SELECT f.tenant_id, f.rodzaj FROM public.moi_klienci_biura() AS f
  ),
  -- Każde otwarte pytanie do klienta raz: jego koszt (jeśli istnieje) i miesiąc.
  pytania AS MATERIALIZED (
    SELECT q.tenant_id,
           q.created_at,
           e.id AS koszt_id,
           -- CASE, bo zły ładunek nie może zatrzymać całej listy.
           CASE
             -- Koszt zawsze ma datę: expenses.issue_date jest NOT NULL (00034).
             WHEN e.issue_date IS NOT NULL THEN date_trunc('month', e.issue_date::timestamp)::date
             WHEN q.payload ->> 'month' ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$' THEN ((q.payload ->> 'month') || '-01')::date
             ELSE date_trunc('month', q.created_at AT TIME ZONE 'Europe/Warsaw')::date
           END AS miesiac
      FROM public.flo_proposals AS q
      JOIN firmy AS f ON f.tenant_id = q.tenant_id
      LEFT JOIN public.expenses AS e
        ON e.tenant_id = q.tenant_id
       AND e.id = CASE
             WHEN q.payload ->> 'expenseId'
                  ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN (q.payload ->> 'expenseId')::uuid
           END
     WHERE q.status = 'open'
       AND q.expires_at > now()
       AND q.kind IN (
         'expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle'
       )
       -- Koszt z KSeF opisuje biuro, a karta bez kosztu to nie pytanie o koszt
       -- (expenses.source jest NOT NULL, więc NULL znaczy tu tylko brak kosztu).
       AND (q.kind <> 'expense.review' OR (
         e.source <> 'ksef_inbox'
         AND e.ksef_invoice_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM public.expense_ksef_copies AS c
            WHERE c.tenant_id = e.tenant_id AND c.copy_expense_id = e.id AND c.status = 'linked'
         )
       ))
  ),
  pytania_firm AS (
    SELECT p.tenant_id,
           count(*) FILTER (WHERE p.miesiac = p_miesiac) AS liczba,
           min(p.created_at) FILTER (WHERE p.miesiac = p_miesiac) AS najstarsze,
           count(*) FILTER (WHERE p.miesiac < p_miesiac) AS starsze,
           min(p.miesiac) FILTER (WHERE p.miesiac < p_miesiac) AS najstarszy_miesiac
      FROM pytania AS p
     GROUP BY p.tenant_id
  ),
  koszty AS (
    SELECT e.tenant_id,
           count(*) FILTER (
             WHERE e.is_reviewed = false
               AND e.id NOT IN (SELECT p.koszt_id FROM pytania AS p WHERE p.koszt_id IS NOT NULL)
           ) AS do_opisania,
           count(*) AS liczba
      FROM public.expenses AS e
      JOIN firmy AS f ON f.tenant_id = e.tenant_id
     WHERE e.issue_date >= p_miesiac AND e.issue_date < v_koniec
       -- Połączona kopia to ten sam dokument co koszt z KSeF.
       AND NOT EXISTS (
         SELECT 1 FROM public.expense_ksef_copies AS c
          WHERE c.tenant_id = e.tenant_id AND c.copy_expense_id = e.id AND c.status = 'linked'
       )
     GROUP BY e.tenant_id
  ),
  sprzedaz AS (
    SELECT i.tenant_id, count(*) AS liczba
      FROM public.invoices AS i
      JOIN firmy AS f ON f.tenant_id = i.tenant_id
     WHERE i.direction = 'outgoing'
       AND i.ksef_status = 'accepted'
       -- Bez środowiska (dokument sprzed 00117) nie wiadomo, czy to nie próba: jak w 00185.
       AND i.ksef_environment = p_ksef_environment
       AND i.issue_date >= p_miesiac AND i.issue_date < v_koniec
     GROUP BY i.tenant_id
  ),
  ksef AS (
    SELECT t.id AS tenant_id,
           t.ksef_verified_at IS NOT NULL
             AND t.ksef_verified_environment IS NOT DISTINCT FROM p_ksef_environment
             -- Firma ma najwyżej jedno biuro (biuro_klienci.tenant_id UNIQUE, 00243), a ta
             -- lista to klienci biura pytającego, więc b to zawsze jego biuro, nie cudze.
             AND (t.has_ksef_credentials OR EXISTS (
               SELECT 1 FROM public.biuro_klienci AS bk
                 JOIN public.biura AS b ON b.id = bk.biuro_id
                WHERE bk.tenant_id = t.id AND b.demo
             )) AS potwierdzony,
           COALESCE(t.ksef_certificate_expiry < now(), false) AS wygasl
      FROM public.tenants AS t
      JOIN firmy AS f ON f.tenant_id = t.id
  )
  SELECT t.id,
         t.name::text,
         t.nip::text,
         f.rodzaj,
         COALESCE(q.liczba, 0),
         q.najstarsze,
         COALESCE(q.starsze, 0),
         q.najstarszy_miesiac,
         COALESCE(ko.do_opisania, 0),
         COALESCE(ko.liczba, 0) + COALESCE(s.liczba, 0),
         k.potwierdzony AND NOT k.wygasl,
         CASE WHEN k.potwierdzony AND k.wygasl THEN t.ksef_certificate_expiry END,
         bm.dokumenty_komplet_o,
         bm.dokumenty_komplet_kto,
         COALESCE(bm.sprawdzone_wyjatki, '{}'::text[]),
         bm.zatwierdzono_o,
         bm.zatwierdzil,
         bm.kwoty_wyslano_o
    FROM firmy AS f
    JOIN public.tenants AS t ON t.id = f.tenant_id
    JOIN ksef AS k ON k.tenant_id = f.tenant_id
    LEFT JOIN pytania_firm AS q ON q.tenant_id = f.tenant_id
    LEFT JOIN koszty AS ko ON ko.tenant_id = f.tenant_id
    LEFT JOIN sprzedaz AS s ON s.tenant_id = f.tenant_id
    LEFT JOIN public.biuro_miesiace AS bm ON bm.tenant_id = f.tenant_id AND bm.miesiac = p_miesiac
   ORDER BY t.name, t.id;
END;
$$;

COMMENT ON FUNCTION public.biuro_stan_miesiaca(DATE, TEXT) IS
  '00254: po jednym wierszu na klienta biura zalogowanego: liczniki miesiąca w środowisku KSeF z argumentu i zapis z biuro_miesiace. Bez treści dokumentów.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_stan_miesiaca(DATE, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_stan_miesiaca(DATE, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
