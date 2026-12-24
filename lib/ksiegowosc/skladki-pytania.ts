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
 *
 * Brak odpowiedzi podaje silnikowi odczyt z bazy, wprost: `null` (`zWiersza`, typ
 * `WersjaZBazy` wyklucza pominięcie). Kwota jest wtedy tylko przy „nie”. Wersja bez
 * tych pól nie pochodzi z bazy (wzorce i testy filtra) i liczy się jak przed Z-099;
 * że aplikacja takiej nie podaje, pilnuje ksiegowosc-skladki-pytania.test.ts.
 */

import { monthLabel } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import type { EtapZus, WersjaProfilu } from '@/lib/ksiegowosc/profil';

export const ODPOWIEDZI = ['nie', 'tak', 'nie_wiem'] as const;
export type Odpowiedz = (typeof ODPOWIEDZI)[number];

export const NAZWY_ODPOWIEDZI: Readonly<Record<Odpowiedz, string>> = { nie: 'Nie', tak: 'Tak', nie_wiem: 'Nie wiem' };

export type PoleZus = 'inneOsoby' | 'wylaczenieUlg';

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

const GDZIE = 'w Księgowości, w zakładce „Ustawienia podatkowe”, w części „Składki ZUS”.';
const GDZIE_KWOTA = 'Kwota jest w PUE ZUS albo u księgowej.';
const ZMIANA = `Rodzaj składek i odpowiedzi zmienia się ${GDZIE}`;

/** Pytania, które stoją przy etapie; bez wybranego etapu żadne. */
export function pytaniaEtapu(etap: EtapZus | ''): readonly PytanieZus[] {
  if (etap === '') return [];
  return etap === 'ulga_na_start' || etap === 'preferencyjny' ? [INNE_OSOBY, WYLACZENIE_ULG] : [INNE_OSOBY];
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

/** Czy składki społeczne tej wersji mają zawsze „brak”, niezależnie od miesiąca. */
export function skladkiBezKwoty(w: WersjaProfilu): boolean {
  return w.zusEtap === 'maly_zus_plus' || pytaniaEtapu(w.zusEtap).some((p) => w[p.pole] !== undefined && w[p.pole] !== 'nie');
}

/** Czy wersje różnią się odpowiedzią na pytanie, które stoi przy etapie. */
export function inneOdpowiedzi(a: WersjaProfilu, b: WersjaProfilu): boolean {
  return pytaniaEtapu(a.zusEtap).some((p) => (a[p.pole] ?? null) !== (b[p.pole] ?? null));
}

/** Odpowiedzi w historii ustawień, np. „inne osoby w ZUS: nie”. */
export function opisOdpowiedzi(w: WersjaProfilu): string[] {
  return pytaniaEtapu(w.zusEtap).map((p) => {
    const odpowiedz = w[p.pole];
    const tekst = (odpowiedz && NAZWY_ODPOWIEDZI[odpowiedz]) || 'bez odpowiedzi';
    return `${p.nazwa.charAt(0).toLowerCase()}${p.nazwa.slice(1)}: ${tekst.toLowerCase()}`;
  });
}
