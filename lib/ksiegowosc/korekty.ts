/**
 * Miesiąc przychodu z korekty sprzedaży (Z-076, reguły R-0031-v5, R-0075-v7 i R-0039-v4, decyzja D35).
 * Funkcje czyste; dane zbiera `korekty-dane.ts`, a wynik podłącza do `ewidencja.ts` i `kpir.ts` następna część Z-076.
 * Do tego czasu kolumna `invoices.correction_cause` przyjmuje tylko trzy dawne przyczyny (CHECK z 00222 i `CORRECTION_CAUSES`).
 *
 * Art. 14 ust. 1m ustawy o PIT (ryczałt przez art. 6 ust. 1 ustawy o ryczałcie): korekta, której nie spowodował
 * „błąd rachunkowy” ani „inna oczywista omyłka”, zmienia przychód okresu, w którym wystawiono fakturę korygującą,
 * a pozostałe wracają do okresu pierwotnego przychodu. Stąd pięć przyczyn:
 * - błąd rachunkowy albo oczywista omyłka: miesiąc przychodu z faktury pierwotnej;
 * - inny błąd z dnia sprzedaży i nowa okoliczność: miesiąc wystawienia korekty;
 * - błędny NIP: korekta do zera i jedna nowa faktura na te same kwoty z tym samym dniem sprzedaży nic nie zmieniają;
 * - cofnięcie: miesiąc, w którym ujęto cofaną korektę, gdy była oczywistą omyłką, a inaczej miesiąc wystawienia.
 *
 * Reguła ma zamkniętą listę warunków (`przeszkoda`). Czego nie widać w danych, o to program pyta jednym pytaniem.
 * Każdy inny przypadek i brak odpowiedzi to brak w miesiącach, do których korekta może należeć, nigdy kwota.
 */

import { z } from 'zod';

import type { PytanieTelefonu } from '@/lib/api/mobile/kontrakt-ksiegi';
import { monthLabel, monthRange, shiftMonth } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { CORRECTION_CAUSES } from '@/lib/validators/invoice-validators';

/** Trzy przyczyny, które zna korekta przy wystawieniu, i dwie znane na razie tylko odpowiedzi na pytanie o korektę (00285). */
export const PRZYCZYNY_KOREKTY = [...CORRECTION_CAUSES, 'bledny_nip', 'cofniecie_korekty'] as const;
export type PrzyczynaKorekty = (typeof PRZYCZYNY_KOREKTY)[number];
export const przyczynaKorekty = (v: unknown): PrzyczynaKorekty | null => PRZYCZYNY_KOREKTY.find((p) => p === v) ?? null;

export const NAZWY_PRZYCZYN: Readonly<Record<PrzyczynaKorekty, string>> = {
  blad_rachunkowy: 'Błąd rachunkowy albo oczywista omyłka',
  blad_w_dniu_sprzedazy: 'Inny błąd, który istniał w dniu sprzedaży',
  nowa_okolicznosc: 'Nowa okoliczność po sprzedaży (rabat, zwrot, zmiana ceny)',
  bledny_nip: 'Błędny NIP nabywcy (korekta do zera i nowa faktura)',
  cofniecie_korekty: 'Cofnięcie wcześniejszej błędnej korekty',
};
export const OPIS_OMYLKI = 'Oczywista omyłka to błąd widoczny od razu, np. zamienione cyfry. Cena źle przepisana z cennika to inny błąd.';

// ─── Odpowiedź ───────────────────────────────────────────────────────────────

const TAK_NIE = ['nie', 'tak', 'nie_wiem'] as const;
/** `przyczyna` ma pierwszeństwo przed zapisaną na korekcie, której po przyjęciu w KSeF nie da się zmienić; `omylka`: czy cofana korekta była oczywistą omyłką;
 * `nowa`: czy faktura innego nabywcy na te same kwoty co wyzerowana jest za tę samą sprzedaż. */
