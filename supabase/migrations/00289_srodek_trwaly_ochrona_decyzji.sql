-- ═══════════════════════════════════════════════════════════════
-- 00289: ochrona decyzji o środku trwałym przy zmianie i usunięciu kosztu (zadanie Z-106).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00268 i 00282. Jeden nowy wyzwalacz na expenses (UPDATE i DELETE)
-- i nowe ciało funkcji wyzwalacza z 00282. Istniejących wierszy nie zmienia.
--
-- 1. Usunięcie. Decyzja stoi w tabeli spraw samochodu z innego kraju UE (00268), a wyzwalacz z 00282 przy
--    usunięciu kosztu wpisuje do dziennika usunięcie takiego samochodu. Serwer za 12 000 zł z decyzją „zwykły
--    koszt” dostałby więc nieprawdziwy wpis. Teraz dostaje własny: dokument, data, decyzja i kwota. Reszta funkcji
--    jest słowo w słowo z 00282 (pilnuje tego koszt-srodek-trwaly-kategoria.test.ts).
-- 2. Zmiana i usunięcie przez sesję. Kategoria wybrana przez człowieka zwalnia koszt z pytania, więc w firmie na skali albo podatku liniowym
--    kategorię, datę i kwoty kosztu powyżej 10 000 zł z 2027 r. zmienia
--    i taki koszt usuwa tylko osoba, która o nim decyduje (00268).
--    Koszt wpisany od razu ręcznie jako np. „Usługi obce” działa jak dotąd, także w firmie z biurem: to kryterium 3 zadania
--    Z-106, a czy ma być inaczej, pyta postęp Z-106. Reguła zmiany jest
--    celowo szersza niż w programie: który koszt naprawdę czeka, zależy też od VAT, pozycji i kategorii.
-- Poprzednie wydanie działa: osoba z prawem do decyzji zapisuje jak dotąd, a pozostałym strona pokazuje zdanie z wyzwalacza
-- (telefon w tym wydaniu mówi tylko, że się nie udało).
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.pojazd_z_ue_przed_usunieciem_kosztu()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sprawa public.pojazdy_z_ue%ROWTYPE;
  v_prawo RECORD;
BEGIN
  -- Wiersz kosztu jest już zablokowany, a pojazd_z_ue_zapisz blokuje ten sam wiersz,
  -- więc zamknięcie sprawy i usunięcie kosztu naraz idą po kolei.
  SELECT * INTO v_sprawa FROM public.pojazdy_z_ue AS p WHERE p.expense_id = OLD.id;
  IF NOT FOUND THEN RETURN OLD; END IF;
  -- Usunięcie całej firmy: jej wiersza już nie ma, koszty znikają kaskadą za nim.
  IF NOT EXISTS (SELECT 1 FROM public.tenants AS t WHERE t.id = OLD.tenant_id) THEN RETURN OLD; END IF;

  -- Zmiana od 00282: wiersz z samą decyzją o środku trwałym nie jest sprawą samochodu, więc jego usunięcie dostaje
  -- własny wpis, a nie wpis o samochodzie. Zakłada go srodek_trwaly_zapisz (00268) ze stanem „zwykly” i nie podaje zmieniono_o, więc oba czasy to DEFAULT now() z 00258.
  -- Sprawa samochodu nigdy nie zaczyna się od „zwykly”: wyzwalacz z 00258 wstawia „czeka”, a pojazd_z_ue_zapisz (00261) przy braku wiersza
  -- oddaje wtedy „bez_zmian”. Każda jej zmiana ustawia zmieniono_o na nowo i pisze eu_vehicle_changed. Potrzebne są oba ślady naraz:
  -- dziennik jest czyszczony po 12 miesiącach, a czas nie rozróżniłby zmian w jednej transakcji.
  IF v_sprawa.srodek_trwaly IS NOT NULL AND v_sprawa.stan = 'zwykly' AND v_sprawa.zmieniono_o = v_sprawa.created_at
     AND NOT EXISTS (SELECT 1 FROM public.audit_logs AS a
                      WHERE a.entity_type = 'expense' AND a.entity_id = OLD.id AND a.action = 'expense.eu_vehicle_changed')
  THEN
    INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
    VALUES (OLD.tenant_id, auth.uid(), 'expense.fixed_asset_deleted', 'expense', OLD.id,
            jsonb_build_object('dokument', OLD.document_number, 'data', OLD.issue_date, 'decyzja', v_sprawa.srodek_trwaly, 'brutto', v_sprawa.srodek_trwaly_brutto));
    RETURN OLD;
  END IF;

  -- Bez zalogowanej osoby (operator, klucz serwera) nie ma kogo zatrzymać: zostaje wpis. Na prośbę klienta koszt
  -- usuwa tylko deleteExpenseAction, w jego sesji; pilnuje tego tests/unit/koszt-pojazd-z-ue.test.tsx.
  IF v_sprawa.stan = 'czeka' AND auth.uid() IS NOT NULL THEN
    -- Te same prawa co przy zamykaniu sprawy (00258). Firma bez biura i biuro bez dostępu
    -- do firmy mają ma_biuro = false. Brak wiersza też odmawia: funkcja nie wie, czyja to sprawa.
    -- Dziś brak wiersza daje tylko koszt z KSeF, a ten zatrzymuje wcześniej a_guard_ksef_expense_provenance
    -- (00127): wyzwalacze BEFORE idą alfabetycznie, a „a_” jest przed „trg_” (test). Z inną aktywną firmą RLS (00034) nie pokazuje kosztu, więc wyzwalacz nie rusza.
    SELECT s.* INTO v_prawo FROM public.pojazd_z_ue_stan(OLD.id) AS s;
    IF NOT FOUND OR (v_prawo.ma_biuro IS NOT FALSE AND v_prawo.moze_zamknac IS NOT TRUE) THEN
      RAISE EXCEPTION 'Ten koszt to samochód z innego kraju UE, a jego sprawa czeka na biuro rachunkowe. Najpierw sprawę zamyka biuro, potem koszt da się usunąć.'
        USING ERRCODE = 'P0001', HINT = 'pojazd_z_ue_czeka_na_biuro';
    END IF;
  END IF;

  -- Kto usunął, mówi user_id. „zamknal” jest puste, gdy sprawa dalej czekała albo konto tej osoby usunięto.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (OLD.tenant_id, auth.uid(), 'expense.eu_vehicle_deleted', 'expense', OLD.id,
          jsonb_build_object(
            'dokument', OLD.document_number, 'data', OLD.issue_date, 'stan', v_sprawa.stan,
            'zamknal', CASE WHEN v_sprawa.stan <> 'czeka' THEN v_sprawa.zmienil END,
            'zamknieto_o', CASE WHEN v_sprawa.stan <> 'czeka' THEN v_sprawa.zmieniono_o END));
  RETURN OLD;
