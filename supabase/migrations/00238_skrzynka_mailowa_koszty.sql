-- ═══════════════════════════════════════════════════════════════
-- 00238: skrzynka mailowa na koszty (plan kompletnej aplikacji,
-- docs/koordynacja/PLAN-KOMPLETNA-APLIKACJA.md, krok 3.8, część 2).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: trzy nowe tabele z RLS i jeden
-- wyzwalacz. Bez DROP, bez TRUNCATE, bez zmiany istniejących danych. Stara
-- wersja aplikacji tabel nie zna, a kod, który je czyta i zapisuje, stoi za
-- wyłącznikiem expenseMailboxEnabled (bez wiersza = wyłączony).
--
-- Skrzynka: adres koszty-<token>@<domena>. Obcy nadawca nie wprowadza
-- dokumentu do firmy: przechodzą tylko adresy z listy dozwolonych nadawców
-- (expense_inbox_allowed_senders), z potwierdzoną domeną (SPF/DKIM). Zapisy
-- skrzynek i dziennika robi wyłącznie serwer (service_role); członek firmy
-- czyta swoją skrzynkę i dziennik, a listą nadawców zarządza.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.expense_inbox_mailboxes (
  tenant_id UUID PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  owner_id UUID NOT NULL REFERENCES auth.users(id),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT expense_inbox_mailboxes_token_format CHECK (token ~ '^[a-hjkmnp-z2-9]{20}$')
);

CREATE TABLE IF NOT EXISTS public.expense_inbox_allowed_senders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT expense_inbox_allowed_senders_unique UNIQUE (tenant_id, email),
  CONSTRAINT expense_inbox_allowed_senders_email CHECK (
    email = lower(email) AND email ~ '^[^[:space:]@<>]+@[^[:space:]@<>]+\.[^[:space:]@<>]+$' AND length(email) <= 254
  )
);

CREATE TABLE IF NOT EXISTS public.expense_inbox_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  sender TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  attachments_done INT NOT NULL DEFAULT 0,
  accepted INT NOT NULL DEFAULT 0,
  skipped INT NOT NULL DEFAULT 0,
  lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT expense_inbox_messages_unique UNIQUE (tenant_id, message_id),
  CONSTRAINT expense_inbox_messages_status CHECK (status IN ('received', 'done', 'refused')),
  CONSTRAINT expense_inbox_messages_message_id_len CHECK (length(message_id) BETWEEN 1 AND 998)
);

CREATE INDEX IF NOT EXISTS idx_expense_inbox_messages_tenant
  ON public.expense_inbox_messages(tenant_id, created_at DESC);

ALTER TABLE public.expense_inbox_mailboxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expense_inbox_allowed_senders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expense_inbox_messages ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.expense_inbox_mailboxes FROM anon, authenticated;
REVOKE ALL ON public.expense_inbox_allowed_senders FROM anon, authenticated;
REVOKE ALL ON public.expense_inbox_messages FROM anon, authenticated;
GRANT SELECT ON public.expense_inbox_mailboxes TO authenticated;
GRANT SELECT ON public.expense_inbox_messages TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.expense_inbox_allowed_senders TO authenticated;

DROP POLICY IF EXISTS expense_inbox_mailboxes_select ON public.expense_inbox_mailboxes;
CREATE POLICY expense_inbox_mailboxes_select ON public.expense_inbox_mailboxes
  FOR SELECT TO authenticated
  USING (tenant_id = public.get_current_tenant_id());

DROP POLICY IF EXISTS expense_inbox_messages_select ON public.expense_inbox_messages;
CREATE POLICY expense_inbox_messages_select ON public.expense_inbox_messages
  FOR SELECT TO authenticated
  USING (tenant_id = public.get_current_tenant_id());

DROP POLICY IF EXISTS expense_inbox_allowed_senders_tenant ON public.expense_inbox_allowed_senders;
CREATE POLICY expense_inbox_allowed_senders_tenant ON public.expense_inbox_allowed_senders
  FOR ALL TO authenticated
  USING (tenant_id = public.get_current_tenant_id())
  WITH CHECK (tenant_id = public.get_current_tenant_id());

-- Najwyżej 50 dozwolonych nadawców na firmę: lista ma być krótka (dostawcy), a nie otwarta.
CREATE OR REPLACE FUNCTION public.expense_inbox_allowed_senders_cap()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF (SELECT count(*) FROM public.expense_inbox_allowed_senders WHERE tenant_id = NEW.tenant_id) >= 50 THEN
    RAISE EXCEPTION 'expense_inbox_allowed_senders: najwyżej 50 nadawców na firmę' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_expense_inbox_allowed_senders_cap ON public.expense_inbox_allowed_senders;
CREATE TRIGGER trg_expense_inbox_allowed_senders_cap
  BEFORE INSERT ON public.expense_inbox_allowed_senders
  FOR EACH ROW EXECUTE FUNCTION public.expense_inbox_allowed_senders_cap();

NOTIFY pgrst, 'reload schema';