const schematOdpowiedzi = z
  .object({ przyczyna: z.enum(PRZYCZYNY_KOREKTY), okolicznosci: z.enum(TAK_NIE), omylka: z.enum(TAK_NIE).optional(), nowa: z.enum(TAK_NIE).optional() })
  .strict();
export type OdpowiedzKorekta = z.infer<typeof schematOdpowiedzi>;

/** Odpowiedź z bazy, ze strony albo z telefonu. Zapis nie do odczytania to brak odpowiedzi: pytanie wraca. */
export function odczytajOdpowiedzKorekta(dotyczy: string, odpowiedz: unknown): { ok: true; odpowiedz: OdpowiedzKorekta } | { ok: false; komunikat: string; pole?: string } {
  const wynik = schematOdpowiedzi.safeParse(odpowiedz);
  if (dotyczy === 'faktura' && wynik.success) return { ok: true, odpowiedz: wynik.data };
  if (dotyczy !== 'faktura') return { ok: false, komunikat: 'Pytanie o korektę dotyczy faktury korygującej, a nie innego dokumentu.' };
  const pole = wynik.error?.issues[0]?.path.join('.') || 'okolicznosci';
  return { ok: false, komunikat: pole === 'przyczyna' ? 'Brak przyczyny korekty.' : pole === 'okolicznosci' ? 'Brak odpowiedzi o okoliczności sprzedaży.' : 'Takiej odpowiedzi nie ma na liście.', pole };
}

// ─── Dane korekty ────────────────────────────────────────────────────────────

/** Kwoty w groszach. */
export interface Kwoty {
  netto: number;
  vat: number;
  brutto: number;
  /** Dokument nie ma zapisanej kwoty VAT albo brutto (stary import): to nie jest zero, więc porównuje się samo netto. */
  niepelne?: boolean;
}
const suma = (a: Kwoty, b: Kwoty): Kwoty => ({ netto: a.netto + b.netto, vat: a.vat + b.vat, brutto: a.brutto + b.brutto });
const zero = (k: Kwoty) => k.netto === 0 && k.vat === 0 && k.brutto === 0;

export interface PierwotnaKorekty {
  numer: string;
  dataWystawienia: string;
  /** Dzień sprzedaży z faktury, a bez niego dzień wystawienia. */
  sprzedaz: string;
  /** Dzień przychodu, przy usłudze za znany okres jego ostatni dzień. */
  dzien: string;
  kwoty: Kwoty;
  waluta: string;
  /** Zaliczka albo faktura rozliczająca. */
  zaliczkowa: boolean;
  paragon: boolean;
  /** Import bez pewnego dnia sprzedaży albo kwot, także sprzedaż z wielu dni. */
  niepewna: boolean;
  /** Oznaczona sprzedaż rzeczy używanej w firmie (Z-087). */
  majatek: boolean;
  /**
   * Usługa za okres (Z-074). `trwa`: korektę wystawiono, zanim okres się skończył, czyli zanim powstał przychód, więc wchodzi
   * z fakturą w jego ostatnim dniu (R-0039-v4); `czeka`: bez odpowiedzi o okres.
   */
  okres: 'nie' | 'trwa' | 'tak' | 'czeka';
  /** Najem na ryczałcie ma własną regułę (R-0039-v4). */
  najem: boolean;
}

