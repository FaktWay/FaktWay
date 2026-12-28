-- ═══════════════════════════════════════════════════════════════
-- 00298: paczka miesiąca dla biura rachunkowego (zadanie Z-181).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: dwie nowe tabele z wyzwalaczami i sześć nowych funkcji, bez zmiany istniejących
-- tabel i danych. Potrzebuje 00244 i 00277. Poprzednie wydanie tych tabel nie zna i działa bez zmian.
--
-- biuro_paczki: zlecenie (biuro, miesiąc, osoba, stan i pliki ZIP). biuro_paczki_klienci: każdy klient, o którego
-- poproszono, także pominięty, z powodem. Zakłada je tylko biuro_zlec_paczke, a stan zapisuje zadanie w tle.
--
-- Dostęp. Zleca i pobiera osoba z sesji, tylko dla firm z moi_klienci_biura() (razem z drugim krokiem logowania).
-- Zadanie nie ma sesji, więc pyta przed każdą firmą biuro_paczka_dostep. Pobranie wymaga dostępu do każdej firmy
-- z paczki, także pominiętej, bo zestawienie wymienia ją z nazwy. Firmy w stanie 'bez_dostepu' w pliku nie ma.
--
-- Klucz pliku stoi w `pliki`, zanim plik powstanie, więc sprzątanie zna go także po nieudanym zadaniu.
-- Usunięcie firmy, biura albo konta zostawia wiersz bez wskazania: bez niego nikt nie usunąłby pliku, a pobrać go
-- już się nie da.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.biuro_paczki (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  biuro_id UUID REFERENCES public.biura(id) ON DELETE SET NULL,
  user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  miesiac DATE NOT NULL,
  stan TEXT NOT NULL DEFAULT 'czeka',
  utworzono_o TIMESTAMPTZ NOT NULL DEFAULT now(),
  zakonczono_o TIMESTAMPTZ,
  -- Od tej chwili pliku nie da się pobrać, a sprzątanie może go usunąć.
  wygasa_o TIMESTAMPTZ,
  -- [{nr, klucz, nazwa, rozmiar}]; rozmiar jest null, dopóki plik nie leży w magazynie.
  pliki JSONB NOT NULL DEFAULT '[]'::jsonb,
  blad TEXT,
  pliki_usunieto_o TIMESTAMPTZ,
  CONSTRAINT biuro_paczki_miesiac_check CHECK (isfinite(miesiac) AND EXTRACT(DAY FROM miesiac) = 1),
  CONSTRAINT biuro_paczki_stan_check CHECK (stan IN ('czeka', 'trwa', 'gotowa', 'blad')),
  CONSTRAINT biuro_paczki_pliki_check CHECK (jsonb_typeof(pliki) = 'array'),
  CONSTRAINT biuro_paczki_koniec_check CHECK (
    (wygasa_o IS NULL) = (stan IN ('czeka', 'trwa')) AND (wygasa_o IS NULL) = (zakonczono_o IS NULL)
  ),
  CONSTRAINT biuro_paczki_gotowa_check CHECK (stan <> 'gotowa' OR (
    pliki <> '[]'::jsonb
    AND jsonb_array_length(jsonb_path_query_array(pliki, '$[*].rozmiar ? (@.type() == "number")')) = jsonb_array_length(pliki)
  )),
  CONSTRAINT biuro_paczki_blad_check CHECK ((stan = 'blad') = (blad IS NOT NULL)),
  CONSTRAINT biuro_paczki_usunieto_check CHECK (pliki_usunieto_o IS NULL OR pliki_usunieto_o >= wygasa_o)
);

-- Jedna osoba ma naraz jedno zlecenie.
CREATE UNIQUE INDEX IF NOT EXISTS biuro_paczki_jedna_naraz ON public.biuro_paczki(user_id) WHERE stan IN ('czeka', 'trwa');
CREATE INDEX IF NOT EXISTS idx_biuro_paczki_osoba ON public.biuro_paczki(user_id, utworzono_o DESC);
CREATE INDEX IF NOT EXISTS idx_biuro_paczki_biuro ON public.biuro_paczki(biuro_id);

