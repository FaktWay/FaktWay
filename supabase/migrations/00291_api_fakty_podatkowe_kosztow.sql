-- ═══════════════════════════════════════════════════════════════
-- 00291: fakty podatkowe kosztów dla publicznego API i MCP (zadanie Z-142).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa funkcja, bez zmiany
-- tabel, wierszy, polityk i grantów. Potrzebuje 00181 (api_key_request_tenant),
-- 00258 (pojazdy_z_ue) i 00262 (zakupy_z_zagranicy).
--
-- Samochód z innego kraju UE nie wchodzi do KPiR ani do VAT, czy sprawa czeka, czy jest
-- załatwiona (Z-093), a dokument z VAT innego kraju nie daje VAT do odliczenia (Z-101).
-- Rola api_key_client tych tabel nie czyta i dalej nie będzie: dostaje tylko dwa fakty.
--
-- Zakres jak w api_expense_invoice_currencies (00181): koszty firmy klucza z zakresem
-- expenses:read, najwyżej 200 naraz. Wiersz jest dla każdego kosztu, także bez faktów,
-- więc aplikacja odróżnia zwykły koszt od nieudanego odczytu.
--
-- Wycofanie: DROP FUNCTION public.api_expense_tax_facts(uuid[]).
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.api_expense_tax_facts(p_expense_ids uuid[])
RETURNS TABLE (expense_id uuid, eu_vehicle boolean, foreign_vat boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT e.id,
         EXISTS (SELECT 1 FROM public.pojazdy_z_ue AS p WHERE p.expense_id = e.id AND p.stan IN ('czeka', 'zalatwione')),
         EXISTS (SELECT 1 FROM public.zakupy_z_zagranicy AS z WHERE z.expense_id = e.id AND z.odpowiedz = 'obcy_vat')
    FROM public.expenses AS e
   WHERE e.id = ANY (p_expense_ids[1:200])
     AND e.tenant_id = public.api_key_request_tenant('expenses:read');
$$;

COMMENT ON FUNCTION public.api_expense_tax_facts(uuid[]) IS
  '00291: samochód z UE i VAT innego kraju przy kosztach firmy klucza API z zakresem expenses:read.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.api_expense_tax_facts(uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.api_expense_tax_facts(uuid[]) TO api_key_client;

NOTIFY pgrst, 'reload schema';
