/**
 * Pytania przy składkach społecznych (Z-099): sytuacje, w których program nie
 * zna podstawy albo stopy, więc zamiast kwoty daje „brak” z powodem.
 *
 * - Inne osoby w ZUS, przy każdym etapie: przelew do ZUS jest jeden i obejmuje
 *   ich składki, a płatnikowi z co najmniej 10 ubezpieczonymi stopę wypadkową
 *   ustala ZUS (art. 28 ust. 2 ustawy wypadkowej). Stopa obowiązuje od kwietnia
 *   do marca, więc pytanie obejmuje dwa poprzednie lata: do marca liczy się wcześniejszy.
 * - Wyłączenie ulgi na start i składek preferencyjnych: art. 18a ust. 2 ustawy
 *   o systemie ubezpieczeń społecznych i art. 18 ust. 1 Prawa przedsiębiorców.
 * - Mały ZUS plus: podstawa zależy od dochodu z poprzedniego roku (art. 18c
 *   ustawy o systemie ubezpieczeń społecznych), a tego program nie liczy.
 * - Podstawa wyższa niż najniższa (Z-111), przy pełnych i preferencyjnych: art. 18
 *   ust. 8 i art. 18a tej ustawy pozwalają zadeklarować wyższą, a program liczy od
 *   najniższej. Przy ryczałcie wyższe składki mogą też obniżyć przychód pod próg
 *   składki zdrowotnej (`brakProguZdrowotnej`).
 *
 * Osobno stoi pytanie o najniższą pensję na etacie (Z-111): dotyczy tylko składki
 * zdrowotnej w kwotach biura (`zdanieOPensji`), więc nie ma go w `pytaniaEtapu`.
 *
 * Brak odpowiedzi podaje silnikowi odczyt z bazy, wprost: `null` (`zWiersza`, typ
 * `WersjaZBazy` wyklucza pominięcie). Kwota jest wtedy tylko przy „nie”. Wersja bez
 * tych pól nie pochodzi z bazy (wzorce i testy filtra) i liczy się jak przed Z-099;
 * że aplikacja takiej nie podaje, pilnuje ksiegowosc-skladki-pytania.test.ts.
 */

