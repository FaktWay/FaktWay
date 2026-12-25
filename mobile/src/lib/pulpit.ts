/**
 * Pulpit na prawdziwym koncie (Z-045): z odpowiedzi `GET /pulpit` i
 * `GET /ksiegowosc` robi to, co rysuje `komponenty/pulpit-konta.tsx`. Kwot nie
 * liczy: przepisuje je z serwera. Miesiąc bierze z odpowiedzi, nie z zegara
 * telefonu. Bez React Native: czyta go test strony
 * (`tests/unit/mobile-pulpit.test.ts`), stąd importy względne.
 */
import { bezDlugichMyslnikow } from './api/bledy';
import type { TenMiesiacOdpowiedz } from './api/kontrakt';
import type { BiuroOdpowiedz } from './api/kontrakt-biuro';
import type { PulpitOdpowiedz } from './api/kontrakt-pulpit';
import { doZaplatyGr } from './do-zaplaty';
import { dataPelna } from './format';
import { dzienZnacznika } from './wiecej';

/** Miesiąc w miejscowniku z przyimkiem („we wrześniu”); `Intl` takiej formy nie daje. */
const W_MIESIACU = [
  'w styczniu', 'w lutym', 'w marcu', 'w kwietniu', 'w maju', 'w czerwcu',
  'w lipcu', 'w sierpniu', 'we wrześniu', 'w październiku', 'w listopadzie', 'w grudniu',
] as const;

/** „w grudniu” z RRRR-MM. */
export function wMiesiacu(miesiac: string): string {
  return W_MIESIACU[Number(miesiac.slice(5, 7)) - 1] ?? 'w tym miesiącu';
}

/** Liczby, której serwer nie podał, nie zastępujemy zerem. */
const BRAK_DANYCH = 'b.d.';

export type KartaPulpitu =
  | {
      rodzaj: 'wynik';
      /** „Zysk w grudniu” albo „Strata w grudniu”. */
      podpis: string;
      wynikGr: number;
      przychodGr: number;
      kosztyGr: number;
      /** Liczba faktur w KSeF albo „b.d.”. */
      faktury: string;
      /** Wynik na koniec kolejnych dni od 1.; `null`: bez wykresu. */
      narastajacoGr: number[] | null;
      /** Średni miesiąc; `null`: bez linii, plakietki i zdania o średniej. */
      sredniGr: number | null;
      dniWMiesiacu: number;
      pierwszyDzien: string;
      ostatniDzien: string;
      /** Miesiąc bez żadnego dokumentu przy pełnych danych. */
      pusty: boolean;
      /** Zdania pod liczbami: niepełne dane i części, których serwer nie policzył. */
      uwagi: string[];
    }
  /** Serwer nie policzył wyniku; liczba faktur jest osobną częścią i zostaje. */
  | { rodzaj: 'blad'; tytul: string; zdanie: string; faktury: string }
  /** Tryb „przyklad”: KSeF niepotwierdzony, żadnej liczby. */
  | { rodzaj: 'podlacz'; tytul: string; zdanie: string };

export function kartaPulpitu(d: PulpitOdpowiedz): KartaPulpitu {
  if (d.tryb === 'przyklad') {
    return { rodzaj: 'podlacz', tytul: 'Podłącz KSeF', zdanie: 'Wynik miesiąca policzymy z Twoich faktur, gdy połączysz firmę z KSeF.' };
  }
  const [rok, miesiac] = d.miesiac.split('-').map(Number) as [number, number];
  const kiedy = wMiesiacu(d.miesiac);
  const faktury = d.fakturyWKsef.ok ? String(d.fakturyWKsef.dane.liczba) : BRAK_DANYCH;
  if (!d.wynik.ok) {
    return { rodzaj: 'blad', tytul: `Nie udało się policzyć wyniku ${kiedy}`, zdanie: bezDlugichMyslnikow(d.wynik.blad), faktury };
  }

  const { przychodGr, kosztyGr, wynikGr } = d.wynik.dane;
  const synchronizacja = d.tryb === 'synchronizacja';
  const kosztyOd = dzienZnacznika(d.kosztyKsefOd);
  // Dopóki historia z KSeF się pobiera, starsze miesiące mogą nie mieć kosztów i średnia byłaby za wysoka.
  const pelneDane = !synchronizacja && d.kosztyKsefOd === null;
  const dniWMiesiacu = new Date(Date.UTC(rok, miesiac, 0)).getUTCDate();

  const uwagi: string[] = [];
  if (synchronizacja) uwagi.push('Pobieramy faktury z KSeF. Liczby uzupełnią się same.');
  if (kosztyOd) uwagi.push(`Koszty z KSeF są pełne od ${dataPelna(kosztyOd)}.`);
  if (!d.fakturyWKsef.ok) uwagi.push(`Liczba faktur w KSeF: ${bezDlugichMyslnikow(d.fakturyWKsef.blad)}`);
  if (!d.narastajaco.ok) uwagi.push(`Wykres miesiąca: ${bezDlugichMyslnikow(d.narastajaco.blad)}`);
  if (!d.srednia.ok && pelneDane) uwagi.push(`Średni miesiąc: ${bezDlugichMyslnikow(d.srednia.blad)}`);

  return {
    rodzaj: 'wynik',
    podpis: `${wynikGr < 0 ? 'Strata' : 'Zysk'} ${kiedy}`,
    wynikGr,
    przychodGr,
    kosztyGr,
    faktury,
    narastajacoGr: d.narastajaco.ok ? d.narastajaco.dane.map((p) => p.wynikGr) : null,
    sredniGr: pelneDane && d.srednia.ok ? d.srednia.dane.wynikGr : null,
    dniWMiesiacu,
    pierwszyDzien: `${d.miesiac}-01`,
    ostatniDzien: `${d.miesiac}-${dniWMiesiacu}`,
    pusty: pelneDane && przychodGr === 0 && kosztyGr === 0 && d.fakturyWKsef.ok && d.fakturyWKsef.dane.liczba === 0,
    uwagi,
  };
}

