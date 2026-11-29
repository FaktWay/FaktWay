-- ═══════════════════════════════════════════════════════════════
-- 00303: lista płac i potrącenia (plan docs/koordynacja/PLAN-KADRY-I-PLACE.md,
-- krok K10; inwarianty I-1, I-6, I-9, I-10, I-11, I-14)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Trzy nowe tabele, wyzwalacze, polityki RLS
-- i jedna nowa kolumna w kadry_pracownicy (ulga_dla_mlodych, NULL = brak
-- oświadczenia); bez DROP, bez zmiany istniejących danych. Zależy od 00298
-- (kadry_osoby) i 00302 (kadry_pracownicy, kadry_umowy_o_prace). Moduł działa
-- dopiero po włączeniu wyłącznika kadryEnabled (lib/kadry/wylacznik.ts).
--
-- kadry_listy_plac: nagłówek listy płac za okres (RRRR-MM): data wypłaty
-- w tym samym roku co okres (przełom roku to odmowa silnika, I-5), stopa
-- składki wypadkowej płatnika, status szkic -> zatwierdzona. Zatwierdzona
-- lista i jej pozycje są niezmienne (I-6); poprawka to nowa lista z
-- koryguje_id, dozwolona tylko dla najpóźniejszego zatwierdzonego okresu roku
-- (sumy narastające późniejszych miesięcy inaczej by się rozjechały).
-- Zatwierdzenie wymaga co najmniej jednej pozycji, kolejności miesięcy w roku
-- i aktualnych sum (po ostatnim przeliczeniu szkicu nie zatwierdzono innej
-- listy tego roku). Wyjście dla klienta: przeliczyć szkic i zatwierdzić jeszcze
-- raz.
--
-- kadry_listy_plac_pozycje: jedna pozycja na pracownika (kwoty w groszach,
-- I-1) plus wejscie i wynik jako JSONB (bez danych osobowych, I-11). Zmiana
-- tylko w szkicu.
--
-- kadry_potracenia: potrącenia pracownika (rodzaj, miesięczna kwota w
-- groszach, okres obowiązywania RRRR-MM, oznaczenie tytułu). Bez DELETE z
-- sesji (retencja): potrącenie kończy się datą obowiązuje_do.
--
-- RLS (I-10): odczyt owner, admin i accountant aktywnej firmy; zapis owner
-- i admin. DELETE nie ma nikt z sesji; service_role może usunąć tylko szkic
-- listy i jej pozycje (sprzątanie), zatwierdzonej blokuje wyzwalacz.
--
-- Audyt (I-14): zapisuje ta sama funkcja wyzwalacza w tej samej transakcji
-- (kadry.lista_plac_zapisana, kadry.lista_plac_zatwierdzona,
-- kadry.lista_plac_pozycja_zapisana, kadry.potracenie_zapisane): operacja,
-- status, okres i nazwy pól, bez kwot i bez danych osobowych.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.kadry_pracownicy
  ADD COLUMN IF NOT EXISTS ulga_dla_mlodych BOOLEAN;

COMMENT ON COLUMN public.kadry_pracownicy.ulga_dla_mlodych IS
  'Oświadczenie pracownika w sprawie ulgi dla młodych (K10). NULL = brak oświadczenia: lista płac odmówi (I-9).';

