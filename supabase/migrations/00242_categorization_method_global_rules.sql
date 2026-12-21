-- ═══════════════════════════════════════════════════════════════
-- 00242: koszt dopasowany regułą globalną daje się zapisać
-- (zadanie Z-002, ustalenie 738u1; zastępuje 00205 z PR #762)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: bez DROP, bez zmiany
-- istniejących danych. Kod na produkcji już wysyła obie wartości, więc sama
-- migracja usuwa błąd zapisu.
--
-- Klasyfikator kosztu (lib/categorization/rule-engine.ts) zwraca
-- `rule_global_nip` (NIP sprzedawcy z kpir_global_rules) albo
-- `rule_global_keyword` (słowo z nazwy sprzedawcy: Stacja, Orlen, Hotel...).
-- Enum z 00034 tych wartości nie zna, więc INSERT do `expenses` w jobach
-- process-ocr (zdjęcie paragonu albo faktury) i auto-categorize-inbox
-- (faktura kosztowa z KSeF) padał błędem 22P02.
--
-- ALTER TYPE ... ADD VALUE działa w transakcji (jedna transakcja na plik),
-- byle nowej wartości w niej nie użyć; ten plik jej nie używa.
-- IF NOT EXISTS: ponowne wgranie nic nie zmienia.
--
-- Po wgraniu:
--   SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
--    WHERE t.typname = 'categorization_method' ORDER BY e.enumsortorder;
--   -- oczekiwane: osiem wartości, na końcu rule_global_nip, rule_global_keyword
-- ═══════════════════════════════════════════════════════════════

ALTER TYPE public.categorization_method ADD VALUE IF NOT EXISTS 'rule_global_nip';
ALTER TYPE public.categorization_method ADD VALUE IF NOT EXISTS 'rule_global_keyword';