CREATE TABLE IF NOT EXISTS public.biuro_paczki_klienci (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  paczka_id UUID NOT NULL REFERENCES public.biuro_paczki(id) ON DELETE CASCADE,
  tenant_id UUID REFERENCES public.tenants(id) ON DELETE SET NULL,
  -- Kolejność składania: od niej zależy podział na pliki.
  lp INTEGER NOT NULL,
  stan TEXT NOT NULL,
  -- Dlaczego klienta nie ma w paczce.
  powod TEXT,
  -- Numer pliku z biuro_paczki.pliki; zostaje przy klientach, których folder w nim jest.
  plik INTEGER,
  dokumentow INTEGER,
  -- [{plik, powod, liczba}]: czego brakuje w folderze klienta.
  braki JSONB NOT NULL DEFAULT '[]'::jsonb,
  CONSTRAINT biuro_paczki_klienci_raz UNIQUE (paczka_id, tenant_id),
  CONSTRAINT biuro_paczki_klienci_stan_check CHECK (stan IN ('czeka', 'gotowy', 'pominiety', 'blad', 'bez_dostepu')),
  CONSTRAINT biuro_paczki_klienci_powod_check CHECK ((powod IS NOT NULL) = (stan IN ('pominiety', 'blad', 'bez_dostepu'))),
  CONSTRAINT biuro_paczki_klienci_dlugosc_check CHECK (char_length(powod) BETWEEN 1 AND 1000),
  CONSTRAINT biuro_paczki_klienci_plik_check CHECK ((stan = 'gotowy') = (plik IS NOT NULL)),
  CONSTRAINT biuro_paczki_klienci_braki_check CHECK (jsonb_typeof(braki) = 'array')
);
CREATE INDEX IF NOT EXISTS idx_biuro_paczki_klienci_firma ON public.biuro_paczki_klienci(tenant_id);

-- Koniec zlecenia ustala baza: plik gotowej paczki da się pobrać 24 godziny i nikt tego nie przedłuży. Zakończonego nie
-- zmienia już żaden zapis, także ponowienie z tą samą listą `pliki`; wyjątki to znacznik usunięcia, skrócenie terminu
-- i wskazania zerowane przez ON DELETE SET NULL. Zadanie zapisuje `pliki` tuż przed każdą wysyłką do magazynu, więc gdy
-- rusza po zamknięciu zlecenia (kolejka stała, worker nie działał), pada tutaj, zanim zostawi plik, którego nikt nie usunie.
CREATE OR REPLACE FUNCTION public.biuro_paczki_koniec_jest_koncem()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  c_wolno CONSTANT TEXT[] := ARRAY['pliki_usunieto_o', 'wygasa_o', 'biuro_id', 'user_id'];
BEGIN
  IF OLD.stan IN ('czeka', 'trwa') THEN
    IF NEW.stan IN ('gotowa', 'blad') THEN
      NEW.zakonczono_o := now();
      NEW.wygasa_o := now() + CASE NEW.stan WHEN 'gotowa' THEN INTERVAL '24 hours' ELSE INTERVAL '0' END;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW IS NOT DISTINCT FROM OLD
     OR to_jsonb(NEW) - c_wolno IS DISTINCT FROM to_jsonb(OLD) - c_wolno
     OR NEW.wygasa_o > OLD.wygasa_o
     OR NEW.biuro_id IS DISTINCT FROM OLD.biuro_id AND NEW.biuro_id IS NOT NULL
     OR NEW.user_id IS DISTINCT FROM OLD.user_id AND NEW.user_id IS NOT NULL THEN
    RAISE EXCEPTION 'package_closed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trigger_biuro_paczki_koniec ON public.biuro_paczki;
CREATE TRIGGER trigger_biuro_paczki_koniec
  BEFORE UPDATE ON public.biuro_paczki
  FOR EACH ROW EXECUTE FUNCTION public.biuro_paczki_koniec_jest_koncem();

-- Od wierszy klientów zależy, kto pobierze plik i czyj dziennik to zapisze, więc po końcu też się nie zmieniają.
CREATE OR REPLACE FUNCTION public.biuro_paczki_klienci_koniec_jest_koncem()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.tenant_id IS NULL AND OLD.tenant_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.biuro_paczki AS p WHERE p.id = OLD.paczka_id AND p.stan IN ('gotowa', 'blad')) THEN
    RAISE EXCEPTION 'package_clients_closed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trigger_biuro_paczki_klienci_koniec ON public.biuro_paczki_klienci;
