-- ═══════════════════════════════════════════════════════════════
-- 00300: kto w biurze prowadzi którego klienta (Z-180).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: dwie puste kolumny, dwie nowe funkcje
-- i jeden wyzwalacz. Poprzednie wydanie ich nie czyta i działa bez zmian.
--
-- Osoba prowadząca to porządek pracy, a nie uprawnienie. Dostęp do firmy dalej daje
-- tylko członkostwo od klienta (memberships) i moi_klienci_biura() (00277): żadna
-- polityka ani funkcja dostępu nie czyta tej kolumny. NULL to klient „bez osoby”,
-- którego widzą wszyscy.
--
-- Klient zostaje bez osoby, gdy ta osoba:
--   * odejdzie z biura albo usunie konto: klucz obcy do biuro_pracownicy
--     z ON DELETE SET NULL, więc obejmuje też usunięcie wprost w bazie;
--   * straci dostęp do firmy: wyzwalacz na memberships.
--
-- Wycofanie: DROP FUNCTION biuro_przypisz_osobe, biuro_osoby, wyzwalacz i jego funkcja, obie kolumny.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.biuro_klienci ADD COLUMN IF NOT EXISTS osoba UUID;

-- Para (osoba, biuro): prowadzić może tylko ktoś z tego biura. Przy odejściu czyści się sama osoba, biuro zostaje.
ALTER TABLE public.biuro_klienci DROP CONSTRAINT IF EXISTS biuro_klienci_osoba_fkey;
ALTER TABLE public.biuro_klienci
  ADD CONSTRAINT biuro_klienci_osoba_fkey FOREIGN KEY (osoba, biuro_id)
  REFERENCES public.biuro_pracownicy (user_id, biuro_id) ON DELETE SET NULL (osoba);

CREATE INDEX IF NOT EXISTS idx_biuro_klienci_osoba ON public.biuro_klienci (osoba, biuro_id) WHERE osoba IS NOT NULL;

COMMENT ON COLUMN public.biuro_klienci.osoba IS
  '00300: kto w biurze prowadzi klienta; NULL to „bez osoby”. Porządek pracy, nie dostęp. Zapisuje biuro_przypisz_osobe.';

-- Ostatni widok „Dziś” i „Klientów”. Uprawnienia do users są od 00161 osobne dla każdej kolumny.
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS biuro_widok TEXT;
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_biuro_widok_check;
ALTER TABLE public.users ADD CONSTRAINT users_biuro_widok_check CHECK (biuro_widok IN ('moi', 'wszyscy'));
-- Sam zapis: swój wybór oddaje biuro_osoby(), a SELECT pokazałby go każdemu ze wspólną firmą (00058).
GRANT UPDATE (biuro_widok) ON public.users TO authenticated;

COMMENT ON COLUMN public.users.biuro_widok IS
  '00300: ostatnio wybrany widok panelu biura: moi albo wszyscy; NULL to wszyscy.';

-- ─── Utrata dostępu do firmy ────────────────────────────────────

CREATE OR REPLACE FUNCTION public.biuro_osoba_bez_dostepu()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.biuro_klienci AS k
     SET osoba = NULL
   WHERE k.tenant_id = OLD.organization_id AND k.osoba = OLD.user_id;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.biuro_osoba_bez_dostepu() IS
  '00300: kto stracił dostęp do firmy, przestaje ją prowadzić; klient zostaje bez osoby.';

REVOKE ALL ON FUNCTION public.biuro_osoba_bez_dostepu() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_memberships_osoba_usunieta ON public.memberships;
CREATE TRIGGER trg_memberships_osoba_usunieta
  AFTER DELETE ON public.memberships
  FOR EACH ROW EXECUTE FUNCTION public.biuro_osoba_bez_dostepu();

DROP TRIGGER IF EXISTS trg_memberships_osoba_odebrana ON public.memberships;
CREATE TRIGGER trg_memberships_osoba_odebrana
  AFTER UPDATE ON public.memberships
  FOR EACH ROW
  WHEN (NEW.status <> 'active' OR NEW.user_id <> OLD.user_id OR NEW.organization_id <> OLD.organization_id)
  EXECUTE FUNCTION public.biuro_osoba_bez_dostepu();

-- ─── Odczyt ─────────────────────────────────────────────────────

