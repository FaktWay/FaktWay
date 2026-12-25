-- ═══════════════════════════════════════════════════════════════
-- 00278: widoki bez użytku (00044) nie mają praw dla ról klienta.
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Same uprawnienia, bez zmiany danych. Można
-- wgrać drugi raz. Aplikacja tych widoków nie używa, a ich odświeżanie jest
-- wycofane (AUD-118). Wycofanie nie jest potrzebne: żaden ekran z nich nie czyta.
-- ═══════════════════════════════════════════════════════════════

REVOKE ALL ON public.mv_tenant_dashboard_summary FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.mv_tenant_monthly_stats FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
