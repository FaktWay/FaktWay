/**
 * Okres VAT sprzedaży w JPK_V7M (C6, decyzja D71-agent z 28.11.2026).
 *
 * Do tej pory plik brał sprzedaż po dacie wystawienia, więc sprzedaż z 30.10
 * z fakturą z 3.11 szła do pliku za listopad. Obowiązek podatkowy powstaje
 * w dniu dostawy (art. 19a ust. 1 ustawy o VAT), a ewidencję prowadzi się za
 * okres, w którym powstał (numery przepisów wyjątków: z pamięci, do
 * potwierdzenia przez księgową przed odwieszeniem eksportu).
 *
 * Reguła (jedno źródło dla wyboru faktur w `data-fetcher` i dla generatora):
 * - zwykła faktura: miesiąc daty sprzedaży (P_6), a bez niej miesiąc
 *   wystawienia (sprzedaż w dniu wystawienia);
 * - sprzedaż wcześniejsza niż wystawienie: miesiąc sprzedaży;
 * - kilka dni sprzedaży w pozycjach (P_6A), wszystkie w miesiącu wystawienia:
 *   ten miesiąc (Z-131). Kwota jest na ekranie, a plik dalej odmawia, bo ma
 *   jedno pole na datę sprzedaży (`amountsOf`);
 * - sprzedaż późniejsza niż wystawienie (faktura przed dostawą), metoda
 *   kasowa (P_16) i data sprzedaży niejasna: ODMOWA, bo okres zależy od
 *   zapłaty albo wyjątków, których FaktWay tu nie zna;
 * - faktura do paragonu (art. 109 ust. 3d), zaliczka, rozliczenie, korekta
 *   i dokumenty z importu bez pełnych danych: miesiąc wystawienia (korekta
 *   ma własną regułę D35 w generatorze).
 *
 * Miesiąc odliczenia VAT z kosztu z KSeF (Z-078) wybiera `okresOdliczenia` na końcu pliku.
 *
 * Okres VAT nie zastępuje dat w KPiR (PIT: art. 14 ust. 1c, inna reguła).
 * Czysta funkcja, bez bazy.
 */

import { monthRange, shiftMonth } from '@/lib/expenses/month';
import { addDaysToIsoDate } from '@/lib/format/warsaw-date';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { czyDzienRoboczy } from '@/lib/ksiegowosc/kalendarz';

import { JPK_DOCUMENT_REFUSAL_PREFIX, JpkDocumentNotSupportedError, isPlainReceiptInvoice, type JpkInvoice } from './jpk-fa-generator';

export type PowodOdmowyOkresuVat = 'przed_dostawa' | 'metoda_kasowa' | 'data_niejasna';

export type OkresVatSprzedazy = { okres: string } | { odmowa: PowodOdmowyOkresuVat };

export type OkresVatWejscie = Pick<
  JpkInvoice,
  'invoiceType' | 'issueDate' | 'saleDate' | 'annotations' | 'importedSaleDateUnclear' | 'importedSaleDays' | 'ksefMarkers' | 'importedDocumentType'
>;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Rodzaje dokumentów, które idą po swoich regułach (FP, zaliczka, ROZ, korekta), a nie po dacie sprzedaży. */
const poDacieWystawienia = (inv: OkresVatWejscie) => inv.invoiceType !== 'regular' || Boolean(inv.importedDocumentType) || isPlainReceiptInvoice(inv);

/**
 * Z-131: niejasna data to tylko kilka dni sprzedaży w jednym miesiącu, tym samym co wystawienie, więc miesiąc jest pewny.
 * Pozycja bez P_6A ma datę z nagłówka albo wystawienia (`fa3ImportContent`), a obie są tu sprawdzone (nagłówek P_6 to `saleDate`).
 * Faktura w walucie obcej nie ma `importedSaleDays`, więc zostaje niejasna.
 */
