-- ═══════════════════════════════════════════════════════════════
-- 00278: widoki zmaterializowane z 00044 czyta tylko klucz serwisowy.
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Same uprawnienia, bez zmiany danych. Można
-- wgrać drugi raz.
--
-- Domyślne uprawnienia Supabase dają rolom klienta prawa do każdego nowego
-- obiektu w schemacie public, a polityki RLS na widokach zmaterializowanych nie
-- działają. Baza zbudowana z migracji ma więc mieć te uprawnienia zapisane wprost.
-- Aplikacja tych widoków nie czyta, a ich odświeżanie jest wycofane (AUD-118).
-- Klucz serwisowy zachowuje dotychczasowe prawa.
--
-- Wycofanie: GRANT SELECT ON obu widokach TO authenticated.
-- ═══════════════════════════════════════════════════════════════

REVOKE ALL ON public.mv_tenant_dashboard_summary FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.mv_tenant_monthly_stats FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
