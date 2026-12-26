/**
 * Pytania od biura (Z-030): które pytanie jest na ekranie, licznik, przyciski i wysłanie
 * odpowiedzi. Bez React Native, żeby miał test. Treść pytań i odpowiedzi układa serwer (Z-007, Z-052).
 */
import { ID_ODPOWIEDZI, type OdpowiedzNaPytanieOdpowiedz, type OdpowiedzNaPytanieZadanie, type PytaniaOdpowiedz, type PytanieOdBiura } from './api/kontrakt-pytania';
import type { Wynik } from './api/rdzen';
import { kwota } from './format';
import { oznaczNieaktualne, zmienOdczyt } from './odczyty';
import { odmiana } from './wiecej';

export const SCIEZKA_PYTAN = 'biuro/pytania';

/** Tyle po zmianie treści nie przyjmujemy następnego dotknięcia: „Zgadza się” drugiego pytania stoi w tym samym miejscu. */
const PRZERWA_MS = 600;

/**
 * Jedno otwarcie ekranu pytań. Kolejność jest stała, żeby odświeżenie listy w tle nie
 * podmieniło pytania pod palcem; `odpowiedziane` zostają w kolejności i w liczniku.
 * `zKosztem`: klient zapisał koszt z tego pytania (Z-153). Takie pytanie zamyka i otwiera serwer, także z tym samym id.
 */
export type Przebieg = { kolejnosc: string[]; odpowiedziane: string[]; zKosztem: string[]; biezace: string | null };

export const POCZATEK: Przebieg = { kolejnosc: [], odpowiedziane: [], zKosztem: [], biezace: null };

/** Pierwsze pytanie bez odpowiedzi za `po` (w kółko, na końcu samo `po`); `null`, gdy takich nie ma. */
function kolejne(kolejnosc: string[], odpowiedziane: string[], po: string | null): string | null {
  const od = po === null ? 0 : kolejnosc.indexOf(po) + 1;
  return [...kolejnosc.slice(od), ...kolejnosc.slice(0, od)].find((id) => !odpowiedziane.includes(id)) ?? null;
}

/**
 * Stan po odświeżeniu listy: nowe pytania na koniec, zamknięte gdzie indziej znikają, a zamknięte zapisanym
 * kosztem liczą się jak odpowiedź, dopóki serwer ich znowu nie odda (np. po poprawce daty dokumentu). Bez zmian oddaje ten sam obiekt (ekran woła to przy rysowaniu).
 */
export function zgraj(przed: Przebieg, pytania: readonly PytanieOdBiura[]): Przebieg {
  const naLiscie = pytania.map((p) => p.id);
  const zamkniete = przed.zKosztem.filter((id) => !naLiscie.includes(id) && !przed.odpowiedziane.includes(id));
  const wrocily = przed.zKosztem.filter((id) => naLiscie.includes(id) && przed.odpowiedziane.includes(id));
  const s =
    zamkniete.length + wrocily.length === 0 ? przed : zamkniete.reduce(zalatwione, { ...przed, odpowiedziane: przed.odpowiedziane.filter((id) => !wrocily.includes(id)) });
  const zostaje = (id: string) => s.odpowiedziane.includes(id) || naLiscie.includes(id);
  const nowe = naLiscie.filter((id) => !s.kolejnosc.includes(id));
  const kolejnosc = [...s.kolejnosc.filter(zostaje), ...nowe];
  let { biezace } = s;
  if (biezace === null || !zostaje(biezace) || s.odpowiedziane.includes(biezace)) {
    // Miejsce po zniknięciu pytania: liczy się dawna kolejność.
    const dawna = [...s.kolejnosc, ...nowe];
    biezace = kolejne(dawna, [...s.odpowiedziane, ...dawna.filter((id) => !zostaje(id))], biezace);
  }
  const bezZmian = biezace === s.biezace && kolejnosc.length === s.kolejnosc.length && nowe.length === 0;
  return bezZmian ? s : { ...s, kolejnosc, biezace };
}

