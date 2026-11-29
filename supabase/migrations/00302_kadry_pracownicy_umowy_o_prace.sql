-- ═══════════════════════════════════════════════════════════════
-- 00302: kartoteka pracownika i umowa o pracę (plan docs/koordynacja/
-- PLAN-KADRY-I-PLACE.md, krok K9; inwarianty I-1, I-9, I-10, I-11, I-14)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Dwie nowe tabele, wyzwalacze, polityki RLS
-- i nowa wersja funkcji audytu kadry_audyt_zmiany (z 00298, rozszerzona o nowe
-- tabele, to samo zachowanie dla starych); bez DROP, bez zmiany istniejących
-- danych. Zależy od 00298 (tabela kadry_osoby). Moduł działa dopiero po
-- włączeniu wyłącznika kadryEnabled (lib/kadry/wylacznik.ts).
--
-- kadry_pracownicy: kartoteka pracownika = osoba z kadry_osoby (imię,
-- nazwisko i zaszyfrowane dane osobowe są tam, I-11) plus oświadczenia
-- podatkowe. NULL w koszty_uzyskania i pit2_zlozony = brak oświadczenia:
-- lista płac (K10) wtedy odmówi, nie przyjmie domyślnej wartości (I-9).
-- Jedna kartoteka na osobę.
--
-- kadry_umowy_o_prace: umowa o pracę pracownika z tej samej firmy: rodzaj
-- (na okres próbny, na czas określony, na czas nieokreślony), stanowisko,
-- wymiar etatu jako ułamek (licznik/mianownik, całkowite), wynagrodzenie
-- zasadnicze w groszach (I-1). Data końca jest wymagana dla próbnej i
-- określonej, a zabroniona dla nieokreślonej.
--
-- RLS (I-10): odczyt owner, admin i accountant aktywnej firmy; zapis
-- (INSERT, UPDATE) owner i admin. Zwykły członek nie widzi nic. DELETE nie ma
-- nikt poza service_role (retencja dokumentacji płacowej, pytanie 11).
--
-- Audyt (I-14): kadry.pracownik_zapisany i kadry.umowa_o_prace_zapisana
-- zapisuje wyzwalacz w tej samej transakcji; metadane to operacja i NAZWY
-- zmienionych pól, nigdy wartości (I-11).
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.kadry_pracownicy (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  osoba_id UUID NOT NULL REFERENCES public.kadry_osoby(id),
  koszty_uzyskania TEXT,
  pit2_zlozony BOOLEAN,
  created_by UUID DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_pracownicy_osoba_unikalna UNIQUE (osoba_id),
  CONSTRAINT kadry_pracownicy_koszty_check CHECK (
    koszty_uzyskania IS NULL OR koszty_uzyskania IN ('zwykle', 'podwyzszone')
  )
);

COMMENT ON TABLE public.kadry_pracownicy IS
  'Kartoteka pracownika (plan kadr i płac, K9): osoba z kadry_osoby plus oświadczenia podatkowe (NULL = brak, lista płac odmówi). '
  'Zapis: owner/admin; odczyt: owner/admin/accountant; bez DELETE. Audyt: wyzwalacz, tylko nazwy pól.';

CREATE INDEX IF NOT EXISTS idx_kadry_pracownicy_tenant ON public.kadry_pracownicy (tenant_id);

