-- ═══════════════════════════════════════════════════════════════
-- 00272: odpowiedzi o podstawę składek wyższą niż najniższa i o najniższą
-- pensję na etacie w ustawieniach podatkowych (zadanie Z-111 z docs/budowa/zadania.json)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Dwie kolumny bez wartości i funkcja księgowej
-- z dwoma nowymi parametrami. Potrzebuje 00255. Istniejące wiersze zostają bez
-- odpowiedzi, a wtedy program pokazuje „brak” z powodem, nie kwotę.
--
-- skladki_zus_zapisz (00255) ma być jedna, więc wersja z sześcioma parametrami
-- znika w tej samej transakcji, w której powstaje ta z ośmioma. Wywołanie
-- z poprzedniego wydania (sześć nazwanych parametrów) trafia w nową funkcję, bo
-- oba nowe mają wartość domyślną; co wtedy zapisuje, mówi komentarz w funkcji.
-- Poza tym funkcja robi to samo co w 00255: te same prawa, odmowy, blokada i ślad.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.tax_profiles ADD COLUMN IF NOT EXISTS zus_wyzsza_podstawa TEXT;
ALTER TABLE public.tax_profiles ADD COLUMN IF NOT EXISTS zus_najnizsza_pensja TEXT;

ALTER TABLE public.tax_profiles DROP CONSTRAINT IF EXISTS tax_profiles_zus_wyzsza_podstawa_check;
ALTER TABLE public.tax_profiles
  ADD CONSTRAINT tax_profiles_zus_wyzsza_podstawa_check CHECK (zus_wyzsza_podstawa IN ('nie', 'tak', 'nie_wiem'));

ALTER TABLE public.tax_profiles DROP CONSTRAINT IF EXISTS tax_profiles_zus_najnizsza_pensja_check;
ALTER TABLE public.tax_profiles
  ADD CONSTRAINT tax_profiles_zus_najnizsza_pensja_check CHECK (zus_najnizsza_pensja IN ('nie', 'tak', 'nie_wiem'));

COMMENT ON COLUMN public.tax_profiles.zus_wyzsza_podstawa IS
  'Podstawa składek społecznych wyższa niż najniższa (lib/ksiegowosc/skladki-pytania.ts). NULL = bez odpowiedzi albo etap bez tego pytania.';
COMMENT ON COLUMN public.tax_profiles.zus_najnizsza_pensja IS
  'Pensja z etatu to najniższa krajowa; liczy się tylko w roku valid_from, co sprawdza kod liczący kwoty, a nie baza. NULL = bez odpowiedzi albo ustawienia bez tego pytania.';

DROP FUNCTION IF EXISTS public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.skladki_zus_zapisz(
  p_od DATE,
  p_etap TEXT,
  p_etap_od DATE,
  p_chorobowe BOOLEAN,
  p_inne_osoby TEXT,
  p_wylaczenie_ulg TEXT,
  -- Poprzednie wydanie nie zna tych pytań: jego wywołanie dostaje wartość domyślną, nie NULL.
  p_wyzsza_podstawa TEXT DEFAULT 'bez_pytania',
  p_najnizsza_pensja TEXT DEFAULT 'bez_pytania'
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
  -- Bez odpowiedzi nie ma zapisu, a pytania o wyłączenie ulg i o podstawę stoją tylko przy dwóch etapach
  -- (lib/ksiegowosc/skladki-pytania.ts). Resztę wartości sprawdzają więzy tabeli.
  IF p_od IS NULL OR p_etap IS NULL OR p_chorobowe IS NULL OR p_inne_osoby IS NULL
     OR (p_etap IN ('ulga_na_start', 'preferencyjny')) <> (p_wylaczenie_ulg IS NOT NULL)
     OR (p_wyzsza_podstawa IS DISTINCT FROM 'bez_pytania'
         AND (p_etap IN ('pelny', 'preferencyjny')) <> (p_wyzsza_podstawa IS NOT NULL)) THEN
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
           zus_najnizsza_pensja = v_po.zus_najnizsza_pensja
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
        'wyzszaPodstawa', v_przed.zus_wyzsza_podstawa, 'najnizszaPensja', v_przed.zus_najnizsza_pensja
      ),
      'po', jsonb_build_object(
        'validFrom', v_po.valid_from, 'zusEtap', v_po.zus_etap, 'zusOd', v_po.zus_od,
        'chorobowe', v_po.chorobowe, 'inneOsoby', v_po.zus_inne_osoby, 'wylaczenieUlg', v_po.zus_wylaczenie_ulg,
        'wyzszaPodstawa', v_po.zus_wyzsza_podstawa, 'najnizszaPensja', v_po.zus_najnizsza_pensja
      )
    )
  );

  RETURN jsonb_build_object('status', 'saved', 'wersja', to_jsonb(v_po));
END;
$$;

COMMENT ON FUNCTION public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT, TEXT, TEXT) IS
  'Z-100, Z-111 (00255, 00272): księgowa aktywnej firmy zapisuje etap ZUS, jego datę, chorobowe i odpowiedzi od podanego dnia, z wpisem audit_logs; reszta wersji zostaje z obowiązującej w tym dniu. Tylko authenticated.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT, TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
