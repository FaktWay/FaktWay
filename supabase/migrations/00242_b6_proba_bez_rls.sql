-- ═══════════════════════════════════════════════════════════════
-- 00242: PLIK PRÓBNY etapu 0, B6. NIE SCALAĆ, NIE WGRYWAĆ.
--
-- KIEDY WGRAĆ: PRZED wdrożeniem, ale nigdy: plik istnieje tylko w pierwszym
-- commicie szkicu PR, żeby pokazać, że tests/rls-pokrycie.test.ts zatrzymuje
-- tabelę bez RLS w jobie CI „RLS isolation” (lokalny Supabase). Drugi commit
-- tego PR usuwa plik. Nie trafia do main i nie jest wgrywany na żaden serwer.
-- ═══════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.b6_proba_bez_rls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  notatka TEXT
);
