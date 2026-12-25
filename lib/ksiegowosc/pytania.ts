/**
 * Pytania programu do klienta (Z-074). Odpowiedzi leżą w `odpowiedzi_ksiegowe`
 * (00260), czyta je `pytania-dane.ts`, zapisuje `ewidencja-zapis.ts`; tu są same funkcje czyste:
 * treść pytania, pola odpowiedzi dla telefonu, sprawdzenie odpowiedzi i brak.
 * Następne pytanie to nowy `rodzaj` tutaj i w CHECK tabeli, bez zmiany aplikacji.
 *
 * `noclegi` (Z-132) to jedno pytanie na firmę: czy jej najem to pobyty na doby. Dotyczy faktur, przy których jedynym
 * powodem pytania o okres jest stawka najmu; „tak” zostawia przy nich dzień sprzedaży, „nie” pytania o okres.
 *
 * Pierwsze pytanie: za jaki okres jest faktura (R-0039-v4, art. 14 ust. 1e
 * ustawy o PIT: przychodem usługi rozliczanej okresami jest ostatni dzień
 * okresu, nie rzadziej niż raz w roku; ryczałt przez art. 6 ust. 1 ustawy
 * o ryczałcie). Program pyta tylko z powodu z listy `PowodOkresu`.
 */

import { z } from 'zod';

import type { PytanieTelefonu } from '@/lib/api/mobile/kontrakt-ksiegi';
import { pytanieOKorekteDlaTelefonu, type PytanieOKorekte } from '@/lib/ksiegowosc/korekty';
import { monthLabel, monthRange, shiftMonth } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';

export type DotyczyPytania = PytanieTelefonu['dotyczy'];

/**
 * Cztery powody z R-0039-v4, a do nich `korekta` (poprawia fakturę, której nie da się odnaleźć, a firma ma usługi
 * za okres), `zapisana` (powód zniknął, a zapisana odpowiedź jest nie do użycia: pytanie wraca, nie kwota z dat)
 * i `noclegi` (stawka najmu, a firma nie odpowiedziała jeszcze na jedno pytanie o wynajem na doby, Z-132).
 */
export type PowodOkresu = 'cykliczna' | 'najem' | 'import' | 'sprzedaz_pozniej' | 'korekta' | 'zapisana' | 'noclegi';

/**
 * Okres faktury dla silnika ewidencji i KPiR. `dzien`: przychód ostatniego dnia
 * okresu; `pytanie`: bez odpowiedzi; `ksiegowa`: to nie usługa za okres, a sprzedaż
 * jest z miesiąca późniejszego niż wystawienie; `przed_wykonaniem` (Z-132): faktura rozliczająca
 * `numer` powstała w miesiącu wcześniejszym niż wykonanie `wykonanie`. Trzy ostatnie dają brak w `miesiace`.
 */
export type OkresFaktury =
  | { stan: 'dzien'; dzien: string }
  | { stan: 'pytanie'; numer: string; powod: PowodOkresu; miesiace: string[] }
  | { stan: 'ksiegowa'; numer: string; miesiace: string[] }
  | { stan: 'przed_wykonaniem'; dokument: 'rozliczenie' | 'zaliczka' | 'korekta'; numer: string; wykonanie: string; miesiace: string[] };

// ─── Odpowiedź ───────────────────────────────────────────────────────────────

const MIESIECZNE = ['wystawienia', 'poprzedni', 'nastepny', 'nie'] as const;
export type OdpowiedzOkres = { okres: (typeof MIESIECZNE)[number] } | { okres: 'inny'; od: string; do: string };

const miesieczna = z.object({ okres: z.enum(MIESIECZNE) }).strict();
const inny = z
  .object({ okres: z.literal('inny'), od: z.iso.date('Brak pierwszego dnia okresu.'), do: z.iso.date('Brak ostatniego dnia okresu.') })
  .strict()
  .superRefine((o, ctx) => {
    if (o.do < o.od) ctx.addIssue({ code: 'custom', path: ['do'], message: 'Ostatni dzień okresu nie może być wcześniejszy niż pierwszy.' });
    else if (o.do >= rokPozniej(o.od)) {
      ctx.addIssue({
        code: 'custom',
        path: ['do'],
        message: 'Okres jest dłuższy niż rok, a przychód z takiej usługi powstaje co najmniej raz w roku. Miesiąc policzymy ręcznie po zgłoszeniu w Pomocy.',
      });
    }
  });

