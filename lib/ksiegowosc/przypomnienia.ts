/**
 * Przypomnienia modułu księgowości (plan księgowości JDG, K5, sekcja 9):
 * kiedy wysłać, o czym i jakim tekstem. Funkcje czyste; zadania
 * (`lib/jobs/runners/ksiegowosc-*.ts`) czytają dane i wysyłają.
 *
 * - Termin: 5 i 1 dzień kalendarzowy przed terminem z kalendarza (K1), tylko
 *   rozliczenia bez oznaczonej zapłaty, a z zapłatą wtedy, gdy najnowsza
 *   zapłacona wersja jest wyliczona przez moduł, a bieżące dane dają przy niej
 *   brak (D32: osobne zdanie, bez kwoty). Kwota z najnowszej zatwierdzonej
 *   wersji (minus to, co już zapłacone), a bez niej ze szkicu; gdy dane
 *   zmieniły się po zatwierdzeniu (inny skrót wejść), ze szkicu, jak dopłata
 *   na stronie (F11-B2); bez kwoty, gdy miesiąc się nie liczy (D31: brak
 *   ustawień, błąd ksiąg, wyłącznik KPiR, D7) albo gdy bieżące dane dają dla
 *   tej pozycji brak (FZ-030), samo przypomnienie o terminie, także przy
 *   dopłacie po zapłaconej wersji.
 * - VAT: płatnik VAT składa JPK_V7M co miesiąc także przy VAT 0 zł (termin
 *   ten sam, 25.), więc kwota zero daje przypomnienie o pliku (F11-B5), chyba
 *   że MF przyjął już plik wysłany z FaktWay za ten miesiąc (`jpkPrzyjete`).
 * - Miesiąc, który prowadzi biuro (Z-112): o składkach rozstrzyga ostatnia
 *   wersja kwot wysłana klientowi (`biuro_kwoty`), a podatek dochodowy, VAT
 *   i składki przed wysłaniem stoją w zdaniu, że kwotę podaje biuro. Kwot nie
 *   ma w treści nigdy, a adresem jest Pulpit, bo kwot biura nie ma w „Ten
 *   miesiąc” (Z-138).
 * - Składka, której kwotę biuro zmieniło po wysłaniu (Z-161): gdy klient zapłacił poprzednią, nie ma jej w zdaniu
 *   o braku zapłaty, bo mógłby zapłacić całość drugi raz. O dopłacie i zwrocie mówi biuro, a treść nie podaje różnicy.
 * - Klient biura bez wyliczenia modułu (Z-138): same składki z ostatniej
 *   wysłanej wersji (`profil: null`), a przed wysłaniem nic.
 * - Teksty bez trybu rozkazującego i bez porad (D8); kwoty z podpisem „według
 *   Twoich danych i stawek na {rok}”, jak na stronie (NZ-TRESC-02).
 */

import type { BiuroKwotaRow } from '@/lib/biuro/kwoty-zapis';
import { monthLabel, shiftMonth } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { formatPlMoney } from '@/lib/format/pl';
import { addDaysToIsoDate } from '@/lib/format/warsaw-date';
import { terminDla, type Termin } from '@/lib/ksiegowosc/kalendarz';
import { podpisKwotMiesiaca } from '@/lib/ksiegowosc/przelew';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { skladkiBezKwoty } from '@/lib/ksiegowosc/skladki-pytania';
import type { RodzajRozliczenia } from '@/lib/ksiegowosc/ten-miesiac';
import { aktualne, zaplacono, type PozycjaZeSkrotem, type Rozliczenie } from '@/lib/ksiegowosc/ten-miesiac-dane';

export const DNI_PRZED_TERMINEM = [5, 1] as const;
export type DniPrzed = (typeof DNI_PRZED_TERMINEM)[number];

/**
 * Rozliczenia z jednym terminem: ryczałt albo zaliczka PIT (K7) osobno,
 * składki ZUS razem (jedna deklaracja), VAT (K7.1) z terminem 25. Która
 * z dwóch pierwszych dotyczy firmy, rozstrzyga jej forma (`grupyFormy`);
 * VAT dotyczy płatnika VAT, co sprawdza zadanie.
 */
export type Grupa = 'ryczalt' | 'pit' | 'zus' | 'vat';
export const RODZAJE_GRUPY: Readonly<Record<Grupa, readonly RodzajRozliczenia[]>> = {
  ryczalt: ['ryczalt'],
  pit: ['pit'],
  zus: ['zus_spoleczne', 'zdrowotna'],
  vat: ['vat'],
};

