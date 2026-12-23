-- ═══════════════════════════════════════════════════════════════
-- 00243: biuro rachunkowe: tabele, RLS i wyłącznik (zadanie Z-003).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: trzy nowe tabele, trzy nowe
-- funkcje i wiersz wyłącznika biuroEnabled = false. Bez zmiany istniejących
-- tabel i danych; stara wersja aplikacji nowych obiektów nie zna.
--
-- Kto co widzi:
--   * pracownik biura: swoje biuro, jego pracowników i listę klientów
--     (polityki przez moje_biura(), nagłówek aktywnej firmy bez znaczenia);
--   * członek firmy klienta: tylko nazwę i logo biura aktywnej firmy, przez
--     biuro_mojej_firmy(). RLS ukrywa wiersze, nie kolumny, więc polityka na
--     tabeli biura pokazałaby mu też resztę wiersza;
--   * inni i niezalogowani: nic.
-- Członkostwo w biurze NIE otwiera danych firmy (faktury, koszty, wiersz
-- tenants). Te dalej daje tylko aktywne memberships.
--
-- Zapis: sesja użytkownika nie pisze do tych tabel wprost. Nazwę i logo
-- zmienia biuro_zmien_dane, tylko dla roli wlasciciel w tym biurze. Biuro,
-- pracowników i klientów zakłada na razie wyłącznie service_role (skrypt).
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.biura (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nazwa TEXT NOT NULL,
  logo_storage_key TEXT,
  demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- btrim zdejmuje tylko zwykłą spację, stąd wymóg litery albo cyfry (nazwa z twardych spacji byłaby pusta).
  CONSTRAINT biura_nazwa_check CHECK (
    nazwa = btrim(nazwa) AND char_length(nazwa) BETWEEN 2 AND 120
    AND nazwa !~ '[[:cntrl:]]' AND nazwa ~ '[[:alnum:]]'
  ),
  -- Klucz decyduje, czyj plik zobaczy klient, więc tylko katalog tego biura (wzór: 00203).
  CONSTRAINT biura_logo_storage_key_check CHECK (
    logo_storage_key IS NULL
    OR logo_storage_key ~ (
      '^biura/' || id::text
      || '/logo/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg)$'
    )
  )
);

