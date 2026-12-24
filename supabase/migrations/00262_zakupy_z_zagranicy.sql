-- ═══════════════════════════════════════════════════════════════
-- 00262: zakup bez VAT od firmy z zagranicy, odpowiedź przy koszcie (zadanie Z-101).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela i jedna funkcja.
-- Istniejących wierszy nie zmienia. Potrzebuje 00258 (pojazd_z_ue_stan).
--
-- VAT od takiego zakupu nalicza kupujący (art. 17 ust. 1 pkt 3-5 ustawy o VAT). Od odpowiedzi
-- zależy, czy miesiąc ma kwoty VAT i plik JPK_V7M, więc stoi w osobnej tabeli, a nie
-- w expenses, które firma zmienia wprost. Zapis idzie tylko przez funkcję: rola i biuro
-- jak przy samochodzie z UE, a dziennik w tej samej transakcji.
--
--   * odpowiedz: tak (sprzedawca spoza Polski, bez VAT na dokumencie), obcy_vat (na dokumencie
--     jest VAT innego kraju), nie (sprzedawca z Polski); NULL: bez odpowiedzi.
--   * dzien_uslugi: dzień usługi albo dostawy. Wiersz zastępuje dzień z odczytu zdjęcia,
--     także pusty (NULL: dokument go nie podaje).
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.zakupy_z_zagranicy (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id UUID NOT NULL REFERENCES public.expenses(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  odpowiedz TEXT,
  dzien_uslugi DATE,
  zmienil UUID REFERENCES public.users(id) ON DELETE SET NULL,
  zmieniono_o TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT zakupy_z_zagranicy_expense_key UNIQUE (expense_id),
  CONSTRAINT zakupy_z_zagranicy_odpowiedz_check CHECK (odpowiedz IN ('tak', 'obcy_vat', 'nie'))
);

CREATE INDEX IF NOT EXISTS idx_zakupy_z_zagranicy_tenant ON public.zakupy_z_zagranicy(tenant_id);

-- Zapisuje cały stan naraz. Oddaje: zapisano, bez_zmian (ponowienie) albo samochod (sprawę
-- prowadzi 00258). Cudzy koszt, koszt z KSeF, brak roli i klient firmy z biurem: 42501.
CREATE OR REPLACE FUNCTION public.zakup_z_zagranicy_zapisz(p_expense_id UUID, p_odpowiedz TEXT, p_dzien_uslugi DATE)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant UUID := public.get_current_tenant_id();
  v_user UUID := auth.uid();
  v_prawo RECORD;
  v_przed JSONB;
  v_po JSONB := jsonb_build_object('odpowiedz', p_odpowiedz, 'dzien_uslugi', p_dzien_uslugi);
BEGIN
  IF p_odpowiedz IS NOT NULL AND p_odpowiedz NOT IN ('tak', 'obcy_vat', 'nie') THEN
    RAISE EXCEPTION 'invalid_answer' USING ERRCODE = '22023';
  END IF;
  -- Blokada kosztu ustawia dwa kliknięcia w kolejkę.
  PERFORM 1 FROM public.expenses AS e WHERE e.id = p_expense_id AND e.tenant_id = v_tenant FOR UPDATE;
  -- moze_zamknac: właściciel, administrator albo księgowa, a w firmie z biurem tylko pracownik biura.
  SELECT s.* INTO v_prawo FROM public.pojazd_z_ue_stan(p_expense_id) AS s;
  IF v_prawo.moze_zamknac IS NOT TRUE THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF v_prawo.stan <> 'zwykly' THEN RETURN 'samochod'; END IF;

  SELECT jsonb_build_object('odpowiedz', z.odpowiedz, 'dzien_uslugi', z.dzien_uslugi) INTO v_przed
    FROM public.zakupy_z_zagranicy AS z WHERE z.expense_id = p_expense_id;
  IF v_przed = v_po THEN RETURN 'bez_zmian'; END IF;

  INSERT INTO public.zakupy_z_zagranicy AS z (expense_id, tenant_id, odpowiedz, dzien_uslugi, zmienil)
  VALUES (p_expense_id, v_tenant, p_odpowiedz, p_dzien_uslugi, v_user)
  ON CONFLICT (expense_id) DO UPDATE
     SET odpowiedz = EXCLUDED.odpowiedz, dzien_uslugi = EXCLUDED.dzien_uslugi, zmienil = EXCLUDED.zmienil, zmieniono_o = now();

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (v_tenant, v_user, 'expense.foreign_purchase_changed', 'expense', p_expense_id, jsonb_build_object('z', v_przed, 'na', v_po));
  RETURN 'zapisano';
END;
$$;

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.zakup_z_zagranicy_zapisz(UUID, TEXT, DATE) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.zakup_z_zagranicy_zapisz(UUID, TEXT, DATE) TO authenticated;

ALTER TABLE public.zakupy_z_zagranicy ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.zakupy_z_zagranicy FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.zakupy_z_zagranicy TO authenticated, service_role;

-- Ten sam warunek co expenses_select_own_tenant (00034): kto widzi koszt, widzi odpowiedź.
DROP POLICY IF EXISTS zakupy_z_zagranicy_select ON public.zakupy_z_zagranicy;
CREATE POLICY zakupy_z_zagranicy_select ON public.zakupy_z_zagranicy
  FOR SELECT TO authenticated
  USING (tenant_id = public.get_current_tenant_id());

NOTIFY pgrst, 'reload schema';