CREATE TRIGGER trigger_biuro_paczki_klienci_koniec
  BEFORE UPDATE ON public.biuro_paczki_klienci
  FOR EACH ROW EXECUTE FUNCTION public.biuro_paczki_klienci_koniec_jest_koncem();

-- ─── Zlecenie ───────────────────────────────────────────────────

-- p_klienci: [{tenant_id, powod}] w kolejności listy; `powod` null znaczy, że klient wchodzi do paczki. Powód
-- ustala serwer (stanFirmy), a baza pilnuje tego, co wie sama: dostępu, zatwierdzenia i kompletu dokumentów.
CREATE OR REPLACE FUNCTION public.biuro_zlec_paczke(p_miesiac DATE, p_klienci JSONB)
RETURNS TABLE (paczka_id UUID, nowa BOOLEAN, za_miesiac DATE)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_user UUID := auth.uid();
  v_biuro UUID;
  v_biur INTEGER;
  v_id UUID;
  v_miesiac DATE;
BEGIN
  IF EXTRACT(DAY FROM p_miesiac) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'invalid_month' USING ERRCODE = '22023';
  END IF;
  IF (now() AT TIME ZONE 'Europe/Warsaw')::date < (p_miesiac + INTERVAL '1 month')::date THEN
    RAISE EXCEPTION 'month_not_finished' USING ERRCODE = '22023';
  END IF;
  -- Osobne IF, bo SQL nie obiecuje kolejności warunków w OR.
  IF jsonb_typeof(p_klienci) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_clients' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_klienci) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'invalid_clients' USING ERRCODE = '22023';
  END IF;

  -- Nieistniejąca firma daje tę samą odmowę co cudza.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_klienci) AS e
     WHERE NOT EXISTS (SELECT 1 FROM public.moi_klienci_biura() AS f WHERE f.tenant_id::text = e.value ->> 'tenant_id')
  ) THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  SELECT count(DISTINCT f.biuro_id), min(f.biuro_id::text)::uuid INTO v_biur, v_biuro
    FROM jsonb_array_elements(p_klienci) AS e
    JOIN public.moi_klienci_biura() AS f ON f.tenant_id::text = e.value ->> 'tenant_id';
  -- Plik leży w katalogu jednego biura.
  IF v_biur <> 1 THEN
    RAISE EXCEPTION 'many_offices' USING ERRCODE = '22023';
  END IF;

  -- Zlecenia jednej osoby po kolei: dwa kliknięcia naraz nie założą dwóch.
  PERFORM pg_advisory_xact_lock(hashtextextended('biuro_paczki:' || v_user::text, 0));
  -- Zadanie ma do 3 prób po najwyżej 4 godziny, więc krótszy próg zamknąłby trwające. Gdy ruszy dopiero po zamknięciu,
  -- zatrzyma je trigger_biuro_paczki_koniec. Gdy długo czekało w kolejce i właśnie wysyła plik, klucz już tu stoi,
  -- a sprzątanie bierze zlecenie 'blad' dopiero 12 godzin po zamknięciu, czyli po końcu tej próby.
  UPDATE public.biuro_paczki AS p
     SET stan = 'blad', blad = 'Przygotowanie paczki przerwało się. Zleć ją ponownie.'
   WHERE p.user_id = v_user AND p.stan IN ('czeka', 'trwa') AND p.utworzono_o < now() - INTERVAL '24 hours';
  SELECT p.id, p.miesiac INTO v_id, v_miesiac FROM public.biuro_paczki AS p WHERE p.user_id = v_user AND p.stan IN ('czeka', 'trwa');
  IF v_id IS NOT NULL THEN
    RETURN QUERY SELECT v_id, FALSE, v_miesiac;
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_klienci) AS e WHERE e.value ->> 'powod' IS NULL) THEN
    RAISE EXCEPTION 'nothing_to_pack' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(p_klienci) AS e
      JOIN public.moi_klienci_biura() AS f ON f.tenant_id::text = e.value ->> 'tenant_id'
      LEFT JOIN public.biuro_miesiace AS bm ON bm.tenant_id = f.tenant_id AND bm.miesiac = p_miesiac
     WHERE e.value ->> 'powod' IS NULL
       -- Zatwierdzone kwoty to decyzja biura, więc poprzednie biuro nie wystarcza. Komplet dokumentów spółki to stan jej
       -- dokumentów i celowo zostaje po zmianie biura: tak samo pokazuje go lista (biuro_stan_miesiaca, 00254), a warunek
       -- na biuro odrzucałby tu firmę, którą lista ma za kompletną.
       AND CASE WHEN f.rodzaj = 'spolka' THEN bm.dokumenty_komplet_o WHEN bm.biuro_id = f.biuro_id THEN bm.zatwierdzono_o END IS NULL
  ) THEN
    RAISE EXCEPTION 'month_not_approved' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.biuro_paczki AS p (biuro_id, user_id, miesiac)
  VALUES (v_biuro, v_user, p_miesiac)
  RETURNING p.id INTO v_id;
  -- Ta sama firma dwa razy odpada na biuro_paczki_klienci_raz.
  INSERT INTO public.biuro_paczki_klienci (paczka_id, tenant_id, lp, stan, powod)
  SELECT v_id, (e.value ->> 'tenant_id')::uuid, e.lp,
         CASE WHEN e.value ->> 'powod' IS NULL THEN 'czeka' ELSE 'pominiety' END, e.value ->> 'powod'
    FROM jsonb_array_elements(p_klienci) WITH ORDINALITY AS e(value, lp);

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  SELECT kl.tenant_id, v_user, 'biuro.package_requested', 'tenant', kl.tenant_id, jsonb_build_object('miesiac', p_miesiac)
    FROM public.biuro_paczki_klienci AS kl
   WHERE kl.paczka_id = v_id AND kl.stan = 'czeka';
  RETURN QUERY SELECT v_id, TRUE, p_miesiac;
