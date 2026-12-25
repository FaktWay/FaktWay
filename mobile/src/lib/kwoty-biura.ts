/**
 * „Do zapłaty” w firmie z biurem (Z-036): z odpowiedzi `GET /biuro/kwoty` robi to,
 * co rysują ekrany „Ten miesiąc”, przelew i Pulpit. Kwoty, terminy i nazwy przepisuje
 * z serwera; sam liczy tylko sumę niezapłaconych. Różnicy po zmianie zapłaconej kwoty
 * nie liczy nigdzie: o dopłatę albo zwrot klient pyta biuro.
 *
 * Własne wyliczenie aplikacji wolno pokazać tylko przy `bez-biura`. Nieudany odczyt
 * to `blad`, nigdy `bez-biura`, bo klient zobaczyłby inną kwotę niż ta od biura.
 *
 * Bez React Native: czyta go test strony (`tests/unit/mobile-kwoty-biura.test.ts`), stąd importy względne.
 */
import { bezDlugichMyslnikow, type BladApi } from './api/bledy';
import type { FirmaBezBiura, KwotaOdBiura, KwotyBiuraOdpowiedz, KwotyBiuraWyslane, PodatekPoliczyBiuro, WczesniejszyMiesiac } from './api/kontrakt-kwoty-biura';
import { dataKrotka, dataPelna, kwota } from './format';
import { miesiaceWstecz } from './miesiace';
import { kiedyTermin } from './status-faktury';
import { dzienZnacznika, odmiana } from './wiecej';

/** Tyle z odczytu (`useOdczyt`) potrzeba do decyzji; `swiezy`: odpowiedź przyszła po otwarciu ekranu. */
type Odczyt = { stan: 'ladowanie' | 'gotowe' | 'blad'; dane?: KwotyBiuraOdpowiedz; blad?: string; swiezy?: boolean } | null;

/** Początek „Ten miesiąc” (`PIERWSZY_MIESIAC` w `lib/api/mobile/ksiegowosc-vat.ts` strony). */
const PIERWSZY_MIESIAC = '2026-01';
const SPROBUJ = 'Spróbuj ponownie za chwilę.';

export const sciezkaKwot = (miesiac?: string | null) => (miesiac ? `biuro/kwoty?miesiac=${miesiac}` : 'biuro/kwoty');

/** Parametry `/ksiegowosc` z Pulpitu (Z-139). `klik` to numer dotknięcia; bez `miesiac`: ostatni. */
export type LinkMiesiaca = { miesiac?: string; firma?: string; klik?: string };
/** Miesiąc otwarty w zakładce; `undefined`: ostatni z wysłanymi kwotami. `klik`: ostatnie dotknięcie, które się już liczyło. */
export type OtwartyMiesiac = { firma: string | undefined; klik: string | undefined; miesiac: string | undefined };

let dotkniec = 0;
/** Rośnie z każdym dotknięciem. Licznik, a nie zegar telefonu, który da się cofnąć. */
export const numerDotkniecia = () => String(++dotkniec);

/**
 * Nowe dotknięcie na Pulpicie ustawia miesiąc karty, a karta bieżących kwot i „Ten miesiąc” (bez miesiąca) wracają
 * do ostatniego. Liczy się tylko dotknięcie późniejsze od poprzedniego: Expo Router zaraz po nowych parametrach
 * przywraca otwartej zakładce stare (symulator, 25.12.2026), a po zmianie firmy zostają w niej parametry poprzedniej.
 */
export function miesiacPoLinku(teraz: OtwartyMiesiac | null, link: LinkMiesiaca, firma: string | undefined): OtwartyMiesiac {
  const nowe = Number(link.klik ?? 0) > Number(teraz?.klik ?? 0);
  if (teraz && teraz.firma === firma && !nowe) return teraz;
  const miesiac = nowe && link.firma === firma ? link.miesiac : teraz?.firma === firma ? teraz?.miesiac : undefined;
  return { firma, klik: nowe ? link.klik : teraz?.klik, miesiac };
}

/** Miesiące do wyboru jak w „Ten miesiąc” firmy bez biura: od bieżącego wstecz, najwyżej 12. */
export const miesiaceKwot = (dzis: string) => miesiaceWstecz(PIERWSZY_MIESIAC, dzis.slice(0, 7)).slice(0, 12);