/** Ten sam dzień rok później: 29 lutego daje „RRRR-02-29”, co w porównaniu tekstów stoi po 28 lutego i przed 1 marca. */
const rokPozniej = (dzien: string) => `${Number(dzien.slice(0, 4)) + 1}${dzien.slice(4)}`;

/** Odpowiedź z bazy albo z telefonu; przy szablonie bez „innego okresu”, bo dotyczy też następnych faktur. */
export function odczytajOdpowiedzOkres(dotyczy: string, odpowiedz: unknown): { ok: true; odpowiedz: OdpowiedzOkres } | { ok: false; komunikat: string; pole?: string } {
  const wybor = odpowiedz && typeof odpowiedz === 'object' ? (odpowiedz as { okres?: unknown }).okres : undefined;
  const schemat = dotyczy === 'faktura' && wybor === 'inny' ? inny : dotyczy === 'faktura' || dotyczy === 'szablon' ? miesieczna : null;
  const wynik = schemat?.safeParse(odpowiedz);
  if (wynik?.success) return { ok: true, odpowiedz: wynik.data };
  const blad = schemat === inny ? wynik?.error?.issues[0] : undefined;
  return { ok: false, komunikat: blad?.message ?? 'Takiej odpowiedzi nie ma na liście.', pole: blad?.path.join('.') || 'okres' };
}

export type OdpowiedzNoclegi = { doby: 'tak' | 'nie' };
const noclegiSchemat = z.object({ doby: z.enum(['tak', 'nie']) }).strict();

/** Odpowiedź o noclegi z bazy albo z telefonu; te same dwie przyjmuje CHECK w 00283. */
export function odczytajOdpowiedzNoclegi(dotyczy: string, odpowiedz: unknown): { ok: true; odpowiedz: OdpowiedzNoclegi } | { ok: false; komunikat: string; pole?: string } {
  const wynik = noclegiSchemat.safeParse(odpowiedz);
  return dotyczy === 'firma' && wynik.success ? { ok: true, odpowiedz: wynik.data } : { ok: false, komunikat: 'Takiej odpowiedzi nie ma na liście.', pole: 'doby' };
}

const miesiacDnia = (dzien: string) => dzien.slice(0, 7);
const PRZESUNIECIE = { poprzedni: -1, wystawienia: 0, nastepny: 1 } as const;

/** Ostatni dzień okresu, za który jest faktura; `null`: to nie jest usługa za okres. */
export function koniecOkresu(o: OdpowiedzOkres, dataWystawienia: string): string | null {
  if (o.okres === 'nie') return null;
  return o.okres === 'inny' ? o.do : monthRange(shiftMonth(miesiacDnia(dataWystawienia), PRZESUNIECIE[o.okres])).to;
}

// ─── Okres faktury ───────────────────────────────────────────────────────────

export interface FakturaDoPytania {
  numer: string;
  dataWystawienia: string;
  dataSprzedazy: string | null;
}

/** Miesiące od `a` do `b` w dowolnej kolejności; przy odległych (literówka w dacie sprzedaży) same końce. */
export function miesiaceMiedzy(a: string, b: string): string[] {
  const [od, doMiesiaca] = a <= b ? [a, b] : [b, a];
  const wynik = [od];
  while (wynik.at(-1)! < doMiesiaca && wynik.length < 36) wynik.push(shiftMonth(wynik.at(-1)!, 1));
  return wynik.at(-1) === doMiesiaca ? wynik : [od, doMiesiaca];
}

/** Czyje okno: `korekta` to korekta bez odnalezionej faktury. */
export type Okno = 'faktura' | 'szablon' | 'korekta';

