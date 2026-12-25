-- ═══════════════════════════════════════════════════════════════
-- 00292: „Cofnij” przy sprawdzonej pozycji miesiąca klienta (zadanie Z-147).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: dwie nowe funkcje, bez zmiany tabel i danych.
-- Poprzednie wydanie ich nie woła i działa bez zmian.
--
-- Odwrotność biuro_sprawdz_wyjatek (00244), z tym samym dostępem. Lista kluczy, a nie jeden, bo tę samą pozycję
-- zamyka czasem kilka zapisanych kluczy (np. koszt sprawdzony drugi raz po odpowiedzi „nie wiem”), a zdjęcie
-- tylko części zostawiłoby ją zamkniętą. Po zatwierdzeniu miesiąca odmawia: zatwierdzenie opiera się na tym,
-- co biuro sprawdziło. Dlatego zatwierdzenie dostaje listę sprawdzonych pozycji z odczytu aplikacji
-- (biuro_zatwierdz_miesiac_sprawdzony) i odmawia, gdy którąś cofnięto przed zapisem.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.biuro_cofnij_wyjatek(
  p_tenant UUID,
  p_miesiac DATE,
  p_klucze TEXT[]
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_biuro UUID;
  v_zatwierdzono TIMESTAMPTZ;
  v_zapisane TEXT[];
  v_zostaje TEXT[];
  v_zdjete TEXT[];
BEGIN
  -- moi_klienci_biura() sprawdza też drugi krok logowania (00277). Nieistniejąca firma daje tę samą odmowę co cudza.
  SELECT f.biuro_id INTO v_biuro FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = p_tenant;
  IF v_biuro IS NULL THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  -- Osobne IF: array_position nie przyjmuje tablicy tablic. Z NULL na liście warunek niżej zgubiłby cudze klucze.
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1 OR p_klucze IS NULL OR array_ndims(p_klucze) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'invalid_month_or_value' USING ERRCODE = '22023';
  END IF;
  IF cardinality(p_klucze) > 50 OR array_position(p_klucze, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid_month_or_value' USING ERRCODE = '22023';
  END IF;

  -- Blokada wiersza: „Sprawdzone” i „Cofnij” idą po kolei, a zatwierdzenie zapisane wcześniej tu już widać.
  SELECT bm.zatwierdzono_o, bm.sprawdzone_wyjatki INTO v_zatwierdzono, v_zapisane
    FROM public.biuro_miesiace AS bm
   WHERE bm.tenant_id = p_tenant AND bm.miesiac = p_miesiac
     FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF v_zatwierdzono IS NOT NULL THEN
    RAISE EXCEPTION 'month_approved' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(array_agg(z.klucz ORDER BY z.nr) FILTER (WHERE z.klucz <> ALL (p_klucze)), '{}'::TEXT[]),
         COALESCE(array_agg(z.klucz ORDER BY z.nr) FILTER (WHERE z.klucz = ANY (p_klucze)), '{}'::TEXT[])
    INTO v_zostaje, v_zdjete
    FROM unnest(v_zapisane) WITH ORDINALITY AS z(klucz, nr);
  -- Ponowienie nic nie zmienia i nie dopisuje dziennika.
  IF cardinality(v_zdjete) = 0 THEN RETURN; END IF;

  -- Potwierdzony przychód od stycznia działa w całym roku (lib/biuro/przychod-od-stycznia.ts), więc opiera się na nim
  -- zdrowotna z każdego zatwierdzonego miesiąca tego roku, nie tylko z tego, w którym go kliknięto.
  IF EXISTS (SELECT 1 FROM unnest(v_zdjete) AS z(klucz) WHERE z.klucz LIKE 'przychod-od-stycznia:%')
     AND EXISTS (
       SELECT 1 FROM public.biuro_miesiace AS bm
        WHERE bm.tenant_id = p_tenant AND bm.zatwierdzono_o IS NOT NULL
          AND date_trunc('year', bm.miesiac) = date_trunc('year', p_miesiac)
     ) THEN
    RAISE EXCEPTION 'month_approved' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.biuro_miesiace AS bm
     SET biuro_id = v_biuro, sprawdzone_wyjatki = v_zostaje
   WHERE bm.tenant_id = p_tenant AND bm.miesiac = p_miesiac;

  -- Tylko klucze, które naprawdę były zapisane: nie ma w nich nazwy dostawcy ani NIP-u (lib/biuro/wyjatki.ts).
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    p_tenant, v_user, 'biuro.exception_reopened', 'tenant', p_tenant,
    jsonb_build_object('miesiac', p_miesiac, 'klucze', to_jsonb(v_zdjete))
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.biuro_zatwierdz_miesiac_sprawdzony(
  p_tenant UUID,
  p_miesiac DATE,
  p_kwoty JSONB,
  p_dokumenty JSONB,
  p_sprawdzone TEXT[]
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_wersja INTEGER;
  v_klucz TEXT;
BEGIN
  -- Dostęp, warunki, zapis i dziennik są w tej funkcji (00287), a jej wiersz miesiąca zostaje zablokowany do końca
  -- transakcji. Odmowa niżej cofa wszystko.
  v_wersja := public.biuro_zatwierdz_miesiac_z_dokumentami(p_tenant, p_miesiac, p_kwoty, p_dokumenty);
  IF p_sprawdzone IS NULL THEN
    RAISE EXCEPTION 'invalid_month_or_value' USING ERRCODE = '22023';
  END IF;

  -- FOR SHARE czeka na „Cofnij” w toku i czyta wiersz po nim, a następne „Cofnij” czeka na to zatwierdzenie i już
  -- je widzi. Przychód od stycznia bywa potwierdzony w innym miesiącu tego roku, inne pozycje tylko w swoim.
  FOREACH v_klucz IN ARRAY p_sprawdzone LOOP
    PERFORM 1
       FROM public.biuro_miesiace AS bm
      WHERE bm.tenant_id = p_tenant AND v_klucz = ANY (bm.sprawdzone_wyjatki)
        AND CASE WHEN v_klucz LIKE 'przychod-od-stycznia:%'
              THEN date_trunc('year', bm.miesiac) = date_trunc('year', p_miesiac)
              ELSE bm.miesiac = p_miesiac END
        FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'amounts_changed' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  RETURN v_wersja;
END;
$$;

COMMENT ON FUNCTION public.biuro_zatwierdz_miesiac_sprawdzony(UUID, DATE, JSONB, JSONB, TEXT[]) IS
  '00292: biuro_zatwierdz_miesiac_z_dokumentami, które odmawia (amounts_changed), gdy pozycji sprawdzonej przy odczycie już nie ma. Tylko pracownik biura z aktywnym membership w firmie.';
COMMENT ON FUNCTION public.biuro_cofnij_wyjatek(UUID, DATE, TEXT[]) IS
  '00292: zdejmuje klucze sprawdzonej pozycji, dopóki miesiąc nie jest zatwierdzony, a przychód od stycznia, dopóki żaden miesiąc roku nie jest (month_approved); tylko pracownik biura z aktywnym membership w firmie.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_cofnij_wyjatek(UUID, DATE, TEXT[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_cofnij_wyjatek(UUID, DATE, TEXT[]) TO authenticated;
REVOKE ALL ON FUNCTION public.biuro_zatwierdz_miesiac_sprawdzony(UUID, DATE, JSONB, JSONB, TEXT[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_zatwierdz_miesiac_sprawdzony(UUID, DATE, JSONB, JSONB, TEXT[]) TO authenticated;

NOTIFY pgrst, 'reload schema';
