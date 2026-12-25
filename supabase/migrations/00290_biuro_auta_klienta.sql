-- ═══════════════════════════════════════════════════════════════
-- 00290: auta klienta wpisane przez biuro (zadanie Z-137).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna kolumna z wartością domyślną i jedna nowa funkcja.
-- Poprzednie wydanie kolumny nie czyta i działa bez zmian.
--
-- Z tych nazw program układa odpowiedzi w pytaniu „Do którego auta?” o koszt paliwa. Należą do powiązania biura
-- z firmą, więc znikają razem z nim (odpięcie firmy usuwa wiersz), a następne biuro wpisuje swoje.
-- Czyta je tylko biuro tej firmy: polityka biuro_klienci_select z 00243 się nie zmienia, a klient widzi nazwy
-- dopiero w pytaniu.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.biuro_klienci ADD COLUMN IF NOT EXISTS auta TEXT[] NOT NULL DEFAULT '{}'
  CONSTRAINT biuro_klienci_auta_check CHECK (cardinality(auta) <= 5 AND array_position(auta, NULL) IS NULL);

CREATE OR REPLACE FUNCTION public.biuro_zapisz_auta(p_tenant UUID, p_auta TEXT[])
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_biuro UUID;
  v_auta TEXT[];
  v_stare TEXT[];
BEGIN
  -- moi_klienci_biura() sprawdza też drugi krok logowania (00277). Nieistniejąca firma daje tę samą odmowę co cudza.
  SELECT f.biuro_id INTO v_biuro FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = p_tenant;
  IF v_biuro IS NULL THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;

  -- Osobne IF: array_position nie przyjmuje tablicy tablic. Pusta lista usuwa nazwy.
  IF p_auta IS NULL OR array_ndims(p_auta) > 1 THEN
    RAISE EXCEPTION 'invalid_vehicles' USING ERRCODE = '22023';
  END IF;
  IF cardinality(p_auta) > 5 OR array_position(p_auta, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid_vehicles' USING ERRCODE = '22023';
  END IF;
  SELECT COALESCE(array_agg(btrim(regexp_replace(a.nazwa, '\s+', ' ', 'g')) ORDER BY a.nr), '{}'::TEXT[]) INTO v_auta
    FROM unnest(p_auta) WITH ORDINALITY AS a(nazwa, nr);
  -- „Bus” i „bus” to dla klienta ta sama odpowiedź.
  IF EXISTS (SELECT 1 FROM unnest(v_auta) AS a(nazwa) WHERE char_length(a.nazwa) NOT BETWEEN 1 AND 60)
     OR (SELECT count(DISTINCT lower(a.nazwa)) FROM unnest(v_auta) AS a(nazwa)) <> cardinality(v_auta) THEN
    RAISE EXCEPTION 'invalid_vehicles' USING ERRCODE = '22023';
  END IF;

  SELECT k.auta INTO v_stare FROM public.biuro_klienci AS k
   WHERE k.tenant_id = p_tenant AND k.biuro_id = v_biuro FOR UPDATE;
  -- Firmę odpięto przed chwilą: odmowa, a nie udany zapis donikąd.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  -- Ponowienie z tymi samymi nazwami nic nie zmienia i nie dopisuje dziennika.
  IF v_stare = v_auta THEN RETURN; END IF;

  UPDATE public.biuro_klienci AS k SET auta = v_auta WHERE k.tenant_id = p_tenant AND k.biuro_id = v_biuro;

  -- Bez nazw: dziennik zostaje dłużej niż powiązanie, a w nazwie bywa numer rejestracyjny.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (p_tenant, v_user, 'biuro.vehicles_saved', 'tenant', p_tenant, jsonb_build_object('liczba', cardinality(v_auta)));
END;
$$;

COMMENT ON COLUMN public.biuro_klienci.auta IS
  '00290: nazwy aut klienta wpisane przez biuro, od 0 do 5. Odpowiedzi w pytaniu „Do którego auta?”.';
COMMENT ON FUNCTION public.biuro_zapisz_auta(UUID, TEXT[]) IS
  '00290: zastępuje nazwy aut klienta (0-5 różnych, do 60 znaków). Tylko pracownik biura z aktywnym membership w firmie.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_zapisz_auta(UUID, TEXT[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_zapisz_auta(UUID, TEXT[]) TO authenticated;

NOTIFY pgrst, 'reload schema';
