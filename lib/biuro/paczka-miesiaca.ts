/**
 * Paczka miesiąca biura (Z-181, migracja 00298): jak nazywają się jej pliki i wiersze jej tabel.
 * Typy ręcznie, bo `types/database.ts` powstaje z produkcji dopiero po wgraniu migracji (docs/runbooks/wgrywanie-migracji.md).
 */

import { NIEZNANY, type StanFirmy, type StanyKlientow } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

export type StanPaczki = 'czeka' | 'trwa' | 'gotowa' | 'blad';
/** `bez_dostepu`: osoba, która zleciła, straciła dostęp, zanim zadanie doszło do tej firmy. */
export type StanKlientaPaczki = 'czeka' | 'gotowy' | 'pominiety' | 'blad' | 'bez_dostepu';

export interface PlikPaczki {
  nr: number;
  klucz: string;
  nazwa: string;
  /** `null`: klucz jest zapisany, a plik jeszcze nie leży w magazynie. */
  rozmiar: number | null;
  /** Numer z listy ostatniego klienta, którego opisało zestawienie w tym pliku. */
  doLp: number;
}

/** Czego brakuje w folderze klienta; ten sam powód to jeden wpis. */
export interface BrakKlienta {
  plik: string;
  powod: string;
  liczba: number;
}

/** Wiersz `biuro_paczki`. */
export interface PaczkaRow {
  id: string;
  biuro_id: string | null;
  user_id: string | null;
  /** `RRRR-MM-01`. */
  miesiac: string;
  stan: StanPaczki;
  utworzono_o: string;
  zakonczono_o: string | null;
  wygasa_o: string | null;
  pliki: PlikPaczki[];
  blad: string | null;
  pliki_usunieto_o: string | null;
}

/** Wiersz `biuro_paczki_klienci`. */
export interface KlientPaczkiRow {
  id: string;
  paczka_id: string;
  /** `null`: firmę usunięto z bazy. */
  tenant_id: string | null;
  lp: number;
  stan: StanKlientaPaczki;
  powod: string | null;
  plik: number | null;
  dokumentow: number | null;
  braki: BrakKlienta[];
}

/** Tyle godzin gotowy plik da się pobrać; potem usuwa go `cron.document-archive-cleanup`. */
export const PACZKA_GODZIN = 24;

/**
 * Działalność wchodzi z zatwierdzonym miesiącem, którego nie trzeba zatwierdzać ponownie, a spółka z kompletem
 * dokumentów, bo jej miesiąca nikt nie zatwierdza. Czego nie udało się sprawdzić, tego w paczce nie ma.
 */
export function wchodziDoPaczki(rodzaj: BiuroStanMiesiacaRow['rodzaj'], stan: StanFirmy): boolean {
  if (stan.etapy === null) return false;
  return rodzaj === 'spolka' ? stan.komplet === true : stan.etapy.zatwierdzenie === 'zrobione';
}

/** Argument `biuro_zlec_paczke`: w kolejności listy, `powod` null przy kliencie, który wchodzi. */
export interface KlientDoZlecenia {
  tenant_id: string;
  powod: string | null;
}

/** `zdanie`: to samo, które lista pokazuje w „Czego brakuje” (`czegoBrakuje`), więc powód pominięcia jest taki jak na liście. */
export function klienciPaczki(
  wiersze: readonly BiuroStanMiesiacaRow[],
  stany: StanyKlientow,
  zdanie: (w: BiuroStanMiesiacaRow, s: StanFirmy) => string,
): KlientDoZlecenia[] {
  return wiersze.map((w) => {
    const stan = stany[w.tenant_id] ?? NIEZNANY;
    return { tenant_id: w.tenant_id, powod: wchodziDoPaczki(w.rodzaj, stan) ? null : zdanie(w, stan) };
  });
}

export const nazwaPliku = (miesiac: string, nr: number): string => `Paczka_${miesiac}${nr === 1 ? '' : `_${nr}`}.zip`;

/** Katalog biura, a nie firmy; tego samego wzoru pilnuje `isOfficePackageFileKey`. */
export const kluczPliku = (biuroId: string, paczkaId: string, nazwa: string): string => `biura/${biuroId}/paczki/${paczkaId}/${nazwa}`;