END;
$$;

-- Zadanie nie weszło do kolejki: bez tego zlecenie blokowałoby następne. Zaczętego nie zamyka.
CREATE OR REPLACE FUNCTION public.biuro_zamknij_paczke(p_paczka UUID)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.biuro_paczki AS p
     SET stan = 'blad', blad = 'Nie udało się zacząć przygotowania paczki. Zleć ją ponownie.'
   WHERE p.id = p_paczka AND p.user_id = auth.uid() AND p.stan = 'czeka'
     AND p.biuro_id IN (SELECT public.moje_biura());
$$;

-- ─── Zadanie w tle ──────────────────────────────────────────────

-- Ten sam warunek co w moi_klienci_biura(), dla osoby i biura ze zlecenia. Drugiego kroku logowania nie ma, bo nie ma
-- sesji: sprawdziło go zlecenie, a sprawdzi jeszcze pobranie.
CREATE OR REPLACE FUNCTION public.biuro_paczka_dostep(p_paczka UUID, p_tenant UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.biuro_paczki AS z
      JOIN public.biuro_klienci AS k ON k.biuro_id = z.biuro_id AND k.tenant_id = p_tenant
      JOIN public.biuro_pracownicy AS p ON p.biuro_id = z.biuro_id AND p.user_id = z.user_id
      JOIN public.memberships AS m ON m.organization_id = k.tenant_id AND m.user_id = p.user_id AND m.status = 'active'
      JOIN public.tenants AS t ON t.id = k.tenant_id AND t.deleted_at IS NULL
     WHERE z.id = p_paczka
  );
$$;