/** Tyle Pulpit czyta z „Ten miesiąc”. */
type Rozliczenie = Pick<TenMiesiacOdpowiedz, 'wlaczona' | 'braki' | 'pozycje'>;

export type TerminPulpitu = { termin: string; pozycje: { rodzaj: string; nazwa: string; kwotaGr: number }[] };

/**
 * „Nadchodzące”: pozycje rozliczenia z kwotą do zapłaty, pogrupowane po
 * faktycznym terminie, od najbliższego. Pozycja bez kwoty i zapłacona terminu
 * nie tworzy; przy wyłączonym module albo brakach nie ma żadnego.
 */
export function terminyPulpitu(d: Rozliczenie | undefined): TerminPulpitu[] {
  if (!d?.wlaczona || d.braki) return [];
  const grupy = new Map<string, TerminPulpitu['pozycje']>();
  for (const p of d.pozycje) {
    const kwotaGr = doZaplatyGr(p);
    if (!p.termin || kwotaGr === 0) continue;
    const pozycje = grupy.get(p.termin.faktyczny) ?? [];
    pozycje.push({ rodzaj: p.rodzaj, nazwa: p.nazwa, kwotaGr });
    grupy.set(p.termin.faktyczny, pozycje);
  }
  return [...grupy].map(([termin, pozycje]) => ({ termin, pozycje })).sort((a, b) => a.termin.localeCompare(b.termin));
}

/**
 * Dlaczego „Nadchodzące” nie ma terminów, choć może być coś do zapłaty; `null`:
 * terminy są, nic nie zostało do zapłaty albo moduł jest wyłączony. Powód stoi
 * w `braki` albo przy pozycjach bez kwoty (Z-018: serwer oddaje wtedy
 * `braki: null`). Z pozycji pierwszy jest VAT: na jego brak klient może coś
 * poradzić, a pozostałe czekają na nas albo na biuro.
 */
export function brakTerminow(d: Rozliczenie | undefined): string | null {
  if (!d?.wlaczona) return null;
  if (d.braki) return bezDlugichMyslnikow(d.braki[0] ?? 'Uzupełnij dane w Księgowości.');
  const bezKwoty = d.pozycje.filter((p) => p.kwotaGr === null);
  if (bezKwoty.length === 0 || terminyPulpitu(d).length > 0) return null;
  const powod = bezKwoty.find((p) => p.rodzaj === 'vat')?.brak ?? bezKwoty.find((p) => p.brak)?.brak;
  return bezDlugichMyslnikow(powod ?? 'Szczegóły są w Księgowości.');
}

/**
 * Zdanie pod terminami, gdy część pozycji nie ma kwoty: bez niego sam VAT wyglądałby na wszystko, co jest do zapłaty.
 * Dotyczy tylko firmy bez biura: w firmie z biurem serwer nie podaje żadnej kwoty, także VAT (`vatKlienta`, lib/ksiegowosc/ten-miesiac-dane.ts).
 */
function resztaBezKwot(d: Rozliczenie | undefined): string | undefined {
  const nazwy = d?.pozycje.filter((p) => p.kwotaGr === null).map((p) => p.nazwa) ?? [];
  return nazwy.length === 0 ? undefined : `Kwot pozostałych rozliczeń tu nie pokazujemy: ${nazwy.join(', ')}. Powód jest w „Ten miesiąc”.`;
}

/** Stopka sekcji z terminami; `undefined`, gdy nie ma nic do powiedzenia (zwykły Pulpit), nigdy pusty napis. */
export function stopkaTerminow(reszta: string | undefined, nieOdswiezono: string | undefined): string | undefined {
  return [reszta, nieOdswiezono].filter(Boolean).join(' ') || undefined;
}

