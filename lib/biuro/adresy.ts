/**
 * Adresy ekranów klienta biura i filtry listy klientów w adresie (Z-173). Filtry idą z listy przez stronę klienta
 * i z powrotem jako osobne, sprawdzone wartości, a ścieżkę zawsze układa ten plik: parametrem nie da się nikogo
 * wysłać poza listę klientów. Importują go też komponenty przeglądarki.
 */

import { PARAMETR_MIESIACA, PARAMETR_POWROTU, type StanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

export type Rodzaj = BiuroStanMiesiacaRow['rodzaj'];
export interface Opcja<T extends string> {
  value: T;
  label: string;
}

export const RODZAJE: readonly Opcja<Rodzaj>[] = [
  { value: 'dzialalnosc', label: 'Działalności' },
  { value: 'spolka', label: 'Spółki' },
];
export const STANY: readonly Opcja<StanKlienta>[] = [
  { value: 'do_decyzji', label: 'Do decyzji' },
  { value: 'do_ponownego', label: 'Do ponownego zatwierdzenia' },
  { value: 'czeka', label: 'Czeka na klienta' },
  { value: 'brak_dokumentow', label: 'Brak dokumentów' },
  { value: 'gotowy', label: 'Gotowy' },
  { value: 'do_wyslania', label: 'Do wysłania' },
  { value: 'zatwierdzony', label: 'Zatwierdzony' },
  { value: 'trwa', label: 'Miesiąc trwa' },
  { value: 'nieznany', label: 'Bez sprawdzonego stanu' },
];

/** Czyich klientów pokazują „Dziś” i „Klienci” (Z-180): swoich i tych bez osoby prowadzącej albo wszystkich. */
export type Widok = 'moi' | 'wszyscy';
export const PARAMETR_WIDOKU = 'widok';
export const WIDOKI: readonly Opcja<Widok>[] = [
  { value: 'moi', label: 'Moi' },
  { value: 'wszyscy', label: 'Wszyscy' },
];

/** Wartość filtra z adresu; nieznana albo powtórzona to brak filtra. */
export function filtrZAdresu<T extends string>(opcje: readonly Opcja<T>[], raw: string | string[] | null | undefined): T | null {
  return opcje.find((o) => o.value === raw)?.value ?? null;
}

/** Parametry adresu strony; pole powtórzone w adresie jest tablicą. */
export type ParametryAdresu = Readonly<Record<string, string | string[] | undefined>>;

/** Filtry listy jako koniec adresu, np. `&stan=gotowy&rodzaj=dzialalnosc`; bez filtrów pusty tekst. */
export function filtryDoAdresu({ stan, rodzaj, szukaj, widok }: { stan?: StanKlienta | null; rodzaj?: Rodzaj | null; szukaj?: string; widok?: Widok | null }): string {
  const p = new URLSearchParams();
  if (stan) p.set('stan', stan);
  if (rodzaj) p.set('rodzaj', rodzaj);
  if (szukaj?.trim()) p.set('szukaj', szukaj);
  if (widok) p.set(PARAMETR_WIDOKU, widok);
  const tekst = p.toString();
  return tekst ? `&${tekst}` : '';
}

/** Filtry, z którymi opuszczono listę klientów. Z adresu bierze tylko cztery znane pola, resztę pomija. */
export const filtryZAdresu = (p: ParametryAdresu): string =>
  filtryDoAdresu({
    stan: filtrZAdresu(STANY, p.stan),
    rodzaj: filtrZAdresu(RODZAJE, p.rodzaj),
    szukaj: typeof p.szukaj === 'string' ? p.szukaj : undefined,
    widok: filtrZAdresu(WIDOKI, p[PARAMETR_WIDOKU]),
  });

/** To samo z adresu otwartego w przeglądarce (pasek biura). */
export const filtryZPrzegladarki = (p: Pick<URLSearchParams, 'keys' | 'getAll'>): string =>
  filtryZAdresu(Object.fromEntries([...new Set(p.keys())].map((k) => [k, p.getAll(k).length > 1 ? p.getAll(k) : p.getAll(k)[0]])));

const zMiesiacem = (sciezka: string, miesiac: string, reszta: string) => `${sciezka}?${PARAMETR_MIESIACA}=${miesiac}${reszta}`;

export const adresListy = (miesiac: string, filtry = ''): string => zMiesiacem('/biuro/klienci', miesiac, filtry);
export const adresKlienta = (tenantId: string, miesiac: string, filtry = ''): string => zMiesiacem(`/biuro/klient/${tenantId}`, miesiac, filtry);
export const adresKontroliJpk = (tenantId: string, miesiac: string, filtry = ''): string => zMiesiacem(`/biuro/klient/${tenantId}/kontrola-jpk`, miesiac, filtry);

/** Firma, od której idzie szukanie następnego gotowego klienta. */
export const PARAMETR_PO = 'po';
/** Strona, która dopiero po kliknięciu szuka następnej gotowej działalności i do niej przenosi. */
export const adresNastepnego = (po: string, miesiac: string, filtry = ''): string => zMiesiacem('/biuro/klient/nastepny', miesiac, `&${PARAMETR_PO}=${encodeURIComponent(po)}${filtry}`);
/** Działalności, które można zatwierdzić. */
export const adresGotowych = (miesiac: string, widok: Widok | null = null): string => adresListy(miesiac, filtryDoAdresu({ stan: 'gotowy', rodzaj: 'dzialalnosc', widok }));

/**
 * Adres dokumentu otwieranego z „Miesiąca klienta”: `miesiac` i filtry mówią, dokąd wrócić (`lib/biuro/powrot.ts`, Z-177).
 * Ewidencja i Wydatki mają w adresie własny miesiąc, więc miesiąc powrotu niosą osobno.
 */
export const adresZPowrotem = (link: string, miesiac: string, filtry = ''): string =>
  link.includes('?') ? `${link}&${PARAMETR_POWROTU}=${miesiac}${filtry}` : zMiesiacem(link, miesiac, filtry);
