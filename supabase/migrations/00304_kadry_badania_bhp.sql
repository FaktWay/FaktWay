-- ═══════════════════════════════════════════════════════════════
-- 00304: badania lekarskie i szkolenia BHP w kartotece pracownika (plan
-- docs/koordynacja/PLAN-KADRY-I-PLACE.md, krok K11; inwarianty I-10, I-11,
-- I-14)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Jedna nowa tabela, wyzwalacze, polityki RLS
-- i nowa wersja funkcji audytu kadry_audyt_zmiany (z 00302, rozszerzona o nową
-- tabelę, to samo zachowanie dla starych); bez DROP, bez zmiany istniejących
-- danych. Zależy od 00302 (kadry_pracownicy). Moduł działa dopiero po
-- włączeniu wyłącznika kadryEnabled (lib/kadry/wylacznik.ts).
--
-- kadry_badania_bhp: wpis o badaniu lekarskim albo szkoleniu BHP pracownika:
-- rodzaj, data wykonania, data ważności wpisana przez klienta z zaświadczenia.
-- Żadnego wyniku badania ani orzeczenia (dane o zdrowiu dopiero po pytaniu do
-- prawnika, I-11). Data ważności jest wymagana dla badania i szkolenia
-- okresowego, a nie może być wcześniejsza niż data wykonania. Terminów
-- ważności baza ani aplikacja nie liczą z przepisów.
--
-- RLS (I-10): odczyt owner, admin i accountant aktywnej firmy; zapis
-- (INSERT, UPDATE) owner i admin. Zwykły członek nie widzi nic. DELETE nie ma
-- nikt poza service_role (retencja dokumentacji, pytanie do prawnika).
--
-- Audyt (I-14): kadry.wpis_bhp_zapisany zapisuje wyzwalacz w tej samej
-- transakcji; metadane to operacja i NAZWY zmienionych pól, nigdy wartości.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.kadry_badania_bhp (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  pracownik_id UUID NOT NULL REFERENCES public.kadry_pracownicy(id),
  rodzaj TEXT NOT NULL,
  data_wykonania DATE NOT NULL,
  wazne_do DATE,
  created_by UUID DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_badania_bhp_rodzaj_check CHECK (
    rodzaj IN ('badanie_wstepne', 'badanie_okresowe', 'badanie_kontrolne', 'szkolenie_bhp_wstepne', 'szkolenie_bhp_okresowe')
  ),
  CONSTRAINT kadry_badania_bhp_wazne_do_check CHECK (wazne_do IS NULL OR wazne_do >= data_wykonania),
  CONSTRAINT kadry_badania_bhp_okresowe_check CHECK (
    rodzaj NOT IN ('badanie_okresowe', 'szkolenie_bhp_okresowe') OR wazne_do IS NOT NULL
  )
);

COMMENT ON TABLE public.kadry_badania_bhp IS
  'Badania lekarskie i szkolenia BHP pracownika (plan kadr i płac, K11): rodzaj, data wykonania i data ważności z zaświadczenia, bez wyniku i orzeczenia. '
  'Zapis: owner/admin; odczyt: owner/admin/accountant; bez DELETE. Audyt: wyzwalacz, tylko nazwy pól.';

CREATE INDEX IF NOT EXISTS idx_kadry_badania_bhp_tenant_pracownik
  ON public.kadry_badania_bhp (tenant_id, pracownik_id, wazne_do);

CREATE OR REPLACE FUNCTION public.guard_kadry_badania_bhp()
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
    RAISE EXCEPTION 'firma, pracownik i identyfikator wpisu BHP są niezmienne'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.kadry_pracownicy p
    WHERE p.id = NEW.pracownik_id AND p.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'pracownik spoza firmy wpisu BHP'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Audyt zmiany: nazwy zmienionych pól, bez wartości (I-11, I-14). Nowa wersja
-- funkcji z 00302: te same gałęzie plus wpis BHP.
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
    WHEN 'kadry_badania_bhp' THEN
      v_akcja := 'kadry.wpis_bhp_zapisany';
      v_typ := 'kadry_wpis_bhp';
    ELSE
      -- Wyzwalacz jest podpięty tylko do tabel kadr; nieznana tabela nie blokuje zapisu.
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

REVOKE ALL ON FUNCTION public.guard_kadry_badania_bhp() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kadry_audyt_zmiany() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_kadry_badania_bhp_guard ON public.kadry_badania_bhp;
CREATE TRIGGER trigger_kadry_badania_bhp_guard
  BEFORE INSERT OR UPDATE ON public.kadry_badania_bhp
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_badania_bhp();

DROP TRIGGER IF EXISTS trigger_kadry_badania_bhp_updated_at ON public.kadry_badania_bhp;
CREATE TRIGGER trigger_kadry_badania_bhp_updated_at
  BEFORE UPDATE ON public.kadry_badania_bhp
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trigger_kadry_badania_bhp_audyt ON public.kadry_badania_bhp;
CREATE TRIGGER trigger_kadry_badania_bhp_audyt
  AFTER INSERT OR UPDATE ON public.kadry_badania_bhp
  FOR EACH ROW EXECUTE FUNCTION public.kadry_audyt_zmiany();

ALTER TABLE public.kadry_badania_bhp ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "kadry_badania_bhp_select" ON public.kadry_badania_bhp;
CREATE POLICY "kadry_badania_bhp_select" ON public.kadry_badania_bhp
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_badania_bhp_insert" ON public.kadry_badania_bhp;
CREATE POLICY "kadry_badania_bhp_insert" ON public.kadry_badania_bhp
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_badania_bhp_update" ON public.kadry_badania_bhp;
CREATE POLICY "kadry_badania_bhp_update" ON public.kadry_badania_bhp
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

REVOKE ALL ON public.kadry_badania_bhp FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_badania_bhp TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_badania_bhp TO service_role;

NOTIFY pgrst, 'reload schema';
