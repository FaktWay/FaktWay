-- ═══════════════════════════════════════════════════════════════
-- 00269: odpowiedź klienta, czy dwa koszty to ten sam dokument (Z-077, R-0029-v4, R-0070-v4)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Nowy rodzaj odpowiedzi w tabeli z 00260 i jedna funkcja;
-- bez DROP tabel i kolumn, bez zmiany istniejących danych. Bez tej migracji nowy kod
-- pokaże pytanie, ale zapis odpowiedzi skończy się błędem do ponowienia; „Uwzględnij
-- w KPiR” przy koszcie działa niezależnie od niej.
--
-- `dotyczy_id` pary: oba UUID kosztów bez kresek, mniejszy pierwszy (64 znaki).
-- „Ten sam dokument” wyłącza jeden koszt z KPiR w tej samej transakcji co zapis odpowiedzi
-- i audyt. Kosztu z KSeF ta funkcja nigdy nie wyłącza. Czy para jest podejrzana, sprawdza
-- aplikacja przed zapisem i przy każdym odczycie (lib/expenses/jeden-koszt-dokumentu.ts);
-- odpowiedź przy pewnym dublu niczego tam nie zmienia (R-0071-v4).
-- ═══════════════════════════════════════════════════════════════

-- Lista wszystkich rodzajów z zadań Z-016, Z-075 do Z-078 i Z-132 (noclegi), w każdej z tych migracji ta sama: inaczej
-- ostatnia wgrana skreśliłaby rodzaje poprzednich. Kształt odpowiedzi pilnuje osobny CHECK rodzaju, dodawany
-- NOT VALID: nowe wiersze sprawdza od razu, a wiersz zapisany wcześniej przez funkcję z 00260 (nie zna
-- rodzajów) nie zatrzyma nocnych migracji. Zapis w złym kształcie program czyta jak brak odpowiedzi.
-- Samą listę rodzajów można sprawdzić od razu: jest nadzbiorem list z 00260, 00265 i 00266, więc nie ma wiersza,
-- którego by nie przyjęła. Pilnuje tego tests/unit/odpowiedzi-rodzaje-migracje.test.ts.
ALTER TABLE public.odpowiedzi_ksiegowe DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_rodzaj_check;
ALTER TABLE public.odpowiedzi_ksiegowe ADD CONSTRAINT odpowiedzi_ksiegowe_rodzaj_check
  CHECK (rodzaj IN ('okres_uslugi', 'korekta', 'najem_warunki', 'najem_wlasnosc', 'najem_powiazanie',
    'vat_usluga', 'vat_zaplata', 'dubel_kosztu', 'odliczenie_otrzymanie', 'odliczenie_wplyw', 'noclegi'));

ALTER TABLE public.odpowiedzi_ksiegowe DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_dubel_check;
ALTER TABLE public.odpowiedzi_ksiegowe ADD CONSTRAINT odpowiedzi_ksiegowe_dubel_check
  CHECK (rodzaj <> 'dubel_kosztu' OR COALESCE(
    dotyczy = 'koszt' AND dotyczy_id ~ '^[0-9a-f]{64}$' AND odpowiedz - 'dokument' - 'wylacz' = '{}'::jsonb
    AND ((odpowiedz ->> 'dokument' = 'rozne' AND NOT odpowiedz ? 'wylacz')
         OR (odpowiedz ->> 'dokument' IN ('ten_sam', 'ten_sam_wyzsza')
             AND odpowiedz ->> 'wylacz' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
             AND replace(odpowiedz ->> 'wylacz', '-', '') IN (left(dotyczy_id, 32), right(dotyczy_id, 32)))), false)) NOT VALID;

-- Odpowiedź o parze zapisuje tylko `dubel_kosztu_zapisz` (i skrypt operatora z tymi samymi sprawdzeniami). Ogólna
-- `odpowiedz_ksiegowa_zapisz` z 00260 nie sprawdza kosztów pary, a „dwa różne dokumenty” zdejmuje podejrzenie, więc
-- zapis bez znacznika tej transakcji się wycofuje. Klient nie ustawi znacznika: PostgREST daje mu tylko funkcje
-- z `public`, a do tabeli ma sam odczyt. Wyzwalacz zamiast zmiany funkcji z 00260, bo zmienia ją też Z-076. AFTER:
-- najpierw CHECK. Usunięcie osoby (`odpowiedzial` na NULL) nie jest nową odpowiedzią i przechodzi.
CREATE OR REPLACE FUNCTION public.dubel_kosztu_tylko_z_funkcji()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_setting('faktway.dubel_kosztu', true) IS DISTINCT FROM NEW.dotyczy_id THEN
    RAISE EXCEPTION 'dubel_kosztu is written only by dubel_kosztu_zapisz' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.dubel_kosztu_tylko_z_funkcji() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS odpowiedzi_ksiegowe_dubel_tylko_z_funkcji ON public.odpowiedzi_ksiegowe;
