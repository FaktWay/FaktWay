-- ═══════════════════════════════════════════════════════════════
-- 00274: wynik kontroli pliku JPK_V7M z programu biura (zadanie Z-037).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa tabela i jedna nowa
-- funkcja, bez zmiany istniejących tabel i danych. Potrzebuje 00163 i 00244.
--
-- Zostają same liczby i skrót pliku. Nie ma tu treści pliku, numerów faktur
-- ani kontrahentów, a więzy przyjmują tylko liczby i 64 znaki szesnastkowe.
--
-- Każda kontrola to nowy wiersz, a lista kontrolna pokazuje ostatni. Ponowiony
-- zapis dopisuje taki sam wiersz, więc niczego nie zmienia.
--
-- Wynik należy do biura, które wgrało plik: po zmianie biura nowe go nie widzi,
-- bo porównanie dotyczyło innego programu. Dlatego znika razem z biurem.
--
-- Liczby podaje serwer aplikacji, który sam porównuje plik z fakturami. Pracownik
-- biura może zawołać funkcję wprost, ale tylko dla swojego klienta: to notatka
-- jego biura, której klient nie widzi i od której nic nie zależy (nie blokuje
-- zatwierdzenia miesiąca). Ta sama granica co w 00244 i 00245.
--
-- Zapis i odczyt wymagają tego samego kroku kodu co trasa (requireVerifiedUser):
-- konto z włączonym 2FA musi podać kod, konto bez 2FA działa dalej. Samo „aal2”
-- odcięłoby konta bez 2FA, stąd session_may_grant_access() z 00163.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.biuro_kontrole_jpk (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  biuro_id UUID NOT NULL REFERENCES public.biura(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  miesiac DATE NOT NULL,
  kto UUID REFERENCES public.users(id) ON DELETE SET NULL,
  kiedy TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 'ocena': reguła R-0092-v8 (spółka); 'dopasowanie': same numery i kwoty (działalność).
  tryb TEXT NOT NULL,
  faktur INTEGER NOT NULL,
  zgodnych INTEGER NOT NULL,
  bledow INTEGER NOT NULL,
  niezgodnych_kwot INTEGER NOT NULL,
  do_sprawdzenia INTEGER NOT NULL,
  informacji INTEGER NOT NULL,
  -- Wiersze pliku, do których firma nie ma faktury; poza liczbą faktur.
  wierszy_do_sprawdzenia INTEGER NOT NULL,
  -- Ile faktur miesiąca znał program w chwili kontroli: z różnicy widać, ile doszło po niej.
  faktur_miesiaca INTEGER NOT NULL,
  plik_sha256 TEXT NOT NULL,
  CONSTRAINT biuro_kontrole_jpk_miesiac_check CHECK (isfinite(miesiac) AND EXTRACT(DAY FROM miesiac) = 1),
  CONSTRAINT biuro_kontrole_jpk_tryb_check CHECK (tryb IN ('ocena', 'dopasowanie')),
  CONSTRAINT biuro_kontrole_jpk_liczby_check CHECK (
    LEAST(zgodnych, bledow, niezgodnych_kwot, do_sprawdzenia, informacji, wierszy_do_sprawdzenia, faktur_miesiaca) >= 0
    AND faktur::bigint = zgodnych::bigint + bledow + niezgodnych_kwot + do_sprawdzenia + informacji
  ),
  CONSTRAINT biuro_kontrole_jpk_plik_check CHECK (plik_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS idx_biuro_kontrole_jpk_ostatnia ON public.biuro_kontrole_jpk(tenant_id, miesiac, kiedy DESC);
CREATE INDEX IF NOT EXISTS idx_biuro_kontrole_jpk_biuro ON public.biuro_kontrole_jpk(biuro_id);

CREATE OR REPLACE FUNCTION public.biuro_zapisz_kontrole_jpk(
  p_tenant UUID,
  p_miesiac DATE,
  p_tryb TEXT,
  p_faktur INTEGER,
  p_zgodnych INTEGER,
  p_bledow INTEGER,
  p_niezgodnych_kwot INTEGER,
  p_do_sprawdzenia INTEGER,
  p_informacji INTEGER,
  p_wierszy_do_sprawdzenia INTEGER,
  p_faktur_miesiaca INTEGER,
  p_plik_sha256 TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_biuro UUID;
  v_znany BOOLEAN;
BEGIN
  -- Nieistniejąca firma daje tę samą odmowę co cudza.
  SELECT f.biuro_id INTO v_biuro FROM public.moi_klienci_biura() AS f WHERE f.tenant_id = p_tenant;
  IF v_biuro IS NULL OR NOT public.session_may_grant_access() THEN
    RAISE EXCEPTION 'insufficient_role' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.biuro_kontrole_jpk AS k
     WHERE k.tenant_id = p_tenant AND k.miesiac = p_miesiac AND k.biuro_id = v_biuro AND k.plik_sha256 = p_plik_sha256
  ) INTO v_znany;

  -- Zły miesiąc, tryb, liczby i skrót odrzucają więzy tabeli.
  INSERT INTO public.biuro_kontrole_jpk
         (biuro_id, tenant_id, miesiac, kto, tryb, faktur, zgodnych, bledow, niezgodnych_kwot,
          do_sprawdzenia, informacji, wierszy_do_sprawdzenia, faktur_miesiaca, plik_sha256)
  VALUES (v_biuro, p_tenant, p_miesiac, v_user, p_tryb, p_faktur, p_zgodnych, p_bledow, p_niezgodnych_kwot,
          p_do_sprawdzenia, p_informacji, p_wierszy_do_sprawdzenia, p_faktur_miesiaca, p_plik_sha256);

  -- Jeden wpis na plik: ponowny zapis (np. po zmianie potwierdzeń) nie zaśmieca dziennika firmy.
  IF v_znany THEN RETURN; END IF;

  -- Bez liczb: dziennik widzi klient, a wynik jest tylko dla biura.
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  VALUES (
    p_tenant, v_user, 'biuro.jpk_checked', 'tenant', p_tenant,
    jsonb_build_object('miesiac', p_miesiac)
  );
END;
$$;

COMMENT ON TABLE public.biuro_kontrole_jpk IS
  '00274: wyniki kontroli pliku JPK_V7M z programu biura: same liczby i skrót pliku. Widzi je tylko biuro, które je zapisało.';
COMMENT ON FUNCTION public.biuro_zapisz_kontrole_jpk(UUID, DATE, TEXT, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, TEXT) IS
  '00274: dopisuje wynik kontroli JPK_V7M; tylko pracownik biura z aktywnym membership w firmie, po kroku kodu, gdy ma 2FA.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_zapisz_kontrole_jpk(UUID, DATE, TEXT, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_zapisz_kontrole_jpk(UUID, DATE, TEXT, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, TEXT) TO authenticated;

ALTER TABLE public.biuro_kontrole_jpk ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.biuro_kontrole_jpk FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.biuro_kontrole_jpk TO authenticated;

DROP POLICY IF EXISTS biuro_kontrole_jpk_select ON public.biuro_kontrole_jpk;
CREATE POLICY biuro_kontrole_jpk_select ON public.biuro_kontrole_jpk
  FOR SELECT TO authenticated
  USING (
    (tenant_id, biuro_id) IN (SELECT f.tenant_id, f.biuro_id FROM public.moi_klienci_biura() AS f)
    AND (SELECT public.session_may_grant_access())
  );

NOTIFY pgrst, 'reload schema';
