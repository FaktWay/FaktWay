-- ═══════════════════════════════════════════════════════════════
-- 00249: powiadomienia od biura rachunkowego (docs/budowa/zadania.json, Z-033)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00214 (rozszerza listę rodzajów
-- app_notifications z 00214). Tylko zmiana jednego CHECK-a; bez DROP tabel
-- i kolumn, bez nowych funkcji, bez zmiany istniejących danych. Bez tej
-- migracji zapis powiadomienia od biura dostaje odmowę CHECK-a: błąd idzie do
-- logu i Sentry, a pytania do klienta i wysłane kwoty zostają.
--
-- ZMIANA CHECK: app_notifications_kind_check dostaje rodzaje biuro_pytania
-- (otwarte pytania biura do klienta, klucz obiektu to dzień w Polsce)
-- i biuro_kwoty (kwoty wysłane przez biuro, klucz to miesiąc i wersja).
-- Zapisuje je lib/biuro/powiadomienia.ts przez app_notification_publish
-- z 00188, więc ponowienie trafia w UNIQUE i nie dubluje wpisu.
-- DROP CONSTRAINT IF EXISTS i ADD CONSTRAINT z tą samą nazwą i pełną listą:
-- osiem rodzajów z 00214 bez zmian plus dwa nowe, więc istniejące wiersze
-- spełniają nowy warunek (krótka blokada app_notifications na czas przejścia
-- po wierszach). Kto dopisze kolejny rodzaj, bierze pełną listę z tej migracji
-- (pilnuje tego test koszt-watek-migracja).
--
-- Po wgraniu:
--   SELECT pg_get_constraintdef(oid) FROM pg_constraint
--    WHERE conname = 'app_notifications_kind_check';
--   -- oczekiwane: dziesięć rodzajów, w tym biuro_pytania i biuro_kwoty
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.app_notifications
  DROP CONSTRAINT IF EXISTS app_notifications_kind_check,
  ADD CONSTRAINT app_notifications_kind_check CHECK (kind IN ('inbox_new', 'invoice_accepted', 'invoice_rejected', 'tax_deadline', 'expense_comment', 'expense_document_request', 'payment_received', 'expense_needs_changes', 'biuro_pytania', 'biuro_kwoty'));