CREATE TABLE IF NOT EXISTS public.kadry_listy_plac (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  okres TEXT NOT NULL,
  data_wyplaty DATE NOT NULL,
  stopa_wypadkowa_pb INTEGER,
  status TEXT NOT NULL DEFAULT 'szkic',
  koryguje_id UUID REFERENCES public.kadry_listy_plac(id),
  zatwierdzona_at TIMESTAMPTZ,
  zatwierdzona_by UUID,
  created_by UUID DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_listy_plac_okres_check CHECK (okres ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT kadry_listy_plac_status_check CHECK (status IN ('szkic', 'zatwierdzona')),
  CONSTRAINT kadry_listy_plac_stopa_check CHECK (stopa_wypadkowa_pb IS NULL OR stopa_wypadkowa_pb >= 0),
  CONSTRAINT kadry_listy_plac_rok_check CHECK (EXTRACT(YEAR FROM data_wyplaty)::INTEGER::TEXT = left(okres, 4)),
  CONSTRAINT kadry_listy_plac_znaczniki_check CHECK (
    (status = 'szkic' AND zatwierdzona_at IS NULL AND zatwierdzona_by IS NULL)
    OR (status = 'zatwierdzona' AND zatwierdzona_at IS NOT NULL AND stopa_wypadkowa_pb IS NOT NULL)
  )
);

COMMENT ON TABLE public.kadry_listy_plac IS
  'Listy płac z umów o pracę (plan kadr i płac, K10). Zatwierdzona jest niezmienna (wyzwalacz), poprawka to nowa lista z koryguje_id. Bez DELETE z sesji. Audyt: wyzwalacz, bez kwot.';

-- Jedna lista (nie korekta) na okres i jedna korekta na listę.
CREATE UNIQUE INDEX IF NOT EXISTS uq_kadry_listy_plac_okres ON public.kadry_listy_plac (tenant_id, okres) WHERE koryguje_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_kadry_listy_plac_koryguje ON public.kadry_listy_plac (koryguje_id) WHERE koryguje_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kadry_listy_plac_tenant_okres ON public.kadry_listy_plac (tenant_id, okres, status);

CREATE TABLE IF NOT EXISTS public.kadry_listy_plac_pozycje (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  lista_id UUID NOT NULL REFERENCES public.kadry_listy_plac(id) ON DELETE CASCADE,
  pracownik_id UUID NOT NULL REFERENCES public.kadry_pracownicy(id),
  umowa_id UUID NOT NULL REFERENCES public.kadry_umowy_o_prace(id),
  brutto_gr BIGINT NOT NULL,
  netto_gr BIGINT NOT NULL,
  do_wyplaty_gr BIGINT NOT NULL,
  zaliczka_gr BIGINT NOT NULL,
  podstawa_spoleczna_gr BIGINT NOT NULL,
  podstawa_zaliczki_gr BIGINT NOT NULL,
  zwolniony_z_pit_gr BIGINT NOT NULL,
  koszt_pracodawcy_gr BIGINT NOT NULL,
  wejscie JSONB NOT NULL,
  wynik JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_listy_plac_pozycje_unikalna UNIQUE (lista_id, pracownik_id),
  CONSTRAINT kadry_listy_plac_pozycje_kwoty_check CHECK (
    brutto_gr > 0 AND netto_gr >= 0 AND do_wyplaty_gr >= 0 AND do_wyplaty_gr <= netto_gr
    AND zaliczka_gr >= 0 AND podstawa_spoleczna_gr >= 0 AND podstawa_zaliczki_gr >= 0
    AND zwolniony_z_pit_gr >= 0 AND koszt_pracodawcy_gr >= brutto_gr
  ),
  CONSTRAINT kadry_listy_plac_pozycje_json_check CHECK (
    jsonb_typeof(wejscie) = 'object' AND jsonb_typeof(wynik) = 'object' AND wynik->'nettoGr' IS NOT NULL
  )
);

COMMENT ON TABLE public.kadry_listy_plac_pozycje IS
  'Pozycje listy płac (K10): jeden pracownik, kwoty w groszach, wejście i wynik bez danych osobowych. Zmiana tylko w szkicu listy.';

CREATE INDEX IF NOT EXISTS idx_kadry_listy_plac_pozycje_pracownik ON public.kadry_listy_plac_pozycje (tenant_id, pracownik_id);

CREATE TABLE IF NOT EXISTS public.kadry_potracenia (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  pracownik_id UUID NOT NULL REFERENCES public.kadry_pracownicy(id),
  rodzaj TEXT NOT NULL,
  kwota_gr BIGINT NOT NULL,
  obowiazuje_od TEXT NOT NULL,
  obowiazuje_do TEXT,
  tytul TEXT,
  created_by UUID DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_potracenia_rodzaj_check CHECK (rodzaj IN ('alimenty', 'egzekucja', 'zaliczka_pieniezna', 'kara_porzadkowa')),
  CONSTRAINT kadry_potracenia_kwota_check CHECK (kwota_gr > 0),
  CONSTRAINT kadry_potracenia_okres_check CHECK (
    obowiazuje_od ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
    AND (obowiazuje_do IS NULL OR (obowiazuje_do ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' AND obowiazuje_do >= obowiazuje_od))
  )
);

COMMENT ON TABLE public.kadry_potracenia IS
  'Potrącenia z wynagrodzenia pracownika (K10): rodzaj, miesięczna kwota w groszach, okres obowiązywania. Bez DELETE z sesji. Audyt: wyzwalacz, tylko nazwy pól.';

CREATE INDEX IF NOT EXISTS idx_kadry_potracenia_pracownik ON public.kadry_potracenia (tenant_id, pracownik_id);

-- ─── Strażnik i audyt listy płac ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.guard_kadry_listy_plac()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rok TEXT;
  v_akcja TEXT := 'kadry.lista_plac_zapisana';
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Usunięcie firmy kasuje jej dane kaskadą; poza tym zatwierdzona lista ma retencję.
    IF OLD.status = 'zatwierdzona' AND EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id) THEN
      RAISE EXCEPTION 'lista płac zatwierdzona nie podlega usunięciu, popraw ją listą korygującą'
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  v_rok := left(NEW.okres, 4);

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'szkic' THEN
      RAISE EXCEPTION 'nowa lista płac zaczyna jako szkic, zatwierdza się ją osobnym krokiem'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.koryguje_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.kadry_listy_plac l
         WHERE l.id = NEW.koryguje_id
           AND l.status = 'zatwierdzona'
           AND l.tenant_id = NEW.tenant_id
           AND l.okres = NEW.okres
      ) THEN
        RAISE EXCEPTION 'korygować można tylko zatwierdzoną listę płac tej firmy i tego okresu'
          USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.kadry_listy_plac l
         WHERE l.tenant_id = NEW.tenant_id
           AND l.status = 'zatwierdzona'
           AND left(l.okres, 4) = v_rok
           AND l.okres > NEW.okres
      ) THEN
        RAISE EXCEPTION 'korekta listy płac jest możliwa tylko dla najpóźniejszego zatwierdzonego okresu roku, korektę wcześniejszych miesięcy zgłoś do operatora'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    IF OLD.status = 'zatwierdzona' THEN
      RAISE EXCEPTION 'lista płac zatwierdzona jest niezmienna, popraw ją listą korygującą'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.okres IS DISTINCT FROM OLD.okres
       OR NEW.koryguje_id IS DISTINCT FROM OLD.koryguje_id THEN
      RAISE EXCEPTION 'firma, okres i odwołanie listy płac są niezmienne'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'zatwierdzona' THEN
      IF NEW.data_wyplaty IS DISTINCT FROM OLD.data_wyplaty OR NEW.stopa_wypadkowa_pb IS DISTINCT FROM OLD.stopa_wypadkowa_pb THEN
        RAISE EXCEPTION 'zatwierdzenie nie zmienia danych listy, przygotuj szkic od nowa i zatwierdź go ponownie'
          USING ERRCODE = '23514';
      END IF;
      -- Jeden zatwierdzający na firmę i rok naraz, potem kontrola kolejności i aktualności sum.
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::TEXT || v_rok, 303));
      IF NOT EXISTS (SELECT 1 FROM public.kadry_listy_plac_pozycje p WHERE p.lista_id = NEW.id) THEN
        RAISE EXCEPTION 'lista płac bez pozycji nie może być zatwierdzona, przygotuj listę i zatwierdź ją ponownie'
          USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.kadry_listy_plac l
         WHERE l.tenant_id = NEW.tenant_id
           AND l.id <> NEW.id
           AND l.status = 'zatwierdzona'
           AND left(l.okres, 4) = v_rok
           AND l.okres > NEW.okres
      ) THEN
        RAISE EXCEPTION 'listy płac zatwierdza się po kolei, miesiąc po miesiącu; w tym roku zatwierdzono już późniejszy okres'
          USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.kadry_listy_plac l
         WHERE l.tenant_id = NEW.tenant_id
           AND l.id <> NEW.id
           AND l.status = 'zatwierdzona'
           AND left(l.okres, 4) = v_rok
           AND l.zatwierdzona_at > OLD.updated_at
      ) THEN
        RAISE EXCEPTION 'po ostatnim przeliczeniu zatwierdzono inną listę płac tego roku, przelicz szkic i zatwierdź go ponownie'
          USING ERRCODE = '23514';
      END IF;
      -- Zmiana kartoteki po ostatnim przeliczeniu (pracownik, umowa, potrącenie) unieważnia szkic.
      IF EXISTS (SELECT 1 FROM public.kadry_pracownicy x WHERE x.tenant_id = NEW.tenant_id AND x.updated_at > OLD.updated_at)
         OR EXISTS (SELECT 1 FROM public.kadry_umowy_o_prace x WHERE x.tenant_id = NEW.tenant_id AND x.updated_at > OLD.updated_at)
         OR EXISTS (SELECT 1 FROM public.kadry_potracenia x WHERE x.tenant_id = NEW.tenant_id AND x.updated_at > OLD.updated_at) THEN
        RAISE EXCEPTION 'po ostatnim przeliczeniu zmieniono dane pracownika, umowę albo potrącenie, przelicz szkic i zatwierdź go ponownie'
          USING ERRCODE = '23514';
      END IF;
      NEW.zatwierdzona_at := now();
      NEW.zatwierdzona_by := auth.uid();
      v_akcja := 'kadry.lista_plac_zatwierdzona';
    ELSIF NEW.zatwierdzona_at IS NOT NULL OR NEW.zatwierdzona_by IS NOT NULL THEN
      RAISE EXCEPTION 'znaczniki zatwierdzenia ustawia tylko zatwierdzenie szkicu'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    NEW.tenant_id, auth.uid(), v_akcja, 'kadry_lista_plac', NEW.id,
    jsonb_build_object('operacja', TG_OP, 'status', NEW.status, 'okres', NEW.okres, 'koryguje', NEW.koryguje_id IS NOT NULL)
  );
  RETURN NEW;
