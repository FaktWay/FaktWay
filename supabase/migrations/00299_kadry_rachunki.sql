-- ═══════════════════════════════════════════════════════════════
-- 00299: rachunki do umów zlecenia i o dzieło (plan docs/koordynacja/
-- PLAN-KADRY-I-PLACE.md, krok K4; inwarianty I-6, I-10, I-14)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Jedna nowa tabela, funkcje wyzwalaczy
-- i polityki RLS; bez DROP, bez zmiany istniejących danych (funkcja audytu
-- z 00298 dostaje gałąź dla nowej tabeli, dotychczasowe gałęzie bez zmian).
-- Moduł działa dopiero po włączeniu wyłącznika kadryEnabled
-- (lib/kadry/wylacznik.ts), a tabela bez niego pozostaje pusta.
--
-- kadry_rachunki: wyliczenie z silnika K3 (kolumna `wynik`, kwoty w groszach,
-- I-1) razem z danymi, z których powstało (`wejscie`, bez danych osobowych,
-- I-11). Status: `szkic` (można przeliczać) albo `zatwierdzony`.
--
-- Niezmienność (I-6), wyzwalacz guard_kadry_rachunki:
--  - rachunek zatwierdzony nie zmienia się ani nie znika (UPDATE i DELETE
--    odrzucone także dla service_role; jedyny wyjątek to usunięcie firmy);
--  - poprawka to NOWY rachunek z `koryguje_id` wskazującym zatwierdzony
--    rachunek tej samej osoby; jedna korekta na rachunek (indeks unikalny);
--  - nowy rachunek zaczyna jako szkic; zatwierdzenie zmienia tylko status
--    (wyliczenie i wejście muszą pozostać te same, znaczniki czasu i autora
--    ustawia wyzwalacz);
--  - zatwierdzenie szkicu odrzucone, gdy po jego ostatnim przeliczeniu
--    zatwierdzono inny rachunek tej osoby w tym samym roku (sumy narastające
--    dla progu podatkowego i limitu składek byłyby nieaktualne). Wyjście
--    dla klienta: przeliczyć szkic i zatwierdzić jeszcze raz.
--
-- RLS (I-10): odczyt owner, admin i accountant aktywnej firmy; zapis
-- (INSERT, UPDATE) owner i admin. DELETE nie ma nikt z sesji; service_role
-- może usunąć tylko szkic (sprzątanie), zatwierdzonego blokuje wyzwalacz.
--
-- Audyt (I-14): kadry_audyt_zmiany zapisuje w audit_logs
-- kadry.rachunek_zapisany i kadry.rachunek_zatwierdzony: operacja, status,
-- rok i okres (RRRR-MM), bez kwot i bez danych osobowych.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.kadry_rachunki (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  osoba_id UUID NOT NULL REFERENCES public.kadry_osoby(id),
  umowa_id UUID NOT NULL REFERENCES public.kadry_umowy(id),
  status TEXT NOT NULL DEFAULT 'szkic',
  rok INTEGER NOT NULL,
  data_przychodu DATE NOT NULL,
  wejscie JSONB NOT NULL,
  wynik JSONB NOT NULL,
  koryguje_id UUID REFERENCES public.kadry_rachunki(id),
  zatwierdzony_at TIMESTAMPTZ,
  zatwierdzony_by UUID,
  created_by UUID DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kadry_rachunki_status_check CHECK (status IN ('szkic', 'zatwierdzony')),
  CONSTRAINT kadry_rachunki_znaczniki_check CHECK (
    (status = 'szkic' AND zatwierdzony_at IS NULL AND zatwierdzony_by IS NULL)
    OR (status = 'zatwierdzony' AND zatwierdzony_at IS NOT NULL)
  ),
  CONSTRAINT kadry_rachunki_rok_check CHECK (rok = EXTRACT(YEAR FROM data_przychodu)::INTEGER),
  CONSTRAINT kadry_rachunki_wejscie_check CHECK (jsonb_typeof(wejscie) = 'object'),
  CONSTRAINT kadry_rachunki_wynik_check CHECK (jsonb_typeof(wynik) = 'object' AND wynik->'nettoGr' IS NOT NULL)
);

