-- ═══════════════════════════════════════════════════════════════
-- 00280: odrzucenie karty FLO tylko w tej treści, którą klient widział (Z-052).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa funkcja, bez zmian
-- w tabelach, danych i w flo_close_proposal (00247). Stary kod działa dalej bez niej.
--
-- Odpowiedź „Nie mam tych dokumentów” z aplikacji ucisza sprawę. Aplikacja
-- sprawdzała wersję karty odczytem przed zapisem, więc gdy flo.tick w tej
-- chwili dopisał kolejnego sprzedawcę, cisza objęła też dokument, o który
-- klient nie był pytany. Porównanie i zamknięcie są teraz jedną transakcją.
-- ═══════════════════════════════════════════════════════════════

-- p_expected: treść karty z odczytu, pola objęte wersją z aplikacji
-- (proposalApprovalVersion w lib/flo/approval-version.ts), które może zmienić
-- odświeżenie karty. FOR UPDATE czeka na trwające odświeżenie i sprawdza warunek
-- na nowym wierszu, a potem trzyma kartę do końca transakcji. Zwykłe „=” wystarcza:
-- wszystkie porównywane kolumny są NOT NULL od 00061.
--
-- Zwraca true, gdy zamknęła kartę. false znaczy: karty nie ma, jest cudza, nie
-- jest otwarta albo ma już inną treść, i nic się nie zapisało.
CREATE OR REPLACE FUNCTION public.flo_dismiss_unchanged_proposal(
  p_expected JSONB,
  p_proposal_id UUID,
  p_tenant_id UUID,
  p_decision TEXT,
  p_user_id UUID,
  p_now TIMESTAMPTZ,
  p_mute_after INTEGER,
  p_mute_until TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  -- Niepełna treść to błąd wywołania, nie „karta się zmieniła”.
  IF p_expected IS NULL OR NOT (p_expected ?& ARRAY[
    'title', 'body', 'payload', 'evidence', 'fingerprint', 'expires_at', 'priority'
  ]) THEN
    RAISE EXCEPTION 'flo_dismiss_unchanged_proposal: brak treści karty' USING ERRCODE = '22023';
  END IF;
  IF p_decision = 'accepted' THEN
    RAISE EXCEPTION 'flo_dismiss_unchanged_proposal: zgoda idzie przez wykonanie' USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.flo_proposals AS p
  WHERE p.id = p_proposal_id
    AND p.tenant_id = p_tenant_id
    AND p.status = 'open'
    AND p.title = p_expected ->> 'title'
    AND p.body = p_expected ->> 'body'
    AND p.payload = p_expected -> 'payload'
    AND p.evidence = p_expected -> 'evidence'
    AND p.fingerprint = p_expected ->> 'fingerprint'
    AND p.expires_at = (p_expected ->> 'expires_at')::TIMESTAMPTZ
    AND p.priority = (p_expected ->> 'priority')::SMALLINT
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  RETURN public.flo_close_proposal(
    p_proposal_id, p_tenant_id, 'open', p_decision, p_user_id, p_now, p_mute_after, p_mute_until, NULL
  );
END;
$$;

COMMENT ON FUNCTION public.flo_dismiss_unchanged_proposal(JSONB, UUID, UUID, TEXT, UUID, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ) IS
  'Odrzucenie karty FLO tylko w treści, którą klient widział (Z-052, 00280). Tylko backend (service_role).';

REVOKE ALL ON FUNCTION public.flo_dismiss_unchanged_proposal(JSONB, UUID, UUID, TEXT, UUID, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.flo_dismiss_unchanged_proposal(JSONB, UUID, UUID, TEXT, UUID, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ)
  TO service_role;

NOTIFY pgrst, 'reload schema';