END;
$$;

-- ─── Strażnik i audyt pozycji ────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.guard_kadry_listy_plac_pozycje()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lista RECORD;
  v_lista_id UUID;
BEGIN
  v_lista_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.lista_id ELSE NEW.lista_id END;
  SELECT l.status, l.tenant_id INTO v_lista FROM public.kadry_listy_plac l WHERE l.id = v_lista_id;

  IF TG_OP = 'DELETE' THEN
    -- Brak listy w tym miejscu to kaskada po usunięciu szkicu albo firmy.
    IF FOUND AND v_lista.status = 'zatwierdzona' THEN
      RAISE EXCEPTION 'pozycje zatwierdzonej listy płac są niezmienne, popraw listę listą korygującą'
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  IF NOT FOUND OR v_lista.tenant_id IS DISTINCT FROM NEW.tenant_id THEN
    RAISE EXCEPTION 'lista płac spoza firmy pozycji'
      USING ERRCODE = '23514';
  END IF;
  IF v_lista.status <> 'szkic' THEN
    RAISE EXCEPTION 'pozycje zatwierdzonej listy płac są niezmienne, popraw listę listą korygującą'
      USING ERRCODE = '23514';
  END IF;
  -- Kolumny kwotowe muszą zgadzać się z wynikiem silnika zapisanym w JSON (I-12):
  -- ręczna zmiana samej kwoty przez PostgREST jest odrzucana.
  IF jsonb_typeof(NEW.wynik) <> 'object'
     OR NEW.brutto_gr IS DISTINCT FROM (NEW.wynik->>'bruttoGr')::BIGINT
     OR NEW.netto_gr IS DISTINCT FROM (NEW.wynik->>'nettoGr')::BIGINT
     OR NEW.do_wyplaty_gr IS DISTINCT FROM (NEW.wynik->>'doWyplatyGr')::BIGINT
     OR NEW.zaliczka_gr IS DISTINCT FROM (NEW.wynik->>'zaliczkaGr')::BIGINT
     OR NEW.podstawa_spoleczna_gr IS DISTINCT FROM (NEW.wynik->>'podstawaSpolecznaGr')::BIGINT
     OR NEW.podstawa_zaliczki_gr IS DISTINCT FROM (NEW.wynik->>'podstawaZaliczkiGr')::BIGINT
     OR NEW.zwolniony_z_pit_gr IS DISTINCT FROM (NEW.wynik->>'zwolnionyZPitGr')::BIGINT
     OR NEW.koszt_pracodawcy_gr IS DISTINCT FROM (NEW.wynik->>'kosztPracodawcyGr')::BIGINT THEN
    RAISE EXCEPTION 'kwoty pozycji listy płac muszą wynikać z przeliczenia, przygotuj listę ponownie zamiast zmieniać kwoty ręcznie'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (
       NEW.id IS DISTINCT FROM OLD.id
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.lista_id IS DISTINCT FROM OLD.lista_id
    OR NEW.pracownik_id IS DISTINCT FROM OLD.pracownik_id
  ) THEN
    RAISE EXCEPTION 'firma, lista i pracownik pozycji listy płac są niezmienne'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.kadry_umowy_o_prace u
      JOIN public.kadry_pracownicy p ON p.id = u.pracownik_id
     WHERE u.id = NEW.umowa_id
       AND u.pracownik_id = NEW.pracownik_id
       AND u.tenant_id = NEW.tenant_id
       AND p.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'umowa spoza firmy albo innego pracownika pozycji listy płac'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    NEW.tenant_id, auth.uid(), 'kadry.lista_plac_pozycja_zapisana', 'kadry_lista_plac_pozycja', NEW.id,
    jsonb_build_object('operacja', TG_OP, 'lista_id', NEW.lista_id)
  );
  RETURN NEW;
