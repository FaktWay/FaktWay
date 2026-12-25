-- ═══════════════════════════════════════════════════════════════
-- 00276: flaga pytań od biura w aplikacji klienta (zadanie Z-007).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Dodaje tylko jeden wyłączony wiersz
-- w global_feature_flags. Bez tabel, kolumn i zmian istniejących danych.
--
-- WŁĄCZNIK, nie hamulec: brak wiersza, false albo błąd odczytu znaczą, że
-- GET /api/mobile/v1/biuro/pytania oddaje pustą listę i „wyłączone”.
-- ═══════════════════════════════════════════════════════════════

INSERT INTO public.global_feature_flags (flag, enabled, note)
VALUES (
  'pytaniaKlientaEnabled',
  false,
  'Pytania od biura w aplikacji klienta (Z-007, migracja 00276). false albo brak wiersza = wyłączone.'
)
ON CONFLICT (flag) DO NOTHING;
