-- ════════════════════════════════════════════════════════════════
-- FZ-042 (reguła RP-WAL-01): koszty ze zdjęcia w walucie obcej bez
-- potwierdzonych złotych, które liczą się w KPiR. TYLKO ODCZYT.
-- Woła go scripts/ops/koszt-waluta-bez-zlotych.sh:
--   psql -X -q -v ON_ERROR_STOP=1 -v firma=<uuid albo pusto> -v lista=0|1 -v szczegoly=0|1
--        -f koszt-waluta-bez-zlotych.sql
-- Runbook: docs/runbooks/koszt-waluta-bez-zlotych.md. Test na bazie:
-- tests/rls-koszt-waluta-bez-zlotych-skrypt.test.ts (wynik zgodny z
-- `assertOcrExpensesReadyForPln` z lib/expenses/ocr-currency-review.ts).
--
-- Ta sama reguła co odczyty: koszt spoza KSeF, w śladzie OCR waluta inna niż
-- PLN (trzy litery), bez kursu (`fx`) i bez `pln_confirmation`, a przy tym
-- `is_deductible`. Osobno liczone koszty już potwierdzone, które dalej mają
-- VAT do odliczenia (sprzed FZ-042 potwierdzenie go nie zerowało).
--
-- Domyślnie same liczby. lista=1: firmy (id i liczby). Szczegóły (id kosztu,
-- numer, kwoty) tylko dla jednej firmy.
-- ════════════════════════════════════════════════════════════════

BEGIN READ ONLY;

\if :szczegoly
SELECT (:'firma' <> '') AS jest_firma \gset
\if :jest_firma
\else
\echo 'Szczegóły tylko dla jednej firmy (--firma <uuid>).'
ROLLBACK;
\quit
\endif
\endif

\echo '=== Koszty w walucie bez potwierdzonych złotych (FZ-042, RP-WAL-01)'

WITH k AS (
  SELECT e.id, e.tenant_id, e.issue_date, e.document_number, e.gross_amount, e.vat_deductible_amount,
         upper(btrim(e.ocr_extracted_data ->> 'currency', E' \t\r\n')) AS waluta,
         coalesce(jsonb_typeof(e.ocr_extracted_data -> 'pln_confirmation') = 'object', false) AS potwierdzone
    FROM public.expenses AS e
   WHERE e.is_deductible
     AND coalesce(e.source::text, '') <> 'ksef_inbox'
     AND e.ksef_invoice_id IS NULL
     AND jsonb_typeof(e.ocr_extracted_data) = 'object'
     AND coalesce(e.ocr_extracted_data ->> 'source', '') <> 'ksef_inbox'
     AND jsonb_typeof(e.ocr_extracted_data -> 'currency') = 'string'
     AND coalesce(jsonb_typeof(e.ocr_extracted_data -> 'fx'), '') <> 'object'
     AND (:'firma' = '' OR e.tenant_id::text = :'firma')
),
w AS (
  SELECT k.*,
         EXISTS (SELECT 1 FROM public.export_jobs AS j
                  WHERE j.tenant_id = k.tenant_id AND j.status::text = 'completed'
                    AND j.format::text IN ('kpir_excel', 'jpk_v7m')
                    AND k.issue_date BETWEEN j.period_start AND j.period_end) AS w_eksporcie
    FROM k
   WHERE waluta ~ '^[A-Z]{3}$' AND waluta <> 'PLN'
)
SELECT co, ile
  FROM (
    SELECT 1 AS nr, 'koszty w KPiR bez potwierdzonych złotych' AS co, count(*) FILTER (WHERE NOT potwierdzone) AS ile FROM w
    UNION ALL SELECT 2, 'firmy z takim kosztem', count(DISTINCT tenant_id) FILTER (WHERE NOT potwierdzone) FROM w
    UNION ALL SELECT 3, 'z tego z VAT do odliczenia', count(*) FILTER (WHERE NOT potwierdzone AND vat_deductible_amount <> 0) FROM w
    UNION ALL SELECT 4, 'z tego w okresie gotowego eksportu KPiR albo JPK_V7M', count(*) FILTER (WHERE NOT potwierdzone AND w_eksporcie) FROM w
    UNION ALL SELECT 5, 'potwierdzone złote, a VAT do odliczenia został', count(*) FILTER (WHERE potwierdzone AND vat_deductible_amount <> 0) FROM w
  ) AS liczby
 ORDER BY nr;