/**
 * Najdalszy miesiąc, w którym może kończyć się okres: przy szablonie następny, a przy fakturze grudzień
 * następnego roku, bo abonament za cały 2027 r. bywa wystawiony jesienią 2026 r.
 */
const najdalszy = (wystawienie: string, dotyczy: Okno) => (dotyczy === 'szablon' ? shiftMonth(wystawienie, 1) : `${Number(wystawienie.slice(0, 4)) + 1}-12`);

/**
 * Miesiące, w których może kończyć się okres faktury: od poprzedniego przed
 * wystawieniem do najdalszego dozwolonego i do miesiąca sprzedaży. To jedno okno
 * wyznacza i braki bez odpowiedzi, i dozwolone odpowiedzi (`pozaOknem`), więc
 * przychód nigdy nie trafi do miesiąca, który bez odpowiedzi wyglądał na kompletny.
 * Korekta wchodzi najwcześniej w miesiącu swojego wystawienia (`okresKorekty`).
 */
export function miesiaceMozliwe(f: Omit<FakturaDoPytania, 'numer'>, dotyczy: Okno): string[] {
  const wystawienie = miesiacDnia(f.dataWystawienia);
  if (dotyczy === 'korekta') return miesiaceMiedzy(wystawienie, najdalszy(wystawienie, dotyczy));
  const sprzedaz = miesiacDnia(f.dataSprzedazy ?? f.dataWystawienia);
  const okno = miesiaceMiedzy(shiftMonth(wystawienie, -1), najdalszy(wystawienie, dotyczy));
  return [...new Set([...okno, ...miesiaceMiedzy(wystawienie, sprzedaz)])].sort();
}

/** Odpowiedź z okresem spoza okna: literówka w roku albo okres sprzed miesięcy, którego faktura nie potwierdza datą sprzedaży. Przy korekcie dawny okres jest zwykły: wchodzi wtedy w dniu wystawienia. */
export function pozaOknem(o: OdpowiedzOkres, f: Omit<FakturaDoPytania, 'numer'>, dotyczy: Okno): boolean {
  const dzien = koniecOkresu(o, f.dataWystawienia);
  if (dzien !== null && dotyczy === 'korekta' && dzien < f.dataWystawienia) return false;
  return dzien !== null && !miesiaceMozliwe(f, dotyczy).includes(miesiacDnia(dzien));
}

export const KOMUNIKAT_POZA_OKNEM =
  'Okres kończy się dawniej niż w miesiącu przed wystawieniem faktury i przed dniem sprzedaży albo później niż w następnym roku. Miesiąc policzymy ręcznie po zgłoszeniu w Pomocy.';

/** Bez odpowiedzi każdy miesiąc z okna ma brak, nigdy kwotę z samych dat. */
export function okresFaktury(f: FakturaDoPytania, powod: PowodOkresu, odpowiedz: OdpowiedzOkres | null, dotyczy: Okno = 'faktura'): OkresFaktury | null {
  if (!odpowiedz) return { stan: 'pytanie', numer: f.numer, powod, miesiace: miesiaceMozliwe(f, dotyczy) };
  const wystawienie = miesiacDnia(f.dataWystawienia);
  const sprzedaz = miesiacDnia(f.dataSprzedazy ?? f.dataWystawienia);
  const dzien = koniecOkresu(odpowiedz, f.dataWystawienia);
  if (dzien) return { stan: 'dzien', dzien };
  return sprzedaz > wystawienie ? { stan: 'ksiegowa', numer: f.numer, miesiace: miesiaceMiedzy(wystawienie, sprzedaz) } : null;
}

/**
 * Korekta idzie za okresem faktury: wystawiona, zanim się skończył, wchodzi razem
 * z fakturą ostatniego dnia (R-0039-v4), a błąd rachunkowy zawsze (RP-KOR-01).
 * Późniejsza zostaje w dniu wystawienia.
 */