const TERMIN_GRUPY: Readonly<Record<Grupa, 'ryczalt' | 'zaliczkaPit' | 'zus' | 'vatJpk'>> = {
  ryczalt: 'ryczalt',
  pit: 'zaliczkaPit',
  zus: 'zus',
  vat: 'vatJpk',
};

/** Grupy z przypomnienia, które dotyczą firmy o tej formie opodatkowania (VAT od formy nie zależy). */
export function grupyFormy(grupy: readonly Grupa[], forma: WersjaProfilu['forma']): Grupa[] {
  return grupy.filter((g) => g === 'zus' || g === 'vat' || (forma === 'ryczalt' ? g === 'ryczalt' : g === 'pit'));
}

export interface TerminNaDzis {
  /** RRRR-MM: miesiąc rozliczenia. */
  miesiac: string;
  /** Grupy z tym samym terminem: jedno przypomnienie zamiast dwóch. */
  grupy: Grupa[];
  termin: Termin;
  dni: DniPrzed;
  /** Etap w `tax_notifications` (00169): jeden na dzień terminu. */
  etap: string;
}

/**
 * Terminy, o których przypomina się dziś. Termin za miesiąc wypada
 * w następnym miesiącu, więc dziś liczą się rozliczenia za poprzedni miesiąc
 * (i bieżący, gdyby termin z kalendarza wypadł na początku miesiąca).
 * Ryczałt albo zaliczka PIT i składki z tym samym dniem terminu idą w jednym
 * przypomnieniu.
 */
export function terminyNaDzis(dzis: string): TerminNaDzis[] {
  const wynik = new Map<string, TerminNaDzis>();
  const biezacy = dzis.slice(0, 7);
  for (const miesiac of [shiftMonth(biezacy, -1), biezacy]) {
    const [rok, nr] = miesiac.split('-').map(Number);
    for (const grupa of ['ryczalt', 'pit', 'zus', 'vat'] as const) {
      const termin = terminDla({ rodzaj: TERMIN_GRUPY[grupa], rok, miesiac: nr });
      if (!termin) continue;
      for (const dni of DNI_PRZED_TERMINEM) {
        if (addDaysToIsoDate(dzis, dni) !== termin.faktyczny) continue;
        const etap = `termin-${dni}:${termin.faktyczny}`;
        const klucz = `${miesiac}|${etap}`;
        const obecny = wynik.get(klucz);
        if (obecny) obecny.grupy.push(grupa);
        else wynik.set(klucz, { miesiac, grupy: [grupa], termin, dni, etap });
      }
    }
  }
  return [...wynik.values()];
}

export interface PozycjaPrzypomnienia {
  rodzaj: RodzajRozliczenia;
  /** Kwota do zapłaty w groszach; `null`, gdy moduł jej nie liczy. */
  kwotaGr: number | null;
  /**
   * D32: najnowsza wersja jest oznaczona jako zapłacona (wyliczona przez moduł), a bieżące dane dają przy niej brak,
   * więc dopłaty nie liczymy; treść nie pisze wtedy „bez oznaczonej zapłaty”. Zawsze z `kwotaGr: null`.
   */
  poZaplacie?: true;
  /**
   * Z-112: pozycja poza zdaniami o zapłacie, zawsze z `kwotaGr: null`. `biuro`: kwotę podaje biuro,
   * a `dawne-biuro`: miesiąc rozliczyło biuro, które odeszło (Z-132). `sam-termin`:
   * nie wiadomo, czy miesiąc prowadzi biuro (nieudany odczyt), więc treść nie mówi ani o zapłacie, ani o biurze.
   */
  zdanie?: 'biuro' | 'dawne-biuro' | 'sam-termin';
  /**
   * Z-161: biuro wysłało wcześniej inną kwotę tej składki. `po-zaplacie`: tamta jest oznaczona jako zapłacona, a obecna nie,
   * więc pozycji nie ma w zdaniu o braku zapłaty; `bez-oznaczenia`: nie jest oznaczona żadna. Zawsze z `kwotaGr: null`.
   */
  zmiana?: 'po-zaplacie' | 'bez-oznaczenia';
}

type WyslanaKwota = Pick<BiuroKwotaRow, 'rodzaj' | 'kwota_gr' | 'zaplacono_o'>;

