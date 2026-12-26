/**
 * Kwoty miesiąca klienta biura (Z-023): jedna lista pozycji dla ekranów biura
 * i klienta. Funkcja czysta: kwot nie liczy, bierze pozycje z wyniku
 * `czytajTenMiesiac` (odczyt dla pracownika biura).
 *
 * - Składki społeczne i zdrowotna: kwota z terminem albo „brak” z powodem.
 *   Zero (np. ulga na start) to kwota, a brak nigdy nie jest zerem.
 * - Podatek dochodowy i VAT liczy biuro w swoim programie, więc ich kwoty nie
 *   wychodzą stąd nigdy, także gdy moduł je policzył.
 * - Składka na Fundusz Pracy (Z-150) wchodzi do kwoty składek ZUS, bo przelew jest jeden. Bez podpisu
 *   sekcji zus albo bez stopy roku „brak” daje już moduł (`brakujace`, `skladkiSpoleczne`).
 * - Składka zdrowotna (Z-102): program nie zna wszystkich składek społecznych
 *   zapłaconych przez klienta ani kosztów z księgi biura. Skala i liniowy
 *   liczą ją od dochodu po ich odjęciu (R-0042-v2), więc zawsze mają „brak”.
 *   Przy ryczałcie zależy od nich tylko próg (R-0041-v1), więc kwota zostaje,
 *   gdy nieznane składki nie mogą go zmienić (`progNiepewny`).
 * - Zwolnienia ze składki zdrowotnej (art. 82 ust. 8-9b ustawy o świadczeniach
 *   opieki zdrowotnej, t.j. Dz.U. 2025 poz. 1461): przy etacie obok i małym
 *   ryczałcie „brak” (`mozliweZwolnienie`), chyba że według ustawień pensja
 *   jest w tym roku wyższa niż najniższa (Z-111). O pozostałych mówi `uwaga`, także
 *   o części etatu z niską pensją, bo taki klient ma w ustawieniach inny etap.
 * - Kwota składek ZUS też ma `uwaga` (`UWAGA_ZUS`). Jest tylko od najniższej
 *   podstawy, przy odpowiedzi „nie” na pytania o wyższą (Z-111) i o inne tytuły (Z-150). Przy etacie
 *   obok zero zależy od pensji, której program nie zna, więc biuro ma „brak” (`BRAK_PRZY_ETACIE`).
 * - Kwota składki zdrowotnej ma `uwaga`: program pomija tylko oznaczoną
 *   sprzedaż rzeczy używanych w firmie, nie zna zawieszenia (Z-087) ani
 *   wyboru przychodu z poprzedniego roku ani składek wyższych niż pełne
 *   za samego klienta (Z-102).
 * - Przychód od stycznia (Z-121): gdy biuro prowadzi firmę dopiero od środka
 *   roku i nie potwierdziło przychodu sprzed współpracy, składka zdrowotna
 *   przy ryczałcie ma „brak”. Wyjątek: znany przychód już jest ponad
 *   najwyższym progiem.
 * - Zaliczka bez dnia wykonania zamówienia (Z-125) nie jest w przychodzie żadnego
 *   miesiąca. Gdy z wartością takich zamówień próg byłby inny, składka zdrowotna
 *   przy ryczałcie ma „brak”, dopóki biuro nie wpisze dnia albo nie sprawdzi zaliczki.
 * - Stawki roku bez podpisu (Z-114): zdanie modułu jest dla klienta, więc biuro
 *   dostaje własne. Stawki sprawdza FaktWay, nie księgowa w biurze.
 * - Kwota wpisana przez biuro z jego programu (Z-103) dochodzi dopiero w `kwota-biura.ts`.
 * - `termin` to dzień po przesunięciu na dzień roboczy, taki przyjmuje
 *   `biuro_zatwierdz_miesiac` (00245).
 */

