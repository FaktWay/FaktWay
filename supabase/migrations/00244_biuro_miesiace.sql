-- ═══════════════════════════════════════════════════════════════
-- 00244: stan miesiąca klientów biura (zadanie Z-017).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela i cztery nowe
-- funkcje, bez zmiany istniejących tabel i danych. Potrzebuje 00243.
--
-- Ekrany biura pokazują wiele firm naraz, a RLS widzi tylko firmę z nagłówka
-- x-active-org, stąd funkcje SECURITY DEFINER (wzór: 00185). Jedynym źródłem
-- firm jest moi_klienci_biura(): klienci biura zalogowanego, w których ma on
-- też AKTYWNE membership. Korzystają z niej odczyt, oba zapisy i polityka.
--
-- Pytania do klienta (pytania_otwarte): otwarte, nieprzeterminowane karty
-- z listy rodzajów niżej, bez względu na miesiąc. expense.review tylko
-- z expenseId kosztu tej firmy spoza KSeF: karta nieudanego zdjęcia i zbiorcza
-- karta skrzynki nie mają expenseId, a koszt z KSeF opisuje biuro.
--
-- Dokumenty miesiąca: sprzedaż przyjęta (także wystawiona poza KSeF, 00221)
-- i koszty, po dacie wystawienia; kopia połączona z kosztem z KSeF (00215) to
-- ten sam dokument. Liczba obejmuje każde środowisko KSeF: funkcja nie zna
-- KSEF_ENV aplikacji.
--
-- Stan należy do firmy i miesiąca: po zmianie biura widzi go nowe biuro,
-- a biuro_id wskazuje biuro, które zapisało ostatnie (NULL, gdy to biuro
-- usunięto: miesiąc firmy zostaje). Zatwierdzenie i kwoty
-- zapisze osobne zadanie (Z-025); tu są tylko kolumny.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.biuro_miesiace (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  biuro_id UUID REFERENCES public.biura(id) ON DELETE SET NULL,
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  miesiac DATE NOT NULL,
  dokumenty_komplet_o TIMESTAMPTZ,
  dokumenty_komplet_kto UUID REFERENCES public.users(id) ON DELETE SET NULL,
  sprawdzone_wyjatki TEXT[] NOT NULL DEFAULT '{}',
  zatwierdzono_o TIMESTAMPTZ,
  zatwierdzil UUID REFERENCES public.users(id) ON DELETE SET NULL,
  kwoty_wyslano_o TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT biuro_miesiace_tenant_miesiac_key UNIQUE (tenant_id, miesiac),
  CONSTRAINT biuro_miesiace_miesiac_check CHECK (isfinite(miesiac) AND EXTRACT(DAY FROM miesiac) = 1)
);

CREATE INDEX IF NOT EXISTS idx_biuro_miesiace_biuro ON public.biuro_miesiace(biuro_id);