export interface DaneKorekty {
  id: string;
  numer: string;
  dataWystawienia: string;
  dataSprzedazy: string | null;
  kwoty: Kwoty;
  waluta: string;
  /** Przyczyna zapisana przy wystawieniu. */
  przyczyna: PrzyczynaKorekty | null;
  odpowiedz: OdpowiedzKorekta | null;
  pierwotna: PierwotnaKorekty | null;
  /** Ile faktur poprawia (korekta zbiorcza z pliku ma więcej niż jedną); gdy faktury nie znamy, dni z możliwych miesięcy jej przychodu. */
  ilePoprawia: number;
  datyPoprawianych: readonly string[];
  /** `nieznane`: import nie mówi, które pozycje są stanem sprzed korekty, więc pytamy klienta. */
  pozycje: 'zgodne' | 'nowa' | 'rozne' | 'nieznane';
  /** Wcześniejsze korekty tej samej faktury; `dzien`: kiedy ujęto ją w przychodzie, `null`: nie wiadomo, `poza`: nic nie zmieniła. */
  wczesniejsze: readonly { numer: string; kwoty: Kwoty; dzien: string | 'poza' | null }[];
  /** Wcześniejsze korekty, o których nie wiadomo, jaką fakturę poprawiają (import bez listy). */
  wczesniejszeNieznane: readonly string[];
  /** Import bez pewnego dnia, kwoty albo rodzaju: brak przy tej korekcie daje już silnik w miesiącu jej wystawienia. */
  niepewna: boolean;
  /** Faktury, które mogą zastępować wyzerowaną (błędny NIP). */
  noweFaktury: readonly { id: string; numer: string; roznica?: string | null }[];
  /** Forma opodatkowania od miesiąca sprzedaży do miesiąca korekty; `nieznana`: ustawienia zaczynają się później. */
  forma: 'ta_sama' | 'zmieniona' | 'nieznana';
}

// ─── Wynik ───────────────────────────────────────────────────────────────────

/** Rozstrzygnięcie dla silnika. Bez niego dzień wynika z przyczyny, dat i okresu (`dzienPrzychodu`). */
export type RozstrzygnietaKorekta =
  | { stan: 'dzien'; dzien: string }
  /** Nic nie zmienia (błędny NIP): korekta do zera i nowa faktura stoją na liście pominiętych. */
  | { stan: 'poza'; powod: string }
  | { stan: 'brak'; braki: { dzien: string; komunikat: string }[] };

export interface PytanieOKorekte {
  rodzaj: 'korekta';
  dotyczy: 'faktura';
  dotyczyId: string;
  faktura: { numer: string; dataWystawienia: string; dataSprzedazy: string | null };
  poprawia: string;
  /** Pytamy, czy cofana korekta (numer) była oczywistą omyłką: od tego zależy miesiąc. */
  oOmylke: string | null;
  /** Korekta zeruje fakturę, a te faktury (numery) dla innego nabywcy mają te same kwoty i dzień sprzedaży: pytamy, czy są za tę samą sprzedaż. */
  oNowa: string | null;
  okolicznosci: readonly string[];
  /** Przyczyna zapisana na korekcie: podpowiedź na stronie. */
  przyczyna: PrzyczynaKorekty | null;
  odpowiedz: OdpowiedzKorekta | null;
  miesiace: string[];
}

export interface OcenaKorekty {
  wynik: RozstrzygnietaKorekta | null;
  pytanie: PytanieOKorekte | null;
}

/** Moduł liczy od 2026 r. (00166). */
export const PIERWSZY_ROK = 2026;

const miesiac = (dzien: string) => dzien.slice(0, 7);

/** Powody z danych, których żadna odpowiedź nie zmieni. */
const PRZESZKODY = {
  zbiorcza: 'poprawia kilka faktur naraz',
  nieznana: 'poprawia fakturę, której FaktWay nie rozpoznaje, więc nie wiadomo, kiedy powstał przychód',
  zaliczkowa: 'poprawia fakturę zaliczkową albo rozliczającą',
  paragon: 'poprawia fakturę do paragonu, a jej przychód wchodzi z raportu kasy',
  waluta: 'albo faktura, którą poprawia, jest w innej walucie niż złoty',
  niepewna: 'poprawia fakturę z importu bez pewnego dnia sprzedaży albo bez pewnych kwot',
  majatek: 'dotyczy sprzedaży rzeczy używanej w firmie',
  okres: 'poprawia fakturę za okres, a nie za sprzedaż z jednego dnia',
  okres_czeka: 'poprawia fakturę, przy której czeka pytanie o okres',
  przed_sprzedaza: 'poprawia fakturę wystawioną przed miesiącem sprzedaży',
  za_wczesna: 'ma datę wcześniejszą niż sprzedaż',
  sama_data: 'poprawia samą datę sprzedaży',
  nowa: 'dodaje do faktury nową pozycję',
  rozne: 'podnosi jedne pozycje faktury, a obniża inne',
  wczesniejsza: 'jest kolejną korektą tej samej faktury i nie cofa dokładnie poprzedniej',
  forma: 'jest po zmianie formy opodatkowania, która nastąpiła po sprzedaży',
} as const;

