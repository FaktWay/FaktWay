-- ═══════════════════════════════════════════════════════════════
-- 00245: kwoty zatwierdzone przez biuro dla klienta (zadanie Z-025).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela i cztery nowe
-- funkcje, bez zmiany istniejących tabel i danych. Potrzebuje 00244.
--
-- Klient nie widzi kwot, zanim biuro ich nie zatwierdzi i nie wyśle:
--   * zatwierdzenie zapisuje całą nową wersję; wcześniejszych nie zmienia
--     i cofa znacznik wysłania miesiąca, bo nowa wersja czeka na wysłanie.
--     Te same kwoty co w ostatniej wersji (drugie kliknięcie, ponowione
--     żądanie) nie tworzą wersji i nie cofają wysłania;
--   * wysłanie dotyczy ostatniej wersji; klient widzi tylko ostatnią WYSŁANĄ;
--   * „zapłacone” oznacza klient (owner albo admin), nigdy biuro.
-- Klient, który zapłacił poprzednią wersję, nie może zobaczyć tej samej kwoty
-- jako niezapłaconej, więc wysłanie przenosi jego oznaczenie, gdy rodzaj
-- i kwota się nie zmieniły.
--
-- Firmy biura pochodzą tylko z moi_klienci_biura() (00244). Stan należy do
-- firmy i miesiąca, jak w 00244: po zmianie biura widzi go nowe biuro. Wysłać
-- może jednak tylko kwoty, które samo zatwierdziło: biuro_id wersji wskazuje
-- biuro, które za nią odpowiada (NULL, gdy je usunięto).
--
-- Wszystkie trzy zapisy blokują wiersz miesiąca w biuro_miesiace, więc dla
-- jednej firmy i miesiąca idą po kolei.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.biuro_kwoty (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  biuro_id UUID REFERENCES public.biura(id) ON DELETE SET NULL,
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  miesiac DATE NOT NULL,
  wersja INTEGER NOT NULL,
  rodzaj TEXT NOT NULL,
  kwota_gr BIGINT NOT NULL,
  termin DATE NOT NULL,
  zatwierdzil UUID REFERENCES public.users(id) ON DELETE SET NULL,
  zatwierdzono_o TIMESTAMPTZ NOT NULL DEFAULT now(),
  wyslano_o TIMESTAMPTZ,
  zaplacono_o TIMESTAMPTZ,
  zaplacil UUID REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT biuro_kwoty_wersja_rodzaj_key UNIQUE (tenant_id, miesiac, wersja, rodzaj),
  CONSTRAINT biuro_kwoty_miesiac_check CHECK (isfinite(miesiac) AND EXTRACT(DAY FROM miesiac) = 1),
  CONSTRAINT biuro_kwoty_wersja_check CHECK (wersja >= 1),
  -- Podatek dochodowy i VAT liczy biuro w swoim programie, więc nie mają tu wiersza.
  CONSTRAINT biuro_kwoty_rodzaj_check CHECK (rodzaj IN ('zus_spoleczne', 'zdrowotna')),
  -- Górna granica to największa liczba całkowita, którą JSON oddaje bez utraty dokładności.
  CONSTRAINT biuro_kwoty_kwota_check CHECK (kwota_gr BETWEEN 0 AND 9007199254740991),
  CONSTRAINT biuro_kwoty_termin_check CHECK (isfinite(termin) AND termin > miesiac),
  CONSTRAINT biuro_kwoty_zaplata_check CHECK (zaplacono_o IS NULL OR wyslano_o IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_biuro_kwoty_biuro ON public.biuro_kwoty(biuro_id);

-- ─── Widok klienta ──────────────────────────────────────────────

-- SECURITY DEFINER, bo polityka biuro_kwoty pytająca o samą siebie zapętla się.
-- Oddaje tylko kwoty aktywnej firmy zalogowanego (get_current_tenant_id, 00037).
CREATE OR REPLACE FUNCTION public.moje_wyslane_kwoty()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT k.id
    FROM public.biuro_kwoty AS k
   WHERE k.tenant_id = (SELECT public.get_current_tenant_id())
     AND k.wyslano_o IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.biuro_kwoty AS n
        WHERE n.tenant_id = k.tenant_id AND n.miesiac = k.miesiac
          AND n.wersja > k.wersja AND n.wyslano_o IS NOT NULL
     );
$$;

-- ─── Biuro: zatwierdzenie ───────────────────────────────────────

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
  v_kwota JSONB;
  v_wersja INTEGER;
  v_te_same BOOLEAN;
BEGIN
  -- Nieistniejąca firma daje tę samą odmowę co cudza.
  SELECT f.biuro_id INTO v_biuro FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = p_tenant;
  IF v_biuro IS NULL THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'invalid_month' USING ERRCODE = '22023';
  END IF;
  -- Dwa osobne IF, bo SQL nie obiecuje kolejności warunków w OR.
  IF jsonb_typeof(p_kwoty) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_amounts' USING ERRCODE = '22023';
  END IF;
  -- Pusta lista zatwierdziłaby miesiąc, w którym nie ma czego wysłać.
  IF jsonb_array_length(p_kwoty) = 0 THEN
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

  -- Te same kwoty zatwierdzone przez to samo biuro: miesiąc ma nową datę zatwierdzenia, wersja i wysłanie zostają.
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

    -- Zły rodzaj, kwotę ujemną i powtórzony rodzaj odrzucają więzy tabeli; cofa się wtedy całość.
    INSERT INTO public.biuro_kwoty
           (biuro_id, tenant_id, miesiac, wersja, rodzaj, kwota_gr, termin, zatwierdzil, zatwierdzono_o)
    SELECT v_biuro, p_tenant, p_miesiac, v_wersja,
           e.value ->> 'rodzaj', (e.value ->> 'kwota_gr')::bigint, (e.value ->> 'termin')::date, v_user, now()
      FROM jsonb_array_elements(p_kwoty) AS e;
  END IF;

  -- Bez numeru wersji: dziennik widzi klient, a o niewysłanej poprawce ma się nie dowiedzieć.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    p_tenant, v_user, 'biuro.month_approved', 'tenant', p_tenant,
    jsonb_build_object('miesiac', p_miesiac)
  );
  RETURN v_wersja;