/**
 * Co wiadomo o miesiącu, który prowadzi biuro: ostatnia wysłana wersja kwot (pusta: nic nie wysłano albo nie udało się odczytać)
 * i `wczesniejsze` wysłane, od najnowszej (bez nich treść nie mówi o zmianie kwoty). `dawne`: biuro już odeszło.
 */
export type KwotyOdBiura = { wyslane: readonly WyslanaKwota[]; wczesniejsze?: readonly WyslanaKwota[]; dawne?: true };

/**
 * Czy klient dostał wcześniej inną kwotę tej niezapłaconej składki i czy ją zapłacił: w aplikacji albo ręcznie (`reczneGr`).
 * Reguły jak w `moje_wczesniej_wyslane` (00288) i `moje_poprzednio_zaplacone` (00250): o każdej kwocie rozstrzyga jej ostatnia
 * wersja, bo ta sama kwota wysłana później bez zapłaty znaczy, że klient oznaczenie cofnął. Kwoty 0 zł nikt nie zapłacił.
 */
function zmianaKwoty(obecna: WyslanaKwota, wczesniejsze: readonly WyslanaKwota[], reczneGr: number): PozycjaPrzypomnienia['zmiana'] {
  const inne = wczesniejsze.filter((k) => k.rodzaj === obecna.rodzaj && k.kwota_gr !== obecna.kwota_gr);
  if (inne.length === 0) return undefined;
  const ostatnie = inne.filter((k, i) => inne.findIndex((x) => x.kwota_gr === k.kwota_gr) === i);
  return ostatnie.some((k) => k.kwota_gr > 0 && (k.zaplacono_o !== null || reczneGr >= k.kwota_gr)) ? 'po-zaplacie' : 'bez-oznaczenia';
}

/**
 * Rozliczenia grup bez oznaczonej zapłaty, a z zapłatą przy D32 (`poZaplacie`). Etap ZUS bez składek społecznych
 * (ulga na start, etat obok) pomija składki społeczne, chyba że silnik mówi
 * (`brakSkladekSpolecznych`), że są należne: ulga się skończyła (6 miesięcy),
 * a ustawień nie zmieniono (F11-B1), albo inny etap obowiązywał przez część
 * miesiąca (Z-113), albo odpowiedzi w ustawieniach zatrzymują kwotę (Z-099).
 * Wtedy przypomnienie wymienia składki bez kwoty, jak przy każdym braku. Sam
 * brak w pozycji tego nie znaczy: daje go też sekcja bez podpisu. Kwota zero
 * nie wymaga przypomnienia.
 */