/** Najem na ryczałcie i trwający okres mają własną regułę (R-0039-v4, `okresKorekty`), a nie listę dla sprzedaży z jednego dnia. */
const wedlugOkresu = (p: PierwotnaKorekty) => p.najem || p.okres === 'trwa';

/** Zamknięta lista: reguła działa tylko dla zwykłej faktury w złotych za sprzedaż z jednego dnia. */
function przeszkoda(k: DaneKorekty): keyof typeof PRZESZKODY | null {
  const p = k.pierwotna;
  if (k.ilePoprawia > 1) return 'zbiorcza';
  if (!p) return 'nieznana';
  if (p.zaliczkowa) return 'zaliczkowa';
  if (p.paragon) return 'paragon';
  if (k.waluta !== 'PLN' || p.waluta !== 'PLN') return 'waluta';
  if (p.niepewna) return 'niepewna';
  if (p.majatek) return 'majatek';
  if (!wedlugOkresu(p)) {
    if (p.okres !== 'nie') return p.okres === 'tak' ? 'okres' : 'okres_czeka';
    if (miesiac(p.dataWystawienia) < miesiac(p.sprzedaz)) return 'przed_sprzedaza';
    // Korekta z dnia sprzedaży przechodzi: każda przyczyna daje wtedy ten sam miesiąc.
    if (k.dataWystawienia < p.sprzedaz) return 'za_wczesna';
  }
  if (k.kwoty.netto === 0 && k.dataSprzedazy !== null && miesiac(k.dataSprzedazy) !== miesiac(p.sprzedaz)) return 'sama_data';
  // Cofnięcie przywraca stan sprzed korekty, więc przywrócona pozycja nie jest nową.
  if ((k.pozycje === 'nowa' || k.pozycje === 'rozne') && !cofaPoprzednia(k)) return k.pozycje;
  if (k.wczesniejsze.length > 1 || (k.wczesniejsze.length === 1 && !cofaPoprzednia(k))) return 'wczesniejsza';
  return k.forma === 'zmieniona' ? 'forma' : null;
}

/** Korekta przywraca kwoty sprzed jedynej wcześniejszej. */
const cofaPoprzednia = (k: DaneKorekty) => k.wczesniejsze.length === 1 && !zero(k.kwoty) && zero(suma(k.kwoty, k.wczesniejsze[0].kwoty));

/** Reszta zamkniętej listy, której w danych nie widać. Umowa najmu trwa latami, więc przy najmie i usłudze za okres nie pytamy o jej długość. */
function okolicznosci(k: DaneKorekty, zaOkres: boolean): string[] {
  return [
    'sprzedaż była na kasie fiskalnej',
    'jest do niej jeszcze jedna faktura (nie licząc nowej przy błędnym NIP)',
    ...(zaOkres
      ? []
      : ['towar dano na próbę albo do magazynu kupującego, albo doręczono w innym miesiącu niż nadano', 'usługa trwała ponad rok, była rozliczana okresami albo robiona częściami']),
    'cenę ustalały firmy powiązane',
    ...(k.pozycje === 'nieznane' ? ['korekta podnosi jedne pozycje, a obniża inne, dodaje nową pozycję albo zmienia datę sprzedaży'] : []),
    ...(k.wczesniejszeNieznane.length > 0 ? [`była już wcześniejsza korekta tej faktury (FaktWay nie wie, jakiej faktury dotyczy: ${k.wczesniejszeNieznane.join(', ')})`] : []),
    ...(k.forma === 'nieznana' ? ['od sprzedaży do korekty zmieniła się forma opodatkowania'] : []),
  ];
}

