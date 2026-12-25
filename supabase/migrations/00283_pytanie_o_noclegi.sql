-- ═══════════════════════════════════════════════════════════════
-- 00283: jedno pytanie o noclegi (Z-132, reguła R-0039-v4)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Same warunki CHECK tabeli z 00260: nowy rodzaj
-- `noclegi` i jego kształt. Bez zmiany danych, funkcji i polityk. Bez tej migracji
-- pytanie widać, ale odpowiedź się nie zapisze, więc miesiące zostają z brakiem.
--
-- Pytanie dotyczy całej firmy, więc `dotyczy_id` to jej identyfikator i odpowiedź jest
-- jedna. Rolę, firmę i ślad w audycie pilnuje `odpowiedz_ksiegowa_zapisz` (00260).
-- ═══════════════════════════════════════════════════════════════

-- Lista tylko rośnie: wszystkie rodzaje z wcześniejszych migracji i nowy na końcu (pilnuje test).
ALTER TABLE public.odpowiedzi_ksiegowe DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_rodzaj_check;
ALTER TABLE public.odpowiedzi_ksiegowe ADD CONSTRAINT odpowiedzi_ksiegowe_rodzaj_check
  CHECK (rodzaj IN ('okres_uslugi', 'korekta', 'najem_warunki', 'najem_wlasnosc', 'najem_powiazanie',
    'vat_usluga', 'vat_zaplata', 'dubel_kosztu', 'odliczenie_otrzymanie', 'odliczenie_wplyw', 'noclegi'));

-- COALESCE, bo NULL przeszedłby przez CHECK.
ALTER TABLE public.odpowiedzi_ksiegowe DROP CONSTRAINT IF EXISTS odpowiedzi_ksiegowe_noclegi_check;
ALTER TABLE public.odpowiedzi_ksiegowe ADD CONSTRAINT odpowiedzi_ksiegowe_noclegi_check
  CHECK (rodzaj <> 'noclegi' OR COALESCE(
    dotyczy = 'firma' AND dotyczy_id = tenant_id::text
    AND odpowiedz IN ('{"doby": "tak"}'::jsonb, '{"doby": "nie"}'::jsonb), false));

NOTIFY pgrst, 'reload schema';