export function niezaplacone(w: {
  grupy: readonly Grupa[];
  rozliczenia: readonly Rozliczenie[];
  /** Szkic z „Ten miesiąc”, gdy moduł liczy kwoty (`null`, gdy nie liczy). */
  pozycje: readonly PozycjaZeSkrotem[] | null;
  /** `null` (Z-138): moduł nic nie liczy (wyłączony albo bez ustawień), więc zostają same niezapłacone składki wysłane przez biuro. */
  profil: WersjaProfilu | null;
  /** Czy MF przyjął już JPK_V7M za ten miesiąc wysłany z FaktWay (tego środowiska); tylko VAT 0 zł. */
  jpkPrzyjete?: boolean;
  /** Mimo etapu bez składek społecznych z końca miesiąca są albo mogą być należne, np. ulga na start minęła (Z-071, Z-113). */
  brakSkladekSpolecznych?: boolean;
  /**
   * VAT firmy z biurem sprzed zasłonięcia (Z-018; `null`: miesiąc nie liczyłby się w ogóle). Decyduje tak samo jak
   * w firmie bez biura, czy przypomnienie wychodzi, ale kwota nie wychodzi stąd nigdy.
   */
  vatBiura?: PozycjaZeSkrotem | null;
  /** Z-112: miesiąc prowadzi biuro; `nieznane`: nie udało się tego ustalić. Bez pola: miesiąc bez biura. */
  biuro?: KwotyOdBiura | 'nieznane';
}): PozycjaPrzypomnienia[] {
  if (w.biuro !== undefined) {
    const { biuro, ...bezBiura } = w;
    if (biuro === 'nieznane') return niezaplacone(bezBiura).map((p) => ({ ...p, kwotaGr: null, zdanie: 'sam-termin' }));
    // Składki: tylko zapłaty wpisane ręcznie, bo dawnych wersji z wyliczenia modułu klient w miesiącu biura nie widzi (Z-065).
    const reczne = w.rozliczenia.filter((r) => r.reczna);
    return w.grupy.flatMap((grupa): PozycjaPrzypomnienia[] => {
      const odModulu = niezaplacone({ ...bezBiura, grupy: [grupa], ...(grupa === 'zus' ? { rozliczenia: reczne } : {}) });
      return RODZAJE_GRUPY[grupa].flatMap((rodzaj): PozycjaPrzypomnienia[] => {
        // Nowa wersja z tą samą kwotą ma przeniesioną zapłatę (`biuro_wyslij_kwoty`, 00245), więc puste pole to naprawdę brak zapłaty.
        const kwota = biuro.wyslane.find((k) => k.rodzaj === rodzaj);
        if (kwota) {
          // `zaplacono` bierze najwyższą zapłaconą wersję, nie sumę: ponowiony zapis zapłaty ręcznej dopisuje wersję.
          const reczneGr = zaplacono(reczne, rodzaj);
          if (kwota.zaplacono_o !== null || reczneGr >= kwota.kwota_gr) return [];
          const zmiana = zmianaKwoty(kwota, biuro.wczesniejsze ?? [], reczneGr);
          return [{ rodzaj, kwotaGr: null, ...(zmiana && { zmiana }) }];
        }
        return odModulu.filter((p) => p.rodzaj === rodzaj).map((p) => ({ ...p, kwotaGr: null, zdanie: biuro.dawne ? 'dawne-biuro' : 'biuro' }));
      });
    });
  }
  const { profil } = w;
  if (profil === null) return [];
  const { vatBiura, ...reszta } = w;
  if (vatBiura !== undefined && w.grupy.includes('vat')) {
    const najnowsza = aktualne(w.rozliczenia).get('vat');
    const vat = niezaplacone({ ...reszta, grupy: ['vat'], pozycje: vatBiura && [vatBiura] }).map(
      (p): PozycjaPrzypomnienia => ({ rodzaj: p.rodzaj, kwotaGr: null, ...(najnowsza?.status === 'zaplacone' ? { poZaplacie: true } : {}) }),
    );
    return [...niezaplacone({ ...reszta, grupy: w.grupy.filter((g) => g !== 'vat') }), ...vat];
  }
  const wynik: PozycjaPrzypomnienia[] = [];
  for (const rodzaj of w.grupy.flatMap((g) => RODZAJE_GRUPY[g])) {
    const etapBezSkladek = (profil.zusEtap === 'ulga_na_start' || profil.zusEtap === 'etat_obok') && !skladkiBezKwoty(profil);
    if (rodzaj === 'zus_spoleczne' && etapBezSkladek && !w.brakSkladekSpolecznych) continue;
    const ostatnia = aktualne(w.rozliczenia).get(rodzaj) ?? null;
    const szkic = w.pozycje?.find((p) => p.rodzaj === rodzaj && p.ok);
    // FZ-030: brak w szkicu pozycji (np. braki ewidencji albo strażnik F13 po zatwierdzeniu): „Ten miesiąc” pokazuje
    // przy niej brak, więc przypomnienie bez kwoty, a nie kwota zatwierdzonej wersji. D31: tak samo, gdy miesiąc się nie
    // liczy w ogóle (`pozycje: null`: brak ustawień, błąd ksiąg, wyłącznik KPiR, D7), bo strona pisze wtedy „Kwot … nie liczymy”.
    const brakWSzkicu = w.pozycje?.some((p) => p.rodzaj === rodzaj && !p.ok) ?? false;
    const bezKwoty = w.pozycje === null || brakWSzkicu;
    // F11-B2: dane zmienione po zatwierdzeniu: kwota według bieżących danych.
    const zmienione = !!ostatnia && !!szkic?.ok && szkic.wejsciaHash !== ostatnia.wejsciaHash;
    const kwotaGr = bezKwoty ? null : zmienione && szkic?.ok ? szkic.kwotaGr : ostatnia ? ostatnia.kwotaGr : szkic?.ok ? szkic.kwotaGr : null;
    const zaplaconoGr = zaplacono(w.rozliczenia, rodzaj);
    if (kwotaGr === null) {
      // D64 (FZ-030): VAT 0 zł z przyjętym JPK_V7M w miesiącu bez kwot (`pozycje: null`): obowiązkiem był plik, więc cisza
      // (jak w liczącym się miesiącu, F11-B5); zmiana danych po złożeniu to korekta pliku, o której przypomnienie nie mówi.
      if (rodzaj === 'vat' && w.pozycje === null && w.jpkPrzyjete && ostatnia?.kwotaGr === 0) continue;
      // D64: o oznaczonej zapłacie decyduje status wersji, nie kwota (zapłata 0 zł to oznaczona zapłata).
      const brakZaplaconej = !w.rozliczenia.some((r) => r.rodzaj === rodzaj && r.status === 'zaplacone');
      // Bez kwoty: przypomnienie, gdy nic nie jest oznaczone jako zapłacone albo najnowsza wersja czeka na zapłatę
      // (FZ-030: dopłata po zapłaconej wcześniejszej wersji nie może zniknąć razem z kwotą). D32: także gdy najnowsza
      // zapłacona wersja jest wyliczona przez moduł, a szkic ma brak z danych (po zmianie danych może zostać dopłata);
      // przy zapłacie spoza wyliczenia (`reczna`, kwota z PUE ZUS) cisza.
      const zaplaconaWyliczona = ostatnia !== null && ostatnia.status === 'zaplacone' && !ostatnia.reczna;
      if (brakZaplaconej || (ostatnia !== null && ostatnia.status !== 'zaplacone')) wynik.push({ rodzaj, kwotaGr: null });
      else if (brakWSzkicu && zaplaconaWyliczona) wynik.push({ rodzaj, kwotaGr: null, poZaplacie: true });
      continue;
    }
    // F11-B5: VAT 0 zł nie ma zapłaty, ale JPK_V7M obowiązuje; kwota 0 zostaje w pozycji.
    if (rodzaj === 'vat' && kwotaGr <= 0 && zaplaconoGr === 0) {
      if (!w.jpkPrzyjete) wynik.push({ rodzaj, kwotaGr: 0 });
      continue;
    }
    if (kwotaGr - zaplaconoGr > 0) wynik.push({ rodzaj, kwotaGr: kwotaGr - zaplaconoGr });
  }
  return wynik;
}

