-- ═══════════════════════════════════════════════════════════════
-- 00298: osoby i umowy zlecenia i o dzieło (plan docs/koordynacja/
-- PLAN-KADRY-I-PLACE.md, krok K2; inwarianty I-1, I-10, I-11, I-14)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Dwie nowe tabele, funkcje wyzwalaczy i
-- polityki RLS; bez DROP, bez zmiany istniejących danych. Moduł działa
-- dopiero po włączeniu wyłącznika kadryEnabled (lib/kadry/wylacznik.ts),
-- a tabele bez niego pozostają puste.
--
-- kadry_osoby: zleceniobiorca. Imię i nazwisko jawne (listy, dokumenty).
-- PESEL (albo dokument cudzoziemca), adres i rachunek są w `dane_osobowe_enc`:
-- szyfrogram AES-256-GCM z lib/kadry/dane-osobowe.ts, klucz tylko w
-- aplikacji (KADRY_DANE_OSOBOWE_KEY), nie w bazie. Oświadczenia
-- ubezpieczeniowe to kolumny nullable: NULL = brak oświadczenia, rachunek
-- (K3) wtedy odmówi (I-9). Dane o zdrowiu tu nie trafiają (pytanie 11).
--
-- kadry_umowy: umowa zlecenia albo o dzieło osoby z tej samej firmy. Kwoty w
-- groszach (I-1), bez ułamków. Wyzwalacz pilnuje jednej firmy osoby i umowy.
--
-- RLS (I-10): odczyt owner, admin i accountant aktywnej firmy; zapis
-- (INSERT, UPDATE) owner i admin. Zwykły członek nie widzi danych osobowych.
-- DELETE nie ma nikt poza service_role: dokumentacja płacowa ma retencję,
-- okresy i usuwanie do rejestru po pytaniu 11 (prawnik).
--
-- Audyt (I-14): wyzwalacz AFTER INSERT OR UPDATE zapisuje w audit_logs
-- kadry.osoba_zapisana i kadry.umowa_zapisana w tej samej transakcji.
-- Metadane: operacja i NAZWY zmienionych pól (szyfrogram jako
-- `dane_osobowe`), nigdy wartości (I-11).
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.kadry_osoby (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  imie TEXT NOT NULL,
  nazwisko TEXT NOT NULL,
  dane_osobowe_enc TEXT NOT NULL,
  inny_tytul TEXT,
  uczen_student BOOLEAN,
  emeryt_rencista BOOLEAN,
  created_by UUID DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_osoby_imie_check CHECK (length(btrim(imie)) > 0),
  CONSTRAINT kadry_osoby_nazwisko_check CHECK (length(btrim(nazwisko)) > 0),
  CONSTRAINT kadry_osoby_enc_check CHECK (length(dane_osobowe_enc) > 0),
  CONSTRAINT kadry_osoby_inny_tytul_check CHECK (
    inny_tytul IS NULL OR inny_tytul IN ('brak', 'etat', 'inna_umowa', 'dzialalnosc')
  )
);

COMMENT ON TABLE public.kadry_osoby IS
  'Zleceniobiorcy (plan kadr i płac, K2). PESEL, adres i rachunek tylko w dane_osobowe_enc (AES-256-GCM, klucz w aplikacji). '
  'Zapis: owner/admin; odczyt: owner/admin/accountant; bez DELETE. Audyt: wyzwalacz, tylko nazwy pól.';

CREATE INDEX IF NOT EXISTS idx_kadry_osoby_tenant ON public.kadry_osoby (tenant_id, nazwisko, imie);

CREATE TABLE IF NOT EXISTS public.kadry_umowy (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  osoba_id UUID NOT NULL REFERENCES public.kadry_osoby(id),
  typ TEXT NOT NULL,
  numer TEXT,
  przedmiot TEXT,
  data_zawarcia DATE NOT NULL,
  data_od DATE NOT NULL,
  data_do DATE,
  kwota_ustalona_gr BIGINT,
  stawka_godzinowa_gr BIGINT,
  prawa_autorskie BOOLEAN,
  created_by UUID DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_umowy_typ_check CHECK (typ IN ('zlecenie', 'dzielo')),
  CONSTRAINT kadry_umowy_daty_check CHECK (data_do IS NULL OR data_do >= data_od),
  CONSTRAINT kadry_umowy_kwota_check CHECK (kwota_ustalona_gr IS NULL OR kwota_ustalona_gr >= 0),
  CONSTRAINT kadry_umowy_stawka_check CHECK (stawka_godzinowa_gr IS NULL OR stawka_godzinowa_gr >= 0),
  -- Prawa autorskie to podwyższone koszty tylko przy dziele (I-3, Z6).
  CONSTRAINT kadry_umowy_prawa_check CHECK (prawa_autorskie IS NULL OR typ = 'dzielo')
);

