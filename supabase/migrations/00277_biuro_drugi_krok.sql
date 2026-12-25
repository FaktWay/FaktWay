-- ═══════════════════════════════════════════════════════════════
-- 00277: drugi krok logowania pracownika biura sprawdza też baza (Z-130).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Jedna nowa funkcja, jedna nowa polityka i nowe
-- wersje istniejących funkcji z tymi samymi nazwami, parametrami i uprawnieniami.
-- Bez zmiany danych i tabel. Nowy kod pyta o biuro_czeka_na_kod(), a poprzednie
-- wydanie działa dalej: osoba bez wiersza w biuro_pracownicy, konto bez
-- potwierdzonego drugiego kroku i klucz serwisowy nie widzą różnicy. Wyjątek do
-- wdrożenia: pracownik biura z drugim krokiem po logowaniu biometrią trafi na ekran
-- zakładania firmy zamiast na prośbę o kod. Panel biura jest wyłączony (biuroEnabled),
-- więc dziś nie ma takich osób.
--
-- Jedno konto biura otwiera wszystkich jego klientów. Do tej pory drugi krok
-- sprawdzał przy nim tylko kod aplikacji. Od teraz konto z biuro_pracownicy,
-- które ma potwierdzony drugi krok, a w tej sesji go nie podało, nie dostaje
-- z bazy danych żadnej firmy. Warunek kroku jest ten sam co w 00163.
--
-- Warunek stoi we wspólnych funkcjach, przez które idą polityki i funkcje firm:
-- is_member_of (a przez nią get_current_tenant_id), has_org_role, moje_biura
-- i moi_klienci_biura. Osobno dostają go miejsca, które pytają o auth.uid()
-- z ich pominięciem i oddają dane klientów: biuro_klienci_bez_dostepu,
-- biuro_zmien_dane, my_organizations_summary, shares_active_org_with i odczyt
-- własnych wierszy memberships. Resztę wymienia, z powodem, spis
-- w tests/rls-biuro-drugi-krok.test.ts: porównuje go z katalogiem bazy.
--
-- Pusta lista moi_klienci_biura() niczego nie otwiera: jedyne miejsce, które odmawia
-- klientom biura z tej listy, to klient_oznacz_zaplacone (00245), a tam wcześniej
-- odmawia has_org_role z tym samym warunkiem.
--
-- Ciała funkcji są przepisane z 00037, 00058, 00185, 00243, 00244 i 00257;
-- doszedł w nich tylko warunek z biuro_czeka_na_kod().
-- Wycofanie: ciała z tych migracji i DROP POLICY memberships_select_biuro_po_kodzie.
-- ═══════════════════════════════════════════════════════════════

-- Prawda tylko wtedy, gdy zalogowany pracuje w biurze, ma potwierdzony drugi krok
-- i nie podał go w tej sesji. Oddaje jeden bit o własnym koncie; authenticated nie
-- czyta auth.mfa_factors, stąd SECURITY DEFINER. Bez sesji (zadania w tle) fałsz.
CREATE OR REPLACE FUNCTION public.biuro_czeka_na_kod()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- plpgsql, a nie sql: trzyma plan zapytania w sesji, a is_member_of na liście firm
  -- liczy się osobno przy każdym wierszu (100 firm: ok. 3 ms zamiast ok. 12 ms).
  IF NOT EXISTS (SELECT 1 FROM public.biuro_pracownicy AS p WHERE p.user_id = auth.uid()) THEN
    RETURN FALSE;
  END IF;
  RETURN NOT public.session_may_grant_access();
END;
$$;

COMMENT ON FUNCTION public.biuro_czeka_na_kod() IS
  '00277: zalogowany pracuje w biurze i ma drugi krok logowania, a ta sesja go nie podała. Wtedy baza nie oddaje mu danych firm.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_czeka_na_kod() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_czeka_na_kod() TO authenticated;

-- ─── Wspólne funkcje ────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.is_member_of(p_org UUID)
RETURNS BOOLEAN
LANGUAGE SQL
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.memberships
    WHERE organization_id = p_org
      AND user_id = auth.uid()
      AND status = 'active'
  ) AND NOT public.biuro_czeka_na_kod();
$$;

CREATE OR REPLACE FUNCTION public.has_org_role(p_org UUID, p_role TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.memberships
    WHERE organization_id = p_org
      AND user_id = auth.uid()
      AND status = 'active'
      AND role = p_role
  ) AND NOT public.biuro_czeka_na_kod();
$$;

CREATE OR REPLACE FUNCTION public.moje_biura()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p.biuro_id FROM public.biuro_pracownicy AS p
   WHERE p.user_id = auth.uid() AND NOT public.biuro_czeka_na_kod();
$$;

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
    JOIN public.tenants AS t ON t.id = k.tenant_id AND t.deleted_at IS NULL
   WHERE NOT public.biuro_czeka_na_kod();
$$;

-- ─── Miejsca z pominięciem wspólnych funkcji ────────────────────

