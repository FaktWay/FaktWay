/**
 * Stawka najmu od 1 stycznia 2027 r. (Z-016, reguła R-0099-v6; art. 12 ust. 1 pkt 1
 * lit. b i pkt 4 ustawy o ryczałcie w brzmieniu Dz.U. 2026 poz. 1585, przychody uzyskane
 * od 1.01.2027 r. według art. 4 ust. 1 tej ustawy zmieniającej). „Najem” to przychody
 * z art. 12 ust. 1 pkt 4: najem, dzierżawa, zakwaterowanie, B+R, wynajem samochodów.
 *
 * Lista jest zamknięta, każda inna sytuacja to brak („stawkę ustala biuro rachunkowe”):
 *   1. przychody roku razem do progu (100 000 zł): stawka najmu bez względu na płacącego;
 *   2. nadwyżka: 15 %, gdy wszyscy płacący roku są powiązani, 12,5 %, gdy żaden nie jest;
 *   3. opłata za własność intelektualną od powiązanego: 17 % od pierwszej złotówki.
 * Rok 2026 i wcześniejsze liczy po dawnemu `progNajmu` w `ewidencja.ts`.
 *
 * Funkcje czyste. Płacących i odpowiedzi czyta `najem-powiazani-dane.ts`, stawki
 * z parametrów roku podaje `progNajmuZParametrow`. Do ewidencji podłącza je następny PR; do podpisu
 * sekcji ryczałtu na 2027 r. (`sprawdzila: null`) ewidencja nie podaje żadnej stawki najmu za ten rok. Braki i pytania wynikają z jednego
 * przebiegu, więc program pyta dokładnie o to, czego brakuje do stawki.
 */

import type { PytanieTelefonu } from '@/lib/api/mobile/kontrakt-ksiegi';
import { monthLabel } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { formatPlInt } from '@/lib/format/pl';
import type { BrakEwidencji, FakturaEwidencji, WierszEwidencji } from '@/lib/ksiegowosc/ewidencja';

/** Pierwszy rok, w którym stawka zależy od płacącego. */
export const NAJEM_POWIAZANI_OD_ROKU = 2027;

// ─── Pytania i odpowiedzi ────────────────────────────────────────────────────

export const RODZAJE_PYTAN_NAJMU = ['najem_warunki', 'najem_wlasnosc', 'najem_powiazanie'] as const;
export type RodzajPytaniaNajmu = (typeof RODZAJE_PYTAN_NAJMU)[number];
export const czyPytanieNajmu = (rodzaj: string): rodzaj is RodzajPytaniaNajmu => (RODZAJE_PYTAN_NAJMU as readonly string[]).includes(rodzaj);

type Opcje = Readonly<Record<string, string>>;

const TAK_NIE: Opcje = { tak: 'Tak', nie: 'Nie', nie_wiem: 'Nie wiem' };
const WARUNKI: Opcje = { tak: 'Tak, wszystkie', nie: 'Nie, co najmniej jeden nie jest spełniony', nie_wiem: 'Nie wiem' };
const WLASNOSC_PLACACEGO: Opcje = { wszystkie: 'Tak, wszystkie', zadna: 'Nie, żadna', czesc: 'Tylko niektóre', nie_wiem: 'Nie wiem' };
const POWIAZANIE: Opcje = {
  udzialy: 'Mam w tej firmie samodzielnie co najmniej 25 % udziałów, zysku albo głosów',
  rodzina: 'To mój małżonek, krewny albo powinowaty do drugiego stopnia',
  wspolnik: 'To polska spółka jawna albo partnerska, której jestem wspólnikiem, albo komandytowa lub komandytowo-akcyjna, której jestem komplementariuszem',
  cywilna: 'To spółka cywilna',
  ksiegowa_tak: 'Księgowa potwierdziła, że firma jest powiązana',
  ksiegowa_nie: 'Księgowa potwierdziła, że firma nie jest powiązana',
  nie_wiem: 'Nie wiem',
};

/** Co z odpowiedzi wynika. Spółka cywilna i „nie wiem” to nie powiązanie ani jego brak, tylko „nie wiadomo”. */
const POWIAZANY: Readonly<Record<string, boolean | null>> = {
  udzialy: true, rodzina: true, wspolnik: true, ksiegowa_tak: true, ksiegowa_nie: false, cywilna: null, nie_wiem: null,
};