/** Pytanie jest za nami: następne albo koniec (`biezace: null`). */
function zalatwione(s: Przebieg, id: string): Przebieg {
  if (s.odpowiedziane.includes(id)) return s;
  const odpowiedziane = [...s.odpowiedziane, id];
  if (!s.kolejnosc.includes(id)) {
    // Odświeżona lista wróciła przed odpowiedzią i pytanie już zeszło: wraca do licznika przed bieżącym.
    const miejsce = s.biezace === null ? s.kolejnosc.length : s.kolejnosc.indexOf(s.biezace);
    return { ...s, odpowiedziane, kolejnosc: [...s.kolejnosc.slice(0, miejsce), id, ...s.kolejnosc.slice(miejsce)] };
  }
  return { ...s, odpowiedziane, biezace: s.biezace === id ? kolejne(s.kolejnosc, odpowiedziane, id) : s.biezace };
}

/** Odpowiedź jest zapisana. Od teraz lista sprzed odpowiedzi nie oddaje tego pytania, także po wcześniejszym zapisie kosztu. */
export function poOdpowiedzi(s: Przebieg, id: string): Przebieg {
  return zalatwione(s.zKosztem.includes(id) ? { ...s, zKosztem: s.zKosztem.filter((x) => x !== id) } : s, id);
}

/** Koszt z tego pytania jest zapisany (Z-153). Czy to je zamknęło, pokaże następna lista z serwera (`zgraj`). */
export function poKoszcie(s: Przebieg, id: string): Przebieg {
  return s.zKosztem.includes(id) || s.odpowiedziane.includes(id) ? s : { ...s, zKosztem: [...s.zKosztem, id] };
}

/** „Następne”: inne pytanie bez odpowiedzi na to. Potrzebne po dodaniu zdjęcia i osobie, która tylko ogląda. */
export function nastepne(s: Przebieg): Przebieg {
  return { ...s, biezace: kolejne(s.kolejnosc, s.odpowiedziane, s.biezace) };
}

export function licznik(s: Przebieg): string {
  return `Pytanie ${s.kolejnosc.indexOf(s.biezace ?? '') + 1} z ${s.kolejnosc.length}`;
}

export const ileBezOdpowiedzi = (s: Przebieg): number => s.kolejnosc.length - s.odpowiedziane.length;

type Odczyt = { stan: 'ladowanie' | 'gotowe' | 'blad'; dane?: PytaniaOdpowiedz; blad?: string };

/** Pytania do pokazania; wyłączona funkcja nie pokazuje nic. */
export const pytaniaDoPokazania = (dane: PytaniaOdpowiedz | undefined): PytanieOdBiura[] => (dane?.wlaczone ? dane.pytania : []);

/**
 * Wiersz na Pulpicie; `null`: bez wiersza. Nieudany odczyt ma swój, bo brak wiersza znaczy „biuro o nic nie
 * pyta”. Bez internetu go nie ma: o tym mówi już cały Pulpit, a telefon nie wie, czy firma ma biuro.
 */
export function wierszPytan(odczyt: Odczyt | null, bezSieci = false): { rodzaj: 'pytania'; tytul: string } | { rodzaj: 'blad'; zdanie: string } | null {
  if (!odczyt) return null;
  if (!odczyt.dane) return odczyt.stan === 'blad' && !bezSieci ? { rodzaj: 'blad', zdanie: odczyt.blad ?? 'Spróbuj ponownie za chwilę.' } : null;
  const ile = pytaniaDoPokazania(odczyt.dane).length;
  return ile > 0 ? { rodzaj: 'pytania', tytul: odmiana(ile, ['pytanie od biura', 'pytania od biura', 'pytań od biura']) } : null;
}

export type PrzyciskPytania = {
  tytul: string;
  wyglad: 'glowny' | 'drugorzedny' | 'tekst';
  akcja: { rodzaj: 'odpowiedz'; id: string } | { rodzaj: 'koszt'; id: string } | { rodzaj: 'zdjecie' } | { rodzaj: 'dalej' };
};

