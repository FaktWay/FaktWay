import type { WynikWliczeniaCsv } from '@/lib/import/outside-ksef-csv-zapis';

/**
 * Teksty ekranu importu CSV z opcją „wlicz do ksiąg” (krok 1.6, część 2b, PR E;
 * D25c). Funkcje czyste, żeby liczby i odmiana były w testach, nie tylko w UI.
 */

export const CSV_ZRODLA = [
  { value: 'fakturownia', label: 'Fakturownia' },
  { value: 'infakt', label: 'inFakt' },
  { value: 'wfirma', label: 'wFirma' },
  { value: 'ifirma', label: 'iFirma' },
] as const;

export const CSV_TYTUL = 'Wlicz do ksiąg faktury z pliku CSV';

export const CSV_OPIS =
  'Wgraj plik wyeksportowany z Fakturowni, inFaktu, wFirmy albo iFirmy z fakturami wystawionymi w 2026 r. poza KSeF. ' +
  'Najpierw pokażemy podgląd, nic nie zapisując. Do ksiąg wejdą tylko faktury, których kwoty zgadzają się ze stawką VAT; ' +
  'pozostałe zostają poza księgami z powodem (dopisz je ręcznie albo ujmij poza FaktWay). Plik do 1 MB.';

function forma(n: number): 'jedna' | 'kilka' | 'wiele' {
  if (n === 1) return 'jedna';
  const m10 = n % 10;
  const m100 = n % 100;
  return m10 >= 2 && m10 <= 4 && !(m100 >= 12 && m100 <= 14) ? 'kilka' : 'wiele';
}

/** „1 fakturę”, „2 faktury”, „5 faktur” (biernik, po „wliczono”). */
function fakturBiernik(n: number): string {
  const f = forma(n);
  return f === 'jedna' ? '1 fakturę' : f === 'kilka' ? `${n} faktury` : `${n} faktur`;
}

export function opisWynikuCsv(w: WynikWliczeniaCsv): { naglowek: string; linie: string[] } {
  const f = forma(w.wliczone);
  const naglowek = w.zapisano
    ? `Wliczono do ksiąg ${fakturBiernik(w.wliczone)}. Poza księgami zostało ${w.odrzucone.length}.`
    : `${w.wliczone} ${f === 'jedna' ? 'faktura wejdzie' : f === 'kilka' ? 'faktury wejdą' : 'faktur wejdzie'} do ksiąg po potwierdzeniu. Nic jeszcze nie zapisano.`;
  const linie = [...w.odrzucone.map((o) => `${o.numer}: ${o.powod}`), ...w.ostrzezeniaPliku];
  return { naglowek, linie };
}