/** Dozwolone odpowiedzi; te same listy pilnuje CHECK w 00265 (test porównuje). */
export function opcjeNajmu(rodzaj: RodzajPytaniaNajmu, dotyczy: string): Opcje | null {
  if (rodzaj === 'najem_powiazanie') return dotyczy === 'nabywca' ? POWIAZANIE : null;
  if (rodzaj === 'najem_warunki') return dotyczy === 'firma' ? WARUNKI : null;
  return dotyczy === 'firma' ? TAK_NIE : dotyczy === 'nabywca' ? WLASNOSC_PLACACEGO : null;
}

/** Odpowiedź z bazy albo z telefonu: `{ wybor }` z listy; każda inna to brak odpowiedzi. */
export function odczytajWyborNajmu(rodzaj: RodzajPytaniaNajmu, dotyczy: string, odpowiedz: unknown): string | null {
  const opcje = opcjeNajmu(rodzaj, dotyczy);
  if (!opcje || !odpowiedz || typeof odpowiedz !== 'object' || Object.keys(odpowiedz).join() !== 'wybor') return null;
  const { wybor } = odpowiedz as { wybor: unknown };
  return typeof wybor === 'string' && Object.hasOwn(opcje, wybor) ? wybor : null;
}

export interface Placacy {
  /** `rok:kraj i identyfikator`: odpowiedź obowiązuje wszystkie faktury płacącego w roku. */
  id: string;
  nazwa: string;
}

export interface DaneNajmu {
  /** Firmę prowadzi biuro: stawkę ustala jego program, pytań nie ma. */
  biuro: boolean;
  /** Po `id` faktury; brak wpisu: płacącego nie da się rozpoznać. */
  placacy: ReadonlyMap<string, Placacy>;
  /** Wybór po `kluczNajmu`. */
  odpowiedzi: ReadonlyMap<string, string>;
}

export const kluczNajmu = (rodzaj: RodzajPytaniaNajmu, dotyczy: 'firma' | 'nabywca', id: string) => `${rodzaj}|${dotyczy}:${id}`;

export interface PytanieNajmu {
  rodzaj: RodzajPytaniaNajmu;
  dotyczy: 'firma' | 'nabywca';
  dotyczyId: string;
  rok: number;
  /** Nazwa płacącego; `null` przy pytaniu o całą firmę. */
  placacy: string | null;
  odpowiedz: string | null;
  miesiace: string[];
}

const WLASNOSC = 'za korzystanie z własności intelektualnej, na przykład ze znaku towarowego albo patentu? Praw autorskich to nie dotyczy.';

function trescPytania(p: PytanieNajmu): string {
  if (p.rodzaj === 'najem_powiazanie') {
    return (
      'Od tego zależy stawka ryczałtu z najmu. Co łączy Cię z tym płacącym? Liczy się stan przez cały czas od zawarcia umowy. ' +
      `Odpowiedź obowiązuje wszystkie jego faktury z ${p.rok} r.`
    );
  }
  if (p.rodzaj === 'najem_wlasnosc') {
    return p.dotyczy === 'firma'
      ? `Czy wśród przychodów z najmu ze stawką 8,5 % w ${p.rok} r. są opłaty ${WLASNOSC}`
      : `Czy faktury dla tego płacącego z ${p.rok} r. ze stawką najmu to opłaty ${WLASNOSC}`;
  }
  return (
    'Chodzi o przychody z najmu, dzierżawy, zakwaterowania, wynajmu samochodów i B+R. ' +
    `Czy w ${p.rok} r. spełnione są wszystkie warunki? ` +
    '1) Rozliczasz te przychody samodzielnie, nie przez spółkę, i bez kasowego PIT. ' +
    '2) Płacący nie jest i nie był Twoim pracodawcą. ' +
    '3) Przychód nie jest zwolniony z podatku. ' +
    '4) Rzecz jest w Polsce i nie służy celom rolniczym. ' +
    '5) Prawo do tych pieniędzy nie zostało nikomu przekazane. ' +
    `6) Czynsz obejmuje najwyżej rok, a jeśli więcej niż miesiąc, to w całości w ${p.rok} r.`
  );
}