export function okresKorekty(k: { dataWystawienia: string; bladRachunkowy: boolean }, pierwotna: OkresFaktury | null): OkresFaktury | null {
  if (!pierwotna) return null;
  if (pierwotna.stan === 'dzien') return k.bladRachunkowy || k.dataWystawienia <= pierwotna.dzien ? pierwotna : null;
  const miesiac = miesiacDnia(k.dataWystawienia);
  // Każdy możliwy okres już się skończył: korekta ma swój miesiąc bez względu na odpowiedź.
  if (!k.bladRachunkowy && miesiac > pierwotna.miesiace.at(-1)!) return null;
  return { ...pierwotna, miesiace: [...new Set([...pierwotna.miesiace, miesiac])].sort() };
}

const POWODY: Readonly<Record<PowodOkresu, string>> = {
  cykliczna: 'jest fakturą cykliczną',
  najem: 'ma stawkę najmu',
  import: 'ma w pliku z KSeF okres sprzedaży zamiast dnia',
  sprzedaz_pozniej: 'ma dzień sprzedaży z miesiąca późniejszego niż wystawienie',
  korekta: 'poprawia fakturę, której FaktWay nie odnalazł',
  zapisana: 'ma zapisaną odpowiedź, której nie da się użyć',
  noclegi: 'ma stawkę najmu',
};

const CZYM_JEST = {
  rozliczenie: () => 'rozlicza zamówienie',
  zaliczka: (numer: string) => `to zaliczka rozliczona fakturą ${numer}`,
  korekta: (numer: string) => `to korekta faktury ${numer}`,
} as const;

/** Rozliczenie wystawione przed wykonaniem, jego zaliczki i korekty (Z-132, R-0032-v4 i R-0076-v4). */
const brakPrzedWykonaniem = (numer: string, o: Extract<OkresFaktury, { stan: 'przed_wykonaniem' }>, miesiac: string): string =>
  `Faktura ${numer} ${CZYM_JEST[o.dokument](o.numer)} z dniem wykonania ${formatIsoDatePl(o.wykonanie)}, ` +
  'późniejszym niż miesiąc wystawienia rozliczenia. Przychodem jest pełna kwota zamówienia w dniu wykonania, a faktura powstała, zanim zamówienie wykonano, ' +
  `więc tego miesiąca (${monthLabel(miesiac)}) FaktWay nie liczy. Miesiąc policzymy ręcznie po zgłoszeniu w Pomocy.`;

/** Braki faktury bez ustalonego okresu, po jednym na miesiąc, do którego przychód może należeć; `null`: okres nie przeszkadza. */
export function brakiOkresuFaktury(f: { numer: string; dataWystawienia: string; okres?: OkresFaktury | null }, dzienZDat: string): { dzien: string; komunikat: string }[] | null {
  const o = f.okres;
  if (!o || o.stan === 'dzien') return null;
  const czyja = o.numer === f.numer ? `${o.stan === 'pytanie' && o.powod === 'korekta' ? 'Korekta' : 'Faktura'} ${f.numer}` : `Korekta ${f.numer} dotyczy faktury ${o.numer}, która`;
  return o.miesiace.map((m) => {
    // Miesiąc wcześniejszy kończyłby się ostatnim dniem okresu, późniejszy zaczyna się od niewiadomej.
    const dzien = m === miesiacDnia(dzienZDat) ? dzienZDat : m < miesiacDnia(dzienZDat) ? monthRange(m).to : monthRange(m).from;
    const komunikat =
      o.stan === 'przed_wykonaniem' ? brakPrzedWykonaniem(f.numer, o, m)
      : o.stan === 'pytanie'
        ? `${czyja} ${POWODY[o.powod]}, a nie wiadomo, za jaki okres. Przychód z usługi rozliczanej okresami powstaje ostatniego dnia okresu, ` +
          `więc tego miesiąca (${monthLabel(m)}) FaktWay nie liczy, dopóki nie ma odpowiedzi. ` +
          `Pytanie ${o.powod === 'noclegi' ? 'o wynajem na doby' : 'o okres'} jest w najnowszej aplikacji FaktWay na telefonie, w Księgowości, na ekranie księgi.`
        : `${czyja} ${POWODY.sprzedaz_pozniej}, a według odpowiedzi to nie jest usługa za okres. Miesiąc przychodu ustala wtedy księgowa, ` +
          `więc tego miesiąca (${monthLabel(m)}) FaktWay nie liczy. Policzymy go ręcznie po zgłoszeniu w Pomocy, a odpowiedź można zmienić w aplikacji na telefonie.`;
    return { dzien, komunikat };
  });
}

