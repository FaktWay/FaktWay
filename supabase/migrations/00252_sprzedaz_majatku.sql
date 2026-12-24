-- ═══════════════════════════════════════════════════════════════
-- 00252: oznaczenie sprzedaży rzeczy używanej w firmie (Z-087; reguły
-- R-0002-v1, R-0040-v1 i R-0042-v2, art. 81 ust. 2zd ustawy o świadczeniach
-- opieki zdrowotnej)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Nowa tabela, indeks, polityka RLS
-- i jedna funkcja; bez DROP tabel i kolumn, bez zmiany istniejących danych.
-- Bez tej migracji miesiąc liczy się jak dotąd, a przełącznika nie widać.
--
-- Oznaczenie zmienia tylko podstawę składki zdrowotnej
-- (lib/ksiegowosc/ten-miesiac.ts): ewidencja, KPiR, podatek i VAT zostają.
--
-- Czytają członkowie aktywnej firmy, zapis tylko przez funkcję: owner, admin
-- i accountant. Pracownik biura ma w firmie klienta tę samą rolę z memberships
-- (00243), innej drogi nie ma. p_firma to firma karty. Korekta idzie za
-- fakturą pierwotną. Drugie kliknięcie zwraca unchanged, bez audytu.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.sprzedaz_majatku (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  invoice_id UUID UNIQUE REFERENCES public.invoices(id) ON DELETE CASCADE,
  ledger_entry_id UUID UNIQUE REFERENCES public.ledger_manual_entries(id) ON DELETE CASCADE,
  oznaczyl UUID REFERENCES public.users(id) ON DELETE SET NULL,
  oznaczono_o TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT sprzedaz_majatku_jedno_zrodlo_check CHECK (num_nonnulls(invoice_id, ledger_entry_id) = 1)
);

COMMENT ON TABLE public.sprzedaz_majatku IS
  'Sprzedaż rzeczy używanej w firmie (Z-087): dokumenty pominięte w podstawie składki zdrowotnej. Zapis tylko przez sprzedaz_majatku_oznacz.';

CREATE INDEX IF NOT EXISTS sprzedaz_majatku_tenant_idx
  ON public.sprzedaz_majatku (tenant_id);

ALTER TABLE public.sprzedaz_majatku ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sprzedaz_majatku_select_own_tenant" ON public.sprzedaz_majatku;
CREATE POLICY "sprzedaz_majatku_select_own_tenant"
  ON public.sprzedaz_majatku
  FOR SELECT
  TO authenticated
  USING (tenant_id = public.get_current_tenant_id());

REVOKE ALL ON public.sprzedaz_majatku FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.sprzedaz_majatku TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sprzedaz_majatku TO service_role;

-- Zwraca status: marked, unmarked, unchanged albo refused z kodem.
CREATE OR REPLACE FUNCTION public.sprzedaz_majatku_oznacz(
  p_firma UUID,
  p_faktura UUID,
  p_wpis UUID,
  p_oznacz BOOLEAN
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
  v_parent UUID;
  v_kolumna TEXT;
  v_zmian INTEGER;
BEGIN
  IF p_oznacz IS NULL OR num_nonnulls(p_faktura, p_wpis) <> 1 THEN
    RAISE EXCEPTION 'Exactly one source is required' USING ERRCODE = '22023';
  END IF;
  v_tenant := public.get_current_tenant_id();
  IF v_user IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'Marking an asset sale requires a session and an active organization' USING ERRCODE = '42501';
  END IF;
  IF p_firma IS DISTINCT FROM v_tenant THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'tenant');
  END IF;
  SELECT m.role INTO v_role
    FROM public.memberships AS m
   WHERE m.organization_id = v_tenant
     AND m.user_id = v_user
     AND m.status = 'active';
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'accountant') THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'role');
  END IF;

  -- Dokument innej firmy wygląda jak brak dokumentu.
  IF p_faktura IS NOT NULL THEN
    SELECT CASE WHEN i.invoice_kind = 'correction' OR i.invoice_type LIKE 'KOR%' THEN i.parent_invoice_id END INTO v_parent
      FROM public.invoices AS i
     WHERE i.id = p_faktura AND i.tenant_id = v_tenant AND i.direction = 'outgoing';
  ELSE
    SELECT w.kolumna INTO v_kolumna FROM public.ledger_manual_entries AS w WHERE w.id = p_wpis AND w.tenant_id = v_tenant;
  END IF;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'not_found');
  END IF;

  IF p_oznacz THEN
    IF v_parent IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'correction');
    END IF;
    -- KPiR: sprzedaż (k7, k8) i niezamortyzowana część rzeczy (k13); wpis ewidencji nie ma kolumny.
    IF v_kolumna NOT IN ('k7', 'k8', 'k13') THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'column');
    END IF;
    INSERT INTO public.sprzedaz_majatku (tenant_id, invoice_id, ledger_entry_id, oznaczyl)
    VALUES (v_tenant, p_faktura, p_wpis, v_user)
    ON CONFLICT DO NOTHING;
  ELSE
    DELETE FROM public.sprzedaz_majatku AS s
     WHERE s.tenant_id = v_tenant AND (s.invoice_id = p_faktura OR s.ledger_entry_id = p_wpis);
  END IF;
  GET DIAGNOSTICS v_zmian = ROW_COUNT;
  IF v_zmian = 0 THEN
    RETURN jsonb_build_object('status', 'unchanged');
  END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_tenant, v_user,
    CASE WHEN p_oznacz THEN 'asset_sale.marked' ELSE 'asset_sale.unmarked' END,
    CASE WHEN p_faktura IS NOT NULL THEN 'invoice' ELSE 'ledger_manual_entry' END,
    COALESCE(p_faktura, p_wpis),
    jsonb_build_object('role', v_role)
  );
  RETURN jsonb_build_object('status', CASE WHEN p_oznacz THEN 'marked' ELSE 'unmarked' END);
END;
$$;

REVOKE ALL ON FUNCTION public.sprzedaz_majatku_oznacz(UUID, UUID, UUID, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sprzedaz_majatku_oznacz(UUID, UUID, UUID, BOOLEAN) TO authenticated;

NOTIFY pgrst, 'reload schema';