-- SECURITY DEFINER, bo nazwisko z users widać inaczej tylko przy wspólnej firmie (00058),
-- a dwie osoby z biura mogą jej nie mieć. Oddaje tylko biura zalogowanego (moje_biura ma
-- warunek drugiego kroku) i tylko te firmy, które zalogowany sam widzi.
CREATE OR REPLACE FUNCTION public.biuro_osoby()
RETURNS TABLE (biuro_id UUID, user_id UUID, nazwa TEXT, rola TEXT, ja BOOLEAN, widok TEXT, firmy UUID[])
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH widoczne AS MATERIALIZED (SELECT m.tenant_id FROM public.moi_klienci_biura() AS m)
  SELECT p.biuro_id, p.user_id, u.name::text, p.rola, p.user_id = auth.uid(),
         -- Wybrany widok tylko o sobie: cudzy nikomu nie jest potrzebny.
         CASE WHEN p.user_id = auth.uid() THEN u.biuro_widok END,
         ARRAY(
           SELECT k.tenant_id
             FROM public.biuro_klienci AS k
             JOIN widoczne AS w ON w.tenant_id = k.tenant_id
            WHERE k.biuro_id = p.biuro_id AND k.osoba = p.user_id
            ORDER BY k.tenant_id
         )
    FROM public.biuro_pracownicy AS p
    JOIN public.users AS u ON u.id = p.user_id
   WHERE p.biuro_id IN (SELECT public.moje_biura())
   ORDER BY p.biuro_id, p.created_at, p.user_id;
$$;

COMMENT ON FUNCTION public.biuro_osoby() IS
  '00300: osoby z biur zalogowanego i klienci, których prowadzą (tylko ci, których zalogowany widzi); widok tylko zalogowanego.';

-- ─── Zapis ──────────────────────────────────────────────────────

-- Jedno wywołanie dla wielu firm. p_osoba NULL zdejmuje osobę. p_zastane: kogo wołający widział przy każdej
-- z p_firmy (NULL: nikogo). Gdy od otwarcia strony firmę wziął ktoś inny, zostaje przy nim, także wobec właściciela.
-- Właściciel biura przypisuje każdego. Pracownik tylko bierze wolną firmę dla siebie i oddaje swoją.
--
-- Wynik osobno dla każdej firmy, a `osoba` to ta, która prowadzi po wywołaniu:
--   zapisano     zmieniono;
--   bez_zmian    tak już było (także ponowienie), bez wpisu w dzienniku;
--   zajete       prowadzi ktoś inny, nic nie zmieniono;
--   bez_dostepu  wskazana osoba nie ma dostępu do firmy albo nie pracuje w jej biurze.
-- Firma, której zalogowany nie widzi w panelu, i przypisanie kogoś innego przez pracownika to
-- odmowa całego wywołania (42501).
CREATE OR REPLACE FUNCTION public.biuro_przypisz_osobe(
  p_firmy UUID[],
  p_zastane UUID[],
  p_osoba UUID
)
RETURNS TABLE (tenant_id UUID, wynik TEXT, osoba UUID)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_user UUID := auth.uid();
  v_firmy UUID[];
  v_wlasciciel UUID[];
  v_z_dostepem UUID[] := '{}';
  v_wiersz RECORD;
  v_biuro UUID;
  v_zmiany JSONB := '{}'::jsonb;
