-- ═══════════════════════════════════════════════════════════════
-- 00252: oznaczenie sprzedaży rzeczy używanej w firmie (zadanie Z-087,
-- docs/budowa/zadania.json; reguły R-0002-v1, R-0040-v1 i R-0042-v2)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Nowa tabela, indeks, polityka RLS
-- i jedna funkcja; bez DROP tabel i kolumn, bez zmiany istniejących danych.
-- Bez tej migracji miesiąc liczy się jak dotąd, a przełącznika nie widać.
--
-- Składki zdrowotnej przedsiębiorcy nie liczy się od sprzedaży rzeczy
-- używanych w firmie (auto, maszyna, laptop), a przy skali i podatku liniowym
-- także od niezamortyzowanej części takiej rzeczy w kosztach (art. 81
-- ust. 2zd ustawy o świadczeniach opieki zdrowotnej). Program nie wie, która
-- sprzedaż jest taka, więc oznacza ją człowiek. Oznaczenie zmienia tylko
-- podstawę składki zdrowotnej (lib/ksiegowosc/ten-miesiac.ts): ewidencja,
-- KPiR, podatek i VAT zostają bez zmian.
--
-- 1. sprzedaz_majatku: jeden wiersz na oznaczoną fakturę sprzedaży albo wpis
--    ręczny (dokładnie jedno z dwóch). Brak wiersza to brak oznaczenia. Wiersz
--    znika razem z fakturą, wpisem albo firmą, a po usunięciu konta zostaje
--    bez osoby.
-- 2. Odczyt: członkowie aktywnej firmy. Klucz użytkownika ma na tabeli tylko
--    SELECT; zapis wyłącznie przez sprzedaz_majatku_oznacz.
-- 3. sprzedaz_majatku_oznacz(): oznacza i cofa właściciel, administrator
--    i księgowa (także pracownik biura, który ma w firmie tę rolę) aktywnej
--    firmy. p_firma to firma, dla której wyrenderowano kartę: inna niż aktywna
--    to odmowa. Korekta z fakturą pierwotną idzie za nią, więc osobno się jej
--    nie oznacza. Zmiana i wiersz audit_logs są w jednej transakcji, a drugie
--    takie samo kliknięcie zwraca unchanged bez audytu.
--
-- audit_logs: ip_address i user_agent zostają puste jak w 00158 i 00214 (baza
-- nie zna adresu klienta).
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
  'Sprzedaż rzeczy używanej w firmie (Z-087): faktury i wpisy ręczne pominięte w podstawie składki zdrowotnej. Zapis tylko przez sprzedaz_majatku_oznacz (00252); nie wpływa na ewidencję, KPiR, podatek ani VAT.';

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

-- ─── Oznaczenie i cofnięcie ───
-- Zwraca status: marked, unmarked, unchanged albo refused z kodem (tenant,
-- role, not_found, correction).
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
  v_zmian INTEGER;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Marking an asset sale requires a session' USING ERRCODE = '42501';
  END IF;
  IF p_oznacz IS NULL OR num_nonnulls(p_faktura, p_wpis) <> 1 THEN
    RAISE EXCEPTION 'Exactly one source is required' USING ERRCODE = '22023';
  END IF;
  v_tenant := public.get_current_tenant_id();
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'No active organization' USING ERRCODE = '42501';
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
    PERFORM 1 FROM public.ledger_manual_entries AS w WHERE w.id = p_wpis AND w.tenant_id = v_tenant;
  END IF;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'not_found');
  END IF;

  IF p_oznacz THEN
    IF v_parent IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'correction');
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

COMMENT ON FUNCTION public.sprzedaz_majatku_oznacz(UUID, UUID, UUID, BOOLEAN) IS
  'Sprzedaż rzeczy używanej w firmie (Z-087, 00252): oznacza albo cofa jedną fakturę sprzedaży albo wpis ręczny aktywnej firmy, z wpisem audit_logs; owner, admin, accountant. Tylko authenticated.';

REVOKE ALL ON FUNCTION public.sprzedaz_majatku_oznacz(UUID, UUID, UUID, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sprzedaz_majatku_oznacz(UUID, UUID, UUID, BOOLEAN) TO authenticated;

NOTIFY pgrst, 'reload schema';
