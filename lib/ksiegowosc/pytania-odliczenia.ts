/**
 * Pytania o miesiąc odliczenia VAT z kosztu z KSeF (Z-078, reguły R-0069-v4, R-0071-v4 i R-0087-v4): treść pytania,
 * pola dla telefonu, odczyt odpowiedzi, brak i uwagi. Miesiąc wybiera `okresOdliczenia` w `lib/exports/okres-vat.ts`,
 * dane czyta `lib/exports/odliczenie-dane.ts`. Same funkcje czyste. Ekranu i zapisu odpowiedzi jeszcze nie ma: to część 2
 * Z-078, odłożona, więc żadne zdanie nie kieruje klienta do pytania.
 *
 * Odpowiedzi leżą w `odpowiedzi_ksiegowe` (00260) przy koszcie, więc treść nie ma nazwy sprzedawcy.
 */

import { z } from 'zod';

import type { PytanieTelefonu } from '@/lib/api/mobile/kontrakt-ksiegi';
import { monthLabel } from '@/lib/expenses/month';
import { dniOdpowiedzi, dzienDozwolony, type OkresOdliczenia, type OtrzymanieFaktury, type PytanieOOdliczenie } from '@/lib/exports/okres-vat';
import { formatIsoDatePl } from '@/lib/format/iso-date';

export const RODZAJE_ODLICZENIA = { otrzymanie: 'odliczenie_otrzymanie', wplyw: 'odliczenie_wplyw' } as const satisfies Record<PytanieOOdliczenie, string>;
export type RodzajOdliczenia = (typeof RODZAJE_ODLICZENIA)[PytanieOOdliczenie];

export const pytanieRodzaju = (rodzaj: string): PytanieOOdliczenie | null =>
  rodzaj === RODZAJE_ODLICZENIA.otrzymanie ? 'otrzymanie' : rodzaj === RODZAJE_ODLICZENIA.wplyw ? 'wplyw' : null;

/** Koszt z KSeF w treści pytania, braku i uwagi. */
export interface KosztWTresci {
  id: string;
  numer: string;
  wystawienie: string;
  dzienNumeru: string | null;
  zaplacono: string | null;
}

export type OdpowiedzOdliczenia = { otrzymanie: 'ksef' } | { otrzymanie: 'wczesniej'; dzien: string } | { wplyw: string };

export interface PytanieOdliczenia {
  pytanie: PytanieOOdliczenie;
  koszt: KosztWTresci;
  odpowiedz: OdpowiedzOdliczenia | null;
  /** Miesiące, przy których pytanie stoi, także po odpowiedzi, żeby dało się ją zmienić. */
  miesiace: string[];
}

const dzienSchema = z.iso.date('Brak dnia.');
const SCHEMATY = {
  otrzymanie: z.discriminatedUnion('otrzymanie', [
    z.object({ otrzymanie: z.literal('ksef') }).strict(),
    z.object({ otrzymanie: z.literal('wczesniej'), dzien: dzienSchema }).strict(),
  ]),
  wplyw: z.object({ wplyw: dzienSchema }).strict(),
} as const;

/** Odpowiedź z bazy albo z telefonu; dzień musi mieścić się w `dniOdpowiedzi`, inaczej to nie odpowiedź. */
export function odczytajOdpowiedzOdliczenia(
  pytanie: PytanieOOdliczenie,
  koszt: Pick<KosztWTresci, 'wystawienie' | 'dzienNumeru' | 'zaplacono'>,
  odpowiedz: unknown,
): { ok: true; odpowiedz: OdpowiedzOdliczenia } | { ok: false; komunikat: string; pole?: string } {
  const wynik = SCHEMATY[pytanie].safeParse(odpowiedz);
  if (!wynik.success) {
    const blad = wynik.error.issues[0];
    const pole = blad?.path.join('.') || pytanie;
    return { ok: false, komunikat: pole === 'dzien' || pole === 'wplyw' ? 'Brak dnia.' : 'Takiej odpowiedzi nie ma na liście.', pole };
  }
  const o: OdpowiedzOdliczenia = wynik.data;
  const [pole, dzien] = 'wplyw' in o ? ['wplyw', o.wplyw] : o.otrzymanie === 'wczesniej' ? ['dzien', o.dzien] : ['', null];
  const dni = dniOdpowiedzi(koszt, pytanie);
  if (dzien !== null && (!dni || !dzienDozwolony(koszt, pytanie, dzien))) {
    return { ok: false, komunikat: dni ? `Ten dzień mieści się między ${formatIsoDatePl(dni.od)} a ${formatIsoDatePl(dni.doDnia)}.` : 'Takiej odpowiedzi nie ma na liście.', pole };
  }
  return { ok: true, odpowiedz: o };
}

