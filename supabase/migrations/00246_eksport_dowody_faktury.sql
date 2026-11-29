-- ═══════════════════════════════════════════════════════════════
-- 00246: dowody wywozu przy fakturze eksportowej (plan kompletnej aplikacji,
-- docs/koordynacja/PLAN-KOMPLETNA-APLIKACJA.md, krok 2.3, PR3b; RP-EX-01,
-- art. 41 ust. 6 do 9a ustawy o VAT, Dz.U. 2026 poz. 1446).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela z RLS i dwa
-- wyzwalacze. Bez DROP, bez TRUNCATE, bez zmiany istniejących danych. Stara
-- wersja aplikacji tabeli nie zna, a kod, który ją czyta i zapisuje (zapis
-- dowodów, przypomnienia), stoi za wyłącznikiem eksportDowodyEnabled
-- (bez wiersza = wyłączony).
--
-- Jeden wiersz na fakturę: data dostawy, rozliczenie VAT firmy (domyślnie
-- miesięczne: wcześniejsze terminy, ostrożniej) i dowód wywozu (rodzaj i data
-- otrzymania, oba albo żaden). Terminy i stawkę liczy kod (lib/invoices/
-- eksport-dowody.ts), nie baza.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.invoice_export_proofs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  delivery_date DATE NOT NULL,
  vat_settlement TEXT NOT NULL DEFAULT 'miesieczne',
  proof_kind TEXT,
  proof_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT invoice_export_proofs_invoice_unique UNIQUE (invoice_id),
  CONSTRAINT invoice_export_proofs_settlement_check CHECK (vat_settlement IN ('miesieczne', 'kwartalne')),
  CONSTRAINT invoice_export_proofs_kind_check CHECK (
    proof_kind IS NULL OR proof_kind IN (
      'dokument_celny',
      'dokument_przewoznika',
      'potwierdzenie_operatora_pocztowego',
      'dokument_celny_panstwa_trzeciego'
    )
  ),
  CONSTRAINT invoice_export_proofs_pair_check CHECK ((proof_kind IS NULL) = (proof_date IS NULL)),
  CONSTRAINT invoice_export_proofs_date_check CHECK (proof_date IS NULL OR proof_date >= delivery_date)
);

CREATE INDEX IF NOT EXISTS idx_invoice_export_proofs_tenant
  ON public.invoice_export_proofs(tenant_id);

CREATE INDEX IF NOT EXISTS idx_invoice_export_proofs_open
  ON public.invoice_export_proofs(delivery_date) WHERE proof_date IS NULL;

ALTER TABLE public.invoice_export_proofs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.invoice_export_proofs FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.invoice_export_proofs TO authenticated;

DROP POLICY IF EXISTS invoice_export_proofs_tenant_isolation ON public.invoice_export_proofs;
CREATE POLICY invoice_export_proofs_tenant_isolation ON public.invoice_export_proofs
  FOR ALL
  TO authenticated
  USING (tenant_id = public.get_current_tenant_id())
  WITH CHECK (tenant_id = public.get_current_tenant_id());

-- Faktura musi należeć do tej samej firmy co wiersz: sam klucz obcy tego nie gwarantuje.
CREATE OR REPLACE FUNCTION public.invoice_export_proofs_same_tenant()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = NEW.invoice_id AND i.tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'invoice_export_proofs: faktura spoza firmy' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_invoice_export_proofs_same_tenant ON public.invoice_export_proofs;
CREATE TRIGGER trigger_invoice_export_proofs_same_tenant
  BEFORE INSERT OR UPDATE ON public.invoice_export_proofs
  FOR EACH ROW
  EXECUTE FUNCTION public.invoice_export_proofs_same_tenant();

DROP TRIGGER IF EXISTS trigger_invoice_export_proofs_updated_at ON public.invoice_export_proofs;
CREATE TRIGGER trigger_invoice_export_proofs_updated_at
  BEFORE UPDATE ON public.invoice_export_proofs
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

COMMENT ON TABLE public.invoice_export_proofs IS
  'Dowody wywozu przy fakturze eksportowej (krok 2.3, RP-EX-01): jeden wiersz na fakturę, za wyłącznikiem eksportDowodyEnabled.';