COMMENT ON TABLE public.kadry_rachunki IS
  'Rachunki do umów zlecenia i o dzieło (plan kadr i płac, K4). Kwoty w groszach. Zatwierdzony rachunek jest niezmienny (wyzwalacz), poprawka to nowy rachunek z koryguje_id. Bez DELETE z sesji. Audyt: wyzwalacz, bez kwot.';

CREATE INDEX IF NOT EXISTS idx_kadry_rachunki_osoba_rok ON public.kadry_rachunki (tenant_id, osoba_id, rok, status);
-- Jedna korekta na rachunek.
CREATE UNIQUE INDEX IF NOT EXISTS uq_kadry_rachunki_koryguje ON public.kadry_rachunki (koryguje_id) WHERE koryguje_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.guard_kadry_rachunki()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Usunięcie firmy kasuje jej dane kaskadą; poza tym zatwierdzony rachunek ma retencję.
    IF OLD.status = 'zatwierdzony' AND EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id) THEN
      RAISE EXCEPTION 'rachunek zatwierdzony nie podlega usunięciu, popraw go rachunkiem korygującym'
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'szkic' THEN
      RAISE EXCEPTION 'nowy rachunek zaczyna jako szkic, zatwierdza się go osobnym krokiem'
        USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM public.kadry_umowy u
        JOIN public.kadry_osoby o ON o.id = u.osoba_id
       WHERE u.id = NEW.umowa_id
         AND u.osoba_id = NEW.osoba_id
         AND u.tenant_id = NEW.tenant_id
         AND o.tenant_id = NEW.tenant_id
    ) THEN
      RAISE EXCEPTION 'umowa spoza firmy albo innej osoby rachunku'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.koryguje_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.kadry_rachunki r
       WHERE r.id = NEW.koryguje_id
         AND r.status = 'zatwierdzony'
         AND r.tenant_id = NEW.tenant_id
         AND r.osoba_id = NEW.osoba_id
         AND r.umowa_id = NEW.umowa_id
         AND r.rok = NEW.rok
    ) THEN
      RAISE EXCEPTION 'korygować można tylko zatwierdzony rachunek tej osoby, umowy i roku'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF OLD.status = 'zatwierdzony' THEN
    RAISE EXCEPTION 'rachunek zatwierdzony jest niezmienny, popraw go rachunkiem korygującym'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.osoba_id IS DISTINCT FROM OLD.osoba_id
     OR NEW.umowa_id IS DISTINCT FROM OLD.umowa_id
     OR NEW.koryguje_id IS DISTINCT FROM OLD.koryguje_id THEN
    RAISE EXCEPTION 'firma, osoba, umowa i odwołanie rachunku są niezmienne'
      USING ERRCODE = '23514';
  END IF;

  -- Szkic korekty zostaje w roku poprawianego rachunku (inaczej sumy narastające dwóch lat się rozjadą).
  IF NEW.koryguje_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.kadry_rachunki r
     WHERE r.id = NEW.koryguje_id
       AND r.tenant_id = NEW.tenant_id
       AND r.rok = NEW.rok
  ) THEN
    RAISE EXCEPTION 'korekta musi zostać w roku poprawianego rachunku'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'zatwierdzony' THEN
    IF NEW.wynik IS DISTINCT FROM OLD.wynik
       OR NEW.wejscie IS DISTINCT FROM OLD.wejscie
       OR NEW.rok IS DISTINCT FROM OLD.rok
       OR NEW.data_przychodu IS DISTINCT FROM OLD.data_przychodu THEN
      RAISE EXCEPTION 'zatwierdzenie nie zmienia wyliczenia, przelicz szkic i zatwierdź go ponownie'
        USING ERRCODE = '23514';
    END IF;
    -- Jeden zatwierdzający na osobę i rok naraz, potem sprawdzenie aktualności sum.
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::TEXT || NEW.osoba_id::TEXT || NEW.rok::TEXT, 299));
    IF EXISTS (
      SELECT 1 FROM public.kadry_rachunki r
       WHERE r.tenant_id = NEW.tenant_id
         AND r.osoba_id = NEW.osoba_id
         AND r.rok = NEW.rok
         AND r.id <> NEW.id
         AND r.status = 'zatwierdzony'
         AND r.zatwierdzony_at > OLD.updated_at
    ) THEN
      RAISE EXCEPTION 'po ostatnim przeliczeniu zatwierdzono inny rachunek tej osoby, przelicz szkic i zatwierdź go ponownie'
        USING ERRCODE = '23514';
    END IF;
    NEW.zatwierdzony_at := now();
    NEW.zatwierdzony_by := auth.uid();
  ELSIF NEW.zatwierdzony_at IS NOT NULL OR NEW.zatwierdzony_by IS NOT NULL THEN
    RAISE EXCEPTION 'znaczniki zatwierdzenia ustawia tylko zatwierdzenie szkicu'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Audyt: gałąź dla rachunków dopisana do funkcji z 00298 (osoby i umowy bez zmian).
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
  IF TG_TABLE_NAME = 'kadry_rachunki' THEN
    IF TG_OP = 'UPDATE' AND OLD.status = 'szkic' AND NEW.status = 'zatwierdzony' THEN
      v_akcja := 'kadry.rachunek_zatwierdzony';
    ELSE
      v_akcja := 'kadry.rachunek_zapisany';
    END IF;
    INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
    VALUES (
      NEW.tenant_id, auth.uid(), v_akcja, 'kadry_rachunek', NEW.id,
      jsonb_build_object(
        'operacja', TG_OP,
        'status', NEW.status,
        'rok', NEW.rok,
        'okres', to_char(NEW.data_przychodu, 'YYYY-MM'),
        'koryguje', NEW.koryguje_id IS NOT NULL
      )
    );
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'kadry_osoby' THEN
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