END;
$$;

-- ─── Zmiana kosztu powyżej 10 000 zł ────────────────────────────

-- Koszt z KSeF zapisuje tylko review_ksef_expense kluczem serwera, więc tę samą regułę sprawdza przed nim program
-- (`odmowaZmianyKosztu` w lib/expenses/srodek-trwaly-dane.ts). Nowego kosztu sesja nie doda od 00127.
CREATE OR REPLACE FUNCTION public.guard_fixed_asset_expense()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  -- Koszt powyżej progu z 2027 r. przed zapisem i po nim. Większa z kwot, bo netto, VAT i brutto da się wpisać niezgodnie.
  -- Kwot w walucie obcej bez kursu i bez złotych potwierdzonych przez klienta nie porównujemy: sprawdzi je potwierdzenie. Przy DELETE pola NEW są puste.
  v_przed BOOLEAN := OLD.issue_date >= DATE '2027-01-01' AND GREATEST(OLD.gross_amount, OLD.net_amount + COALESCE(OLD.vat_amount, 0)) > 10000
    AND (upper(btrim(COALESCE(OLD.ocr_extracted_data ->> 'currency', 'PLN'))) = 'PLN' OR jsonb_typeof(OLD.ocr_extracted_data -> 'fx') IS NOT DISTINCT FROM 'object'
         OR jsonb_typeof(OLD.ocr_extracted_data -> 'pln_confirmation') IS NOT DISTINCT FROM 'object');
  v_po BOOLEAN := NEW.issue_date >= DATE '2027-01-01' AND GREATEST(NEW.gross_amount, NEW.net_amount + COALESCE(NEW.vat_amount, 0)) > 10000
    AND (upper(btrim(COALESCE(NEW.ocr_extracted_data ->> 'currency', 'PLN'))) = 'PLN' OR jsonb_typeof(NEW.ocr_extracted_data -> 'fx') IS NOT DISTINCT FROM 'object'
         OR jsonb_typeof(NEW.ocr_extracted_data -> 'pln_confirmation') IS NOT DISTINCT FROM 'object');
  v_kwoty BOOLEAN := ROW(NEW.net_amount, NEW.vat_amount, NEW.gross_amount, NEW.vat_deductible_amount, NEW.document_type, NEW.issue_date, NEW.ocr_extracted_data)
    IS DISTINCT FROM ROW(OLD.net_amount, OLD.vat_amount, OLD.gross_amount, OLD.vat_deductible_amount, OLD.document_type, OLD.issue_date, OLD.ocr_extracted_data);
  v_prawo RECORD;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  -- 1. Kwot i daty kosztu powyżej progu, także na niższe i na 2026 r.: inaczej wyszedłby spod pytania bez decyzji.
  -- 2. Kategorii, która może zwolnić koszt, i włączenia do KPiR z taką kategorią. Kategoria od automatu nie zwalnia (te same metody
  --    co AUTO_METHODS w lib/categorization/methods.ts), a pusta i reguła firmy („learned”) mogą. Także poza KPiR, bo koszt da się
  --    potem włączyć, a kategoria kopii przechodzi na koszt z KSeF (00217). Sprzedawcy też, bo reguła firmy jest po sprzedawcy.
  -- 3. Usunięcia: ten sam zakup wpisany od nowa ręcznie z inną kategorią też wyszedłby spod pytania.
  IF (TG_OP = 'DELETE' AND v_przed) OR (v_przed AND v_kwoty)
     OR (v_po AND COALESCE(NEW.categorization_method::text, '') NOT IN ('rule_nip', 'rule_keyword', 'rule_global_nip', 'rule_global_keyword', 'ml_heuristic', 'ai_claude')
         AND (v_kwoty OR (NEW.is_deductible AND NOT OLD.is_deductible)
              OR ROW(NEW.category_label, NEW.kpir_column, NEW.categorization_method, btrim(NEW.seller_name), COALESCE(btrim(NEW.seller_nip), ''))
                 IS DISTINCT FROM ROW(OLD.category_label, OLD.kpir_column, OLD.categorization_method, btrim(OLD.seller_name), COALESCE(btrim(OLD.seller_nip), '')))) THEN
    NULL;
  ELSE
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  -- Próg dotyczy tylko firm z włączonym modułem księgowości, na skali albo podatku liniowym w dniu kosztu (przed zapisem albo po nim).
  -- Sesja widzi flagę i profil każdej firmy, której koszt może zmienić: polityki SELECT mają ten sam warunek co UPDATE kosztów
  -- (get_current_tenant_id), więc pusty wynik znaczy „nie ma”, a nie „nie widać”. Test puszcza każdą rolę.
  IF NOT EXISTS (SELECT 1 FROM public.tenant_feature_flags AS f WHERE f.tenant_id = OLD.tenant_id AND f.ksiegowosc_enabled)
     OR NOT EXISTS (
       SELECT 1 FROM unnest(ARRAY[OLD.issue_date, NEW.issue_date]) AS d(dzien)
        WHERE (SELECT p.forma FROM public.tax_profiles AS p
                WHERE p.tenant_id = OLD.tenant_id AND p.valid_from <= d.dzien
                ORDER BY p.valid_from DESC LIMIT 1) IN ('skala', 'liniowy')) THEN
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  SELECT s.* INTO v_prawo FROM public.srodek_trwaly_prawo(OLD.id) AS s;
  IF v_prawo.moze IS NOT TRUE THEN
    RAISE EXCEPTION '%', CASE TG_OP WHEN 'DELETE' THEN 'Koszt' ELSE 'Kategorię, datę i kwoty kosztu' END || ' powyżej 10 000 zł '
      || CASE TG_OP WHEN 'DELETE' THEN 'usuwa ' ELSE 'zmienia ' END
      || CASE WHEN v_prawo.ma_biuro IS FALSE THEN 'właściciel albo administrator firmy' ELSE 'biuro rachunkowe' END
      || ', bo od tego może zależeć, czy to środek trwały.'
      -- Akcja usunięcia pokazuje klientowi zdanie z bazy tylko przy kodzie innym niż 42501 (jak w 00282).
      USING ERRCODE = CASE TG_OP WHEN 'DELETE' THEN 'P0001' ELSE '42501' END, HINT = 'koszt_powyzej_progu';
  END IF;
  RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

-- Jak `guard_expense_provenance` (00123): funkcji wyzwalacza nikt nie woła wprost.
REVOKE ALL ON FUNCTION public.guard_fixed_asset_expense() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS b_guard_fixed_asset_expense ON public.expenses;
CREATE TRIGGER b_guard_fixed_asset_expense
  BEFORE UPDATE OR DELETE ON public.expenses
  FOR EACH ROW EXECUTE FUNCTION public.guard_fixed_asset_expense();
