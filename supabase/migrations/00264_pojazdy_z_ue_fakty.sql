-- ═══════════════════════════════════════════════════════════════
-- 00264: fakty o samochodzie z innego kraju UE (zadanie Z-095, reguła R-0095-v7).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00258. Addytywna: dwie nowe kolumny (NULL)
-- i jedna funkcja. Istniejących wierszy nie zmienia.
--
-- pojazdy_z_ue.fakty (00258) wypełnia w „Miesiącu klienta” pracownik biura. Znaczenie
-- odpowiedzi zna program (lib/ksiegowosc/pojazd-z-ue-fakty.ts), baza pilnuje dostępu,
-- rozmiaru i tego, żeby zapis nie skasował po cichu faktów zapisanych przez kogoś innego.
-- Stanu sprawy ani „braku” VAT i JPK_V7M fakty nie zmieniają.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.pojazdy_z_ue
  ADD COLUMN IF NOT EXISTS fakty_zmieniono_o TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS fakty_zmienil UUID REFERENCES public.users(id) ON DELETE SET NULL;

-- p_znane: fakty_zmieniono_o, które widział piszący (NULL: nikt jeszcze nie zapisał).
-- Oddaje {status, zmieniono_o}: zapisano, bez_zmian (ponowienie), zmienione (ktoś zapisał
-- w międzyczasie co innego) albo nie_ma_sprawy. Brak dostępu: 42501.
CREATE OR REPLACE FUNCTION public.biuro_pojazd_z_ue_zapisz_fakty(
  p_tenant UUID,
  p_expense_id UUID,
  p_fakty JSONB,
  p_znane TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_jest public.pojazdy_z_ue%ROWTYPE;
  v_teraz TIMESTAMPTZ := clock_timestamp();
BEGIN
  -- Pracownik biura tego klienta, z tą samą rolą, której wymaga zamknięcie sprawy (00258).
  IF NOT EXISTS (
    SELECT 1
      FROM public.moi_klienci_biura() AS f
      JOIN public.memberships AS m
        ON m.organization_id = f.tenant_id AND m.user_id = v_user AND m.status = 'active'
       AND m.role IN ('owner', 'admin', 'accountant')
     WHERE f.tenant_id = p_tenant
  ) THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF p_fakty IS NULL OR jsonb_typeof(p_fakty) <> 'object' OR char_length(p_fakty::text) > 5000 THEN
    RAISE EXCEPTION 'invalid_facts' USING ERRCODE = '22023';
  END IF;

  -- Kluczy i wartości baza nie sprawdza: przy odczycie czytajFakty() zamienia obce na „nie wiem”, a to nie daje terminu.
  -- Blokada ustawia dwa zapisy w kolejkę, więc drugi widzi fakty pierwszego.
  SELECT * INTO v_jest FROM public.pojazdy_z_ue AS p
   WHERE p.expense_id = p_expense_id AND p.tenant_id = p_tenant AND p.stan IN ('czeka', 'zalatwione')
     FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'nie_ma_sprawy'); END IF;
  IF v_jest.fakty = p_fakty THEN
    RETURN jsonb_build_object('status', 'bez_zmian', 'zmieniono_o', v_jest.fakty_zmieniono_o);
  END IF;
  IF v_jest.fakty_zmieniono_o IS DISTINCT FROM p_znane THEN
    RETURN jsonb_build_object('status', 'zmienione');
  END IF;

  UPDATE public.pojazdy_z_ue AS p
     SET fakty = p_fakty, fakty_zmienil = v_user, fakty_zmieniono_o = v_teraz
   WHERE p.id = v_jest.id;

  -- fakty mają NOT NULL i domyślne {} (00258), więc suma obiektów nie da NULL.
  -- W dzienniku same nazwy zmienionych pytań: VIN i numer rejestracyjny zostają przy sprawie.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (p_tenant, v_user, 'expense.eu_vehicle_facts_changed', 'expense', p_expense_id,
          jsonb_build_object('zmienione', (
            SELECT COALESCE(jsonb_agg(k ORDER BY k), '[]'::jsonb)
              FROM jsonb_object_keys(v_jest.fakty || p_fakty) AS k
             WHERE v_jest.fakty ->> k IS DISTINCT FROM p_fakty ->> k
          )));
  RETURN jsonb_build_object('status', 'zapisano', 'zmieniono_o', v_teraz);
END;
$$;

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_pojazd_z_ue_zapisz_fakty(UUID, UUID, JSONB, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_pojazd_z_ue_zapisz_fakty(UUID, UUID, JSONB, TIMESTAMPTZ) TO authenticated;

NOTIFY pgrst, 'reload schema';