END;
$$;

-- ─── Strażnik i audyt potrąceń ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.guard_kadry_potracenia()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pola TEXT[];
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.id IS DISTINCT FROM OLD.id
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.pracownik_id IS DISTINCT FROM OLD.pracownik_id
  ) THEN
    RAISE EXCEPTION 'firma i pracownik potrącenia są niezmienne'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.kadry_pracownicy p
     WHERE p.id = NEW.pracownik_id AND p.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'pracownik spoza firmy potrącenia'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT COALESCE(array_agg(k ORDER BY k), '{}') INTO v_pola
      FROM jsonb_object_keys(to_jsonb(NEW)) AS k
     WHERE k NOT IN ('id', 'tenant_id', 'created_by', 'created_at', 'updated_at');
  ELSE
    SELECT COALESCE(array_agg(n.key ORDER BY n.key), '{}') INTO v_pola
      FROM jsonb_each(to_jsonb(NEW)) AS n
      JOIN jsonb_each(to_jsonb(OLD)) AS o ON o.key = n.key
     WHERE n.value IS DISTINCT FROM o.value AND n.key NOT IN ('updated_at');
  END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    NEW.tenant_id, auth.uid(), 'kadry.potracenie_zapisane', 'kadry_potracenie', NEW.id,
    jsonb_build_object('operacja', TG_OP, 'pola', to_jsonb(v_pola))
  );
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_kadry_listy_plac() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_kadry_listy_plac_pozycje() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_kadry_potracenia() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_kadry_listy_plac_guard ON public.kadry_listy_plac;
CREATE TRIGGER trigger_kadry_listy_plac_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.kadry_listy_plac
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_listy_plac();