CREATE TABLE IF NOT EXISTS public.biuro_pracownicy (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  biuro_id UUID NOT NULL REFERENCES public.biura(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  rola TEXT NOT NULL CHECK (rola IN ('wlasciciel', 'pracownik')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT biuro_pracownicy_user_biuro_key UNIQUE (user_id, biuro_id)
);

CREATE TABLE IF NOT EXISTS public.biuro_klienci (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  biuro_id UUID NOT NULL REFERENCES public.biura(id) ON DELETE CASCADE,
  -- Firma ma najwyżej jedno biuro.
  tenant_id UUID NOT NULL UNIQUE REFERENCES public.tenants(id) ON DELETE CASCADE,
  rodzaj TEXT NOT NULL CHECK (rodzaj IN ('dzialalnosc', 'spolka')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_biuro_pracownicy_biuro ON public.biuro_pracownicy(biuro_id);
CREATE INDEX IF NOT EXISTS idx_biuro_klienci_biuro ON public.biuro_klienci(biuro_id);

-- ─── Funkcje ────────────────────────────────────────────────────

-- SECURITY DEFINER, bo polityka biuro_pracownicy pytająca o samą siebie
-- zapętla się. Oddaje tylko biura zalogowanego.
CREATE OR REPLACE FUNCTION public.moje_biura()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p.biuro_id FROM public.biuro_pracownicy AS p WHERE p.user_id = auth.uid();
$$;

-- get_current_tenant_id() (00037) oddaje aktywną firmę tylko jej aktywnemu członkowi.
CREATE OR REPLACE FUNCTION public.biuro_mojej_firmy()
RETURNS TABLE (nazwa TEXT, logo_storage_key TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT b.nazwa, b.logo_storage_key
    FROM public.biuro_klienci AS k
    JOIN public.biura AS b ON b.id = k.biuro_id
   WHERE k.tenant_id = (SELECT public.get_current_tenant_id());
$$;

CREATE OR REPLACE FUNCTION public.biuro_zmien_dane(
  p_biuro UUID,
  p_nazwa TEXT,
  p_logo_storage_key TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_nazwa TEXT := btrim(p_nazwa);
  v_stare public.biura%ROWTYPE;
BEGIN
  -- Nieistniejące biuro daje tę samą odmowę co cudze.
  IF v_user IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.biuro_pracownicy AS p
     WHERE p.biuro_id = p_biuro AND p.user_id = v_user AND p.rola = 'wlasciciel'
  ) THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_stare FROM public.biura AS b WHERE b.id = p_biuro FOR UPDATE;

  -- Ponowienie z tymi samymi danymi nic nie zmienia i nie dopisuje dziennika.
  IF v_stare.nazwa IS NOT DISTINCT FROM v_nazwa
     AND v_stare.logo_storage_key IS NOT DISTINCT FROM p_logo_storage_key THEN
    RETURN;
  END IF;

  UPDATE public.biura AS b
     SET nazwa = v_nazwa, logo_storage_key = p_logo_storage_key
   WHERE b.id = p_biuro;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    NULL, v_user, 'biuro.updated', 'biuro', p_biuro,
    jsonb_build_object(
      'nazwa_zmieniona', v_stare.nazwa IS DISTINCT FROM v_nazwa,
      'logo_zmienione', v_stare.logo_storage_key IS DISTINCT FROM p_logo_storage_key
    )
  );
END;
$$;

COMMENT ON FUNCTION public.moje_biura() IS '00243: biura, w których pracuje zalogowany; dla polityk RLS.';
COMMENT ON FUNCTION public.biuro_mojej_firmy() IS '00243: nazwa i logo biura aktywnej firmy, tylko dla jej aktywnego członka.';
COMMENT ON FUNCTION public.biuro_zmien_dane(UUID, TEXT, TEXT) IS
  '00243: zmiana nazwy i logo biura, tylko dla roli wlasciciel w tym biurze. NULL w logo usuwa logo.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.moje_biura() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_mojej_firmy() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_zmien_dane(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.moje_biura() TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_mojej_firmy() TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_zmien_dane(UUID, TEXT, TEXT) TO authenticated;

-- ─── RLS ────────────────────────────────────────────────────────

ALTER TABLE public.biura ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.biuro_pracownicy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.biuro_klienci ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.biura FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.biuro_pracownicy FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.biuro_klienci FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.biura TO authenticated;
GRANT SELECT ON public.biuro_pracownicy TO authenticated;
GRANT SELECT ON public.biuro_klienci TO authenticated;

DROP POLICY IF EXISTS biura_select ON public.biura;
CREATE POLICY biura_select ON public.biura
  FOR SELECT TO authenticated
  USING (id IN (SELECT public.moje_biura()));

DROP POLICY IF EXISTS biuro_pracownicy_select ON public.biuro_pracownicy;
CREATE POLICY biuro_pracownicy_select ON public.biuro_pracownicy
  FOR SELECT TO authenticated
  USING (biuro_id IN (SELECT public.moje_biura()));

DROP POLICY IF EXISTS biuro_klienci_select ON public.biuro_klienci;
CREATE POLICY biuro_klienci_select ON public.biuro_klienci
  FOR SELECT TO authenticated
  USING (biuro_id IN (SELECT public.moje_biura()));

-- ─── Wyłącznik: wiersz wyłączony ────────────────────────────────
INSERT INTO public.global_feature_flags (flag, enabled, note)
VALUES (
  'biuroEnabled',
  false,
  'Panel biura oraz nazwa i logo biura u klienta (Z-003, migracja 00243). false albo brak wiersza = wyłączone.'
)
ON CONFLICT (flag) DO NOTHING;

NOTIFY pgrst, 'reload schema';
