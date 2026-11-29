-- ═══════════════════════════════════════════════════════════════
-- 00305: deklaracje PPK pracowników (plan docs/koordynacja/PLAN-KADRY-I-PLACE.md,
-- krok K12; inwarianty I-10, I-11, I-14)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Jedna nowa tabela, wyzwalacze, polityki RLS
-- i nowa wersja funkcji audytu kadry_audyt_zmiany (z 00304, rozszerzona o nową
-- tabelę, to samo zachowanie dla starych); bez DROP TABLE i DROP COLUMN, bez
-- zmiany istniejących danych. Zależy od 00302 (kadry_pracownicy). Moduł działa
-- dopiero po włączeniu wyłącznika kadryEnabled (lib/kadry/wylacznik.ts).
--
-- kadry_ppk_deklaracje: jedna deklaracja na pracownika: status (zapisany,
-- zrezygnował, nie objęty), data, od której naliczamy wpłaty, data rezygnacji,
-- stopy wpłat dodatkowych i obniżonej w punktach bazowych. Żadnych kwot,
-- danych osobowych ani nazwy instytucji finansowej. Granice stóp (przepisy)
-- trzyma rejestr parametrów w aplikacji (I-4), baza pilnuje tylko spójności:
-- stopy nieujemne i całkowite, daty zależne od statusu.
--
-- RLS (I-10): odczyt owner, admin i accountant aktywnej firmy; zapis
-- (INSERT, UPDATE) owner i admin. Zwykły członek nie widzi nic. DELETE nie ma
-- nikt poza service_role (retencja dokumentacji, pytanie do prawnika).
--
-- Audyt (I-14): kadry.ppk_deklaracja_zapisana zapisuje wyzwalacz w tej samej
-- transakcji; metadane to operacja i NAZWY zmienionych pól, nigdy wartości.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.kadry_ppk_deklaracje (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  pracownik_id UUID NOT NULL REFERENCES public.kadry_pracownicy(id),
  status TEXT NOT NULL,
  wplaty_od DATE,
  data_rezygnacji DATE,
  wplata_dod_pracownika_pb INTEGER NOT NULL DEFAULT 0,
  wplata_dod_pracodawcy_pb INTEGER NOT NULL DEFAULT 0,
  obnizona_pracownika_pb INTEGER,
  created_by UUID DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_ppk_deklaracje_pracownik_unique UNIQUE (pracownik_id),
  CONSTRAINT kadry_ppk_deklaracje_status_check CHECK (status IN ('zapisany', 'zrezygnowal', 'nie_objety')),
  CONSTRAINT kadry_ppk_deklaracje_stopy_check CHECK (
    wplata_dod_pracownika_pb >= 0
    AND wplata_dod_pracodawcy_pb >= 0
    AND (obnizona_pracownika_pb IS NULL OR obnizona_pracownika_pb >= 0)
  ),
  CONSTRAINT kadry_ppk_deklaracje_daty_check CHECK (
    (status = 'nie_objety' OR wplaty_od IS NOT NULL)
    AND (status <> 'zrezygnowal' OR data_rezygnacji IS NOT NULL)
  )
);

COMMENT ON TABLE public.kadry_ppk_deklaracje IS
  'Deklaracja PPK pracownika (plan kadr i płac, K12): status, daty i dodatkowe stopy wpisane przez klienta, bez kwot i danych osobowych. '
  'Zapis: owner/admin; odczyt: owner/admin/accountant; bez DELETE. Audyt: wyzwalacz, tylko nazwy pól.';

CREATE INDEX IF NOT EXISTS idx_kadry_ppk_deklaracje_tenant
  ON public.kadry_ppk_deklaracje (tenant_id, pracownik_id);

CREATE OR REPLACE FUNCTION public.guard_kadry_ppk_deklaracje()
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
    RAISE EXCEPTION 'firma, pracownik i identyfikator deklaracji PPK są niezmienne'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.kadry_pracownicy p
    WHERE p.id = NEW.pracownik_id AND p.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'pracownik spoza firmy deklaracji PPK'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Audyt zmiany: nazwy zmienionych pól, bez wartości (I-11, I-14). Nowa wersja
-- funkcji z 00302: te same gałęzie plus deklaracja PPK.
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
    WHEN 'kadry_ppk_deklaracje' THEN
      v_akcja := 'kadry.ppk_deklaracja_zapisana';
      v_typ := 'kadry_ppk_deklaracja';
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

REVOKE ALL ON FUNCTION public.guard_kadry_ppk_deklaracje() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kadry_audyt_zmiany() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_kadry_ppk_deklaracje_guard ON public.kadry_ppk_deklaracje;
CREATE TRIGGER trigger_kadry_ppk_deklaracje_guard
  BEFORE INSERT OR UPDATE ON public.kadry_ppk_deklaracje
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_ppk_deklaracje();

DROP TRIGGER IF EXISTS trigger_kadry_ppk_deklaracje_updated_at ON public.kadry_ppk_deklaracje;
CREATE TRIGGER trigger_kadry_ppk_deklaracje_updated_at
  BEFORE UPDATE ON public.kadry_ppk_deklaracje
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trigger_kadry_ppk_deklaracje_audyt ON public.kadry_ppk_deklaracje;
CREATE TRIGGER trigger_kadry_ppk_deklaracje_audyt
  AFTER INSERT OR UPDATE ON public.kadry_ppk_deklaracje
  FOR EACH ROW EXECUTE FUNCTION public.kadry_audyt_zmiany();

ALTER TABLE public.kadry_ppk_deklaracje ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "kadry_ppk_deklaracje_select" ON public.kadry_ppk_deklaracje;
CREATE POLICY "kadry_ppk_deklaracje_select" ON public.kadry_ppk_deklaracje
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_ppk_deklaracje_insert" ON public.kadry_ppk_deklaracje;
CREATE POLICY "kadry_ppk_deklaracje_insert" ON public.kadry_ppk_deklaracje
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_ppk_deklaracje_update" ON public.kadry_ppk_deklaracje;
CREATE POLICY "kadry_ppk_deklaracje_update" ON public.kadry_ppk_deklaracje
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

REVOKE ALL ON public.kadry_ppk_deklaracje FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_ppk_deklaracje TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_ppk_deklaracje TO service_role;

NOTIFY pgrst, 'reload schema';
