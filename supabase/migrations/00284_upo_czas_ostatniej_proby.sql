-- 00284_upo_czas_ostatniej_proby.sql
-- KIEDY WGRAĆ: PRZED wdrożeniem (czysto addytywna; nowy kod czyta i zapisuje tę kolumnę,
-- a stary kod jej nie zna i nie dotyka).
--
-- Z-011: wpis UPO po limicie prób automat (upo-retry-stale, co godzinę) bierze najwyżej raz
-- na dobę. NULL (wiersze sprzed tej migracji) znaczy „można próbować”, więc niczego nie trzeba
-- uzupełniać. Wycofanie: DROP COLUMN po powrocie do starego kodu; kolumna może też zostać.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.upo_receipts ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
COMMENT ON COLUMN public.upo_receipts.last_attempt_at IS
  'Czas ostatniej próby pobrania UPO (00284). Wpis po limicie prób automat bierze najwyżej raz na dobę od tej chwili; NULL = nie wiadomo, można próbować. Zlecenia operatora ten czas nie wstrzymuje.';

NOTIFY pgrst, 'reload schema';

COMMIT;
