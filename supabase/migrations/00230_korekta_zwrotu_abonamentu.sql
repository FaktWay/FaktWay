-- ═══════════════════════════════════════════════════════════════
-- 00230: korekta faktury za abonament po zwrocie pieniędzy (decyzja D14,
-- NZ-ABON-01; docs/koordynacja/DECYZJE-2026-11-25.md, plan kompletnej
-- aplikacji, abonament, R1).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela (RLS włączone,
-- bez polityk, tylko service_role) i jedna nowa funkcja. Bez DROP, TRUNCATE,
-- DELETE ani zmiany istniejących wierszy. Stary kod tabeli nie zna, a kod,
-- który ją woła, stoi za wyłącznikiem FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU
-- (domyślnie wyłączony).
--
-- Zwrot całej płatności za abonament (art. 106j ust. 1 pkt 1 ustawy o VAT)
-- daje fakturę korygującą (anulowanie) do faktury operatora. Klucz
-- idempotencji to wiersz zwrotu `stripe_refunds.id`: UNIQUE
-- `billing_refund_corrections.stripe_refund_id`. Numer korekty z tego samego
-- licznika co faktury za abonament (`billing_invoice_counters`, 00110), więc
-- numeracja operatora zostaje jedna i bez dziur. Faktura i numer powstają
-- w jednej transakcji z wierszem tabeli klucza.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.billing_refund_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stripe_refund_id uuid NOT NULL UNIQUE REFERENCES public.stripe_refunds(id) ON DELETE RESTRICT,
  payment_id uuid NOT NULL REFERENCES public.stripe_payments(id) ON DELETE RESTRICT,
  operator_tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  correction_invoice_id uuid REFERENCES public.invoices(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('created', 'blocked')),
  blocked_reason text,
  ksef_enqueued_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT billing_refund_corrections_created_has_invoice
    CHECK (status <> 'created' OR correction_invoice_id IS NOT NULL),
  CONSTRAINT billing_refund_corrections_blocked_has_reason
    CHECK (status <> 'blocked' OR blocked_reason IS NOT NULL)
);

-- Jedna płatność ma najwyżej jedną korektę zwrotu (zwrot częściowy: ręcznie).
CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_refund_corrections_payment_created
  ON public.billing_refund_corrections (payment_id)
  WHERE correction_invoice_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_refund_corrections_invoice
  ON public.billing_refund_corrections (correction_invoice_id)
  WHERE correction_invoice_id IS NOT NULL;

COMMENT ON TABLE public.billing_refund_corrections IS
  'D14 (00230): korekta faktury za abonament po zwrocie Stripe. Jeden zwrot = jeden wiersz (klucz idempotencji). status created: faktura korygująca zapisana; blocked: automat odmówił (blocked_reason), korektę wystawia operator.';

ALTER TABLE public.billing_refund_corrections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.billing_refund_corrections FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.billing_refund_corrections TO service_role;

