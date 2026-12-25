/**
 * „Ten miesiąc” przy ryczałcie (plan księgowości JDG, K4; sekcje 4, 7 i 8):
 * składki społeczne, składka zdrowotna i ryczałt za miesiąc, z terminami.
 * Funkcja czysta: dane czyta `ten-miesiac-dane.ts`, a tam `brakujace()`
 * sprawdza, czy księgowa potwierdziła parametry (D7); liczbę bez wartości
 * sprawdza silnik, który jej używa.
 *
 * - Każda pozycja ma własny wynik albo brak: brak jednej (np. składek za
 *   niepełny miesiąc) nie zabiera kwot pozostałych.
 * - Ryczałt miesiąca zależy od wcześniejszych miesięcy roku (przeniesienie
 *   odliczeń i korekt większych niż przychód), więc liczy się od stycznia.
 * - Od przychodu odlicza się składki ZAPŁACONE w miesiącu, czyli oznaczone
 *   w rozliczeniach przyciskiem „Zapłacone” z datą. Przy kolejnej wersji
 *   rozliczenia liczy się tylko dopłata (przyrost między zapłaconymi wersjami).
 * - Próg zdrowotnej: przychód od początku roku pomniejszony o zapłacone
 *   składki społeczne bez FP (sekcja 5, pewność średnia). Ponad niższym progiem
 *   kwota jest tylko przy znanej podstawie tych składek (Z-111, `brakProguZdrowotnej`).
 * - Okres składek społecznych, którego zapłacone wersje różnie dzielą kwotę
 *   między FP i część bez FP (`zmianyPodzialu`, FZ-027), to brak każdej kwoty
 *   liczonej z odliczeń od miesiąca pierwszej jego zapłaty (ryczałt, próg
 *   zdrowotnej, zaliczka PIT, zdrowotna od dochodu do końca roku zapłaty).
 * - Firma, która zaczyna w trakcie miesiąca, liczy się z pierwszej wersji
 *   ustawień z tego miesiąca; składka zdrowotna jest wtedy pełna.
 * - Skala i liniowy (K7): zamiast ryczałtu zaliczka PIT narastająco z KPiR
 *   (`pit.ts`), a składka zdrowotna od dochodu z poprzedniego miesiąca (za
 *   styczeń z grudnia, więc z KPiR roku poprzedniego). Po stracie wcześniej
 *   w tym samym roku kwota tylko wtedy, gdy strata jej nie zmienia (Z-086).
 * - Oznaczona sprzedaż rzeczy używanych w firmie (Z-087, `pozaZdrowotna`) nie
 *   wchodzi do progu ani dochodu składki zdrowotnej; podatek i VAT jej nie pomijają.
 * - VAT (K7.1): przy czynnym VAT pozycja z P_51 deklaracji (`vat.ts`) i terminem
 *   25.; kwoty liczy odczyt VAT (`vat-dane.ts`), tu powstaje sama pozycja.
 */