/** Przyciski w kolejności na ekranie. Wszystkie zostają w aplikacji: odpowiedź, formularz kosztu albo zdjęcie. */
export function przyciskiPytania(p: PytanieOdBiura, mozeOdpowiadac: boolean): PrzyciskPytania[] {
  if (!mozeOdpowiadac) return [];
  const odpowiedzi = (wyglad: PrzyciskPytania['wyglad']): PrzyciskPytania[] =>
    p.odpowiedzi.filter((o) => o.id !== ID_ODPOWIEDZI.nieWiem).map((o) => ({ tytul: o.etykieta, wyglad, akcja: { rodzaj: 'odpowiedz', id: o.id } }));
  const nieWiem = p.odpowiedzi
    .filter((o) => o.id === ID_ODPOWIEDZI.nieWiem)
    .map((o): PrzyciskPytania => ({ tytul: o.etykieta, wyglad: 'tekst', akcja: { rodzaj: 'odpowiedz', id: o.id } }));

  if (p.rodzaj === 'expense.review') {
    const formularz = (tytul: string, wyglad: PrzyciskPytania['wyglad']): PrzyciskPytania[] => (p.kosztId ? [{ tytul, wyglad, akcja: { rodzaj: 'koszt', id: p.kosztId } }] : []);
    // Pusta lista odpowiedzi: koszt bez kursu waluty, nie ma czego potwierdzić.
    return p.odpowiedzi.length === 0 ? formularz('Uzupełnij kwotę w złotych', 'glowny') : [...odpowiedzi('glowny'), ...formularz('Popraw', 'drugorzedny'), ...nieWiem];
  }
  if (p.rodzaj === 'expense.missing') return [{ tytul: 'Dodaj zdjęcie', wyglad: 'glowny', akcja: { rodzaj: 'zdjecie' } }, ...odpowiedzi('drugorzedny'), ...nieWiem];
  // Równorzędne odpowiedzi: żadna nie jest podpowiedziana kolorem.
  return [...odpowiedzi('drugorzedny'), ...nieWiem];
}

/** Przelew, na który klient już odpowiedział, a biuro potrzebuje jeszcze dokumentu (Z-165). */
export type PoPrzelewie = { p: PytanieOdBiura; maRachunek: boolean };

/** `null`: po tej odpowiedzi ekran przechodzi od razu do następnego pytania. */
export function poPrzelewie(p: PytanieOdBiura, odpowiedz: string): PoPrzelewie | null {
  if (p.rodzaj !== 'payment.unknown') return null;
  if (odpowiedz !== ID_ODPOWIEDZI.mamRachunek && odpowiedz !== ID_ODPOWIEDZI.inne) return null;
  return { p, maRachunek: odpowiedz === ID_ODPOWIEDZI.mamRachunek };
}

/** Treść i przyciski po zapisanej odpowiedzi. `s` jest już po niej, więc `biezace` to następne pytanie. */
export function krokPoPrzelewie({ maRachunek }: PoPrzelewie, s: Przebieg): { tytul: string; opis: string; przyciski: PrzyciskPytania[] } {
  const zdjecie = (wyglad: PrzyciskPytania['wyglad']): PrzyciskPytania => ({ tytul: 'Dodaj zdjęcie rachunku', wyglad, akcja: { rodzaj: 'zdjecie' } });
  const dalej = (wyglad: PrzyciskPytania['wyglad']): PrzyciskPytania => ({ tytul: s.biezace === null ? 'Gotowe' : 'Następne pytanie', wyglad, akcja: { rodzaj: 'dalej' } });
  return {
    tytul: 'Odpowiedź zapisana',
    ...(maRachunek
      ? { opis: 'Biuro potrzebuje jeszcze rachunku do tego przelewu. Jeśli jest już w Wydatkach, nie dodawaj go drugi raz.', przyciski: [zdjecie('glowny'), dalej('drugorzedny')] }
      : { opis: 'Jeśli masz rachunek albo fakturę do tego przelewu, dodaj zdjęcie. Dokumentu, który jest już w Wydatkach, nie dodawaj drugi raz.', przyciski: [dalej('glowny'), zdjecie('drugorzedny')] }),
  };
}

/** Ekran końca. Po „mam rachunek” nie mówi „to wszystko”, bo telefon nie wie, czy klient dodał dokument. */
export function koniecPytan(zRachunkiem: boolean): { tytul: string; opis: string } {
  return zRachunkiem
    ? { tytul: 'Odpowiedzi zapisane', opis: 'Jeśli rachunku do przelewu nie ma jeszcze w Wydatkach, dodaj go w zakładce Koszty.' }
    : { tytul: 'Dziękujemy, to wszystko', opis: 'Twoje odpowiedzi są zapisane.' };
}