const NAZWY: Readonly<Record<RodzajRozliczenia, string>> = {
  ryczalt: 'ryczałt',
  pit: 'zaliczka PIT',
  zus_spoleczne: 'składki społeczne',
  zdrowotna: 'składka zdrowotna',
  vat: 'VAT',
};

const zl = (gr: number) => `${formatPlMoney(gr / 100)} zł`;
const lista = (pozycje: readonly PozycjaPrzypomnienia[]) =>
  pozycje.map((p) => (p.kwotaGr === null ? NAZWY[p.rodzaj] : `${NAZWY[p.rodzaj]} ${zl(p.kwotaGr)}`)).join(', ');

export interface Tresc {
  tytul: string;
  tresc: string;
  /** Strona „Ten miesiąc” za ten miesiąc, a w miesiącu, który prowadzi biuro, Pulpit (Z-138). */
  adres: string;
}

const PULPIT = '/dashboard';
const adres = (miesiac: string) => `/reports/ten-miesiac?month=${Number(miesiac.slice(5, 7))}&year=${miesiac.slice(0, 4)}`;

/** Podpis kwot (NZ-TRESC-02), jak na stronie „Ten miesiąc”; treść bez kwot nie ma podpisu. Od formy zależy rok zdrowotnej (Z-021). */
function podpisKwot(miesiac: string, pozycje: readonly PozycjaPrzypomnienia[], forma?: WersjaProfilu['forma']): string | null {
  if (!pozycje.some((p) => p.kwotaGr !== null)) return null;
  return podpisKwotMiesiaca(miesiac, pozycje.some((p) => p.rodzaj === 'zdrowotna' && p.kwotaGr !== null), forma);
}

/** VAT 0 zł (F11-B5): nie ma czego zapłacić, więc idzie osobnym zdaniem o JPK_V7M. */
const jestVatZero = (p: PozycjaPrzypomnienia) => p.rodzaj === 'vat' && p.kwotaGr === 0;