/**
 * Sekcja „Nadchodzące”. Jej brak znaczy „nic do zapłaty”, więc nieudany odczyt
 * (`blad`, także przy starych danych), brak wszystkich kwot (`brak`) i części
 * z nich (`reszta`) widać. Powód braku pokazujemy tylko firmie bez biura;
 * firmie z biurem mówimy, że kwoty podaje biuro (`odBiura`: jego nazwa). Przy
 * wyłączonym module sekcji nie ma, bo firma nie rozlicza się w FaktWay (opis
 * zadania Z-045).
 */
export function stanTerminow(
  ten: { stan: 'ladowanie' | 'gotowe' | 'blad'; dane?: Rozliczenie; blad?: string } | null,
  biuro: { dane?: BiuroOdpowiedz; blad?: string } | null,
): { terminy: TerminPulpitu[]; blad?: string; brak?: string; odBiura?: string; reszta?: string } {
  if (ten?.dane && !ten.dane.wlaczona) return { terminy: [] };
  const brak = brakTerminow(ten?.dane);
  if (brak !== null) {
    if (!biuro?.dane) return { terminy: [], blad: biuro?.blad };
    if (biuro.dane.biuro) return { terminy: [], odBiura: biuro.dane.biuro.nazwa, blad: ten?.blad };
    return { terminy: [], brak, blad: ten?.blad };
  }
  const terminy = terminyPulpitu(ten?.dane);
  return { terminy, blad: ten?.blad, reszta: terminy.length > 0 ? resztaBezKwot(ten?.dane) : undefined };
}

export type StanDoPrzejrzenia =
  | { rodzaj: 'szkielet' }
  | { rodzaj: 'blad'; zdanie: string }
  | { rodzaj: 'lista'; blad: string | undefined }
  | { rodzaj: 'pusto' }
  | { rodzaj: 'opisane' };

/**
 * „Do przejrzenia”. Stan konta podaje pustą listę także wtedy, gdy wydatków
 * jeszcze nie wczytano, a faktury są z pamięci: pusta lista nie znaczy więc
 * „wszystko opisane”, a po nieudanym odczycie widać błąd.
 */
export function stanDoPrzejrzenia(z: {
  kosztow: number;
  nieopisanych: number;
  dane: { stan: 'ladowanie' | 'gotowe' | 'blad'; blad?: string; wydatkiBlad?: string; bezSieci: boolean };
}): StanDoPrzejrzenia {
  const { dane } = z;
  // Przy błędzie całego pobrania zdanie nad listą daje już `NotaDanych`.
  if (z.nieopisanych > 0) return { rodzaj: 'lista', blad: dane.wydatkiBlad };
  if (dane.stan === 'ladowanie') return { rodzaj: 'szkielet' };
  const zdanie = dane.wydatkiBlad ?? dane.blad;
  if (zdanie || dane.stan === 'blad' || dane.bezSieci) return { rodzaj: 'blad', zdanie: zdanie ?? 'Spróbuj ponownie za chwilę.' };
  return { rodzaj: z.kosztow === 0 ? 'pusto' : 'opisane' };
}

/**
 * Plakietka „+123,00 zł wobec średniej”: wynik minus część średniego miesiąca
 * za dni, które minęły. `null`: nie ma z czym porównać.
 */
export function porownanieZeSrednia(z: { wynikGr: number; sredniGr: number | null; dni: number; dniWMiesiacu: number }): number | null {
  if (z.sredniGr === null || z.dni === 0) return null;
  return z.wynikGr - Math.round((z.sredniGr * z.dni) / z.dniWMiesiacu);
}

/** Zakres osi wykresu z zapasem 8%: od zera, a przy stracie od kwoty ujemnej, żeby linia nie leżała na zerze. */
export function skalaWyniku(punkty: number[], sredniGr: number | null): { min: number; maks: number } {
  const wszystkie = [0, ...punkty, sredniGr ?? 0];
  return { min: Math.min(...wszystkie) * 1.08, maks: Math.max(...wszystkie, 1) * 1.08 };
}

/** Litera (ma wielką i małą postać) albo cyfra; bez `\p{L}`, bo nie każda wersja Hermesa je zna. */
const literaAlboCyfra = (znak: string) => /\d/.test(znak) || znak.toLowerCase() !== znak.toUpperCase();

/** Pierwsze litery dwóch pierwszych słów nazwy firmy do awatara; cudzysłowy i myślniki pomijamy. */
export function inicjalyFirmy(nazwa: string | undefined): string {
  return (nazwa ?? '')
    .split(/\s+/)
    .map((slowo) => [...slowo].find(literaAlboCyfra) ?? '')
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toLocaleUpperCase('pl');
}