DROP TRIGGER IF EXISTS trigger_kadry_listy_plac_pozycje_guard ON public.kadry_listy_plac_pozycje;
CREATE TRIGGER trigger_kadry_listy_plac_pozycje_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.kadry_listy_plac_pozycje
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_listy_plac_pozycje();

DROP TRIGGER IF EXISTS trigger_kadry_potracenia_guard ON public.kadry_potracenia;
CREATE TRIGGER trigger_kadry_potracenia_guard
  BEFORE INSERT OR UPDATE ON public.kadry_potracenia
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_potracenia();

DROP TRIGGER IF EXISTS trigger_kadry_listy_plac_updated_at ON public.kadry_listy_plac;
CREATE TRIGGER trigger_kadry_listy_plac_updated_at
  BEFORE UPDATE ON public.kadry_listy_plac
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trigger_kadry_listy_plac_pozycje_updated_at ON public.kadry_listy_plac_pozycje;
CREATE TRIGGER trigger_kadry_listy_plac_pozycje_updated_at
  BEFORE UPDATE ON public.kadry_listy_plac_pozycje
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trigger_kadry_potracenia_updated_at ON public.kadry_potracenia;
CREATE TRIGGER trigger_kadry_potracenia_updated_at
  BEFORE UPDATE ON public.kadry_potracenia
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.kadry_listy_plac ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kadry_listy_plac_pozycje ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kadry_potracenia ENABLE ROW LEVEL SECURITY;