/** Miesiąc, który serwer podaje bez parametru w „Ten miesiąc” firmy bez biura. */
export const poprzedniMiesiac = (dzis: string) => miesiaceWstecz('2000-01', dzis.slice(0, 7))[1] ?? dzis.slice(0, 7);

const MIESIAC = new Intl.DateTimeFormat('pl-PL', { month: 'long', year: 'numeric' });
const nazwaMiesiaca = (miesiac: string) => MIESIAC.format(new Date(`${miesiac}-15T12:00:00Z`));

/** „Biuro <nazwa>” bez powtórzonego słowa, jak `biuroLabel` w `lib/app-notifications/texts.ts` strony. */
export function nazwaZBiurem(nazwa: string): string {
  const n = nazwa.trim();
  return /^biuro(\s|$)/i.test(n) ? n : `Biuro ${n}`;
}

/**
 * Pytanie bez miesiąca oddaje ostatni miesiąc z wysłanymi kwotami. O inny pytamy osobno,
 * a firmy, której żadne biuro nic nie wysłało, nie pytamy drugi raz nigdy.
 */
export function miesiacDoDopytania(dane: KwotyBiuraOdpowiedz | undefined, wybrany: string | undefined, dzis: string): string | null {
  if (!dane) return null;
  if (dane.biuro === null) {
    const otwarty = wybrany ?? poprzedniMiesiac(dzis);
    return dane.wyslane && dane.wyslane.miesiac !== otwarty ? otwarty : null;
  }
  return dane.stan !== 'spolka' && wybrany && wybrany !== dane.miesiac ? wybrany : null;
}

export type Skladka = {
  id: string;
  rodzaj: KwotaOdBiura['rodzaj'];
  nazwa: string;
  kwotaGr: number;
  termin: string;
  /** „Termin 21 grudnia”, „Termin minął 21 grudnia”, „Nic do zapłaty”; zapłacona mówi to w `zaplacono`. */
  opis: string;
  poTerminie: boolean;
  /** Dzień zapłaty RRRR-MM-DD albo `null`. */
  zaplacono: string | null;
  przelew: string;
  /**
   * Biuro wysłało wcześniej inną kwotę: jaką i co dalej. `poZaplacie`: klient oznaczył ją jako zapłaconą, więc
   * o resztę pyta biuro; bez oznaczenia (Z-139) nowa kwota zostaje zwykłą kwotą do zapłaty z terminem.
   */
  zmiana: { poprzednia: string; zdanie: string; poZaplacie: boolean } | null;
};

/** Wcześniejszy miesiąc z niezapłaconą kwotą (Z-139): wiersz pod kwotami i pierwsza karta „Nadchodzących”. */
export type MiesiacDoZaplaty = { miesiac: string; tytul: string; kwotaGr: number; termin: string; opis: string; zmiana: WczesniejszyMiesiac['zmiana'] };

export type KwotyMiesiaca = {
  rodzaj: 'kwoty';
  miesiac: string;
  /**
   * Suma niezapłaconych składek. Po zmianie zapłaconej kwoty wchodzi cała nowa (decyzja z zadania): serwer podaje ją
   * z `zaplaconoO: null` i starą w `poprzednia`, a różnicy aplikacja nie liczy. Dlatego `status` każe wtedy pytać biuro.
   */
  sumaGr: number;
  najblizszy: string | null;
  status: string;
  statusKolor: 'etykietaDrugorzedna' | 'ostrzezenie' | 'sukces';
  skladki: Skladka[];
  /** „Zapłacono 1 z 2”; przy samych zerach nie ma czego liczyć. */
  zaplacono: string | undefined;
  podatki: PodatekPoliczyBiuro[];
  /** Od najstarszego. Sum z różnych miesięcy aplikacja nie dodaje. */
  wczesniejsze: MiesiacDoZaplaty[];
  /** Kto i kiedy zatwierdził. */
  zatwierdzenie: string;
  /** Czego te kwoty nie obejmują: nowszy miesiąc albo podatki po odejściu biura. */
  uwaga: string | null;
  mozeOznaczyc: boolean;
  /** Dlaczego nie ma przycisku zapłaty; `null`, gdy jest. */
  bezPrzycisku: string | null;
  /** Firma nie ma już biura, które wysłało te kwoty. */
  dawne: boolean;
  /** Nazwa biura, które je zatwierdziło i dalej prowadzi firmę: tylko jego znak może stać pod kwotami (Z-047). */
  odBiura: string | null;
  /** Ostatnie odświeżenie się nie udało, kwoty są z poprzedniego. */
  blad?: string;
};

