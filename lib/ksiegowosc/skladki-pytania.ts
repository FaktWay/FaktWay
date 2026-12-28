/**
 * Pytania przy składkach społecznych (Z-099): sytuacje, w których program nie
 * zna podstawy albo stopy, więc zamiast kwoty daje „brak” z powodem.
 *
 * - Inne osoby w ZUS, przy każdym etapie: przelew do ZUS jest jeden i obejmuje
 *   ich składki, a płatnikowi z co najmniej 10 ubezpieczonymi stopę wypadkową
 *   ustala ZUS (art. 28 ust. 2 ustawy wypadkowej). Stopa obowiązuje od kwietnia
 *   do marca, więc pytanie obejmuje dwa poprzednie lata: do marca liczy się wcześniejszy.
 *   Składki za osoby współpracujące obniżają też przychód przy ryczałcie, więc bez „nie” próg
 *   składki zdrowotnej jest nieznany (`brakProguZdrowotnej`). Za pracowników nie obniżają, ale
 *   pytanie ich nie odróżnia, więc „brak” mają także firmy z samymi pracownikami.
 * - Wyłączenie ulgi na start i składek preferencyjnych: art. 18a ust. 2 ustawy
 *   o systemie ubezpieczeń społecznych i art. 18 ust. 1 Prawa przedsiębiorców.
 * - Mały ZUS plus: podstawa zależy od dochodu z poprzedniego roku (art. 18c
 *   ustawy o systemie ubezpieczeń społecznych), a tego program nie liczy.
 * - Podstawa wyższa niż najniższa (Z-111), przy pełnych i preferencyjnych: art. 18
 *   ust. 8 i art. 18a tej ustawy pozwalają zadeklarować wyższą, a program liczy od
 *   najniższej. Przy ryczałcie wyższe składki mogą też obniżyć przychód pod próg
 *   składki zdrowotnej (`brakProguZdrowotnej`).
 *
 * - Inne tytuły do ubezpieczeń, emerytura i renta (Z-150), przy pełnych i preferencyjnych: składka na Fundusz Pracy
 *   i Fundusz Solidarnościowy zależy od sumy podstaw ze wszystkich tytułów (art. 259 ust. 2 ustawy z 20.03.2025 r.
 *   o rynku pracy i służbach zatrudnienia, t.j. Dz.U. 2026 poz. 1575), a emeryt i rencista ma w ZUS inne zasady.
 *   W tym samym pytaniu są osoby, za które tej składki się nie płaci z innego powodu niż wiek (art. 259 ust. 1 pkt 4
 *   lit. a–n tej ustawy; R-0096-v2, warunek W3): ogólne kryterium i częste przykłady, a nie cała lista. Przy składkach
 *   preferencyjnych nie płaci jej nikt, bo podstawa jest za niska, więc pytanie mówi, że to się tu nie liczy.
 *   Każda część pytania daje ten sam „brak”, więc pytanie jest jedno.
 * - Miesiąc 55 albo 60 lat (Z-150), tylko przy pełnych: kobieta od 55 lat i mężczyzna od 60 lat tej składki nie płacą
 *   (art. 261 tej ustawy, R-0096-v2 i R-0104-v2). Odpowiedzią jest miesiąc (RRRR-MM), a nie „tak” albo „nie”, więc pytanie
 *   nie wraca co roku. Do tego miesiąca składka jest, w nim jest „brak”, a od następnego jej nie ma (`poWieku`).
 *
 * Osobno stoi pytanie o najniższą pensję na etacie (Z-111): dotyczy tylko składki
 * zdrowotnej w kwotach biura (`zdanieOPensji`), więc nie ma go w `pytaniaEtapu`.
 *
 * Brak odpowiedzi podaje silnikowi odczyt z bazy, wprost: `null` (`zWiersza`, typ
 * `WersjaZBazy` wyklucza pominięcie). Kwota jest wtedy tylko przy „nie”. Wersja bez
 * tych pól nie pochodzi z bazy (wzorce i testy filtra) i liczy się jak przed Z-099;
 * że aplikacja takiej nie podaje, pilnuje ksiegowosc-skladki-pytania.test.ts.
 */