CREATE TABLE IF NOT EXISTS public.kadry_umowy_o_prace (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  pracownik_id UUID NOT NULL REFERENCES public.kadry_pracownicy(id),
  rodzaj TEXT NOT NULL,
  numer TEXT,
  stanowisko TEXT NOT NULL,
  miejsce_pracy TEXT,
  data_zawarcia DATE NOT NULL,
  data_rozpoczecia_pracy DATE NOT NULL,
  data_do DATE,
  etat_licznik INTEGER NOT NULL,
  etat_mianownik INTEGER NOT NULL,
  wynagrodzenie_zasadnicze_gr BIGINT NOT NULL,
  created_by UUID DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_umowy_o_prace_rodzaj_check CHECK (rodzaj IN ('probna', 'okreslony', 'nieokreslony')),
  CONSTRAINT kadry_umowy_o_prace_stanowisko_check CHECK (length(btrim(stanowisko)) > 0),
  CONSTRAINT kadry_umowy_o_prace_etat_check CHECK (
    etat_mianownik > 0 AND etat_licznik > 0 AND etat_licznik <= etat_mianownik
  ),
  CONSTRAINT kadry_umowy_o_prace_kwota_check CHECK (wynagrodzenie_zasadnicze_gr > 0),
  CONSTRAINT kadry_umowy_o_prace_data_do_check CHECK (
    (rodzaj = 'nieokreslony' AND data_do IS NULL)
    OR (rodzaj IN ('probna', 'okreslony') AND data_do IS NOT NULL AND data_do >= data_rozpoczecia_pracy)
  )
);

COMMENT ON TABLE public.kadry_umowy_o_prace IS
  'Umowy o pracę (plan kadr i płac, K9). Kwoty w groszach, etat jako ułamek całkowity. Pracownik z tej samej firmy (wyzwalacz). Bez DELETE.';

CREATE INDEX IF NOT EXISTS idx_kadry_umowy_o_prace_tenant_pracownik
  ON public.kadry_umowy_o_prace (tenant_id, pracownik_id, data_rozpoczecia_pracy);

CREATE OR REPLACE FUNCTION public.guard_kadry_pracownicy()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.osoba_id IS DISTINCT FROM OLD.osoba_id
    OR NEW.id IS DISTINCT FROM OLD.id
  ) THEN
    RAISE EXCEPTION 'firma, osoba i identyfikator pracownika są niezmienne'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.kadry_osoby o
    WHERE o.id = NEW.osoba_id AND o.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'osoba spoza firmy pracownika'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_kadry_umowy_o_prace()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.pracownik_id IS DISTINCT FROM OLD.pracownik_id
    OR NEW.id IS DISTINCT FROM OLD.id
  ) THEN
    RAISE EXCEPTION 'firma, pracownik i identyfikator umowy są niezmienne'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.kadry_pracownicy p
    WHERE p.id = NEW.pracownik_id AND p.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'pracownik spoza firmy umowy'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Audyt zmiany: nazwy zmienionych pól, bez wartości (I-11, I-14). Nowa wersja
-- funkcji z 00298: te same dwie gałęzie (osoby, umowy zlecenia) plus kartoteka
-- pracownika i umowa o pracę.
CREATE OR REPLACE FUNCTION public.kadry_audyt_zmiany()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pola TEXT[];
  v_akcja TEXT;
  v_typ TEXT;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'kadry_osoby' THEN
      v_akcja := 'kadry.osoba_zapisana';
      v_typ := 'kadry_osoba';
    WHEN 'kadry_umowy' THEN
      v_akcja := 'kadry.umowa_zapisana';
      v_typ := 'kadry_umowa';
    WHEN 'kadry_pracownicy' THEN
      v_akcja := 'kadry.pracownik_zapisany';
      v_typ := 'kadry_pracownik';
    WHEN 'kadry_umowy_o_prace' THEN
      v_akcja := 'kadry.umowa_o_prace_zapisana';
      v_typ := 'kadry_umowa_o_prace';
    ELSE
      -- Wyzwalacz jest podpięty tylko do czterech tabel kadr; nieznana tabela nie blokuje zapisu.
      RETURN NEW;
  END CASE;

  IF TG_OP = 'INSERT' THEN
    SELECT COALESCE(array_agg(CASE WHEN k = 'dane_osobowe_enc' THEN 'dane_osobowe' ELSE k END ORDER BY k), '{}')
      INTO v_pola
      FROM jsonb_object_keys(to_jsonb(NEW)) AS k
     WHERE k NOT IN ('id', 'tenant_id', 'created_by', 'created_at', 'updated_at');
  ELSE
    SELECT COALESCE(array_agg(CASE WHEN n.key = 'dane_osobowe_enc' THEN 'dane_osobowe' ELSE n.key END ORDER BY n.key), '{}')
      INTO v_pola
      FROM jsonb_each(to_jsonb(NEW)) AS n
      JOIN jsonb_each(to_jsonb(OLD)) AS o ON o.key = n.key
     WHERE n.value IS DISTINCT FROM o.value
       AND n.key NOT IN ('updated_at');
  END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    NEW.tenant_id, auth.uid(), v_akcja, v_typ, NEW.id,
    jsonb_build_object('operacja', TG_OP, 'pola', to_jsonb(v_pola))
  );
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_kadry_pracownicy() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_kadry_umowy_o_prace() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kadry_audyt_zmiany() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_kadry_pracownicy_guard ON public.kadry_pracownicy;
CREATE TRIGGER trigger_kadry_pracownicy_guard
  BEFORE INSERT OR UPDATE ON public.kadry_pracownicy
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_pracownicy();

