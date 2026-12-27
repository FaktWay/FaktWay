-- ═══════════════════════════════════════════════════════════════
-- 00299: kwotę składki policzoną przez program potwierdza też baza, krok 2 z 2 (zadanie Z-178).
--
-- KIEDY WGRAĆ: PO wdrożeniu wydania z 00296. Wydanie sprzed 00296 nie podaje `potwierdzenie`, więc po tej migracji
-- zatwierdza tylko miesiące z samymi kwotami biura. Zapisanych kwot nie rusza.
--
-- Zmienia jedno: kwota programu bez zapisu serwera daje odmowę (amounts_changed), a dotąd przechodziła. Dotyczy to
-- wszystkich trzech funkcji zatwierdzenia, bo każda woła biuro_zatwierdz_miesiac. Reszta treści jest z 00296.
--
-- Wycofanie: ponowne wykonanie biuro_sprawdz_policzone z 00296, bez zmian danych.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.biuro_sprawdz_policzone(
  p_user UUID,
  p_biuro UUID,
  p_tenant UUID,
  p_miesiac DATE,
  p_kwoty JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_brak BOOLEAN;
BEGIN
  WITH z_programu AS (
    SELECT e.value ->> 'rodzaj' AS rodzaj, (e.value ->> 'kwota_gr')::bigint AS kwota_gr, e.value ->> 'potwierdzenie' AS potwierdzenie
      FROM jsonb_array_elements(p_kwoty) AS e
     WHERE NOT EXISTS (
       SELECT 1 FROM public.biuro_kwoty_wpisane AS w
        WHERE w.tenant_id = p_tenant AND w.miesiac = p_miesiac AND w.biuro_id = p_biuro
          AND w.rodzaj = e.value ->> 'rodzaj' AND w.wycofano_o IS NULL
     )
  ), zuzyte AS (
    -- Usunięcie razem ze sprawdzeniem: drugi raz tego samego potwierdzenia nie ma. Późniejsza odmowa cofa też je.
    DELETE FROM public.biuro_kwoty_policzone AS p
     USING z_programu AS z
     WHERE p.id::text = z.potwierdzenie AND p.user_id = p_user AND p.tenant_id = p_tenant AND p.miesiac = p_miesiac
       AND p.rodzaj = z.rodzaj AND p.kwota_gr = z.kwota_gr AND p.policzono_o > now() - INTERVAL '5 minutes'
    RETURNING p.rodzaj
  )
  SELECT EXISTS (
    SELECT 1 FROM z_programu AS z
     WHERE NOT EXISTS (SELECT 1 FROM zuzyte AS u WHERE u.rodzaj = z.rodzaj)
  ) INTO v_brak;
  IF v_brak THEN
    RAISE EXCEPTION 'amounts_changed' USING ERRCODE = 'P0001';
  END IF;
  -- Przeterminowane zostają po zatwierdzeniu, które się nie udało. SKIP LOCKED: sprząta każde zatwierdzenie, więc
  -- dwa naraz nie czekają na siebie.
  DELETE FROM public.biuro_kwoty_policzone AS p
   WHERE p.id IN (
     SELECT s.id FROM public.biuro_kwoty_policzone AS s
      WHERE s.policzono_o <= now() - INTERVAL '5 minutes'
        FOR UPDATE SKIP LOCKED
   );
END;
$$;

COMMENT ON FUNCTION public.biuro_sprawdz_policzone(UUID, UUID, UUID, DATE, JSONB) IS
  '00299: kwota programu musi mieć zapis serwera, który ta funkcja zużywa; brak albo niezgodność to amounts_changed. Wołana tylko z biuro_zatwierdz_miesiac.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_sprawdz_policzone(UUID, UUID, UUID, DATE, JSONB) FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