END;
$$;

-- ─── Biuro: wysłanie ────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.biuro_wyslij_kwoty(
  p_tenants UUID[],
  p_miesiac DATE
)
RETURNS TABLE (tenant_id UUID, wynik TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_user UUID := auth.uid();
  v_moje JSONB;
  v_tenant UUID;
  v_biuro UUID;
  v_zatwierdzono TIMESTAMPTZ;
  v_wersja INTEGER;
  v_zaplacone JSONB;
BEGIN
  -- PostgREST oddaje najwyżej 1000 wierszy: przy dłuższej liście część wyników by zginęła.
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1
     OR p_tenants IS NULL OR cardinality(p_tenants) > 1000
     OR array_position(p_tenants, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid_month_or_value' USING ERRCODE = '22023';
  END IF;

  -- Raz dla całej listy: firma i jej biuro, tylko klienci zalogowanego.
  SELECT COALESCE(jsonb_object_agg(f.tenant_id, f.biuro_id), '{}'::jsonb) INTO v_moje
    FROM public.moi_klienci_biura() AS f;

  -- Stała kolejność firm: dwa wysłania naraz nie zablokują się nawzajem.
  FOR v_tenant IN SELECT DISTINCT t.id FROM unnest(p_tenants) AS t(id) ORDER BY t.id LOOP
    tenant_id := v_tenant;

    v_biuro := (v_moje ->> v_tenant::text)::uuid;

    IF v_biuro IS NULL THEN
      wynik := 'brak_dostepu';
      RETURN NEXT;
      CONTINUE;
    END IF;

    v_zatwierdzono := NULL;
    SELECT bm.zatwierdzono_o INTO v_zatwierdzono
      FROM public.biuro_miesiace AS bm
     WHERE bm.tenant_id = v_tenant AND bm.miesiac = p_miesiac
       FOR UPDATE;
    SELECT max(k.wersja) INTO v_wersja
      FROM public.biuro_kwoty AS k
     WHERE k.tenant_id = v_tenant AND k.miesiac = p_miesiac;

    -- Kwoty zatwierdzone przez poprzednie biuro czekają na zatwierdzenie przez obecne.
    IF v_zatwierdzono IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.biuro_kwoty AS k
       WHERE k.tenant_id = v_tenant AND k.miesiac = p_miesiac AND k.wersja = v_wersja AND k.biuro_id = v_biuro
    ) THEN
      wynik := 'niezatwierdzony';
      RETURN NEXT;
      CONTINUE;
    END IF;

    wynik := 'wyslano';
    RETURN NEXT;

    -- Ponowienie nie zmienia daty wysłania i nie dopisuje dziennika.
    -- Oznaczenie zapłaty przechodzi z ostatniej wysłanej wersji z tym samym rodzajem i kwotą.
    UPDATE public.biuro_kwoty AS k
       SET wyslano_o = now(),
           (zaplacono_o, zaplacil) = (
             SELECT p.zaplacono_o, p.zaplacil
               FROM public.biuro_kwoty AS p
              WHERE p.tenant_id = k.tenant_id AND p.miesiac = k.miesiac
                AND p.rodzaj = k.rodzaj AND p.kwota_gr = k.kwota_gr
                AND p.wyslano_o IS NOT NULL
              ORDER BY p.wersja DESC
              LIMIT 1
           )
     WHERE k.tenant_id = v_tenant AND k.miesiac = p_miesiac AND k.wersja = v_wersja
       AND k.wyslano_o IS NULL;
    CONTINUE WHEN NOT FOUND;

    UPDATE public.biuro_miesiace AS bm
       SET kwoty_wyslano_o = now()
     WHERE bm.tenant_id = v_tenant AND bm.miesiac = p_miesiac;

    SELECT COALESCE(jsonb_agg(k.rodzaj ORDER BY k.rodzaj), '[]'::jsonb) INTO v_zaplacone
      FROM public.biuro_kwoty AS k
     WHERE k.tenant_id = v_tenant AND k.miesiac = p_miesiac AND k.wersja = v_wersja
       AND k.zaplacono_o IS NOT NULL;

    INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
    VALUES (
      v_tenant, v_user, 'biuro.amounts_sent', 'tenant', v_tenant,
      jsonb_build_object('miesiac', p_miesiac, 'wersja', v_wersja, 'zaplacone_wczesniej', v_zaplacone)
    );
  END LOOP;
END;
$$;

-- ─── Klient: zapłacone ──────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.klient_oznacz_zaplacone(
  p_id UUID,
  p_zaplacone BOOLEAN
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_kwota public.biuro_kwoty%ROWTYPE;
BEGIN
  SELECT * INTO v_kwota FROM public.biuro_kwoty AS k WHERE k.id = p_id;

  -- Pracownik biura tej firmy to biuro bez względu na rolę w niej, także owner
  -- (tak zostaje, gdy biuro zakłada klientowi firmę). Brak wiersza: ta sama odmowa.
  IF NOT (public.has_org_role(v_kwota.tenant_id, 'owner') OR public.has_org_role(v_kwota.tenant_id, 'admin'))
     OR EXISTS (SELECT 1 FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = v_kwota.tenant_id) THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF p_zaplacone IS NULL THEN
    RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023';
  END IF;

  -- Czeka na trwające zatwierdzenie albo wysłanie; warunki niżej czytają już stan po nim.
  PERFORM 1 FROM public.biuro_miesiace AS bm
    WHERE bm.tenant_id = v_kwota.tenant_id AND bm.miesiac = v_kwota.miesiac
      FOR UPDATE;

  -- Tylko kwota, którą klient widzi: wysłana i bez nowszej wysłanej wersji.
  -- Niewysłana daje tę samą odmowę co cudza, żeby nie zdradzić, że istnieje.
  IF NOT EXISTS (
    SELECT 1 FROM public.biuro_kwoty AS k WHERE k.id = p_id AND k.wyslano_o IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.biuro_kwoty AS n
     WHERE n.tenant_id = v_kwota.tenant_id AND n.miesiac = v_kwota.miesiac
       AND n.wersja > v_kwota.wersja AND n.wyslano_o IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'newer_version_sent' USING ERRCODE = 'P0001';
  END IF;

  -- Ponowienie nie zmienia daty ani osoby i nie dopisuje dziennika.
  UPDATE public.biuro_kwoty AS k
     SET zaplacono_o = CASE WHEN p_zaplacone THEN now() END,
         zaplacil = CASE WHEN p_zaplacone THEN v_user END
   WHERE k.id = p_id AND (k.zaplacono_o IS NOT NULL) IS DISTINCT FROM p_zaplacone;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_kwota.tenant_id, v_user, 'biuro.amount_paid_marked', 'tenant', v_kwota.tenant_id,
    jsonb_build_object(
      'miesiac', v_kwota.miesiac, 'wersja', v_kwota.wersja,
      'rodzaj', v_kwota.rodzaj, 'zaplacone', p_zaplacone
    )
  );
END;
$$;

COMMENT ON TABLE public.biuro_kwoty IS
  '00245: kwoty składek zatwierdzone przez biuro, w wersjach. Klient widzi tylko ostatnią wysłaną wersję.';
COMMENT ON FUNCTION public.moje_wyslane_kwoty() IS
  '00245: kwoty widoczne dla klienta: ostatnia wysłana wersja każdego miesiąca aktywnej firmy.';
COMMENT ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) IS
  '00245: nowa wersja wszystkich kwot miesiąca [{rodzaj, kwota_gr, termin}]; oddaje jej numer (te same kwoty: numer dotychczasowej). Tylko pracownik biura z aktywnym membership w firmie.';
COMMENT ON FUNCTION public.biuro_wyslij_kwoty(UUID[], DATE) IS
  '00245: wysyła klientom ostatnią zatwierdzoną wersję; wynik dla każdej firmy: wyslano, niezatwierdzony albo brak_dostepu.';
COMMENT ON FUNCTION public.klient_oznacz_zaplacone(UUID, BOOLEAN) IS
  '00245: klient (owner albo admin) oznacza widoczną kwotę jako zapłaconą albo to cofa; nigdy pracownik biura tej firmy.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.moje_wyslane_kwoty() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_wyslij_kwoty(UUID[], DATE) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.klient_oznacz_zaplacone(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.moje_wyslane_kwoty() TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_wyslij_kwoty(UUID[], DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.klient_oznacz_zaplacone(UUID, BOOLEAN) TO authenticated;

-- ─── RLS ────────────────────────────────────────────────────────

ALTER TABLE public.biuro_kwoty ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.biuro_kwoty FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.biuro_kwoty TO authenticated;

DROP POLICY IF EXISTS biuro_kwoty_select_biuro ON public.biuro_kwoty;
CREATE POLICY biuro_kwoty_select_biuro ON public.biuro_kwoty
  FOR SELECT TO authenticated
  USING (tenant_id IN (SELECT f.tenant_id FROM public.moi_klienci_biura() AS f));

DROP POLICY IF EXISTS biuro_kwoty_select_klient ON public.biuro_kwoty;
CREATE POLICY biuro_kwoty_select_klient ON public.biuro_kwoty
  FOR SELECT TO authenticated
  USING (id IN (SELECT public.moje_wyslane_kwoty()));

NOTIFY pgrst, 'reload schema';
