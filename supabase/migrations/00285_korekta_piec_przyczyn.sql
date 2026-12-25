-- ═══════════════════════════════════════════════════════════════
-- 00285: pięć przyczyn korekty i pytanie o korektę (Z-076; reguły R-0031-v5,
-- R-0075-v7 i R-0039-v4, art. 14 ust. 1m ustawy o PIT, decyzja D35)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Tylko dopuszcza nowe wartości: dwie przyczyny
-- w invoices.correction_cause i rodzaj pytania w odpowiedzi_ksiegowe. Stare
-- wiersze zostają bez zmian i spełniają nowe warunki. Stary kod nowych wartości
-- nie zapisuje. Bez tej migracji nie zapisze się ani nowa przyczyna, ani odpowiedź.
--
-- Odpowiedzi o korekty nikt jeszcze nie czyta: ani VAT, ani ewidencja, ani KPiR. Wszystkie
-- trzy zaczną razem, w części Z-076 z ewidencją, więc zapis niczego teraz nie zmienia
-- w kwotach. Księgowa odpowiada, bo tak mówi zadanie (kryterium o rolach), ze śladem w audycie.
--
-- Nowe przyczyny: bledny_nip (korekta do zera i nowa faktura) i cofniecie_korekty
-- (cofnięcie wcześniejszej błędnej korekty).
--
-- DROP CONSTRAINT tylko z ponownym ADD: lista z 00222 i 00260 plus nowe wartości.
-- Funkcja jest z 00260 i żadna migracja od 00261 do 00284 jej nie zmieniała (00265
-- i 00266 zmieniły same warunki CHECK). Dochodzą trzy rzeczy: rodzaj 'korekta' tylko
-- dla korekty sprzedaży, odpowiedź księgowej firmy na ten rodzaj i odmowa dla
-- rodzaju bez własnego CHECK. Rodzaje z 00265 i 00266 zapisują się jak dotąd
-- (tests/rls-odpowiedzi-ksiegowe.test.ts, tests/rls-odliczenie-vat.test.ts).
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_correction_cause_check,
  ADD CONSTRAINT invoices_correction_cause_check
  CHECK (correction_cause IS NULL
         OR correction_cause IN ('blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc', 'bledny_nip', 'cofniecie_korekty'));

COMMENT ON COLUMN public.invoices.correction_cause IS
  'Przyczyna korekty wybrana przy wystawieniu (D35, Z-076): ustala okres korekty w VAT, PIT i ryczałcie. Null: nieznana, moduł księgowości pyta o nią (odpowiedzi_ksiegowe, rodzaj korekta).';

ALTER TABLE public.odpowiedzi_ksiegowe
  DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_rodzaj_check,
  -- Pełna lista rodzajów zadań Z-016, Z-074, Z-075, Z-076, Z-077, Z-078 i Z-132, ta sama w każdej ich migracji: kolejność wgrania
  -- niczego wtedy nie skreśla. Rodzaju, którego kształtu nie pilnuje jeszcze żaden CHECK, funkcja niżej nie zapisze.
  ADD CONSTRAINT odpowiedzi_ksiegowe_rodzaj_check CHECK (rodzaj IN ('okres_uslugi', 'korekta', 'najem_warunki', 'najem_wlasnosc', 'najem_powiazanie',
    'vat_usluga', 'vat_zaplata', 'dubel_kosztu', 'odliczenie_otrzymanie', 'odliczenie_wplyw', 'noclegi')),
  -- Kształt odpowiedzi o korektę; które pola są potrzebne, sprawdza aplikacja (lib/ksiegowosc/korekty.ts). COALESCE, bo NULL przeszedłby przez CHECK.
  DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_korekta_check,
  ADD CONSTRAINT odpowiedzi_ksiegowe_korekta_check CHECK (rodzaj <> 'korekta' OR COALESCE(
    dotyczy = 'faktura'
    AND odpowiedz ->> 'okolicznosci' IN ('nie', 'tak', 'nie_wiem')
    AND (NOT odpowiedz ? 'omylka' OR odpowiedz ->> 'omylka' IN ('nie', 'tak', 'nie_wiem'))
    AND (NOT odpowiedz ? 'nowa' OR odpowiedz ->> 'nowa' IN ('nie', 'tak', 'nie_wiem'))
    AND odpowiedz ->> 'przyczyna' IN ('blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc', 'bledny_nip', 'cofniecie_korekty')
    AND odpowiedz - 'okolicznosci' - 'omylka' - 'nowa' - 'przyczyna' = '{}'::jsonb, false));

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
  -- O korektę odpowiada także księgowa firmy: tę rolę ma pracownik biura (00243).
  IF v_role IS NULL OR (v_role NOT IN ('owner', 'admin') AND NOT (v_role = 'accountant' AND p_rodzaj IS NOT DISTINCT FROM 'korekta')) THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'role');
  END IF;

  -- Rodzaj bez własnego CHECK kształtu to pytanie, którego jeszcze nie ma: wpis o dowolnej treści zatrzymałby później
  -- migrację, która ten CHECK dodaje. Migracja następnego zadania otwiera swój rodzaj samym CHECK, bez zmiany funkcji.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS c
     WHERE c.conrelid = 'public.odpowiedzi_ksiegowe'::regclass AND c.contype = 'c' AND c.conname <> 'odpowiedzi_ksiegowe_rodzaj_check'
       AND position(quote_literal(p_rodzaj) IN pg_catalog.pg_get_constraintdef(c.oid)) > 0) THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'kind');
  END IF;

  -- Dokument innej firmy wygląda jak brak dokumentu. Porównanie tekstem: zły identyfikator to też brak.
  IF (p_dotyczy = 'faktura' AND NOT EXISTS (
        SELECT 1 FROM public.invoices AS i WHERE i.tenant_id = v_tenant AND i.id::text = p_dotyczy_id AND i.direction = 'outgoing'))
     OR (p_rodzaj = 'okres_uslugi' AND p_dotyczy NOT IN ('faktura', 'szablon'))
     OR (p_rodzaj = 'korekta' AND (p_dotyczy <> 'faktura' OR NOT EXISTS (
        SELECT 1 FROM public.invoices AS i
         WHERE i.tenant_id = v_tenant AND i.id::text = p_dotyczy_id AND (i.invoice_kind = 'correction' OR i.invoice_type LIKE 'KOR%')))) THEN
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

NOTIFY pgrst, 'reload schema';