export type WidokKwot =
  | { rodzaj: 'ladowanie' }
  | { rodzaj: 'blad'; zdanie: string }
  | { rodzaj: 'bez-biura' }
  | { rodzaj: 'spolka'; biuro: string; zdanie: string; blad?: string }
  | { rodzaj: 'czeka'; biuro: string; miesiac: string; zdanie: string; dopisek: string | null; podatki: PodatekPoliczyBiuro[]; blad?: string }
  | KwotyMiesiaca;

const jeszczeNie = (miesiac: string) => `Biuro jeszcze nie wysłało kwot za ${nazwaMiesiaca(miesiac)}`;
const bezRoku = (dzien: string) => dataPelna(dzien).replace(/ \d{4}$/, '');
const dzienZapisu = (znacznik: string) => dataPelna(dzienZnacznika(znacznik) ?? znacznik.slice(0, 10));
/** Kwoty od biura nie są ujemne: pilnuje tego baza (`biuro_kwoty.kwota_gr`, 00245) i odczyt serwera. */
const doZaplaty = (s: Skladka) => (s.zaplacono === null ? s.kwotaGr : 0);

const zapytaj = 'O dopłatę albo zwrot zapytaj biuro.';

function zmianaKwoty(k: KwotaOdBiura, zaplacona: boolean, dawne: boolean): Skladka['zmiana'] {
  const zKwoty = k.wczesniejsza ? `Biuro zmieniło tę kwotę z ${kwota(k.wczesniejsza.kwotaGr)} na ${kwota(k.kwotaGr)}` : null;
  // `poprzednia` jest tylko, gdy obecną kwotę wysłano raz; po ponownym wysłaniu dzień zapłaty zna już tylko `wczesniejsza`.
  const oznaczona = k.poprzednia ?? (k.wczesniejsza?.zaplaconoO ? { kwotaGr: k.wczesniejsza.kwotaGr, zaplaconoO: k.wczesniejsza.zaplaconoO } : null);
  if (oznaczona) {
    const poprzednia = `Poprzednia: ${kwota(oznaczona.kwotaGr)}, zapłacona ${dzienZapisu(oznaczona.zaplaconoO)}`;
    if (dawne) return { poprzednia, zdanie: 'Biuro zmieniło tę kwotę po zapłacie.', poZaplacie: true };
    // Po zapłaconej biuro wysłało jeszcze jedną, inną: ją też klient mógł zapłacić w banku.
    const inna = zKwoty !== null && k.wczesniejsza?.zaplaconoO === null;
    return { poprzednia, zdanie: `${inna ? zKwoty : 'Biuro zmieniło tę kwotę'}. ${zapytaj}`, poZaplacie: true };
  }
  // Zapłacona, a wcześniej było 0 zł: tamtego nie dało się zapłacić, więc nie ma o co pytać.
  if (zKwoty === null || (zaplacona && k.wczesniejsza?.kwotaGr === 0)) return null;
  const zdanie = zaplacona
    ? 'Jeśli z banku wyszły dwa pełne przelewy, o zwrot zapytaj biuro.'
    : `Jeśli z banku wyszedł już przelew za tę składkę, ${k.kwotaGr > 0 ? 'o dopłatę albo zwrot' : 'o zwrot'} zapytaj biuro.`;
  return { poprzednia: zKwoty, zdanie, poZaplacie: false };
}

function skladka(k: KwotaOdBiura, dzis: string, dawne: boolean): Skladka {
  const zaplacono = dzienZnacznika(k.zaplaconoO);
  // Za zmienioną kwotę klient już coś zapłacił, więc nie straszymy terminem: o resztę pyta biuro.
  const poTerminie = zaplacono === null && k.kwotaGr > 0 && k.termin < dzis && k.poprzednia === null;
  return {
    id: k.id,
    rodzaj: k.rodzaj,
    nazwa: k.nazwa,
    kwotaGr: k.kwotaGr,
    termin: k.termin,
    opis: zaplacono === null && k.kwotaGr === 0 ? 'Nic do zapłaty' : `${poTerminie ? 'Termin minął' : 'Termin'} ${bezRoku(k.termin)}`,
    poTerminie,
    zaplacono,
    przelew: k.przelew,
    zmiana: zmianaKwoty(k, zaplacono !== null, dawne),
  };
}