/** Co ekran robi po dotknięciu przycisku. */
export type Dotkniecia = { odpowiedz: (id: string) => void; koszt: (id: string) => void; zdjecie: () => void; dalej: () => void };

/**
 * Dotknięcia przycisków jednego ekranu. Drugie stuknięcie trafia w przycisk, który właśnie wszedł pod palec: odpowiedziałoby na
 * pytanie, którego klient nie przeczytał, otworzyło aparat albo pominęło prośbę. Dlatego po każdej zmianie treści jest przerwa:
 * po zapisie (`nowaTresc`) i po „Następne pytanie”, od którego przerwa po zapisie dawno minęła.
 */
export function utworzDotykanie(zegar: () => number = Date.now) {
  let od = -Infinity;
  const nowaTresc = () => {
    od = zegar();
  };
  return {
    nowaTresc,
    dotknij(akcja: PrzyciskPytania['akcja'], co: Dotkniecia): void {
      if (zegar() - od < PRZERWA_MS) return;
      switch (akcja.rodzaj) {
        case 'odpowiedz':
          return co.odpowiedz(akcja.id);
        case 'koszt':
          return co.koszt(akcja.id);
        case 'zdjecie':
          return co.zdjecie();
        case 'dalej':
          nowaTresc();
          return co.dalej();
      }
    },
  };
}

/** Wszyscy sprzedawcy, od których brakuje dokumentu, ze zwykłą kwotą, gdy ją znamy. */
export function wierszeSprzedawcow(p: PytanieOdBiura): { naglowek: string; wiersze: { tytul: string; podtytul?: string }[] } | null {
  if (p.sprzedawcy.length === 0) return null;
  return {
    naglowek: p.sprzedawcy.length === 1 ? 'Brakuje dokumentu' : 'Brakuje dokumentów',
    wiersze: p.sprzedawcy.map((s) => ({ tytul: s.nazwa, podtytul: s.zwykle ? `Zwykle ${kwota(s.zwykle.kwotaGr, s.zwykle.waluta)}` : undefined })),
  };
}

/** Lista bez pytania, na które serwer właśnie przyjął odpowiedź. */
export function bezPytania(dane: PytaniaOdpowiedz, id: string): PytaniaOdpowiedz {
  return { ...dane, pytania: dane.pytania.filter((p) => p.id !== id) };
}

/** Co ekran robi po wysłaniu. `ponow`: ta sama odpowiedź może się udać za drugim razem. */
export type SkutekOdpowiedzi = { rodzaj: 'zapisana' } | { rodzaj: 'nieaktualne' } | { rodzaj: 'nieudana'; zdanie: string; ponow: boolean };

/** Skąd idzie odpowiedź i co robi z listą: konto (API) albo dane przykładowe (`stan/pytania.tsx`). */
export type Wysylka = {
  zapytaj: (sciezka: string, opcje: { metoda: 'POST'; cialo: OdpowiedzNaPytanieZadanie; firmaEkranu: string | null }) => Promise<Wynik<OdpowiedzNaPytanieOdpowiedz>>;
  /** Odpowiedź zapisana: pytanie schodzi z listy. */
  usun: (id: string) => void;
  /** Lista na ekranie jest nieaktualna: wczytaj ją od nowa. */
  odNowa: () => void;
};

/** Lista pytań firmy z chwili dotknięcia: odpowiedź, która wróci po zmianie firmy, nie rusza listy nowej. */
export function listaFirmy(konto: string | undefined, firma: string | undefined): Pick<Wysylka, 'usun' | 'odNowa'> {
  if (!konto || !firma) return { usun: () => undefined, odNowa: () => undefined };
  return {
    usun: (id) => zmienOdczyt<PytaniaOdpowiedz>(konto, firma, SCIEZKA_PYTAN, (d) => bezPytania(d, id)),
    odNowa: () => oznaczNieaktualne(konto, firma, (sciezka) => sciezka === SCIEZKA_PYTAN),
  };
}