-- ─── Dostęp ─────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.moi_klienci_biura()
RETURNS TABLE (tenant_id UUID, biuro_id UUID, rodzaj TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT k.tenant_id, k.biuro_id, k.rodzaj
    FROM public.biuro_klienci AS k
    JOIN public.biuro_pracownicy AS p ON p.biuro_id = k.biuro_id AND p.user_id = auth.uid()
    JOIN public.memberships AS m
      ON m.organization_id = k.tenant_id AND m.user_id = p.user_id AND m.status = 'active'
    JOIN public.tenants AS t ON t.id = k.tenant_id AND t.deleted_at IS NULL;
$$;

-- ─── Odczyt ─────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.biuro_stan_miesiaca(p_miesiac DATE)
RETURNS TABLE (
  tenant_id UUID,
  nazwa TEXT,
  nip TEXT,
  rodzaj TEXT,
  pytania_otwarte BIGINT,
  najstarsze_pytanie_o TIMESTAMPTZ,
  koszty_do_opisania BIGINT,
  dokumenty BIGINT,
  ksef_podlaczony BOOLEAN,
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

  RETURN QUERY
  WITH firmy AS MATERIALIZED (
    SELECT f.tenant_id, f.rodzaj FROM public.moi_klienci_biura() AS f
  ),
  pytania AS (
    SELECT q.tenant_id, count(*) AS liczba, min(q.created_at) AS najstarsze
      FROM public.flo_proposals AS q
      JOIN firmy AS f ON f.tenant_id = q.tenant_id
     WHERE q.status = 'open'
       AND q.expires_at > now()
       AND q.kind IN (
         'expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle'
       )
       AND (q.kind <> 'expense.review' OR EXISTS (
         SELECT 1 FROM public.expenses AS e
          WHERE e.tenant_id = q.tenant_id
            -- CASE, bo zły identyfikator w ładunku nie może zatrzymać całej listy.
            AND e.id = CASE
              WHEN q.payload ->> 'expenseId'
                   ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN (q.payload ->> 'expenseId')::uuid
            END
            AND e.source <> 'ksef_inbox'
            AND e.ksef_invoice_id IS NULL
       ))
     GROUP BY q.tenant_id
  ),
  koszty AS (
    SELECT e.tenant_id,
           count(*) FILTER (WHERE e.is_reviewed = false) AS do_opisania,
           count(*) FILTER (WHERE NOT EXISTS (
             SELECT 1 FROM public.expense_ksef_copies AS c
              WHERE c.tenant_id = e.tenant_id AND c.copy_expense_id = e.id AND c.status = 'linked'
           )) AS liczba
      FROM public.expenses AS e
      JOIN firmy AS f ON f.tenant_id = e.tenant_id
     WHERE e.issue_date >= p_miesiac AND e.issue_date < v_koniec
     GROUP BY e.tenant_id
  ),
  sprzedaz AS (
    SELECT i.tenant_id, count(*) AS liczba
      FROM public.invoices AS i
      JOIN firmy AS f ON f.tenant_id = i.tenant_id
     WHERE i.direction = 'outgoing'
       AND i.ksef_status = 'accepted'
       AND i.issue_date >= p_miesiac AND i.issue_date < v_koniec
     GROUP BY i.tenant_id
  )
  SELECT t.id,
         t.name::text,
         t.nip::text,
         f.rodzaj,
         COALESCE(q.liczba, 0),
         q.najstarsze,
         COALESCE(ko.do_opisania, 0),
         COALESCE(ko.liczba, 0) + COALESCE(s.liczba, 0),
         t.ksef_verified_at IS NOT NULL,
         bm.dokumenty_komplet_o,
         bm.dokumenty_komplet_kto,
         COALESCE(bm.sprawdzone_wyjatki, '{}'::text[]),
         bm.zatwierdzono_o,
         bm.zatwierdzil,
         bm.kwoty_wyslano_o
    FROM firmy AS f
    JOIN public.tenants AS t ON t.id = f.tenant_id
    LEFT JOIN pytania AS q ON q.tenant_id = f.tenant_id
    LEFT JOIN koszty AS ko ON ko.tenant_id = f.tenant_id
    LEFT JOIN sprzedaz AS s ON s.tenant_id = f.tenant_id
    LEFT JOIN public.biuro_miesiace AS bm ON bm.tenant_id = f.tenant_id AND bm.miesiac = p_miesiac
   ORDER BY t.name, t.id;
END;
$$;

-- ─── Zapis ──────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.biuro_oznacz_dokumenty(
  p_tenant UUID,
  p_miesiac DATE,
  p_komplet BOOLEAN
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_biuro UUID;
BEGIN
  -- Nieistniejąca firma daje tę samą odmowę co cudza.
  SELECT f.biuro_id INTO v_biuro FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = p_tenant;
  IF v_biuro IS NULL THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1 OR p_komplet IS NULL THEN
    RAISE EXCEPTION 'invalid_month_or_value' USING ERRCODE = '22023';
  END IF;

  -- Ponowienie nie zmienia czasu ani osoby i nie dopisuje dziennika.
  IF p_komplet THEN
    INSERT INTO public.biuro_miesiace AS bm
           (biuro_id, tenant_id, miesiac, dokumenty_komplet_o, dokumenty_komplet_kto)
    VALUES (v_biuro, p_tenant, p_miesiac, now(), v_user)
    ON CONFLICT (tenant_id, miesiac) DO UPDATE
       SET biuro_id = EXCLUDED.biuro_id,
           dokumenty_komplet_o = EXCLUDED.dokumenty_komplet_o,
           dokumenty_komplet_kto = EXCLUDED.dokumenty_komplet_kto
     WHERE bm.dokumenty_komplet_o IS NULL;
  ELSE
    UPDATE public.biuro_miesiace AS bm
       SET biuro_id = v_biuro, dokumenty_komplet_o = NULL, dokumenty_komplet_kto = NULL
     WHERE bm.tenant_id = p_tenant AND bm.miesiac = p_miesiac
       AND bm.dokumenty_komplet_o IS NOT NULL;
  END IF;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    p_tenant, v_user, 'biuro.documents_marked', 'tenant', p_tenant,
    jsonb_build_object('miesiac', p_miesiac, 'komplet', p_komplet)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.biuro_sprawdz_wyjatek(
  p_tenant UUID,
  p_miesiac DATE,
  p_klucz TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_biuro UUID;
BEGIN
  SELECT f.biuro_id INTO v_biuro FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = p_tenant;
  IF v_biuro IS NULL THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1
     OR p_klucz IS NULL OR btrim(p_klucz) = '' OR char_length(p_klucz) > 200
     OR p_klucz ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'invalid_month_or_value' USING ERRCODE = '22023';
  END IF;

  -- Warunek liczy się na zablokowanym wierszu, więc dwa zapisy naraz nie dublują klucza.
  INSERT INTO public.biuro_miesiace AS bm (biuro_id, tenant_id, miesiac, sprawdzone_wyjatki)
  VALUES (v_biuro, p_tenant, p_miesiac, ARRAY[p_klucz])
  ON CONFLICT (tenant_id, miesiac) DO UPDATE
     SET biuro_id = EXCLUDED.biuro_id,
         sprawdzone_wyjatki = array_append(bm.sprawdzone_wyjatki, p_klucz)
   WHERE NOT (p_klucz = ANY (bm.sprawdzone_wyjatki));
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    p_tenant, v_user, 'biuro.exception_checked', 'tenant', p_tenant,
    jsonb_build_object('miesiac', p_miesiac, 'klucz', p_klucz)
  );
END;
$$;

COMMENT ON FUNCTION public.moi_klienci_biura() IS
  '00244: klienci biura zalogowanego, w których ma on aktywne membership; jedyne źródło firm dla panelu biura.';
COMMENT ON FUNCTION public.biuro_stan_miesiaca(DATE) IS
  '00244: po jednym wierszu na klienta biura zalogowanego: liczniki miesiąca i zapis z biuro_miesiace. Bez treści dokumentów.';
COMMENT ON FUNCTION public.biuro_oznacz_dokumenty(UUID, DATE, BOOLEAN) IS
  '00244: dokumenty miesiąca kompletne albo cofnięcie; tylko pracownik biura z aktywnym membership w firmie.';
COMMENT ON FUNCTION public.biuro_sprawdz_wyjatek(UUID, DATE, TEXT) IS
  '00244: dopisuje klucz sprawdzonego wyjątku (raz); tylko pracownik biura z aktywnym membership w firmie.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.moi_klienci_biura() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_stan_miesiaca(DATE) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_oznacz_dokumenty(UUID, DATE, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_sprawdz_wyjatek(UUID, DATE, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.moi_klienci_biura() TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_stan_miesiaca(DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_oznacz_dokumenty(UUID, DATE, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_sprawdz_wyjatek(UUID, DATE, TEXT) TO authenticated;

-- ─── RLS ────────────────────────────────────────────────────────

ALTER TABLE public.biuro_miesiace ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.biuro_miesiace FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.biuro_miesiace TO authenticated;

DROP POLICY IF EXISTS biuro_miesiace_select ON public.biuro_miesiace;
CREATE POLICY biuro_miesiace_select ON public.biuro_miesiace
  FOR SELECT TO authenticated
  USING (tenant_id IN (SELECT f.tenant_id FROM public.moi_klienci_biura() AS f));

NOTIFY pgrst, 'reload schema';
