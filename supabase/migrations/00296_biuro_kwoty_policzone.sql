-- ═══════════════════════════════════════════════════════════════
-- 00296: kwotę składki policzoną przez program potwierdza też baza, krok 1 z 2 (zadanie Z-178).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: nowa tabela, nowa funkcja pomocnicza i jedno jej wywołanie
-- w biuro_zatwierdz_miesiac. Zapisanych kwot nie rusza. Potrzebuje 00271.
--
-- Serwer tuż przed zatwierdzeniem zapisuje w biuro_kwoty_policzone kwoty, które policzył, a zatwierdzenie podaje
-- przy kwocie numer tego zapisu (`potwierdzenie` w p_kwoty). Baza porównuje je tak, jak kwotę biura z wpisaną:
-- ta sama osoba, firma, miesiąc, składka i kwota, najwyżej 5 minut wcześniej. Zapis znika razem z zatwierdzeniem.
-- Kto zatwierdza i czy ma dostęp, dalej mówi sesja pracownika.
--
-- Poprzednie wydanie nie podaje `potwierdzenie` i zatwierdza jak dotąd, w obu źródłach. Potwierdzenia przy każdej
-- kwocie programu wymaga dopiero krok 2 (PO wdrożeniu), który zmienia tylko biuro_sprawdz_policzone.
--
-- Treść biuro_zatwierdz_miesiac jest z 00271, z jedną nową linią: PERFORM public.biuro_sprawdz_policzone.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.biuro_kwoty_policzone (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  miesiac DATE NOT NULL,
  rodzaj TEXT NOT NULL,
  kwota_gr BIGINT NOT NULL,
  policzono_o TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Te same granice co w biuro_kwoty (00245).
  CONSTRAINT biuro_kwoty_policzone_miesiac_check CHECK (isfinite(miesiac) AND EXTRACT(DAY FROM miesiac) = 1),
  CONSTRAINT biuro_kwoty_policzone_rodzaj_check CHECK (rodzaj IN ('zus_spoleczne', 'zdrowotna')),
  CONSTRAINT biuro_kwoty_policzone_kwota_check CHECK (kwota_gr BETWEEN 0 AND 9007199254740991)
);
CREATE INDEX IF NOT EXISTS idx_biuro_kwoty_policzone_tenant ON public.biuro_kwoty_policzone(tenant_id);
CREATE INDEX IF NOT EXISTS idx_biuro_kwoty_policzone_user ON public.biuro_kwoty_policzone(user_id);

-- Tylko klucz serwera: bez polityk i bez uprawnień dla sesji użytkownika.
ALTER TABLE public.biuro_kwoty_policzone ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.biuro_kwoty_policzone FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON public.biuro_kwoty_policzone TO service_role;