/**
 * Wysyłanie odpowiedzi jednego ekranu. Drugie dotknięcie w trakcie pierwszego nie wysyła nic i
 * oddaje `null`: blokada jest tutaj, bo stan przycisku zmienia się dopiero przy następnym rysowaniu.
 * To samo tuż po zapisie: podwójne stuknięcie nie odpowiada na pytanie, którego klient jeszcze nie przeczytał.
 * Ponowienie po zerwanym połączeniu jest bezpieczne: serwer nie zapisze odpowiedzi drugi raz (`tests/unit/mobile-api-pytania-odpowiedz.test.ts`).
 */
export function utworzWysylanie(zegar: () => number = Date.now) {
  let trwa = false;
  let zapisano = -Infinity;
  return async (z: Wysylka & { start: () => void }, p: PytanieOdBiura, odpowiedz: string, firmaEkranu: string | null): Promise<SkutekOdpowiedzi | null> => {
    if (trwa || zegar() - zapisano < PRZERWA_MS) return null;
    trwa = true;
    try {
      z.start();
      const w = await z.zapytaj(`${SCIEZKA_PYTAN}/${encodeURIComponent(p.id)}/odpowiedz`, { metoda: 'POST', cialo: { wersja: p.wersja, odpowiedz }, firmaEkranu });
      if (w.ok) {
        zapisano = zegar();
        z.usun(p.id);
        return { rodzaj: 'zapisana' };
      }
      // Serwer odpowiedział błędem: pytanie mogło w trakcie zapisu zejść z listy i wrócić. Bez sieci nie ma po co pytać.
      if (w.blad.status >= 500) z.odNowa();
      if (w.blad.rodzaj !== 'odmowa') return { rodzaj: 'nieudana', zdanie: w.blad.komunikat, ponow: true };
      z.odNowa();
      if (w.blad.kod === 'question_closed' || w.blad.kod === 'not_found') return { rodzaj: 'nieaktualne' };
      return { rodzaj: 'nieudana', zdanie: w.blad.komunikat, ponow: false };
    } finally {
      trwa = false;
    }
  };
}

/** Nieudana wysyłka: pytanie w treści, którą klient widział, i co z nią. `odpowiedz`: do ponowienia. */
export type Klopot = { p: PytanieOdBiura } & ({ rodzaj: 'nieaktualne' } | { rodzaj: 'nieudana'; zdanie: string; odpowiedz?: string });

/** Cała treść, nie sama `wersja`: poprawka kosztu jej nie zmienia, a kwota na ekranie jest już inna. */
const zmienione = (k: Klopot, p: PytanieOdBiura) => JSON.stringify(k.p) !== JSON.stringify(p);

/** Odpowiedź dla „Wyślij jeszcze raz”; bez niej, gdy pytanie się zmieniło, bo klient potwierdziłby treść, której nie widział. */
export function ponowienie(k: Klopot | undefined, p: PytanieOdBiura): string | undefined {
  return k?.rodzaj === 'nieudana' && !zmienione(k, p) ? k.odpowiedz : undefined;
}

/**
 * Zdanie o nieudanej wysyłce. Gdy na ekranie jest już inne pytanie (`biezace`), mówi o poprzednim. Po zerwanym
 * połączeniu i po 503 odpowiedź mogła się zapisać, więc nie piszemy, że się nie udało.
 */
export function zdanieKlopotu(k: Klopot, biezace: PytanieOdBiura | null): { tytul: string; opis: string } {
  const poprzednie = k.p.id !== biezace?.id;
  if (k.rodzaj === 'nieaktualne' || (biezace && !poprzednie && zmienione(k, biezace))) {
    return poprzednie
      ? { tytul: 'Poprzednie pytanie zeszło z listy', opis: 'Miało już odpowiedź albo było nieaktualne.' }
      : { tytul: 'To pytanie zmieniło się w międzyczasie', opis: 'Sprawdź je i odpowiedz jeszcze raz.' };
  }
  if (poprzednie) return { tytul: 'Nie mamy potwierdzenia poprzedniej odpowiedzi', opis: 'Jeśli się nie zapisała, pytanie wróci na listę.' };
  return { tytul: k.odpowiedz ? 'Nie wiemy, czy odpowiedź się zapisała' : 'Odpowiedź nie została przyjęta', opis: k.zdanie };
}
