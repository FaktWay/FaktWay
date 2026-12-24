-- ═══════════════════════════════════════════════════════════════
-- 00260: odpowiedzi klienta na pytania programu (Z-074, reguła R-0039-v4)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Nowa tabela, polityka RLS, funkcja zapisu i wyzwalacz;
-- bez DROP tabel i kolumn, bez zmiany istniejących danych. Bez tej migracji
-- nowy kod nie pokaże ewidencji ani KPiR (błąd odczytu zamiast kwoty).
--
-- Program pyta, gdy z dokumentów nie wynika miesiąc albo kwota. Pierwsze
-- pytanie (`okres_uslugi`): za jaki okres jest faktura albo faktury z szablonu
-- cyklicznego. Następne dochodzą jako wartość w CHECK rodzaju, bez nowej tabeli.
-- Treść odpowiedzi sprawdza aplikacja przy zapisie i przy odczycie
-- (lib/ksiegowosc/pytania.ts): zapis, którego nie zna, to brak odpowiedzi.
--
-- Czytają członkowie aktywnej firmy, zapis tylko przez funkcję: owner i admin.
-- Zmiana odpowiedzi i ślad w audit_logs (przed i po) są w jednej transakcji,
-- a ta sama odpowiedź drugi raz zwraca unchanged, bez śladu.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.odpowiedzi_ksiegowe (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  dotyczy TEXT NOT NULL CHECK (dotyczy IN ('faktura', 'szablon', 'nabywca', 'koszt', 'miesiac', 'firma')),
  -- UUID dokumentu, identyfikator nabywcy, miesiąc RRRR-MM albo rok przy całej firmie.
  dotyczy_id TEXT NOT NULL CHECK (char_length(dotyczy_id) BETWEEN 1 AND 64),
  rodzaj TEXT NOT NULL,
  odpowiedz JSONB NOT NULL,
  odpowiedzial UUID REFERENCES public.users(id) ON DELETE SET NULL,
  odpowiedziano_o TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT odpowiedzi_ksiegowe_rodzaj_check CHECK (rodzaj IN ('okres_uslugi')),
  CONSTRAINT odpowiedzi_ksiegowe_odpowiedz_check CHECK (jsonb_typeof(odpowiedz) = 'object' AND octet_length(odpowiedz::text) <= 2000),
  -- Kształt odpowiedzi o okres; zasady (kolejność dni, najwyżej rok) sprawdza aplikacja. COALESCE, bo NULL przeszedłby przez CHECK.
  CONSTRAINT odpowiedzi_ksiegowe_okres_check CHECK (rodzaj <> 'okres_uslugi' OR COALESCE(
    (odpowiedz ->> 'okres' IN ('wystawienia', 'poprzedni', 'nastepny', 'nie') AND odpowiedz - 'okres' = '{}'::jsonb)
    OR (odpowiedz ->> 'okres' = 'czeka' AND dotyczy = 'faktura')
    OR (odpowiedz ->> 'okres' = 'inny' AND dotyczy = 'faktura' AND odpowiedz - 'okres' - 'od' - 'do' = '{}'::jsonb
        AND odpowiedz ->> 'od' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND odpowiedz ->> 'do' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'), false)),
  -- Obsługuje też odczyt po firmie, więc osobnego indeksu nie ma.
  CONSTRAINT odpowiedzi_ksiegowe_jedna_unique UNIQUE (tenant_id, rodzaj, dotyczy, dotyczy_id)
);

COMMENT ON TABLE public.odpowiedzi_ksiegowe IS
  'Odpowiedzi klienta na pytania modułu księgowości (Z-074). Zapis tylko przez odpowiedz_ksiegowa_zapisz, z audytem.';

ALTER TABLE public.odpowiedzi_ksiegowe ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "odpowiedzi_ksiegowe_select_own_tenant" ON public.odpowiedzi_ksiegowe;
CREATE POLICY "odpowiedzi_ksiegowe_select_own_tenant"
  ON public.odpowiedzi_ksiegowe
  FOR SELECT
  TO authenticated
  USING (tenant_id = public.get_current_tenant_id());

REVOKE ALL ON public.odpowiedzi_ksiegowe FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.odpowiedzi_ksiegowe TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.odpowiedzi_ksiegowe TO service_role;

-- Zwraca status: saved, unchanged albo refused z kodem.
CREATE OR REPLACE FUNCTION public.odpowiedz_ksiegowa_zapisz(
  p_firma UUID,
  p_rodzaj TEXT,
  p_dotyczy TEXT,
  p_dotyczy_id TEXT,
  p_odpowiedz JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_tenant UUID := public.get_current_tenant_id();
  v_role TEXT;
  v_id UUID;
  v_przed JSONB;
BEGIN
  IF v_user IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'Answering requires a session and an active organization' USING ERRCODE = '42501';
  END IF;
  IF p_firma IS DISTINCT FROM v_tenant THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'tenant');
  END IF;
  SELECT m.role INTO v_role
    FROM public.memberships AS m
   WHERE m.organization_id = v_tenant
     AND m.user_id = v_user
     AND m.status = 'active';
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'role');
  END IF;

  -- Dokument innej firmy wygląda jak brak dokumentu. Porównanie tekstem: zły identyfikator to też brak.
  IF (p_dotyczy = 'faktura' AND NOT EXISTS (
        SELECT 1 FROM public.invoices AS i WHERE i.tenant_id = v_tenant AND i.id::text = p_dotyczy_id AND i.direction = 'outgoing'))
     OR (p_rodzaj = 'okres_uslugi' AND p_dotyczy NOT IN ('faktura', 'szablon')) THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'not_found');
  END IF;
  -- Blokada do końca transakcji: usunięcie szablonu w tej chwili przeniosłoby na faktury starą odpowiedź.
  IF p_dotyczy = 'szablon' THEN
    PERFORM 1 FROM public.recurring_invoices AS r WHERE r.tenant_id = v_tenant AND r.id::text = p_dotyczy_id FOR KEY SHARE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'not_found');
    END IF;
  END IF;

  -- Znacznik 'czeka' wpisuje tylko wyzwalacz, a okres ma po kolei dni i najwyżej rok
  -- (odejmowanie roku, bo od 29 lutego do 28 lutego to pełny rok, jak w pytania.ts). Resztę zasad (okno miesięcy) sprawdza
  -- API przed wywołaniem, a program jeszcze raz przy odczycie. Brak dat zatrzymuje CHECK.
  IF p_rodzaj = 'okres_uslugi' AND (
       p_odpowiedz ->> 'okres' = 'czeka'
       OR (p_odpowiedz ->> 'okres' = 'inny' AND (
             (p_odpowiedz ->> 'do')::date < (p_odpowiedz ->> 'od')::date
             OR (p_odpowiedz ->> 'do')::date - INTERVAL '1 year' >= (p_odpowiedz ->> 'od')::date))) THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'answer');
  END IF;

  -- Najpierw nowy wiersz, a przy istniejącym blokada: dwa zapisy naraz ustawiają się w kolejce i każdy zna poprzednią odpowiedź.
  INSERT INTO public.odpowiedzi_ksiegowe AS o (tenant_id, rodzaj, dotyczy, dotyczy_id, odpowiedz, odpowiedzial)
  VALUES (v_tenant, p_rodzaj, p_dotyczy, p_dotyczy_id, p_odpowiedz, v_user)
  ON CONFLICT ON CONSTRAINT odpowiedzi_ksiegowe_jedna_unique DO NOTHING
  RETURNING o.id INTO v_id;
  IF v_id IS NULL THEN
    SELECT o.id, o.odpowiedz INTO v_id, v_przed
      FROM public.odpowiedzi_ksiegowe AS o
     WHERE o.tenant_id = v_tenant AND o.rodzaj = p_rodzaj AND o.dotyczy = p_dotyczy AND o.dotyczy_id = p_dotyczy_id
       FOR UPDATE;
    IF v_przed = p_odpowiedz THEN
      RETURN jsonb_build_object('status', 'unchanged');
    END IF;
    UPDATE public.odpowiedzi_ksiegowe AS o
       SET odpowiedz = p_odpowiedz, odpowiedzial = v_user, odpowiedziano_o = now()
     WHERE o.id = v_id;
  END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_tenant, v_user, 'ledger_answer.saved', 'ledger_answer', v_id,
    jsonb_build_object('role', v_role, 'rodzaj', p_rodzaj, 'dotyczy', p_dotyczy, 'dotyczyId', p_dotyczy_id, 'przed', v_przed, 'po', p_odpowiedz)
  );
  RETURN jsonb_build_object('status', 'saved');
