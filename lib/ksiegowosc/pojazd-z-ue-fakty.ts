/**
 * Fakty o samochodzie z innego kraju UE (Z-095, reguła R-0095-v7): pytania, odpowiedzi
 * i odczyt z `pojazdy_z_ue.fakty` (00258). `null` znaczy „nie wiem” i jest odpowiedzią na każde
 * pytanie. Bez kwot: cenę do VAT-23 biuro bierze z faktury. Co z faktów wynika: `pojazd-z-ue-terminy.ts`.
 */

import { z } from 'zod';

import { KRAJE_UE_BEZ_PL } from '@/lib/expenses/pojazd-z-ue';
import { nazwaKraju } from '@/lib/invoices/kody-krajow';

const TAK_NIE = { tak: 'Tak', nie: 'Nie' } as const;

/** Pytania z listą odpowiedzi. „Nie wiem” dokłada formularz. */
export const WYBORY = {
  kraj: {
    pytanie: 'Kraj, z którego auto jedzie',
    odpowiedzi: { ...Object.fromEntries([...KRAJE_UE_BEZ_PL].map((k) => [k, nazwaKraju(k)])), inny: 'Inny kraj albo Polska' } as Record<string, string>,
  },
  doPolski: { pytanie: 'Czy auto jedzie do Polski', odpowiedzi: TAK_NIE },
  sprzedawca: {
    pytanie: 'Kto sprzedaje',
    odpowiedzi: { firma_vat: 'Firma, która rozlicza VAT', firma_zwolniona: 'Firma zwolniona z VAT', osoba_prywatna: 'Osoba prywatna' },
  },
  jednaFaktura: { pytanie: 'Czy jest jedna faktura na całą cenę', odpowiedzi: TAK_NIE },
  podatekNaFakturze: {
    pytanie: 'VAT na fakturze',
    odpowiedzi: { bez_vat: 'Bez VAT i bez marży', vat: 'Jest VAT', marza: 'Procedura marży' },
  },
  aukcja: { pytanie: 'Czy auto jest z aukcji', odpowiedzi: TAK_NIE },
  rodzaj: {
    pytanie: 'Rodzaj pojazdu',
    odpowiedzi: { osobowy: 'Samochód osobowy', ciezarowy: 'Samochód ciężarowy albo dostawczy', inny: 'Inny pojazd' },
  },
  naKlienta: { pytanie: 'Czy klient kupuje auto na siebie', odpowiedzi: TAK_NIE },
  uzywanie: {
    pytanie: 'Sposób używania',
    odpowiedzi: { firma: 'Tylko w firmie', mieszane: 'W firmie i prywatnie', prywatne: 'Tylko prywatnie' },
  },
  rozliczanieVat: {
    pytanie: 'Jak klient rozlicza VAT',
    odpowiedzi: {
      co_miesiac: 'Co miesiąc (JPK_V7M)', co_kwartal: 'Co kwartał (JPK_V7K)',
      zwolniony_113: 'Zwolniony ze względu na obrót (art. 113)', inaczej: 'Inaczej, np. inne zwolnienie',
    },
  },
  klientVatUe: {
    pytanie: 'Czy klient jest w VAT UE',
    odpowiedzi: { przed_zakupem: 'Tak, był przed zakupem', po_zakupie: 'Tak, ale dopiero po zakupie', nie: 'Nie' },
  },
  podalNumer: { pytanie: 'Czy klient podał sprzedawcy swój numer VAT UE', odpowiedzi: TAK_NIE },
  vat8LubJpk: { pytanie: 'Czy klient ma obowiązek składać VAT-8 albo JPK_V7M', odpowiedzi: TAK_NIE },
  rejestracjaWPolsce: { pytanie: 'Czy klient zarejestruje auto w Polsce', odpowiedzi: TAK_NIE },
  naSprzedaz: { pytanie: 'Czy klient chce sprzedać to auto', odpowiedzi: TAK_NIE },
} as const satisfies Record<string, { pytanie: string; odpowiedzi: Record<string, string> }>;