const GDZIE_PYTANIE = 'Pytanie o tę korektę jest na jej stronie w FaktWay w przeglądarce i w aplikacji na telefonie, w Księgowości, na ekranie księgi.';
const DO_KSIEGOWEJ = 'Miesiąc przychodu z takiej korekty ustala biuro rachunkowe albo księgowa, a FaktWay policzy go ręcznie po zgłoszeniu w Pomocy.';
const ZMIANA = 'Odpowiedź można zmienić na stronie tej korekty.';

/**
 * Odpowiedź podaje inną przyczynę niż kolumna faktury (także pusta): nie wiadomo, która obowiązuje. Dopóki VAT nie
 * liczy według odpowiedzi, księgi dają wtedy brak, a VAT odmawia za te same miesiące (`korekta-przyczyna-miesiac`, `korekta-vat-z-odpowiedzi`).
 */
export const sporPrzyczyn = (naKorekcie: string | null | undefined, odpowiedz: OdpowiedzKorekta | undefined): boolean =>
  odpowiedz !== undefined && odpowiedz.przyczyna !== przyczynaKorekty(naKorekcie);

/**
 * Miesiące, do których może należeć korekta ze sporną przyczyną: sprzedaży i wystawienia, a przy odpowiedzi „cofnięcie” także każdy
 * między nimi (miesiąc cofanej korekty). Gdy dnia sprzedaży nie znamy (`null`): każdy od `pierwszy`: w księgach to
 * początek pierwszego roku modułu, a w VAT pierwszy miesiąc pliku.
 */
export function miesiaceSporu(k: { dataWystawienia: string; sprzedaz: string | null }, odpowiedz: OdpowiedzKorekta, pierwszy: string): string[] {
  const wystawienia = miesiac(k.dataWystawienia);
  const sprzedazy = k.sprzedaz === null ? pierwszy : miesiac(k.sprzedaz);
  const wynik = new Set([wystawienia, ...(k.sprzedaz === null ? [] : [sprzedazy])]);
  if (k.sprzedaz === null || odpowiedz.przyczyna === 'cofniecie_korekty') for (let m = sprzedazy; m < wystawienia; m = shiftMonth(m, 1)) wynik.add(m);
  return [...wynik].sort();
}

/** Brak zamiast kwoty w każdym możliwym miesiącu korekty ze sporną przyczyną, tak jak JPK_V7M odmawia wtedy pliku (D35: jedna przyczyna dla VAT i podatku dochodowego). */
export function brakPrzySporze(k: { numer: string; dataWystawienia: string }, miesiace: readonly string[]): RozstrzygnietaKorekta {
  return {
    stan: 'brak',
    braki: [...new Set(miesiace)].sort().map((m) => ({
      dzien: m === miesiac(k.dataWystawienia) ? k.dataWystawienia : monthRange(m).to,
      komunikat:
        `Korekta ${k.numer} z ${formatIsoDatePl(k.dataWystawienia)} ma w Księgowości zapisaną przyczynę, która nie zgadza się z samą korektą (jest tam inna albo nie ma żadnej). ` +
        `Tego miesiąca (${monthLabel(m)}) FaktWay nie liczy, żeby przychód nie wszedł do złego miesiąca. ${DO_KSIEGOWEJ}`,
    })),
  };
}