DROP TRIGGER IF EXISTS trigger_kadry_umowy_o_prace_guard ON public.kadry_umowy_o_prace;
CREATE TRIGGER trigger_kadry_umowy_o_prace_guard
  BEFORE INSERT OR UPDATE ON public.kadry_umowy_o_prace
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_umowy_o_prace();

DROP TRIGGER IF EXISTS trigger_kadry_pracownicy_updated_at ON public.kadry_pracownicy;
CREATE TRIGGER trigger_kadry_pracownicy_updated_at
  BEFORE UPDATE ON public.kadry_pracownicy
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trigger_kadry_umowy_o_prace_updated_at ON public.kadry_umowy_o_prace;
CREATE TRIGGER trigger_kadry_umowy_o_prace_updated_at
  BEFORE UPDATE ON public.kadry_umowy_o_prace
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trigger_kadry_pracownicy_audyt ON public.kadry_pracownicy;
CREATE TRIGGER trigger_kadry_pracownicy_audyt
  AFTER INSERT OR UPDATE ON public.kadry_pracownicy
  FOR EACH ROW EXECUTE FUNCTION public.kadry_audyt_zmiany();

DROP TRIGGER IF EXISTS trigger_kadry_umowy_o_prace_audyt ON public.kadry_umowy_o_prace;
CREATE TRIGGER trigger_kadry_umowy_o_prace_audyt
  AFTER INSERT OR UPDATE ON public.kadry_umowy_o_prace
  FOR EACH ROW EXECUTE FUNCTION public.kadry_audyt_zmiany();

ALTER TABLE public.kadry_pracownicy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kadry_umowy_o_prace ENABLE ROW LEVEL SECURITY;

-- kadry_pracownicy
DROP POLICY IF EXISTS "kadry_pracownicy_select" ON public.kadry_pracownicy;
CREATE POLICY "kadry_pracownicy_select" ON public.kadry_pracownicy
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_pracownicy_insert" ON public.kadry_pracownicy;
CREATE POLICY "kadry_pracownicy_insert" ON public.kadry_pracownicy
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_pracownicy_update" ON public.kadry_pracownicy;
CREATE POLICY "kadry_pracownicy_update" ON public.kadry_pracownicy
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

-- kadry_umowy_o_prace
DROP POLICY IF EXISTS "kadry_umowy_o_prace_select" ON public.kadry_umowy_o_prace;
CREATE POLICY "kadry_umowy_o_prace_select" ON public.kadry_umowy_o_prace
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_umowy_o_prace_insert" ON public.kadry_umowy_o_prace;
CREATE POLICY "kadry_umowy_o_prace_insert" ON public.kadry_umowy_o_prace
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_umowy_o_prace_update" ON public.kadry_umowy_o_prace;
CREATE POLICY "kadry_umowy_o_prace_update" ON public.kadry_umowy_o_prace
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

REVOKE ALL ON public.kadry_pracownicy FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_pracownicy TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_pracownicy TO service_role;

REVOKE ALL ON public.kadry_umowy_o_prace FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_umowy_o_prace TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_umowy_o_prace TO service_role;

NOTIFY pgrst, 'reload schema';