import { monthLabel, monthRange } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { brakiOkresu, sumyOkresu, wierszeOkresu, type Ewidencja } from '@/lib/ksiegowosc/ewidencja';
import { brakiKpirOkresu, brakZmianyPodzialu, sumyKpir, wierszeKpirOkresu, zmianyPodzialu, type Kpir } from '@/lib/ksiegowosc/kpir';
import { zaliczkiPit, type FormaPit, type MiesiacPit, type ZaliczkaMiesiaca } from '@/lib/ksiegowosc/pit';
import { terminDla, type Termin } from '@/lib/ksiegowosc/kalendarz';
import { rokSkladkowyZdrowotnej, type ParametryRoku } from '@/lib/ksiegowosc/parametry';
import { rokZdrowotnej } from '@/lib/ksiegowosc/rok-zdrowotnej';
import { wersjaNa, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { brakProguZdrowotnej, brakZPytan, inneOdpowiedzi, skladkiBezKwoty, type Odpowiedz } from '@/lib/ksiegowosc/skladki-pytania';
import { ryczaltMiesiaca, type RyczaltMiesiaca, type WejscieRyczaltu } from '@/lib/ksiegowosc/ryczalt';
import { zdrowotnaOdDochodu, zdrowotnaRyczaltu, type ZdrowotnaOdDochodu, type ZdrowotnaRyczaltu } from '@/lib/ksiegowosc/zdrowotna';
import { dodajMiesiace, PROPORCJA, skladkiSpoleczne, type SkladkiSpoleczne } from '@/lib/ksiegowosc/zus';
import type { PozaZdrowotna } from '@/lib/ksiegowosc/sprzedaz-majatku';
import type { WynikVat } from '@/lib/ksiegowosc/vat';
import type { ZrodloNadwyzki } from '@/lib/ksiegowosc/vat-dane';
import { zdanieCzekajacychZaliczek } from '@/lib/ksiegowosc/zaliczki';

export const RODZAJE_ROZLICZEN = ['ryczalt', 'pit', 'zus_spoleczne', 'zdrowotna', 'vat'] as const;
export type RodzajRozliczenia = (typeof RODZAJE_ROZLICZEN)[number];

export const NAZWY_ROZLICZEN: Readonly<Record<RodzajRozliczenia, string>> = {
  ryczalt: 'Ryczałt od przychodów ewidencjonowanych',
  pit: 'Zaliczka na podatek dochodowy',
  zus_spoleczne: 'Składki społeczne',
  zdrowotna: 'Składka zdrowotna',
  vat: 'Podatek VAT',
};

/**
 * VAT miesiąca (K7.1) z odczytu VAT: wynik deklaracji z nadwyżką z poprzedniej
 * deklaracji i jej źródłem albo brak. Firma bez VAT (zwolnienie z art. 113,
 * obszar `vat` zablokowany) nie ma tego pola.
 */
export type VatWejscie =
  | { ok: true; wynik: WynikVat; nadwyzka: { zl: number; zrodlo: ZrodloNadwyzki } }
  /** `powodNadwyzki` (Z-141): przez jaki miesiąc i dokument nadwyżka jest nieznana. */
  | { ok: false; brak: string; nadwyzkaNieznana: boolean; powodNadwyzki?: { miesiac: string; tresc: string } };

/** VAT w wyniku miesiąca: dla kafla, podpisu i pola nadwyżki na ekranie. */
export interface VatWyniku {
  wynik: WynikVat | null;
  nadwyzka: { zl: number; zrodlo: ZrodloNadwyzki } | null;
  /** Brak, bo nadwyżka z poprzedniej deklaracji jest nieznana (ekran pokazuje pole). */
  nadwyzkaNieznana: boolean;
  powodNadwyzki?: { miesiac: string; tresc: string };
}

/** Zapłacona wersja rozliczenia (status `zaplacone`). */
export interface Platnosc {
  /** RRRR-MM: miesiąc, którego rozliczenie dotyczy. */
  miesiac: string;
  rodzaj: RodzajRozliczenia;
  wersja: number;
  kwotaGr: number;
  /** Przy składkach społecznych: część bez FP, którą odlicza się od przychodu. */
  spoleczneBezFpGr: number;
  /** RRRR-MM-DD */
  zaplaconeO: string;
}

export interface PozycjaDoZaplaty {
  rodzaj: RodzajRozliczenia;
  kwotaGr: number;
  termin: Termin | null;
  /**
   * Bezpośrednie wejścia kwoty. Skrót (D6) liczy się z nich i z kwoty, więc
   * zmiana, która kwoty tej pozycji nie dotyka, nie tworzy nowej wersji.
   */
  wejscia: Record<string, unknown>;
  /** Do migawki, poza skrótem: łańcuch od stycznia, przychód narastająco. */
  szczegoly?: Record<string, unknown>;
  /** Część bez FP (składki społeczne), do odliczeń w kolejnych miesiącach. */
  spoleczneBezFpGr?: number;
}

export interface BrakPozycji {
  rodzaj: RodzajRozliczenia;
  termin: Termin | null;
  /** Dla klienta: dlaczego kwoty nie ma i co dalej. */
  brak: string;
  /** RRRR-MM: pierwszy miesiąc z brakami w ewidencji albo KPiR, gdy to one są powodem (Z-148). Tylko dla panelu biura, tekst jest bez zmian. */
  miesiacBraku?: string;
}

export type PozycjaMiesiaca = ({ ok: true } & PozycjaDoZaplaty) | ({ ok: false } & BrakPozycji);

export interface WynikMiesiaca {
  miesiac: string;
  /** Wersja ustawień, z której liczy się miesiąc. */
  profil: WersjaProfilu;
  /** Przychód miesiąca z ewidencji; `null`, gdy ewidencja ma w tym miesiącu braki. */
  przychodGr: number | null;
  /** Skala i liniowy: koszty miesiąca z KPiR; przy ryczałcie null. */
  kosztyGr: number | null;
  skladki: SkladkiSpoleczne | null;
  zdrowotna: ZdrowotnaRyczaltu | null;
  /** Skala i liniowy: składka od dochodu z poprzedniego miesiąca. */
  zdrowotnaOdDochodu: ZdrowotnaOdDochodu | null;
  ryczalt: RyczaltMiesiaca | null;
  /** Skala i liniowy: zaliczka narastająco za ten miesiąc. */
  pit: ZaliczkaMiesiaca | null;
  /** VAT (K7.1); null, gdy firma nie płaci VAT. */
  vat: VatWyniku | null;
  pozycje: PozycjaMiesiaca[];
  /** D36: zdanie o zaliczkach poza przychodem, także z poprzednich lat, które czekają na wykonanie zamówienia; brak pola: nie ma takich. */
  czekajaceZaliczki?: string;
}

/**
 * `brakSpolecznych` (Z-071, Z-113): składki społeczne za miesiąc są należne albo nie da się tego wykluczyć; samo „tak”, bez kwoty,
 * także gdy `ok`. Bez ustawień na miesiąc pola nie ma: nie ma etapu do oceny.
 */
export type TenMiesiac = { ok: true; wynik: WynikMiesiaca; brakSpolecznych: boolean } | { ok: false; braki: string[]; brakSpolecznych?: boolean };

export interface WejscieMiesiaca {
  /** RRRR-MM */
  miesiac: string;
  /** Ewidencja roku miesiąca (K3); potrzebna tylko przy ryczałcie. */
  ewidencja?: Ewidencja;
  /**
   * Skala i liniowy (K7): KPiR roku miesiąca i (dla stycznia) roku poprzedniego;
   * `brakPoprzedniego` to komunikat odczytu, gdy KPiR roku poprzedniego się nie odczytała.
   */
  kpir?: { rok: Kpir; poprzedni: Kpir | null; brakPoprzedniego?: string };
  wersje: readonly WersjaProfilu[];
  /** VAT miesiąca (K7.1); brak pola albo null: firma bez VAT. */
  vat?: VatWejscie | null;
  /** Wszystkie zapłacone wersje rozliczeń do tego miesiąca (odliczenia liczą się po dniu zapłaty). */
  platnosci: readonly Platnosc[];
  parametry: (rok: number) => ParametryRoku | null;
  /** Oznaczona sprzedaż rzeczy używanych w firmie (Z-087), z korektami. Do skrótu (D6) wchodzi przez próg albo dochód składki. */
  pozaZdrowotna?: PozaZdrowotna | null;
}

/** Czy wiersz księgi wchodzi do podstawy składki zdrowotnej (Z-087). */
const doZdrowotnej =
  (poza: PozaZdrowotna | null | undefined) =>
  ({ zrodlo }: { zrodlo: { typ: string; id: string } }): boolean =>
    !(zrodlo.typ === 'faktura' && poza?.faktury.has(zrodlo.id)) && !(zrodlo.typ === 'wpis' && poza?.wpisy.has(zrodlo.id));

const PROFIL = 'Ustawienia są w Księgowości, w zakładce „Ustawienia podatkowe”.';

/**
 * Dopłaty: przy kolejnej zapłaconej wersji tego samego rozliczenia liczy się
 * tylko przyrost (kwota tej wersji minus najwyższa wcześniej zapłacona),
 * w miesiącu zapłaty. Ujemny przyrost (nadpłata) to zero.
 */
export function przyrostyZaplat(platnosci: readonly Platnosc[]) {
  const grupy = new Map<string, Platnosc[]>();
  for (const p of platnosci) {
    const klucz = `${p.miesiac}|${p.rodzaj}`;
    grupy.set(klucz, [...(grupy.get(klucz) ?? []), p]);
  }
  const wynik: { rodzaj: RodzajRozliczenia; miesiacZaplaty: string; kwotaGr: number; spoleczneBezFpGr: number }[] = [];
  for (const lista of grupy.values()) {
    let kwota = 0;
    let bezFp = 0;
    for (const p of [...lista].sort((a, b) => a.wersja - b.wersja)) {
      wynik.push({
        rodzaj: p.rodzaj,
        miesiacZaplaty: p.zaplaconeO.slice(0, 7),
        kwotaGr: Math.max(0, p.kwotaGr - kwota),
        spoleczneBezFpGr: Math.max(0, p.spoleczneBezFpGr - bezFp),
      });
      kwota = Math.max(kwota, p.kwotaGr);
      bezFp = Math.max(bezFp, p.spoleczneBezFpGr);
    }
  }
  return wynik;
}

const miesiacNr = (rok: number, m: number) => `${rok}-${String(m).padStart(2, '0')}`;

/**
 * FZ-027: okres składek społecznych, którego wersje różnie dzielą kwotę między
 * FP i część bez FP, z zapłatą w miesiącach [od, do] (RRRR-MM), to brak
 * pozycji liczonej z odliczeń tych miesięcy (przyrosty dałyby FP w odliczeniu
 * albo koszt i odliczenie z tych samych pieniędzy).
 */
function brakPodzialu(platnosci: readonly Platnosc[], odMiesiaca: string, doMiesiaca: string): string | null {
  const zmiana = zmianyPodzialu(
    platnosci
      .filter((p) => p.rodzaj === 'zus_spoleczne')
      .map((p) => ({ id: `${p.miesiac}-${p.wersja}`, okres: p.miesiac, wersja: p.wersja, kwotaGr: p.kwotaGr, spoleczneBezFpGr: p.spoleczneBezFpGr, zaplaconeO: p.zaplaconeO })),
  ).find((z) => z.dni.some((d) => d.slice(0, 7) >= odMiesiaca && d.slice(0, 7) <= doMiesiaca));
  return zmiana ? brakZmianyPodzialu(zmiana, 'tej kwoty nie liczymy') : null;
}

type Czesciowy<T> = ({ ok: true } & T) | ({ ok: false } & Pick<BrakPozycji, 'brak' | 'miesiacBraku'>);

/** Powód braku pozycji; miesiąc tylko wtedy, gdy powodem są braki w księdze. */
const powodBraku = ({ brak, miesiacBraku }: Pick<BrakPozycji, 'brak' | 'miesiacBraku'>) => ({ brak, ...(miesiacBraku ? { miesiacBraku } : {}) });

/** Miesiące (RRRR-MM) braków, każdy raz, w kolejności braków. */
const miesiaceBrakow = (braki: readonly { dzien: string }[]) => [...new Set(braki.map((b) => b.dzien.slice(0, 7)))];
const najwczesniejszy = (miesiace: readonly string[]) => [...miesiace].sort()[0]!;

/** Wersja ustawień miesiąca: z pierwszego dnia, a przy starcie w trakcie miesiąca pierwsza z tego miesiąca. */
export function wersjaMiesiaca(wersje: readonly WersjaProfilu[], miesiac: string): WersjaProfilu | null {
  const { from: od, to: koniec } = monthRange(miesiac);
  return (
    wersjaNa(wersje, od) ??
    [...wersje].filter((v) => v.validFrom > od && v.validFrom <= koniec).sort((a, b) => a.validFrom.localeCompare(b.validFrom))[0] ??
    null
  );
}

/**
 * Czy wersja nie ma w tym miesiącu składek społecznych: etat obok albo trwająca ulga na start (RP-ZUS-ULGA-01). Rok bez parametrów
 * (Z-071): etat ich nie potrzebuje, a długość ulgi jest w parametrach roku, w którym się zaczęła. Przy uldze `ok` z silnika znaczy
 * wyłącznie, że trwa: po jej końcu jest brak, nigdy kwota. `nastepnaOd`: dzień tego miesiąca, od którego obowiązuje
 * kolejna wersja. Liczą się tylko dni przed nim, więc wystarczy, że ulga obejmuje je wszystkie. Jak liczyć 6 miesięcy ulgi zaczętej
 * w trakcie miesiąca, jest w rejestrze pytaniem otwartym: dni po końcu według silnika nie da się wykluczyć, tak samo jak przy jednej wersji.
 */
function bezSpolecznych(w: WejscieMiesiaca, wersja: WersjaProfilu, nastepnaOd: string | null): boolean {
  if (wersja.zusEtap !== 'etat_obok' && wersja.zusEtap !== 'ulga_na_start') return false;
  const p = w.parametry(Number(w.miesiac.slice(0, 4))) ?? (wersja.zusOd === null ? null : w.parametry(Number(wersja.zusOd.slice(0, 4))));
  if (!p) return wersja.zusEtap === 'etat_obok' && !skladkiBezKwoty(wersja);
  if (skladkiSpoleczne(w.miesiac, wersja, p.zus.liczby).ok) return true;
  const miesiecy = p.zus.liczby.ulgaNaStartMiesiecy.wartosc;
  if (nastepnaOd === null || wersja.zusEtap !== 'ulga_na_start' || wersja.zusOd === null || miesiecy === null || brakZPytan(w.miesiac, wersja) !== null) return false;
  const koniecUlgi = dodajMiesiace(wersja.zusOd, miesiecy);
  return koniecUlgi >= nastepnaOd && koniecUlgi <= monthRange(w.miesiac).to;
}

/**
 * Dawniejsza wersja z tym, co klient poprawił w późniejszej: odpowiedź, której nie znał, i data tej samej ulgi na start.
 * Bez tego samo uzupełnienie ustawień w trakcie miesiąca wyglądałoby jak składki należne przed poprawką. Data nie wcześniejsza niż
 * start późniejszej wersji to nowy początek, a nie poprawka: nie obejmuje dni przed nim.
 */
function zPoprawkami(wersja: WersjaProfilu, pozniejsza: WersjaProfilu): WersjaProfilu {
  const odpowiedz = (dawna?: Odpowiedz | null, nowa?: Odpowiedz | null) => (dawna === 'tak' || dawna === 'nie' ? dawna : (nowa ?? dawna));
  const taSamaUlga =
    wersja.zusEtap === 'ulga_na_start' && pozniejsza.zusEtap === 'ulga_na_start' && pozniejsza.zusOd !== null && pozniejsza.zusOd < pozniejsza.validFrom;
  return {
    ...wersja,
    zusOd: taSamaUlga ? pozniejsza.zusOd : wersja.zusOd,
    inneOsoby: odpowiedz(wersja.inneOsoby, pozniejsza.inneOsoby),
    wylaczenieUlg: odpowiedz(wersja.wylaczenieUlg, pozniejsza.wylaczenieUlg),
  };
}

/** Z-113: czy którakolwiek wersja ustawień z tego miesiąca ma za swoje dni składki społeczne, np. pełne do dnia, od którego jest etat obok. */
function spoleczneWMiesiacu(w: WejscieMiesiaca): boolean {
  const { from: od, to: koniec } = monthRange(w.miesiac);
  let pozniejsza: WersjaProfilu | null = null;
  for (const v of w.wersje.filter((x) => x.validFrom <= koniec).sort((a, b) => b.validFrom.localeCompare(a.validFrom))) {
    const wersja: WersjaProfilu = pozniejsza ? zPoprawkami(v, pozniejsza) : v;
    if (!bezSpolecznych(w, wersja, pozniejsza?.validFrom ?? null)) return true;
    if (v.validFrom <= od) return false;
    pozniejsza = wersja;
  }
  return false;
}

export function tenMiesiac(w: WejscieMiesiaca): TenMiesiac {
  const rok = Number(w.miesiac.slice(0, 4));
  const nr = Number(w.miesiac.slice(5, 7));
  const { from: od, to: koniec } = monthRange(w.miesiac);

  const wersja = wersjaMiesiaca(w.wersje, w.miesiac);
  if (!wersja) return { ok: false, braki: [`Na ${monthLabel(w.miesiac)} nie ma ustawień podatkowych, więc nic nie liczymy. ${PROFIL}`] };
  const brakSpolecznych = spoleczneWMiesiacu(w);
  const p = w.parametry(rok);
  if (!p) return { ok: false, braki: [`Brak parametrów na ${rok} r., więc nic nie liczymy.`], brakSpolecznych };

  const przyrosty = przyrostyZaplat(w.platnosci);
  const zaplaconeW = (miesiac: string, rodzaj: RodzajRozliczenia, pole: 'kwotaGr' | 'spoleczneBezFpGr') =>
    przyrosty.filter((z) => z.rodzaj === rodzaj && z.miesiacZaplaty === miesiac).reduce((s, z) => s + z[pole], 0);

  const zus = ((): Czesciowy<{ skladki: SkladkiSpoleczne }> => {
    const odDnia = wersja.validFrom > od ? wersja.validFrom : od;
    const zmiana = w.wersje.find(
      (v) =>
        v.validFrom > odDnia &&
        v.validFrom <= koniec &&
        (v.zusEtap !== wersja.zusEtap || v.zusOd !== wersja.zusOd || v.chorobowe !== wersja.chorobowe || inneOdpowiedzi(wersja, v)),
    );
    if (zmiana) {
      return {
        ok: false,
        brak: `Ustawienia składek ZUS zmieniają się w trakcie miesiąca (od ${formatIsoDatePl(zmiana.validFrom)}); taki miesiąc rozlicza księgowa. ${PROFIL}`,
      };
    }
    // Pełny ZUS nie ma daty początku etapu: start w trakcie miesiąca to podstawa proporcjonalna.
    if (wersja.validFrom > od && wersja.zusEtap === 'pelny') {
      return { ok: false, brak: `Ustawienia podatkowe obowiązują od ${formatIsoDatePl(wersja.validFrom)}, czyli od dnia w trakcie miesiąca. ${PROPORCJA}` };
    }
    return skladkiSpoleczne(w.miesiac, wersja, p.zus.liczby);
  })();
  const termin = (rodzaj: 'ryczalt' | 'zaliczkaPit' | 'zus' | 'vatJpk') => terminDla({ rodzaj, rok, miesiac: nr });
  // VAT (K7.1) po podatku i składkach, w obu formach.
  const zVatem = (bezVatu: WynikMiesiaca): WynikMiesiaca => {
    // Bez ewidencji miesiąca nie ma wcale, a bez KPiR (`w.kpir`) każda pozycja z niej ma brak, więc zdanie nie jest wtedy jedynym śladem.
    const czekajace = zdanieCzekajacychZaliczek((wersja.forma === 'ryczalt' ? w.ewidencja : w.kpir?.rok) ?? { pominiete: [] }, koniec);
    const wynik = czekajace ? { ...bezVatu, czekajaceZaliczki: czekajace } : bezVatu;
    return w.vat ? { ...wynik, pozycje: [...wynik.pozycje, pozycjaVat(w.vat, termin('vatJpk'))], vat: vatWyniku(w.vat) } : wynik;
  };
  const pozycjaZus: PozycjaMiesiaca = zus.ok
    ? {
        ok: true,
        rodzaj: 'zus_spoleczne',
        kwotaGr: zus.skladki.razemGr + zus.skladki.funduszPracyGr,
        spoleczneBezFpGr: zus.skladki.razemGr,
        termin: termin('zus'),
        wejscia: { etap: wersja.zusEtap, od: wersja.zusOd, chorobowe: wersja.chorobowe, skladki: zus.skladki },
      }
    : { ok: false, rodzaj: 'zus_spoleczne', termin: termin('zus'), brak: zus.brak };

  if (wersja.forma !== 'ryczalt') {
    return {
      ok: true,
      brakSpolecznych,
      wynik: zVatem(miesiacKpir(w, wersja.forma, p, przyrosty, termin, pozycjaZus, zus.ok ? zus.skladki : null, wersja)),
    };
  }

  const ewidencja = w.ewidencja;
  if (!ewidencja) return { ok: false, braki: ['Nie udało się odczytać ewidencji przychodów, więc nic nie liczymy.'], brakSpolecznych };
  const brakiRoku = brakiOkresu(ewidencja, `${rok}-01-01`, koniec);
  const brakEwidencji =
    brakiRoku.length > 0
      ? {
          ok: false as const,
          brak:
            `Ewidencja przychodów ma braki w miesiącach: ${miesiaceBrakow(brakiRoku).map(monthLabel).join(', ')}. ` +
            'Dopóki są, ryczałtu i progu zdrowotnej nie liczymy; lista jest w zakładce „Ewidencja”.',
          miesiacBraku: najwczesniejszy(miesiaceBrakow(brakiRoku)),
        }
      : null;

  // Ryczałt od stycznia: przeniesienie odliczeń i korekt zależy od wcześniejszych miesięcy.
  const ryczalt = ((): Czesciowy<{ ryczalt: RyczaltMiesiaca; wejscie: WejscieRyczaltu; lancuch: Record<string, unknown>[] }> => {
    if (brakEwidencji) return brakEwidencji;
    const podzial = brakPodzialu(w.platnosci, `${rok}-01`, w.miesiac);
    if (podzial) return { ok: false, brak: podzial };
    let nadwyzka = 0;
    let ujemne: ReadonlyMap<number, number> = new Map();
    const lancuch: Record<string, unknown>[] = [];
    let ostatni: { ryczalt: RyczaltMiesiaca; wejscie: WejscieRyczaltu } | null = null;
    for (let m = 1; m <= nr; m++) {
      const miesiac = miesiacNr(rok, m);
      const g = monthRange(miesiac);
      const wejscie: WejscieRyczaltu = {
        przychodWgStawekGr: sumyOkresu(wierszeOkresu(ewidencja, g.from, g.to)).stawki,
        ujemneZPoprzednichGr: ujemne,
        spoleczneZaplaconeGr: zaplaconeW(miesiac, 'zus_spoleczne', 'spoleczneBezFpGr'),
        zdrowotnaZaplaconaGr: zaplaconeW(miesiac, 'zdrowotna', 'kwotaGr'),
        nadwyzkaZPoprzednichGr: nadwyzka,
      };
      const r = ryczaltMiesiaca(wejscie, p.ryczalt.liczby);
      if (!r.ok) return { ok: false, brak: m === nr ? r.brak : `${monthLabel(miesiac)}: ${r.brak}` };
      nadwyzka = r.ryczalt.odliczenia.nadwyzkaNaKolejneGr;
      ujemne = r.ryczalt.ujemneNaKolejneGr;
      lancuch.push({
        miesiac,
        przychod: Object.fromEntries(wejscie.przychodWgStawekGr),
        spoleczne: wejscie.spoleczneZaplaconeGr,
        zdrowotna: wejscie.zdrowotnaZaplaconaGr,
      });
      ostatni = { ryczalt: r.ryczalt, wejscie };
    }
    if (!ostatni) return { ok: false, brak: 'Brak miesiąca do policzenia.' };
    return { ok: true, ...ostatni, lancuch };
  })();

  // Z-021: przy ryczałcie styczeń ma kwoty nowego roku. Skala i liniowy wyszły wyżej, do `miesiacKpir`.
  const rokKwotZdrowotnej = rokZdrowotnej(w.miesiac, wersja.forma);
  const zdrowotna = ((): Czesciowy<{ zdrowotna: ZdrowotnaRyczaltu; przychodNarastajacoGr: number; spoleczneNarastajacoGr: number }> => {
    const zdrowotnaRoku = w.parametry(rokKwotZdrowotnej);
    if (!zdrowotnaRoku) {
      return {
        ok: false,
        brak: `Brak parametrów składki zdrowotnej przy ryczałcie na ${rokKwotZdrowotnej} r., więc tej składki nie liczymy.`,
      };
    }
    if (brakEwidencji) return brakEwidencji;
    const podzial = brakPodzialu(w.platnosci, `${rok}-01`, w.miesiac);
    if (podzial) return { ok: false, brak: podzial };
    const przychodNarastajacoGr = sumyOkresu(wierszeOkresu(ewidencja, `${rok}-01-01`, koniec).filter(doZdrowotnej(w.pozaZdrowotna))).razemGr;
    const spoleczneNarastajacoGr = przyrosty
      .filter((z) => z.rodzaj === 'zus_spoleczne' && z.miesiacZaplaty >= `${rok}-01` && z.miesiacZaplaty <= w.miesiac)
      .reduce((s, z) => s + z.spoleczneBezFpGr, 0);
    const z = zdrowotnaRyczaltu(przychodNarastajacoGr - spoleczneNarastajacoGr, zdrowotnaRoku.zdrowotna.liczby);
    if (!z.ok) return z;
    const progGr = zdrowotnaRoku.zdrowotna.liczby.progRyczaltu60Tys.wartosc;
    const podstawa = progGr !== null && z.zdrowotna.przychodNarastajacoGr > progGr ? brakProguZdrowotnej(w.miesiac, w.wersje, progGr) : null;
    if (podstawa) return { ok: false, brak: podstawa };
    return { ok: true, zdrowotna: z.zdrowotna, przychodNarastajacoGr, spoleczneNarastajacoGr };
  })();

  const pozycje: PozycjaMiesiaca[] = [
    ryczalt.ok
      ? {
          ok: true,
          rodzaj: 'ryczalt',
          kwotaGr: ryczalt.ryczalt.ryczaltGr,
          termin: termin('ryczalt'),
          wejscia: {
            przychod: Object.fromEntries(ryczalt.wejscie.przychodWgStawekGr),
            ujemneZPoprzednich: Object.fromEntries(ryczalt.wejscie.ujemneZPoprzednichGr ?? []),
            spoleczne: ryczalt.wejscie.spoleczneZaplaconeGr,
            zdrowotna: ryczalt.wejscie.zdrowotnaZaplaconaGr,
            nadwyzkaZPoprzednich: ryczalt.wejscie.nadwyzkaZPoprzednichGr,
          },
          szczegoly: { lancuch: ryczalt.lancuch, profil: { id: wersja.id, stawkaDomyslna: wersja.stawkaDomyslna, najem: wersja.najem } },
        }
      : { ok: false, rodzaj: 'ryczalt', termin: termin('ryczalt'), ...powodBraku(ryczalt) },
    pozycjaZus,
    zdrowotna.ok
      ? {
          ok: true,
          rodzaj: 'zdrowotna',
          kwotaGr: zdrowotna.zdrowotna.skladkaGr,
          termin: termin('zus'),
          wejscia: { prog: zdrowotna.zdrowotna.prog },
          szczegoly: { przychodNarastajacoGr: zdrowotna.przychodNarastajacoGr, spoleczneNarastajacoGr: zdrowotna.spoleczneNarastajacoGr },
        }
      : { ok: false, rodzaj: 'zdrowotna', termin: termin('zus'), ...powodBraku(zdrowotna) },
  ];

  return {
    ok: true,
    brakSpolecznych,
    wynik: zVatem({
      miesiac: w.miesiac,
      profil: wersja,
      przychodGr: brakiOkresu(ewidencja, od, koniec).length === 0 ? sumyOkresu(wierszeOkresu(ewidencja, od, koniec)).razemGr : null,
      kosztyGr: null,
      skladki: zus.ok ? zus.skladki : null,
      zdrowotna: zdrowotna.ok ? zdrowotna.zdrowotna : null,
      zdrowotnaOdDochodu: null,
      ryczalt: ryczalt.ok ? ryczalt.ryczalt : null,
      pit: null,
      vat: null,
      pozycje,
    }),
  };
}

/**
 * Pozycja VAT: kwota to P_51, a wejścia to pozostałe kwoty deklaracji, w tym
 * P_62 (nadwyżka na następny miesiąc), z którego kolejny miesiąc bierze P_39
 * po zatwierdzeniu. Źródło nadwyżki i liczby dokumentów idą do szczegółów,
 * poza skrót (D6): dokument bez wpływu na kwoty nie tworzy nowej wersji.
 */
function pozycjaVat(v: VatWejscie, termin: Termin | null): PozycjaMiesiaca {
  if (!v.ok) return { ok: false, rodzaj: 'vat', termin, brak: v.brak };
  const { doZaplatyGr, liczbaSprzedazy, liczbaZakupow, ...kwoty } = v.wynik;
  return {
    ok: true,
    rodzaj: 'vat',
    kwotaGr: doZaplatyGr,
    termin,
    wejscia: { ...kwoty },
    szczegoly: { zrodloNadwyzki: v.nadwyzka.zrodlo, liczbaSprzedazy, liczbaZakupow },
  };
}

function vatWyniku(v: VatWejscie): VatWyniku {
  if (v.ok) return { wynik: v.wynik, nadwyzka: v.nadwyzka, nadwyzkaNieznana: false };
  return { wynik: null, nadwyzka: null, nadwyzkaNieznana: v.nadwyzkaNieznana, ...(v.powodNadwyzki ? { powodNadwyzki: v.powodNadwyzki } : {}) };
}

type Przyrost = ReturnType<typeof przyrostyZaplat>[number];

/**
 * Skala i liniowy (K7): zaliczka PIT narastająco od stycznia z KPiR
 * i zapłat (społeczne bez FP, przy liniowym też zdrowotna), składka zdrowotna
 * od dochodu z poprzedniego miesiąca. Brak w KPiR od stycznia do miesiąca
 * zabiera zaliczkę; brak od stycznia do poprzedniego miesiąca zabiera składkę
 * zdrowotną, bo nie wyklucza straty (Z-086).
 * Zmiana podziału składek (FZ-027) zabiera je tak samo, także gdy KPiR
 * zbudowano bez `zmianyPodzialu`.
 */
function miesiacKpir(
  w: WejscieMiesiaca,
  forma: FormaPit,
  p: ParametryRoku,
  przyrosty: readonly Przyrost[],
  termin: (rodzaj: 'ryczalt' | 'zaliczkaPit' | 'zus' | 'vatJpk') => Termin | null,
  pozycjaZus: PozycjaMiesiaca,
  skladki: SkladkiSpoleczne | null,
  wersja: WersjaProfilu,
): WynikMiesiaca {
  const rok = Number(w.miesiac.slice(0, 4));
  const nr = Number(w.miesiac.slice(5, 7));
  const { from: od, to: koniec } = monthRange(w.miesiac);
  const kpir = w.kpir ?? null;
  const zaplaconeW = (miesiac: string, rodzaj: RodzajRozliczenia, pole: 'kwotaGr' | 'spoleczneBezFpGr') =>
    przyrosty.filter((z) => z.rodzaj === rodzaj && z.miesiacZaplaty === miesiac).reduce((s, z) => s + z[pole], 0);
  const brakKpir = (miesiace: string[]) => ({
    ok: false as const,
    brak: `KPiR ma braki w miesiącach: ${miesiace.map(monthLabel).join(', ')}. Dopóki są, tej kwoty nie liczymy; lista jest w zakładce „Ewidencja”.`,
    miesiacBraku: najwczesniejszy(miesiace),
  });

  const pit = ((): Czesciowy<{ zaliczka: ZaliczkaMiesiaca; lancuch: MiesiacPit[] }> => {
    if (!kpir) return { ok: false, brak: 'Nie udało się odczytać KPiR, więc zaliczki nie liczymy.' };
    const braki = brakiKpirOkresu(kpir.rok, `${rok}-01-01`, koniec);
    if (braki.length > 0) return brakKpir(miesiaceBrakow(braki));
    const podzial = brakPodzialu(w.platnosci, `${rok}-01`, w.miesiac);
    if (podzial) return { ok: false, brak: podzial };
    const lancuch: MiesiacPit[] = [];
    for (let m = 1; m <= nr; m++) {
      const miesiac = miesiacNr(rok, m);
      const g = monthRange(miesiac);
      const sumy = sumyKpir(wierszeKpirOkresu(kpir.rok, g.from, g.to));
      lancuch.push({
        miesiac,
        przychodGr: sumy.przychodGr,
        kosztyGr: sumy.kosztyGr,
        spoleczneZaplaconeGr: zaplaconeW(miesiac, 'zus_spoleczne', 'spoleczneBezFpGr'),
        zdrowotnaZaplaconaGr: zaplaconeW(miesiac, 'zdrowotna', 'kwotaGr'),
      });
    }
    const z = zaliczkiPit(forma, lancuch, { skala: p.skala.liczby, liniowy: p.liniowy.liczby });
    if (!z.ok) return z;
    return { ok: true, zaliczka: z.miesiace[z.miesiace.length - 1], lancuch };
  })();

  const rokSkladkowy = rokSkladkowyZdrowotnej(w.miesiac);
  const poprzedni = miesiacNr(nr === 1 ? rok - 1 : rok, nr === 1 ? 12 : nr - 1);
  const zdrowotna = ((): Czesciowy<{ zdrowotna: ZdrowotnaOdDochodu }> => {
    const pz = w.parametry(rokSkladkowy);
    if (!pz) {
      return {
        ok: false,
        brak: `Brak parametrów składki zdrowotnej na rok składkowy od lutego ${rokSkladkowy} r. do stycznia ${rokSkladkowy + 1} r., więc tej składki nie liczymy.`,
      };
    }
    const ksiega = nr === 1 ? (kpir?.poprzedni ?? null) : (kpir?.rok ?? null);
    if (!ksiega) {
      const powod = nr === 1 ? kpir?.brakPoprzedniego : undefined;
      return {
        ok: false,
        brak: powod
          ? `Brak KPiR za ${monthLabel(poprzedni)}, od której liczy się składka zdrowotna, więc tej składki nie liczymy. ${powod}`
          : `Nie udało się odczytać KPiR za ${monthLabel(poprzedni)}, więc składki zdrowotnej nie liczymy.`,
      };
    }
    const rokDochodu = Number(poprzedni.slice(0, 4));
    const braki = brakiKpirOkresu(ksiega, `${rokDochodu}-01-01`, monthRange(poprzedni).to);
    if (braki.length > 0) return brakKpir(miesiaceBrakow(braki));
    const podzial = brakPodzialu(w.platnosci, `${rokDochodu}-01`, poprzedni);
    if (podzial) return { ok: false, brak: podzial };
    // Z-086 (R-0042-v2): art. 81 ust. 2c nie mówi jasno, czy strata z wcześniejszego miesiąca roku obniża dochód
    // następnych. Kwota jest pewna tylko wtedy, gdy z przeniesieniem straty i bez niego wychodzi ta sama składka.
    let dochod = 0;
    let dochodPoStracie = 0;
    let strataGr = 0;
    let zeStrata: string[] = [];
    for (let m = 1; m <= Number(poprzedni.slice(5, 7)); m++) {
      const miesiac = miesiacNr(rokDochodu, m);
      const g = monthRange(miesiac);
      const sumy = sumyKpir(wierszeKpirOkresu(ksiega, g.from, g.to).filter(doZdrowotnej(w.pozaZdrowotna)));
      dochod = sumy.przychodGr - sumy.kosztyGr - zaplaconeW(miesiac, 'zus_spoleczne', 'spoleczneBezFpGr');
      // Strata zużyta przed tym miesiącem już na niego nie wpływa, więc powód jej nie nazywa.
      if (strataGr === 0) zeStrata = [];
      if (dochod < 0) zeStrata.push(miesiac);
      dochodPoStracie = dochod - strataGr;
      strataGr = Math.max(0, -dochodPoStracie);
    }
    const bezStraty = zdrowotnaOdDochodu(forma, dochod, pz.zdrowotna.liczby);
    const poStracie = zdrowotnaOdDochodu(forma, dochodPoStracie, pz.zdrowotna.liczby);
    if (bezStraty.ok && poStracie.ok && bezStraty.zdrowotna.skladkaGr !== poStracie.zdrowotna.skladkaGr) {
      return {
        ok: false,
        brak:
          `W KPiR koszty i zapłacone składki społeczne są wyższe niż przychód za: ${zeStrata.map(monthLabel).join(', ')}, ` +
          `a przepis nie mówi jasno, czy taka strata obniża dochód za ${monthLabel(poprzedni)}. ` +
          'Składki zdrowotnej dlatego nie liczymy, jej kwotę ustala księgowa.',
      };
    }
    return bezStraty;
  })();

  const pozycje: PozycjaMiesiaca[] = [
    pit.ok
      ? {
          ok: true,
          rodzaj: 'pit',
          kwotaGr: pit.zaliczka.zaliczkaGr,
          termin: termin('zaliczkaPit'),
          wejscia: { forma, lancuch: pit.lancuch },
          szczegoly: { zaliczka: pit.zaliczka, profil: { id: wersja.id, forma } },
        }
      : { ok: false, rodzaj: 'pit', termin: termin('zaliczkaPit'), ...powodBraku(pit) },
    pozycjaZus,
    zdrowotna.ok
      ? {
          ok: true,
          rodzaj: 'zdrowotna',
          kwotaGr: zdrowotna.zdrowotna.skladkaGr,
          termin: termin('zus'),
          wejscia: { forma, dochodGr: zdrowotna.zdrowotna.dochodGr, zMiesiaca: poprzedni },
        }
      : { ok: false, rodzaj: 'zdrowotna', termin: termin('zus'), ...powodBraku(zdrowotna) },
  ];

  const miesiaca = kpir && brakiKpirOkresu(kpir.rok, od, koniec).length === 0 ? sumyKpir(wierszeKpirOkresu(kpir.rok, od, koniec)) : null;
  return {
    miesiac: w.miesiac,
    profil: wersja,
    przychodGr: miesiaca?.przychodGr ?? null,
    kosztyGr: miesiaca?.kosztyGr ?? null,
    skladki,
    zdrowotna: null,
    zdrowotnaOdDochodu: zdrowotna.ok ? zdrowotna.zdrowotna : null,
    ryczalt: null,
    pit: pit.ok ? pit.zaliczka : null,
    vat: null,
    pozycje,
  };
}
