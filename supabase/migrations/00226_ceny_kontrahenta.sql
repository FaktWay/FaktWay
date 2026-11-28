-- ═══════════════════════════════════════════════════════════════
-- 00226: ceny produktów dla konkretnego kontrahenta (plan kompletnej
-- aplikacji, docs/koordynacja/PLAN-KOMPLETNA-APLIKACJA.md, krok 2.6).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela z RLS i jeden
-- wyzwalacz. Bez DROP, bez TRUNCATE, bez zmiany istniejących danych. Stara
-- wersja aplikacji tabeli nie zna, a kod, który ją czyta i zapisuje, stoi za
-- wyłącznikiem contractorPricesEnabled (bez wiersza = wyłączony).
--
-- Cena produktu dla kontrahenta jest PODPOWIEDZIĄ w formularzu faktury:
-- zastępuje cenę z katalogu, gdy w formularzu wybrano nabywcę o tym NIP-ie.
-- Nie jest rabatem ani warunkiem handlowym i nie zmienia faktur już
-- wystawionych (faktura trzyma własny zapis cen).
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.product_contractor_prices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  contractor_id UUID NOT NULL REFERENCES public.contractors(id) ON DELETE CASCADE,
  price_net NUMERIC(15, 2),
  price_gross NUMERIC(15, 2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_contractor_prices_unique UNIQUE (product_id, contractor_id),
  CONSTRAINT product_contractor_prices_has_price CHECK (price_net IS NOT NULL OR price_gross IS NOT NULL),
  CONSTRAINT product_contractor_prices_net_nonneg CHECK (price_net IS NULL OR price_net >= 0),
  CONSTRAINT product_contractor_prices_gross_nonneg CHECK (price_gross IS NULL OR price_gross >= 0)
);

CREATE INDEX IF NOT EXISTS idx_product_contractor_prices_lookup
  ON public.product_contractor_prices(tenant_id, contractor_id);

ALTER TABLE public.product_contractor_prices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_contractor_prices FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.product_contractor_prices TO authenticated;

DROP POLICY IF EXISTS product_contractor_prices_tenant_isolation ON public.product_contractor_prices;
CREATE POLICY product_contractor_prices_tenant_isolation ON public.product_contractor_prices
  FOR ALL
  TO authenticated
  USING (tenant_id = public.get_current_tenant_id())
  WITH CHECK (tenant_id = public.get_current_tenant_id());

-- Produkt i kontrahent muszą należeć do tej samej firmy co wiersz ceny: same
-- klucze obce tego nie gwarantują (products.id i contractors.id są globalnie unikalne).
CREATE OR REPLACE FUNCTION public.product_contractor_prices_same_tenant()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.products p WHERE p.id = NEW.product_id AND p.tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'product_contractor_prices: produkt spoza firmy' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.contractors c WHERE c.id = NEW.contractor_id AND c.tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'product_contractor_prices: kontrahent spoza firmy' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_product_contractor_prices_same_tenant ON public.product_contractor_prices;
CREATE TRIGGER trigger_product_contractor_prices_same_tenant
  BEFORE INSERT OR UPDATE ON public.product_contractor_prices
  FOR EACH ROW
  EXECUTE FUNCTION public.product_contractor_prices_same_tenant();

DROP TRIGGER IF EXISTS trigger_product_contractor_prices_updated_at ON public.product_contractor_prices;
CREATE TRIGGER trigger_product_contractor_prices_updated_at
  BEFORE UPDATE ON public.product_contractor_prices
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

COMMENT ON TABLE public.product_contractor_prices IS
  'Cena produktu dla kontrahenta (krok 2.6): podpowiedź w formularzu faktury, za wyłącznikiem contractorPricesEnabled.';