CREATE OR REPLACE FUNCTION public.biuro_klienci_bez_dostepu()
RETURNS BIGINT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- Firma ma najwyżej jedno biuro (biuro_klienci.tenant_id UNIQUE, 00243), więc liczy się raz.
  SELECT count(*)
    FROM public.biuro_klienci AS k
    JOIN public.biuro_pracownicy AS p ON p.biuro_id = k.biuro_id AND p.user_id = auth.uid()
    JOIN public.tenants AS t ON t.id = k.tenant_id AND t.deleted_at IS NULL
   WHERE NOT EXISTS (
     SELECT 1 FROM public.moi_klienci_biura() AS m WHERE m.tenant_id = k.tenant_id
   )
     AND NOT public.biuro_czeka_na_kod();
$$;

CREATE OR REPLACE FUNCTION public.biuro_zmien_dane(
  p_biuro UUID,
  p_nazwa TEXT,
  p_logo_storage_key TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_nazwa TEXT := btrim(p_nazwa);
  v_stare public.biura%ROWTYPE;
BEGIN
  -- Nieistniejące biuro daje tę samą odmowę co cudze.
  IF v_user IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.biuro_pracownicy AS p
     WHERE p.biuro_id = p_biuro AND p.user_id = v_user AND p.rola = 'wlasciciel'
  ) THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  -- 00277: ten sam kod odmowy co w 00163.
  IF public.biuro_czeka_na_kod() THEN
    RAISE EXCEPTION 'code_step_required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_stare FROM public.biura AS b WHERE b.id = p_biuro FOR UPDATE;

  -- Ponowienie z tymi samymi danymi nic nie zmienia i nie dopisuje dziennika.
  IF v_stare.nazwa IS NOT DISTINCT FROM v_nazwa
     AND v_stare.logo_storage_key IS NOT DISTINCT FROM p_logo_storage_key THEN
    RETURN;
  END IF;

  UPDATE public.biura AS b
     SET nazwa = v_nazwa, logo_storage_key = p_logo_storage_key
   WHERE b.id = p_biuro;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    NULL, v_user, 'biuro.updated', 'biuro', p_biuro,
    jsonb_build_object(
      'nazwa_zmieniona', v_stare.nazwa IS DISTINCT FROM v_nazwa,
      'logo_zmienione', v_stare.logo_storage_key IS DISTINCT FROM p_logo_storage_key
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.shares_active_org_with(p_user UUID)
RETURNS BOOLEAN
LANGUAGE SQL
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.memberships me
    JOIN public.memberships peer
      ON peer.organization_id = me.organization_id
     AND peer.status = 'active'
    WHERE me.user_id = auth.uid()
      AND me.status = 'active'
      AND peer.user_id = p_user
  ) AND NOT public.biuro_czeka_na_kod();
$$;

