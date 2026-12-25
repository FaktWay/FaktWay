-- ═══════════════════════════════════════════════════════════════
-- 00289: usunięcie kosztu z samą decyzją o środku trwałym (zadanie Z-106).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00268 i 00282. Nowe ciało jednej funkcji wyzwalacza;
-- wyzwalacz, prawa i istniejące wiersze zostają.
--
-- Decyzja stoi w tabeli spraw samochodu z innego kraju UE (00268), a wyzwalacz z 00282 przy usunięciu
-- kosztu wpisuje do dziennika usunięcie takiego samochodu. Serwer za 12 000 zł z decyzją „zwykły koszt”
-- dostałby więc nieprawdziwy wpis. Teraz dostaje własny: dokument, data, decyzja i kwota. Reszta funkcji jest słowo w słowo z 00282.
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