/** Pola do wpisania. Puste pole to „nie wiem”. `krok`: dokładność liczby. */
export const POLA = {
  odbior: { pytanie: 'Dzień odbioru', typ: 'dzien' },
  faktura: { pytanie: 'Dzień wystawienia faktury', typ: 'dzien' },
  /** Wcześniejszy z dwóch dni (art. 2 pkt 10 lit. a ustawy o VAT); w VAT-23 „data dopuszczenia do użytku”. */
  pierwszaRejestracja: { pytanie: 'Dzień pierwszej rejestracji albo pierwszego obowiązku rejestracji, ten wcześniejszy', typ: 'dzien' },
  przebieg: { pytanie: 'Przebieg w dniu odbioru (km)', typ: 'liczba', krok: 1, max: 9_999_999 },
  pojemnosc: { pytanie: 'Pojemność silnika (cm³), 0 w aucie elektrycznym', typ: 'liczba', krok: 1, max: 99_999 },
  moc: { pytanie: 'Moc silnika (kW)', typ: 'liczba', krok: 0.1, max: 9_999 },
  numerSprzedawcy: { pytanie: 'Numer VAT UE sprzedawcy', typ: 'tekst', max: 20 },
  numerKlienta: { pytanie: 'Numer VAT UE klienta', typ: 'tekst', max: 20 },
  marka: { pytanie: 'Marka', typ: 'tekst', max: 60 },
  model: { pytanie: 'Model', typ: 'tekst', max: 60 },
  vin: { pytanie: 'Numer VIN, nadwozia, podwozia albo ramy', typ: 'tekst', max: 40 },
  numerRejestracyjny: { pytanie: 'Numer rejestracyjny, jeżeli jest nadany', typ: 'tekst', max: 20 },
  rokProdukcji: { pytanie: 'Rok produkcji', typ: 'liczba', krok: 1, max: 2100 },
} as const satisfies Record<string, { pytanie: string; typ: 'dzien' } | { pytanie: string; typ: 'tekst'; max: number } | { pytanie: string; typ: 'liczba'; krok: number; max: number }>;

export type KluczWyboru = keyof typeof WYBORY;
export type KluczPola = keyof typeof POLA;
type Liczbowe = { [K in KluczPola]: (typeof POLA)[K]['typ'] extends 'liczba' ? K : never }[KluczPola];

export type FaktyPojazdu = { [K in KluczWyboru]: keyof (typeof WYBORY)[K]['odpowiedzi'] | null } & {
  [K in Exclude<KluczPola, Liczbowe>]: string | null;
} & { [K in Liczbowe]: number | null };

/** Kolejność i podział pytań w formularzu; każde jest dokładnie raz (pilnuje test). */
export const GRUPY_PYTAN: readonly { tytul: string; klucze: readonly (KluczWyboru | KluczPola)[] }[] = [
  {
    tytul: 'Zakup',
    klucze: ['kraj', 'doPolski', 'sprzedawca', 'numerSprzedawcy', 'odbior', 'faktura', 'jednaFaktura', 'podatekNaFakturze', 'aukcja'],
  },
  {
    tytul: 'Samochód',
    klucze: ['rodzaj', 'przebieg', 'pierwszaRejestracja', 'pojemnosc', 'moc', 'marka', 'model', 'rokProdukcji', 'vin', 'numerRejestracyjny'],
  },
  {
    tytul: 'Klient',
    klucze: ['naKlienta', 'uzywanie', 'rozliczanieVat', 'klientVatUe', 'numerKlienta', 'podalNumer', 'vat8LubJpk', 'rejestracjaWPolsce', 'naSprzedaz'],
  },
];

export const czyWybor = (klucz: KluczWyboru | KluczPola): klucz is KluczWyboru => klucz in WYBORY;

/** Kalendarzowy dzień z rozsądnego zakresu: „0202-01-18” to rok wpisany do połowy. */
const dzien = z.iso.date().refine((d) => d >= '1900-01-01' && d <= '2100-12-31');

const ksztalt = Object.fromEntries([
  ...Object.entries(WYBORY).map(([k, w]) => [k, z.enum(Object.keys(w.odpowiedzi) as [string, ...string[]]).nullable()]),
  ...Object.entries(POLA).map(([k, p]) => {
    if (p.typ === 'dzien') return [k, dzien.nullable()];
    if (p.typ === 'tekst') return [k, z.string().trim().min(1).max(p.max).nullable()];
    const liczba = z.number().min(0).max(p.max);
    return [k, (p.krok === 1 ? liczba.int() : liczba).nullable()];
  }),
]) as unknown as { [K in keyof FaktyPojazdu]: z.ZodType<FaktyPojazdu[K]> };

/** Wejście zapisu: komplet kluczy, bez obcych. */
export const faktySchema = z.strictObject(ksztalt);

export const KLUCZE_FAKTOW = Object.keys(ksztalt) as (keyof FaktyPojazdu)[];

/** Odczyt z bazy: brak klucza i wartość spoza listy to „nie wiem”, więc nie dają terminu. */
export function czytajFakty(surowe: unknown): FaktyPojazdu {
  const s = (surowe ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    KLUCZE_FAKTOW.map((k) => {
      const w = ksztalt[k].safeParse(s[k] ?? null);
      return [k, w.success ? w.data : null];
    }),
  ) as FaktyPojazdu;
}