export function ocenKorekte(k: DaneKorekty): OcenaKorekty {
  const p = k.pierwotna;
  const cofa = cofaPoprzednia(k);
  const cofana = cofa ? k.wczesniejsze[0] : null;
  const dzienCofanej = cofana && cofana.dzien !== 'poza' ? cofana.dzien : null;
  // Bez wcześniejszych korekt: faktura już raz poprawiona odpada wyżej w `przeszkoda` (`wczesniejsza`), więc zostaje brakiem.
  const zeruje = p !== null && !zero(k.kwoty) && (k.kwoty.niepelne || p.kwoty.niepelne ? k.kwoty.netto + p.kwoty.netto === 0 : zero(suma(k.kwoty, p.kwoty)));
  // Korekta samej daty przenosi przychód do miesiąca nowej daty.
  const nowaData = p && k.kwoty.netto === 0 && k.dataSprzedazy ? [k.dataSprzedazy] : [];
  const dni = new Map<string, string>();
  for (const d of [k.dataWystawienia, ...(p ? [p.dzien] : k.datyPoprawianych), ...(dzienCofanej ? [dzienCofanej] : []), ...nowaData]) if (!dni.has(miesiac(d))) dni.set(miesiac(d), d);
  const brak = (powod: string, wyjscie: string, bezWystawienia = false): RozstrzygnietaKorekta => ({
    stan: 'brak',
    braki: [...dni].filter(([m]) => !bezWystawienia || m !== miesiac(k.dataWystawienia)).sort().map(([m, dzien]) => ({
      dzien,
      komunikat: `Korekta ${k.numer} z ${formatIsoDatePl(k.dataWystawienia)} ${powod}. Tego miesiąca (${monthLabel(m)}) FaktWay nie liczy, żeby przychód nie wszedł do złego miesiąca. ${wyjscie}`,
    })),
  });

  if (k.niepewna) {
    const wyjscie = `Co dalej, mówi brak przy tej korekcie w miesiącu jej wystawienia (${monthLabel(miesiac(k.dataWystawienia))}).`;
    return { wynik: brak('nie ma pewnych danych z importu, więc nie wiadomo, czy zmienia przychód tego miesiąca', wyjscie, true), pytanie: null };
  }
  const zDanych = przeszkoda(k);
  // Korekta na 0 zł (np. nazwy nabywcy) nie zmienia przychodu; w miesiącu zostaje ślad tylko po dacie i pozycjach.
  if (k.kwoty.netto === 0 && !['sama_data', 'nowa', 'rozne'].includes(zDanych ?? '')) return { wynik: null, pytanie: null };
  if (zDanych) {
    const wyjscie = zDanych === 'okres_czeka' ? 'To pytanie jest w aplikacji FaktWay na telefonie, w Księgowości, na ekranie księgi.' : DO_KSIEGOWEJ;
    return { wynik: brak(PRZESZKODY[zDanych], wyjscie), pytanie: null };
  }

  const o = k.odpowiedz;
  const przyczyna = o?.przyczyna ?? k.przyczyna;
  const niezgodna = !przyczyna
    ? null
    : cofa && przyczyna !== 'cofniecie_korekty'
      ? 'przywraca kwoty sprzed poprzedniej korekty, a jako przyczynę ma co innego niż cofnięcie tamtej korekty'
      : !cofa && przyczyna === 'cofniecie_korekty'
        ? 'ma jako przyczynę cofnięcie wcześniejszej korekty, a takiej korekty tej faktury nie ma'
        : przyczyna === 'bledny_nip' && !zeruje
          ? 'ma jako przyczynę błędny NIP, a nie zeruje faktury'
          : przyczyna === 'bledny_nip' && k.noweFaktury.length !== 1
            ? `ma jako przyczynę błędny NIP, a ${k.noweFaktury.length === 0 ? 'nie ma przyjętej w KSeF nowej faktury' : 'jest więcej niż jedna nowa faktura'} dla innego nabywcy na te same kwoty i z tym samym dniem sprzedaży, wystawionej razem z korektą albo po niej`
            : przyczyna === 'bledny_nip' && k.noweFaktury[0].roznica
              ? `ma jako przyczynę błędny NIP, a nowa faktura ${k.noweFaktury[0].numer} ${k.noweFaktury[0].roznica}`
              : null;
  const innyMiesiac = dzienCofanej !== null && miesiac(dzienCofanej) !== miesiac(k.dataWystawienia);
  const pytanie: PytanieOKorekte = {
    rodzaj: 'korekta',
    dotyczy: 'faktura',
    dotyczyId: k.id,
    faktura: { numer: k.numer, dataWystawienia: k.dataWystawienia, dataSprzedazy: k.dataSprzedazy },
    poprawia: p!.numer,
    oNowa: zeruje && !cofa && k.noweFaktury.length > 0 ? k.noweFaktury.map((n) => n.numer).join(', ') : null,
    oOmylke: innyMiesiac ? cofana!.numer : null,
    okolicznosci: okolicznosci(k, wedlugOkresu(p!)),
    przyczyna: k.przyczyna,
    odpowiedz: o,
    miesiace: [...dni.keys()].sort(),
  };
  const zPytaniem = (wynik: RozstrzygnietaKorekta | null): OcenaKorekty => ({ wynik, pytanie });

  if (!przyczyna) return zPytaniem(brak('nie ma podanej przyczyny, a od niej zależy miesiąc przychodu', GDZIE_PYTANIE));
  if (niezgodna) return zPytaniem(brak(niezgodna, `${GDZIE_PYTANIE} ${DO_KSIEGOWEJ}`));
  if (!o) return zPytaniem(brak('czeka na odpowiedź o okoliczności sprzedaży, a od nich zależy miesiąc przychodu', GDZIE_PYTANIE));
  // Bez błędnego NIP taka faktura może być za tę samą sprzedaż albo przypadkiem na tę samą kwotę: rozstrzyga klient, także gdy pojawiła się po odpowiedzi.
  if (pytanie.oNowa && przyczyna !== 'bledny_nip' && o.nowa !== 'nie') {
    const powod = `zeruje fakturę, a faktura ${pytanie.oNowa} dla innego nabywcy ma te same kwoty i ten sam dzień sprzedaży`;
    return zPytaniem(o.nowa === undefined ? brak(powod, GDZIE_PYTANIE) : brak(`${powod}, choć przyczyną nie jest błędny NIP`, `${DO_KSIEGOWEJ} ${ZMIANA}`));
  }
  if (o.okolicznosci !== 'nie') {
    const powod = o.okolicznosci === 'tak' ? 'dotyczy według odpowiedzi sprzedaży z listy szczególnych okoliczności' : 'dotyczy sprzedaży, której okoliczności według odpowiedzi nie są znane';
    return zPytaniem(brak(powod, `${DO_KSIEGOWEJ} ${ZMIANA}`));
  }
  if (przyczyna === 'bledny_nip') {
    return zPytaniem({ stan: 'poza', powod: `Błędny NIP nabywcy: korekta ${k.numer} do zera i nowa faktura ${k.noweFaktury[0].numer} na te same kwoty nie zmieniają przychodu. Zostaje on z faktury ${p!.numer}.` });
  }
  if (cofana?.dzien === 'poza') return zPytaniem(brak(`cofa korektę ${cofana.numer}, która poprawiała błędny NIP i nie zmieniła przychodu`, DO_KSIEGOWEJ));
  if (cofana && cofana.dzien === null) return zPytaniem(brak(`cofa korektę ${cofana.numer}, której miesiąc nie jest jeszcze ustalony`, `Najpierw trzeba ustalić miesiąc korekty ${cofana.numer}. ${DO_KSIEGOWEJ}`));
  if (innyMiesiac && o.omylka !== 'nie') {
    if (o.omylka === 'tak') return zPytaniem({ stan: 'dzien', dzien: dzienCofanej });
    return zPytaniem(brak(`cofa korektę ${cofana!.numer}, a nie wiadomo, czy tamta była oczywistą omyłką`, o.omylka ? `${DO_KSIEGOWEJ} ${ZMIANA}` : GDZIE_PYTANIE));
  }
  return zPytaniem(null);
}