-- Woła ją tylko biuro_zatwierdz_miesiac, pod blokadą miesiąca, z osobą z sesji i jej biurem po sprawdzeniu dostępu.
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
  -- Bez `potwierdzenie`: poprzednie wydanie aplikacji. Ten warunek usuwa krok 2.
  SELECT EXISTS (
    SELECT 1 FROM z_programu AS z
     WHERE z.potwierdzenie IS NOT NULL AND NOT EXISTS (SELECT 1 FROM zuzyte AS u WHERE u.rodzaj = z.rodzaj)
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

CREATE OR REPLACE FUNCTION public.biuro_zatwierdz_miesiac(
  p_tenant UUID,
  p_miesiac DATE,
  p_kwoty JSONB
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_biuro UUID;
  v_rodzaj_firmy TEXT;
  v_kwota JSONB;
  v_wersja INTEGER;
  v_te_same BOOLEAN;
BEGIN
  -- Nieistniejąca firma daje tę samą odmowę co cudza.
  SELECT f.biuro_id, f.rodzaj INTO v_biuro, v_rodzaj_firmy
    FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = p_tenant;
  IF v_biuro IS NULL THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'invalid_month' USING ERRCODE = '22023';
  END IF;
  -- Składek właściciela spółka tu nie ma, a miesiąc zatwierdza się od pierwszego dnia następnego (`miesiacZakonczony`).
  IF v_rodzaj_firmy IS DISTINCT FROM 'dzialalnosc' THEN
    RAISE EXCEPTION 'not_sole_trader' USING ERRCODE = '22023';
  END IF;
  IF (now() AT TIME ZONE 'Europe/Warsaw')::date < (p_miesiac + INTERVAL '1 month')::date THEN
    RAISE EXCEPTION 'month_not_finished' USING ERRCODE = '22023';
  END IF;
  -- Dwa osobne IF, bo SQL nie obiecuje kolejności warunków w OR.
  IF jsonb_typeof(p_kwoty) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_amounts' USING ERRCODE = '22023';
  END IF;
  -- Zawsze obie składki: bez jednej klient zapłaciłby za mało. Składka, której klient nie płaci, to 0 gr. Powtórzony i zły rodzaj odpada w pętli i na końcu.
  IF jsonb_array_length(p_kwoty) <> 2 THEN
    RAISE EXCEPTION 'invalid_amounts' USING ERRCODE = '22023';
  END IF;
  -- Rzutowanie na bigint zaokrągla 1.5 do 2, więc ułamek odpada przed nim.
  FOR v_kwota IN SELECT e.value FROM jsonb_array_elements(p_kwoty) AS e LOOP
    IF jsonb_typeof(v_kwota -> 'rodzaj') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_kwota -> 'termin') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_kwota -> 'kwota_gr') IS DISTINCT FROM 'number'
       OR (v_kwota ->> 'termin') !~ '^\d{4}-\d{2}-\d{2}$'
       OR (v_kwota ->> 'kwota_gr') !~ '^-?\d{1,18}$'
       OR v_kwota ->> 'zrodlo' NOT IN ('program', 'biuro') THEN
      RAISE EXCEPTION 'invalid_amounts' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF (SELECT count(DISTINCT e.value ->> 'rodzaj') FROM jsonb_array_elements(p_kwoty) AS e
       WHERE e.value ->> 'rodzaj' IN ('zus_spoleczne', 'zdrowotna')) <> 2 THEN
    RAISE EXCEPTION 'invalid_amounts' USING ERRCODE = '22023';
  END IF;

  -- Od tej chwili nikt nie wpisze ani nie wycofa kwoty tego miesiąca. O źródle kwoty decyduje baza: wpisana
  -- przez to biuro musi być tą zatwierdzaną, a `zrodlo` z żądania (nieobowiązkowe) musi się z tym zgadzać.
  PERFORM pg_advisory_xact_lock(hashtextextended('biuro_kwoty:' || p_tenant::text || ':' || p_miesiac::text, 0));
  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(p_kwoty) AS e
      LEFT JOIN public.biuro_kwoty_wpisane AS w
        ON w.tenant_id = p_tenant AND w.miesiac = p_miesiac AND w.biuro_id = v_biuro
       AND w.rodzaj = e.value ->> 'rodzaj' AND w.wycofano_o IS NULL
     WHERE w.kwota_gr <> (e.value ->> 'kwota_gr')::bigint
        OR e.value ->> 'zrodlo' <> CASE WHEN w.id IS NULL THEN 'program' ELSE 'biuro' END
  ) THEN
    RAISE EXCEPTION 'amounts_changed' USING ERRCODE = 'P0001';
  END IF;
  -- Po porównaniu z wpisanymi: kwota bez wpisu biura jest kwotą programu.
  PERFORM public.biuro_sprawdz_policzone(v_user, v_biuro, p_tenant, p_miesiac, p_kwoty);

  INSERT INTO public.biuro_miesiace AS bm
         (biuro_id, tenant_id, miesiac, zatwierdzono_o, zatwierdzil)
  VALUES (v_biuro, p_tenant, p_miesiac, now(), v_user)
  ON CONFLICT (tenant_id, miesiac) DO UPDATE
     SET biuro_id = EXCLUDED.biuro_id,
         zatwierdzono_o = EXCLUDED.zatwierdzono_o,
         zatwierdzil = EXCLUDED.zatwierdzil;

  SELECT COALESCE(max(k.wersja), 0) INTO v_wersja
    FROM public.biuro_kwoty AS k
   WHERE k.tenant_id = p_tenant AND k.miesiac = p_miesiac;

  -- Te same kwoty zatwierdzone przez to samo biuro: miesiąc ma nową datę zatwierdzenia, a wersja i wysłanie
  -- zostają, bo dla klienta nic się nie zmienia.
  SELECT count(DISTINCT k.id) = count(*) AND count(*) = (
       SELECT count(*) FROM public.biuro_kwoty AS o
        WHERE o.tenant_id = p_tenant AND o.miesiac = p_miesiac AND o.wersja = v_wersja
     )
    INTO v_te_same
    FROM jsonb_array_elements(p_kwoty) AS e
    LEFT JOIN public.biuro_kwoty AS k
      ON k.tenant_id = p_tenant AND k.miesiac = p_miesiac AND k.wersja = v_wersja
     AND k.biuro_id = v_biuro
     AND k.rodzaj = e.value ->> 'rodzaj'
     AND k.kwota_gr = (e.value ->> 'kwota_gr')::bigint
     AND k.termin = (e.value ->> 'termin')::date;
  IF NOT v_te_same THEN
    v_wersja := v_wersja + 1;
    UPDATE public.biuro_miesiace AS bm
       SET kwoty_wyslano_o = NULL
     WHERE bm.tenant_id = p_tenant AND bm.miesiac = p_miesiac;

    -- Kwotę ujemną i zły termin odrzucają więzy tabeli; cofa się wtedy całość.
    INSERT INTO public.biuro_kwoty
           (biuro_id, tenant_id, miesiac, wersja, rodzaj, kwota_gr, termin, zatwierdzil, zatwierdzono_o)
    SELECT v_biuro, p_tenant, p_miesiac, v_wersja,
           e.value ->> 'rodzaj', (e.value ->> 'kwota_gr')::bigint, (e.value ->> 'termin')::date, v_user, now()
      FROM jsonb_array_elements(p_kwoty) AS e;
  END IF;
  -- Także przy tych samych kwotach: biuro mogło wpisać kwotę równą zatwierdzonej kwocie programu albo ją wycofać.
  -- Wersja, którą klient już ma, zostaje bez zmian.
  UPDATE public.biuro_kwoty AS k
     SET zrodlo = CASE WHEN EXISTS (
           SELECT 1 FROM public.biuro_kwoty_wpisane AS w
            WHERE w.tenant_id = p_tenant AND w.miesiac = p_miesiac AND w.biuro_id = v_biuro
              AND w.rodzaj = k.rodzaj AND w.wycofano_o IS NULL
         ) THEN 'biuro' ELSE 'program' END
   WHERE k.tenant_id = p_tenant AND k.miesiac = p_miesiac AND k.wersja = v_wersja AND k.wyslano_o IS NULL;

  -- Bez numeru wersji: dziennik widzi klient, a o niewysłanej poprawce ma się nie dowiedzieć.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    p_tenant, v_user, 'biuro.month_approved', 'tenant', p_tenant,
    jsonb_build_object('miesiac', p_miesiac)
  );
  RETURN v_wersja;
END;
$$;

COMMENT ON TABLE public.biuro_kwoty_policzone IS
  '00296: kwoty składek policzone przez serwer dla jednego zatwierdzenia (osoba, firma, miesiąc). Ważne 5 minut, znikają po użyciu, a nieużyte przy następnym zatwierdzeniu w dowolnej firmie. Pisze tylko klucz serwera.';
COMMENT ON FUNCTION public.biuro_sprawdz_policzone(UUID, UUID, UUID, DATE, JSONB) IS
  '00296: porównuje kwoty programu z zapisem serwera i go zużywa; niezgodność to amounts_changed. Wołana tylko z biuro_zatwierdz_miesiac.';
COMMENT ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) IS
  '00296: nowa wersja obu składek zakończonego miesiąca działalności [{rodzaj, kwota_gr, termin, zrodlo?, potwierdzenie?}]; oddaje jej numer (te same kwoty: numer dotychczasowej). Tylko pracownik biura z aktywnym membership w firmie.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_sprawdz_policzone(UUID, UUID, UUID, DATE, JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) TO authenticated;

NOTIFY pgrst, 'reload schema';
