-- 00225_zero_d1_upo_i3.sql
-- KIEDY WGRAĆ: PO wdrożeniu (czysto addytywna; nowy kod zna I3W i go nie alarmuje, a stary kod
-- liczyłby nowy wiersz I3W jako naruszenie, więc baza nie wyprzedza aplikacji).
--
-- Plan zero zgubionych faktur, D1 (W12, I3): UPO dla każdej przyjętej faktury.
-- Strażnik cyklu życia rozdziela I3 na brak UPO do 24 h (nowy I3W, ostrzeżenie) i powyżej 24 h
-- (I3, naruszenie). Ciało funkcji z 00221 znak w znak poza blokiem I3. ksef_lifecycle_violations_without_i3
-- (00186) bez zmian: nie ma I3. Cofnięcie: ponownie ciało z 00221.

BEGIN;

CREATE OR REPLACE FUNCTION public.ksef_lifecycle_violations()
RETURNS TABLE (invariant text, invoice_id uuid, tenant_id uuid, detail jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- I1: queued > 15 min bez zlecenia w pg-boss.
  RETURN QUERY
    SELECT 'I1'::text, i.id, i.tenant_id,
           jsonb_build_object('updated_at', i.updated_at)
      FROM public.invoices i
     WHERE i.direction = 'outgoing'
       AND i.ksef_status = 'queued'
       AND i.updated_at < now() - interval '15 minutes'
       AND NOT EXISTS (
         SELECT 1 FROM pgboss.job j
          WHERE j.name = 'invoice.submit.requested'
            AND j.state IN ('created', 'retry', 'active')
            AND j.data->>'invoiceId' = i.id::text
       );

  -- I2: sending dłużej niż dzierżawa (15 min) + 15 min, albo bez znacznika przejęcia.
  RETURN QUERY
    SELECT 'I2'::text, i.id, i.tenant_id,
           jsonb_build_object('submitted_to_ksef_at', i.submitted_to_ksef_at, 'owner', i.ksef_send_owner)
      FROM public.invoices i
     WHERE i.direction = 'outgoing'
       AND i.ksef_status = 'sending'
       AND (i.submitted_to_ksef_at IS NULL OR i.submitted_to_ksef_at < now() - interval '30 minutes');

  -- I3: accepted bez numeru / środowiska / pliku XML albo bez wiersza UPO.
  -- 00155: brak UPO tylko, gdy UPO jest oczekiwane (ksef_upo_expected).
  -- 00225 (plan zero, D1): brak UPO do 24 h od przyjęcia to jeszcze ostrzeżenie (I3W),
  -- dopiero starszy brak jest naruszeniem I3. Wiek: data nadania numeru, a bez niej
  -- data wysyłki, zmiany albo utworzenia (jak cron upo-retry-stale).
  RETURN QUERY
    SELECT 'I3'::text, i.id, i.tenant_id,
           jsonb_build_object(
             'ksef_number', i.ksef_number IS NOT NULL,
             'ksef_environment', i.ksef_environment,
             'xml_storage_path', i.xml_storage_path IS NOT NULL,
             'upo', EXISTS (SELECT 1 FROM public.upo_receipts u WHERE u.invoice_id = i.id)
           )
      FROM public.invoices i
     WHERE i.direction = 'outgoing'
       AND i.ksef_status = 'accepted'
       AND i.origin <> 'outside_ksef'
       AND (
         i.ksef_number IS NULL
         OR i.ksef_environment IS NULL
         OR i.xml_storage_path IS NULL
         OR (public.ksef_upo_expected(i) AND NOT EXISTS (SELECT 1 FROM public.upo_receipts u WHERE u.invoice_id = i.id)
             AND COALESCE(i.ksef_accepted_at, i.submitted_to_ksef_at, i.updated_at, i.created_at) < now() - interval '24 hours')
       );

  -- I3W (00225): przyjęta faktura wychodząca bez wiersza UPO od mniej niż 24 h
  -- (UPO zwykle pojawia się w minutach; cron upo-retry-stale zaczyna po 24 h).
  -- Ostrzeżenie: bez alarmu krytycznego, poza liczbą naruszeń w raporcie.
  RETURN QUERY
    SELECT 'I3W'::text, i.id, i.tenant_id,
           jsonb_build_object(
             'ksef_number', i.ksef_number IS NOT NULL,
             'ksef_environment', i.ksef_environment,
             'xml_storage_path', i.xml_storage_path IS NOT NULL,
             'upo', false
           )
      FROM public.invoices i
     WHERE i.direction = 'outgoing'
       AND i.ksef_status = 'accepted'
       AND i.origin <> 'outside_ksef'
       AND i.ksef_number IS NOT NULL
       AND i.ksef_environment IS NOT NULL
       AND i.xml_storage_path IS NOT NULL
       AND public.ksef_upo_expected(i)
       AND NOT EXISTS (SELECT 1 FROM public.upo_receipts u WHERE u.invoice_id = i.id)
       AND COALESCE(i.ksef_accepted_at, i.submitted_to_ksef_at, i.updated_at, i.created_at) >= now() - interval '24 hours';

  -- I3K (00156): faktura zapisana z KSeF decyzją (zapis oryginału) bez sesji UPO
  -- albo bez daty nadania — trwały sygnał (T4, C6). Liczona od wpisów number_taken
  -- z decyzją importu (mało wierszy), nie od fa3_data wszystkich przyjętych faktur.
  -- Rzut identyfikatora tylko po sprawdzeniu wzorca (CASE). I3 K nie pokazuje:
  -- K ma zawsze wiersz upo_receipts (INV-18), a ksef_upo_expected(K) = true
  -- (sesja oryginału na K albo znacznik X z numerem K w ksef_submissions).
  RETURN QUERY
    SELECT 'I3K'::text, k.id, k.tenant_id,
           jsonb_build_object(
             'ksef_number', k.ksef_number,
             'no_session', NOT EXISTS (SELECT 1 FROM public.ksef_submissions s
                                        WHERE s.invoice_id = k.id AND s.tenant_id = k.tenant_id
                                          AND s.response_ksef_number = k.ksef_number
                                          AND s.session_reference_number IS NOT NULL),
             'no_date', k.ksef_accepted_at IS NULL,
             'upo_status', (SELECT u.status FROM public.upo_receipts u WHERE u.invoice_id = k.id))
      FROM public.invoices k
     WHERE k.id IN (SELECT CASE WHEN m.original_check->'decision'->>'importedInvoiceId'
                                     ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                THEN (m.original_check->'decision'->>'importedInvoiceId')::uuid END
                      FROM public.ksef_submissions m
                     WHERE m.status = 'number_taken'
                       AND m.original_check->'decision' ? 'importedInvoiceId')
       AND k.direction = 'outgoing'
       AND k.ksef_status = 'accepted'
       AND k.origin = 'ksef_import'
       AND (k.ksef_accepted_at IS NULL
            OR (NOT EXISTS (SELECT 1 FROM public.upo_receipts u
                             WHERE u.invoice_id = k.id AND u.status IN ('downloaded', 'archived'))
                AND NOT EXISTS (SELECT 1 FROM public.ksef_submissions s
                                 WHERE s.invoice_id = k.id AND s.tenant_id = k.tenant_id
                                   AND s.response_ksef_number = k.ksef_number
                                   AND s.session_reference_number IS NOT NULL)));

  -- I4: failed / rejected z kodem spoza katalogu albo z trzymanym przejęciem.
  RETURN QUERY
    SELECT 'I4'::text, i.id, i.tenant_id,
           jsonb_build_object('last_error_code', i.last_error_code, 'owner', i.ksef_send_owner)
      FROM public.invoices i
     WHERE i.direction = 'outgoing'
       AND i.ksef_status IN ('failed', 'rejected')
       AND (
         i.ksef_send_owner IS NOT NULL
         OR i.last_error_code IS NULL
         OR NOT EXISTS (SELECT 1 FROM public.ksef_error_codes c WHERE c.code = i.last_error_code)
       );

  -- I5: otwarty wpis `sent` albo zamiar `intent` starszy niż 48 h, a faktura nie jest w sending.
  -- 00148: bez faktur czekających na decyzję klienta (blokada decyzji NULL) — te są w I5D.
  -- 00156: bez przeglądu pliku (provenance-review — I5R; cron go nie uzgadnia, bez pętli);
  -- NULL <> … = NULL, więc I5D też wypada; recheck-needed zostaje w I5 (cron robi nową
  -- ocenę, INV-25).
  RETURN QUERY
    SELECT 'I5'::text, s.invoice_id, s.tenant_id,
           jsonb_build_object('attempted_at', s.attempted_at, 'session', s.session_reference_number,
                              'ksef_status', i.ksef_status, 'submission_status', s.status)
      FROM public.ksef_submissions s
      JOIN public.invoices i ON i.id = s.invoice_id
     WHERE s.status IN ('sent', 'intent')
       AND s.attempted_at < now() - interval '48 hours'
       AND i.ksef_status <> 'sending'
       AND public.ksef_duplicate_decision_blocker(s.invoice_id, s.tenant_id) <> 'provenance-review';  -- 00156: NULL (czeka na klienta) = I5D, przegląd = I5R

  -- I5D (00148): faktura czeka na decyzję klienta — nierozstrzygnięty 440 z kompletnymi
  -- danymi oryginału (blokada decyzji = NULL). I5R (00156): poprawna brama review —
  -- przegląd pliku z oznaczeniem FaktWay przez operatora (blokada provenance-review).
  -- Osobno od I5: cron żadnej z nich nie uzgadnia; alarm krytyczny I5D nie liczy
  -- (chyba że środowisko się nie zgadza), I5R po 72 h; raport — osobne wiersze.
  -- Jedno zapytanie, blokada liczona raz na fakturę (OFFSET 0 w podzapytaniu
  -- bocznym: bez niego planista wkleja wywołanie STABLE w CASE i WHERE).
  RETURN QUERY
    SELECT CASE WHEN b.code IS NULL THEN 'I5D' ELSE 'I5R' END, i.id, i.tenant_id,
           jsonb_build_object(
             'original_ksef_number', m.original_ksef_number,
             'reason', m.original_check->>'reason',
             'env', m.original_check->>'env',
             'checked_at', m.original_check->>'checkedAt',
             'attempted_at', m.attempted_at,
             'last_attempt_at', i.last_attempt_at,
             'problems', m.original_check->'importGate'->'problems')
      FROM public.invoices i
      CROSS JOIN LATERAL (
        SELECT s.original_ksef_number, s.original_check, s.attempted_at
          FROM public.ksef_submissions s
         WHERE s.invoice_id = i.id AND s.tenant_id = i.tenant_id
           AND s.status IN ('intent', 'sent') AND s.original_ksef_number IS NOT NULL
         ORDER BY s.attempted_at DESC NULLS LAST, s.id
         LIMIT 1) m
      CROSS JOIN LATERAL (
        SELECT public.ksef_duplicate_decision_blocker(i.id, i.tenant_id) AS code
        OFFSET 0) b
     WHERE i.direction = 'outgoing'
       AND i.ksef_status = 'failed'
       AND i.last_error_code = 'KSEF_DUPLICATE_RECONCILE'
       AND (b.code IS NULL OR b.code = 'provenance-review');

  -- I9: failed / rejected z numerem KSeF — stan sprzeczny, nic automatycznie.
  RETURN QUERY
    SELECT 'I9'::text, i.id, i.tenant_id,
           jsonb_build_object('ksef_number', i.ksef_number)
      FROM public.invoices i
     WHERE i.direction = 'outgoing'
       AND i.ksef_status IN ('failed', 'rejected')
       AND i.ksef_number IS NOT NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.ksef_lifecycle_violations() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ksef_lifecycle_violations() TO service_role;
COMMENT ON FUNCTION public.ksef_lifecycle_violations() IS
  'Naruszenia inwariantów cyklu życia faktury I1–I5, I9 (docs/architecture/cykl-zycia-faktury-ksef.md) oraz: I3 — brak UPO tylko, gdy ksef_upo_expected (00155), bez faktur spoza KSeF (00221), od 24 h po przyjęciu (00225); I3W — ten sam brak UPO przed upływem 24 h (ostrzeżenie, 00225); I5 także faktflow-original bez oceny pliku albo z recheckNeeded (cron robi nową ocenę), bez faktur czekających na klienta i bez przeglądu pliku; I5D — faktura czeka na decyzję klienta przy nierozstrzygniętym 440 (00148; nie alarm krytyczny, w raporcie osobno); I5R — przegląd pliku z oznaczeniem FaktWay przez operatora (00156); I3K — faktura zapisana z KSeF decyzją bez sesji UPO albo bez daty nadania (00156). I6–I8 realizuje cron i indeks unikalny numeru.';

NOTIFY pgrst, 'reload schema';

COMMIT;