/** Odpowiedź w postaci, której potrzebuje `okresOdliczenia`. */
export const otrzymanieZOdpowiedzi = (o: OdpowiedzOdliczenia | null | undefined): OtrzymanieFaktury | null =>
  !o || !('otrzymanie' in o) ? null : o.otrzymanie === 'ksef' ? 'ksef' : { dzien: o.dzien };
export const wplywZOdpowiedzi = (o: OdpowiedzOdliczenia | null | undefined): string | null => (o && 'wplyw' in o ? o.wplyw : null);

// ─── Brak i uwagi ────────────────────────────────────────────────────────────

const faktura = (k: KosztWTresci) => `Faktura kosztowa ${k.numer} z ${formatIsoDatePl(k.wystawienie)}`;
const NIE_LICZYMY = 'więc kwot VAT i pliku JPK_V7M za ten miesiąc nie ma, żeby odliczenie nie trafiło do złego miesiąca.';

const POWODY_PYTAN: Record<PytanieOOdliczenie, (k: KosztWTresci) => string> = {
  otrzymanie: (k) => `ma numer KSeF dopiero z ${formatIsoDatePl(k.dzienNumeru!)}, a nie wiadomo, czy sprzedawca dał samą fakturę wcześniej poza KSeF`,
  wplyw: (k) =>
    `jest rozliczana metodą kasową (P_16), a przelew z ${formatIsoDatePl(k.zaplacono!)} mógł dojść do sprzedawcy dopiero w następnym miesiącu`,
};

/** Zdanie braku przy koszcie, którego miesiąca odliczenia nie wiadomo. `zBiurem`: pytania nie ma, miesiąc ustala biuro. */
export function brakOdliczenia(k: KosztWTresci, o: Extract<OkresOdliczenia, { stan: 'brak' }>, zBiurem: boolean): string {
  switch (o.powod) {
    case 'pytanie':
      return (
        `${faktura(k)} ${o.pytania.map((p) => POWODY_PYTAN[p](k)).join(' i ')}, ${NIE_LICZYMY} ` +
        (zBiurem
          ? 'Miesiąc odliczenia ustala biuro rachunkowe, które prowadzi firmę.'
          : // Gdy pytanie dostanie swoje miejsce w aplikacji (część 2 Z-078), to zdanie ma do niego kierować.
            'Miesiąc odliczenia ustala księgowa, a VAT rozlicza się wtedy poza FaktWay.')
      );
    case 'metoda_nieznana':
      return (
        `${faktura(k)} nie ma odczytanego oryginału z KSeF, więc nie wiadomo, czy sprzedawca rozlicza VAT metodą kasową (P_16), ${NIE_LICZYMY} ` +
        'FaktWay co dzień próbuje odczytać takie faktury sam. Gdy to zdanie nie zniknie do następnego dnia, sprawdzimy fakturę po zgłoszeniu w Pomocy.'
      );
    case 'dzien_numeru':
      return `${faktura(k)} nie ma pewnego dnia nadania numeru KSeF, ${NIE_LICZYMY} Sprawdzimy to po zgłoszeniu w Pomocy.`;
    case 'korekta_kasowa':
      return (
        `${faktura(k)} jest korektą zmniejszającą od sprzedawcy z metodą kasową (P_16). Miesiąc zmniejszenia zależy od tego, kiedy odliczono VAT ` +
        `z poprawianej faktury, ${NIE_LICZYMY} Miesiąc ustala księgowa, a VAT rozlicza się wtedy poza FaktWay.`
      );
  }
}

/** Brak przy zapłaconej fakturze metody kasowej, do której wcześniej przyszła korekta zmniejszająca (art. 86 ust. 19a zdanie drugie). */
export const brakFakturyZKorekta = (k: KosztWTresci, korekta: string): string =>
  `${faktura(k)} jest rozliczana metodą kasową (P_16), a przed odliczeniem VAT z niej przyszła korekta zmniejszająca ${korekta} od tego sprzedawcy, ` +
  'więc kwot VAT i pliku JPK_V7M za ten miesiąc nie ma, żeby odliczenie nie wyszło za wysokie. Kwotę ustala księgowa, a VAT rozlicza się wtedy poza FaktWay.';