COMMENT ON TABLE public.kadry_umowy IS
  'Umowy zlecenia i o dzieło (plan kadr i płac, K2). Kwoty w groszach. Osoba z tej samej firmy (wyzwalacz). Bez DELETE.';

CREATE INDEX IF NOT EXISTS idx_kadry_umowy_tenant_osoba ON public.kadry_umowy (tenant_id, osoba_id, data_od);

-- Niezmienne klucze wiersza i jedna firma osoby i umowy.
CREATE OR REPLACE FUNCTION public.guard_kadry_osoby_niezmienne()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'firma i identyfikator osoby są niezmienne'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_kadry_umowy_osoba()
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
    RAISE EXCEPTION 'firma, osoba i identyfikator umowy są niezmienne'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.kadry_osoby o
    WHERE o.id = NEW.osoba_id AND o.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'osoba spoza firmy umowy'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Audyt zmiany: nazwy zmienionych pól, bez wartości (I-11, I-14).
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
  IF TG_TABLE_NAME = 'kadry_osoby' THEN
    v_akcja := 'kadry.osoba_zapisana';
    v_typ := 'kadry_osoba';
  ELSE
    v_akcja := 'kadry.umowa_zapisana';
    v_typ := 'kadry_umowa';
  END IF;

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

REVOKE ALL ON FUNCTION public.guard_kadry_osoby_niezmienne() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_kadry_umowy_osoba() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kadry_audyt_zmiany() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_kadry_osoby_niezmienne ON public.kadry_osoby;
CREATE TRIGGER trigger_kadry_osoby_niezmienne
  BEFORE UPDATE ON public.kadry_osoby
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_osoby_niezmienne();

DROP TRIGGER IF EXISTS trigger_kadry_umowy_osoba ON public.kadry_umowy;
CREATE TRIGGER trigger_kadry_umowy_osoba
  BEFORE INSERT OR UPDATE ON public.kadry_umowy
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_umowy_osoba();

DROP TRIGGER IF EXISTS trigger_kadry_osoby_updated_at ON public.kadry_osoby;
CREATE TRIGGER trigger_kadry_osoby_updated_at
  BEFORE UPDATE ON public.kadry_osoby
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trigger_kadry_umowy_updated_at ON public.kadry_umowy;
CREATE TRIGGER trigger_kadry_umowy_updated_at
  BEFORE UPDATE ON public.kadry_umowy
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trigger_kadry_osoby_audyt ON public.kadry_osoby;
CREATE TRIGGER trigger_kadry_osoby_audyt
  AFTER INSERT OR UPDATE ON public.kadry_osoby
  FOR EACH ROW EXECUTE FUNCTION public.kadry_audyt_zmiany();

DROP TRIGGER IF EXISTS trigger_kadry_umowy_audyt ON public.kadry_umowy;
CREATE TRIGGER trigger_kadry_umowy_audyt
  AFTER INSERT OR UPDATE ON public.kadry_umowy
  FOR EACH ROW EXECUTE FUNCTION public.kadry_audyt_zmiany();

ALTER TABLE public.kadry_osoby ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kadry_umowy ENABLE ROW LEVEL SECURITY;

-- kadry_osoby
DROP POLICY IF EXISTS "kadry_osoby_select" ON public.kadry_osoby;
CREATE POLICY "kadry_osoby_select" ON public.kadry_osoby
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_osoby_insert" ON public.kadry_osoby;
CREATE POLICY "kadry_osoby_insert" ON public.kadry_osoby
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_osoby_update" ON public.kadry_osoby;
CREATE POLICY "kadry_osoby_update" ON public.kadry_osoby
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

-- kadry_umowy
DROP POLICY IF EXISTS "kadry_umowy_select" ON public.kadry_umowy;
CREATE POLICY "kadry_umowy_select" ON public.kadry_umowy
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_umowy_insert" ON public.kadry_umowy;
CREATE POLICY "kadry_umowy_insert" ON public.kadry_umowy
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_umowy_update" ON public.kadry_umowy;
CREATE POLICY "kadry_umowy_update" ON public.kadry_umowy
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

REVOKE ALL ON public.kadry_osoby FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_osoby TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_osoby TO service_role;

REVOKE ALL ON public.kadry_umowy FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_umowy TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_umowy TO service_role;

NOTIFY pgrst, 'reload schema';