CREATE TRIGGER odpowiedzi_ksiegowe_dubel_tylko_z_funkcji
  AFTER INSERT OR UPDATE OF tenant_id, rodzaj, dotyczy, dotyczy_id, odpowiedz ON public.odpowiedzi_ksiegowe
  FOR EACH ROW WHEN (NEW.rodzaj = 'dubel_kosztu')
  EXECUTE FUNCTION public.dubel_kosztu_tylko_z_funkcji();

-- Zwraca status: saved, unchanged albo refused z kodem (tenant, role, answer, changed).
-- `p_brutto_zostaje` i `p_brutto_wylaczany`: kwoty brutto w groszach, które klient widział w pytaniu. Przy „ten sam
-- dokument” obie są wymagane i obie muszą zgadzać się z bazą, inaczej odmowa `changed` i świeże pytanie.
CREATE OR REPLACE FUNCTION public.dubel_kosztu_zapisz(
  p_firma UUID,
  p_koszt_a UUID,
  p_koszt_b UUID,
  p_dokument TEXT,
  p_wylacz UUID DEFAULT NULL,
  p_brutto_zostaje BIGINT DEFAULT NULL,
  p_brutto_wylaczany BIGINT DEFAULT NULL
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
  v_klucz TEXT := replace(LEAST(p_koszt_a, p_koszt_b)::text || GREATEST(p_koszt_a, p_koszt_b)::text, '-', '');
  v_odpowiedz JSONB := jsonb_strip_nulls(jsonb_build_object('dokument', p_dokument, 'wylacz', p_wylacz));
  v_wylaczany public.expenses%ROWTYPE;
  v_drugi public.expenses%ROWTYPE;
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
   WHERE m.organization_id = v_tenant AND m.user_id = v_user AND m.status = 'active';
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'role');
  END IF;
  IF p_koszt_a IS NULL OR p_koszt_b IS NULL OR p_koszt_a = p_koszt_b OR COALESCE(NOT (
       (p_dokument = 'rozne' AND p_wylacz IS NULL)
       OR (p_dokument IN ('ten_sam', 'ten_sam_wyzsza') AND p_wylacz IN (p_koszt_a, p_koszt_b)
           AND p_brutto_zostaje IS NOT NULL AND p_brutto_wylaczany IS NOT NULL)), true) THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'answer');
  END IF;

  -- Oba koszty tej firmy, oba dziś w KPiR. Blokada w stałej kolejności: dwie odpowiedzi naraz ustawiają się po sobie.
  PERFORM 1 FROM public.expenses AS e
    WHERE e.tenant_id = v_tenant AND e.id IN (p_koszt_a, p_koszt_b) AND e.is_deductible
    ORDER BY e.id FOR UPDATE;
  SELECT e.* INTO v_wylaczany FROM public.expenses AS e
   WHERE e.tenant_id = v_tenant AND e.is_deductible AND e.id = COALESCE(p_wylacz, p_koszt_a);
  SELECT e.* INTO v_drugi FROM public.expenses AS e
   WHERE e.tenant_id = v_tenant AND e.is_deductible AND e.id IN (p_koszt_a, p_koszt_b) AND e.id <> COALESCE(p_wylacz, p_koszt_a);
  IF v_wylaczany.id IS NULL OR v_drugi.id IS NULL THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'changed');
  END IF;

  IF p_wylacz IS NOT NULL THEN
    -- Koszt z KSeF zostaje zawsze.
    IF v_wylaczany.source = 'ksef_inbox' OR v_wylaczany.ksef_invoice_id IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'answer');
    END IF;
    -- Klient potwierdził konkretne kwoty, a wiersze są już zablokowane: każda inna kwota to odmowa.
    IF round(COALESCE(v_drugi.gross_amount, 0) * 100) IS DISTINCT FROM p_brutto_zostaje
       OR round(COALESCE(v_wylaczany.gross_amount, 0) * 100) IS DISTINCT FROM p_brutto_wylaczany THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'changed');
    END IF;
    -- Bez kosztu z KSeF „ten sam dokument” zostawia niższą kwotę, a wyższą tylko potwierdzoną.
    IF v_drugi.source IS DISTINCT FROM 'ksef_inbox' AND v_drugi.ksef_invoice_id IS NULL
       AND ((p_dokument = 'ten_sam' AND v_wylaczany.gross_amount < v_drugi.gross_amount)
            OR (p_dokument = 'ten_sam_wyzsza' AND v_wylaczany.gross_amount >= v_drugi.gross_amount)
            -- Równe brutto: zostaje niższy VAT do odliczenia, jak w `kolejnosc` (jeden-koszt-dokumentu.ts).
            OR (v_wylaczany.gross_amount = v_drugi.gross_amount
                AND COALESCE(v_wylaczany.vat_deductible_amount, 0) < COALESCE(v_drugi.vat_deductible_amount, 0))) THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'changed');
    END IF;
    -- To samo „Uwzględnij w KPiR”, które przy koszcie spoza KSeF zmienia zwykły formularz: tam każda osoba z firmy robi
    -- UPDATE przez RLS (00034), bez blokady okresu i bez różnicy przy firmie z biurem, więc nie ma tu czego ominąć. Ta
    -- droga jest węższa (właściciel i administrator) i zostawia ślad. Złożony okres zatrzymuje tylko automat z 00215,
    -- a nie decyzję klienta (`decide_ksef_expense_copy`). Wyzwalacze tabeli działają też tutaj.
    UPDATE public.expenses AS e SET is_deductible = false WHERE e.id = p_wylacz AND e.tenant_id = v_tenant;
    INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
    VALUES (
      v_tenant, v_user, 'expense.excluded_as_duplicate', 'expense', p_wylacz,
      jsonb_build_object('role', v_role, 'zostaje', v_drugi.id, 'dokument', p_dokument,
                         'przed', jsonb_build_object('is_deductible', true), 'po', jsonb_build_object('is_deductible', false))
    );
  END IF;

  SELECT o.odpowiedz INTO v_przed
    FROM public.odpowiedzi_ksiegowe AS o
   WHERE o.tenant_id = v_tenant AND o.rodzaj = 'dubel_kosztu' AND o.dotyczy = 'koszt' AND o.dotyczy_id = v_klucz
     FOR UPDATE;
  -- Powtórzone „ten sam dokument” dotyczy kosztu, który klient włączył z powrotem, więc zostawia nowy ślad.
  IF v_przed = v_odpowiedz AND p_wylacz IS NULL THEN
    RETURN jsonb_build_object('status', 'unchanged');
  END IF;
  PERFORM set_config('faktway.dubel_kosztu', v_klucz, true);
  INSERT INTO public.odpowiedzi_ksiegowe AS o (tenant_id, rodzaj, dotyczy, dotyczy_id, odpowiedz, odpowiedzial)
  VALUES (v_tenant, 'dubel_kosztu', 'koszt', v_klucz, v_odpowiedz, v_user)
  ON CONFLICT ON CONSTRAINT odpowiedzi_ksiegowe_jedna_unique
  DO UPDATE SET odpowiedz = EXCLUDED.odpowiedz, odpowiedzial = EXCLUDED.odpowiedzial, odpowiedziano_o = now()
  RETURNING o.id INTO v_id;
  PERFORM set_config('faktway.dubel_kosztu', '', true);

  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_tenant, v_user, 'ledger_answer.saved', 'ledger_answer', v_id,
    jsonb_build_object('role', v_role, 'rodzaj', 'dubel_kosztu', 'dotyczy', 'koszt', 'dotyczyId', v_klucz, 'przed', v_przed, 'po', v_odpowiedz)
  );
  RETURN jsonb_build_object('status', 'saved');
END;
$$;

REVOKE ALL ON FUNCTION public.dubel_kosztu_zapisz(UUID, UUID, UUID, TEXT, UUID, BIGINT, BIGINT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.dubel_kosztu_zapisz(UUID, UUID, UUID, TEXT, UUID, BIGINT, BIGINT) TO authenticated;

NOTIFY pgrst, 'reload schema';