/** Uwaga wiersza korekty, która wraca do miesiąca cofanej. */
export const UWAGA_COFNIECIA = 'Korekta (różnica), cofnięcie omyłkowej korekty: miesiąc, w którym ją ujęto; sprawdź, czy trzeba poprawić rozliczenie za ten okres';

// ─── Pytanie ─────────────────────────────────────────────────────────────────

/** Czego brakuje w odpowiedzi na to pytanie; `null`: komplet. */
export function brakWOdpowiedzi(p: PytanieOKorekte, o: OdpowiedzKorekta): { komunikat: string; pole: string } | null {
  if (p.oNowa && o.przyczyna !== 'bledny_nip' && !o.nowa) return { komunikat: `Brak odpowiedzi o fakturę ${p.oNowa}.`, pole: 'nowa' };
  if (p.oOmylke && o.przyczyna === 'cofniecie_korekty' && !o.omylka) return { komunikat: `Brak odpowiedzi, czy korekta ${p.oOmylke} była oczywistą omyłką.`, pole: 'omylka' };
  return null;
}

const OPCJE_TAK_NIE = [
  { wartosc: 'nie', nazwa: 'Nie' },
  { wartosc: 'tak', nazwa: 'Tak' },
  { wartosc: 'nie_wiem', nazwa: 'Nie wiem' },
];
const nazwaTakNie = (v: string) => OPCJE_TAK_NIE.find((x) => x.wartosc === v)!.nazwa.toLowerCase();