/** Uwaga wiersza (K_10 ewidencji, K_17 KPiR), gdy dzień przychodu wynika z okresu, a nie z dat na fakturze. */
export const uwagaOkresu = (o: OkresFaktury | null | undefined, dzienZDat: string): string[] =>
  o?.stan === 'dzien' && o.dzien !== dzienZDat ? [`Usługa za okres do ${formatIsoDatePl(o.dzien)}`] : [];

// ─── Pytanie dla telefonu ────────────────────────────────────────────────────

/** Pytanie znalezione przy odczycie roku; `miesiace`: gdzie je pokazać (także po odpowiedzi, żeby dało się ją zmienić). */
export interface PytanieOkresu {
  rodzaj: 'okres_uslugi';
  dotyczy: Extract<DotyczyPytania, 'faktura' | 'szablon'>;
  dotyczyId: string;
  faktura: FakturaDoPytania;
  /** Okres z pliku KSeF (`fa3_data.saleDates.period`). */
  okresZPliku: { od: string; do: string } | null;
  /** Pytanie przy korekcie, której faktury nie odnaleziono: okres dotyczy poprawianej faktury. */
  korekta?: true;
  odpowiedz: OdpowiedzOkres | null;
  miesiace: string[];
}

/** Pytanie o noclegi, jedno na firmę. */
export interface PytanieNoclegi {
  rodzaj: 'noclegi';
  dotyczy: 'firma';
  dotyczyId: string;
  /** Najwcześniejsza faktura, której dotyczy: do kolejności na liście. */
  faktura: FakturaDoPytania;
  odpowiedz: OdpowiedzNoclegi | null;
  miesiace: string[];
}

/** Pytanie o okres (Z-074), o noclegi (Z-132) albo o korektę (Z-076, `korekty.ts`). */
export type Pytanie = PytanieOkresu | PytanieNoclegi | PytanieOKorekte;

/** Okno dozwolonych odpowiedzi na pytanie, dla `pozaOknem`. */
export const oknoPytania = (p: PytanieOkresu): Okno => (p.korekta ? 'korekta' : p.dotyczy);

/** Pytania miesiąca, każde raz: faktury z jednego szablonu mają jedno. Bez odpowiedzi stoją pierwsze. */
export function pytaniaMiesiaca(pytania: readonly Pytanie[], miesiac: string): Pytanie[] {
  const wynik = new Map<string, Pytanie>();
  for (const p of pytania) {
    const klucz = `${p.rodzaj}:${kluczOdpowiedzi(p.dotyczy, p.dotyczyId)}`;
    if (p.miesiace.includes(miesiac) && !wynik.has(klucz)) wynik.set(klucz, p);
  }
  return [...wynik.values()].sort((a, b) => Number(a.odpowiedz !== null) - Number(b.odpowiedz !== null) || a.faktura.dataWystawienia.localeCompare(b.faktura.dataWystawienia));
}

/** Pytania z odczytu ewidencji, KPiR albo faktur roku. Odczyt bez tego pola (sprzed drugiego PR zadania Z-074) niczego nie pyta i liczy z samych dat. */
export const pytaniaOdczytu = (odczyt: { ok: true; pytania?: readonly Pytanie[] }): readonly Pytanie[] => odczyt.pytania ?? [];

export const kluczOdpowiedzi = (dotyczy: DotyczyPytania, id: string) => `${dotyczy}:${id}`;

const OPCJE_NOCLEGI = [
  { wartosc: 'tak', nazwa: 'Tak, tylko pobyty na doby' },
  { wartosc: 'nie', nazwa: 'Nie, także czynsz za miesiąc albo inny okres' },
];

