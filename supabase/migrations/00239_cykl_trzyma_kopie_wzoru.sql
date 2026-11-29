-- ═══════════════════════════════════════════════════════════════
-- 00239: faktura cykliczna trzyma własną kopię wzoru (plan kompletnej aplikacji,
-- krok O3, decyzja D41, docs/koordynacja/DECYZJE-2026-11-25.md; FZ-006).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Bez DROP TABLE, DROP COLUMN, TRUNCATE, DELETE
-- i UPDATE istniejących wierszy. Zmienia dwa ograniczenia `recurring_invoices`
-- (klucz wzoru: CASCADE na SET NULL, kolumna wzoru nullable) i dodaje kolumnę
-- z kopią. Starych pozycji nie dotyka: kopię dla nich dopisuje funkcja
-- `recurring_snapshot_backfill` (wołana przez job retencji przed usunięciem
-- faktury-wzoru, nie przez tę migrację).
--
-- Problem (FZ-006): usunięcie faktury-wzoru po okresie przechowywania kasowało
-- kaskadą cykl (00154), więc firma z cyklem działającym ponad 10 lat traciła
-- go bez komunikatu. Teraz:
--   1. `template_snapshot` (jsonb) to kopia danych wzoru: nabywca, dane
--      faktury (`fa3_data`), waluta, rodzaj, numer wzoru i pozycje.
--   2. Wyzwalacz kopiuje wzór przy INSERT i przy zmianie `template_invoice_id`
--      (także przy `SET template_invoice_id = template_invoice_id`, tak działa
--      funkcja uzupełniająca, gdy kopii jeszcze nie ma).
--   3. Klucz wzoru ma ON DELETE SET NULL (template_invoice_id): faktura-wzór
--      znika jak każda inna, cykl zostaje z kopią.
--   4. CHECK `recurring_invoices_template_or_snapshot`: pozycja bez wzoru musi
--      mieć kopię. Usunięcie wzoru pozycji BEZ kopii kończy się więc błędem
--      bazy (fail-closed), a `cron.retention-delete` w ogóle nie zaczyna usuwania
--      takiej faktury (odroczenie z powodem „cykl bez kopii”).
-- Wycofanie (tylko za zgodą Bartosza): przywrócenie CASCADE i NOT NULL wymaga
-- wcześniejszego usunięcia pozycji bez wzoru, więc to decyzja człowieka.
-- ═══════════════════════════════════════════════════════════════

BEGIN;

ALTER TABLE public.recurring_invoices
  ADD COLUMN IF NOT EXISTS template_snapshot jsonb;

COMMENT ON COLUMN public.recurring_invoices.template_snapshot IS
  'D41: kopia faktury-wzoru (nabywca, fa3_data, waluta, rodzaj, numer, pozycje) z chwili wyboru wzoru. Zostaje, gdy wzór znika po okresie przechowywania.';

ALTER TABLE public.recurring_invoices
  ALTER COLUMN template_invoice_id DROP NOT NULL;

ALTER TABLE public.recurring_invoices
  DROP CONSTRAINT recurring_invoices_template_same_tenant_fk;

ALTER TABLE public.recurring_invoices
  ADD CONSTRAINT recurring_invoices_template_same_tenant_fk
    FOREIGN KEY (tenant_id, template_invoice_id)
    REFERENCES public.invoices (tenant_id, id) ON DELETE SET NULL (template_invoice_id);

ALTER TABLE public.recurring_invoices
  ADD CONSTRAINT recurring_invoices_template_or_snapshot
    CHECK (template_invoice_id IS NOT NULL OR template_snapshot IS NOT NULL);

CREATE OR REPLACE FUNCTION public.recurring_take_template_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.template_invoice_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.template_invoice_id IS NOT DISTINCT FROM OLD.template_invoice_id
     AND NEW.template_snapshot IS NOT NULL THEN
    -- Ten sam wzór i kopia już jest: nic do robienia.
    RETURN NEW;
  END IF;
  -- Wzór tylko z tej samej firmy (klucz złożony i tak tego pilnuje).
  SELECT jsonb_build_object(
           'source_invoice_id', i.id,
           'source_number', i.internal_number,
           'issue_date', i.issue_date,
           'currency', i.currency,
           'invoice_type', i.invoice_type,
           'invoice_kind', i.invoice_kind,
           'buyer_data', i.buyer_data,
           'fa3_data', i.fa3_data,
           'lines', COALESCE((
             SELECT jsonb_agg(to_jsonb(l) - 'id' - 'invoice_id' ORDER BY l.ordinal)
             FROM public.invoice_line_items l
             WHERE l.invoice_id = i.id
           ), '[]'::jsonb),
           'taken_at', now()
         )
    INTO NEW.template_snapshot
    FROM public.invoices i
   WHERE i.id = NEW.template_invoice_id
     AND i.tenant_id = NEW.tenant_id;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.recurring_take_template_snapshot() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_recurring_take_template_snapshot
  BEFORE INSERT OR UPDATE OF template_invoice_id ON public.recurring_invoices
  FOR EACH ROW EXECUTE FUNCTION public.recurring_take_template_snapshot();

-- Uzupełnienie kopii dla pozycji z 00154 (bez kopii). Woła je job retencji
-- przed usunięciem faktury-wzoru, kluczem serwisowym. Idempotentne: dotyka
-- tylko pozycji bez kopii, a wyzwalacz wypełnia kopię z wzoru.
CREATE OR REPLACE FUNCTION public.recurring_snapshot_backfill(p_template_invoice_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  n integer;
BEGIN
  UPDATE public.recurring_invoices
     SET template_invoice_id = template_invoice_id
   WHERE template_snapshot IS NULL
     AND template_invoice_id = ANY (p_template_invoice_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

REVOKE ALL ON FUNCTION public.recurring_snapshot_backfill(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recurring_snapshot_backfill(uuid[]) TO service_role;

COMMIT;