function miesiacDoZaplaty(m: WczesniejszyMiesiac, dzis: string): MiesiacDoZaplaty {
  const nazwa = nazwaMiesiaca(m.miesiac);
  const termin = `${m.termin < dzis ? 'Termin minął' : 'Termin'} ${bezRoku(m.termin)}`;
  return {
    miesiac: m.miesiac,
    tytul: nazwa.charAt(0).toUpperCase() + nazwa.slice(1),
    kwotaGr: m.doZaplatyGr,
    termin: m.termin,
    // Obie kwoty i zdanie o przelewie, który mógł już wyjść, są po otwarciu miesiąca.
    opis: m.zmiana === 'po_zaplacie' ? `Biuro zmieniło kwotę po zapłacie. ${zapytaj}` : m.zmiana ? `${termin}. Biuro zmieniło tę kwotę.` : termin,
    zmiana: m.zmiana,
  };
}

const KOLEJNOSC: Record<KwotaOdBiura['rodzaj'], number> = { zus_spoleczne: 0, zdrowotna: 1 };

type Podsumowanie = Pick<KwotyMiesiaca, 'sumaGr' | 'najblizszy' | 'status' | 'statusKolor' | 'skladki' | 'zaplacono'>;

/** `zaMiesiac`: „ za listopad 2026”, gdy samo „Składki zapłacone” zasłoniłoby inny, niezapłacony miesiąc. */
function podsumuj(pozycje: KwotaOdBiura[], dzis: string, dawne: boolean, zaMiesiac = ''): Podsumowanie {
  const skladki = pozycje
    .map((k) => skladka(k, dzis, dawne))
    .sort((a, b) => a.termin.localeCompare(b.termin) || (KOLEJNOSC[a.rodzaj] ?? 9) - (KOLEJNOSC[b.rodzaj] ?? 9));
  const sumaGr = skladki.reduce((s, k) => s + doZaplaty(k), 0);
  const platne = skladki.filter((k) => k.kwotaGr > 0 || k.zaplacono !== null);
  const zaplacono = platne.length > 0 ? `Zapłacono ${platne.filter((k) => k.zaplacono !== null).length} z ${platne.length}` : undefined;
  const najblizszy = skladki.find((k) => doZaplaty(k) > 0)?.termin ?? null;
  if (najblizszy === null) {
    // Suma obejmuje same składki, więc „wszystko zapłacone” byłoby nieprawdą: podatki podaje biuro.
    const status = skladki.some((k) => k.zaplacono !== null) ? `Składki${zaMiesiac} zapłacone` : `Bez składek do zapłaty${zaMiesiac}`;
    return { skladki, zaplacono, sumaGr, najblizszy, status, statusKolor: 'sukces' };
  }
  // „Do zapłaty” przy całej nowej kwocie kazałoby zapłacić drugi raz to, co klient już zapłacił.
  if (skladki.some((k) => doZaplaty(k) > 0 && k.zmiana?.poZaplacie)) {
    return { skladki, zaplacono, sumaGr, najblizszy, status: dawne ? 'Kwota zmieniona po zapłacie' : 'Zmieniona kwota, zapytaj biuro', statusKolor: 'ostrzezenie' };
  }
  const minal = najblizszy < dzis;
  // Krótko: plakietka ma dwie linie, a przy największym tekście dłuższa ucinała datę.
  const status = minal ? `Termin minął ${bezRoku(najblizszy)}` : `Do zapłaty, najbliższy termin ${kiedyTermin(dzis, najblizszy)}`;
  return { skladki, zaplacono, sumaGr, najblizszy, status, statusKolor: minal ? 'ostrzezenie' : 'etykietaDrugorzedna' };
}

const czyKwota = (p: KwotaOdBiura | PodatekPoliczyBiuro): p is KwotaOdBiura => p.stan === 'kwota';
const czyPodatek = (p: KwotaOdBiura | PodatekPoliczyBiuro): p is PodatekPoliczyBiuro => p.stan === 'policzy_biuro';