CREATE OR REPLACE FUNCTION public.create_billing_refund_correction(
  p_refund_id uuid,
  p_operator_tenant_id uuid,
  p_invoice jsonb,
  p_correction_data jsonb
)
RETURNS TABLE(invoice_id uuid, internal_number text, created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_refund public.stripe_refunds%ROWTYPE;
  v_payment public.stripe_payments%ROWTYPE;
  v_parent public.invoices%ROWTYPE;
  v_parent_line public.invoice_line_items%ROWTYPE;
  v_mapping public.billing_refund_corrections%ROWTYPE;
  v_existing public.invoices%ROWTYPE;
  v_line jsonb;
  v_today date;
  v_seq integer;
  v_number text;
  v_invoice jsonb;
  v_correction jsonb;
  v_new_invoice_id uuid;
BEGIN
  IF p_refund_id IS NULL OR p_operator_tenant_id IS NULL
     OR pg_catalog.jsonb_typeof(p_invoice) IS DISTINCT FROM 'object'
     OR pg_catalog.jsonb_typeof(p_correction_data) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid billing refund correction request' USING ERRCODE = '22023';
  END IF;

  SELECT r.* INTO v_refund FROM public.stripe_refunds AS r WHERE r.id = p_refund_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Refund requires reconciliation' USING ERRCODE = '23514';
  END IF;
  -- Blokada płatności: równoległe wywołania dla tego samego zwrotu ustawiają się w kolejce.
  SELECT p.* INTO v_payment FROM public.stripe_payments AS p
  WHERE p.id = v_refund.payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Refund payment requires reconciliation' USING ERRCODE = '23514';
  END IF;

  SELECT m.* INTO v_mapping FROM public.billing_refund_corrections AS m
  WHERE m.stripe_refund_id = p_refund_id;
  IF FOUND AND v_mapping.correction_invoice_id IS NOT NULL THEN
    SELECT i.* INTO v_existing FROM public.invoices AS i
    WHERE i.id = v_mapping.correction_invoice_id;
    RETURN QUERY SELECT v_existing.id, v_existing.internal_number::text, false;
    RETURN;
  END IF;

  IF v_refund.status IS DISTINCT FROM 'succeeded'
     OR v_refund.amount_cents IS DISTINCT FROM v_payment.amount_cents
     OR pg_catalog.upper(v_refund.currency) <> 'PLN'
     OR pg_catalog.upper(v_payment.currency) <> 'PLN'
     OR v_payment.status IS DISTINCT FROM 'refunded'
     OR v_payment.vat_invoice_id IS NULL THEN
    RAISE EXCEPTION 'Refund not eligible for automatic correction'
      USING ERRCODE = '23514';
  END IF;

  SELECT i.* INTO v_parent FROM public.invoices AS i
  WHERE i.id = v_payment.vat_invoice_id;
  IF NOT FOUND
     OR v_parent.tenant_id IS DISTINCT FROM p_operator_tenant_id
     OR v_parent.stripe_invoice_id IS DISTINCT FROM v_payment.stripe_invoice_id
     OR v_parent.invoice_kind::text <> 'regular'
     OR v_parent.ksef_status::text <> 'accepted'
     OR v_parent.ksef_number IS NULL
     OR v_parent.gross_total * 100 <> v_payment.amount_cents THEN
    RAISE EXCEPTION 'Billing VAT invoice requires reconciliation before correction'
      USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.invoices AS c WHERE c.parent_invoice_id = v_parent.id
  ) THEN
    RAISE EXCEPTION 'Billing VAT invoice already has a correction'
      USING ERRCODE = '23514';
  END IF;

  SELECT li.* INTO v_parent_line FROM public.invoice_line_items AS li
  WHERE li.invoice_id = v_parent.id AND li.ordinal = 1;
  IF NOT FOUND OR (
    SELECT pg_catalog.count(*) FROM public.invoice_line_items AS li
    WHERE li.invoice_id = v_parent.id
  ) <> 1 THEN
    RAISE EXCEPTION 'Billing VAT invoice line requires reconciliation'
      USING ERRCODE = '23514';
  END IF;

  -- KSeF przyjmuje korektę tylko z dzisiejszą datą wystawienia (czas polski).
  v_today := (pg_catalog.now() AT TIME ZONE 'Europe/Warsaw')::date;

  IF pg_catalog.jsonb_typeof(p_invoice->'lines') IS DISTINCT FROM 'array'
     OR pg_catalog.jsonb_array_length(p_invoice->'lines') <> 1 THEN
    RAISE EXCEPTION 'Incomplete billing correction draft' USING ERRCODE = '22023';
  END IF;
  v_line := p_invoice->'lines'->0;
  IF pg_catalog.jsonb_typeof(p_invoice->'netTotal') IS DISTINCT FROM 'number'
     OR pg_catalog.jsonb_typeof(p_invoice->'vatTotal') IS DISTINCT FROM 'number'
     OR pg_catalog.jsonb_typeof(p_invoice->'grossTotal') IS DISTINCT FROM 'number'
     OR pg_catalog.jsonb_typeof(v_line->'quantity') IS DISTINCT FROM 'number'
     OR pg_catalog.jsonb_typeof(v_line->'netAmount') IS DISTINCT FROM 'number'
     OR pg_catalog.jsonb_typeof(v_line->'vatAmount') IS DISTINCT FROM 'number'
     OR pg_catalog.jsonb_typeof(v_line->'grossAmount') IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'Incomplete billing correction line' USING ERRCODE = '22023';
  END IF;

  -- Anulowanie: wszystkie kwoty to kwoty faktury pierwotnej z minusem.
  IF p_invoice->>'type' IS DISTINCT FROM 'KOR'
     OR p_invoice->>'issueDate' IS DISTINCT FROM v_today::text
     OR (p_invoice->>'netTotal')::numeric <> -v_parent.net_total
     OR (p_invoice->>'vatTotal')::numeric <> -v_parent.vat_total
     OR (p_invoice->>'grossTotal')::numeric <> -v_parent.gross_total
     OR (v_line->>'netAmount')::numeric <> -v_parent_line.net_amount
     OR (v_line->>'vatAmount')::numeric <> -v_parent_line.vat_amount
     OR (v_line->>'grossAmount')::numeric <> -v_parent_line.gross_amount
     OR (v_line->>'quantity')::numeric <> -v_parent_line.quantity
     OR v_line->>'name' IS DISTINCT FROM v_parent_line.name
     OR p_invoice->'seller'->>'nip' IS DISTINCT FROM v_parent.seller_nip
     OR p_invoice->'buyer'->>'nip' IS DISTINCT FROM v_parent.buyer_nip THEN
    RAISE EXCEPTION 'Billing correction amount/identity requires reconciliation'
      USING ERRCODE = '23514';
  END IF;
  IF p_correction_data->>'invoiceType' IS DISTINCT FROM 'correction'
     OR p_correction_data->>'correctionType' IS DISTINCT FROM 'cancellation'
     OR p_correction_data->>'parentInvoiceId' IS DISTINCT FROM v_parent.id::text
     OR p_correction_data->>'parentKsefNumber' IS DISTINCT FROM v_parent.ksef_number
     OR p_correction_data->>'issueDate' IS DISTINCT FROM v_today::text THEN
    RAISE EXCEPTION 'Billing correction envelope requires reconciliation'
      USING ERRCODE = '23514';
  END IF;

  -- Numer: kolejny w miesiącu z licznika faktur za abonament; licznik w tej
  -- samej transakcji, więc błąd niżej wycofuje i numer.
  INSERT INTO public.billing_invoice_counters AS c (operator_tenant_id, period, last_number)
  VALUES (p_operator_tenant_id, pg_catalog.to_char(v_today, 'YYYY/MM'), 1)
  ON CONFLICT (operator_tenant_id, period)
    DO UPDATE SET last_number = c.last_number + 1
  RETURNING c.last_number INTO v_seq;
  v_number := 'FF/' || pg_catalog.to_char(v_today, 'YYYY/MM') || '/'
    || pg_catalog.lpad(v_seq::text, 4, '0');
  v_invoice := pg_catalog.jsonb_set(p_invoice, '{internalNumber}', pg_catalog.to_jsonb(v_number));
  v_correction := pg_catalog.jsonb_set(p_correction_data, '{internalNumber}', pg_catalog.to_jsonb(v_number));

  INSERT INTO public.invoices (
    tenant_id, direction, ksef_status, invoice_kind, origin,
    internal_number, invoice_type, issue_date,
    parent_invoice_id, correction_reason, correction_cause, correction_type,
    seller_nip, buyer_nip, seller_data, buyer_data, payment_data,
    payment_due_date, currency, net_total, vat_total, gross_total,
    is_b2c, fa3_data, special_data
  ) VALUES (
    p_operator_tenant_id, 'outgoing', 'draft', 'correction', 'app',
    v_number, 'KOR', v_today,
    v_parent.id, v_correction->>'correctionReason', 'nowa_okolicznosc', 'cancellation',
    v_parent.seller_nip, v_parent.buyer_nip, v_correction->'seller', v_invoice->'buyer',
    v_invoice->'payment', v_today, 'PLN',
    (v_invoice->>'netTotal')::numeric, (v_invoice->>'vatTotal')::numeric,
    (v_invoice->>'grossTotal')::numeric,
    false, v_invoice, pg_catalog.jsonb_build_object('correctionData', v_correction)
  ) RETURNING id INTO v_new_invoice_id;

  INSERT INTO public.invoice_line_items (
    invoice_id, ordinal, name, unit, quantity, unit_price_net,
    net_amount, vat_rate, vat_amount, gross_amount
  ) VALUES (
    v_new_invoice_id, 1, v_line->>'name', v_line->>'unit',
    (v_line->>'quantity')::numeric, (v_line->>'unitPriceNet')::numeric,
    (v_line->>'netAmount')::numeric, v_line->>'vatRate',
    (v_line->>'vatAmount')::numeric, (v_line->>'grossAmount')::numeric
  );

  INSERT INTO public.billing_refund_corrections AS m (
    stripe_refund_id, payment_id, operator_tenant_id, correction_invoice_id, status, blocked_reason
  ) VALUES (
    p_refund_id, v_payment.id, p_operator_tenant_id, v_new_invoice_id, 'created', NULL
  )
  ON CONFLICT (stripe_refund_id) DO UPDATE
    SET correction_invoice_id = EXCLUDED.correction_invoice_id,
        status = 'created',
        blocked_reason = NULL,
        updated_at = pg_catalog.now();

  RETURN QUERY SELECT v_new_invoice_id, v_number, true;
END;
$$;

REVOKE ALL ON FUNCTION public.create_billing_refund_correction(uuid, uuid, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_billing_refund_correction(uuid, uuid, jsonb, jsonb)
  TO service_role;
