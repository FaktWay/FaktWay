-- ═══════════════════════════════════════════════════════════════
-- 00253: odpowiedzi przy składkach ZUS i etap „Mały ZUS plus” w ustawieniach
-- podatkowych (zadanie Z-099 z docs/budowa/zadania.json)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Dwie kolumny bez wartości i szerszy CHECK
-- etapu. Istniejące wiersze się nie zmieniają: zostają bez odpowiedzi, a wtedy
-- program pokazuje przy składkach społecznych „brak” z powodem, nie kwotę.
--
-- DROP CONSTRAINT tylko po to, żeby ten sam warunek wrócił z jedną wartością
-- więcej; każdy dotychczasowy wiersz go spełnia.
--
-- Prawa i RLS bez zmian: granty z 00166 są na tabelę, więc obejmują kolumny.
-- Sens odpowiedzi: lib/ksiegowosc/skladki-pytania.ts.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.tax_profiles ADD COLUMN IF NOT EXISTS zus_inne_osoby TEXT;
ALTER TABLE public.tax_profiles ADD COLUMN IF NOT EXISTS zus_wylaczenie_ulg TEXT;

ALTER TABLE public.tax_profiles DROP CONSTRAINT IF EXISTS tax_profiles_zus_inne_osoby_check;
ALTER TABLE public.tax_profiles
  ADD CONSTRAINT tax_profiles_zus_inne_osoby_check CHECK (zus_inne_osoby IN ('nie', 'tak', 'nie_wiem'));

ALTER TABLE public.tax_profiles DROP CONSTRAINT IF EXISTS tax_profiles_zus_wylaczenie_ulg_check;
ALTER TABLE public.tax_profiles
  ADD CONSTRAINT tax_profiles_zus_wylaczenie_ulg_check CHECK (zus_wylaczenie_ulg IN ('nie', 'tak', 'nie_wiem'));

ALTER TABLE public.tax_profiles DROP CONSTRAINT IF EXISTS tax_profiles_zus_etap_check;
ALTER TABLE public.tax_profiles
  ADD CONSTRAINT tax_profiles_zus_etap_check
  CHECK (zus_etap IN ('ulga_na_start', 'preferencyjny', 'maly_zus_plus', 'pelny', 'etat_obok'));

COMMENT ON COLUMN public.tax_profiles.zus_inne_osoby IS
  'Czy firma zgłasza do ZUS inne osoby albo miała średnio co najmniej 10 ubezpieczonych: nie, tak, nie_wiem. NULL = bez odpowiedzi, składek społecznych nie liczymy.';
COMMENT ON COLUMN public.tax_profiles.zus_wylaczenie_ulg IS
  'Czy zachodzi wyłączenie ulgi na start i składek preferencyjnych: nie, tak, nie_wiem. NULL = bez odpowiedzi albo etap bez tego pytania.';

NOTIFY pgrst, 'reload schema';
