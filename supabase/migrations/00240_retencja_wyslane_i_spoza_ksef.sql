-- 00240_retencja_wyslane_i_spoza_ksef.sql
-- KIEDY WGRAĆ: PRZED wdrożeniem (addytywna: dwa wiersze wyłączników domyślnie wyłączonych, poluzowanie strażnika tylko dla service_role po terminie i nowa funkcja tylko dla service_role; stary kod niczego z tego nie woła, a nowy kod stoi za wyłącznikami).
--
-- Plan kompletnej aplikacji, krok O3 (decyzje D42 i D60 w docs/koordynacja/DECYZJE-2026-11-25.md):
--
-- 1. D42, faktury wysłane do KSeF. Strażnik cyklu KSeF (guard_invoice_pending_content,
--    00119, 00132, 00224) odmawia DELETE faktury ze śladem wysyłki (submitted_to_ksef_at,
--    offline_idempotency_key) każdej roli, więc job `cron.retention-delete` nie mógł
--    usunąć żadnej faktury wysłanej do KSeF (FZ-016). Teraz service_role usuwa wiersz,
--    gdy `scheduled_deletion_at` już minął. Bez zmian zostaje: faktura w kolejce, w kolejce
--    offline i w wysyłce (queued, offline_queued, sending) nie znika żadnej roli; klient
--    (authenticated, anon) dalej nie usuwa niczego, co przeszło przez KSeF (poza wpisem
--    spoza KSeF, 00224); przed terminem service_role też nie usuwa. Ciało funkcji znak w
--    znak z 00224; jedyna zmiana to zmienna v_due i warunek w gałęzi DELETE.
--    Job usuwa takie faktury tylko przy włączonym wyłączniku retentionKsefInvoicesEnabled
--    (global_feature_flags, domyślnie false); sama baza go nie sprawdza, bo termin
--    `scheduled_deletion_at` ustawia tylko archiwizacja (service_role).
--
-- 2. D60, dokumenty spoza KSeF. Funkcja retention_delete_outside_ksef_documents(p_limit)
--    usuwa noty obciążeniowe i uznaniowe (accounting_notes), proformy i oferty (sales_quotes)
--    oraz potwierdzenia salda (balance_confirmations), gdy minął koniec dziesiątego roku po
--    roku wystawienia (rok daty dokumentu + 10 < bieżący rok w Polsce), po p_limit z każdego
--    rodzaju. Wpis audytu `retention.document_deleted` powstaje w tej samej transakcji co
--    usunięcie (ponowienie niczego nie dubluje: usunięty wiersz nie wróci na listę).
--    Maile wysyłki dokumentu znikają kaskadą. Funkcja jest za wyłącznikiem
--    retentionOutsideKsefDocsEnabled (global_feature_flags, domyślnie false) sprawdzanym w
--    bazie, wywołuje ją tylko service_role. Potwierdzenia salda chroni wyzwalacz 00218 (N1):
--    funkcja ustawia na czas usunięcia flagę sesji app.allow_balance_confirmation_delete
--    (set_config lokalnie w transakcji) i zdejmuje ją zaraz po usunięciu.
--    NIE obejmuje dokumentów KP i KW (cash_documents): raport kasowy liczy saldo od
--    otwarcia kasy po wszystkich dokumentach, więc usunięcie starych zmieniłoby saldo
--    (zapisane jako osobne ustalenie w opisie PR).
--
-- Wyjście przy odmowie (protokół, pkt 4): faktura w wysyłce zostaje, a job odracza ją o
-- 30 dni z wpisem retention.deletion_postponed; operator: runbook docs/runbooks/joby-pg-boss.md.
-- Wycofanie: DELETE FROM global_feature_flags dla obu wyłączników (albo zostawić false),
-- DROP FUNCTION public.retention_delete_outside_ksef_documents(integer) i przywrócenie
-- ciała guard_invoice_pending_content z 00224.

BEGIN;
SET LOCAL lock_timeout = '5s';

INSERT INTO public.global_feature_flags (flag, enabled, note)
VALUES
  (
    'retentionKsefInvoicesEnabled',
    false,
    'Retencja O3, D42: job usuwa po terminie także faktury wysłane do KSeF (migracja 00240). Średnia pewność, do potwierdzenia przez prawnika; działa tylko przy włączonym retentionEndOfYearEnabled (D40: koniec roku plus 10 lat i mail uprzedzający 90 dni), przy wyłączonym faktury wysłane zostają.'
  ),
  (
    'retentionOutsideKsefDocsEnabled',
    false,
    'Retencja O3, D60: job usuwa po 10 latach od końca roku wystawienia noty, proformy, oferty i potwierdzenia salda (migracja 00240). Średnia pewność, do potwierdzenia przez prawnika. NIE WŁĄCZAĆ, dopóki dla not, proform, ofert i potwierdzeń salda nie istnieje uprzedzenie 90 dni przed usunięciem: maile D40 (retentionEndOfYearEnabled) dotyczą tylko faktur, więc ten wyłącznik nie jest nimi osłonięty.'
  )
