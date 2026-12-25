-- ═══════════════════════════════════════════════════════════════
-- 00266: pytania o miesiąc odliczenia VAT z kosztu (Z-078, reguły R-0069-v4, R-0071-v4, R-0087-v4)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Same warunki CHECK tabeli z 00260: dwa nowe rodzaje
-- odpowiedzi i ich kształt. Bez zmiany danych, funkcji i polityk. Bez tej migracji
-- pytanie widać, ale odpowiedź się nie zapisze, więc VAT miesiąca zostaje brakiem.
--
--   odliczenie_otrzymanie: czy i kiedy sprzedawca dał fakturę poza KSeF, zanim dostała numer;
--   odliczenie_wplyw:      dzień, w którym sprzedawca z metodą kasową dostał pieniądze.
--
-- Oba dotyczą kosztu. Czy pytanie w ogóle stoi i jaki dzień jest dozwolony, sprawdza aplikacja
-- przy zapisie i przy każdym odczycie (lib/ksiegowosc/pytania-odliczenia.ts), a odpowiedź
-- z identyfikatorem, którego firma nie ma, nikogo nie dotyczy: czyta się tylko po własnych kosztach.
-- ═══════════════════════════════════════════════════════════════

-- Pełna lista rodzajów, także z równoległych zadań Z-016, Z-075, Z-076 i Z-077: każda z tych migracji ma ten sam
-- warunek, więc kolejność wgrania nie skreśla niczyjego rodzaju.
ALTER TABLE public.odpowiedzi_ksiegowe DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_rodzaj_check;
ALTER TABLE public.odpowiedzi_ksiegowe ADD CONSTRAINT odpowiedzi_ksiegowe_rodzaj_check
  CHECK (rodzaj IN ('okres_uslugi', 'korekta', 'najem_warunki', 'najem_wlasnosc', 'najem_powiazanie',
    'vat_usluga', 'vat_zaplata', 'dubel_kosztu', 'odliczenie_otrzymanie', 'odliczenie_wplyw'));

-- COALESCE, bo NULL przeszedłby przez CHECK.
ALTER TABLE public.odpowiedzi_ksiegowe DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_odliczenie_check;
ALTER TABLE public.odpowiedzi_ksiegowe ADD CONSTRAINT odpowiedzi_ksiegowe_odliczenie_check
  CHECK (rodzaj NOT IN ('odliczenie_otrzymanie', 'odliczenie_wplyw') OR COALESCE(
    dotyczy = 'koszt' AND (
      (rodzaj = 'odliczenie_otrzymanie' AND odpowiedz = '{"otrzymanie": "ksef"}'::jsonb)
      OR (rodzaj = 'odliczenie_otrzymanie' AND odpowiedz ->> 'otrzymanie' = 'wczesniej'
        AND odpowiedz ->> 'dzien' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND odpowiedz - 'otrzymanie' - 'dzien' = '{}'::jsonb)
      OR (rodzaj = 'odliczenie_wplyw'
        AND odpowiedz ->> 'wplyw' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND odpowiedz - 'wplyw' = '{}'::jsonb)), false));

NOTIFY pgrst, 'reload schema';
