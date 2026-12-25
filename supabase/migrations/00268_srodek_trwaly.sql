-- ═══════════════════════════════════════════════════════════════
-- 00268: zakup powyżej 10 000 zł, środek trwały albo zwykły koszt (zadanie Z-106).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00258. Addytywna: cztery nowe kolumny (NULL)
-- i dwie funkcje. Istniejących wierszy nie zmienia.
--
-- Decyzja stoi w tabeli spraw z 00258, obok stanu samochodu z innego kraju UE. Który koszt
-- na nią czeka, liczy program (lib/expenses/srodek-trwaly-dane.ts), bo zależy to od formy
-- opodatkowania, VAT, kwoty i kategorii. Decyzja przy koszcie, którego próg nie dotyczy, niczego
-- w KPiR nie zmienia (tam też to liczy program). Baza pilnuje, kto decyduje:
--   * w firmie z biurem tylko pracownik tego biura (rola owner, admin albo accountant);
--   * w firmie bez biura właściciel albo administrator.
--
-- Wiersz założony tu ze stanem „zwykly” nie blokuje sprawy samochodu z innego kraju UE:
-- wyzwalacz z 00258 działa przy INSERT kosztu, czyli przed decyzją, a pojazd_z_ue_zapisz (00261)
-- robi ON CONFLICT DO UPDATE samego stanu. Obie kolejności: tests/rls-srodek-trwaly.test.ts.
-- Brak wiersza i „zwykly” to dla ekranów ten sam stan (pojazd_z_ue_stan robi COALESCE), a listy biorą „czeka” i „zalatwione”.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.pojazdy_z_ue
  -- NULL: nikt nie zdecydował. Wiersz sprawy samochodu z UE decyzją nie jest.
  ADD COLUMN IF NOT EXISTS srodek_trwaly TEXT
    CONSTRAINT pojazdy_z_ue_srodek_trwaly_check CHECK (srodek_trwaly IN ('zwykly_koszt', 'srodek_trwaly')),
  -- Kwota brutto z chwili decyzji: „zwykły koszt” nie obejmuje kwoty zmienionej później.
  ADD COLUMN IF NOT EXISTS srodek_trwaly_brutto NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS srodek_trwaly_zmienil UUID REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS srodek_trwaly_o TIMESTAMPTZ;

-- Jeden wiersz dla kosztu aktywnej firmy, także z KSeF; bez wiersza: cudzy koszt.
CREATE OR REPLACE FUNCTION public.srodek_trwaly_prawo(p_expense_id UUID)
RETURNS TABLE (ma_biuro BOOLEAN, moze BOOLEAN)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT b.jest,
         CASE WHEN b.jest THEN m.role IN ('owner', 'admin', 'accountant') AND EXISTS (
                SELECT 1 FROM public.biuro_klienci AS k
                  JOIN public.biuro_pracownicy AS bp ON bp.biuro_id = k.biuro_id AND bp.user_id = m.user_id
                 WHERE k.tenant_id = e.tenant_id
              )
              ELSE m.role IN ('owner', 'admin') END
    FROM public.expenses AS e
    JOIN public.memberships AS m
      ON m.organization_id = e.tenant_id AND m.user_id = auth.uid() AND m.status = 'active'
    CROSS JOIN LATERAL (SELECT public.pojazd_z_ue_zamyka_biuro(e.tenant_id) AS jest) AS b
   WHERE e.id = p_expense_id
     AND e.tenant_id = public.get_current_tenant_id();
$$;

-- p_brutto: kwota, którą widać było przy decyzji. Oddaje: zapisano, bez_zmian (ponowienie, bez zapisu)
-- albo zmienione (koszt ma już inną kwotę). Brak prawa i cudzy koszt: 42501.
CREATE OR REPLACE FUNCTION public.srodek_trwaly_zapisz(p_expense_id UUID, p_decyzja TEXT, p_brutto NUMERIC)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant UUID := public.get_current_tenant_id();
  v_user UUID := auth.uid();
  v_brutto NUMERIC(14,2);
  v_jest RECORD;
BEGIN
  IF p_decyzja IS NULL OR p_decyzja NOT IN ('zwykly_koszt', 'srodek_trwaly') THEN
    RAISE EXCEPTION 'invalid_decision' USING ERRCODE = '22023';
  END IF;
  -- Blokada kosztu ustawia dwa kliknięcia w kolejkę: drugie widzi decyzję pierwszego.
  SELECT e.gross_amount INTO v_brutto
    FROM public.expenses AS e WHERE e.id = p_expense_id AND e.tenant_id = v_tenant FOR UPDATE;
  IF (SELECT p.moze FROM public.srodek_trwaly_prawo(p_expense_id) AS p) IS NOT TRUE THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;

  IF v_brutto IS DISTINCT FROM p_brutto THEN RETURN 'zmienione'; END IF;

  SELECT s.srodek_trwaly AS decyzja, s.srodek_trwaly_brutto AS brutto, s.srodek_trwaly_o AS o INTO v_jest
    FROM public.pojazdy_z_ue AS s WHERE s.expense_id = p_expense_id;
  -- Ta sama decyzja jeszcze raz nic nie zapisuje, chyba że po niej zapadła inna przy innym koszcie firmy: decyzja przy
  -- korekcie starsza niż inna decyzja przy zakupie nie obowiązuje, więc potwierdzenie to nowa decyzja, z osobą i dziennikiem.
  -- Warunek jest celowo szerszy niż w programie (każdy koszt firmy, nie ten sam sprzedawca): najwyżej jeden wpis więcej.
  IF v_jest.decyzja = p_decyzja AND v_jest.brutto IS NOT DISTINCT FROM v_brutto AND NOT EXISTS (
    SELECT 1 FROM public.pojazdy_z_ue AS i
     WHERE i.tenant_id = v_tenant AND i.expense_id <> p_expense_id AND i.srodek_trwaly <> p_decyzja AND i.srodek_trwaly_o > v_jest.o
  ) THEN RETURN 'bez_zmian'; END IF;

  -- Nowy wiersz ma stan „zwykly”: to nie jest sprawa samochodu z innego kraju UE. Istniejącego stanu decyzja nie rusza.
  INSERT INTO public.pojazdy_z_ue AS s (expense_id, tenant_id, stan, srodek_trwaly, srodek_trwaly_brutto, srodek_trwaly_zmienil, srodek_trwaly_o)
  VALUES (p_expense_id, v_tenant, 'zwykly', p_decyzja, v_brutto, v_user, now())
  ON CONFLICT (expense_id) DO UPDATE
     SET srodek_trwaly = EXCLUDED.srodek_trwaly, srodek_trwaly_brutto = EXCLUDED.srodek_trwaly_brutto,
         srodek_trwaly_zmienil = EXCLUDED.srodek_trwaly_zmienil, srodek_trwaly_o = EXCLUDED.srodek_trwaly_o;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (v_tenant, v_user, 'expense.fixed_asset_decided', 'expense', p_expense_id,
          jsonb_build_object('z', v_jest.decyzja, 'na', p_decyzja, 'brutto', v_brutto));
  RETURN 'zapisano';
END;
$$;

-- Prawa do tabeli zostają z 00258: role mają samo SELECT, więc kolumny zmienia tylko funkcja wyżej (test: UPDATE wprost to 42501).

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.srodek_trwaly_prawo(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.srodek_trwaly_zapisz(UUID, TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.srodek_trwaly_prawo(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.srodek_trwaly_zapisz(UUID, TEXT, NUMERIC) TO authenticated;

NOTIFY pgrst, 'reload schema';