function odBiura(d: KwotyBiuraWyslane, wybrany: string | undefined, dzis: string, blad: string | undefined): KwotyMiesiaca {
  const poprzedni = poprzedniMiesiac(dzis);
  const wczesniejsze = (d.wczesniejsze ?? []).map((m) => miesiacDoZaplaty(m, dzis));
  const kto = d.zatwierdzono.przezObecneBiuro ? nazwaZBiurem(d.biuro.nazwa) : 'poprzednie biuro firmy';
  return {
    rodzaj: 'kwoty',
    miesiac: d.miesiac,
    ...podsumuj(d.pozycje.filter(czyKwota), dzis, false, wybrany || wczesniejsze.length > 0 ? ` za ${nazwaMiesiaca(d.miesiac)}` : ''),
    podatki: d.pozycje.filter(czyPodatek),
    wczesniejsze,
    zatwierdzenie: `Kwoty zatwierdziło ${kto}, ${dzienZapisu(d.zatwierdzono.o)}.`,
    // Bez wybranego miesiąca serwer oddaje ostatni wysłany, więc za późniejszy kwot jeszcze nie ma.
    uwaga: !wybrany && d.miesiac < poprzedni ? `${jeszczeNie(poprzedni)}.` : null,
    mozeOznaczyc: d.mozeOznaczycZaplate,
    bezPrzycisku: d.mozeOznaczycZaplate ? null : 'Zapłatę oznacza właściciel albo administrator firmy, a nie pracownik jej biura.',
    dawne: false,
    odBiura: d.zatwierdzono.przezObecneBiuro ? d.biuro.nazwa : null,
    blad,
  };
}

function poBiurze(d: NonNullable<FirmaBezBiura['wyslane']>, dzis: string): KwotyMiesiaca {
  return {
    rodzaj: 'kwoty',
    miesiac: d.miesiac,
    ...podsumuj(d.pozycje, dzis, true),
    podatki: [],
    wczesniejsze: [],
    zatwierdzenie: `Kwoty zatwierdziło biuro, które wcześniej prowadziło firmę, ${dzienZapisu(d.zatwierdzonoO)}.`,
    uwaga: 'To same składki, bez podatku dochodowego i VAT.',
    mozeOznaczyc: false,
    bezPrzycisku: 'Tych kwot nie da się już oznaczyć, bo firma nie ma teraz tego biura.',
    dawne: true,
    odBiura: null,
  };
}

/**
 * Co pokazać w „Ten miesiąc”: `glowny` to odczyt bez miesiąca, `dokladny` odczyt
 * miesiąca z `miesiacDoDopytania`, a `wybrany` miesiąc z menu albo z linku.
 */
export function widokKwot(glowny: Odczyt, dokladny: Odczyt, wybrany: string | undefined, dzis: string): WidokKwot {
  const zrodlo = miesiacDoDopytania(glowny?.dane, wybrany, dzis) === null ? glowny : dokladny;
  const d = zrodlo?.dane;
  const blad = zrodlo?.blad;
  if (!d) return blad ? { rodzaj: 'blad', zdanie: blad } : zrodlo?.stan === 'blad' ? { rodzaj: 'blad', zdanie: SPROBUJ } : { rodzaj: 'ladowanie' };
  if (d.biuro === null) {
    // „Bez biura” liczy się tylko z odpowiedzi, które przyszły po otwarciu ekranu: firma mogła w tym czasie dostać biuro.
    if (!glowny?.swiezy || !zrodlo.swiezy) return { rodzaj: 'ladowanie' };
    const nieudany = glowny.blad ?? blad;
    if (nieudany) return { rodzaj: 'blad', zdanie: nieudany };
    // Dwie świeże odpowiedzi się wykluczają: ostatni odczyt mówi o biurze, a ten o miesiącu nie. Pomoże ponowienie.
    if (glowny.dane?.biuro) return { rodzaj: 'blad', zdanie: SPROBUJ };
    return d.wyslane?.miesiac === (wybrany ?? poprzedniMiesiac(dzis)) ? poBiurze(d.wyslane, dzis) : { rodzaj: 'bez-biura' };
  }
  const biuro = nazwaZBiurem(d.biuro.nazwa);
  if (d.stan === 'spolka') return { rodzaj: 'spolka', biuro, zdanie: bezDlugichMyslnikow(d.zdanie), blad };
  if (d.stan === 'czeka') {
    // Miesiąca sprzed współpracy serwer nie odróżnia, więc przy starszym nic nie obiecujemy.
    const dawny = d.miesiac < poprzedniMiesiac(dzis);
    return {
      rodzaj: 'czeka',
      biuro,
      miesiac: d.miesiac,
      zdanie: dawny ? `Biuro nie wysłało kwot za ${nazwaMiesiaca(d.miesiac)}` : jeszczeNie(d.miesiac),
      dopisek: dawny ? null : 'Kwoty i terminy pojawią się tutaj, gdy biuro je wyśle.',
      podatki: d.pozycje,
      blad,
    };
  }
  return odBiura(d, wybrany, dzis, blad);
}