export function pytanieNajmuDlaTelefonu(p: PytanieNajmu): PytanieTelefonu {
  const opcje = opcjeNajmu(p.rodzaj, p.dotyczy) ?? {};
  const tytulFirmy = p.rodzaj === 'najem_warunki' ? `Warunki najmu w ${p.rok} r.` : `Własność intelektualna w ${p.rok} r.`;
  return {
    rodzaj: p.rodzaj,
    dotyczy: p.dotyczy,
    dotyczyId: p.dotyczyId,
    tytul: p.placacy === null ? tytulFirmy : `Płacący: ${p.placacy}`,
    tresc: trescPytania(p),
    pola: [{ klucz: 'wybor', rodzaj: 'wybor', etykieta: 'Odpowiedź', opcje: Object.entries(opcje).map(([wartosc, nazwa]) => ({ wartosc, nazwa })) }],
    odpowiedz: p.odpowiedz === null ? null : { wybor: p.odpowiedz },
    odpowiedzTekst: p.odpowiedz === null ? null : (opcje[p.odpowiedz] ?? null),
  };
}

// ─── Stawki ──────────────────────────────────────────────────────────────────

/** Liczby z parametrów roku. Stawki przy powiązanych są `null`, dopóki nie wpisze ich strażnik wzorców. */
export interface StawkiNajmu {
  progGr: number;
  stawkaNajmuPb: number;
  stawkaPonadProgPb: number;
  stawkaPonadProgPowiazanyPb?: number | null;
  stawkaWlasnosciPowiazanyPb?: number | null;
}

type Wiersz = Omit<WierszEwidencji, 'lp'>;

export interface WejscieNajmu {
  rok: number;
  /** Wiersze najmu z roku; `kwotaGr` to grosze PLN, także przy fakturze w walucie (po kursie NBP). */
  wiersze: readonly Wiersz[];
  faktury: readonly FakturaEwidencji[];
  /** Pierwszy dzień roku z brakiem dokumentu, którego kwoty nie ma: od niego suma od początku roku jest nieznana. */
  pierwszyBrak: string | null;
  /** `id` faktur, które mogą być najmem z tego roku, a same mają brak (np. bez kwoty): ich płacący też są płacącymi roku. */
  zBrakiem?: readonly string[];
  stawki: StawkiNajmu | { brak: string };
  /** Bez tego pola nie ma żadnej odpowiedzi, więc każdy przychód ma brak. */
  dane?: DaneNajmu;
}

export interface WynikNajmu {
  wiersze: Wiersz[];
  braki: BrakEwidencji[];
  pytania: PytanieNajmu[];
}

const procent = (pb: number) => `${String(pb / 100).replace('.', ',')} %`;
const miesiacWiersza = (w: Wiersz) => w.dataPrzychodu.slice(0, 7);

const PYTANIE_GDZIE = 'Pytanie jest w najnowszej aplikacji FaktWay na telefonie, w Księgowości, na ekranie księgi.';
const USTALA_BIURO = 'Stawkę ustala wtedy biuro rachunkowe. Miesiąc uzupełnimy po zgłoszeniu w Pomocy.';
const PO_ZMIANIE = 'Odpowiedź można zmienić w aplikacji na telefonie.';
const bezOdpowiedzi = (czego: string) => `stawka przychodu z najmu zależy od odpowiedzi ${czego}, a jej nie ma. ${PYTANIE_GDZIE}`;
const pozaLista = (dlaczego: string) => `${dlaczego} ${USTALA_BIURO}`;

/** Stawka nadwyżki ponad próg w tym roku albo powód, dla którego jej nie ma. `czeka`: brakuje odpowiedzi o powiązaniu. */
type Nadwyzka = { stawkaPb: number } | { brak: string; czeka?: true };

