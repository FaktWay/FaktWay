-- ═══════════════════════════════════════════════════════════════
-- 00255: księgowa zapisuje część „Składki ZUS” w ustawieniach podatkowych
-- firmy (zadanie Z-100 z docs/budowa/zadania.json)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa funkcja, bez zmiany
-- tabel, danych i polityk. Potrzebuje 00253.
--
-- Zwykły zapis do tax_profiles zostaje tylko dla właściciela i administratora
-- (00166). RLS nie odróżnia kolumn, dlatego księgowa (rola accountant, także
-- pracownik biura w firmie klienta) dostaje funkcję, która przyjmuje wyłącznie
-- etap, jego datę, chorobowe i dwie odpowiedzi. Forma, stawka ryczałtu, najem,
-- rachunek składkowy i każda inna kolumna przechodzą z wersji obowiązującej
-- w podanym dniu, więc zapis ich nie zmienia.
--
-- Bez wersji obowiązującej w tym dniu nie ma skąd wziąć formy opodatkowania:
-- funkcja odmawia i mówi dlaczego (no_settings, before_first).
--
-- Każdy etap wolno zapisać przy każdej z trzech form programu (ryczałt, skala,
-- liniowy), tak samo jak właścicielowi. Ustawa o systemie ubezpieczeń społecznych
-- (Dz.U. 2025 poz. 350) uzależnia od formy tylko Mały ZUS plus i tylko przy karcie
-- podatkowej ze zwolnieniem z VAT (art. 18c ust. 11 pkt 1), a karty program nie ma.
-- Przy ryczałcie Mały ZUS plus przysługuje: art. 18c ust. 12 pkt 2 podaje dla niego
-- dochód (połowa przychodu). Kwoty przy tym etapie program i tak nie liczy (Z-099).
-- Wyłącznik modułu sprawdza akcja, nie baza, tak jak przy zapisie właściciela.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.skladki_zus_zapisz(
  p_od DATE,
  p_etap TEXT,
  p_etap_od DATE,
  p_chorobowe BOOLEAN,
  p_inne_osoby TEXT,
  p_wylaczenie_ulg TEXT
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
BEGIN
  -- Właściciel i administrator zapisują całe ustawienia zwykłą drogą.
  IF v_user IS NULL OR v_tenant IS NULL OR NOT public.has_org_role(v_tenant, 'accountant') THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  -- Bez odpowiedzi nie ma zapisu, a pytanie o wyłączenie ulg stoi tylko przy dwóch etapach
  -- (pytaniaEtapu w lib/ksiegowosc/skladki-pytania.ts). Resztę wartości sprawdzają więzy tabeli.
  IF p_od IS NULL OR p_etap IS NULL OR p_chorobowe IS NULL OR p_inne_osoby IS NULL
     OR (p_etap IN ('ulga_na_start', 'preferencyjny')) <> (p_wylaczenie_ulg IS NOT NULL) THEN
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

  v_po := v_przed;
  v_po.zus_etap := p_etap;
  v_po.zus_od := p_etap_od;
  v_po.chorobowe := p_chorobowe;
  v_po.zus_inne_osoby := p_inne_osoby;
  v_po.zus_wylaczenie_ulg := p_wylaczenie_ulg;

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
           zus_wylaczenie_ulg = v_po.zus_wylaczenie_ulg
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
        'chorobowe', v_przed.chorobowe, 'inneOsoby', v_przed.zus_inne_osoby, 'wylaczenieUlg', v_przed.zus_wylaczenie_ulg
      ),
      'po', jsonb_build_object(
        'validFrom', v_po.valid_from, 'zusEtap', v_po.zus_etap, 'zusOd', v_po.zus_od,
        'chorobowe', v_po.chorobowe, 'inneOsoby', v_po.zus_inne_osoby, 'wylaczenieUlg', v_po.zus_wylaczenie_ulg
      )
    )
  );

  RETURN jsonb_build_object('status', 'saved', 'wersja', to_jsonb(v_po));
END;
$$;

COMMENT ON FUNCTION public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT) IS
  'Z-100 (00255): księgowa aktywnej firmy zapisuje etap ZUS, jego datę, chorobowe i odpowiedzi od podanego dnia, z wpisem audit_logs; reszta wersji zostaje z obowiązującej w tym dniu. Tylko authenticated.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.skladki_zus_zapisz(DATE, TEXT, DATE, BOOLEAN, TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
