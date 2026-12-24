-- ═══════════════════════════════════════════════════════════════
-- 00263: kwota składki z programu biura (zadanie Z-103).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela, dwie nowe funkcje, kolumna z wartością
-- domyślną i ta sama funkcja biuro_zatwierdz_miesiac z ostrzejszymi warunkami. Potrzebuje 00245.
-- Aplikacja sprzed tej zmiany działa dalej: zatwierdza zawsze obie składki (jednej brakuje: `przeszkody` w lib/biuro/zatwierdzenie.ts
-- odmawia), a `zrodlo` jest nieobowiązkowe. Kto płaci samą zdrowotną (ulga na start, etat obok), ma składki społeczne 0 gr
-- z terminem, a nie brak pozycji: tests/unit/ksiegowosc-odbior-miesiaca.test.ts.
--
-- Program nie zna wszystkiego, co jest w księdze biura, i daje wtedy „brak”. Pracownik biura wpisuje tę
-- kwotę ze swojego programu:
--   * obowiązuje najwyżej jedna na firmę, miesiąc i rodzaj (indeks częściowy); poprawka zamyka poprzednią
--     i dodaje nową, więc w tabeli zostaje ślad każdej;
--   * liczy się tylko u biura, które ją wpisało: nowe biuro jej nie widzi, a baza nie bierze jej pod uwagę;
--   * klient nie ma do tabeli dostępu, a dziennik, który widzi, nie ma kwoty. Zobaczy ją po wysłaniu,
--     w biuro_kwoty, jak każdą inną.
-- Zapis, wycofanie i zatwierdzenie jednego miesiąca idą po kolei (blokada doradcza).
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.biuro_kwoty_wpisane (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  biuro_id UUID REFERENCES public.biura(id) ON DELETE SET NULL,
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  miesiac DATE NOT NULL,
  rodzaj TEXT NOT NULL,
  kwota_gr BIGINT NOT NULL,
  wpisal UUID REFERENCES public.users(id) ON DELETE SET NULL,
  wpisano_o TIMESTAMPTZ NOT NULL DEFAULT now(),
  wycofal UUID REFERENCES public.users(id) ON DELETE SET NULL,
  wycofano_o TIMESTAMPTZ,
  -- Te same granice co w biuro_kwoty (00245).
  CONSTRAINT biuro_kwoty_wpisane_miesiac_check CHECK (isfinite(miesiac) AND EXTRACT(DAY FROM miesiac) = 1),
  CONSTRAINT biuro_kwoty_wpisane_rodzaj_check CHECK (rodzaj IN ('zus_spoleczne', 'zdrowotna')),
  CONSTRAINT biuro_kwoty_wpisane_kwota_check CHECK (kwota_gr BETWEEN 0 AND 9007199254740991)
);

CREATE UNIQUE INDEX IF NOT EXISTS biuro_kwoty_wpisane_obowiazuje_key
  ON public.biuro_kwoty_wpisane(tenant_id, miesiac, rodzaj) WHERE wycofano_o IS NULL;
CREATE INDEX IF NOT EXISTS idx_biuro_kwoty_wpisane_biuro ON public.biuro_kwoty_wpisane(biuro_id);

-- Do tej migracji biuro zatwierdzało tylko kwoty programu, więc wartość domyślna jest prawdziwa dla starych wierszy.
ALTER TABLE public.biuro_kwoty ADD COLUMN IF NOT EXISTS zrodlo TEXT NOT NULL DEFAULT 'program'
  CONSTRAINT biuro_kwoty_zrodlo_check CHECK (zrodlo IN ('program', 'biuro'));

