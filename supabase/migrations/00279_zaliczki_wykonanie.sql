-- ═══════════════════════════════════════════════════════════════
-- 00279: dzień wykonania zamówienia opłaconego w całości zaliczkami
-- (Z-107; reguły R-0032-v4 i R-0076-v4, decyzja D36)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Nowa tabela, indeks, polityka RLS
-- i jedna funkcja; bez DROP tabel i kolumn, bez zmiany istniejących danych.
-- Aplikacja z tego samego wydania czyta tę tabelę przy każdej księdze, więc bez migracji księga pokazuje błąd odczytu.
--
-- Zaliczka jest przychodem dopiero w dniu wykonania zamówienia. Zwykle podaje go
-- faktura rozliczająca, ale przy zaliczkach na całą cenę jej się nie wystawia
-- (art. 106f ust. 3 i 4 ustawy o VAT), a przyjętej faktury nikt już nie zmienia.
-- Dzień stoi więc osobno: jeden wiersz na zaliczkę, wspólne zamowienie_id dla
-- zaliczek, które razem obejmują całą cenę. Przyjęta faktura rozliczająca ma
-- pierwszeństwo przy liczeniu (lib/ksiegowosc/zaliczki.ts), wiersz zostaje.
--
-- Czytają członkowie aktywnej firmy, zapis tylko przez funkcję: owner, admin
-- i accountant (tę rolę ma pracownik biura, 00243). p_firma to firma karty.
-- p_dzien NULL czyści dzień całego zamówienia. Powtórzony zapis zwraca
-- unchanged, bez audytu.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.zaliczki_wykonanie (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL UNIQUE REFERENCES public.invoices(id) ON DELETE CASCADE,
  zamowienie_id UUID NOT NULL,
  dzien_wykonania DATE NOT NULL,
  zapisal UUID REFERENCES public.users(id) ON DELETE SET NULL,
  zapisano_o TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.zaliczki_wykonanie IS
  'Dzień wykonania zamówienia opłaconego w całości zaliczkami (Z-107). Zapis tylko przez zaliczki_wykonanie_zapisz.';

CREATE INDEX IF NOT EXISTS zaliczki_wykonanie_tenant_idx
  ON public.zaliczki_wykonanie (tenant_id);

ALTER TABLE public.zaliczki_wykonanie ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "zaliczki_wykonanie_select_own_tenant" ON public.zaliczki_wykonanie;
CREATE POLICY "zaliczki_wykonanie_select_own_tenant"
  ON public.zaliczki_wykonanie
  FOR SELECT
  TO authenticated
  USING (tenant_id = public.get_current_tenant_id());

REVOKE ALL ON public.zaliczki_wykonanie FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.zaliczki_wykonanie TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.zaliczki_wykonanie TO service_role;

-- Zwraca status: saved, cleared, unchanged albo refused z kodem.
CREATE OR REPLACE FUNCTION public.zaliczki_wykonanie_zapisz(
  p_firma UUID,
  p_zaliczki UUID[],
  p_dzien DATE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_tenant UUID;
  v_role TEXT;
  v_zaliczki UUID[];
  v_zapisane UUID[];
  v_poprzedni DATE;
  v_zamowienie UUID;
  v RECORD;
BEGIN
  SELECT pg_catalog.array_agg(DISTINCT z ORDER BY z) INTO v_zaliczki FROM pg_catalog.unnest(p_zaliczki) AS z WHERE z IS NOT NULL;
  IF v_zaliczki IS NULL OR pg_catalog.cardinality(v_zaliczki) > 50 THEN
    RAISE EXCEPTION 'Between 1 and 50 advance invoices are required' USING ERRCODE = '22023';
  END IF;
  v_tenant := public.get_current_tenant_id();
  IF v_user IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'Saving the performance date requires a session and an active organization' USING ERRCODE = '42501';
  END IF;
  IF p_firma IS DISTINCT FROM v_tenant THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'tenant');
  END IF;
  SELECT m.role INTO v_role
    FROM public.memberships AS m
   WHERE m.organization_id = v_tenant
     AND m.user_id = v_user
     AND m.status = 'active';
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'accountant') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'role');
  END IF;

  -- Dwa zapisy naraz: drugi widzi wynik pierwszego.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('zaliczki-wykonanie:' || v_tenant::text, 0));

  -- Całe zamówienia, do których należą podane zaliczki.
  SELECT pg_catalog.array_agg(w.invoice_id ORDER BY w.invoice_id), pg_catalog.min(w.dzien_wykonania)
    INTO v_zapisane, v_poprzedni
    FROM public.zaliczki_wykonanie AS w
   WHERE w.tenant_id = v_tenant
     AND w.zamowienie_id IN (
       SELECT z.zamowienie_id FROM public.zaliczki_wykonanie AS z
        WHERE z.tenant_id = v_tenant AND z.invoice_id = ANY (v_zaliczki)
     );

  IF p_dzien IS NULL THEN
    IF v_zapisane IS NULL THEN
      RETURN pg_catalog.jsonb_build_object('status', 'unchanged');
    END IF;
    DELETE FROM public.zaliczki_wykonanie AS w WHERE w.tenant_id = v_tenant AND w.invoice_id = ANY (v_zapisane);
    INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
    SELECT v_tenant, v_user, 'advance_performance.cleared', 'invoice', z,
           pg_catalog.jsonb_build_object('role', v_role, 'poprzedni', v_poprzedni, 'zaliczki', pg_catalog.to_jsonb(v_zapisane))
      FROM pg_catalog.unnest(v_zapisane) AS z;
    RETURN pg_catalog.jsonb_build_object('status', 'cleared');
  END IF;

  -- Jedno zamówienie: te same strony, środowisko KSeF i wartość zamówienia (WartoscZamowienia w pliku FA(3) to
  -- fa3_data.advanceEnvelope.totalContractAmount, zaokrąglone do grosza), a zaliczki razem dają dokładnie tę wartość brutto.
  -- Dokument innej firmy wygląda jak brak dokumentu.
  SELECT pg_catalog.count(*) AS ile,
         pg_catalog.bool_and(i.invoice_kind = 'advance' AND i.ksef_status = 'accepted' AND i.ksef_environment IS NOT NULL) AS przyjete,
         pg_catalog.bool_or(COALESCE(pg_catalog.jsonb_typeof(i.fa3_data -> 'receipt'), 'null') <> 'null'
           OR COALESCE(i.fa3_data -> 'ksefMarkers' ->> 'fp', 'false') = 'true') AS paragon,
         pg_catalog.sum(i.gross_total) AS suma,
         pg_catalog.count(DISTINCT i.ksef_environment) AS srodowisk,
         pg_catalog.bool_and(COALESCE(NULLIF(pg_catalog.upper(pg_catalog.btrim(i.currency)), ''), 'PLN') = 'PLN') AS w_zlotych,
         pg_catalog.count(DISTINCT COALESCE(
           'nip:' || NULLIF(pg_catalog.regexp_replace(i.buyer_nip, '\D', '', 'g'), ''),
           'ue:' || NULLIF(pg_catalog.upper(pg_catalog.regexp_replace(i.buyer_data ->> 'vatUeNumber', '\s', '', 'g')), ''),
           'nazwa:' || pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(i.buyer_data ->> 'name', '\s+', ' ', 'g'))),
           ''
         )) AS nabywcow,
         pg_catalog.count(k.wartosc) AS z_wartoscia,
         pg_catalog.min(k.wartosc) AS wartosc_min,
         pg_catalog.max(k.wartosc) AS wartosc_max,
         -- P_6 zaliczki to dzień otrzymania zapłaty; bez niego jest nim dzień wystawienia (art. 106e ust. 1 pkt 6 ustawy o VAT).
         pg_catalog.max(COALESCE(i.sale_date, i.issue_date)) AS otrzymana
    INTO v
    FROM public.invoices AS i
    CROSS JOIN LATERAL (
      SELECT CASE WHEN pg_catalog.jsonb_typeof(i.fa3_data -> 'advanceEnvelope' -> 'totalContractAmount') = 'number'
                  THEN pg_catalog.round((i.fa3_data -> 'advanceEnvelope' ->> 'totalContractAmount')::numeric, 2) END AS wartosc
    ) AS k
   WHERE i.id = ANY (v_zaliczki) AND i.tenant_id = v_tenant AND i.direction = 'outgoing';

  IF v.ile <> pg_catalog.cardinality(v_zaliczki) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'not_found');
  END IF;
  IF v.przyjete IS NOT TRUE OR v.paragon IS NOT FALSE THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'not_advance');
  END IF;
  -- Dnia kursu dla zaliczek w walucie obcej nie wskazuje żadna reguła; księga (zaliczki.ts) daje przy nich brak.
  IF v.w_zlotych IS NOT TRUE THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'currency');
  END IF;
  IF v.srodowisk <> 1 OR v.nabywcow <> 1 OR v.wartosc_min IS DISTINCT FROM v.wartosc_max THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'other_order');
  END IF;
  IF v.z_wartoscia <> v.ile OR v.suma IS DISTINCT FROM v.wartosc_max THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'partial');
  END IF;
  -- Zmiana dnia obejmuje to samo zamówienie; inny zestaw zaliczek wymaga najpierw wyczyszczenia dnia.
  IF v_zapisane IS NOT NULL AND v_zapisane <> v_zaliczki THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'grouped');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.invoices AS r
     WHERE r.tenant_id = v_tenant AND r.direction = 'outgoing' AND r.invoice_kind = 'final'
       AND r.ksef_status = 'accepted' AND r.advance_invoice_ids && v_zaliczki
  ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'settled');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.invoices AS c
     WHERE c.tenant_id = v_tenant AND c.parent_invoice_id = ANY (v_zaliczki)
       AND c.ksef_status NOT IN ('draft', 'rejected')
  ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'corrected');
  END IF;
  IF p_dzien < v.otrzymana THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'before_payment');
  END IF;
  IF p_dzien > (pg_catalog.now() AT TIME ZONE 'Europe/Warsaw')::date THEN
    RETURN pg_catalog.jsonb_build_object('status', 'refused', 'code', 'future');
  END IF;
  IF v_poprzedni = p_dzien THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unchanged');
  END IF;

  v_zamowienie := pg_catalog.gen_random_uuid();
  INSERT INTO public.zaliczki_wykonanie (tenant_id, invoice_id, zamowienie_id, dzien_wykonania, zapisal)
  SELECT v_tenant, z, v_zamowienie, p_dzien, v_user FROM pg_catalog.unnest(v_zaliczki) AS z
  ON CONFLICT (invoice_id) DO UPDATE
    SET zamowienie_id = EXCLUDED.zamowienie_id, dzien_wykonania = EXCLUDED.dzien_wykonania,
        zapisal = EXCLUDED.zapisal, zapisano_o = pg_catalog.now();
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  SELECT v_tenant, v_user, 'advance_performance.saved', 'invoice', z,
         pg_catalog.jsonb_build_object('role', v_role, 'dzien', p_dzien, 'poprzedni', v_poprzedni, 'zaliczki', pg_catalog.to_jsonb(v_zaliczki))
    FROM pg_catalog.unnest(v_zaliczki) AS z;
  RETURN pg_catalog.jsonb_build_object('status', 'saved');
END;
$$;

REVOKE ALL ON FUNCTION public.zaliczki_wykonanie_zapisz(UUID, UUID[], DATE) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.zaliczki_wykonanie_zapisz(UUID, UUID[], DATE) TO authenticated;

NOTIFY pgrst, 'reload schema';