ON CONFLICT (flag) DO NOTHING;

CREATE OR REPLACE FUNCTION public.guard_invoice_pending_content()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_locked boolean;
  v_due boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user IN ('authenticated', 'anon') AND (
      NEW.ksef_status IS DISTINCT FROM 'draft'
      OR NEW.ksef_number IS NOT NULL
      OR NEW.ksef_environment IS NOT NULL
      OR NEW.ksef_accepted_at IS NOT NULL
      OR NEW.xml_storage_path IS NOT NULL
      OR NEW.offline_qr_offline IS NOT NULL
      OR NEW.offline_qr_certyfikat IS NOT NULL
      OR NEW.offline_idempotency_key IS NOT NULL
      OR NEW.submitted_to_ksef_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'Client invoice must start as a draft without KSeF delivery evidence'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    -- 00240 (D42): job retencji (service_role) usuwa fakturę po terminie
    -- `scheduled_deletion_at` także wtedy, gdy była wysłana do KSeF. Faktura w
    -- kolejce albo w wysyłce zostaje zablokowana każdej roli, a klient dalej nie usuwa
    -- niczego, co przeszło przez KSeF.
    v_due := current_user = 'service_role'
      AND OLD.scheduled_deletion_at IS NOT NULL
      AND OLD.scheduled_deletion_at < pg_catalog.now();
    v_locked := OLD.ksef_status IN ('queued', 'offline_queued', 'sending')
      OR (NOT v_due AND (OLD.offline_idempotency_key IS NOT NULL OR OLD.submitted_to_ksef_at IS NOT NULL))
      -- 00224: wpis spoza KSeF (00221) nie ma historii dostawy; klient usuwa go sam (D23).
      OR (current_user IN ('authenticated', 'anon') AND OLD.ksef_status = 'accepted'
          AND OLD.origin IS DISTINCT FROM 'outside_ksef');
    IF v_locked THEN
      RAISE EXCEPTION 'KSeF document cannot be deleted by this role'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- Incoming imports can be accepted without a local submission timestamp.
  -- Their trusted server-side enrichment remains possible; client edits do not.
  v_locked := OLD.ksef_status IN ('queued', 'offline_queued', 'sending')
    OR NEW.ksef_status IN ('queued', 'offline_queued', 'sending')
    OR OLD.offline_idempotency_key IS NOT NULL
    OR OLD.submitted_to_ksef_at IS NOT NULL
    OR (current_user IN ('authenticated', 'anon') AND
        (OLD.ksef_status = 'accepted' OR NEW.ksef_status = 'accepted'));
  IF v_locked AND ROW(
    NEW.tenant_id, NEW.direction, NEW.internal_number,
    NEW.invoice_type, NEW.invoice_kind, NEW.origin,
    NEW.issue_date, NEW.sale_date, NEW.seller_nip, NEW.buyer_nip,
    NEW.seller_data, NEW.buyer_data, NEW.payment_data,
    NEW.payment_due_date, NEW.currency, NEW.notes,
    NEW.net_total, NEW.vat_total, NEW.gross_total, NEW.fa3_data,
    NEW.is_b2c, NEW.buyer_id_type, NEW.buyer_pesel,
    NEW.buyer_id_number, NEW.parent_invoice_id,
    NEW.correction_reason, NEW.correction_type, NEW.advance_amount,
    NEW.advance_invoice_ids
  ) IS DISTINCT FROM ROW(
    OLD.tenant_id, OLD.direction, OLD.internal_number,
    OLD.invoice_type, OLD.invoice_kind, OLD.origin,
    OLD.issue_date, OLD.sale_date, OLD.seller_nip, OLD.buyer_nip,
    OLD.seller_data, OLD.buyer_data, OLD.payment_data,
    OLD.payment_due_date, OLD.currency, OLD.notes,
    OLD.net_total, OLD.vat_total, OLD.gross_total, OLD.fa3_data,
    OLD.is_b2c, OLD.buyer_id_type, OLD.buyer_pesel,
    OLD.buyer_id_number, OLD.parent_invoice_id,
    OLD.correction_reason, OLD.correction_type, OLD.advance_amount,
    OLD.advance_invoice_ids
  ) THEN
    RAISE EXCEPTION 'KSeF document content is immutable for this role'
      USING ERRCODE = '42501';
  END IF;

  -- 00132: stan dostawy zmienia wyłącznie serwer (RPC z 00131 i worker).
  -- Dawny wyjątek „klient: draft → queued” usunięty — kolejkowanie robi
  -- enqueue_ksef_send w transakcji ze zleceniem pg-boss.
  IF current_user IN ('authenticated', 'anon') AND (
    NEW.ksef_status IS DISTINCT FROM OLD.ksef_status
    OR NEW.ksef_number IS DISTINCT FROM OLD.ksef_number
    OR NEW.ksef_environment IS DISTINCT FROM OLD.ksef_environment
    OR NEW.ksef_accepted_at IS DISTINCT FROM OLD.ksef_accepted_at
    OR NEW.xml_storage_path IS DISTINCT FROM OLD.xml_storage_path
    OR NEW.offline_qr_offline IS DISTINCT FROM OLD.offline_qr_offline
    OR NEW.offline_qr_certyfikat IS DISTINCT FROM OLD.offline_qr_certyfikat
    OR NEW.offline_idempotency_key IS DISTINCT FROM OLD.offline_idempotency_key
    OR NEW.submitted_to_ksef_at IS DISTINCT FROM OLD.submitted_to_ksef_at
  ) THEN
    RAISE EXCEPTION 'KSeF delivery state is server-managed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_invoice_pending_content()
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.retention_delete_outside_ksef_documents(p_limit integer DEFAULT 200)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_year integer := EXTRACT(YEAR FROM (pg_catalog.now() AT TIME ZONE 'Europe/Warsaw'))::integer;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
  v_notes integer;
  v_quotes integer;
  v_balances integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.global_feature_flags AS g
     WHERE g.flag = 'retentionOutsideKsefDocsEnabled' AND g.enabled
  ) THEN
    RETURN jsonb_build_object('status', 'disabled');
  END IF;

  WITH d AS (
    DELETE FROM public.accounting_notes AS n
     WHERE n.id IN (
       SELECT x.id FROM public.accounting_notes AS x
        WHERE EXTRACT(YEAR FROM x.issue_date)::integer + 10 < v_year
        ORDER BY x.issue_date, x.id
        LIMIT v_limit)
    RETURNING n.tenant_id, n.id, n.number, n.kind, n.issue_date
  ), a AS (
    INSERT INTO public.audit_logs (tenant_id, action, entity_type, entity_id, metadata, user_agent)
    SELECT d.tenant_id, 'retention.document_deleted', 'accounting_note', d.id,
           jsonb_build_object('number', d.number, 'kind', d.kind, 'issueDate', d.issue_date,
                              'reason', '10 years from end of issue year expired (D60)', 'source', 'system'),
           'retention-job'
      FROM d
    RETURNING 1
  )
  SELECT count(*) INTO v_notes FROM a;

  WITH d AS (
    DELETE FROM public.sales_quotes AS q
     WHERE q.id IN (
       SELECT x.id FROM public.sales_quotes AS x
        WHERE EXTRACT(YEAR FROM x.issue_date)::integer + 10 < v_year
        ORDER BY x.issue_date, x.id
        LIMIT v_limit)
    RETURNING q.tenant_id, q.id, q.number, q.kind, q.issue_date
  ), a AS (
    INSERT INTO public.audit_logs (tenant_id, action, entity_type, entity_id, metadata, user_agent)
    SELECT d.tenant_id, 'retention.document_deleted', 'sales_quote', d.id,
           jsonb_build_object('number', d.number, 'kind', d.kind, 'issueDate', d.issue_date,
                              'reason', '10 years from end of issue year expired (D60)', 'source', 'system'),
           'retention-job'
      FROM d
    RETURNING 1
  )
  SELECT count(*) INTO v_quotes FROM a;

  -- Wyzwalacz 00218 (N1) odmawia każdego DELETE potwierdzenia salda bez tej flagi sesji.
  PERFORM pg_catalog.set_config('app.allow_balance_confirmation_delete', 'on', true);
  WITH d AS (
    DELETE FROM public.balance_confirmations AS b
     WHERE b.id IN (
       SELECT x.id FROM public.balance_confirmations AS x
        WHERE EXTRACT(YEAR FROM x.as_of)::integer + 10 < v_year
        ORDER BY x.as_of, x.id
        LIMIT v_limit)
    RETURNING b.tenant_id, b.id, b.number, b.as_of
  ), a AS (
    INSERT INTO public.audit_logs (tenant_id, action, entity_type, entity_id, metadata, user_agent)
    SELECT d.tenant_id, 'retention.document_deleted', 'balance_confirmation', d.id,
           jsonb_build_object('number', d.number, 'issueDate', d.as_of,
                              'reason', '10 years from end of issue year expired (D60)', 'source', 'system'),
           'retention-job'
      FROM d
    RETURNING 1
  )
  SELECT count(*) INTO v_balances FROM a;
  PERFORM pg_catalog.set_config('app.allow_balance_confirmation_delete', 'off', true);

  RETURN jsonb_build_object(
    'status', 'ok',
    'deleted', jsonb_build_object('accounting_notes', v_notes, 'sales_quotes', v_quotes, 'balance_confirmations', v_balances));
END;
$$;

REVOKE ALL ON FUNCTION public.retention_delete_outside_ksef_documents(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retention_delete_outside_ksef_documents(integer) TO service_role;

COMMENT ON FUNCTION public.retention_delete_outside_ksef_documents(integer) IS
  '00240 (O3, D60): usuwa noty, proformy, oferty i potwierdzenia salda po końcu dziesiątego roku po roku wystawienia; za wyłącznikiem retentionOutsideKsefDocsEnabled; wpis audytu w tej samej transakcji; tylko service_role.';

COMMIT;