REVOKE ALL ON FUNCTION public.guard_kadry_rachunki() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kadry_audyt_zmiany() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trigger_kadry_rachunki_guard ON public.kadry_rachunki;
CREATE TRIGGER trigger_kadry_rachunki_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.kadry_rachunki
  FOR EACH ROW EXECUTE FUNCTION public.guard_kadry_rachunki();

DROP TRIGGER IF EXISTS trigger_kadry_rachunki_updated_at ON public.kadry_rachunki;
CREATE TRIGGER trigger_kadry_rachunki_updated_at
  BEFORE UPDATE ON public.kadry_rachunki
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trigger_kadry_rachunki_audyt ON public.kadry_rachunki;
CREATE TRIGGER trigger_kadry_rachunki_audyt
  AFTER INSERT OR UPDATE ON public.kadry_rachunki
  FOR EACH ROW EXECUTE FUNCTION public.kadry_audyt_zmiany();

ALTER TABLE public.kadry_rachunki ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "kadry_rachunki_select" ON public.kadry_rachunki;
CREATE POLICY "kadry_rachunki_select" ON public.kadry_rachunki
  FOR SELECT TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin') OR public.has_org_role(tenant_id, 'accountant'))
  );

DROP POLICY IF EXISTS "kadry_rachunki_insert" ON public.kadry_rachunki;
CREATE POLICY "kadry_rachunki_insert" ON public.kadry_rachunki
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

DROP POLICY IF EXISTS "kadry_rachunki_update" ON public.kadry_rachunki;
CREATE POLICY "kadry_rachunki_update" ON public.kadry_rachunki
  FOR UPDATE TO authenticated
  USING (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  )
  WITH CHECK (
    tenant_id = public.get_current_tenant_id()
    AND (public.has_org_role(tenant_id, 'owner') OR public.has_org_role(tenant_id, 'admin'))
  );

REVOKE ALL ON public.kadry_rachunki FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.kadry_rachunki TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.kadry_rachunki TO service_role;

NOTIFY pgrst, 'reload schema';
