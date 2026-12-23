-- ═══════════════════════════════════════════════════════════════
-- 00246: karta FLO i decyzja klienta w jednej transakcji (zadanie Z-067).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: dwie nowe kolumny bez wartości
-- i jedna nowa funkcja. Stary kod działa dalej bez nich.
--
-- Zamknięcie karty (flo_proposals) i zapis decyzji (flo_decisions) były dwoma
-- zapisami z aplikacji. Przerwa między nimi zostawiała kartę zamkniętą bez
-- decyzji, więc agent wracał ze sprawą, którą klient już zamknął, a dwie
-- decyzje naraz czytały ten sam licznik i jedna z nich ginęła.
-- ═══════════════════════════════════════════════════════════════

-- Kto i kiedy odrzucił kartę; wzór: approved_by i approved_at z 00061.
ALTER TABLE public.flo_proposals
  ADD COLUMN IF NOT EXISTS dismissed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMPTZ;

-- Zwraca true, gdy zamknęła kartę. false znaczy: karty nie ma, jest cudza albo
-- ma inny stan niż p_from_status, i nic się nie zapisało.
--
-- p_decision:
--   accepted        wykonana: licznik przyjęć rodzaju i sprawy +1, odrzucenia
--                   i cisza obu od zera; p_payload dokłada się do ładunku karty
--   not_now         odrzucenie sprawy: licznik +1, od p_mute_after cisza
--   never           cisza w całym rodzaju od razu
--   never_subject   cisza w tej sprawie od razu
--   silence_subject cisza w tej sprawie, która NIE jest odmową: nie zmienia
--                   dismissed ani last_at, więc nie liczy się do odrzuceń,
--                   po których milknie cały rodzaj (silenceVerdict)
--
-- Progi (p_mute_after, p_mute_until) i czas podaje wywołanie: stałe mieszkają
-- w lib/flo/decisions.ts. Blokady zawsze w kolejności: karta, rodzaj, sprawa.
CREATE OR REPLACE FUNCTION public.flo_close_proposal(
  p_proposal_id UUID,
  p_tenant_id UUID,
  p_from_status TEXT,
  p_decision TEXT,
  p_user_id UUID,
  p_now TIMESTAMPTZ,
  p_mute_after INTEGER,
  p_mute_until TIMESTAMPTZ,
  p_payload JSONB DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_accepted BOOLEAN := p_decision = 'accepted';
  v_kind TEXT;
  v_topic TEXT;
  v_key TEXT;
BEGIN
  -- Nieznana decyzja albo brak progu to błąd wywołania, nie „nie teraz”.
  IF p_decision IS NULL
     OR p_decision NOT IN ('accepted', 'not_now', 'never', 'never_subject', 'silence_subject') THEN
    RAISE EXCEPTION 'flo_close_proposal: nieznana decyzja' USING ERRCODE = '22023';
  END IF;
  IF p_now IS NULL OR p_mute_after IS NULL OR p_mute_until IS NULL
     OR (NOT v_accepted AND p_user_id IS NULL) THEN
    RAISE EXCEPTION 'flo_close_proposal: brak osoby, czasu albo progu' USING ERRCODE = '22023';
  END IF;

  -- payload jest NOT NULL (00061), więc zapis cofnięcia nie zginie w NULL || jsonb.
  -- dismissed_reason to TEXT bez CHECK (00061): 'silence_subject' nie wymaga zmiany.
  UPDATE public.flo_proposals AS p SET
    status = CASE WHEN v_accepted THEN 'done' ELSE 'dismissed' END,
    executed_at = CASE WHEN v_accepted THEN p_now ELSE p.executed_at END,
    payload = CASE WHEN v_accepted THEN p.payload || COALESCE(p_payload, '{}'::jsonb) ELSE p.payload END,
    dismissed_reason = CASE WHEN v_accepted THEN p.dismissed_reason ELSE p_decision END,
    dismissed_by = CASE WHEN v_accepted THEN p.dismissed_by ELSE p_user_id END,
    dismissed_at = CASE WHEN v_accepted THEN p.dismissed_at ELSE p_now END
  WHERE p.id = p_proposal_id
    AND p.tenant_id = p_tenant_id
    AND p.status = p_from_status
  RETURNING p.kind, p.topic_key INTO v_kind, v_topic;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_accepted THEN
    FOREACH v_key IN ARRAY ARRAY[v_kind, v_topic] LOOP
      INSERT INTO public.flo_decisions AS d (tenant_id, kind, accepted, dismissed, muted_until, last_at)
      VALUES (p_tenant_id, v_key, 1, 0, NULL, p_now)
      ON CONFLICT (tenant_id, kind) DO UPDATE SET
        accepted = d.accepted + 1,
        dismissed = 0,
        muted_until = NULL,
        last_at = p_now;
    END LOOP;

  ELSIF p_decision = 'not_now' THEN
    INSERT INTO public.flo_decisions AS d (tenant_id, kind, accepted, dismissed, muted_until, last_at)
    VALUES (p_tenant_id, v_topic, 0, 1, CASE WHEN p_mute_after <= 1 THEN p_mute_until END, p_now)
    ON CONFLICT (tenant_id, kind) DO UPDATE SET
      dismissed = d.dismissed + 1,
      muted_until = CASE WHEN d.dismissed + 1 >= p_mute_after THEN p_mute_until ELSE d.muted_until END,
      last_at = p_now;

  ELSIF p_decision = 'silence_subject' THEN
    INSERT INTO public.flo_decisions AS d (tenant_id, kind, accepted, dismissed, muted_until, last_at)
    VALUES (p_tenant_id, v_topic, 0, 0, p_mute_until, p_now)
    ON CONFLICT (tenant_id, kind) DO UPDATE SET
      muted_until = p_mute_until;

  ELSE
    INSERT INTO public.flo_decisions AS d (tenant_id, kind, accepted, dismissed, muted_until, last_at)
    VALUES (
      p_tenant_id, CASE WHEN p_decision = 'never' THEN v_kind ELSE v_topic END,
      0, p_mute_after, p_mute_until, p_now
    )
    ON CONFLICT (tenant_id, kind) DO UPDATE SET
      dismissed = GREATEST(d.dismissed, p_mute_after),
      muted_until = p_mute_until,
      last_at = p_now;
  END IF;

  RETURN true;
END;
$$;

COMMENT ON FUNCTION public.flo_close_proposal(UUID, UUID, TEXT, TEXT, UUID, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ, JSONB) IS
  'Zamknięcie karty FLO i zapis decyzji w jednej transakcji (Z-067, 00246). Tylko backend (service_role).';

REVOKE ALL ON FUNCTION public.flo_close_proposal(UUID, UUID, TEXT, TEXT, UUID, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.flo_close_proposal(UUID, UUID, TEXT, TEXT, UUID, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ, JSONB)
  TO service_role;

NOTIFY pgrst, 'reload schema';