export function kilkaDniWMiesiacu(inv: OkresVatWejscie): boolean {
  if (poDacieWystawienia(inv) || inv.importedSaleDateUnclear !== true || !inv.importedSaleDays?.length) return false;
  const naglowek = inv.saleDate?.trim();
  return [...inv.importedSaleDays, ...(naglowek ? [naglowek] : [])].every((d) => d.slice(0, 7) === inv.issueDate.slice(0, 7));
}

/** Miesiąc `YYYY-MM` okresu VAT faktury albo powód odmowy. */
export function okresVatSprzedazy(inv: OkresVatWejscie): OkresVatSprzedazy {
  const wystawienie = inv.issueDate.slice(0, 7);
  if (poDacieWystawienia(inv)) return { okres: wystawienie };
  if (inv.annotations?.cashMethod === true) return { odmowa: 'metoda_kasowa' };
  if (inv.importedSaleDateUnclear === true) return kilkaDniWMiesiacu(inv) ? { okres: wystawienie } : { odmowa: 'data_niejasna' };
  const data = inv.saleDate?.trim() ?? '';
  const sprzedaz = ISO_DAY.test(data) ? data.slice(0, 7) : wystawienie;
  if (sprzedaz > wystawienie) return { odmowa: 'przed_dostawa' };
  return { okres: sprzedaz };
}

/**
 * Faktura do paragonu w miesiącu wystawienia (RP-FP-02, art. 109 ust. 3d ustawy o VAT); `null`: inna faktura. Sprzedaż z kasy
 * weszła raportem z kasy za miesiąc paragonu, więc faktura nie zwiększa sprzedaży ani podatku. FaktWay raportów z kasy nie
 * liczy, więc paragon z miesiąca faktury (także bez daty sprzedaży) znaczy, że kwota miesiąca byłaby bez tej sprzedaży.
 * Jeden warunek dla JPK_V7M, strony VAT i Pulpitu (Z-142).
 */
export function fakturaDoParagonu(inv: OkresVatWejscie): { bezPodatku: boolean; sprzedaz: string } | null {
  if (!isPlainReceiptInvoice(inv)) return null;
  const data = inv.saleDate?.trim() ?? '';
  const sprzedaz = ISO_DAY.test(data) ? data : inv.issueDate;
  return { bezPodatku: sprzedaz.slice(0, 7) < inv.issueDate.slice(0, 7), sprzedaz };
}

/** Dni sprzedaży z pliku KSeF faktury z niejasną datą: pozycje (P_6A) i okres (OkresFa). */
export type ZakresSprzedazy = { od: string; doDnia: string };

/**
 * Czy faktura należy do okresu (miesiące `YYYY-MM` z granic pliku); odmowa też
 * „należy”, bo generator ma ją pokazać. `zakresy`: przy niejasnej dacie faktura
 * zatrzymuje każdy miesiąc, z którego może być jej sprzedaż, a nie tylko miesiąc
 * wystawienia; inaczej wcześniejszy miesiąc miałby kwotę bez niej i bez słowa.
 */
export function nalezyDoOkresuVat(
  inv: OkresVatWejscie,
  periodStart: string,
  periodEnd: string,
  zakresy: readonly ZakresSprzedazy[] = [],
): boolean {
  const wynik = okresVatSprzedazy(inv);
  if ('odmowa' in wynik) {
    // Odmowa wyłącznie wtedy, gdy faktura wpada do pliku choćby datą wystawienia albo sprzedaży.
    const dni = [inv.issueDate, inv.saleDate ?? inv.issueDate].map((d) => d.slice(0, 7));
    if (dni.some((m) => m >= periodStart.slice(0, 7) && m <= periodEnd.slice(0, 7))) return true;
    return (
      wynik.odmowa === 'data_niejasna' &&
      zakresy.some((z) => z.od.slice(0, 7) <= periodEnd.slice(0, 7) && z.doDnia.slice(0, 7) >= periodStart.slice(0, 7))
    );
  }
  return wynik.okres >= periodStart.slice(0, 7) && wynik.okres <= periodEnd.slice(0, 7);
}