END;
$$;

REVOKE ALL ON FUNCTION public.odpowiedz_ksiegowa_zapisz(UUID, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.odpowiedz_ksiegowa_zapisz(UUID, TEXT, TEXT, TEXT, JSONB) TO authenticated;

-- Faktura traci związek z szablonem, gdy klient usuwa szablon albo wskazuje inną
-- fakturę-wzór. Dwa skutki, oba ze śladem w audycie i z tym, kto zmienił szablon:
--   1. po usunięciu odpowiedź szablonu przechodzi na miesięczne faktury z niego
--      wystawione (bez tego każda pytałaby od nowa); autorem zostaje osoba,
--      która odpowiedziała. Kwartalna i roczna ma zawsze własną odpowiedź;
--   2. faktura-wzór bez odpowiedzi dostaje znacznik 'czeka': program wiedział, że
--      jest cykliczna, więc pyta dalej, zamiast po cichu wrócić do miesiąca z dat.
CREATE OR REPLACE FUNCTION public.odpowiedzi_ksiegowe_z_szablonu()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Usuwana jest cała firma: odpowiedzi znikają razem z nią, a nowy wiersz złamałby klucz obcy.
  IF EXISTS (SELECT 1 FROM public.tenants AS t WHERE t.id = OLD.tenant_id) THEN
    WITH kopie AS (
      INSERT INTO public.odpowiedzi_ksiegowe AS n (tenant_id, rodzaj, dotyczy, dotyczy_id, odpowiedz, odpowiedzial, odpowiedziano_o)
      SELECT o.tenant_id, o.rodzaj, 'faktura', i.id::text, o.odpowiedz, o.odpowiedzial, o.odpowiedziano_o
        FROM public.odpowiedzi_ksiegowe AS o
        JOIN public.invoices AS i ON i.tenant_id = o.tenant_id
       WHERE TG_OP = 'DELETE'
         AND o.tenant_id = OLD.tenant_id AND o.rodzaj = 'okres_uslugi' AND o.dotyczy = 'szablon' AND o.dotyczy_id = OLD.id::text
         AND i.recurring_invoice_id = OLD.id AND i.recurring_period ~ '^[0-9]{4}-[0-9]{2}$'
      UNION ALL
      -- Wzór, który sam powstał z szablonu, ma zapisany okres i pyta bez znacznika.
      SELECT i.tenant_id, 'okres_uslugi', 'faktura', i.id::text, '{"okres": "czeka"}'::jsonb, NULL, now()
        FROM public.invoices AS i
       WHERE i.tenant_id = OLD.tenant_id AND i.id = OLD.template_invoice_id AND i.recurring_period IS NULL
      ON CONFLICT ON CONSTRAINT odpowiedzi_ksiegowe_jedna_unique DO NOTHING
      RETURNING n.id, n.rodzaj, n.dotyczy, n.dotyczy_id, n.odpowiedz
    )
    INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
    SELECT OLD.tenant_id, auth.uid(), 'ledger_answer.saved', 'ledger_answer', k.id,
           jsonb_build_object('zrodlo', CASE WHEN k.odpowiedz ->> 'okres' = 'czeka' THEN 'dawny_wzor' ELSE 'kopia_z_szablonu' END,
                              'szablonId', OLD.id, 'rodzaj', k.rodzaj, 'dotyczy', k.dotyczy, 'dotyczyId', k.dotyczy_id, 'przed', NULL, 'po', k.odpowiedz)
      FROM kopie AS k;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

REVOKE ALL ON FUNCTION public.odpowiedzi_ksiegowe_z_szablonu() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS odpowiedzi_ksiegowe_przy_usunieciu_szablonu ON public.recurring_invoices;
CREATE TRIGGER odpowiedzi_ksiegowe_przy_usunieciu_szablonu
  BEFORE DELETE ON public.recurring_invoices
  FOR EACH ROW EXECUTE FUNCTION public.odpowiedzi_ksiegowe_z_szablonu();

DROP TRIGGER IF EXISTS odpowiedzi_ksiegowe_przy_zmianie_wzoru ON public.recurring_invoices;
CREATE TRIGGER odpowiedzi_ksiegowe_przy_zmianie_wzoru
  BEFORE UPDATE OF template_invoice_id ON public.recurring_invoices
  FOR EACH ROW WHEN (OLD.template_invoice_id IS DISTINCT FROM NEW.template_invoice_id)
  EXECUTE FUNCTION public.odpowiedzi_ksiegowe_z_szablonu();

NOTIFY pgrst, 'reload schema';