-- kadry_listy_plac
DROP POLICY IF EXISTS "kadry_listy_plac_select" ON public.kadry_listy_plac;
CREATE POLICY "kadry_listy_plac_select" ON public.kadry_listy_plac
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_listy_plac_insert" ON public.kadry_listy_plac;
CREATE POLICY "kadry_listy_plac_insert" ON public.kadry_listy_plac
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_listy_plac_update" ON public.kadry_listy_plac;
CREATE POLICY "kadry_listy_plac_update" ON public.kadry_listy_plac
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

-- kadry_listy_plac_pozycje
DROP POLICY IF EXISTS "kadry_listy_plac_pozycje_select" ON public.kadry_listy_plac_pozycje;
CREATE POLICY "kadry_listy_plac_pozycje_select" ON public.kadry_listy_plac_pozycje
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_listy_plac_pozycje_insert" ON public.kadry_listy_plac_pozycje;
CREATE POLICY "kadry_listy_plac_pozycje_insert" ON public.kadry_listy_plac_pozycje
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_listy_plac_pozycje_update" ON public.kadry_listy_plac_pozycje;
CREATE POLICY "kadry_listy_plac_pozycje_update" ON public.kadry_listy_plac_pozycje
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

-- kadry_potracenia
DROP POLICY IF EXISTS "kadry_potracenia_select" ON public.kadry_potracenia;
CREATE POLICY "kadry_potracenia_select" ON public.kadry_potracenia
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_potracenia_insert" ON public.kadry_potracenia;
CREATE POLICY "kadry_potracenia_insert" ON public.kadry_potracenia
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_potracenia_update" ON public.kadry_potracenia;
CREATE POLICY "kadry_potracenia_update" ON public.kadry_potracenia
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

REVOKE ALL ON public.kadry_listy_plac FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_listy_plac TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_listy_plac TO service_role;

REVOKE ALL ON public.kadry_listy_plac_pozycje FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_listy_plac_pozycje TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_listy_plac_pozycje TO service_role;

REVOKE ALL ON public.kadry_potracenia FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_potracenia TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_potracenia TO service_role;

NOTIFY pgrst, 'reload schema';
