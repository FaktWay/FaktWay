-- ═══════════════════════════════════════════════════════════════
-- 00265: pytania o najem od 2027 r. (Z-016, reguła R-0099-v6)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Same warunki CHECK tabeli z 00260: trzy nowe rodzaje
-- pytań i kształt odpowiedzi na nie. Bez zmiany danych, funkcji i polityk.
-- Bez tej migracji odpowiedzi o najem się nie zapiszą (kwoty zostają brakiem).
--
-- `dotyczy_id`: rok przy całej firmie („2027”), rok i identyfikator płacącego przy
-- nabywcy („2027:PL1234567890”), więc odpowiedź obowiązuje jeden rok.
-- Listy odpowiedzi są te same co w lib/ksiegowosc/najem-powiazani.ts (pilnuje test).
-- ═══════════════════════════════════════════════════════════════

-- Lista tylko rośnie. Ma też rodzaje pytań budowanych równolegle (korekta, vat_*, dubel_kosztu, odliczenie_*), ta sama
-- w każdej z tych migracji, żeby późniejsza nie usunęła rodzajów z wcześniejszej (pilnuje test).
ALTER TABLE public.odpowiedzi_ksiegowe DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_rodzaj_check;
ALTER TABLE public.odpowiedzi_ksiegowe ADD CONSTRAINT odpowiedzi_ksiegowe_rodzaj_check
  CHECK (rodzaj IN ('okres_uslugi', 'korekta', 'najem_warunki', 'najem_wlasnosc', 'najem_powiazanie',
    'vat_usluga', 'vat_zaplata', 'dubel_kosztu', 'odliczenie_otrzymanie', 'odliczenie_wplyw'));

-- COALESCE, bo NULL przeszedłby przez CHECK.
ALTER TABLE public.odpowiedzi_ksiegowe DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_najem_check;
ALTER TABLE public.odpowiedzi_ksiegowe ADD CONSTRAINT odpowiedzi_ksiegowe_najem_check
  CHECK (rodzaj NOT IN ('najem_warunki', 'najem_wlasnosc', 'najem_powiazanie') OR COALESCE(
    odpowiedz - 'wybor' = '{}'::jsonb AND (
      (dotyczy = 'firma' AND dotyczy_id ~ '^20[0-9]{2}$' AND rodzaj IN ('najem_warunki', 'najem_wlasnosc')
        AND odpowiedz ->> 'wybor' IN ('tak', 'nie', 'nie_wiem'))
      OR (dotyczy = 'nabywca' AND dotyczy_id ~ '^20[0-9]{2}:.+$' AND (
        (rodzaj = 'najem_wlasnosc' AND odpowiedz ->> 'wybor' IN ('wszystkie', 'zadna', 'czesc', 'nie_wiem'))
        OR (rodzaj = 'najem_powiazanie' AND odpowiedz ->> 'wybor' IN
          ('udzialy', 'rodzina', 'wspolnik', 'cywilna', 'ksiegowa_tak', 'ksiegowa_nie', 'nie_wiem'))))), false));

NOTIFY pgrst, 'reload schema';
