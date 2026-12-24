-- ═══════════════════════════════════════════════════════════════
-- 00259: samochody z innego kraju UE na „Dziś” biura (zadanie Z-093).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00258. Addytywna: jedna funkcja odczytu.
-- ═══════════════════════════════════════════════════════════════

-- Czekające sprawy wszystkich klientów biura zalogowanego, bez względu na miesiąc.
CREATE OR REPLACE FUNCTION public.biuro_pojazdy_z_ue()
RETURNS TABLE (tenant_id UUID, nazwa TEXT, expense_id UUID, dokument TEXT, data DATE)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT f.tenant_id, t.name::text, e.id, e.document_number::text, e.issue_date
    FROM public.moi_klienci_biura() AS f
    JOIN public.tenants AS t ON t.id = f.tenant_id
    JOIN public.pojazdy_z_ue AS p ON p.tenant_id = f.tenant_id AND p.stan = 'czeka'
    JOIN public.expenses AS e ON e.id = p.expense_id
   ORDER BY e.issue_date, t.name, e.id;
$$;

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_pojazdy_z_ue() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_pojazdy_z_ue() TO authenticated;

NOTIFY pgrst, 'reload schema';
