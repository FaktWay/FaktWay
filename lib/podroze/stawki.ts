import { liczba } from '@/lib/ksiegowosc/parametry/liczba';
import type { Liczba, Sprawdzenie } from '@/lib/ksiegowosc/parametry/typy';

/**
 * Rejestr stawek podróży służbowej w kraju (krok 3.8 cz. 3, ryzyko R1).
 *
 * Źródło: rozporządzenie Ministra Pracy i Polityki Społecznej z 29.01.2013
 * w sprawie należności przysługujących pracownikowi zatrudnionemu w państwowej
 * lub samorządowej jednostce sfery budżetowej z tytułu podróży służbowej
 * (Dz.U. 2013 poz. 167). Dla pracodawców spoza sfery budżetowej stawki
 * ustala układ, regulamin albo umowa, a rozporządzenie służy za wzorzec
 * i granicę kosztów (art. 775 § 3 Kodeksu pracy). Treść paragrafów
 * przytoczona z pamięci, pewność średnia: księgowa potwierdza przed
 * włączeniem u klientów (`sprawdzila: null`). Stawek zagranicznych tu nie ma
 * (każdy kraj ma własną, tabela w załączniku rozporządzenia): kalkulator
 * odmawia z wyjściem, zamiast zgadywać.
 *
 * Wszystkie liczby tylko tutaj (kwoty w groszach, udziały w punktach
 * bazowych, 1 pb = 0,01 %), żeby kod liczący nie miał stawek na sztywno.
 */

const ZRODLO =
  'Rozporządzenie MPiPS z 29.01.2013 (Dz.U. 2013 poz. 167), https://isap.sejm.gov.pl/isap.nsf/DocDetails.xsp?id=WDU20130000167';
const ODCZYT = '2026-11-29';

export type KluczStawkiPodrozy =
  | 'dietaKrajowa'
  | 'dietaProgPoczatek'
  | 'dietaProgPelna'
  | 'dietaUdzialDoOsmiu'
  | 'dietaUdzialPonadOsiem'
  | 'dietaUdzialPoDobie'
  | 'sniadanieUdzial'
  | 'obiadUdzial'
  | 'kolacjaUdzial'
  | 'noclegRyczaltUdzial'
  | 'noclegLimitUdzial'
  | 'dojazdyRyczaltUdzial';

export interface RejestrStawekPodrozy {
  liczby: { readonly [K in KluczStawkiPodrozy]: Liczba };
  sprawdzila: Sprawdzenie | null;
}

const p = (w: number, j: 'gr' | 'pb' | 'mies', par: string, uw?: string): Liczba =>
  liczba(w, j, `${ZRODLO}, ${par}`, 'srednia', { odczyt: ODCZYT, ...(uw ? { uwagi: uw } : {}) });

export const STAWKI_PODROZY_2026: RejestrStawekPodrozy = {
  liczby: {
    dietaKrajowa: p(4500, 'gr', '§ 2 pkt 1 (dieta 45 zł na dobę)'),
    // Progi godzinowe: rejestr nie ma jednostki godzin, więc zapis w setnych godziny w polu 'pb' (8 h = 800, 12 h = 1200).
    dietaProgPoczatek: p(800, 'pb', '§ 7 ust. 1 pkt 1-2 (8 godzin; wartość w setnych godziny)'),
    dietaProgPelna: p(1200, 'pb', '§ 7 ust. 1 pkt 2-3 (12 godzin; wartość w setnych godziny)'),
    dietaUdzialDoOsmiu: p(5000, 'pb', '§ 7 ust. 1 pkt 2 i ust. 2 pkt 1 (50 % diety)'),
    dietaUdzialPonadOsiem: p(10000, 'pb', '§ 7 ust. 1 pkt 3 i ust. 2 pkt 2 (100 % diety)'),
    dietaUdzialPoDobie: p(10000, 'pb', '§ 7 ust. 2 (100 % diety za pełną dobę)'),
    sniadanieUdzial: p(2500, 'pb', '§ 8 ust. 2 (25 % diety)'),
    obiadUdzial: p(5000, 'pb', '§ 8 ust. 2 (50 % diety)'),
    kolacjaUdzial: p(2500, 'pb', '§ 8 ust. 2 (25 % diety)'),
    noclegRyczaltUdzial: p(15000, 'pb', '§ 9 ust. 1 (ryczałt 150 % diety)'),
    noclegLimitUdzial: p(200000, 'pb', '§ 9 ust. 2 (rachunek do 20-krotności diety)'),
    dojazdyRyczaltUdzial: p(2000, 'pb', '§ 10 ust. 1 (ryczałt 20 % diety za dobę)'),
  },
  sprawdzila: null,
};

/** Źródło do wyświetlenia w rozliczeniu. */
export const ZRODLO_STAWEK_PODROZY = ZRODLO;