/**
 * Warunki `or(...)` zapytania o faktury z wystawieniem albo sprzedażą w okresie.
 * To nadzbiór: dokładny wybór robi `nalezyDoOkresuVat`. Faktura przed dostawą ma
 * wystawienie przed okresem, a sprzedaż w nim, więc granice sprawdzamy na obu datach.
 * Faktura z niejasną datą sprzedaży wchodzi zawsze: jej dni sprzedaży są w `fa3_data`.
 */
export function filtryOkresuVat(periodStart: string, periodEnd: string): [string, string] {
  const niejasna = 'fa3_data->saleDates->>unclear.eq.true';
  return [
    `issue_date.gte.${periodStart},sale_date.gte.${periodStart},${niejasna}`,
    `issue_date.lte.${periodEnd},sale_date.lte.${periodEnd},${niejasna}`,
  ];
}

const WYJSCIE = 'JPK_V7M za ten miesiąc przygotuj z księgową albo, jeśli data sprzedaży na fakturze jest błędna, popraw ją.';

export class JpkV7mOkresVatError extends JpkDocumentNotSupportedError {
  constructor(inv: Pick<JpkInvoice, 'invoiceNumber' | 'ksefNumber' | 'issueDate' | 'saleDate'>, readonly powod: PowodOdmowyOkresuVat) {
    super(inv.invoiceNumber, inv.ksefNumber, 'ma okres VAT, którego FaktWay nie rozstrzyga.');
    const numer = `${inv.invoiceNumber}${inv.ksefNumber ? ` (KSeF ${inv.ksefNumber})` : ''}`;
    const sprzedaz = inv.saleDate ? formatIsoDatePl(inv.saleDate) : formatIsoDatePl(inv.issueDate);
    const opis: Record<PowodOdmowyOkresuVat, string> = {
      przed_dostawa:
        `faktura ${numer} jest z ${formatIsoDatePl(inv.issueDate)}, a sprzedaż z ${sprzedaz}, czyli faktura wystawiona przed dostawą. ` +
        'Okres zależy wtedy od zapłaty przed dostawą (zaliczka) i od wyjątków, których FaktWay nie zna.',
      metoda_kasowa:
        `faktura ${numer} jest rozliczana metodą kasową (P_16). Okres zależy wtedy od daty zapłaty, której FaktWay w tym pliku nie rozstrzyga.`,
      data_niejasna:
        `faktura ${numer} ma w KSeF pozycje z różnymi datami sprzedaży, okres zamiast jednej daty albo nieczytelną datę sprzedaży, ` +
        'więc FaktWay nie wie, do którego miesiąca należy.',
    };
    this.message = `${JPK_DOCUMENT_REFUSAL_PREFIX} ${opis[powod]} Plik nie powstał, żeby faktura nie trafiła do złego okresu. ${WYJSCIE} (KPiR i CSV z FaktWay działają).`;
    this.name = 'JpkV7mOkresVatError';
  }
}

/**
 * Dlaczego VAT nie liczy korekty, której odpowiedź jest inna niż ona sama (Z-076): `ukryta`: Księgowość jest wyłączona, więc odpowiedzi nie widać;
 * `brak`: ewidencja i KPiR odpowiedzi nie przyjęły (np. „tak” przy szczególnej okoliczności albo przyczyna niezgodna z kwotami);
 * `okres`: przy tej przyczynie, z odpowiedzi albo z samej korekty, FaktWay jeszcze nie rozstrzyga miesiąca VAT (Z-091).
 */
export type PowodSpornejKorekty = { rodzaj: 'ukryta' } | { rodzaj: 'brak' } | { rodzaj: 'okres'; przyczyna: string; zOdpowiedzi: boolean };