-- ─── Pobranie ───────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.biuro_pobierz_paczke(p_paczka UUID, p_nr INTEGER)
RETURNS TABLE (klucz TEXT, nazwa TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_paczka public.biuro_paczki%ROWTYPE;
  v_plik JSONB;
BEGIN
  SELECT * INTO v_paczka FROM public.biuro_paczki AS p
   WHERE p.id = p_paczka AND p.user_id = auth.uid() AND p.biuro_id IN (SELECT public.moje_biura());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;
  IF v_paczka.stan <> 'gotowa' THEN
    RAISE EXCEPTION 'package_not_ready' USING ERRCODE = 'P0001';
  END IF;
  IF v_paczka.wygasa_o <= now() THEN
    RAISE EXCEPTION 'package_expired' USING ERRCODE = 'P0001';
  END IF;
  -- Firma usunięta z bazy (tenant_id null) też zamyka plik.
  IF EXISTS (
    SELECT 1 FROM public.biuro_paczki_klienci AS kl
     WHERE kl.paczka_id = v_paczka.id AND kl.stan <> 'bez_dostepu'
       AND NOT EXISTS (
         SELECT 1 FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = kl.tenant_id AND f.biuro_id = v_paczka.biuro_id
       )
  ) THEN
    RAISE EXCEPTION 'package_access_lost' USING ERRCODE = '42501';
  END IF;
  SELECT e.value INTO v_plik FROM jsonb_array_elements(v_paczka.pliki) AS e WHERE (e.value ->> 'nr')::integer = p_nr;
  IF v_plik IS NULL THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  SELECT kl.tenant_id, auth.uid(), 'biuro.package_downloaded', 'tenant', kl.tenant_id, jsonb_build_object('miesiac', v_paczka.miesiac)
    FROM public.biuro_paczki_klienci AS kl
   WHERE kl.paczka_id = v_paczka.id AND kl.plik = p_nr;
  RETURN QUERY SELECT v_plik ->> 'klucz', v_plik ->> 'nazwa';
END;
$$;

-- ─── Uprawnienia ────────────────────────────────────────────────

ALTER TABLE public.biuro_paczki ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.biuro_paczki_klienci ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "biuro_paczki_select" ON public.biuro_paczki;
CREATE POLICY "biuro_paczki_select" ON public.biuro_paczki FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) AND biuro_id IN (SELECT public.moje_biura()));

-- Zlecenia pilnuje polityka biuro_paczki; tu dochodzi obecny dostęp do firmy.
DROP POLICY IF EXISTS "biuro_paczki_klienci_select" ON public.biuro_paczki_klienci;
CREATE POLICY "biuro_paczki_klienci_select" ON public.biuro_paczki_klienci FOR SELECT TO authenticated
  USING (
    (paczka_id, tenant_id) IN (
      SELECT p.id, f.tenant_id FROM public.biuro_paczki AS p JOIN public.moi_klienci_biura() AS f ON f.biuro_id = p.biuro_id
    )
  );

REVOKE ALL ON public.biuro_paczki, public.biuro_paczki_klienci FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.biuro_paczki, public.biuro_paczki_klienci TO authenticated;
GRANT SELECT, UPDATE, DELETE ON public.biuro_paczki, public.biuro_paczki_klienci TO service_role;

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_paczki_koniec_jest_koncem(), public.biuro_paczki_klienci_koniec_jest_koncem() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_zlec_paczke(DATE, JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_zamknij_paczke(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_paczka_dostep(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_pobierz_paczke(UUID, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_zlec_paczke(DATE, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_zamknij_paczke(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_pobierz_paczke(UUID, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_paczka_dostep(UUID, UUID) TO service_role;

COMMENT ON TABLE public.biuro_paczki IS
  '00298: zlecenia paczki miesiąca biura. Pliki leżą pod biura/<biuro>/paczki/<zlecenie>/, żyją 24 godziny i usuwa je cron.document-archive-cleanup; wiersz zostaje.';
COMMENT ON TABLE public.biuro_paczki_klienci IS
  '00298: klienci zlecenia paczki, także pominięci (z powodem). Stan zapisuje zadanie biuro.month-package.requested.';
COMMENT ON FUNCTION public.biuro_zlec_paczke(DATE, JSONB) IS
  '00298: zakłada zlecenie paczki zakończonego miesiąca [{tenant_id, powod}] albo oddaje to, które ta osoba już ma (nowa = false, za_miesiac mówi, za który miesiąc).';
COMMENT ON FUNCTION public.biuro_pobierz_paczke(UUID, INTEGER) IS
  '00298: klucz pliku dla osoby, która zleciła, dopóki ma dostęp do każdej firmy z paczki; zapisuje pobranie w dzienniku firm z tego pliku.';

NOTIFY pgrst, 'reload schema';