BEGIN
  SELECT COALESCE(array_agg(DISTINCT f ORDER BY f), '{}') INTO v_firmy FROM unnest(p_firmy) AS f WHERE f IS NOT NULL;
  IF cardinality(v_firmy) NOT BETWEEN 1 AND 1000 OR cardinality(p_zastane) IS DISTINCT FROM cardinality(p_firmy) THEN
    RAISE EXCEPTION 'invalid_clients' USING ERRCODE = '22023';
  END IF;

  -- moi_klienci_biura(): praca w biurze, dostęp do firmy i drugi krok logowania naraz.
  IF v_user IS NULL OR (SELECT count(*) FROM public.moi_klienci_biura() AS m WHERE m.tenant_id = ANY (v_firmy)) <> cardinality(v_firmy) THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(array_agg(p.biuro_id), '{}') INTO v_wlasciciel
    FROM public.biuro_pracownicy AS p WHERE p.user_id = v_user AND p.rola = 'wlasciciel';
  IF p_osoba IS NOT NULL AND p_osoba <> v_user AND EXISTS (
    SELECT 1 FROM public.biuro_klienci AS k WHERE k.tenant_id = ANY (v_firmy) AND NOT k.biuro_id = ANY (v_wlasciciel)
  ) THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;

  -- Blokady przed odczytem dostępu, w tej samej kolejności co przy usuwaniu konta, odejściu z biura i odebraniu
  -- dostępu. Dzięki nim żadna z tych zmian nie wejdzie między sprawdzenie a zapis i nie zostawi osoby bez dostępu.
  IF p_osoba IS NOT NULL THEN
    PERFORM 1 FROM public.users AS u WHERE u.id = p_osoba FOR KEY SHARE;
    PERFORM 1 FROM public.biuro_pracownicy AS p WHERE p.user_id = p_osoba ORDER BY p.id FOR SHARE;
    PERFORM 1 FROM public.memberships AS m
      WHERE m.user_id = p_osoba AND m.organization_id = ANY (v_firmy) ORDER BY m.id FOR SHARE;
    SELECT COALESCE(array_agg(k.tenant_id), '{}') INTO v_z_dostepem
      FROM public.biuro_klienci AS k
      JOIN public.biuro_pracownicy AS p ON p.biuro_id = k.biuro_id AND p.user_id = p_osoba
      JOIN public.memberships AS m ON m.organization_id = k.tenant_id AND m.user_id = p_osoba AND m.status = 'active'
     WHERE k.tenant_id = ANY (v_firmy);
  END IF;

  FOR v_wiersz IN
    SELECT k.id, k.tenant_id AS firma, k.biuro_id AS biuro, k.osoba AS zastana
      FROM public.biuro_klienci AS k WHERE k.tenant_id = ANY (v_firmy) ORDER BY k.tenant_id FOR UPDATE
  LOOP
    tenant_id := v_wiersz.firma;
    osoba := v_wiersz.zastana;
    IF v_wiersz.zastana IS NOT DISTINCT FROM p_osoba THEN
      wynik := 'bez_zmian';
    ELSIF p_osoba IS NOT NULL AND NOT v_wiersz.firma = ANY (v_z_dostepem) THEN
      wynik := 'bez_dostepu';
    -- Pracownik oddaje tylko swoją firmę i bierze tylko wolną.
    ELSIF v_wiersz.zastana IS NOT NULL AND (
      v_wiersz.zastana IS DISTINCT FROM p_zastane[array_position(p_firmy, v_wiersz.firma)]
      OR ((v_wiersz.zastana <> v_user OR p_osoba IS NOT NULL) AND NOT v_wiersz.biuro = ANY (v_wlasciciel))
    ) THEN
      wynik := 'zajete';
    ELSE
      UPDATE public.biuro_klienci AS k SET osoba = p_osoba WHERE k.id = v_wiersz.id;
      wynik := 'zapisano';
      osoba := p_osoba;
      v_zmiany := jsonb_set(
        v_zmiany, ARRAY[v_wiersz.biuro::text],
        COALESCE(v_zmiany -> v_wiersz.biuro::text, '[]'::jsonb)
          || jsonb_build_object('firma_id', v_wiersz.firma, 'poprzednia_osoba_id', v_wiersz.zastana)
      );
    END IF;
    RETURN NEXT;
  END LOOP;

  -- Dziennik biura, bez tenant_id: jak przy nazwie biura (00243), więc klient tego u siebie nie czyta.
  FOR v_biuro IN SELECT b::uuid FROM jsonb_object_keys(v_zmiany) AS b LOOP
    INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
    VALUES (
      NULL, v_user, 'biuro.clients_assigned', 'biuro', v_biuro,
      jsonb_build_object('osoba_id', p_osoba, 'firmy', v_zmiany -> v_biuro::text)
    );
  END LOOP;
END;
$$;

COMMENT ON FUNCTION public.biuro_przypisz_osobe(UUID[], UUID[], UUID) IS
  '00300: ustawia albo zdejmuje osobę prowadzącą klientów biura. Nie zmienia dostępu do firm.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_osoby() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_przypisz_osobe(UUID[], UUID[], UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_osoby() TO authenticated;
GRANT EXECUTE ON FUNCTION public.biuro_przypisz_osobe(UUID[], UUID[], UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';