/** Rzuca ją odczyt, zanim cokolwiek się policzy, za każdy miesiąc, do którego korekta może należeć (`miesiaceSporu`). */
export class SpornaKorektaVatError extends JpkDocumentNotSupportedError {
  constructor(k: { numer: string; numerKsef: string | null; dataWystawienia: string }, powod: PowodSpornejKorekty) {
    super(k.numer, k.numerKsef ?? undefined, 'to korekta, a od jej przyczyny zależy miesiąc VAT.');
    const pozaFaktWay = 'JPK_V7M za ten miesiąc można przygotować poza FaktWay, np. z księgową.';
    const zOdpowiedzi = powod.rodzaj !== 'okres' || powod.zOdpowiedzi;
    const opis: Record<PowodSpornejKorekty['rodzaj'], string> = {
      ukryta:
        'a przyczyna zapisana dla niej w Księgowości nie zgadza się z samą korektą (jest tam inna albo nie ma żadnej). Od przyczyny zależy, czy korekta należy do tego miesiąca VAT, ' +
        'więc plik nie powstał. Księgowość jest teraz dla tej firmy wyłączona, więc zapisanej przyczyny nie widać. Po zgłoszeniu w Pomocy ustalimy, która przyczyna obowiązuje; ' +
        `do tego czasu ${pozaFaktWay}`,
      brak:
        'a w Księgowości ma brak: z zapisanej odpowiedzi nie wynika jeszcze, do którego miesiąca należy. Dlatego plik nie powstał. Powód i dalsza droga są przy tym braku w Księgowości. ' +
        `Do tego czasu ${pozaFaktWay}`,
      okres:
        `a jej przyczyna${zOdpowiedzi ? ' według odpowiedzi w Księgowości' : ''} to: ${powod.rodzaj === 'okres' ? powod.przyczyna : ''}. Taka korekta może należeć do tego miesiąca VAT albo do innego, np. do miesiąca sprzedaży, ` +
        `a FaktWay jeszcze tego nie rozstrzyga, więc plik nie powstał. ${pozaFaktWay} ${zOdpowiedzi ? 'Odpowiedź można zmienić na stronie tej korekty, a gdy pytania już tam nie ma, pomożemy po zgłoszeniu w Pomocy.' : 'Jeśli przyczyna na korekcie jest błędna, pomożemy po zgłoszeniu w Pomocy.'}`,
    };
    this.message = `${JPK_DOCUMENT_REFUSAL_PREFIX} faktura ${k.numer}${k.numerKsef ? ` (KSeF ${k.numerKsef})` : ''} jest korektą z ${formatIsoDatePl(k.dataWystawienia)}, ${opis[powod.rodzaj]}`;
    this.name = 'SpornaKorektaVatError';
  }
}

// ─── Miesiąc odliczenia VAT z kosztu z KSeF (Z-078) ──────────────────────────

/**
 * Reguły R-0069-v4, R-0071-v4 i R-0087-v4; ustawa o VAT, Dz.U. 2026 poz. 1263:
 * - art. 86 ust. 10: prawo do odliczenia powstaje w okresie, w którym u sprzedawcy powstał obowiązek podatkowy;
 *   przy metodzie kasowej to dzień otrzymania zapłaty (art. 21 ust. 1 pkt 1), a inaczej miesiąc wystawienia, jak dotąd;
 * - art. 86 ust. 10b pkt 1: nie wcześniej niż w okresie otrzymania faktury, a tę uznaje się za otrzymaną w dniu
 *   nadania numeru KSeF (art. 106na ust. 3, w trybie offline art. 106nda ust. 11). Wcześniejszy dzień liczy się tylko,
 *   gdy sprzedawca dał samą fakturę poza KSeF, np. w czasie awarii (art. 106nf ust. 10); wydruk i podgląd się nie liczą;
 * - art. 86 ust. 11: albo w jednym z trzech następnych okresów. Dlatego miesiąc numeru jest dobry także wtedy, gdy
 *   klient miał fakturę wcześniej, dopóki numer nie jest późniejszy niż trzeci miesiąc po powstaniu prawa;
 * - art. 86 ust. 13: potem zostaje korekta deklaracji za okres, w którym prawo powstało;
 * - art. 86 ust. 19a: korekta zmniejszająca idzie do okresu otrzymania, bez wyboru następnych, więc przy numerze
 *   z późniejszego miesiąca program zawsze pyta, czy nie dotarła wcześniej.
 * Koszt w KPiR zostaje w miesiącu wystawienia.
 */