const pytanieNoclegiDlaTelefonu = (p: PytanieNoclegi): PytanieTelefonu => ({
  rodzaj: p.rodzaj,
  dotyczy: p.dotyczy,
  dotyczyId: p.dotyczyId,
  tytul: 'Wynajem na doby',
  tresc:
    'Czy faktury ze stawką najmu są za pobyty na doby, na przykład noclegi? Przy „tak” o miesiącu przychodu decyduje dzień sprzedaży z faktury, ' +
    'a przy „nie” jest pytanie o okres przy każdej fakturze. Odpowiedź zapisana przy pojedynczej fakturze jest ważniejsza. Faktury cykliczne mają osobne pytanie.',
  pola: [{ klucz: 'doby', rodzaj: 'wybor', etykieta: 'Pobyty na doby', opcje: OPCJE_NOCLEGI }],
  odpowiedz: p.odpowiedz ? { ...p.odpowiedz } : null,
  odpowiedzTekst: OPCJE_NOCLEGI.find((x) => x.wartosc === p.odpowiedz?.doby)?.nazwa ?? null,
});

export function pytanieDlaTelefonu(p: Pytanie): PytanieTelefonu {
  if (p.rodzaj === 'korekta') return pytanieOKorekteDlaTelefonu(p);
  if (p.rodzaj === 'noclegi') return pytanieNoclegiDlaTelefonu(p);
  const szablon = p.dotyczy === 'szablon';
  const { numer, dataWystawienia } = p.faktura;
  const nazwa = (przesuniecie: number) => (szablon ? '' : ` (${monthLabel(shiftMonth(miesiacDnia(dataWystawienia), przesuniecie))})`);
  const opcje = [
    { wartosc: 'wystawienia', nazwa: `Za miesiąc wystawienia${nazwa(0)}` },
    { wartosc: 'poprzedni', nazwa: `Za poprzedni miesiąc${nazwa(-1)}` },
    { wartosc: 'nastepny', nazwa: `Za następny miesiąc${nazwa(1)}` },
    ...(szablon ? [] : [{ wartosc: 'inny', nazwa: 'Za inny okres' }]),
    { wartosc: 'nie', nazwa: 'To nie jest usługa za okres' },
  ];
  const o = p.odpowiedz;
  return {
    rodzaj: p.rodzaj,
    dotyczy: p.dotyczy,
    dotyczyId: p.dotyczyId,
    tytul: `${p.korekta ? 'Korekta' : 'Faktura'} ${numer} z ${formatIsoDatePl(dataWystawienia)}`,
    tresc: szablon
      ? 'Za jaki miesiąc są faktury z tego szablonu? Odpowiedź obowiązuje wszystkie jego miesięczne faktury, wcześniejsze i następne.'
      : (p.korekta ? 'Za jaki okres jest usługa z faktury, którą poprawia ta korekta?' : 'Za jaki okres jest ta usługa, na przykład czynsz albo abonament?') +
        (p.okresZPliku ? ` W pliku z KSeF jest okres od ${formatIsoDatePl(p.okresZPliku.od)} do ${formatIsoDatePl(p.okresZPliku.do)}.` : ''),
    pola: [
      { klucz: 'okres', rodzaj: 'wybor', etykieta: 'Okres', opcje },
      ...(szablon ? [] : [{ klucz: 'od', kluczDo: 'do', rodzaj: 'okres' as const, etykieta: 'Okres usługi', gdy: { klucz: 'okres', wartosc: 'inny' }, ...(p.okresZPliku ? { domyslnie: p.okresZPliku } : {}) }]),
    ],
    odpowiedz: o ? ({ ...o } as Record<string, string>) : null,
    odpowiedzTekst: !o ? null : o.okres === 'inny' ? `Za okres od ${formatIsoDatePl(o.od)} do ${formatIsoDatePl(o.do)}` : opcje.find((x) => x.wartosc === o.okres)!.nazwa,
  };
}
