-- ═══════════════════════════════════════════════════════════════
-- 00294: odpowiedzi o inne tytuły do ubezpieczeń i o miesiąc ukończenia 55 albo 60 lat
-- w ustawieniach podatkowych (zadanie Z-150 z docs/budowa/zadania.json)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Dwie kolumny bez wartości i funkcja księgowej z dwoma
-- nowymi parametrami. Potrzebuje 00272. Istniejące wiersze zostają bez odpowiedzi,
-- a wtedy program pokazuje „brak” z powodem, nie kwotę.
--
-- Od tych odpowiedzi zależy składka na Fundusz Pracy (reguły R-0096-v2 i R-0104-v2).
-- Miesiąc jest bez płci i daty urodzenia. Rok przed 2010 odpada: to rok
-- urodzenia, a po nim program przestałby liczyć tę składkę (lib/ksiegowosc/skladki-pytania.ts).
-- Kto osiągnął ten wiek wcześniej, wpisuje 2010-01 i formularz to mówi: składki po tym miesiącu
-- i tak nie ma, więc wynik jest ten sam.
--
-- skladki_zus_zapisz ma być jedna, więc wersja z ośmioma parametrami (00272) znika w tej
-- samej transakcji, w której powstaje ta z dziesięcioma. Wywołanie z poprzedniego wydania
-- (osiem nazwanych parametrów) trafia w nową funkcję, bo oba nowe mają wartość domyślną.
-- Poza nowymi odpowiedziami ciało funkcji jest takie samo jak w 00272.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.tax_profiles ADD COLUMN IF NOT EXISTS zus_inne_tytuly TEXT;
ALTER TABLE public.tax_profiles ADD COLUMN IF NOT EXISTS zus_miesiac_wieku TEXT;

ALTER TABLE public.tax_profiles DROP CONSTRAINT IF EXISTS tax_profiles_zus_inne_tytuly_check;
ALTER TABLE public.tax_profiles
  ADD CONSTRAINT tax_profiles_zus_inne_tytuly_check CHECK (zus_inne_tytuly IN ('nie', 'tak', 'nie_wiem'));

ALTER TABLE public.tax_profiles DROP CONSTRAINT IF EXISTS tax_profiles_zus_miesiac_wieku_check;
ALTER TABLE public.tax_profiles
  ADD CONSTRAINT tax_profiles_zus_miesiac_wieku_check CHECK (zus_miesiac_wieku ~ '^(nie_wiem|20[1-9][0-9]-(0[1-9]|1[0-2]))$');

COMMENT ON COLUMN public.tax_profiles.zus_inne_tytuly IS
  'Inny tytuł do ubezpieczeń albo prawo do emerytury lub renty (lib/ksiegowosc/skladki-pytania.ts). NULL = bez odpowiedzi albo etap bez tego pytania.';
COMMENT ON COLUMN public.tax_profiles.zus_miesiac_wieku IS
  'Miesiąc (RRRR-MM), w którym właścicielka kończy 55 lat albo właściciel 60 lat, albo nie_wiem. NULL = bez odpowiedzi albo etap inny niż pełne składki.';