/** Czy wolno otworzyć ekran VAT z własnym wyliczeniem: tylko, gdy odpowiedź przyszła po jego otwarciu i mówi, że firma nie ma biura. */
export function drogaVat(glowny: Odczyt): { rodzaj: 'ladowanie' | 'vat' | 'ten-miesiac' } | { rodzaj: 'blad'; zdanie: string } {
  // Stara odpowiedź i stary błąd czekają na nową: biuro mogło dojść albo odejść.
  if (!glowny?.swiezy) return { rodzaj: 'ladowanie' };
  if (glowny.dane?.biuro) return { rodzaj: 'ten-miesiac' };
  if (glowny.blad || glowny.stan === 'blad') return { rodzaj: 'blad', zdanie: glowny.blad ?? SPROBUJ };
  return { rodzaj: glowny.dane ? 'vat' : 'ladowanie' };
}

/** Płatność do arkusza „Dane do przelewu”; pozycja spoza kwot biura nie ma w nim żadnej kwoty. */
export function skladkaZWidoku(widok: WidokKwot, rodzaj: string | undefined): Skladka | null {
  return widok.rodzaj === 'kwoty' ? (widok.skladki.find((k) => k.rodzaj === rodzaj) ?? null) : null;
}

/** `miesiac` ma tylko karta wcześniejszego miesiąca: dotknięcie otwiera właśnie jego. */
export type PozycjaNadchodzaca = { rodzaj: string; nazwa: string; kwotaGr: number; miesiac?: string };

/** „Nadchodzące” na Pulpicie firmy z biurem. */
export type NadchodzaceBiura =
  | { rodzaj: 'terminy'; terminy: { termin: string; pozycje: PozycjaNadchodzaca[] }[]; zdanie: string }
  | { rodzaj: 'zdanie'; tytul: string; opis: string };

/**
 * Te same kwoty co w „Ten miesiąc”, a przed nimi najstarszy wcześniejszy miesiąc z niezapłaconą kwotą (Z-139).
 * Sekcja nigdy nie znika: pusta znaczyłaby „nic do zapłaty”, a po zapłaconych składkach zostają podatki,
 * których kwot aplikacja nie zna.
 */
export function nadchodzaceBiura(widok: Extract<WidokKwot, { rodzaj: 'spolka' | 'czeka' | 'kwoty' }>): NadchodzaceBiura {
  if (widok.rodzaj !== 'kwoty') return { rodzaj: 'zdanie', tytul: widok.rodzaj === 'czeka' ? widok.zdanie : 'Kwoty i terminy podaje Twoje biuro', opis: widok.rodzaj === 'czeka' ? widok.biuro : widok.zdanie };
  const grupy = new Map<string, PozycjaNadchodzaca[]>();
  for (const s of widok.skladki) {
    if (doZaplaty(s) > 0) grupy.set(s.termin, [...(grupy.get(s.termin) ?? []), { rodzaj: s.rodzaj, nazwa: s.zmiana ? `${s.nazwa}, kwota zmieniona` : s.nazwa, kwotaGr: s.kwotaGr }]);
  }
  const [najstarszy, ...pozostale] = widok.wczesniejsze;
  const podatki = widok.podatki.length > 0 ? 'Podatek dochodowy i VAT policzy biuro.' : null;
  const terminy = [...grupy].map(([termin, pozycje]) => ({ termin, pozycje }));
  if (najstarszy) {
    const nazwa = `Składki za ${nazwaMiesiaca(najstarszy.miesiac)}${najstarszy.zmiana ? ', kwota zmieniona' : ''}`;
    terminy.unshift({ termin: najstarszy.termin, pozycje: [{ rodzaj: najstarszy.miesiac, nazwa, kwotaGr: najstarszy.kwotaGr, miesiac: najstarszy.miesiac }] });
  }
  if (terminy.length > 0) {
    const zmiany = widok.skladki.filter((s) => doZaplaty(s) > 0 && s.zmiana);
    const poZaplacie = najstarszy?.zmiana === 'po_zaplacie' || zmiany.some((s) => s.zmiana?.poZaplacie);
    const zmiana = poZaplacie
      ? 'Biuro zmieniło kwotę, którą oznaczono jako zapłaconą: szczegóły są w „Ten miesiąc”.'
      : zmiany.length > 0 || najstarszy?.zmiana
        ? 'Biuro zmieniło wysłaną wcześniej kwotę: szczegóły są w „Ten miesiąc”.'
        : null;
    const n = pozostale.length;
    const reszta = n > 0 ? `${n === 1 ? 'Czeka' : 'Czekają'} jeszcze ${odmiana(n, ['wcześniejszy miesiąc', 'wcześniejsze miesiące', 'wcześniejszych miesięcy'])} z listy w „Ten miesiąc”.` : null;
    // Karta jest tylko z wcześniejszego miesiąca, więc zdanie mówi, że pokazany nie ma nic do zapłaty.
    const pokazany = grupy.size === 0 ? `${widok.status}.` : null;
    return { rodzaj: 'terminy', terminy, zdanie: [reszta, zmiana, pokazany, widok.uwaga, podatki].filter(Boolean).join(' ') };
  }
  if (widok.uwaga && !widok.dawne) return { rodzaj: 'zdanie', tytul: widok.uwaga.replace(/\.$/, ''), opis: 'Z ostatnich wysłanych składek nie zostało nic do zapłaty.' };
  return { rodzaj: 'zdanie', tytul: widok.status, opis: [widok.uwaga, podatki].filter(Boolean).join(' ') };
}

