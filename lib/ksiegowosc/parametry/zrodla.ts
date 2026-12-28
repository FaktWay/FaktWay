/**
 * Źródła urzędowe parametrów. Odczytane 5.11.2026 w kroku K1 (przeglądarka,
 * pełny tekst stron), chyba że przy liczbie podano inaczej.
 */

export const ODCZYT_K1 = '2026-11-05';

export const ZUS_SKLADKI_2026 =
  'ZUS, „Wysokość składek za osoby prowadzące działalność gospodarczą” (2.02.2026), ' +
  'https://www.zus.pl/baza-wiedzy/skladki-wskazniki-odsetki/skladki/wysokosc-skladek-na-ubezpieczenia-spoleczne';

export const ZUS_KOMUNIKAT_2026 =
  'ZUS, „Nowe wysokości składek na ubezpieczenia społeczne w 2026 r.” (30.12.2025), ' +
  'https://www.zus.pl/-/nowe-wysoko%C5%9Bci-sk%C5%82adek-na-ubezpieczenia-spo%C5%82eczne-w-2026-r.';

export const ZUS_TERMINY =
  'ZUS, „Nowe terminy opłacania składek” (20. dzień miesiąca dla JDG od 2022 r.), ' +
  'https://www.zus.pl/-/nowe-terminy-oplacania-skladek';

export const PIT_STAWKI_I_LIMITY =
  'podatki.gov.pl, „Stawki i limity” (15.12.2025), https://podatki.gov.pl/podatki-firmowe/pit/stawki-i-limity/';

export const ODLICZENIE_ZDROWOTNEJ =
  'podatki.gov.pl, „Odliczenie składek na ubezpieczenie zdrowotne PIT” (aktualizacja 5.11.2026), ' +
  'https://podatki.gov.pl/ulgi-i-odliczenia/odliczenie-skladek-na-ubezpieczenie-zdrowotne-pit';

export const LIMIT_VAT =
  'art. 113 ust. 1 ustawy o VAT (240 000 zł od 1.01.2026); biznes.gov.pl, „Kto musi płacić VAT”, ' +
  'https://www.biznes.gov.pl/pl/portal/00246';

/**
 * Akty, z których są liczby składek ZUS (2026 r.) i zdrowotnej (teksty jednolite, odczyt
 * 23.12.2026). Strony ZUS wyżej są kontrolą pomocniczą, nie źródłem tych liczb.
 */
export const ODCZYT_SKLADEK = '2026-12-23';

export const USTAWA_SUS = 'ustawa o systemie ubezpieczeń społecznych (t.j. Dz.U. 2026 poz. 1474)';

export const USTAWA_WYPADKOWA =
  'ustawa o ubezpieczeniu społecznym z tytułu wypadków przy pracy i chorób zawodowych (t.j. Dz.U. 2025 poz. 1644)';

export const USTAWA_ZDROWOTNA =
  'ustawa o świadczeniach opieki zdrowotnej finansowanych ze środków publicznych (t.j. Dz.U. 2025 poz. 1461)';

export const PRAWO_PRZEDSIEBIORCOW = 'Prawo przedsiębiorców (t.j. Dz.U. 2026 poz. 1484)';

/** Odczyt 25.12.2026, s. 9-10. Wskazówka, nie przepis: ustawa nie mówi, co z niepełnym miesiącem startu. */
export const PORADNIK_ZUS_ULGA =
  'ZUS, poradnik o ubezpieczeniach osób prowadzących pozarolniczą działalność, Warszawa 2026, ' +
  'https://www.zus.pl/documents/10182/167567/Poradnik_pozarolnicza_dzialalnosc.pdf/253af031-8550-40d2-b261-29e5fe81769c';

export const PLACA_MINIMALNA_2026 = 'Rozporządzenie Rady Ministrów z 11.09.2025, Dz.U. 2025 poz. 1242, § 1';

export const PLACA_MINIMALNA_2027 =
  'Rozporządzenie Rady Ministrów z 14.09.2026, Dz.U. 2026 poz. 1213, § 1, ' +
  'https://isap.sejm.gov.pl/isap.nsf/download.xsp/WDU20260001213/O/D20261213.pdf';

/** Stopa na 2027 r. jest bez wartości (Z-023): pełnych składek tego roku nie pokazujemy, dopóki jej nie ma. Stopa na 2026 r. (R-0096-v2) stoi w 2026.ts. */
export const BRAK_STOPY_FUNDUSZU_PRACY =
  'Fundusz Pracy i Fundusz Solidarnościowy: stawkę ustala co roku ustawa budżetowa, a na 2027 r. zatwierdzonej reguły jeszcze nie ma.';

/** Rok bez komunikatu na ten rok: liczba przeniesiona z ustawy, `pewnosc: 'srednia'`. */
export const BEZ_ZAPOWIEDZI_ZMIAN =
  'stawka ustawowa; w źródłach odczytanych 5.11.2026 brak zapowiedzi zmiany na 2027 r.';
