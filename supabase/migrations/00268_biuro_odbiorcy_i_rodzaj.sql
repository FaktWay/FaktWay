-- ═══════════════════════════════════════════════════════════════
-- 00268: powiadomienia od biura nie dla jego pracowników i rodzaj firmy
-- klienta (zadanie Z-109).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: dwie nowe funkcje i nowe ciało
-- app_notification_publish (00188) z tą samą sygnaturą. Bez zmiany tabel
-- i danych. Potrzebuje 00243 i 00249.
--
-- 1. app_notification_publish: pytania (biuro_pytania) i kwoty (biuro_kwoty)
--    od biura omijają pracowników biura, które prowadzi tę firmę. Mają
--    membership w firmie klienta, więc dostawali w dzwonku własne pytania.
--    Pracownik innego biura jest tu zwykłym członkiem i dostaje je dalej.
--    Rola w firmie nic nie zmienia: pracownik biura jest pracownikiem także we
--    własnej firmie, tak samo jak przy oznaczaniu zapłaty (klient_oznacz_zaplacone,
--    00245). biuro_pracownicy nie ma stanu „nieaktywny”: kto odszedł, nie ma wiersza.
--    Pozostałe rodzaje idą do każdego aktywnego członka, jak w 00188.
-- 2. biuro_firmy_z_odbiorca(p_tenants): firmy z listy, w których taki wpis ma
--    kto dostać. Bez tego firma, w której jest na razie tylko pracownik biura,
--    byłaby na zawsze na liście zaległych powiadomień o kwotach.
-- 3. biuro_rodzaj_klienta(p_tenant): „dzialalnosc” albo „spolka”. Kto pyta,
--    ten sam warunek co w biuro_klienta (00246); obcy dostaje NULL, tak samo
--    jak przy firmie bez biura. Najwyżej jeden wiersz, bo
--    biuro_klienci.tenant_id jest UNIQUE (00243). Osobna funkcja, bo nowa kolumna w wyniku
--    biuro_klienta wymagałaby jej usunięcia.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.app_notification_publish(
  p_tenant_id UUID,
  p_kind TEXT,
  p_object_key TEXT,
  p_title TEXT,
  p_body TEXT DEFAULT NULL,
  p_link TEXT DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_created INTEGER;
BEGIN
  INSERT INTO public.app_notifications (tenant_id, user_id, kind, object_key, title, body, link)
  SELECT p_tenant_id, m.user_id, p_kind, p_object_key, p_title, p_body, p_link
    FROM public.memberships AS m
   WHERE m.organization_id = p_tenant_id
     AND m.status = 'active'
     AND (
       p_kind NOT IN ('biuro_pytania', 'biuro_kwoty')
       OR NOT EXISTS (
         SELECT 1
           FROM public.biuro_klienci AS k
           JOIN public.biuro_pracownicy AS p ON p.biuro_id = k.biuro_id
          WHERE k.tenant_id = p_tenant_id AND p.user_id = m.user_id
       )
     )
  ON CONFLICT ON CONSTRAINT app_notifications_klucz_unikalny DO NOTHING;
  GET DIAGNOSTICS v_created = ROW_COUNT;
  RETURN v_created;
END;
$$;

CREATE OR REPLACE FUNCTION public.biuro_firmy_z_odbiorca(p_tenants UUID[])
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT DISTINCT m.organization_id
    FROM public.memberships AS m
   WHERE m.organization_id = ANY (p_tenants)
     AND m.status = 'active'
     AND NOT EXISTS (
       SELECT 1
         FROM public.biuro_klienci AS k
         JOIN public.biuro_pracownicy AS p ON p.biuro_id = k.biuro_id
        WHERE k.tenant_id = m.organization_id AND p.user_id = m.user_id
     );
$$;

CREATE OR REPLACE FUNCTION public.biuro_rodzaj_klienta(p_tenant UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT k.rodzaj
    FROM public.biuro_klienci AS k
   WHERE k.tenant_id = p_tenant
     AND (public.is_member_of(p_tenant) OR auth.role() = 'service_role');
$$;

COMMENT ON FUNCTION public.app_notification_publish(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) IS
  'Dzwonek (00188, 00268): wpis dla każdego aktywnego członka firmy; biuro_pytania i biuro_kwoty bez pracowników biura, które ją prowadzi. ON CONFLICT DO NOTHING na kluczu (odbiorca, firma, rodzaj, obiekt). Tylko service_role.';
COMMENT ON FUNCTION public.biuro_firmy_z_odbiorca(UUID[]) IS
  '00268: firmy z listy, które mają aktywnego członka spoza biura, które je prowadzi. Tylko service_role.';
COMMENT ON FUNCTION public.biuro_rodzaj_klienta(UUID) IS
  '00268: rodzaj firmy u jej biura (dzialalnosc albo spolka) dla jej aktywnego członka i dla zadań w tle; NULL bez biura albo bez dostępu.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.app_notification_publish(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_firmy_z_odbiorca(UUID[]) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.biuro_rodzaj_klienta(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.app_notification_publish(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.biuro_firmy_z_odbiorca(UUID[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.biuro_rodzaj_klienta(UUID) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