const NASTEPNE_OKRESY = 3;

/** Odpowiedź klienta: faktury przed numerem KSeF nie było (`ksef`) albo dzień, w którym sprzedawca dał ją poza KSeF. */
export type OtrzymanieFaktury = 'ksef' | { dzien: string };

export interface KosztKsefWejscie {
  /** Data wystawienia, RRRR-MM-DD. */
  wystawienie: string;
  /** Polski dzień nadania numeru KSeF; `null`: nie wiadomo. */
  dzienNumeru: string | null;
  /** P_16; `null`: oryginału nie ma albo jest nieczytelny. */
  metodaKasowa: boolean | null;
  /** Dzień przelewu (`expenses.paid_at`). */
  zaplacono: string | null;
  /** Korekta zmniejszająca VAT do odliczenia. */
  zmniejsza: boolean;
  /** Odpowiedzi klienta; spoza dozwolonych dni nie liczą się. */
  wplyw: string | null;
  otrzymanie: OtrzymanieFaktury | null;
}

export type PytanieOOdliczenie = 'otrzymanie' | 'wplyw';

export type OkresOdliczenia =
  /** `wymagaKorekty`: numer przyszedł po trzech następnych okresach, więc VAT zostaje w miesiącu, w którym powstało prawo. */
  | { stan: 'miesiac'; miesiac: string; wymagaKorekty: boolean }
  /** Metoda kasowa bez zapłaty: odliczenia nie ma w żadnym miesiącu; `miesiac`: gdzie to powiedzieć. */
  | { stan: 'bez_zaplaty'; miesiac: string }
  /** `miesiace`: wszystkie, do których VAT może należeć; bez pytań klient sam tego nie rozstrzygnie. */
  | { stan: 'brak'; powod: 'pytanie' | 'metoda_nieznana' | 'dzien_numeru' | 'korekta_kasowa'; pytania: PytanieOOdliczenie[]; miesiace: string[] };

const miesiacDnia = (dzien: string) => dzien.slice(0, 7);
const pozniejszy = (a: string, b: string) => (a > b ? a : b);

/** Przelew z tego dnia może dojść w następnym miesiącu: do końca miesiąca nie ma już dnia roboczego. */
export function wplywMozeBycPozniej(zaplacono: string): boolean {
  for (let d = addDaysToIsoDate(zaplacono, 1); d && miesiacDnia(d) === miesiacDnia(zaplacono); d = addDaysToIsoDate(d, 1)) {
    if (czyDzienRoboczy(new Date(`${d}T00:00:00Z`))) return false;
  }
  return true;
}

/** Dni, które może mieć odpowiedź; ta sama granica przy zapisie i przy odczycie. `null`: pytania nie ma. */
export function dniOdpowiedzi(k: Pick<KosztKsefWejscie, 'wystawienie' | 'dzienNumeru' | 'zaplacono'>, pytanie: PytanieOOdliczenie): { od: string; doDnia: string } | null {
  if (pytanie === 'otrzymanie') return k.dzienNumeru ? { od: k.wystawienie, doDnia: k.dzienNumeru } : null;
  return k.zaplacono ? { od: k.zaplacono, doDnia: monthRange(shiftMonth(miesiacDnia(k.zaplacono), 1)).to } : null;
}

export function dzienDozwolony(k: Pick<KosztKsefWejscie, 'wystawienie' | 'dzienNumeru' | 'zaplacono'>, pytanie: PytanieOOdliczenie, dzien: string): boolean {
  const dni = dniOdpowiedzi(k, pytanie);
  return dni !== null && dzien >= dni.od && dzien <= dni.doDnia;
}

