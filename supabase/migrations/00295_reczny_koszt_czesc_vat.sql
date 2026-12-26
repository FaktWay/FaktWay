-- ═══════════════════════════════════════════════════════════════
-- 00295: część VAT do odliczenia przy koszcie wpisanym ręcznie (Z-156, naprawa po #1490).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Bez zmiany tabel, wierszy i uprawnień: ta sama funkcja co w 00212
-- (te same argumenty, więc zostają też GRANT i REVOKE) z jednym innym warunkiem. Poprzednie wydanie
-- wysyła 0 albo cały VAT i działa bez zmian.
--
-- 00212 przyjmowała tylko 0,00 zł albo cały VAT. Formularz ma od #1490 pole „VAT do odliczenia”, w którym
-- człowiek wpisuje też część, np. za parking obok noclegu, a taki koszt kończył się odmową. Teraz kwota jest
-- od 0,00 zł do VAT z dokumentu, w groszach. Poza fakturą dalej tylko 0,00 zł.
--
-- Część VAT w tej kolumnie nie jest nowa: `reviewExpense` zachowuje proporcję odliczenia przy poprawce VAT, a od #1490
-- zapisuje w niej kwotę człowieka. Odbiorcy liczą z kwoty, a nie z zasady „0 albo całość”: `nonDeductedVat` dolicza resztę
-- VAT do kosztu w KPiR, a JPK_V7M bierze do K_43 samą kwotę (tests/unit/koszt-reczny-czesc-vat-raporty.test.ts).
-- Odliczenie VAT i koszt w PIT (p_is_deductible) to osobne decyzje, jak w 00212.
--
-- Wycofanie: definicja funkcji z 00212. Zapisane koszty z częścią VAT zostają i dalej liczą się poprawnie.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.expense_create_manual(
  p_seller_name TEXT,
  p_seller_nip TEXT,
  p_document_type TEXT,
  p_document_number TEXT,
  p_issue_date DATE,
  p_net_amount NUMERIC,
  p_vat_amount NUMERIC,
  p_gross_amount NUMERIC,
  p_vat_deductible_amount NUMERIC,
  p_kpir_column TEXT,
  p_category_label TEXT,
  p_notes TEXT,
  p_is_deductible BOOLEAN
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_tenant UUID;
  v_role TEXT;
  v_id UUID;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Manual expenses require a session' USING ERRCODE = '42501';
  END IF;
  v_tenant := public.get_current_tenant_id();
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'No active organization' USING ERRCODE = '42501';
  END IF;
  SELECT m.role INTO v_role
    FROM public.memberships AS m
   WHERE m.organization_id = v_tenant
     AND m.user_id = v_user
     AND m.status = 'active'
     AND m.role IN ('owner', 'admin', 'member', 'accountant');
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Insufficient role for manual expenses' USING ERRCODE = '42501';
  END IF;

  IF p_seller_name IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_seller_name)) NOT BETWEEN 1 AND 500
     OR p_category_label IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_category_label)) NOT BETWEEN 1 AND 200
     OR (p_document_number IS NOT NULL AND pg_catalog.char_length(p_document_number) > 200)
     OR (p_notes IS NOT NULL AND pg_catalog.char_length(p_notes) > 10000)
     OR (p_seller_nip IS NOT NULL AND p_seller_nip !~ '^[0-9]{10}$')
  THEN
    RAISE EXCEPTION 'Invalid manual expense text fields' USING ERRCODE = '23514';
  END IF;
  IF p_document_type IS NULL OR p_document_type NOT IN ('invoice', 'receipt', 'other') THEN
    RAISE EXCEPTION 'Invalid manual expense document type' USING ERRCODE = '23514';
  END IF;
  IF p_kpir_column IS NULL OR p_kpir_column NOT IN ('col_10', 'col_11', 'col_12', 'col_13', 'col_15') THEN
    RAISE EXCEPTION 'Invalid manual expense KPiR column' USING ERRCODE = '23514';
  END IF;
  IF p_issue_date IS NULL
     OR p_issue_date < DATE '2010-01-01'
     OR p_issue_date > (pg_catalog.timezone('Europe/Warsaw', pg_catalog.now()))::DATE
  THEN
    RAISE EXCEPTION 'Invalid manual expense date' USING ERRCODE = '23514';
  END IF;
  IF p_net_amount IS NULL OR p_vat_amount IS NULL OR p_gross_amount IS NULL OR p_vat_deductible_amount IS NULL
     OR p_net_amount < 0 OR p_vat_amount < 0 OR p_gross_amount <= 0 OR p_vat_deductible_amount < 0
     OR p_net_amount <> pg_catalog.round(p_net_amount, 2)
     OR p_vat_amount <> pg_catalog.round(p_vat_amount, 2)
     OR p_gross_amount <> pg_catalog.round(p_gross_amount, 2)
     OR p_gross_amount > 9999999999.99
     OR p_gross_amount <> p_net_amount + p_vat_amount
     OR p_vat_deductible_amount > p_vat_amount
     OR p_vat_deductible_amount <> pg_catalog.round(p_vat_deductible_amount, 2)
     OR (p_document_type <> 'invoice' AND p_vat_deductible_amount <> 0)
     OR p_is_deductible IS NULL
  THEN
    RAISE EXCEPTION 'Invalid manual expense amounts' USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.expenses (
    tenant_id, created_by, source,
    seller_name, seller_nip, document_number, document_type, issue_date,
    net_amount, vat_amount, gross_amount, vat_deductible_amount,
    kpir_column, category_label, categorization_method,
    notes, is_reviewed, is_deductible
  )
  VALUES (
    v_tenant, v_user, 'manual',
    pg_catalog.btrim(p_seller_name), p_seller_nip, p_document_number, p_document_type, p_issue_date,
    p_net_amount, p_vat_amount, p_gross_amount, p_vat_deductible_amount,
    p_kpir_column::public.kpir_column, pg_catalog.btrim(p_category_label), 'manual',
    p_notes, TRUE, p_is_deductible
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;