DROP FUNCTION IF EXISTS public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.skladki_zus_zapisz(
  p_od DATE,
  p_etap TEXT,
  p_etap_od DATE,
  p_chorobowe BOOLEAN,
  p_inne_osoby TEXT,
  p_wylaczenie_ulg TEXT,
  -- Poprzednie wydania nie znają kolejnych pytań: ich wywołanie dostaje wartość domyślną, nie NULL.
  p_wyzsza_podstawa TEXT DEFAULT 'bez_pytania',
  p_najnizsza_pensja TEXT DEFAULT 'bez_pytania',
  p_inne_tytuly TEXT DEFAULT 'bez_pytania',
  p_miesiac_wieku TEXT DEFAULT 'bez_pytania'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  -- Firma tylko z aktywnego członkostwa zalogowanego (00037); w cudzej NULL.
  v_tenant UUID := public.get_current_tenant_id();
  v_przed public.tax_profiles%ROWTYPE;
  v_po public.tax_profiles%ROWTYPE;
  v_pierwsza DATE;
  v_ta_sama_wersja BOOLEAN;
BEGIN
  -- Właściciel i administrator zapisują całe ustawienia zwykłą drogą.
  IF v_user IS NULL OR v_tenant IS NULL OR NOT public.has_org_role(v_tenant, 'accountant') THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  -- Bez odpowiedzi nie ma zapisu, a pytania o wyłączenie ulg, o podstawę, o inne tytuły i o wiek stoją tylko przy niektórych etapach
  -- (lib/ksiegowosc/skladki-pytania.ts). Resztę wartości sprawdzają więzy tabeli.
  IF p_od IS NULL OR p_etap IS NULL OR p_chorobowe IS NULL OR p_inne_osoby IS NULL
     OR (p_etap IN ('ulga_na_start', 'preferencyjny')) <> (p_wylaczenie_ulg IS NOT NULL)
     OR (p_wyzsza_podstawa IS DISTINCT FROM 'bez_pytania'
         AND (p_etap IN ('pelny', 'preferencyjny')) <> (p_wyzsza_podstawa IS NOT NULL))
     OR (p_inne_tytuly IS DISTINCT FROM 'bez_pytania'
         AND (p_etap IN ('pelny', 'preferencyjny')) <> (p_inne_tytuly IS NOT NULL))
     OR (p_miesiac_wieku IS DISTINCT FROM 'bez_pytania'
         AND (p_etap = 'pelny') <> (p_miesiac_wieku IS NOT NULL)) THEN
    RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023';
  END IF;

  -- Zapisy ustawień idą po kolei, także zwykły zapis właściciela: inaczej kopia mogłaby wziąć
  -- stawkę sprzed jego zmiany, a drugie kliknięcie dopisać drugi ślad. Odczytów to nie wstrzymuje.
  LOCK TABLE public.tax_profiles IN SHARE ROW EXCLUSIVE MODE;

  SELECT p.* INTO v_przed
    FROM public.tax_profiles AS p
   WHERE p.tenant_id = v_tenant AND p.valid_from <= p_od
   ORDER BY p.valid_from DESC
   LIMIT 1;
  IF NOT FOUND THEN
    SELECT min(p.valid_from) INTO v_pierwsza FROM public.tax_profiles AS p WHERE p.tenant_id = v_tenant;
    IF v_pierwsza IS NULL THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'no_settings');
    END IF;
    RETURN jsonb_build_object('status', 'refused', 'code', 'before_first', 'first_from', v_pierwsza);
  END IF;

  -- Pytanie o najniższą pensję stoi tylko przy ryczałcie i etacie obok, a formę zna dopiero ta wersja.
  IF p_najnizsza_pensja IS DISTINCT FROM 'bez_pytania'
     AND (p_etap = 'etat_obok' AND v_przed.forma = 'ryczalt') <> (p_najnizsza_pensja IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023';
  END IF;

  -- Poprzednie wydanie zostawia odpowiedź tylko w tej samej wersji i przy tym samym etapie. Nowa wersja jest
  -- bez odpowiedzi: „nie” o pensji z zeszłego roku nie może przejść na rok z inną płacą minimalną.
  v_ta_sama_wersja := v_przed.valid_from = p_od AND v_przed.zus_etap = p_etap;

  v_po := v_przed;
  v_po.zus_etap := p_etap;
  v_po.zus_od := p_etap_od;
  v_po.chorobowe := p_chorobowe;
  v_po.zus_inne_osoby := p_inne_osoby;
  v_po.zus_wylaczenie_ulg := p_wylaczenie_ulg;
  v_po.zus_wyzsza_podstawa := CASE
    WHEN p_wyzsza_podstawa IS DISTINCT FROM 'bez_pytania' THEN p_wyzsza_podstawa
    WHEN v_ta_sama_wersja THEN v_przed.zus_wyzsza_podstawa
  END;
  v_po.zus_najnizsza_pensja := CASE
    WHEN p_najnizsza_pensja IS DISTINCT FROM 'bez_pytania' THEN p_najnizsza_pensja
    WHEN v_ta_sama_wersja THEN v_przed.zus_najnizsza_pensja
  END;
  v_po.zus_inne_tytuly := CASE
    WHEN p_inne_tytuly IS DISTINCT FROM 'bez_pytania' THEN p_inne_tytuly
    WHEN v_ta_sama_wersja THEN v_przed.zus_inne_tytuly
  END;
  v_po.zus_miesiac_wieku := CASE
    WHEN p_miesiac_wieku IS DISTINCT FROM 'bez_pytania' THEN p_miesiac_wieku
    WHEN v_ta_sama_wersja THEN v_przed.zus_miesiac_wieku
  END;

  IF v_przed.valid_from = p_od THEN
    -- Drugie kliknięcie: ta wersja ma już te same składki.
    IF v_po IS NOT DISTINCT FROM v_przed THEN
      RETURN jsonb_build_object('status', 'exists', 'wersja', to_jsonb(v_przed));
    END IF;
    UPDATE public.tax_profiles AS p
       SET zus_etap = v_po.zus_etap,
           zus_od = v_po.zus_od,
           chorobowe = v_po.chorobowe,
           zus_inne_osoby = v_po.zus_inne_osoby,
           zus_wylaczenie_ulg = v_po.zus_wylaczenie_ulg,
           zus_wyzsza_podstawa = v_po.zus_wyzsza_podstawa,
           zus_najnizsza_pensja = v_po.zus_najnizsza_pensja,
           zus_inne_tytuly = v_po.zus_inne_tytuly,
           zus_miesiac_wieku = v_po.zus_miesiac_wieku
     WHERE p.id = v_przed.id
    RETURNING p.* INTO v_po;
  ELSE
    v_po.id := gen_random_uuid();
    v_po.valid_from := p_od;
    v_po.created_by := v_user;
    v_po.created_at := now();
    v_po.updated_at := now();
    -- Cały wiersz, więc kolumna dodana później też przejdzie z poprzedniej wersji.
    INSERT INTO public.tax_profiles SELECT v_po.*;
  END IF;

  -- Klucze jak we wpisie właściciela (app/actions/ksiegowosc-profil.ts), tylko część o składkach.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_tenant, v_user, 'tax_profile.saved', 'tax_profile', v_po.id,
    jsonb_build_object(
      'role', 'accountant',
      'zakres', 'skladki_zus',
      'validFrom', p_od,
      'przed', jsonb_build_object(
        'validFrom', v_przed.valid_from, 'zusEtap', v_przed.zus_etap, 'zusOd', v_przed.zus_od,
        'chorobowe', v_przed.chorobowe, 'inneOsoby', v_przed.zus_inne_osoby, 'wylaczenieUlg', v_przed.zus_wylaczenie_ulg,
        'wyzszaPodstawa', v_przed.zus_wyzsza_podstawa, 'najnizszaPensja', v_przed.zus_najnizsza_pensja,
        'inneTytuly', v_przed.zus_inne_tytuly, 'miesiacWieku', v_przed.zus_miesiac_wieku
      ),
      'po', jsonb_build_object(
        'validFrom', v_po.valid_from, 'zusEtap', v_po.zus_etap, 'zusOd', v_po.zus_od,
        'chorobowe', v_po.chorobowe, 'inneOsoby', v_po.zus_inne_osoby, 'wylaczenieUlg', v_po.zus_wylaczenie_ulg,
        'wyzszaPodstawa', v_po.zus_wyzsza_podstawa, 'najnizszaPensja', v_po.zus_najnizsza_pensja,
        'inneTytuly', v_po.zus_inne_tytuly, 'miesiacWieku', v_po.zus_miesiac_wieku
      )
    )
  );

  RETURN jsonb_build_object('status', 'saved', 'wersja', to_jsonb(v_po));
END;
$$;

COMMENT ON FUNCTION public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) IS
  'Z-100, Z-111, Z-150 (00255, 00272, 00294): księgowa aktywnej firmy zapisuje etap ZUS, jego datę, chorobowe i odpowiedzi od podanego dnia, z wpisem audit_logs; reszta wersji zostaje z obowiązującej w tym dniu. Tylko authenticated.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
