-- ═══════════════════════════════════════════════════════════════
-- 00282: usunięcie kosztu ze sprawą samochodu z innego kraju UE (zadanie Z-128).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00261. Jeden nowy wyzwalacz na expenses (tylko
-- DELETE) i nowe ciało anonymize_user_audit_logs z 00052. Istniejących wierszy nie zmienia.
--
-- Sprawa (pojazdy_z_ue) znika razem z kosztem (ON DELETE CASCADE, 00258). W firmie z biurem
-- zamyka ją tylko pracownik biura (00261), a część terminów to 14 dni, więc klient nie może
-- jej obejść, usuwając sam koszt. Rozstrzyga baza, bo koszt usuwa się w kilku miejscach.
--
-- Poprzednie wydanie działa: kod inny niż 42501 akcja usunięcia pokazuje klientowi
-- słowo w słowo, dlatego treść odmowy jest gotowym zdaniem.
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

DROP TRIGGER IF EXISTS trg_expenses_pojazd_z_ue_usuniecie ON public.expenses;
CREATE TRIGGER trg_expenses_pojazd_z_ue_usuniecie
  BEFORE DELETE ON public.expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.pojazd_z_ue_przed_usunieciem_kosztu();

-- ─── Usunięcie konta osoby, która zamknęła sprawę ───────────────

-- Jedyna wcześniejsza definicja jest w 00052 (pilnuje tego koszt-pojazd-z-ue.test.tsx), a prawa w 00069: pierwszy UPDATE, flaga i wynik zostają te same. Dochodzi drugi UPDATE: „zamknal” we wpisie wyżej to identyfikator osoby w metadata
-- cudzego wpisu, więc samo wyczyszczenie user_id by go zostawiło. Dokument i stan zostają.
CREATE OR REPLACE FUNCTION public.anonymize_user_audit_logs(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated bigint;
BEGIN
  PERFORM set_config('app.allow_audit_purge', 'true', true);

  UPDATE public.audit_logs
  SET
    user_id = NULL,
    ip_address = NULL,
    user_agent = NULL,
    metadata = jsonb_build_object(
      'anonymized_at', now()::text,
      'reason', 'gdpr_user_deletion'
    )
  WHERE user_id = p_user_id;

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  UPDATE public.audit_logs
  SET metadata = metadata || '{"zamknal": null}'::jsonb
  WHERE action = 'expense.eu_vehicle_deleted' AND metadata ->> 'zamknal' = p_user_id::text;

  RETURN jsonb_build_object('updated_rows', v_updated);
END;
$$;

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.pojazd_z_ue_przed_usunieciem_kosztu() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.anonymize_user_audit_logs(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.anonymize_user_audit_logs(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
