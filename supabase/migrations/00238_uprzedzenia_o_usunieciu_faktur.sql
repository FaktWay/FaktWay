-- ═══════════════════════════════════════════════════════════════
-- 00238: ślad uprzedzenia o usunięciu faktury po okresie przechowywania
-- (plan kompletnej aplikacji, krok O3, decyzja D40, docs/koordynacja/DECYZJE-2026-11-25.md).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela z RLS. Bez DROP,
-- bez TRUNCATE, bez zmiany istniejących danych. Stara wersja aplikacji tabeli
-- nie zna; kod, który ją zapisuje i czyta, działa tylko za wyłącznikiem
-- `retentionEndOfYearEnabled` (bez wiersza w `global_feature_flags` = wyłączony).
--
-- D40: faktura klienta jest usuwana najwcześniej 10 lat od końca roku
-- wystawienia, a firma dostaje mail 90 dni przed usunięciem z linkiem do
-- eksportu. Wiersz tej tabeli to dowód, że uprzedzenie wyszło: `cron.retention-delete`
-- usuwa fakturę (przy włączonym wyłączniku) dopiero, gdy od `sent_at` minęło
-- 90 dni. Jedna faktura ma najwyżej jedno uprzedzenie (UNIQUE), więc ponowienie
-- zadania nie dubluje wpisu. Wiersz znika razem z fakturą (kaskada), ślad zostaje
-- w `audit_logs` (`retention.notice_sent`).
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.retention_notices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL,
  -- Termin usunięcia (`invoices.scheduled_deletion_at`) w chwili uprzedzenia.
  deletion_at TIMESTAMPTZ NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Klucz paczki (firma + zestaw faktur) = klucz idempotencji maila u dostawcy.
  batch_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT retention_notices_invoice_unique UNIQUE (invoice_id),
  CONSTRAINT retention_notices_invoice_same_tenant_fk
    FOREIGN KEY (tenant_id, invoice_id)
    REFERENCES public.invoices (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_retention_notices_tenant ON public.retention_notices (tenant_id);

COMMENT ON TABLE public.retention_notices IS
  'D40: uprzedzenie (mail 90 dni przed) o usunięciu faktury po okresie przechowywania. Zapisuje tylko job retencji (klucz serwisowy).';

ALTER TABLE public.retention_notices ENABLE ROW LEVEL SECURITY;

CREATE POLICY "retention_notices_select_own_tenant"
  ON public.retention_notices FOR SELECT
  TO authenticated
  USING (tenant_id = public.get_current_tenant_id());

REVOKE ALL ON public.retention_notices FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.retention_notices TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.retention_notices TO service_role;