export function rozliczNajem(w: WejscieNajmu): WynikNajmu {
  const { rok, stawki } = w;
  const wynik: WynikNajmu = { wiersze: [], braki: [], pytania: [] };
  const brak = (x: Wiersz, komunikat: string) =>
    wynik.braki.push({ dzien: x.dataPrzychodu, dokument: x.dowod, komunikat: `${x.dowod}: ${komunikat}`, bezStawki: { kwotaGr: x.kwotaGr, zrodlo: x.zrodlo } });
  const wszystkie = (komunikat: string) => {
    for (const x of w.wiersze) brak(x, komunikat);
    return wynik;
  };
  if (w.wiersze.length === 0) return wynik;
  if (w.dane?.biuro) return wszystkie(`od ${NAJEM_POWIAZANI_OD_ROKU} r. stawka przychodu z najmu zależy też od płacącego. Ustala ją biuro rachunkowe, które prowadzi firmę.`);
  if ('brak' in stawki) return wszystkie(`${stawki.brak} Miesiąc uzupełnimy po zgłoszeniu w Pomocy.`);

  const wiersze = [...w.wiersze].sort(
    (a, b) => a.dataPrzychodu.localeCompare(b.dataPrzychodu) || a.dataWpisu.localeCompare(b.dataWpisu) || a.dowod.localeCompare(b.dowod, 'pl') || a.zrodlo.id.localeCompare(b.zrodlo.id),
  );
  const faktury = new Map(w.faktury.map((f) => [f.id, f]));
  const zBrakiem = (w.zBrakiem ?? []).map((id) => w.dane?.placacy.get(id) ?? null);
  const placacy = (x: Wiersz) => (x.zrodlo.typ === 'faktura' ? (w.dane?.placacy.get(x.zrodlo.id) ?? null) : null);
  const odpowiedz = (rodzaj: RodzajPytaniaNajmu, dotyczy: 'firma' | 'nabywca', id: string) => w.dane?.odpowiedzi.get(kluczNajmu(rodzaj, dotyczy, id)) ?? null;
  const miesiace = (ktore: (x: Wiersz) => boolean) => [...new Set(wiersze.filter(ktore).map(miesiacWiersza))];
  const pytaj = (rodzaj: RodzajPytaniaNajmu, kogo: Placacy | null, kiedy: string[]) => {
    const [dotyczy, id] = kogo ? (['nabywca', kogo.id] as const) : (['firma', String(rok)] as const);
    if (kiedy.length > 0) wynik.pytania.push({ rodzaj, dotyczy, dotyczyId: id, rok, placacy: kogo?.nazwa ?? null, odpowiedz: odpowiedz(rodzaj, dotyczy, id), miesiace: kiedy });
  };

  // Pytania o cały rok: razem, żeby klient odpowiedział za jednym razem.
  pytaj('najem_warunki', null, miesiace(() => true));
  pytaj('najem_wlasnosc', null, miesiace(() => true));
  const warunki = odpowiedz('najem_warunki', 'firma', String(rok));
  if (warunki === null) return wszystkie(bezOdpowiedzi(`o warunki najmu w ${rok} r.`));
  if (warunki !== 'tak') return wszystkie(pozaLista(`według odpowiedzi nie wiadomo, że spełnione są wszystkie warunki najmu w ${rok} r. ${PO_ZMIANIE}`));
  const wlasnosc = odpowiedz('najem_wlasnosc', 'firma', String(rok));
  if (wlasnosc === null) return wszystkie(bezOdpowiedzi(`o opłaty za własność intelektualną w ${rok} r.`));
  if (wlasnosc === 'nie_wiem') return wszystkie(pozaLista(`według odpowiedzi nie wiadomo, czy w ${rok} r. są opłaty za własność intelektualną. ${PO_ZMIANIE}`));

  const platnicy = new Map([...wiersze.map(placacy), ...zBrakiem].flatMap((p) => (p ? [[p.id, p] as const] : [])));
  const powiazanie = (p: Placacy) => odpowiedz('najem_powiazanie', 'nabywca', p.id);
  const oplaty = (p: Placacy) => (wlasnosc === 'nie' ? 'zadna' : odpowiedz('najem_wlasnosc', 'nabywca', p.id));
  const od17 = (p: Placacy) => oplaty(p) === 'wszystkie' && POWIAZANY[powiazanie(p) ?? 'nie_wiem'] === true;

  /** Przychód, którego lista nie obejmuje; od niego suma od początku roku też jest niepewna. */
  const pozaListaWiersza = (x: Wiersz): string | null => {
    const f = x.zrodlo.typ === 'faktura' ? faktury.get(x.zrodlo.id) : undefined;
    if (f?.rodzaj === 'korekta' || x.kwotaGr < 0) return pozaLista(`korekta przychodu z najmu w ${rok} r. nie ma stawki ustalonej przez program.`);
    if (f && f.waluta.toUpperCase() !== 'PLN') return pozaLista(`przychód z najmu w walucie obcej w ${rok} r. nie ma stawki ustalonej przez program.`);
    if (x.stawkaPb !== stawki.stawkaNajmuPb) return pozaLista(`przychód z najmu ma wpisaną stawkę ${procent(x.stawkaPb)}, a od ${rok} r. zależy ona też od płacącego.`);
    return null;
  };
  const niepewnaOd = [w.pierwszyBrak, wiersze.find((x) => pozaListaWiersza(x))?.dataPrzychodu ?? null].reduce<string | null>((min, d) => (d !== null && (min === null || d < min) ? d : min), null);

  let suma = 0;
  const przekroczenie = wiersze.find((x) => (suma += x.kwotaGr) > stawki.progGr);
  const odMiesiaca = przekroczenie ? miesiacWiersza(przekroczenie) : null;
  const ponadProgiem = (x: Wiersz) => odMiesiaca !== null && miesiacWiersza(x) >= odMiesiaca;

  const nadwyzka = ((): Nadwyzka => {
    const wstep = `przychody z najmu w ${rok} r. przekraczają ${formatPlInt(stawki.progGr / 100)} zł`;
    const lista = [...platnicy.values()];
    // Przy zakwaterowaniu płacących bywają setki, a zdanie stoi przy każdym dokumencie.
    const nazwy = (l: Placacy[]) => l.slice(0, 3).map((p) => p.nazwa).join(', ') + (l.length > 3 ? ` i inni: ${l.length - 3}` : '');
    if (wiersze.some((x) => !placacy(x)) || zBrakiem.includes(null)) return { brak: pozaLista(`${wstep}, a część z nich nie ma w FaktWay płacącego.`) };
    if (lista.some(od17)) return { brak: pozaLista(`${wstep}, a część z nich to opłaty za własność intelektualną od firmy powiązanej.`) };
    const niejasne = lista.filter((p) => ['czesc', 'nie_wiem'].includes(oplaty(p) ?? ''));
    if (niejasne.length > 0) return { brak: pozaLista(`${wstep}, a według odpowiedzi nie wiadomo, które z nich to opłaty za własność intelektualną (${nazwy(niejasne)}). ${PO_ZMIANIE}`) };
    const bezOplat = lista.filter((p) => oplaty(p) === null);
    if (bezOplat.length > 0) return { brak: `${wstep}, a nie wiadomo, czy są wśród nich opłaty za własność intelektualną (${nazwy(bezOplat)}). ${PYTANIE_GDZIE}` };
    const nieznani = lista.filter((p) => powiazanie(p) !== null && POWIAZANY[powiazanie(p)!] === null);
    if (nieznani.length > 0) return { brak: pozaLista(`${wstep}, a według odpowiedzi nie wiadomo, czy płacący jest firmą powiązaną (${nazwy(nieznani)}). ${PO_ZMIANIE}`) };
    const powiazani = lista.filter((p) => POWIAZANY[powiazanie(p) ?? ''] === true);
    const niepowiazani = lista.filter((p) => POWIAZANY[powiazanie(p) ?? ''] === false);
    if (powiazani.length > 0 && niepowiazani.length > 0) return { brak: pozaLista(`${wstep}, a płacą je firmy powiązane i niepowiązane.`) };
    const bezOdp = lista.filter((p) => powiazanie(p) === null);
    if (bezOdp.length > 0) return { brak: `${wstep}, więc stawka zależy od tego, czy płacący jest firmą powiązaną, a tego nie wiadomo (${nazwy(bezOdp)}). ${PYTANIE_GDZIE}`, czeka: true };
    if (niepowiazani.length > 0) return { stawkaPb: stawki.stawkaPonadProgPb };
    return stawki.stawkaPonadProgPowiazanyPb
      ? { stawkaPb: stawki.stawkaPonadProgPowiazanyPb }
      : { brak: pozaLista(`${wstep}, a stawki nadwyżki od firmy powiązanej na ${rok} r. nie ma jeszcze w programie.`) };
  })();

  /** Opłata za własność intelektualną: stawka od pierwszej złotówki, brak albo `null` (zwykły najem). */
  const stawkaWlasnosci = (x: Wiersz): { stawkaPb: number } | { brak: string } | null => {
    if (wlasnosc === 'nie') return null;
    const p = placacy(x);
    if (!p) return { brak: pozaLista(`w ${rok} r. są opłaty za własność intelektualną, a ten przychód nie ma w FaktWay płacącego.`) };
    const o = oplaty(p);
    if (o === 'zadna') return null;
    if (o === null) return { brak: bezOdpowiedzi(`o opłaty za własność intelektualną (${p.nazwa})`) };
    if (o !== 'wszystkie') return { brak: pozaLista(`nie wiadomo, które przychody od tego płacącego (${p.nazwa}) to opłaty za własność intelektualną. ${PO_ZMIANIE}`) };
    const kto = powiazanie(p);
    if (kto === null) return { brak: bezOdpowiedzi(`o powiązanie z płacącym (${p.nazwa})`) };
    if (POWIAZANY[kto] === false) return null;
    if (POWIAZANY[kto] !== true) return { brak: pozaLista(`nie wiadomo, czy płacący opłatę za własność intelektualną (${p.nazwa}) jest firmą powiązaną. ${PO_ZMIANIE}`) };
    return stawki.stawkaWlasnosciPowiazanyPb
      ? { stawkaPb: stawki.stawkaWlasnosciPowiazanyPb }
      : { brak: pozaLista(`stawki opłaty za własność intelektualną od firmy powiązanej na ${rok} r. nie ma jeszcze w programie.`) };
  };

  let narastajaco = 0;
  let zalezyOdPowiazania = false;
  const zUwaga = (x: Wiersz, kwotaGr: number, stawkaPb: number, uwaga: string): Wiersz => ({ ...x, kwotaGr, stawkaPb, uwagi: [x.uwagi, uwaga].filter(Boolean).join('; ').slice(0, 256) });
  for (const x of wiersze) {
    const doProgu = Math.max(0, stawki.progGr - narastajaco);
    narastajaco += x.kwotaGr;
    const spozaListy = pozaListaWiersza(x);
    const ip = stawkaWlasnosci(x);
    if (spozaListy) brak(x, spozaListy);
    else if (niepewnaOd !== null && niepewnaOd <= x.dataPrzychodu) {
      brak(x, `stawka przychodu z najmu zależy od przychodu od początku roku, a ewidencja ma wcześniej brak (${formatIsoDatePl(niepewnaOd)}). Po jego wyjaśnieniu ewidencja ustali stawkę.`);
    } else if (ip && 'brak' in ip) brak(x, ip.brak);
    else if (ponadProgiem(x) && 'brak' in nadwyzka) {
      if (nadwyzka.czeka) zalezyOdPowiazania = true;
      brak(x, `${nadwyzka.brak} Dotyczy to całego miesiąca (${monthLabel(miesiacWiersza(x))}).`);
    } else if (ip) wynik.wiersze.push(zUwaga(x, x.kwotaGr, ip.stawkaPb, `Własność intelektualna, podmiot powiązany: ${procent(ip.stawkaPb)}`));
    else if (x.kwotaGr <= doProgu || 'brak' in nadwyzka) wynik.wiersze.push(x);
    else {
      if (doProgu > 0) wynik.wiersze.push({ ...x, kwotaGr: doProgu });
      wynik.wiersze.push(zUwaga(x, x.kwotaGr - doProgu, nadwyzka.stawkaPb, `Najem ponad ${formatPlInt(stawki.progGr / 100)} zł w roku: ${procent(nadwyzka.stawkaPb)}`));
    }
  }

  // Pytania o płacącego: tylko te, od których zależy stawka, i te z odpowiedzią, żeby dało się ją zmienić.
  for (const p of platnicy.values()) {
    const jego = (x: Wiersz) => placacy(x)?.id === p.id;
    if (wlasnosc === 'tak') pytaj('najem_wlasnosc', p, miesiace((x) => jego(x) || ponadProgiem(x)));
    const przyOplacie = oplaty(p) === 'wszystkie';
    if (przyOplacie || zalezyOdPowiazania || powiazanie(p) !== null) {
      pytaj('najem_powiazanie', p, miesiace((x) => ((przyOplacie || odMiesiaca === null) && jego(x)) || ponadProgiem(x)));
    }
  }
  return wynik;
}