/** Miesiąc odliczenia, gdy obowiązek podatkowy sprzedawcy powstał w `obowiazek`; kilka miesięcy: bez odpowiedzi nie wiadomo. */
function odObowiazku(obowiazek: string, numer: string, k: KosztKsefWejscie): { miesiace: string[]; wymagaKorekty: boolean } {
  const jeden = (miesiac: string, wymagaKorekty = false) => ({ miesiace: [miesiac], wymagaKorekty });
  if (numer <= obowiazek) return jeden(obowiazek);
  if (!k.zmniejsza && numer <= shiftMonth(obowiazek, NASTEPNE_OKRESY)) return jeden(numer);
  /** Prawo powstało w `prawo`; numer w jednym z trzech następnych okresów wystarcza. */
  const wedlugPrawa = (prawo: string) =>
    prawo !== numer && (k.zmniejsza || numer > shiftMonth(prawo, NASTEPNE_OKRESY)) ? jeden(prawo, true) : jeden(numer);
  if (k.otrzymanie === 'ksef') return jeden(numer);
  if (k.otrzymanie && dzienDozwolony(k, 'otrzymanie', k.otrzymanie.dzien)) return wedlugPrawa(pozniejszy(obowiazek, miesiacDnia(k.otrzymanie.dzien)));
  const miesiace = new Set([numer]);
  for (let m = obowiazek; m < numer; m = shiftMonth(m, 1)) miesiace.add(wedlugPrawa(m).miesiace[0]!);
  return { miesiace: [...miesiace].sort(), wymagaKorekty: false };
}

export function okresOdliczenia(k: KosztKsefWejscie): OkresOdliczenia {
  const wystawienie = miesiacDnia(k.wystawienie);
  // Miesiące, w których sprzedawca mógł dostać pieniądze.
  let zaplata: string[] = [];
  if (k.zaplacono) {
    const przelew = miesiacDnia(k.zaplacono);
    zaplata = !wplywMozeBycPozniej(k.zaplacono)
      ? [przelew]
      : k.wplyw && dzienDozwolony(k, 'wplyw', k.wplyw)
        ? [miesiacDnia(k.wplyw)]
        : [przelew, shiftMonth(przelew, 1)];
  }
  if (!k.dzienNumeru) {
    return { stan: 'brak', powod: 'dzien_numeru', pytania: [], miesiace: [...new Set([wystawienie, ...zaplata.map((m) => pozniejszy(wystawienie, m))])].sort() };
  }
  const numer = miesiacDnia(k.dzienNumeru);
  const kasowe = zaplata.map((m) => odObowiazku(pozniejszy(wystawienie, m), numer, k));
  const lacznie = (wyniki: { miesiace: string[] }[]) => [...new Set(wyniki.flatMap((w) => w.miesiace))].sort();

  if (k.metodaKasowa === null) {
    return { stan: 'brak', powod: 'metoda_nieznana', pytania: [], miesiace: lacznie([odObowiazku(wystawienie, numer, k), ...kasowe]) };
  }
  // Zmniejszenie zależy tu od tego, czy VAT z poprawianej faktury był już odliczony (art. 86 ust. 19a zdanie drugie).
  if (k.metodaKasowa && k.zmniejsza) {
    return { stan: 'brak', powod: 'korekta_kasowa', pytania: [], miesiace: lacznie([odObowiazku(wystawienie, numer, k), ...kasowe]) };
  }
  if (k.metodaKasowa && kasowe.length === 0) return { stan: 'bez_zaplaty', miesiac: pozniejszy(wystawienie, numer) };

  const wyniki = k.metodaKasowa ? kasowe : [odObowiazku(wystawienie, numer, k)];
  const miesiace = lacznie(wyniki);
  if (miesiace.length === 1) return { stan: 'miesiac', miesiac: miesiace[0]!, wymagaKorekty: wyniki.some((w) => w.wymagaKorekty) };
  const pytania: PytanieOOdliczenie[] = [];
  if (new Set(wyniki.map((w) => w.miesiace.join())).size > 1) pytania.push('wplyw');
  if (wyniki.some((w) => w.miesiace.length > 1)) pytania.push('otrzymanie');
  return { stan: 'brak', powod: 'pytanie', pytania, miesiace };
}