/** Status w arkuszu i podpis wiersza: „Zapłacone 18 gru” albo nic. */
export const podpisZaplaty = (s: Skladka) => (s.zaplacono ? `Zapłacone ${dataKrotka(s.zaplacono)}` : undefined);

/** Przycisk zapłaty w arkuszu. Przy 0 zł nie ma czego płacić, ale wcześniejsze oznaczenie da się cofnąć. */
export function przyciskZaplaty(widok: Pick<KwotyMiesiaca, 'mozeOznaczyc'>, s: Skladka): 'oznacz' | 'cofnij' | null {
  if (!widok.mozeOznaczyc) return null;
  return s.zaplacono !== null ? 'cofnij' : s.kwotaGr > 0 ? 'oznacz' : null;
}

/**
 * Wejście do VAT na liście „Ten miesiąc”. Firma z biurem go nie ma. Firma, której biuro już nie ma, rozlicza VAT sama,
 * jak każda bez biura, także za miesiąc z jego składkami: kwoty VAT biuro w FaktWay nigdy nie podało, więc drugiej,
 * innej kwoty nie ma. Tak samo pokazuje strona i bramka ekranu (`drogaVat`).
 */
export const wejscieVat = (widok: WidokKwot, modul: boolean) => modul && widok.rodzaj === 'kwoty' && widok.dawne;

/** Treść „Udostępnij dane przelewu”: kto robi przelew, widzi też, że poprzednią kwotę już zapłacono. */
export const wiadomoscPrzelewu = (s: Skladka) =>
  [`${s.nazwa}: ${kwota(s.kwotaGr)}, termin ${dataPelna(s.termin)}.`, s.zmiana ? `${s.zmiana.poprzednia}. ${s.zmiana.zdanie}` : null, s.przelew].filter(Boolean).join(' ');

/** Zapisana zapłata od razu na ekranie; dzień z telefonu zaraz zastąpi odpowiedź serwera. */
export function zeZmienionaZaplata(d: KwotyBiuraOdpowiedz, id: string, zaplaconoO: string | null): KwotyBiuraOdpowiedz {
  if (d.biuro === null || d.stan !== 'wyslane') return d;
  return { ...d, pozycje: d.pozycje.map((p) => (p.stan === 'kwota' && p.id === id ? { ...p, zaplaconoO } : p)) };
}

/**
 * Co po odmowie zapisu „zapłacone”. 404 i 409: biuro wysłało inne kwoty albo tej już nie ma,
 * więc ekran mówi to i wczytuje je od nowa. Przy każdej innej zostaje poprzedni stan i zdanie serwera.
 */
export function poOdmowieZaplaty(blad: Pick<BladApi, 'status' | 'komunikat'>): { zdanie: string; odNowa: boolean } {
  if (blad.status === 404 || blad.status === 409) return { zdanie: 'Kwoty na tym ekranie były nieaktualne, więc wczytaliśmy je od nowa. Sprawdź je jeszcze raz.', odNowa: true };
  return { zdanie: blad.komunikat, odNowa: false };
}