CREATE OR REPLACE FUNCTION public.my_organizations_summary(p_ksef_environment text)
RETURNS TABLE (
  organization_id uuid,
  name text,
  nip text,
  role text,
  expenses_to_review bigint,
  overdue_count bigint,
  overdue_grosze bigint,
  overdue_foreign_count bigint,
  unknown_environment_count bigint,
  has_ksef_credentials boolean,
  ksef_verified_at timestamptz,
  ksef_verified_environment text,
  ksef_certificate_expiry timestamptz,
  vat_exemption_basis text,
  ksiegowosc_enabled boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  -- Dzień w Polsce, jak todayInWarsaw() w getReceivables: po północy UTC
  -- w Warszawie jest już następny dzień.
  v_today date := (now() AT TIME ZONE 'Europe/Warsaw')::date;
BEGIN
  -- Środowisko z aplikacji (KSEF_ENV). Inna wartość to błąd wywołania, a nie
  -- „zero zaległości”.
  IF p_ksef_environment IS NULL OR p_ksef_environment NOT IN ('test', 'demo', 'production') THEN
    RAISE EXCEPTION 'my_organizations_summary: nieznane środowisko KSeF'
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH firmy AS (
    -- Jedyne źródło firm: aktywne członkostwa zalogowanego. Klucz serwisowy
    -- i anon nie mają auth.uid(), więc dostałyby pustą listę (i tak nie mają
    -- prawa wykonania).
    SELECT m.organization_id AS org_id, m.role AS org_role
      FROM public.memberships AS m
     WHERE m.user_id = auth.uid()
       AND m.status = 'active'
       -- 00277: konto biura przed drugim krokiem logowania nie widzi żadnej firmy.
       AND NOT public.biuro_czeka_na_kod()
  ),
  dzieci AS (
    -- Faktury tej samej firmy, które coś wskazują (korekta albo ROZ), w każdym
    -- statusie i kierunku, jak loadTenantChildIds.
    SELECT c.tenant_id, c.parent_invoice_id AS invoice_id
      FROM public.invoices AS c
      JOIN firmy AS f ON f.org_id = c.tenant_id
     WHERE c.parent_invoice_id IS NOT NULL
    UNION
    SELECT c.tenant_id, pg_catalog.unnest(c.advance_invoice_ids) AS invoice_id
      FROM public.invoices AS c
      JOIN firmy AS f ON f.org_id = c.tenant_id
     WHERE pg_catalog.cardinality(c.advance_invoice_ids) > 0
  ),
  kandydaci AS (
    -- Zawężenie odczytu z getReceivables (bez środowiska, żeby policzyć
    -- przyjęte faktury bez niego).
    SELECT i.id, i.tenant_id, i.ksef_environment, i.invoice_kind, i.invoice_type,
           i.currency, i.gross_total, i.paid_amount, i.payment_due_date, i.payment_data
      FROM public.invoices AS i
      JOIN firmy AS f ON f.org_id = i.tenant_id
     WHERE i.direction = 'outgoing'
       AND i.origin = 'app'
       AND i.ksef_status = 'accepted'
       AND i.payment_status IN ('unpaid', 'partial', 'overdue')
       AND i.invoice_kind IN ('regular', 'advance', 'final')
       AND i.invoice_type IN ('VAT', 'UPR', 'ZAL', 'ROZ')
       AND i.gross_total > 0
  ),
  naleznosci AS (
    SELECT k.tenant_id,
           k.currency,
           k.payment_due_date,
           GREATEST(
             0,
             round(
               (CASE
                  WHEN k.invoice_kind = 'final'
                       AND (k.payment_data ->> 'amountDue') ~ '^[0-9]+(\.[0-9]+)?$'
                  THEN LEAST((k.payment_data ->> 'amountDue')::numeric, k.gross_total)
                  ELSE k.gross_total
                END) - k.paid_amount,
               2
             )
           ) AS do_zaplaty
      FROM kandydaci AS k
     WHERE k.ksef_environment = p_ksef_environment
       AND (
         (k.invoice_kind = 'regular' AND k.invoice_type IN ('VAT', 'UPR')) OR
         (k.invoice_kind = 'advance' AND k.invoice_type = 'ZAL') OR
         (k.invoice_kind = 'final' AND k.invoice_type = 'ROZ')
       )
       AND k.paid_amount >= 0
       AND NOT EXISTS (
         SELECT 1
           FROM dzieci AS d
          WHERE d.tenant_id = k.tenant_id
            AND d.invoice_id = k.id
       )
  ),
  po_terminie AS (
    SELECT n.tenant_id,
           count(*) FILTER (WHERE n.currency IS NULL OR n.currency = 'PLN') AS liczba,
           COALESCE(sum(n.do_zaplaty) FILTER (WHERE n.currency IS NULL OR n.currency = 'PLN'), 0) AS suma,
           count(*) FILTER (WHERE n.currency IS NOT NULL AND n.currency <> 'PLN') AS waluta_obca
      FROM naleznosci AS n
     WHERE n.do_zaplaty > 0
       AND n.payment_due_date < v_today
     GROUP BY n.tenant_id
  ),
  bez_srodowiska AS (
    SELECT k.tenant_id, count(*) AS liczba
      FROM kandydaci AS k
     WHERE k.ksef_environment IS NULL
        OR k.ksef_environment NOT IN ('test', 'demo', 'production')
     GROUP BY k.tenant_id
  ),
  koszty AS (
    SELECT e.tenant_id, count(*) AS do_opisania
      FROM public.expenses AS e
      JOIN firmy AS f ON f.org_id = e.tenant_id
     WHERE e.is_reviewed = false
     GROUP BY e.tenant_id
  )
  SELECT t.id,
         t.name::text,
         t.nip::text,
         f.org_role::text,
         COALESCE(ko.do_opisania, 0)::bigint,
         COALESCE(pt.liczba, 0)::bigint,
         (COALESCE(pt.suma, 0) * 100)::bigint,
         COALESCE(pt.waluta_obca, 0)::bigint,
         COALESCE(bs.liczba, 0)::bigint,
         COALESCE(t.has_ksef_credentials, false),
         t.ksef_verified_at,
         t.ksef_verified_environment::text,
         t.ksef_certificate_expiry,
         t.vat_exemption_basis::text,
         COALESCE(ff.ksiegowosc_enabled, false)
    FROM firmy AS f
    JOIN public.tenants AS t ON t.id = f.org_id
    LEFT JOIN public.tenant_feature_flags AS ff ON ff.tenant_id = t.id
    LEFT JOIN koszty AS ko ON ko.tenant_id = t.id
    LEFT JOIN po_terminie AS pt ON pt.tenant_id = t.id
    LEFT JOIN bez_srodowiska AS bs ON bs.tenant_id = t.id
   WHERE t.deleted_at IS NULL;
END;
$$;

-- Własne członkostwa to przy biurze lista klientów, a polityka z 00058 oddaje je bez
-- is_member_of. Osobna polityka RESTRICTIVE, więc tamta zostaje bez zmian. Podzapytanie
-- liczy warunek raz na odczyt, a nie przy każdym wierszu.
DROP POLICY IF EXISTS memberships_select_biuro_po_kodzie ON public.memberships;
CREATE POLICY memberships_select_biuro_po_kodzie ON public.memberships
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (NOT (SELECT public.biuro_czeka_na_kod()));

NOTIFY pgrst, 'reload schema';
