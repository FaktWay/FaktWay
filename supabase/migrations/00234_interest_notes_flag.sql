-- ═══════════════════════════════════════════════════════════════
-- 00234: wyłącznik noty odsetkowej (plan kompletnej aplikacji, krok 2.9,
-- nota odsetkowa; decyzja D37 w docs/koordynacja/DECYZJE-2026-11-25.md).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jeden wiersz wyłącznika
-- interestNotesEnabled = false w global_feature_flags (ON CONFLICT DO
-- NOTHING). Bez DROP, TRUNCATE, DELETE ani zmiany istniejących wierszy.
-- Stara wersja aplikacji flagi nie zna; kod noty odsetkowej stoi za nią.
-- ═══════════════════════════════════════════════════════════════

INSERT INTO public.global_feature_flags (flag, enabled, note)
VALUES (
  'interestNotesEnabled',
  false,
  'Nota odsetkowa z rekompensatą 40/70/100 euro (krok 2.9 planu kompletnej aplikacji, migracja 00234, D37). '
  'Włączyć po potwierdzeniu przez księgową ujęcia przychodu w KPiR (w dniu otrzymania zapłaty) i przez prawnika tekstu noty.'
)
ON CONFLICT (flag) DO NOTHING;
