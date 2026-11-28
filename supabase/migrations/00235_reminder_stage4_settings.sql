-- ═══════════════════════════════════════════════════════════════
-- 00235: ustawienia czwartego etapu przypomnień (plan kompletnej aplikacji,
-- krok 2.9, PR3; szablon stage_4 i enum reminder_stage_enum istnieją od 00014).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: dwie kolumny w reminder_settings,
-- czwarty etap WYŁĄCZONY domyślnie (stage_4_enabled = FALSE), więc żadna
-- istniejąca firma nie zaczyna dostawać ostatecznych wezwań bez własnego
-- włączenia. Bez DROP, TRUNCATE, DELETE, UPDATE na wierszach ani zmiany
-- typu. Stara wersja aplikacji kolumn nie zna i ich nie rusza.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.reminder_settings
  ADD COLUMN IF NOT EXISTS stage_4_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS stage_4_days_after_due INTEGER NOT NULL DEFAULT 30
    CHECK (stage_4_days_after_due BETWEEN 1 AND 90);

COMMENT ON COLUMN public.reminder_settings.stage_4_enabled IS
  'Czwarty etap przypomnień (ostateczne wezwanie z PDF). Domyślnie wyłączony; włącza firma w ustawieniach (krok 2.9, 00235).';