export function pytanieOKorekteDlaTelefonu(p: PytanieOKorekte): PytanieTelefonu {
  const o = p.odpowiedz;
  return {
    rodzaj: p.rodzaj,
    dotyczy: p.dotyczy,
    dotyczyId: p.dotyczyId,
    tytul: `Korekta ${p.faktura.numer} z ${formatIsoDatePl(p.faktura.dataWystawienia)}`,
    tresc:
      `Korekta poprawia fakturę ${p.poprawia}. Od odpowiedzi zależy, w którym miesiącu zmienia przychód.${p.przyczyna ? ` Na korekcie jest przyczyna: ${NAZWY_PRZYCZYN[p.przyczyna]}.` : ''} ${OPIS_OMYLKI} ` +
      `Szczególne okoliczności tej sprzedaży to: ${p.okolicznosci.join('; ')}.`,
    pola: [
      { klucz: 'przyczyna', rodzaj: 'wybor', etykieta: 'Przyczyna korekty', opcje: PRZYCZYNY_KOREKTY.map((c) => ({ wartosc: c, nazwa: NAZWY_PRZYCZYN[c] })) },
      ...(p.oOmylke
        ? [{ klucz: 'omylka', rodzaj: 'wybor' as const, etykieta: `Czy cofana korekta ${p.oOmylke} była oczywistą omyłką?`, opcje: OPCJE_TAK_NIE, gdy: { klucz: 'przyczyna', wartosc: 'cofniecie_korekty' } }]
        : []),
      ...(p.oNowa ? [{ klucz: 'nowa', rodzaj: 'wybor' as const, etykieta: `Czy faktura ${p.oNowa} jest za tę samą sprzedaż, tylko dla innego nabywcy?`, opcje: OPCJE_TAK_NIE }] : []),
      { klucz: 'okolicznosci', rodzaj: 'wybor', etykieta: 'Czy zdarzyła się któraś z tych okoliczności?', opcje: OPCJE_TAK_NIE },
    ],
    odpowiedz: o ? ({ ...o } as Record<string, string>) : null,
    odpowiedzTekst: o
      ? [NAZWY_PRZYCZYN[o.przyczyna], ...(o.nowa ? [`faktura innego nabywcy za tę samą sprzedaż: ${nazwaTakNie(o.nowa)}`] : []), ...(o.omylka ? [`cofana korekta była omyłką: ${nazwaTakNie(o.omylka)}`] : []), `szczególne okoliczności: ${nazwaTakNie(o.okolicznosci)}`].join('; ')
      : null,
  };
}