import { monthLabel, monthRange } from '@/lib/expenses/month';
import { formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import type { EtapZus, Forma, WersjaProfilu } from '@/lib/ksiegowosc/profil';

export const ODPOWIEDZI = ['nie', 'tak', 'nie_wiem'] as const;
export type Odpowiedz = (typeof ODPOWIEDZI)[number];

export const NAZWY_ODPOWIEDZI: Readonly<Record<Odpowiedz, string>> = { nie: 'Nie', tak: 'Tak', nie_wiem: 'Nie wiem' };

export type PoleZus = 'inneOsoby' | 'wylaczenieUlg' | 'wyzszaPodstawa' | 'najnizszaPensja';

export interface PytanieZus {
  pole: PoleZus;
  /** Etykieta w formularzu i w historii ustawień. */
  nazwa: string;
  pytanie: string;
  /** Pytanie w zdaniu o braku: „na pytanie …”. */
  oCo: string;
  /** Co znaczy odpowiedź „tak”: początek zdania o braku. */
  tak: string;
}

const INNE_OSOBY: PytanieZus = {
  pole: 'inneOsoby',
  nazwa: 'Inne osoby w ZUS',
  pytanie:
    'Czy firma zgłasza do ZUS inne osoby (pracowników, zleceniobiorców, osoby współpracujące) ' +
    'albo miała w jednym z dwóch poprzednich lat średnio co najmniej 10 ubezpieczonych?',
  oCo: 'o inne osoby w ZUS',
  tak:
    'Według ustawień podatkowych firma zgłasza do ZUS inne osoby albo miała w jednym z dwóch poprzednich lat średnio co najmniej 10 ubezpieczonych. ' +
    'Przelew do ZUS obejmuje wtedy także składki tych osób, a stopa wypadkowa może być inna',
};

const WYLACZENIE_ULG: PytanieZus = {
  pole: 'wylaczenieUlg',
  nazwa: 'Inna działalność i były pracodawca',
  pytanie:
    'Czy właściciel prowadzi inną pozarolniczą działalność albo prowadził ją w 60 miesiącach kalendarzowych przed startem tej, ' +
    'albo robi dla byłego pracodawcy to, co robił u niego na etacie przed dniem rozpoczęcia działalności w bieżącym lub w poprzednim roku kalendarzowym?',
  oCo: 'o inną działalność i byłego pracodawcę',
  tak:
    'W ustawieniach podatkowych na pytanie o inną działalność i byłego pracodawcę jest odpowiedź „tak”. ' +
    'Ulga na start i składki preferencyjne wtedy nie przysługują',
};

const WYZSZA_PODSTAWA: PytanieZus = {
  pole: 'wyzszaPodstawa',
  nazwa: 'Podstawa składek wyższa niż najniższa',
  pytanie: 'Czy do ZUS zgłoszono podstawę składek społecznych wyższą niż najniższa przy tym rodzaju składek?',
  oCo: 'o podstawę składek wyższą niż najniższa',
  tak: 'Według ustawień podatkowych do ZUS zgłoszono podstawę składek wyższą niż najniższa, a program liczy składki tylko od najniższej',
};

const NAJNIZSZA_PENSJA: PytanieZus = {
  pole: 'najnizszaPensja',
  nazwa: 'Najniższa pensja na etacie',
  pytanie:
    'Czy pensja brutto z umowy o pracę to najniższa krajowa (płaca minimalna)? Odpowiedź „nie” znaczy, że pensja jest wyższa. ' +
    'Płaca minimalna zmienia się co roku, więc odpowiedź dotyczy tylko roku, w którym zaczynają się te ustawienia, i tylko składki zdrowotnej.',
  oCo: 'o najniższą pensję na etacie',
  tak: 'Według ustawień podatkowych pensja brutto z umowy o pracę to najniższa krajowa',
};

const GDZIE = 'w Księgowości, w zakładce „Ustawienia podatkowe”, w części „Składki ZUS”.';
const GDZIE_KWOTA = 'Kwota jest w PUE ZUS albo u księgowej.';
const ZMIANA = `Rodzaj składek i odpowiedzi zmienia się ${GDZIE}`;

const PYTANIA_ETAPU: Readonly<Record<EtapZus, readonly PytanieZus[]>> = {
  ulga_na_start: [INNE_OSOBY, WYLACZENIE_ULG],
  preferencyjny: [INNE_OSOBY, WYLACZENIE_ULG, WYZSZA_PODSTAWA],
  maly_zus_plus: [INNE_OSOBY],
  pelny: [INNE_OSOBY, WYZSZA_PODSTAWA],
  etat_obok: [INNE_OSOBY],
};

/** Pytania, od których zależą składki społeczne etapu; bez wybranego etapu żadne. */
export function pytaniaEtapu(etap: EtapZus | ''): readonly PytanieZus[] {
  return etap === '' ? [] : PYTANIA_ETAPU[etap];
}

/** Wszystkie pytania części „Składki ZUS” przy tym etapie i formie opodatkowania. */
export function pytaniaUstawien(etap: EtapZus | '', forma: Forma | ''): readonly PytanieZus[] {
  return etap === 'etat_obok' && forma === 'ryczalt' ? [...pytaniaEtapu(etap), NAJNIZSZA_PENSJA] : pytaniaEtapu(etap);
}

/** Komunikat przy polu, gdy zapis nie ma odpowiedzi. */
export const bezOdpowiedzi = (p: PytanieZus): string => `Brak odpowiedzi na pytanie ${p.oCo}.`;

/** Powód, dla którego składek społecznych miesiąca nie liczymy, albo `null`, gdy wolno liczyć. */
export function brakZPytan(miesiac: string, wersja: WersjaProfilu): string | null {
  const nieLiczymy = `więc składek społecznych za ${monthLabel(miesiac)} nie liczymy.`;
  if (wersja.zusEtap === 'maly_zus_plus') {
    return `Przy etapie „Mały ZUS plus” podstawa składek zależy od dochodu z poprzedniego roku, ${nieLiczymy} ${GDZIE_KWOTA}`;
  }
  for (const p of pytaniaEtapu(wersja.zusEtap)) {
    const odpowiedz = wersja[p.pole];
    if (odpowiedz === undefined || odpowiedz === 'nie') continue;
    if (odpowiedz === 'tak') return `${p.tak}, ${nieLiczymy} ${GDZIE_KWOTA} ${ZMIANA}`;
    if (odpowiedz === 'nie_wiem') return `W ustawieniach podatkowych na pytanie ${p.oCo} jest odpowiedź „nie wiem”, ${nieLiczymy} ${ZMIANA}`;
    // Każda wersja ustawień ma własne odpowiedzi, więc powód mówi, której brakuje.
    return `W ustawieniach podatkowych od ${formatIsoDatePl(wersja.validFrom)} brakuje odpowiedzi na pytanie ${p.oCo}, ${nieLiczymy} Odpowiada się ${GDZIE}`;
  }
  return null;
}

/** Wersje obowiązujące w którymś dniu od `od` do `koniec` (RRRR-MM-DD), rosnąco. */
function wersjeOkresu(wersje: readonly WersjaProfilu[], od: string, koniec: string): WersjaProfilu[] {
  const rosnaco = [...wersje].sort((a, b) => a.validFrom.localeCompare(b.validFrom));
  return rosnaco.filter((w, i) => w.validFrom <= koniec && (rosnaco[i + 1]?.validFrom ?? '9999') > od);
}

/**
 * Powód, dla którego przy ryczałcie nie znamy progu składki zdrowotnej, choć przychód jest ponad `progGr`: przy podstawie
 * wyższej niż najniższa zapłacone składki społeczne mogły go obniżyć (Z-111). Liczą się wszystkie miesiące, których składki
 * odejmuje się w tym roku, od grudnia poprzedniego (jego składki płaci się w styczniu). `null`: próg jest znany.
 */
export function brakProguZdrowotnej(miesiac: string, wersje: readonly WersjaProfilu[], progGr: number): string | null {
  const odGrudnia = `${Number(miesiac.slice(0, 4)) - 1}-12-01`;
  const p = WYZSZA_PODSTAWA;
  for (const w of wersjeOkresu(wersje, odGrudnia, monthRange(miesiac).to)) {
    const odpowiedz = pytaniaEtapu(w.zusEtap).includes(p) ? w[p.pole] : undefined;
    if (odpowiedz === undefined || odpowiedz === 'nie') continue;
    const ustawienia = `ustawieniach podatkowych od ${formatIsoDatePl(w.validFrom)}`;
    const skutek =
      `a przychód od stycznia jest ponad próg ${formatPlnPlain(progGr / 100)}. Zapłacone składki społeczne obniżają ten przychód, a ich kwoty wtedy nie znamy, ` +
      `więc składki zdrowotnej za ${monthLabel(miesiac)} nie liczymy.`;
    if (odpowiedz === null) return `W ${ustawienia} brakuje odpowiedzi na pytanie ${p.oCo}, ${skutek} Odpowiada się ${GDZIE}`;
    return `W ${ustawienia} na pytanie ${p.oCo} jest odpowiedź „${NAZWY_ODPOWIEDZI[odpowiedz].toLowerCase()}”, ${skutek} ${GDZIE_KWOTA} ${ZMIANA}`;
  }
  return null;
}

const odpowiedzNaRok = (w: WersjaProfilu, miesiac: string): boolean => w.validFrom.slice(0, 4) === miesiac.slice(0, 4);

/**
 * Czy według ustawień pensja z etatu jest w tym miesiącu wyższa niż najniższa (Z-111). Płaca minimalna rośnie co roku,
 * więc odpowiedź liczy się tylko w roku, w którym zaczyna się ta wersja ustawień.
 */
export const pensjaWyzszaNizNajnizsza = (w: WersjaProfilu, miesiac: string): boolean => w.najnizszaPensja === 'nie' && odpowiedzNaRok(w, miesiac);

/** Co z odpowiedzią o pensji, gdy nie wyklucza ona zwolnienia ze składki zdrowotnej: dopisek do powodu „braku”. */
export function zdanieOPensji(w: WersjaProfilu, miesiac: string): string {
  const p = NAJNIZSZA_PENSJA;
  if (!odpowiedzNaRok(w, miesiac)) {
    const rok = miesiac.slice(0, 4);
    return (
      `Ustawienia podatkowe są od ${formatIsoDatePl(w.validFrom)}, a płaca minimalna zmienia się co roku, więc potrzebna jest odpowiedź na pytanie ${p.oCo} ` +
      `na ${rok} r., w ustawieniach od 01.01.${rok}. Odpowiada się ${GDZIE}`
    );
  }
  if (w.najnizszaPensja === 'tak') return `${p.tak}, a program nie rozstrzyga, czy zwolnienie ze składki przysługuje. ${ZMIANA}`;
  if (w.najnizszaPensja === 'nie_wiem') return `W ustawieniach podatkowych na pytanie ${p.oCo} jest odpowiedź „nie wiem”. ${ZMIANA}`;
  return `W ustawieniach podatkowych od ${formatIsoDatePl(w.validFrom)} brakuje odpowiedzi na pytanie ${p.oCo}. Odpowiada się ${GDZIE}`;
}

/** Czy składki społeczne tej wersji mają zawsze „brak”, niezależnie od miesiąca. */
export function skladkiBezKwoty(w: WersjaProfilu): boolean {
  return w.zusEtap === 'maly_zus_plus' || pytaniaEtapu(w.zusEtap).some((p) => w[p.pole] !== undefined && w[p.pole] !== 'nie');
}

/** Czy wersje różnią się odpowiedzią, od której zależą składki społeczne. */
export function inneOdpowiedzi(a: WersjaProfilu, b: WersjaProfilu): boolean {
  return pytaniaEtapu(a.zusEtap).some((p) => (a[p.pole] ?? null) !== (b[p.pole] ?? null));
}

/** Odpowiedzi w historii ustawień, np. „inne osoby w ZUS: nie”. */
export function opisOdpowiedzi(w: WersjaProfilu): string[] {
  return pytaniaUstawien(w.zusEtap, w.forma).map((p) => {
    const odpowiedz = w[p.pole];
    const tekst = (odpowiedz && NAZWY_ODPOWIEDZI[odpowiedz]) || 'bez odpowiedzi';
    return `${p.nazwa.charAt(0).toLowerCase()}${p.nazwa.slice(1)}: ${tekst.toLowerCase()}`;
  });
}
