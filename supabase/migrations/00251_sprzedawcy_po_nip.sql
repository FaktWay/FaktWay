-- ═══════════════════════════════════════════════════════════════
-- 00251: lista sprzedawców po NIP z 00034 znika (zadanie Z-082)
--
-- KIEDY WGRAĆ: PRZED wdrożeniem kodu, który zapisuje koszt z metodą
-- rule_global_nip (00242). Stary kod działa po niej bez zmian.
-- DROP/DML: DELETE FROM 18 wierszy listy wspólnej, bo mają złe numery NIP.
-- Wymaga zgody właściciela przed wgraniem. kontrola-migracji.mjs zatrzymuje plik
-- w nocnym wdrożeniu i we wgraj-migracje.sh (docs/runbooks/wgrywanie-migracji.md, zasada 4).
--
-- 00034 wpisała do kpir_global_rules 18 sprzedawców po NIP. Dwanaście numerów
-- ma złą sumę kontrolną, a dwa należą do innych firm niż w opisie: faktura za
-- telefon z KSeF dostawała kategorię „Paliwo” i od razu stan „przejrzana”.
--
-- Znikają tylko te numery. Zostają wiersze po nazwie (keyword) i każdy
-- wiersz po NIP spoza tej listy. Zapisane koszty i reguły firm bez zmian.
-- Drugie wykonanie niczego nie zmienia.
--
-- Przed wgraniem ten warunek w SELECT count(*) daje 18, po wgraniu 0.
-- Wiersze po nazwie: SELECT count(*) FROM public.kpir_global_rules
-- WHERE keyword IS NOT NULL daje przed i po tę samą liczbę (z 00034: 19).
-- ═══════════════════════════════════════════════════════════════

DELETE FROM public.kpir_global_rules
 WHERE nip IN (
  '5260250995',
  '7740001454',
  '7740005374',
  '5862037102',
  '1132026625',
  '5210527477',
  '5210077313',
  '9512029877',
  '7820068262',
  '5252027720',
  '5210008538',
  '5252535079',
  '5252242171',
  '5250007313',
  '5260204110',
  '1130100154',
  '5251006700',
  '5263180409'
);
