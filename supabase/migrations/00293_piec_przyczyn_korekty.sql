-- ═══════════════════════════════════════════════════════════════
-- 00293: pięć przyczyn korekty na fakturze korygującej (Z-076; reguły R-0031-v5
-- i R-0075-v7, art. 14 ust. 1m ustawy o PIT, decyzja D35)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Tylko dopuszcza dwie nowe wartości: bledny_nip
-- (korekta do zera i nowa faktura) i cofniecie_korekty (cofnięcie wcześniejszej
-- błędnej korekty). Stare wiersze zostają bez zmian i spełniają nowy warunek, a
-- stary kod nowych wartości nie zapisuje. Bez tej migracji korekta z nową
-- przyczyną nie zapisze się w bazie (23514). Po cofnięciu samego kodu migracja może
-- zostać, ale poprzednia wersja bierze nową przyczynę z korekty w VAT za nieznaną i liczy ją
-- w miesiącu wystawienia, więc takie korekty trzeba przejrzeć:
--   SELECT tenant_id, id, internal_number, issue_date FROM public.invoices
--   WHERE correction_cause IN ('bledny_nip', 'cofniecie_korekty') ORDER BY tenant_id, issue_date;
--
-- DROP CONSTRAINT tylko z ponownym ADD: lista z 00222 plus dwie wartości, w jednej
-- instrukcji, więc kolumna ani przez chwilę nie jest bez warunku.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_correction_cause_check,
  ADD CONSTRAINT invoices_correction_cause_check
  CHECK (correction_cause IS NULL
         OR correction_cause IN ('blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc', 'bledny_nip', 'cofniecie_korekty'));

COMMENT ON COLUMN public.invoices.correction_cause IS
  'Przyczyna korekty wybrana przy wystawieniu (D35, Z-076): ustala okres korekty w VAT, PIT i ryczałcie. Null: nieznana, moduł księgowości pyta o nią (odpowiedzi_ksiegowe, rodzaj korekta).';