-- ─── Zapis i wycofanie ──────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.biuro_wpisz_kwote(
  p_tenant UUID,
  p_miesiac DATE,
  p_rodzaj TEXT,
  p_kwota_gr BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_biuro UUID;
  v_rodzaj_firmy TEXT;
BEGIN
  -- Nieistniejąca firma daje tę samą odmowę co cudza.
  SELECT f.biuro_id, f.rodzaj INTO v_biuro, v_rodzaj_firmy
    FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = p_tenant;
  IF v_biuro IS NULL THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1 OR p_rodzaj IS NULL OR p_kwota_gr IS NULL
     OR v_rodzaj_firmy IS DISTINCT FROM 'dzialalnosc' THEN
    RAISE EXCEPTION 'invalid_month_or_value' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('biuro_kwoty:' || p_tenant::text || ':' || p_miesiac::text, 0));
  -- Ponowienie tej samej kwoty nie zmienia czasu ani osoby i nie dopisuje dziennika.
  IF EXISTS (
    SELECT 1 FROM public.biuro_kwoty_wpisane AS w
     WHERE w.tenant_id = p_tenant AND w.miesiac = p_miesiac AND w.rodzaj = p_rodzaj
       AND w.biuro_id = v_biuro AND w.kwota_gr = p_kwota_gr AND w.wycofano_o IS NULL
  ) THEN
    RETURN;
  END IF;
  -- Zamyka też kwotę poprzedniego biura, bo obowiązuje najwyżej jedna.
  UPDATE public.biuro_kwoty_wpisane AS w
     SET wycofano_o = now(), wycofal = v_user
   WHERE w.tenant_id = p_tenant AND w.miesiac = p_miesiac AND w.rodzaj = p_rodzaj AND w.wycofano_o IS NULL;
  -- Zły rodzaj i kwotę ujemną odrzucają więzy tabeli; cofa się wtedy całość.
  INSERT INTO public.biuro_kwoty_wpisane (biuro_id, tenant_id, miesiac, rodzaj, kwota_gr, wpisal)
  VALUES (v_biuro, p_tenant, p_miesiac, p_rodzaj, p_kwota_gr, v_user);

  -- Bez kwoty: dziennik widzi klient.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    p_tenant, v_user, 'biuro.amount_entered', 'tenant', p_tenant,
    jsonb_build_object('miesiac', p_miesiac, 'rodzaj', p_rodzaj)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.biuro_wycofaj_kwote(
  p_tenant UUID,
  p_miesiac DATE,
  p_rodzaj TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_biuro UUID;
BEGIN
  SELECT f.biuro_id INTO v_biuro FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = p_tenant;
  IF v_biuro IS NULL THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1 OR p_rodzaj IS NULL THEN
    RAISE EXCEPTION 'invalid_month_or_value' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('biuro_kwoty:' || p_tenant::text || ':' || p_miesiac::text, 0));
  UPDATE public.biuro_kwoty_wpisane AS w
     SET wycofano_o = now(), wycofal = v_user
   WHERE w.tenant_id = p_tenant AND w.miesiac = p_miesiac AND w.rodzaj = p_rodzaj
     AND w.biuro_id = v_biuro AND w.wycofano_o IS NULL;
  -- Ponowienie: nie ma już czego wycofać.
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    p_tenant, v_user, 'biuro.amount_withdrawn', 'tenant', p_tenant,
    jsonb_build_object('miesiac', p_miesiac, 'rodzaj', p_rodzaj)
  );
END;
$$;

-- ─── Zatwierdzenie ──────────────────────────────────────────────

-- Treść z 00245. Nowe są: odmowa dla spółki, przed końcem miesiąca i bez obu składek, blokada, zgodność z kwotą
-- wpisaną przez biuro i kolumna `zrodlo`.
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
       OR (v_kwota ->> 'kwota_gr') !~ '^-?\d{1,18}$' THEN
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
  UPDATE public.biuro_kwoty AS k
     SET zrodlo = CASE WHEN EXISTS (
           SELECT 1 FROM public.biuro_kwoty_wpisane AS w
            WHERE w.tenant_id = p_tenant AND w.miesiac = p_miesiac AND w.biuro_id = v_biuro
              AND w.rodzaj = k.rodzaj AND w.wycofano_o IS NULL
         ) THEN 'biuro' ELSE 'program' END
   WHERE k.tenant_id = p_tenant AND k.miesiac = p_miesiac AND k.wersja = v_wersja;

  -- Bez numeru wersji: dziennik widzi klient, a o niewysłanej poprawce ma się nie dowiedzieć.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    p_tenant, v_user, 'biuro.month_approved', 'tenant', p_tenant,
    jsonb_build_object('miesiac', p_miesiac)
  );
  RETURN v_wersja;
END;
$$;

COMMENT ON TABLE public.biuro_kwoty_wpisane IS
  '00263: kwoty składek wpisane przez biuro z jego programu, z historią poprawek. Widzi je tylko biuro, które je wpisało.';
COMMENT ON COLUMN public.biuro_kwoty.zrodlo IS
  '00263: skąd jest zatwierdzona kwota: program (policzył FaktWay) albo biuro (wpisana z programu biura).';
COMMENT ON FUNCTION public.biuro_wpisz_kwote(UUID, DATE, TEXT, BIGINT) IS
  '00263: kwota składki z programu biura; zastępuje poprzednią. Tylko pracownik biura z aktywnym membership w firmie.';
COMMENT ON FUNCTION public.biuro_wycofaj_kwote(UUID, DATE, TEXT) IS
  '00263: wycofuje kwotę wpisaną przez to biuro; wraca to, co liczy program.';
COMMENT ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) IS
  '00263: nowa wersja obu składek zakończonego miesiąca działalności [{rodzaj, kwota_gr, termin, zrodlo?}]; oddaje jej numer (te same kwoty: numer dotychczasowej). Tylko pracownik biura z aktywnym membership w firmie.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_wpisz_kwote(UUID, DATE, TEXT, BIGINT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_wycofaj_kwote(UUID, DATE, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_wpisz_kwote(UUID, DATE, TEXT, BIGINT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_wycofaj_kwote(UUID, DATE, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) TO authenticated;

-- ─── RLS ────────────────────────────────────────────────────────

ALTER TABLE public.biuro_kwoty_wpisane ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.biuro_kwoty_wpisane FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.biuro_kwoty_wpisane TO authenticated;

DROP POLICY IF EXISTS biuro_kwoty_wpisane_select ON public.biuro_kwoty_wpisane;
CREATE POLICY biuro_kwoty_wpisane_select ON public.biuro_kwoty_wpisane
  FOR SELECT TO authenticated
  USING ((tenant_id, biuro_id) IN (SELECT f.tenant_id, f.biuro_id FROM public.moi_klienci_biura() AS f));

NOTIFY pgrst, 'reload schema';