/** Zdanie obok kwoty: VAT z tej faktury jest w innym miesiącu albo jeszcze w żadnym. `null`: nie ma o czym mówić. */
export function uwagaOdliczenia(k: KosztWTresci, o: OkresOdliczenia, { otrzymanie, zmniejsza }: { otrzymanie: OtrzymanieFaktury | null; zmniejsza: boolean }): string | null {
  if (o.stan === 'bez_zaplaty') {
    return (
      `${faktura(k)} jest rozliczana metodą kasową (P_16), a w Kosztach nie ma dnia zapłaty, więc VAT z niej nie jest jeszcze odliczony. ` +
      'Wejdzie do miesiąca, w którym sprzedawca dostał pieniądze.'
    );
  }
  if (o.stan !== 'miesiac' || !o.wymagaKorekty || !otrzymanie || otrzymanie === 'ksef') return null;
  return (
    `${faktura(k)} dotarła poza KSeF ${formatIsoDatePl(otrzymanie.dzien)}, więc VAT z niej należy do rozliczenia za ${monthLabel(o.miesiac)}, a nie za miesiąc numeru KSeF. ` +
    `Gdy deklaracja za ten miesiąc jest już złożona, ${zmniejsza ? 'zmniejszenie odliczenia' : 'odliczenie'} wymaga korekty tej deklaracji.`
  );
}

// ─── Pytanie dla telefonu ────────────────────────────────────────────────────

const OPCJE_OTRZYMANIA = [
  { wartosc: 'ksef', nazwa: 'Nie, albo był to tylko wydruk lub podgląd' },
  { wartosc: 'wczesniej', nazwa: 'Tak, sama faktura była wcześniej poza KSeF' },
];

function trescPytania({ pytanie, koszt: k }: PytanieOdliczenia): Pick<PytanieTelefonu, 'tresc' | 'pola'> {
  if (pytanie === 'wplyw') {
    return {
      tresc:
        `Sprzedawca rozlicza VAT metodą kasową, więc VAT odlicza się w miesiącu, w którym dostał pieniądze. Przelew z ${formatIsoDatePl(k.zaplacono!)} ` +
        'mógł dojść w tym samym dniu albo w następnym miesiącu. Którego dnia pieniądze wpłynęły na konto sprzedawcy?',
      pola: [{ klucz: 'wplyw', rodzaj: 'dzien', etykieta: 'Dzień wpływu' }],
    };
  }
  return {
    tresc:
      `Numer KSeF tej faktury jest dopiero z ${formatIsoDatePl(k.dzienNumeru!)}. Czy sprzedawca dał samą fakturę wcześniej poza KSeF, na przykład w czasie awarii KSeF? ` +
      'Wydruk, podgląd i faktura z trybu offline, która czekała na numer, to odpowiedź „Nie”. Od tego zależy miesiąc odliczenia VAT.',
    pola: [
      { klucz: 'otrzymanie', rodzaj: 'wybor', etykieta: 'Wcześniejsza faktura', opcje: OPCJE_OTRZYMANIA },
      { klucz: 'dzien', rodzaj: 'dzien', etykieta: 'Dzień otrzymania', gdy: { klucz: 'otrzymanie', wartosc: 'wczesniej' } },
    ],
  };
}

export function pytanieOdliczeniaDlaTelefonu(p: PytanieOdliczenia): PytanieTelefonu {
  const o = p.odpowiedz;
  return {
    rodzaj: RODZAJE_ODLICZENIA[p.pytanie],
    dotyczy: 'koszt',
    dotyczyId: p.koszt.id,
    tytul: `Koszt ${p.koszt.numer} z ${formatIsoDatePl(p.koszt.wystawienie)}`,
    ...trescPytania(p),
    odpowiedz: o ? ({ ...o } as Record<string, string>) : null,
    odpowiedzTekst: !o
      ? null
      : 'wplyw' in o
        ? `Pieniądze wpłynęły ${formatIsoDatePl(o.wplyw)}`
        : o.otrzymanie === 'ksef'
          ? OPCJE_OTRZYMANIA[0]!.nazwa
          : `Otrzymana poza KSeF ${formatIsoDatePl(o.dzien)}`,
  };
}