import { monthLabel, monthRange, shiftMonth } from '@/lib/expenses/month';
import { formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import type { EtapZus, Forma, WersjaProfilu } from '@/lib/ksiegowosc/profil';

export const ODPOWIEDZI = ['nie', 'tak', 'nie_wiem'] as const;
export type Odpowiedz = (typeof ODPOWIEDZI)[number];

/**
 * „Nie” na pytanie o inne tytuły w kolumnie `zus_inne_tytuly` (00297): nie ma innego tytułu, emerytury, renty ani zwolnienia ze składki
 * na Fundusz Pracy. Samo `nie` w tej kolumnie to odpowiedź na wcześniejsze, węższe pytanie, bez zwolnienia, więc `zWiersza` czyta je jako brak odpowiedzi.
 */
export const NIE_O_TYTULACH_W_BAZIE = 'bez_tytulow_i_zwolnien' as const;

export const NAZWY_ODPOWIEDZI: Readonly<Record<Odpowiedz, string>> = { nie: 'Nie', tak: 'Tak', nie_wiem: 'Nie wiem' };

export type PoleZus = 'inneOsoby' | 'wylaczenieUlg' | 'wyzszaPodstawa' | 'inneTytuly' | 'najnizszaPensja';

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

const INNE_TYTULY: PytanieZus = {
  pole: 'inneTytuly',
  nazwa: 'Inne tytuły do ubezpieczeń, emerytura, renta i zwolnienie ze składki na Fundusz Pracy',
  pytanie:
    'Czy właściciel ma oprócz tej działalności inny tytuł do ubezpieczeń (etat, także część etatu, zlecenie, spółkę, inną działalność, KRUS) albo prawo do emerytury lub renty, ' +
    'albo jest zwolniony ze składki na Fundusz Pracy, na przykład ma świadczenie pielęgnacyjne lub przedemerytalne, jest na urlopie wychowawczym albo jest osobą duchowną? ' +
    'Wiek i niska podstawa składek się tu nie liczą.',
  oCo: 'o inne tytuły do ubezpieczeń, emeryturę, rentę i zwolnienie ze składki na Fundusz Pracy',
  tak:
    'Według ustawień podatkowych właściciel ma inny tytuł do ubezpieczeń, prawo do emerytury lub renty albo jest zwolniony ze składki na Fundusz Pracy. ' +
    'Każda z tych rzeczy może zmienić kwotę składek',
};

/** Pytanie z miesiącem zamiast „tak” i „nie” (Z-150). */
export const PYTANIE_O_WIEK = {
  nazwa: 'Miesiąc ukończenia 55 albo 60 lat',
  pytanie:
    'W którym miesiącu właścicielka kończy 55 lat albo właściciel kończy 60 lat? Może to być miesiąc, który już minął. ' +
    'Od następnego miesiąca nie ma składki na Fundusz Pracy i Fundusz Solidarnościowy. Data urodzenia nie jest potrzebna.',
  oCo: 'o miesiąc ukończenia 55 albo 60 lat',
} as const;
/**
 * Sprzed 2010 r. to rok urodzenia (najmłodszy dorosły urodził się w 2008 r.), a po nim program przestałby liczyć składkę, więc taki miesiąc
 * nie przechodzi, tak samo jak w CHECK z 00294. Kto osiągnął ten wiek wcześniej, wpisuje 01.2010, bo wynik jest ten sam.
 */
export const MIESIAC_WIEKU = /^20[1-9]\d-(?:0[1-9]|1[0-2])$/;
export const ZLY_MIESIAC_WIEKU =
  'Miesiąc ukończenia 55 albo 60 lat ma postać MM.RRRR, od 01.2010. Wcześniejszy rok wygląda na rok urodzenia. Gdy ten wiek był przed 2010 r., wystarczy 01.2010: składki są wtedy te same.';
/** MM.RRRR z pola na RRRR-MM, także z innym znakiem w środku albo bez niego (klawiatura telefonu bywa bez kropki); `null`: to nie jest taki zapis. */
export function miesiacZPola(tekst: string): string | null {
  const [, m, r] = /^(\d{1,2}(?=\D)|\d{2})[\s.,/-]*(\d{4})$/.exec(tekst.trim()) ?? [];
  return m && r ? `${r}-${m.padStart(2, '0')}` : null;
}
/** RRRR-MM jako MM.RRRR. */
export const miesiacDoPola = (miesiac: string): string => `${miesiac.slice(5)}.${miesiac.slice(0, 4)}`;
/** Co znaczy wpisany miesiąc: pokazany w formularzu, żeby pomyłka (np. data urodzenia) była widoczna przed zapisem. */
export const skutekWieku = (miesiac: string): string =>
  `Ostatni miesiąc ze składką na Fundusz Pracy: ${miesiacDoPola(shiftMonth(miesiac, -1))}. Pierwszy bez niej: ${miesiacDoPola(shiftMonth(miesiac, 1))}. ` +
  `Za ${miesiacDoPola(miesiac)} składek społecznych nie liczymy.`;
export const pytaOWiek = (etap: EtapZus | ''): boolean => etap === 'pelny';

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
  preferencyjny: [INNE_OSOBY, WYLACZENIE_ULG, WYZSZA_PODSTAWA, INNE_TYTULY],
  maly_zus_plus: [INNE_OSOBY],
  pelny: [INNE_OSOBY, WYZSZA_PODSTAWA, INNE_TYTULY],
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
export const bezOdpowiedzi = (p: Pick<PytanieZus, 'oCo'>): string => `Brak odpowiedzi na pytanie ${p.oCo}.`;

/** Czy składki na Fundusz Pracy w tym miesiącu już nie ma, bo właściciel osiągnął wiek w którymś z wcześniejszych (Z-150). */
export function poWieku(miesiac: string, w: WersjaProfilu): boolean {
  return pytaOWiek(w.zusEtap) && typeof w.miesiacWieku === 'string' && w.miesiacWieku !== 'nie_wiem' && w.miesiacWieku < miesiac;
}

/** Powód, dla którego składek społecznych miesiąca nie liczymy, albo `null`, gdy wolno liczyć. */
export function brakZPytan(miesiac: string, wersja: WersjaProfilu): string | null {
  const nieLiczymy = `więc składek społecznych za ${monthLabel(miesiac)} nie liczymy.`;
  if (wersja.zusEtap === 'maly_zus_plus') {
    return `Przy etapie „Mały ZUS plus” podstawa składek zależy od dochodu z poprzedniego roku, ${nieLiczymy} ${GDZIE_KWOTA}`;
  }
  // Każda wersja ustawień ma własne odpowiedzi, więc powód mówi, której brakuje.
  const bezOdpowiedziWWersji = (oCo: string) =>
    `W ustawieniach podatkowych od ${formatIsoDatePl(wersja.validFrom)} brakuje odpowiedzi na pytanie ${oCo}, ${nieLiczymy} Odpowiada się ${GDZIE}`;
  const nieWiem = (oCo: string) => `W ustawieniach podatkowych na pytanie ${oCo} jest odpowiedź „nie wiem”, ${nieLiczymy} ${ZMIANA}`;
  for (const p of pytaniaEtapu(wersja.zusEtap)) {
    const odpowiedz = wersja[p.pole];
    if (odpowiedz === undefined || odpowiedz === 'nie') continue;
    if (odpowiedz === 'tak') return `${p.tak}, ${nieLiczymy} ${GDZIE_KWOTA} ${ZMIANA}`;
    if (odpowiedz === 'nie_wiem') return nieWiem(p.oCo);
    return bezOdpowiedziWWersji(p.oCo);
  }
  const { oCo } = PYTANIE_O_WIEK;
  if (pytaOWiek(wersja.zusEtap)) {
    if (wersja.miesiacWieku === null) return bezOdpowiedziWWersji(oCo);
    if (wersja.miesiacWieku === 'nie_wiem') return nieWiem(oCo);
    if (wersja.miesiacWieku === miesiac) {
      return (
        `Na ${monthLabel(miesiac)} przypada według ustawień podatkowych miesiąc ukończenia 55 albo 60 lat. Nie rozstrzygamy, czy składka na Fundusz Pracy jest jeszcze za ten miesiąc, ` +
        `${nieLiczymy} ${GDZIE_KWOTA} ${ZMIANA}`
      );
    }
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
 * wyższej niż najniższa (Z-111) i przy innych osobach w ZUS zapłacone składki społeczne mogły go obniżyć. Liczą się wszystkie miesiące, których składki
 * odejmuje się w tym roku, od grudnia poprzedniego (jego składki płaci się w styczniu). `null`: próg jest znany.
 */
export function brakProguZdrowotnej(miesiac: string, wersje: readonly WersjaProfilu[], progGr: number): string | null {
  const odGrudnia = `${Number(miesiac.slice(0, 4)) - 1}-12-01`;
  const pytania = [
    [WYZSZA_PODSTAWA, 'Zapłacone składki społeczne obniżają ten przychód, a ich kwoty wtedy nie znamy'],
    [INNE_OSOBY, 'Składki społeczne zapłacone za osoby współpracujące obniżają ten przychód, a nie wiemy, czy i ile ich było'],
  ] as const;
  for (const w of wersjeOkresu(wersje, odGrudnia, monthRange(miesiac).to)) {
    for (const [p, dlaczego] of pytania) {
      const odpowiedz = pytaniaEtapu(w.zusEtap).includes(p) ? w[p.pole] : undefined;
      if (odpowiedz === undefined || odpowiedz === 'nie') continue;
      const ustawienia = `ustawieniach podatkowych od ${formatIsoDatePl(w.validFrom)}`;
      const skutek = `a przychód od stycznia jest ponad próg ${formatPlnPlain(progGr / 100)}. ${dlaczego}, więc składki zdrowotnej za ${monthLabel(miesiac)} nie liczymy.`;
      if (odpowiedz === null) return `W ${ustawienia} brakuje odpowiedzi na pytanie ${p.oCo}, ${skutek} Odpowiada się ${GDZIE}`;
      return `W ${ustawienia} na pytanie ${p.oCo} jest odpowiedź „${NAZWY_ODPOWIEDZI[odpowiedz].toLowerCase()}”, ${skutek} ${GDZIE_KWOTA} ${ZMIANA}`;
    }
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

/** Czy składki społeczne tej wersji mają zawsze „brak”, niezależnie od miesiąca. Pytają o to tylko etapy bez składek, więc pytania o wiek (pełne) tu nie ma. */
export function skladkiBezKwoty(w: WersjaProfilu): boolean {
  return w.zusEtap === 'maly_zus_plus' || pytaniaEtapu(w.zusEtap).some((p) => w[p.pole] !== undefined && w[p.pole] !== 'nie');
}

/** Czy wersje różnią się odpowiedzią, od której zależą składki społeczne. */
export function inneOdpowiedzi(a: WersjaProfilu, b: WersjaProfilu): boolean {
  return pytaniaEtapu(a.zusEtap).some((p) => (a[p.pole] ?? null) !== (b[p.pole] ?? null)) || (pytaOWiek(a.zusEtap) && (a.miesiacWieku ?? null) !== (b.miesiacWieku ?? null));
}

/** Odpowiedzi w historii ustawień, np. „inne osoby w ZUS: nie”. */
export function opisOdpowiedzi(w: WersjaProfilu): string[] {
  const opis = (nazwa: string, tekst: string) => `${nazwa.charAt(0).toLowerCase()}${nazwa.slice(1)}: ${tekst}`;
  const nazwaOdpowiedzi = (o: Odpowiedz | null | undefined) => (o ? NAZWY_ODPOWIEDZI[o].toLowerCase() : 'bez odpowiedzi');
  const wiek = w.miesiacWieku && w.miesiacWieku !== 'nie_wiem' ? miesiacDoPola(w.miesiacWieku) : nazwaOdpowiedzi(w.miesiacWieku as 'nie_wiem' | null | undefined);
  return [
    ...pytaniaUstawien(w.zusEtap, w.forma).map((p) =>
      opis(p.nazwa, nazwaOdpowiedzi(w[p.pole]) + (p.pole === 'inneTytuly' && w.dawneNieOTytulach ? ' (wcześniej „nie” na węższe pytanie, bez zwolnienia ze składki na Fundusz Pracy)' : '')),
    ),
    ...(pytaOWiek(w.zusEtap) ? [opis(PYTANIE_O_WIEK.nazwa, wiek)] : []),
  ];
}
