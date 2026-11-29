import { rozliczEksport, type RozliczenieVat, type WynikEksportu } from '@/lib/invoices/eksport-dowody';

/**
 * Dowody wywozu przy fakturze eksportowej (krok 2.3, PR3b; RP-EX-01, art. 41 ust. 6 do 9a ustawy o VAT,
 * Dz.U. 2026 poz. 1446). Czyste funkcje, bez bazy: ocena wiersza (decyzję liczy `rozliczEksport`),
 * etapy i treści przypomnień oraz walidacja zapisu dowodów. Baza i wyłącznik: `eksport-dowody-baza.ts`,
 * przypomnienia: `lib/jobs/runners/eksport-dowody-przypomnienia.ts`.
 *
 * Przy braku dowodów po obu terminach wynik to stawka krajowa, nigdy 0 % (ust. 7a).
 */

export const EKSPORT_DOWODY_FLAG = 'eksportDowodyEnabled' as const;

/** Rodzaje dowodów z art. 41 ust. 6 i 6c (nazwy dla klienta). */
export const RODZAJE_DOWODOW_EKSPORTU = {
  dokument_celny: 'Dokument celny potwierdzający wywóz',
  dokument_przewoznika: 'Dokument przewoźnika albo spedytora',
  potwierdzenie_operatora_pocztowego: 'Potwierdzenie operatora pocztowego',
  dokument_celny_panstwa_trzeciego: 'Dokument celny państwa spoza UE z oświadczeniem nabywcy',
} as const;

export type RodzajDowoduEksportu = keyof typeof RODZAJE_DOWODOW_EKSPORTU;

export interface WierszEksportu {
  dataDostawy: string;
  rozliczenie: RozliczenieVat;
  dataDowodow: string | null;
}

export function ocenWierszEksportu(wiersz: WierszEksportu, dzis: string): WynikEksportu {
  return rozliczEksport({
    dataDostawy: wiersz.dataDostawy,
    rozliczenie: wiersz.rozliczenie,
    dowodyOtrzymane: wiersz.dataDowodow,
    dzis,
  });
}

export type EtapPrzypomnieniaEksportu = 'czeka-7' | 'czeka-1' | 'przesuniete' | 'przesuniete-1' | 'krajowa';

function dniDo(termin: string, dzis: string): number {
  // Różnica dni kalendarzowych (daty w UTC, bez godzin letnich), całkowita.
  return (Date.parse(`${termin}T00:00:00Z`) - Date.parse(`${dzis}T00:00:00Z`)) / 86400000;
}

/**
 * Etap przypomnienia na dziś albo `null`. Klucz etapu jest stały w obrębie stanu (nie zależy od dnia),
 * więc codzienny przebieg po ominiętym dniu dogania, a ponowienie nie dubluje wpisu.
 */
export function etapPrzypomnienia(wynik: WynikEksportu, dzis: string): { etap: EtapPrzypomnieniaEksportu; terminDowodow: string } | null {
  const termin = wynik.terminDowodow;
  if (termin === null) return null;
  if (wynik.stan === 'czeka_na_dowody') {
    const dni = dniDo(termin, dzis);
    if (dni <= 1) return { etap: 'czeka-1', terminDowodow: termin };
    if (dni <= 7) return { etap: 'czeka-7', terminDowodow: termin };
    return null;
  }
  if (wynik.stan === 'przesuniete_na_nastepny_okres') {
    return { etap: dniDo(termin, dzis) <= 1 ? 'przesuniete-1' : 'przesuniete', terminDowodow: termin };
  }
  // Dowody otrzymane później to korekta (ust. 9), nie przypomnienie o brakujących dowodach.
  if (wynik.stan === 'stawka_krajowa' && wynik.korektaWOkresie === null) return { etap: 'krajowa', terminDowodow: termin };
  return null;
}

export interface WejscieTresci {
  etap: EtapPrzypomnieniaEksportu;
  numerFaktury: string | null;
  invoiceId: string;
  terminDowodow: string;
}

function dataPl(iso: string): string {
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
}

export function trescPrzypomnieniaEksportu(w: WejscieTresci): { tytul: string; tresc: string; adres: string } {
  const nazwa = w.numerFaktury ?? 'faktura eksportowa';
  const termin = dataPl(w.terminDowodow);
  const adres = `/invoices/${w.invoiceId}`;
  const dodaj = 'Dodaj dowód wywozu (dokument celny, dokument przewoźnika albo spedytora, potwierdzenie operatora pocztowego) przy fakturze.';
  switch (w.etap) {
    case 'czeka-7':
    case 'czeka-1':
      return {
        tytul: `Dowody wywozu do ${termin}: ${nazwa}`,
        tresc: `Do ${termin} potrzebne są dowody wywozu towaru, żeby faktura ${nazwa} mogła mieć stawkę 0 %. ${dodaj}`,
        adres,
      };
    case 'przesuniete':
    case 'przesuniete-1':
      return {
        tytul: `Brak dowodów wywozu: ${nazwa} przesunięta na następny okres`,
        tresc: `Bez dowodów w terminie dostawa z faktury ${nazwa} trafia do następnego okresu. Stawka 0 % jest możliwa, jeśli dowody będą najpóźniej ${termin}. ${dodaj}`,
        adres,
      };
    case 'krajowa':
      return {
        tytul: `Brak dowodów wywozu: ${nazwa} ze stawką krajową`,
        tresc: `Dowodów wywozu nie było do ${termin}, więc dostawa z faktury ${nazwa} jest opodatkowana stawką krajową. Dowody otrzymane później to korekta podatku należnego w okresie ich otrzymania. Zapytaj księgową, jak ją rozliczyć. ${dodaj}`,
        adres,
      };
  }
}

export type WynikWalidacjiDowodow = { ok: true } | { ok: false; komunikat: string };

export function walidujDowodyEksportu(w: {
  dataDostawy: string;
  rodzaj: RodzajDowoduEksportu | null;
  dataDowodow: string | null;
  dzis: string;
}): WynikWalidacjiDowodow {
  if ((w.rodzaj === null) !== (w.dataDowodow === null)) {
    return { ok: false, komunikat: 'Podaj rodzaj dowodu wywozu i datę jego otrzymania albo zostaw oba pola puste.' };
  }
  if (w.rodzaj === null || w.dataDowodow === null) return { ok: true };
  if (!Object.prototype.hasOwnProperty.call(RODZAJE_DOWODOW_EKSPORTU, w.rodzaj)) {
    return { ok: false, komunikat: 'Wybierz rodzaj dowodu wywozu z listy.' };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(w.dataDowodow) || Number.isNaN(Date.parse(`${w.dataDowodow}T00:00:00Z`))) {
    return { ok: false, komunikat: 'Data otrzymania dowodu wywozu musi być poprawną datą.' };
  }
  if (w.dataDowodow < w.dataDostawy) {
    return { ok: false, komunikat: 'Dowód wywozu nie może być z daty wcześniejszej niż dostawa. Sprawdź datę dowodu.' };
  }
  if (w.dataDowodow > w.dzis) {
    return { ok: false, komunikat: 'Data otrzymania dowodu wywozu nie może być z przyszłości.' };
  }
  return { ok: true };
}
