-- ═══════════════════════════════════════════════════════════════
-- 00256: ten sam wpływ z dwóch formatów wyciągu wchodzi raz, a dwa różne wchodzą oba (zadanie Z-104).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00189 i 00196. Addytywna: nowa treść jednej funkcji
-- `import_bank_operations` z tą samą sygnaturą, tymi samymi kontrolami i prawami. Bez tabel,
-- kolumn i zmiany wierszy. Stara wersja aplikacji nie wysyła `sender_key`, więc dla niej
-- funkcja działa jak w 00189.
--
-- Dotąd duplikat poznawał sam klucz (`transaction_id`). Rachunek nadawcy zapisany w CAMT.053
-- odwołaniem do znaku (`PL27…&#13;`) dawał klucz bez rachunku, więc ten sam wpływ z MT940 albo
-- CSV wchodził drugi raz, a inny wpływ bez rachunku nadawcy na tę samą kwotę i dzień znikał.
-- Teraz aplikacja podaje przy wpływie oba klucze (`lib/import/bank/klucz.ts`): `sender_key`
-- z nadawcą, pod którym wpływ się zapisuje, i `key` w dawnym zapisie, po którym baza poznaje
-- wiersze sprzed zmiany. Dawny wiersz to ten sam wpływ tylko wtedy, gdy nadawca jest ten sam.
-- Przelewy podatkowe (`tax_kind`) i zapłaty kosztów (00196) działają bez zmian.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.import_bank_operations(p_file_format text, p_operations jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid;
  -- Dzień w Polsce, nie w strefie serwera.
  v_today date := (now() AT TIME ZONE 'Europe/Warsaw')::date;
  v_batch uuid := gen_random_uuid();
  v_total integer;
  v_inserted integer := 0;
  v_tax_inserted integer := 0;
  v_index integer := 0;
  v_op jsonb;
  v_day date;
  v_kind text;
  v_amount numeric;
  v_account text;
  v_nip text := '';
  -- Wpływy z pliku i wiersze z bazy, z którymi mogą się zrównać (niżej, „Ten sam wpływ”).
  v_wpisy jsonb;
  v_etap integer;
  v_nowe_op bigint[];
  v_nowe_wiersze bigint[];
  v_znane_op bigint[] := '{}';
  v_zajete_wiersze bigint[] := '{}';
  v_para record;
  v_polaczono boolean;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Bank import requires a session' USING ERRCODE = '42501';
  END IF;
  v_tenant_id := public.get_current_tenant_id();
  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'No active organization' USING ERRCODE = '42501';
  END IF;
  IF NOT (public.has_org_role(v_tenant_id, 'owner')
          OR public.has_org_role(v_tenant_id, 'admin')
          OR public.has_org_role(v_tenant_id, 'member')) THEN
    RAISE EXCEPTION 'Insufficient role to import bank statement' USING ERRCODE = '42501';
  END IF;
  IF p_file_format IS NULL OR p_file_format NOT IN ('mt940', 'camt053', 'csv_pko_elixir')
     OR p_operations IS NULL OR jsonb_typeof(p_operations) <> 'array' THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'invalid_request');
  END IF;
  v_total := jsonb_array_length(p_operations);
  IF v_total = 0 THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'no_operations');
  END IF;
  -- Ta sama granica co MAX_BANK_OPERATIONS w `lib/import/bank/ekran.ts`.
  IF v_total > 2000 THEN
    RETURN jsonb_build_object('status', 'refused', 'code', 'too_many');
  END IF;

  -- Przelewy podatkowe tylko przy włączonym module dla firmy; NIP do porównania z mikrorachunkiem.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_operations) AS e(o) WHERE NULLIF(o ->> 'tax_kind', '') IS NOT NULL) THEN
    IF NOT EXISTS (SELECT 1 FROM public.tenant_feature_flags AS f WHERE f.tenant_id = v_tenant_id AND f.ksiegowosc_enabled)
       OR EXISTS (SELECT 1 FROM public.global_feature_flags AS g WHERE g.flag = 'killKsiegowosc' AND g.enabled) THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'tax_module_disabled');
    END IF;
    SELECT regexp_replace(COALESCE(t.nip, ''), '[^0-9]', '', 'g') INTO v_nip FROM public.tenants AS t WHERE t.id = v_tenant_id;
    v_nip := COALESCE(v_nip, '');
  END IF;

  -- Najpierw cała paczka: jedna zła operacja to odmowa bez zapisu (plik w całości albo wcale).
  FOR v_op IN SELECT value FROM jsonb_array_elements(p_operations) LOOP
    IF jsonb_typeof(v_op) <> 'object'
       OR NOT (COALESCE(v_op ->> 'key', '') ~ '^v1:[0-9a-f]{64}$')
       -- Klucz nadawcy ma tylko wpływ i tylko z aplikacji od Z-104.
       OR NOT (COALESCE(v_op ->> 'sender_key', v_op ->> 'key') ~ '^v1:[0-9a-f]{64}$')
       OR NOT (COALESCE(v_op ->> 'account', '') ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{8,30}$')
       -- Grosze: NUMERIC(15,2) zaokrągliłby 10,005 po cichu. Minus tylko przy przelewie podatkowym (niżej).
       OR NOT (COALESCE(v_op ->> 'amount', '') ~ '^-?[0-9]{1,13}(\.[0-9]{1,2})?$')
       OR NOT (COALESCE(v_op ->> 'booking_date', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
       OR COALESCE(v_op ->> 'currency', '') <> 'PLN'
       OR char_length(COALESCE(v_op ->> 'title', '')) > 1000
       OR char_length(COALESCE(v_op ->> 'counterparty_name', '')) > 500
       OR char_length(COALESCE(v_op ->> 'counterparty_account', '')) > 64
       OR char_length(COALESCE(v_op ->> 'reference', '')) > 100 THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'invalid_operation', 'index', v_index);
    END IF;
    BEGIN
      v_day := (v_op ->> 'booking_date')::date;
    EXCEPTION WHEN others THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'invalid_operation', 'index', v_index);
    END;
    v_kind := NULLIF(v_op ->> 'tax_kind', '');
    v_amount := (v_op ->> 'amount')::numeric;
    -- Wpływ bez rodzaju; wypływ tylko jako przelew do ZUS albo urzędu. Dzień nie z przyszłości
    -- (dzień zapasu na strefę banku) i nie sprzed 2000 r.
    IF (v_kind IS NULL AND v_amount <= 0)
       OR (v_kind IS NOT NULL AND (v_kind NOT IN ('zus', 'us') OR v_amount >= 0))
       OR v_day < DATE '2000-01-01' OR v_day > v_today + 1 THEN
      RETURN jsonb_build_object('status', 'refused', 'code', 'invalid_operation', 'index', v_index);
    END IF;
    IF v_kind IS NOT NULL THEN
      v_account := upper(regexp_replace(COALESCE(v_op ->> 'counterparty_account', ''), '\s', '', 'g'));
      IF NOT (v_account ~ '^PL[0-9]{26}$')
         OR (v_kind = 'zus' AND NOT EXISTS (
               SELECT 1 FROM public.tax_profiles AS p
                WHERE p.tenant_id = v_tenant_id AND p.nrs_zus = substr(v_account, 3)))
         OR (v_kind = 'us' AND NOT (v_nip ~ '^[0-9]{10}$' AND substr(v_account, 5) = '101000712222' || v_nip || '00')) THEN
        RETURN jsonb_build_object('status', 'refused', 'code', 'tax_account', 'index', v_index);
      END IF;
    END IF;
    v_index := v_index + 1;
  END LOOP;

  -- Ten sam wpływ (Z-104): porównanie z wierszami firmy z tego samego rachunku, dnia i na tę samą kwotę.
  -- Jeden wiersz z bazy zrównuje się najwyżej z jednym wpływem z pliku, więc drugi taki sam przelew wchodzi.
  -- Najpierw najpewniejszy dowód; w każdym etapie równa `klasa` to ten sam wpływ:
  --   1. klucz nadawcy: ten sam rachunek, a bez rachunku ta sama nazwa (`senderKeys` w lib/import/bank/klucz.ts);
  --   2. ten sam rachunek nadawcy pod innym kluczem (wiersz z CAMT.053 zapisany przed Z-104);
  --   3. obie strony bez rachunku nadawcy, ta sama nazwa albo obie bez nazwy;
  --   4. wiersz bez danych nadawcy (pominięty przez klienta albo bez nazwy): zostaje tylko dawny klucz.
  --      Wpływ z rachunkiem miał go wyłącznie z CAMT.053, więc wiersz z innego pliku to ktoś inny;
  --   5. rachunek podaje tylko jedna strona, ta sama nazwa;
  --   6. dwa różne formaty, rachunek najwyżej po jednej stronie, jedna nazwa jest początkiem drugiej: CSV dopisuje
  --      do nazwy adres, a MT940 ją ucina;
  --   7. dwa różne formaty, obie strony bez rachunku, nazwa inna: każdy zapisuje ją po swojemu (jak przed Z-104).
  --      W tym samym formacie inna nazwa to inny wpływ.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_operations) AS e(o) WHERE o ->> 'sender_key' IS NOT NULL AND NULLIF(o ->> 'tax_kind', '') IS NULL) THEN
    -- Dwa pliki naraz: drugi czeka i widzi wiersze pierwszego.
    PERFORM pg_advisory_xact_lock(hashtextextended('bank_import:' || v_tenant_id::text, 0));

    WITH wplywy AS (
      SELECT e.nr, o ->> 'sender_key' AS klucz, o ->> 'key' AS klucz_dawny, o ->> 'account' AS konto, (o ->> 'booking_date')::date AS dzien,
             (o ->> 'amount')::numeric(15, 2) AS kwota, o ->> 'counterparty_account' AS rachunek, o ->> 'counterparty_name' AS nazwa
        FROM jsonb_array_elements(p_operations) WITH ORDINALITY AS e(o, nr)
       WHERE o ->> 'sender_key' IS NOT NULL AND NULLIF(o ->> 'tax_kind', '') IS NULL
    ), wiersze AS (
      SELECT row_number() OVER (ORDER BY p.imported_at, p.id) AS nr, p.*
        FROM public.payment_imports AS p
       WHERE p.tenant_id = v_tenant_id AND p.provider = 'bank_file' AND p.amount > 0
         AND (p.account_iban, p.booking_date, p.amount) IN (SELECT w.konto, w.dzien, w.kwota FROM wplywy AS w)
    ), razem AS (
      SELECT true AS z_pliku, nr, klucz, klucz_dawny, konto, dzien, kwota, rachunek, nazwa, p_file_format AS format, false AS pominiety FROM wplywy
      UNION ALL
      SELECT false, nr, transaction_id, NULL, account_iban, booking_date, amount, counterparty_account, counterparty_name, file_format,
             redacted_at IS NOT NULL
        FROM wiersze
    )
    SELECT jsonb_agg(jsonb_build_object(
             'z_pliku', r.z_pliku, 'nr', r.nr, 'klucz', r.klucz, 'klucz_dawny', r.klucz_dawny, 'format', r.format, 'pominiety', r.pominiety,
             'grupa', concat_ws('|', r.konto, r.dzien, r.kwota),
             -- Jak `rachunekZnormalizowany` w lib/import/bank/rachunek.ts: 26 cyfr bez kraju to rachunek z PL.
             'rachunek', NULLIF(regexp_replace(upper(regexp_replace(regexp_replace(r.rachunek, '&#[0-9a-z]+;', '', 'gi'), '[\s/-]', '', 'g')),
                                               '^([0-9]{26})$', 'PL\1'), ''),
             -- Nazwy sprzed Z-064 mają odwołania do znaków zapisane tekstem (`&#x141;`). Porównanie bez wielkości
             -- liter i polskich znaków (także małych: `upper` zależy od ustawień bazy); 160, 255 i 729 to spacje jak w `cleanText`.
             'nazwa', NULLIF(translate(upper(btrim(regexp_replace((
               SELECT string_agg(CASE WHEN z.kod IS NULL THEN z.tekst
                                      WHEN z.kod IN (160, 255, 729) THEN ' '
                                      WHEN z.kod BETWEEN 32 AND 55295 OR z.kod BETWEEN 57344 AND 65533 THEN chr(z.kod)
                                      ELSE ' ' END, '' ORDER BY z.lp)
                 FROM (SELECT t.lp, t.m[3] AS tekst, COALESCE(('x' || lpad(t.m[1], 8, '0'))::bit(32)::integer, t.m[2]::integer) AS kod
                         FROM regexp_matches(r.nazwa, '&#x([0-9a-f]{1,6});|&#([0-9]{1,7});|([^&]+|&)', 'gi') WITH ORDINALITY AS t(m, lp)) AS z
             ), '\s+', ' ', 'g'))), 'ĄĆĘŁŃÓŚŹŻąćęłńóśźż', 'ACELNOSZZACELNOSZZ'), '')))
      INTO v_wpisy
      FROM razem AS r;

    FOR v_etap IN 1..7 LOOP
      IF v_etap = 6 THEN
        -- Powtarzane, dopóki coś łączy: identyczne przelewy mogą mieć w bazie raz rachunek, a raz samą nazwę.
        LOOP
          v_polaczono := false;
          FOR v_para IN
            WITH w AS (
              -- `lp`: identyczne wpisy łączą się po kolei, pierwszy z pierwszym.
              SELECT x.*, row_number() OVER (PARTITION BY x.z_pliku, x.grupa, x.rachunek, x.nazwa ORDER BY x.nr) AS lp
                FROM jsonb_to_recordset(v_wpisy) AS x(z_pliku boolean, nr bigint, format text, grupa text, rachunek text, nazwa text)
               WHERE x.nazwa IS NOT NULL AND NOT (x.nr = ANY (CASE WHEN x.z_pliku THEN v_znane_op ELSE v_zajete_wiersze END))
            )
            SELECT o.nr AS op, b.nr AS wiersz
              FROM w AS o
              JOIN w AS b ON b.grupa = o.grupa AND b.lp = o.lp AND NOT b.z_pliku AND b.format <> o.format
               -- Wspólne pierwsze słowo wynika z warunków niżej; bez niego 2000 obcych nazw to 4 mln porównań.
               AND split_part(b.nazwa, ' ', 1) = split_part(o.nazwa, ' ', 1)
               AND (o.rachunek IS NULL OR b.rachunek IS NULL)
               -- Do granicy słowa („Jan Kowal” to nie „Jan Kowalski”) albo na całej linii MT940 (27 znaków), gdy nazwa jest ucięta.
               AND (starts_with(o.nazwa || ' ', b.nazwa || ' ') OR starts_with(b.nazwa || ' ', o.nazwa || ' ')
                    OR (least(length(o.nazwa), length(b.nazwa)) >= 27 AND (starts_with(o.nazwa, b.nazwa) OR starts_with(b.nazwa, o.nazwa))))
             WHERE o.z_pliku
             ORDER BY abs(length(o.nazwa) - length(b.nazwa)), (o.rachunek IS NULL AND b.rachunek IS NULL) DESC, o.nr, b.nr
          LOOP
            IF NOT (v_para.op = ANY (v_znane_op) OR v_para.wiersz = ANY (v_zajete_wiersze)) THEN
              v_znane_op := v_znane_op || v_para.op;
              v_zajete_wiersze := v_zajete_wiersze || v_para.wiersz;
              v_polaczono := true;
            END IF;
          END LOOP;
          EXIT WHEN NOT v_polaczono;
        END LOOP;
        CONTINUE;
      END IF;

      WITH klasy AS (
        SELECT w.*, CASE v_etap
                 WHEN 1 THEN w.klucz
                 WHEN 2 THEN w.grupa || '|' || w.rachunek
                 WHEN 3 THEN CASE WHEN w.rachunek IS NULL AND NOT w.pominiety THEN w.grupa || '|' || COALESCE(w.nazwa, '') END
                 WHEN 4 THEN CASE WHEN w.z_pliku THEN w.klucz_dawny
                                  WHEN w.pominiety OR (w.rachunek IS NULL AND w.nazwa IS NULL) THEN w.klucz END
                 WHEN 5 THEN ((w.rachunek IS NULL) = w.z_pliku)::text || '|' || w.grupa || '|' || w.nazwa
                 WHEN 7 THEN CASE WHEN w.rachunek IS NULL AND NOT w.pominiety AND (w.z_pliku OR w.format <> p_file_format) THEN w.grupa END
               END AS klasa
          FROM jsonb_to_recordset(v_wpisy) AS w(z_pliku boolean, nr bigint, klucz text, klucz_dawny text, format text, pominiety boolean,
                                                grupa text, rachunek text, nazwa text)
         WHERE NOT (w.nr = ANY (CASE WHEN w.z_pliku THEN v_znane_op ELSE v_zajete_wiersze END))
      ), kolejne AS (
        SELECT k.*, row_number() OVER (PARTITION BY k.z_pliku, k.klasa ORDER BY k.nr) AS lp FROM klasy AS k WHERE k.klasa IS NOT NULL
      )
      SELECT array_agg(o.nr), array_agg(b.nr) INTO v_nowe_op, v_nowe_wiersze
        FROM kolejne AS o
        JOIN kolejne AS b ON b.klasa = o.klasa AND b.lp = o.lp AND NOT b.z_pliku
       WHERE o.z_pliku
         AND (v_etap <> 4 OR o.rachunek IS NULL OR (b.format = 'camt053' AND (b.pominiety OR o.nazwa IS NULL)));
      v_znane_op := v_znane_op || COALESCE(v_nowe_op, '{}');
      v_zajete_wiersze := v_zajete_wiersze || COALESCE(v_nowe_wiersze, '{}');
    END LOOP;
  END IF;

  WITH inserted AS (
    INSERT INTO public.payment_imports (
      tenant_id, provider, account_iban, account_currency, transaction_id, transaction_date, booking_date,
      amount, currency, counterparty_name, counterparty_account, title, reference,
      file_format, import_batch_id, imported_by, tax_kind
    )
    SELECT v_tenant_id, 'bank_file', o ->> 'account', 'PLN',
           CASE WHEN NULLIF(o ->> 'tax_kind', '') IS NULL THEN COALESCE(o ->> 'sender_key', o ->> 'key') ELSE o ->> 'key' END,
           (o ->> 'booking_date')::date, (o ->> 'booking_date')::date,
           (o ->> 'amount')::numeric, 'PLN',
           NULLIF(btrim(o ->> 'counterparty_name'), ''), NULLIF(btrim(o ->> 'counterparty_account'), ''),
           NULLIF(btrim(o ->> 'title'), ''), NULLIF(btrim(o ->> 'reference'), ''),
           p_file_format, v_batch, auth.uid(), NULLIF(o ->> 'tax_kind', '')
      FROM jsonb_array_elements(p_operations) WITH ORDINALITY AS e(o, nr)
     WHERE NOT (e.nr = ANY (v_znane_op))
    ON CONFLICT (tenant_id, provider, transaction_id) DO NOTHING
    RETURNING tax_kind
  )
  SELECT count(*), count(*) FILTER (WHERE tax_kind IS NOT NULL) INTO v_inserted, v_tax_inserted FROM inserted;

  -- Audyt bez danych osób trzecich: tylko liczby.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_tenant_id, auth.uid(), 'bank.statement_imported', 'bank_import', v_batch,
    jsonb_build_object('format', p_file_format, 'received', v_total, 'inserted', v_inserted, 'duplicates', v_total - v_inserted,
                       'taxInserted', v_tax_inserted)
  );

  RETURN jsonb_build_object(
    'status', 'imported',
    'batch_id', v_batch,
    'received', v_total,
    'inserted', v_inserted,
    'duplicates', v_total - v_inserted,
    'tax_inserted', v_tax_inserted
  );
END;
$$;

COMMENT ON FUNCTION public.import_bank_operations(text, jsonb) IS
  'Wgrywa operacje z pliku z banku do payment_imports aktywnej firmy (provider bank_file): najpierw sprawdza całą paczkę, '
  'ten sam wpływ poznaje po kluczu i nadawcy, także z innego formatu (00256), audyt bez danych osób trzecich (00180, 00189).';

REVOKE ALL ON FUNCTION public.import_bank_operations(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.import_bank_operations(text, jsonb) TO authenticated;