\if :lista
\echo '=== Firmy z takim kosztem'
WITH k AS (
  SELECT e.id, e.tenant_id, e.issue_date, e.document_number, e.gross_amount, e.vat_deductible_amount,
         upper(btrim(e.ocr_extracted_data ->> 'currency', E' \t\r\n')) AS waluta,
         coalesce(jsonb_typeof(e.ocr_extracted_data -> 'pln_confirmation') = 'object', false) AS potwierdzone
    FROM public.expenses AS e
   WHERE e.is_deductible
     AND coalesce(e.source::text, '') <> 'ksef_inbox'
     AND e.ksef_invoice_id IS NULL
     AND jsonb_typeof(e.ocr_extracted_data) = 'object'
     AND coalesce(e.ocr_extracted_data ->> 'source', '') <> 'ksef_inbox'
     AND jsonb_typeof(e.ocr_extracted_data -> 'currency') = 'string'
     AND coalesce(jsonb_typeof(e.ocr_extracted_data -> 'fx'), '') <> 'object'
     AND (:'firma' = '' OR e.tenant_id::text = :'firma')
),
w AS (
  SELECT k.*,
         EXISTS (SELECT 1 FROM public.export_jobs AS j
                  WHERE j.tenant_id = k.tenant_id AND j.status::text = 'completed'
                    AND j.format::text IN ('kpir_excel', 'jpk_v7m')
                    AND k.issue_date BETWEEN j.period_start AND j.period_end) AS w_eksporcie
    FROM k
   WHERE waluta ~ '^[A-Z]{3}$' AND waluta <> 'PLN'
)
SELECT tenant_id AS firma,
       count(*) FILTER (WHERE NOT potwierdzone) AS bez_zlotych,
       count(*) FILTER (WHERE NOT potwierdzone AND w_eksporcie) AS w_gotowym_eksporcie,
       count(*) FILTER (WHERE potwierdzone AND vat_deductible_amount <> 0) AS potwierdzone_z_vat,
       min(issue_date) AS od, max(issue_date) AS "do"
  FROM w
 WHERE NOT potwierdzone OR vat_deductible_amount <> 0
 GROUP BY tenant_id
 ORDER BY tenant_id;
\endif

\if :szczegoly
\echo '=== Koszty firmy'
WITH k AS (
  SELECT e.id, e.tenant_id, e.issue_date, e.document_number, e.gross_amount, e.vat_deductible_amount,
         upper(btrim(e.ocr_extracted_data ->> 'currency', E' \t\r\n')) AS waluta,
         coalesce(jsonb_typeof(e.ocr_extracted_data -> 'pln_confirmation') = 'object', false) AS potwierdzone
    FROM public.expenses AS e
   WHERE e.is_deductible
     AND coalesce(e.source::text, '') <> 'ksef_inbox'
     AND e.ksef_invoice_id IS NULL
     AND jsonb_typeof(e.ocr_extracted_data) = 'object'
     AND coalesce(e.ocr_extracted_data ->> 'source', '') <> 'ksef_inbox'
     AND jsonb_typeof(e.ocr_extracted_data -> 'currency') = 'string'
     AND coalesce(jsonb_typeof(e.ocr_extracted_data -> 'fx'), '') <> 'object'
     AND (:'firma' = '' OR e.tenant_id::text = :'firma')
),
w AS (
  SELECT k.*,
         EXISTS (SELECT 1 FROM public.export_jobs AS j
                  WHERE j.tenant_id = k.tenant_id AND j.status::text = 'completed'
                    AND j.format::text IN ('kpir_excel', 'jpk_v7m')
                    AND k.issue_date BETWEEN j.period_start AND j.period_end) AS w_eksporcie
    FROM k
   WHERE waluta ~ '^[A-Z]{3}$' AND waluta <> 'PLN'
)
SELECT id, issue_date, document_number, waluta, gross_amount, vat_deductible_amount, potwierdzone, w_eksporcie
  FROM w
 WHERE NOT potwierdzone OR vat_deductible_amount <> 0
 ORDER BY issue_date, id;
\endif

ROLLBACK;
