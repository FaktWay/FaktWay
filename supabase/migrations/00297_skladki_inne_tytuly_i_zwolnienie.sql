-- ═══════════════════════════════════════════════════════════════
-- 00297: odpowiedź „nie” na szersze pytanie o inne tytuły, które obejmuje też
-- zwolnienie ze składki na Fundusz Pracy (reguła R-0096-v2)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Poszerza tylko listę dozwolonych wartości jednej kolumny.
-- Potrzebuje 00294. Zapisanych wierszy i funkcji skladki_zus_zapisz nie zmienia: wartość
-- odpowiedzi sprawdzają same więzy tabeli.
--
-- „nie” z 00294 padło na węższe pytanie, bez zwolnienia ze składki, więc program nie może z niego
-- wyliczyć tej składki. Nowe „nie” ma własną wartość, a dawne czyta się jako brak odpowiedzi
-- (lib/ksiegowosc/profil.ts). Poprzednie wydanie zapisuje dalej dawne „nie”, a z nową wartością
-- pokazuje „brak” zamiast kwoty.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.tax_profiles DROP CONSTRAINT IF EXISTS tax_profiles_zus_inne_tytuly_check;
ALTER TABLE public.tax_profiles
  ADD CONSTRAINT tax_profiles_zus_inne_tytuly_check CHECK (zus_inne_tytuly IN ('nie', 'tak', 'nie_wiem', 'bez_tytulow_i_zwolnien'));

COMMENT ON COLUMN public.tax_profiles.zus_inne_tytuly IS
  'Inny tytuł do ubezpieczeń, prawo do emerytury lub renty albo zwolnienie ze składki na Fundusz Pracy (lib/ksiegowosc/skladki-pytania.ts). bez_tytulow_i_zwolnien = nic z tego. nie = dawna odpowiedź na pytanie bez zwolnienia, czytana jako brak odpowiedzi. NULL = bez odpowiedzi albo etap bez tego pytania.';
