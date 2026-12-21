-- ═══════════════════════════════════════════════════════════════
-- 00226: stany akceptacji kosztów hurtem (plan
-- docs/koordynacja/PLAN-KOMPLETNA-APLIKACJA.md, krok 6.2, część 5b)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, po 00214 (czysto addytywna: trzy nowe
-- funkcje, bez tabel, bez zmiany danych i istniejących funkcji). Bez tej
-- migracji lista kosztów pokazuje komunikat „Nie udało się sprawdzić
-- akceptacji kosztów” (kolumny i filtra akceptacji nie ma, reszta listy działa
-- bez zmian), a portal księgowej pokazuje przy każdym koszcie „Stan akceptacji
-- niedostępny”.
--
-- Co robi: ta sama reguła stanu co ekran kosztu (expense_acceptance_state,
-- 00214), liczona dla wielu kosztów naraz:
--  1. expense_acceptance_status(decyzja, czy_aktualna): jedna reguła w bazie.
--     Brak decyzji to awaiting; decyzja dla bieżącej treści kosztu (odcisk się
--     zgadza) to accepted albo needs_changes; decyzja dla innej treści to
--     changed_after_acceptance albo changed_after_needs_changes. Niezmiennik 3
--     z 00214: akceptacja dotyczy treści, którą księgowa widziała.
--  2. expense_acceptance_list_states(p_expense_ids): dla listy kosztów w
--     aplikacji. SECURITY INVOKER, więc RLS czytającego i aktywna firma
--     (koszt spoza firmy nie wraca w wyniku). Najwyżej 1000 identyfikatorów.
--  3. portal_expense_acceptance_states(p_tenant_id, p_expense_ids): dla portalu
--     księgowej (token, bez sesji). SECURITY DEFINER, EXECUTE tylko
--     service_role, a firmę podaje kod z wiersza dostępu do portalu, nigdy
--     z adresu; zwraca tylko koszty tej firmy. Bez powodu „Do poprawy” (ten
--     jest dla firmy), tylko stan.
-- Akceptacja pozostaje informacyjna: żadna z tych funkcji niczego nie zapisuje
-- i nie zmienia kosztu, KPiR, VAT ani raportów.
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.expense_acceptance_status(p_decision TEXT, p_is_current BOOLEAN)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_decision IS NULL THEN 'awaiting'
    WHEN COALESCE(p_is_current, false) THEN p_decision
    WHEN p_decision = 'accepted' THEN 'changed_after_acceptance'
    ELSE 'changed_after_needs_changes'
  END;
$$;

COMMENT ON FUNCTION public.expense_acceptance_status(TEXT, BOOLEAN) IS
  'Akceptacja kosztu (00226): stan dla ekranu z decyzji i tego, czy dotyczy bieżącej treści kosztu (ta sama reguła co acceptanceStatus w lib/expenses/acceptance.ts).';

REVOKE ALL ON FUNCTION public.expense_acceptance_status(TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.expense_acceptance_status(TEXT, BOOLEAN) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.expense_acceptance_list_states(p_expense_ids UUID[])
RETURNS TABLE (expense_id UUID, status TEXT)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF cardinality(p_expense_ids) > 1000 THEN
    RAISE EXCEPTION 'Too many expense ids (max 1000)' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT e.id,
           public.expense_acceptance_status(
             a.decision,
             a.fingerprint = public.expense_acceptance_fingerprint(e)
           )
      FROM public.expenses AS e
      LEFT JOIN public.expense_acceptances AS a
        ON a.expense_id = e.id
       AND a.tenant_id = e.tenant_id
     WHERE e.id = ANY (p_expense_ids)
       AND e.tenant_id = public.get_current_tenant_id();
END;
$$;

COMMENT ON FUNCTION public.expense_acceptance_list_states(UUID[]) IS
  'Akceptacja kosztu (00226): stany wielu kosztów aktywnej firmy dla listy kosztów; z RLS czytającego, najwyżej 1000 identyfikatorów.';

REVOKE ALL ON FUNCTION public.expense_acceptance_list_states(UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.expense_acceptance_list_states(UUID[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.portal_expense_acceptance_states(p_tenant_id UUID, p_expense_ids UUID[])
RETURNS TABLE (expense_id UUID, status TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF cardinality(p_expense_ids) > 1000 THEN
    RAISE EXCEPTION 'Too many expense ids (max 1000)' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT e.id,
           public.expense_acceptance_status(
             a.decision,
             a.fingerprint = public.expense_acceptance_fingerprint(e)
           )
      FROM public.expenses AS e
      LEFT JOIN public.expense_acceptances AS a
        ON a.expense_id = e.id
       AND a.tenant_id = e.tenant_id
     WHERE e.tenant_id = p_tenant_id
       AND e.id = ANY (p_expense_ids);
END;
$$;

COMMENT ON FUNCTION public.portal_expense_acceptance_states(UUID, UUID[]) IS
  'Akceptacja kosztu (00226): stany kosztów jednej firmy dla portalu księgowej; tylko service_role, firma z wiersza dostępu do portalu, bez powodu decyzji.';

REVOKE ALL ON FUNCTION public.portal_expense_acceptance_states(UUID, UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.portal_expense_acceptance_states(UUID, UUID[]) TO service_role;

NOTIFY pgrst, 'reload schema';
