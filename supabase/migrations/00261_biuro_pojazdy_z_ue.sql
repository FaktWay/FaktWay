-- ═══════════════════════════════════════════════════════════════
-- 00261: samochody z innego kraju UE na „Dziś” biura (zadanie Z-093).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00258. Bez zmiany tabel i danych: nowa funkcja
-- odczytu i nowe ciało pojazd_z_ue_zapisz z 00258 (te same argumenty, wynik i prawa).
--
-- W firmie z biurem sprawę, która czeka, wyłącza już tylko pracownik biura: inaczej
-- znikałaby z „Dziś” bez śladu dla biura, a część terminów to tylko 14 dni.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.pojazd_z_ue_zapisz(p_expense_id UUID, p_stan TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant UUID := public.get_current_tenant_id();
  v_user UUID := auth.uid();
  v_jest RECORD;
BEGIN
  IF p_stan IS NULL OR p_stan NOT IN ('czeka', 'zalatwione', 'zwykly') THEN
    RAISE EXCEPTION 'invalid_state' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.expenses AS e WHERE e.id = p_expense_id AND e.tenant_id = v_tenant FOR UPDATE;
  -- Osobne zapytanie po blokadzie, żeby widzieć stan zapisany przez poprzednie kliknięcie.
  SELECT s.* INTO v_jest FROM public.pojazd_z_ue_stan(p_expense_id) AS s;
  IF v_jest.moze_zmienic IS NOT TRUE THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;

  IF v_jest.stan = p_stan THEN RETURN 'bez_zmian'; END IF;
  -- Zmiana od 00258: w firmie z biurem klient tylko włącza. Sprawę, która czeka albo jest załatwiona,
  -- zdejmuje, zamyka i otwiera biuro. W firmie bez biura moze_zamknac ma też właściciel,
  -- administrator i księgowa, więc tam nic się nie zmienia.
  IF (p_stan = 'zalatwione' OR v_jest.stan <> 'zwykly') AND NOT v_jest.moze_zamknac THEN
    RETURN 'tylko_biuro';
  END IF;
  IF p_stan = 'zalatwione' AND v_jest.stan <> 'czeka' THEN RETURN 'nie_czeka'; END IF;

  INSERT INTO public.pojazdy_z_ue AS p (expense_id, tenant_id, stan, zmienil)
  VALUES (p_expense_id, v_tenant, p_stan, v_user)
  ON CONFLICT (expense_id) DO UPDATE
     SET stan = EXCLUDED.stan, zmienil = EXCLUDED.zmienil, zmieniono_o = now();

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (v_tenant, v_user, 'expense.eu_vehicle_changed', 'expense', p_expense_id,
          jsonb_build_object('z', v_jest.stan, 'na', p_stan));
  RETURN 'zapisano';
END;
$$;

-- Czekające sprawy wszystkich klientów biura zalogowanego, bez względu na miesiąc. Firmy daje
-- moi_klienci_biura(), więc klient, do którego pracownik stracił dostęp, wypada. Koszt nie zależy od środowiska KSeF.
CREATE OR REPLACE FUNCTION public.biuro_pojazdy_z_ue()
RETURNS TABLE (tenant_id UUID, nazwa TEXT, expense_id UUID, dokument TEXT, data DATE)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT f.tenant_id, t.name::text, e.id, e.document_number::text, e.issue_date
    FROM public.moi_klienci_biura() AS f
    JOIN public.tenants AS t ON t.id = f.tenant_id
    JOIN public.pojazdy_z_ue AS p ON p.tenant_id = f.tenant_id AND p.stan = 'czeka'
    JOIN public.expenses AS e ON e.id = p.expense_id AND e.tenant_id = p.tenant_id
   ORDER BY e.issue_date, t.name, e.id;
$$;

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_pojazdy_z_ue() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_pojazdy_z_ue() TO authenticated;

NOTIFY pgrst, 'reload schema';