import { RODZAJE_KWOT, type RodzajKwoty } from '@/lib/biuro/kwoty-zapis';
import type { PrzychodNiepewny, PrzychodOdStycznia } from '@/lib/biuro/przychod-od-stycznia';
import { monthLabel } from '@/lib/expenses/month';
import { formatMoneyPlain, formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { brakujace, NAZWY_SEKCJI, PARAMETRY, parametryRoku, SEKCJE, type NazwaSekcji, type ParametryRoku } from '@/lib/ksiegowosc/parametry';
import type { Forma } from '@/lib/ksiegowosc/profil';
import { pensjaWyzszaNizNajnizsza, zdanieOPensji } from '@/lib/ksiegowosc/skladki-pytania';
import type { DaneMiesiaca } from '@/lib/ksiegowosc/ten-miesiac-dane';
import type { ZaliczkaBezDnia } from '@/lib/ksiegowosc/zaliczki';
import { procentGr } from '@/lib/ksiegowosc/zus';

export const LICZY_PROGRAM = 'liczy Twój program';
export const BEZ_TERMINU = 'Nie znamy terminu tej składki, więc kwoty nie pokazujemy.';
/**
 * Czego program nie wie o podstawie składki zdrowotnej (Z-087, Z-102): ekran
 * pokazuje to przy kwocie, a biuro sprawdza przed zatwierdzeniem. Kwotę ma tu
 * tylko ryczałt. Wybór przychodu z poprzedniego roku: art. 81 ust. 2h ustawy
 * o świadczeniach opieki zdrowotnej (t.j. Dz.U. 2025 poz. 1461); suma przychodów
 * z kilku działalności na ryczałcie: art. 82 ust. 2b.
 */
export const UWAGA_ZDROWOTNEJ =
  'Liczymy tylko przychód zapisany w FaktWay. Przychód sprzed założenia konta, z innego programu albo z drugiej działalności na ryczałcie też wchodzi do progu, a wtedy składka może być wyższa. ' +
  'Pominęliśmy tylko sprzedaż i koszty oznaczone jako rzeczy używane w firmie. Nie wiemy, czy była też inna taka sprzedaż ani czy działalność była w tym roku zawieszona albo zakończona. Każda z tych rzeczy może zmienić tę składkę. ' +
  'Próg składki bierzemy z przychodu tego roku. Klient mógł wybrać przychód z poprzedniego roku, a tego nie wiemy. ' +
  'Przyjęliśmy też, że od stycznia zapłacił najwyżej pełne składki społeczne za siebie. Składki za osoby współpracujące, zaległe, zapłacone z góry, zagraniczne albo od wyższej podstawy mogą obniżyć próg, a o nich nie wiemy. ' +
  'Nie wiemy też, czy klient ma emeryturę lub rentę, umiarkowany albo znaczny stopień niepełnosprawności, niski zasiłek macierzyński albo etat (także część etatu) z pensją nie wyższą niż najniższa. Wtedy, najczęściej przy małym przychodzie, tej składki może nie być.';
/**
 * Czego program nie wie o składkach ZUS (ustawa o systemie ubezpieczeń
 * społecznych, t.j. Dz.U. 2026 poz. 1474). Wyższą podstawę (art. 18 ust. 8,
 * art. 18a ust. 1) wyklucza odpowiedź w ustawieniach (Z-111), a emeryturę, rentę
 * (art. 9 ust. 5) i inne tytuły druga (Z-150). Mniej albo zero: zasiłek (art. 9 ust. 1c,
 * art. 18 ust. 9 i 10), wakacje składkowe (art. 17a), niepełny miesiąc działalności.
 */
export const UWAGA_ZUS =
  'Liczymy od najniższej podstawy, bo w ustawieniach podatkowych na pytanie o wyższą jest odpowiedź „nie”, tak samo jak na pytanie o inne tytuły do ubezpieczeń, emeryturę lub rentę. Nie wiemy, czy klient w tym miesiącu miał prawo do zasiłku albo korzystał z wakacji składkowych ani czy działalność była zawieszona albo zakończona. ' +
  'Każda z tych rzeczy może zmienić tę kwotę, także do zera.';
/** Etat obok (Z-150): przy pensji poniżej płacy minimalnej składki z działalności są obowiązkowe (art. 9 ust. 1a tej ustawy), a R-0096-v2 tej sytuacji nie obejmuje. */
export const BRAK_PRZY_ETACIE =
  'Kwoty składek ZUS nie pokazujemy, bo nie wiemy, ile klient zarobił na etacie w tym miesiącu. Składek z działalności nie ma przy pensji co najmniej równej płacy minimalnej. Przy niższej, na przykład na części etatu albo przy urlopie bezpłatnym, trzeba je zapłacić. Tę kwotę ma program biura, także gdy to 0,00 zł.';
/** Skala i podatek liniowy (Z-102): kwota z samych danych FaktWay byłaby zła, także gdy wychodzi składka najniższa. */
export const BRAK_ZDROWOTNEJ_OD_DOCHODU =
  'Nie znamy kwoty wszystkich zapłaconych składek społecznych ani kosztów i odpisów zapisanych tylko w księdze biura, a od nich zależy dochód, więc kwoty składki zdrowotnej nie pokazujemy. Tę kwotę ma program biura.';
/** Firma z wyłączonym modułem księgowości (Z-133): powód przy obu składkach. */
export const BEZ_WYLICZENIA = 'FaktWay nie liczy składek tej firmy, kwotę wpisuje biuro.';
const BEZ_POZYCJI = 'Nie udało się policzyć tej składki, więc kwoty nie pokazujemy.';

interface StawkiBezPodpisu {
  rok: number;
  sekcja: NazwaSekcji;
}

export type PozycjaSkladki =
  /** `termin`: RRRR-MM-DD. */
  | { rodzaj: RodzajKwoty; stan: 'kwota'; kwotaGr: number; termin: string; uwaga?: string }
  /**
   * `stawki`: powodem jest brak podpisu tych sekcji roku. `miesiacBraku` (RRRR-MM): powodem są
   * braki w księdze, od tego miesiąca (Z-148). `doPotwierdzenia`: kwotę odda potwierdzenie
   * przychodu przez biuro (wyjątek „Przychód od stycznia”). `zaliczki`: kwotę oddadzą dni
   * wykonania albo sprawdzenie tych zaliczek (Z-125).
   */
  | {
      rodzaj: RodzajKwoty;
      stan: 'brak';
      powod: string;
      stawki?: readonly StawkiBezPodpisu[];
      miesiacBraku?: string;
      doPotwierdzenia?: PrzychodNiepewny;
      zaliczki?: readonly ZaliczkaDoSprawdzenia[];
    };

export type PozycjaKlienta =
  | PozycjaSkladki
  | { rodzaj: 'podatek_dochodowy' | 'vat'; stan: 'liczy_program'; tekst: typeof LICZY_PROGRAM };

/** `klucz`: „Sprawdzone” w `biuro_miesiace.sprawdzone_wyjatki`. `trwa`: miesiąc się nie skończył, więc sprawdzenie działa tylko do jego końca. */
export type ZaliczkaDoSprawdzenia = ZaliczkaBezDnia & { klucz: string; trwa: boolean };
/** Zaliczki bez dnia wykonania, których biuro nie sprawdziło w tym miesiącu (Z-125); przy innej formie niż ryczałt lista jest pusta. `sprawdzone` nie zmieniają kwoty, służą tylko do „Cofnij” (Z-147). */
export type ZaliczkiBezDnia = { stan: 'odczytane'; niesprawdzone: readonly ZaliczkaDoSprawdzenia[]; sprawdzone?: readonly ZaliczkaDoSprawdzenia[] } | { stan: 'nieodczytane' };

/** Wynik modułu z tym, czego moduł nie wie o przychodzie. Oba pola są obowiązkowe: bez nich nie wiadomo, czy próg składki zdrowotnej jest dobry. */
export type WyliczenieKlienta =
  /** `forma` (Z-136): z ustawień podatkowych miesiąca, `null` przy wyłączonym module i bez ustawień. Bez pola nie wiadomo, jaka jest. */
  | (Extract<DaneMiesiaca, { ok: false }> & { forma?: Forma | null })
  | (Extract<DaneMiesiaca, { ok: true }> & { przychodOdStycznia: PrzychodOdStycznia; zaliczkiBezDnia: ZaliczkiBezDnia });

export const BRAK_ODCZYTU_POCZATKU =
  'Kwoty składki zdrowotnej nie pokazujemy, bo nie udało się sprawdzić, od kiedy biuro prowadzi firmę i czy w FaktWay jest cały jej przychód od stycznia. Tę kwotę ma program biura.';

export const BRAK_ODCZYTU_ZALICZEK =
  'Kwoty składki zdrowotnej nie pokazujemy, bo nie udało się sprawdzić, czy są zaliczki bez dnia wykonania zamówienia. Tę kwotę ma program biura.';

/** Zaliczka w zdaniu: numer, dzień i kwota. */
export const opisZaliczki = ({ numer, dzien, nettoGr, waluta }: ZaliczkaBezDnia) =>
  `${numer} z ${formatIsoDatePl(dzien)} ${nettoGr === null ? 'bez czytelnej kwoty' : `na ${formatMoneyPlain(nettoGr / 100, waluta)} netto`}`;

/** Tyle zaliczek w zdaniu; wszystkie są na liście „Do obejrzenia”. */
const MAKS_ZALICZEK = 5;

function brakZaliczek(zaliczki: readonly ZaliczkaDoSprawdzenia[], progGr: number): string {
  const jedna = zaliczki.length === 1;
  const reszta = zaliczki.length - MAKS_ZALICZEK;
  const lista = `${zaliczki.slice(0, MAKS_ZALICZEK).map(opisZaliczki).join(', ')}${reszta > 0 ? ` i jeszcze ${reszta}` : ''}`;
  return (
    `Kwoty składki zdrowotnej nie pokazujemy, bo przychód od stycznia może być ponad progiem ${zl(progGr)}: ${jedna ? 'zaliczka' : 'zaliczki'} ${lista} ` +
    `${jedna ? 'nie ma' : 'nie mają'} dnia wykonania zamówienia, więc ${jedna ? 'jej' : 'ich'} nie liczymy. ${jedna ? 'Czeka' : 'Czekają'} na liście „Do obejrzenia”, a kwotę składki ma program biura.`
  );
}

export const brakPrzychodu = ({ rok, odMiesiaca }: PrzychodNiepewny) =>
  `Kwoty składki zdrowotnej nie pokazujemy, bo jej próg zależy od przychodu od 1 stycznia ${rok}, a biuro prowadzi firmę w FaktWay od rozliczenia za ${monthLabel(odMiesiaca)} ` +
  'i nie wiemy, czy jest tu cały wcześniejszy przychód. Potwierdzenie przychodu czeka na liście „Do obejrzenia”, a kwotę ma program biura.';

export function kwotyKlienta(dane: WyliczenieKlienta): PozycjaKlienta[] {
  return [
    ...RODZAJE_KWOT.map((rodzaj) => skladka(dane, rodzaj)),
    { rodzaj: 'podatek_dochodowy', stan: 'liczy_program', tekst: LICZY_PROGRAM },
    { rodzaj: 'vat', stan: 'liczy_program', tekst: LICZY_PROGRAM },
  ];
}

const SEKCJA: Readonly<Record<RodzajKwoty, NazwaSekcji>> = { zus_spoleczne: 'zus', zdrowotna: 'zdrowotna' };

/** Odczyt miesiąca oddaje same zdania, więc powód „niesprawdzone” poznajemy po całym zdaniu z `brakujace`. */
function stawkiBezPodpisu(komunikat: string): StawkiBezPodpisu | null {
  for (const rok of Object.keys(PARAMETRY).map(Number)) {
    const brak = brakujace(rok, SEKCJE).find((b) => b.powod === 'niesprawdzone' && b.komunikat === komunikat);
    if (brak) return { rok, sekcja: brak.sekcja };
  }
  return null;
}

/** Jedno zdanie dla biura, każda sekcja raz, także przy kilku latach (w styczniu zdrowotna przy skali jest z poprzedniego roku). */
function zdanieStawek(wszystkie: readonly StawkiBezPodpisu[]): string {
  const stawki = wszystkie.filter((s, i) => wszystkie.findIndex((t) => t.rok === s.rok && t.sekcja === s.sekcja) === i);
  const lata = [...new Set(stawki.map((s) => s.rok))].map(
    (rok) => `na ${rok} r. (${stawki.filter((s) => s.rok === rok).map((s) => NAZWY_SEKCJI[s.sekcja]).join(' i ')})`,
  );
  return `Stawki ${lata.join(' i ')} sprawdza jeszcze FaktWay, więc ${stawki.length > 1 ? 'tych kwot' : 'tej kwoty'} na razie nie pokazujemy. Biuro nie musi sprawdzać tych stawek.`;
}

/** Powody braków do jednego wiersza, każdy raz; stawki bez podpisu przy obu składkach to jedno zdanie. */
export function powodyBrakow(pozycje: readonly PozycjaKlienta[]): string[] {
  const braki = pozycje.flatMap((p) => (p.stan === 'brak' ? [p] : []));
  const stawki = braki.flatMap((p) => p.stawki ?? []);
  return [...new Set(braki.map((p) => (p.stawki ? zdanieStawek(stawki) : p.powod)))];
}

function skladka(dane: WyliczenieKlienta, rodzaj: RodzajKwoty): PozycjaSkladki {
  const brakStawek = (stawki: readonly StawkiBezPodpisu[]): PozycjaSkladki => ({ rodzaj, stan: 'brak', powod: zdanieStawek(stawki), stawki });
  const brak = (powod: string): PozycjaSkladki => {
    const stawki = stawkiBezPodpisu(powod);
    return stawki === null ? { rodzaj, stan: 'brak', powod } : brakStawek([stawki]);
  };
  if (!dane.ok) {
    // Miesiąc bez żadnej kwoty: braki są tu wszystkich sekcji naraz. Składka bierze tylko swój, bo np. brak roku
    // zdrowotnej nie dotyczy ZUS, a zdania o cudzych stawkach bez podpisu pomija.
    const wlasny = dane.braki.find((b) => stawkiBezPodpisu(b)?.sekcja === SEKCJA[rodzaj]);
    if (wlasny !== undefined) return brak(wlasny);
    const inne = dane.braki.filter((b) => stawkiBezPodpisu(b) === null).join(' ');
    if (inne) return brak(inne);
    const cudze = dane.braki.flatMap((b) => stawkiBezPodpisu(b) ?? []);
    return cudze.length > 0 ? brakStawek(cudze) : brak(BEZ_POZYCJI);
  }
  const poz = dane.pozycje.find((p) => p.rodzaj === rodzaj);
  if (!poz) return brak(BEZ_POZYCJI);
  if (!poz.ok) {
    const pozycja = brak(poz.brak);
    return poz.miesiacBraku && pozycja.stan === 'brak' ? { ...pozycja, miesiacBraku: poz.miesiacBraku } : pozycja;
  }
  if (rodzaj === 'zus_spoleczne' && dane.wynik.profil.zusEtap === 'etat_obok') return brak(BRAK_PRZY_ETACIE);
  if (rodzaj === 'zdrowotna') {
    const powod = brakZdrowotnej(dane);
    if (typeof powod === 'string') return brak(powod);
    if (powod !== null) return { rodzaj, stan: 'brak', ...powod };
  }
  if (!poz.termin) return brak(BEZ_TERMINU);
  // Ulga na start to zero bez uwagi: składek społecznych wtedy nie ma.
  const uwaga = rodzaj === 'zdrowotna' ? UWAGA_ZDROWOTNEJ : poz.kwotaGr > 0 ? UWAGA_ZUS : null;
  return { rodzaj, stan: 'kwota', kwotaGr: poz.kwotaGr, termin: poz.termin.faktyczny, ...(uwaga === null ? {} : { uwaga }) };
}

type BrakDoSprawdzenia = Pick<Extract<PozycjaSkladki, { stan: 'brak' }>, 'powod' | 'doPotwierdzenia' | 'zaliczki'>;

/** Dlaczego kwota składki zdrowotnej z silnika nie wychodzi do klienta biura: sam powód albo powód, który biuro może usunąć; `null`: wychodzi. */
function brakZdrowotnej({ wynik, przychodOdStycznia, zaliczkiBezDnia }: Extract<WyliczenieKlienta, { ok: true }>): string | BrakDoSprawdzenia | null {
  const { miesiac, profil, przychodGr: przychodMiesiacaGr, przychodBezMajatkuGr, zdrowotna } = wynik;
  if (profil.forma !== 'ryczalt') return BRAK_ZDROWOTNEJ_OD_DOCHODU;
  // Przy ryczałcie progi i kwoty są z roku kalendarzowego, także w styczniu (`rokZdrowotnej`).
  const parametry = parametryRoku(Number(miesiac.slice(0, 4)));
  if (!zdrowotna || !parametry) return BEZ_POZYCJI;
  if (przychodOdStycznia.stan === 'nieodczytany') return BRAK_ODCZYTU_POCZATKU;
  if (zaliczkiBezDnia.stan === 'nieodczytane') return BRAK_ODCZYTU_ZALICZEK;
  if (profil.zusEtap === 'etat_obok' && !pensjaWyzszaNizNajnizsza(profil, miesiac)) {
    const powod = mozliweZwolnienie(przychodMiesiacaGr, przychodBezMajatkuGr ?? przychodMiesiacaGr, parametry.zus);
    if (powod !== null) return `${powod} ${zdanieOPensji(profil, miesiac)}`;
  }
  const przychodGr = zdrowotna.przychodNarastajacoGr;
  const progGr = progNiepewny(przychodGr, Number(miesiac.slice(5, 7)), parametry);
  if (progGr === null) {
    // Ponad najwyższym progiem nieznany przychód już nic nie zmieni.
    const najwyzszyGr = parametry.zdrowotna.liczby.progRyczaltu300Tys.wartosc;
    if (najwyzszyGr !== null && przychodGr > najwyzszyGr) return null;
    if (przychodOdStycznia.stan === 'niepewny') return { powod: brakPrzychodu(przychodOdStycznia), doPotwierdzenia: przychodOdStycznia };
    const zaliczki = zaliczkiBezDnia.niesprawdzone;
    const progZaliczekGr = progZZaliczkami(przychodGr, zaliczki, parametry);
    return progZaliczekGr === null ? null : { powod: brakZaliczek(zaliczki, progZaliczekGr), zaliczki };
  }
  return (
    `Przychód od stycznia po odjęciu znanych nam składek społecznych to ${zl(przychodGr)}, czyli ponad próg ${zl(progGr)}. ` +
    'Klient mógł zapłacić ich więcej, a wtedy przychód może zmieścić się w tym progu, więc kwoty składki zdrowotnej nie pokazujemy. Tę kwotę ma program biura.'
  );
}

const zl = (gr: number) => formatPlnPlain(gr / 100);

/**
 * Etat obok i ryczałt: art. 82 ust. 9b zwalnia ze składki z działalności, gdy
 * podstawa z etatu jest „nie wyższa niż minimalne wynagrodzenie”, a przychody
 * z działalności są „w wysokości nie wyższej niż 50 % minimalnego
 * wynagrodzenia”. Bez odpowiedzi, że pensja jest wyższa (Z-111), mały przychód miesiąca to
 * „brak”. Ustęp 9b nie mówi, za jaki okres liczyć przychód; miesiąc jest
 * wykładnią (składka jest miesięczna, art. 79 ust. 2). Bez podpisanej płacy
 * minimalnej (D7) nie wiadomo, który przychód jest mały, więc „brak” ma każdy.
 * Gdy ponad połowę płacy minimalnej przychód podnosi dopiero oznaczona sprzedaż
 * rzeczy używanych w firmie, też jest „brak” (R-0107-v1 pkt 2): `bezMajatkuGr` to
 * przychód miesiąca bez niej.
 */
function mozliweZwolnienie(przychodGr: number | null, bezMajatkuGr: number | null, { liczby, sprawdzila }: ParametryRoku['zus']): string | null {
  if (przychodGr === null || bezMajatkuGr === null) return BEZ_POZYCJI;
  const placaGr = sprawdzila === null ? null : liczby.placaMinimalna.wartosc;
  if (placaGr === null) {
    return (
      'Kwoty składki zdrowotnej nie pokazujemy, bo przy najniższej pensji na etacie i przychodzie z działalności do połowy płacy minimalnej tej składki może nie być, ' +
      'a płaca minimalna na ten rok czeka u nas na potwierdzenie. Tę kwotę ma program biura.'
    );
  }
  if (Math.min(przychodGr, bezMajatkuGr) * 2 > placaGr) return null;
  const przychod = przychodGr * 2 > placaGr ? `bez oznaczonej sprzedaży rzeczy używanych w firmie to ${zl(bezMajatkuGr)}, a z nią ${zl(przychodGr)}. Bez niej to` : `to ${zl(przychodGr)}, czyli`;
  return (
    `Kwoty składki zdrowotnej nie pokazujemy, bo przy najniższej pensji na etacie tej składki może nie być: przychód z działalności w tym miesiącu ${przychod} ` +
    `nie więcej niż połowa płacy minimalnej (${zl(placaGr / 2)}). Trzeba to sprawdzić u klienta.`
  );
}

/**
 * Próg, nad którym jest przychód, a po odjęciu pełnych składek za każdy miesiąc
 * od stycznia już by nie był (próg należy do niższej składki). Przychód ma już
 * odjęte zapłaty zapisane w module; tu mogą się odjąć drugi raz, co daje
 * najwyżej zbędny „brak”.
 */
function progNiepewny(przychodGr: number, miesiecy: number, { zdrowotna, zus }: ParametryRoku): number | null {
  const najnizszyGr = przychodGr - pelneSkladkiGr(miesiecy, zus);
  for (const { wartosc: progGr } of [zdrowotna.liczby.progRyczaltu300Tys, zdrowotna.liczby.progRyczaltu60Tys]) {
    if (progGr !== null && przychodGr > progGr && najnizszyGr <= progGr) return progGr;
  }
  return null;
}

/** Pierwszy próg, pod którym jest przychód, a z wartością zamówień z tych zaliczek byłby ponad nim; `null`: próg jest ten sam. */
function progZZaliczkami(przychodGr: number, zaliczki: readonly ZaliczkaBezDnia[], { zdrowotna }: ParametryRoku): number | null {
  const doGr = zaliczki.reduce((razem, z) => razem + (z.przychodDoGr ?? Infinity), przychodGr);
  for (const { wartosc: progGr } of [zdrowotna.liczby.progRyczaltu60Tys, zdrowotna.liczby.progRyczaltu300Tys]) {
    if (progGr !== null && przychodGr <= progGr && doGr > progGr) return progGr;
  }
  return null;
}

/**
 * Pełne składki społeczne klienta za siebie, z chorobowym, bez Funduszu Pracy (nie obniża
 * przychodu), za miesiące od stycznia. Bez podstawy albo stopy w parametrach
 * roku nieskończoność: wtedy niepewny jest każdy przychód ponad progiem.
 * Tak samo bez podpisu księgowej pod sekcją ZUS (D7), bo od tych składek
 * zależy, czy kwota wychodzi.
 * Zgodność z silnikiem sprawdza ksiegowosc-odbior-miesiaca.test.ts.
 */
function pelneSkladkiGr(miesiecy: number, { liczby: zus, sprawdzila }: ParametryRoku['zus']): number {
  const wynagrodzenieGr = zus.prognozowanePrzecietneWynagrodzenie.wartosc;
  const podstawaPb = zus.podstawaPelnaProc.wartosc;
  if (sprawdzila === null || wynagrodzenieGr === null || podstawaPb === null) return Infinity;
  const podstawaGr = procentGr(wynagrodzenieGr, podstawaPb);
  let razemGr = 0;
  for (let m = 1; m <= miesiecy; m++) {
    const wypadkowa = m >= 4 ? zus.stopaWypadkowaOdKwietnia : zus.stopaWypadkowaDoMarca;
    for (const { wartosc: stopaPb } of [zus.stopaEmerytalna, zus.stopaRentowa, zus.stopaChorobowa, wypadkowa]) {
      razemGr += stopaPb === null ? Infinity : procentGr(podstawaGr, stopaPb);
    }
  }
  return razemGr;
}
