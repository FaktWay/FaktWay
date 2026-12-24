-- ═══════════════════════════════════════════════════════════════
-- 00258: samochód kupiony w innym kraju UE (zadanie Z-093, reguła R-0095-v7).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela, jeden wyzwalacz
-- na expenses (tylko INSERT) i funkcje. Istniejących wierszy nie zmienia.
-- Potrzebuje 00243 (biura).
--
-- Sprawa jest przy koszcie. Bez wiersza albo ze stanem „zwykly” koszt liczy się
-- jak każdy inny. „czeka” i „zalatwione” trzymają go poza KPiR i odliczeniem VAT,
-- a „czeka” daje też „brak” w miesiącu (lib/expenses/pojazd-z-ue.ts).
--
--   * Sprawę ze zdjęcia zakłada wyzwalacz w tej samej transakcji co koszt, po znaku
--     pojazd_z_ue: true. Znak i przełącznik przy koszcie dodaje osobny PR (Z-093);
--     do tego czasu sprawy nie da się założyć, a księgi liczą jak dotąd.
--   * Resztę zmienia pojazd_z_ue_zapisz(): właściciel, administrator albo księgowa
--     aktywnej firmy. W firmie z biurem „zalatwione” ustawia i cofa tylko jego
--     pracownik. Biuro, którego nikt nie ma już w firmie dostępu, nie liczy się:
--     inaczej klient zostałby z blokadą bez wyjścia.
--   * fakty: miejsce na dane sprawy, wypełnia je zadanie Z-095.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.pojazdy_z_ue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id UUID NOT NULL REFERENCES public.expenses(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  stan TEXT NOT NULL DEFAULT 'czeka',
  -- Kto i kiedy zmienił stan ostatnio; NULL: odczyt zdjęcia albo usunięte konto.
  zmienil UUID REFERENCES public.users(id) ON DELETE SET NULL,
  zmieniono_o TIMESTAMPTZ NOT NULL DEFAULT now(),
  fakty JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pojazdy_z_ue_expense_key UNIQUE (expense_id),
  CONSTRAINT pojazdy_z_ue_stan_check CHECK (stan IN ('czeka', 'zalatwione', 'zwykly')),
  CONSTRAINT pojazdy_z_ue_fakty_check CHECK (jsonb_typeof(fakty) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_pojazdy_z_ue_tenant ON public.pojazdy_z_ue(tenant_id, stan);

-- ─── Sprawa z odczytu zdjęcia ───────────────────────────────────

CREATE OR REPLACE FUNCTION public.pojazd_z_ue_z_odczytu()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.pojazdy_z_ue (expense_id, tenant_id)
  VALUES (NEW.id, NEW.tenant_id)
  ON CONFLICT (expense_id) DO NOTHING;
  RETURN NULL;
END;
$$;

-- Tylko INSERT: process-ocr zapisuje koszt razem z ocr_extracted_data, a późniejsza zmiana tego pola
-- (potwierdzenie złotych) nie może otworzyć sprawy, którą ktoś już wyłączył.
DROP TRIGGER IF EXISTS trg_expenses_pojazd_z_ue ON public.expenses;
CREATE TRIGGER trg_expenses_pojazd_z_ue
  AFTER INSERT ON public.expenses
  FOR EACH ROW
  WHEN (NEW.ocr_extracted_data -> 'pojazd_z_ue' = 'true'::jsonb)
  EXECUTE FUNCTION public.pojazd_z_ue_z_odczytu();

-- ─── Czy sprawę zamyka biuro ────────────────────────────────────

-- Biuro firmy ma w niej pracownika, który może zmienić sprawę. NULL: pytający nie jest z tej firmy.
CREATE OR REPLACE FUNCTION public.pojazd_z_ue_zamyka_biuro(p_tenant UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE WHEN public.is_member_of(p_tenant) OR auth.role() = 'service_role' THEN EXISTS (
    SELECT 1
      FROM public.biuro_klienci AS k
      JOIN public.biuro_pracownicy AS p ON p.biuro_id = k.biuro_id
      JOIN public.memberships AS m
        ON m.organization_id = k.tenant_id AND m.user_id = p.user_id AND m.status = 'active'
       AND m.role IN ('owner', 'admin', 'accountant')
     WHERE k.tenant_id = p_tenant
  ) END;
$$;

-- ─── Stan przy koszcie (formularz) ──────────────────────────────

-- Jeden wiersz dla kosztu aktywnej firmy; bez wiersza: cudzy koszt albo koszt
-- z KSeF (samochód od sprzedawcy z innego kraju UE nie przychodzi z KSeF).
CREATE OR REPLACE FUNCTION public.pojazd_z_ue_stan(p_expense_id UUID)
RETURNS TABLE (stan TEXT, ma_biuro BOOLEAN, moze_zmienic BOOLEAN, moze_zamknac BOOLEAN)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(p.stan, 'zwykly'),
         b.jest,
         m.role IN ('owner', 'admin', 'accountant'),
         m.role IN ('owner', 'admin', 'accountant') AND (
           -- Te same tabele i role co w pojazd_z_ue_zamyka_biuro, tylko dla pytającego: kto daje „biuro”, ten może zamknąć.
           NOT b.jest OR EXISTS (
             SELECT 1 FROM public.biuro_klienci AS k
               JOIN public.biuro_pracownicy AS bp ON bp.biuro_id = k.biuro_id AND bp.user_id = m.user_id
              WHERE k.tenant_id = e.tenant_id
           )
         )
    FROM public.expenses AS e
    JOIN public.memberships AS m
      ON m.organization_id = e.tenant_id AND m.user_id = auth.uid() AND m.status = 'active'
    CROSS JOIN LATERAL (
      SELECT public.pojazd_z_ue_zamyka_biuro(e.tenant_id) AS jest
    ) AS b
    LEFT JOIN public.pojazdy_z_ue AS p ON p.expense_id = e.id
   WHERE e.id = p_expense_id
     AND e.tenant_id = public.get_current_tenant_id()
     AND e.source IS DISTINCT FROM 'ksef_inbox'
     AND e.ksef_invoice_id IS NULL;
$$;

-- ─── Zmiana stanu ───────────────────────────────────────────────

-- Oddaje: zapisano, bez_zmian (ponowienie), tylko_biuro albo nie_czeka (zamknięcie
-- sprawy, której nie ma). Rola i firma: 42501. Blokada kosztu ustawia dwa kliknięcia w kolejkę.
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
  -- Czekającą sprawę klient może zdjąć (pomyłka odczytu, kryterium 2 zadania), ze śladem w dzienniku.
  -- Załatwionej nie otwiera ani nie zdejmuje. Kto może zamknąć, może też cofnąć własną pomyłkę
  -- (także na „zwykly”, gdy to jednak nie był samochód z UE), również ze śladem.
  IF (p_stan = 'zalatwione' OR v_jest.stan = 'zalatwione') AND NOT v_jest.moze_zamknac THEN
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

-- ─── Uprawnienia ────────────────────────────────────────────────

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.pojazd_z_ue_z_odczytu() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.pojazd_z_ue_zamyka_biuro(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.pojazd_z_ue_stan(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.pojazd_z_ue_zapisz(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pojazd_z_ue_zamyka_biuro(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pojazd_z_ue_stan(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pojazd_z_ue_zapisz(UUID, TEXT) TO authenticated;

ALTER TABLE public.pojazdy_z_ue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pojazdy_z_ue FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.pojazdy_z_ue TO authenticated, service_role;

-- Ten sam warunek co expenses_select_own_tenant (00034): kto widzi koszt, widzi jego stan.
DROP POLICY IF EXISTS pojazdy_z_ue_select ON public.pojazdy_z_ue;
CREATE POLICY pojazdy_z_ue_select ON public.pojazdy_z_ue
  FOR SELECT TO authenticated
  USING (tenant_id = public.get_current_tenant_id());

NOTIFY pgrst, 'reload schema';
