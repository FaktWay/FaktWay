-- ═══════════════════════════════════════════════════════════════
-- 00246: nazwa i logo biura wskazanej firmy (zadanie Z-004).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa funkcja, bez zmiany
-- tabel, danych i istniejących funkcji. Potrzebuje 00243.
--
-- biuro_mojej_firmy() (00243) bierze firmę z nagłówka i nie oddaje biura,
-- a bez jego id nie da się sprawdzić katalogu logo. Zadania w tle nagłówka
-- nie mają. Ta funkcja bierze firmę z argumentu i oddaje jej biuro:
--   * aktywnemu członkowi tej firmy (is_member_of, 00037);
--   * roli serwisowej (zadania w tle).
-- Każdy inny zalogowany dostaje pustą listę, tak samo jak przy firmie bez
-- biura, więc nie dowie się, czy cudza firma ma biuro.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.biuro_klienta(p_tenant UUID)
RETURNS TABLE (biuro_id UUID, nazwa TEXT, logo_storage_key TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT b.id, b.nazwa, b.logo_storage_key
    FROM public.biuro_klienci AS k
    JOIN public.biura AS b ON b.id = k.biuro_id
   WHERE k.tenant_id = p_tenant
     AND (public.is_member_of(p_tenant) OR auth.role() = 'service_role');
$$;

COMMENT ON FUNCTION public.biuro_klienta(UUID) IS
  '00246: biuro wskazanej firmy (id, nazwa, logo) dla jej aktywnego członka i dla zadań w tle.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_klienta(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_klienta(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
