-- ═══════════════════════════════════════════════════════════════
-- 00257: ilu klientów swojego biura pracownik nie widzi (zadanie Z-080).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa funkcja, bez zmiany
-- tabel, danych i istniejących funkcji. Potrzebuje 00244.
--
-- moi_klienci_biura() (00244) oddaje tylko firmy, w których pracownik ma
-- aktywne membership. Reszta klientów biura znikała z ekranu „Klienci” bez
-- słowa. Ta funkcja oddaje samą liczbę: bez nazw, numerów NIP i identyfikatorów,
-- bo do tych firm pracownik nie ma dostępu. Firmy usunięte się nie liczą.
-- Właściciel firmy klienta i osoba bez biura nie są w biuro_pracownicy, więc
-- dostają 0.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.biuro_klienci_bez_dostepu()
RETURNS BIGINT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- Firma ma najwyżej jedno biuro (biuro_klienci.tenant_id UNIQUE, 00243), więc liczy się raz.
  SELECT count(*)
    FROM public.biuro_klienci AS k
    JOIN public.biuro_pracownicy AS p ON p.biuro_id = k.biuro_id AND p.user_id = auth.uid()
    JOIN public.tenants AS t ON t.id = k.tenant_id AND t.deleted_at IS NULL
   WHERE NOT EXISTS (
     SELECT 1 FROM public.moi_klienci_biura() AS m WHERE m.tenant_id = k.tenant_id
   );
$$;

COMMENT ON FUNCTION public.biuro_klienci_bez_dostepu() IS
  '00257: liczba klientów biura zalogowanego, do których nie ma on aktywnego membership. Sama liczba, bez firm usuniętych.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_klienci_bez_dostepu() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_klienci_bez_dostepu() TO authenticated;

NOTIFY pgrst, 'reload schema';