export function trescTerminu(w: {
  miesiac: string;
  termin: Termin;
  dni: DniPrzed;
  pozycje: readonly PozycjaPrzypomnienia[];
  forma?: WersjaProfilu['forma'];
  /** Miesiąc prowadzi biuro, więc jego kwoty i zapłata są w aplikacji na telefonie, a nie w „Ten miesiąc” (Z-138), i jest kogo zapytać o dopłatę (Z-161). */
  miesiacBiura?: boolean;
}): Tresc {
  const data = formatIsoDatePl(w.termin.faktyczny);
  const kiedy = w.dni === 1 ? 'Jutro' : `Za ${w.dni} dni`;
  const poZaplacie = w.pozycje.filter((p) => p.poZaplacie && !p.zdanie);
  const doZaplaty = w.pozycje.filter((p) => !jestVatZero(p) && !p.poZaplacie && !p.zdanie && p.zmiana !== 'po-zaplacie');
  const zmienionePoZaplacie = w.pozycje.filter((p) => p.zmiana === 'po-zaplacie');
  const zmienioneBezOznaczenia = w.pozycje.filter((p) => p.zmiana === 'bez-oznaczenia');
  const kwotaOdBiura = w.pozycje.filter((p) => p.zdanie === 'biuro');
  const odDawnegoBiura = w.pozycje.filter((p) => p.zdanie === 'dawne-biuro');
  const samTermin = w.pozycje.filter((p) => p.zdanie === 'sam-termin');
  const zdania = [`${kiedy}, ${data}, mija termin za ${monthLabel(w.miesiac)}.`];
  if (doZaplaty.length > 0 || w.pozycje.length === 0) zdania.push(`Bez oznaczonej zapłaty: ${lista(doZaplaty)}.`);
  // Z-161: bez kwot i różnicy. Po odejściu biura nie ma kogo zapytać, więc zostaje samo zdanie o zmianie.
  if (zmienionePoZaplacie.length > 0) {
    zdania.push(`Biuro zmieniło kwotę po zapłacie: ${lista(zmienionePoZaplacie)}.`);
    if (w.miesiacBiura) zdania.push('O dopłatę albo zwrot można zapytać biuro.');
  }
  if (zmienioneBezOznaczenia.length > 0) {
    zdania.push(`Biuro zmieniło kwotę: ${lista(zmienioneBezOznaczenia)}.`);
    if (w.miesiacBiura) zdania.push('Jeśli z banku wyszedł już przelew za poprzednią kwotę, o dopłatę albo zwrot można zapytać biuro.');
  }
  // D32: zapłata jest oznaczona, więc treść tego nie przeczy; brak w danych może oznaczać dopłatę.
  if (poZaplacie.length > 0) {
    zdania.push(`Z oznaczoną zapłatą, ale bieżącej kwoty teraz nie liczymy, więc nie wiadomo, czy zostaje dopłata: ${lista(poZaplacie)}.`);
  }
  if (kwotaOdBiura.length > 0) zdania.push(`Kwotę podaje biuro: ${lista(kwotaOdBiura)}.`);
  if (odDawnegoBiura.length > 0) zdania.push(`Rozliczenia za ten miesiąc przygotowało biuro, które prowadziło wtedy firmę: ${lista(odDawnegoBiura)}.`);
  if (samTermin.length > 0) zdania.push(`Rozliczenia z tym terminem: ${lista(samTermin)}.`);
  if (w.pozycje.some(jestVatZero)) {
    zdania.push(`VAT do zapłaty za ${monthLabel(w.miesiac)}: ${zl(0)}; JPK_V7M za ten miesiąc ma ten sam termin.`);
  }
  const podpis = podpisKwot(w.miesiac, w.pozycje, w.forma);
  if (podpis) zdania.push(podpis);
  return {
    tytul: `Termin ${data}: rozliczenie za ${monthLabel(w.miesiac)}`,
    tresc: zdania.join(' '),
    adres: w.miesiacBiura ? PULPIT : adres(w.miesiac),
  };
}

export function trescWyliczenia(w: { miesiac: string; pozycje: readonly PozycjaPrzypomnienia[]; forma?: WersjaProfilu['forma'] }): Tresc {
  return {
    tytul: `Rozliczenie za ${monthLabel(w.miesiac)} jest wyliczone`,
    tresc: [`Do zapłaty: ${lista(w.pozycje)}.`, podpisKwot(w.miesiac, w.pozycje, w.forma), 'Szczegóły i zatwierdzenie są w zakładce „Ten miesiąc”.']
      .filter((z): z is string => z !== null)
      .join(' '),
    adres: adres(w.miesiac),
  };
}
