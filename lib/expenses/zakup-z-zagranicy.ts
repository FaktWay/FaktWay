/**
 * Zakup bez VAT na dokumencie od firmy z zagranicy (Z-101).
 *
 * VAT od takiego zakupu nalicza kupujący (art. 17 ust. 1 pkt 3-5 ustawy o VAT): reklamy,
 * program w abonamencie, towar z innego kraju UE. Tu jest samo rozpoznanie i odpowiedź
 * przy koszcie; odmowa kwot VAT i pliku JPK_V7M przychodzi w następnym PR (Z-101).
 * Dokument z obcym VAT (hotel, paliwo) tu nie należy.
 *
 * Bez zależności serwerowych: rozpoznania używa też formularz kosztu.
 */

import type { StanPrzyKoszcie } from '@/lib/expenses/pojazd-z-ue';
import { validateNipChecksum } from '@/lib/xml/invoice-calculator';

/** Odpowiedź na pytanie przy koszcie, w `expenses.ocr_extracted_data`. Pole opcjonalne. */
export const POLE_ODPOWIEDZI = 'zakup_z_zagranicy';
/** `obcy_vat`: sprzedawca spoza Polski, ale na dokumencie jest VAT innego kraju, więc kupujący niczego nie nalicza. */
export const ODPOWIEDZI = ['tak', 'obcy_vat', 'nie'] as const;
export type Odpowiedz = (typeof ODPOWIEDZI)[number];

export interface KosztDoRozpoznania {
  source: string | null;
  ksef_invoice_id: string | null;
  seller_nip: string | null;
  vat_amount: number | string | null;
  vat_rate: string | null;
  ocr_extracted_data: unknown;
}

/** `zakup`: wiadomo, że z zagranicy. `pytanie`: kraju nie widać, a dokument na to wygląda. */
export type Rozpoznanie = 'zakup' | 'pytanie' | null;

function odczytKosztu(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): Record<string, unknown> {
  const o = k.ocr_extracted_data;
  return typeof o === 'object' && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
}

/** Kraj z odczytu zdjęcia (`seller_country`, Z-093): kod ISO albo null, gdy go nie widać. */
function krajZOdczytu(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): string | null {
  const kraj = odczytKosztu(k).seller_country;
  return typeof kraj === 'string' && /^[A-Z]{2}$/.test(kraj) ? kraj : null;
}

export function odpowiedzOSprzedawcy(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): Odpowiedz | null {
  return ODPOWIEDZI.find((o) => o === odczytKosztu(k)[POLE_ODPOWIEDZI]) ?? null;
}

/** VAT z dokumentu, a nie z formularza: wpisany ręką VAT nie zdejmuje odmowy, a wyzerowany obcy VAT jej nie włącza. */
function bezVatNaDokumencie(k: KosztDoRozpoznania): boolean {
  const zOdczytu = odczytKosztu(k).vat_amount;
  return (typeof zOdczytu === 'number' ? zOdczytu : Number(k.vat_amount ?? 0)) === 0;
}

function wObcejWalucie(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): boolean {
  const waluta = odczytKosztu(k).currency;
  return typeof waluta === 'string' && waluta.trim() !== '' && waluta.trim().toUpperCase() !== 'PLN';
}

const zKsef = (k: KosztDoRozpoznania) => k.source === 'ksef_inbox' || k.ksef_invoice_id !== null;
const polskiNip = (k: KosztDoRozpoznania) => validateNipChecksum((k.seller_nip ?? '').replace(/^PL/i, '').replace(/[\s-]/g, ''));

/**
 * Kolejność: odpowiedź klienta, kraj z odczytu, polski NIP, a na końcu wygląd dokumentu
 * (obca waluta albo stawka „oo” lub „np”). Zagraniczny kraj wygrywa z NIP-em: firma z innego
 * kraju może mieć polski NIP, a VAT od jej usługi i tak nalicza kupujący.
 */
export function rozpoznajZakupZZagranicy(k: KosztDoRozpoznania): Rozpoznanie {
  if (zKsef(k)) return null;
  const odpowiedz = odpowiedzOSprzedawcy(k);
  if (odpowiedz !== null) return odpowiedz === 'tak' ? 'zakup' : null;
  if (!bezVatNaDokumencie(k)) return null;
  const kraj = krajZOdczytu(k);
  if (kraj !== null) return kraj === 'PL' ? null : 'zakup';
  if (polskiNip(k)) return null;
  const stawka = k.vat_rate ?? odczytKosztu(k).vat_rate;
  return wObcejWalucie(k) || stawka === 'oo' || stawka === 'np' ? 'pytanie' : null;
}

/**
 * Czy formularz pokazuje pole „Sprzedawca spoza Polski”: zawsze, gdy odczyt mógł się pomylić w którąkolwiek stronę.
 * Poza kosztem rozpoznanym i z odpowiedzią to obcy kraj albo waluta (także z VAT, który odczyt widział) i koszt bez VAT
 * i bez polskiego NIP (np. reklamy wpisane ręcznie albo kraj kupującego wzięty za kraj sprzedawcy).
 */
export function czyPytacOSprzedawce(k: KosztDoRozpoznania): boolean {
  if (zKsef(k)) return false;
  const kraj = krajZOdczytu(k);
  return odpowiedzOSprzedawcy(k) !== null || (kraj !== null && kraj !== 'PL') || wObcejWalucie(k) || (bezVatNaDokumencie(k) && !polskiNip(k));
}

/** Dzień usługi albo dostawy z dokumentu (`service_date`, `lib/ocr/schema.ts`) albo poprawiony przy koszcie; null, gdy go nie ma. */
export function dzienUslugi(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): string | null {
  const dzien = odczytKosztu(k).service_date;
  return typeof dzien === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dzien) ? dzien : null;
}

/**
 * Kto widzi pole przy koszcie i kto może je zapisać (`reviewExpense`). `mozeZamknac` to właściciel, administrator albo
 * księgowa, a w firmie z biurem tylko pracownik biura. Klient takiej firmy pytania nie dostaje, bo jej VAT liczy program
 * biura; pracownik biura pole ma, bo inaczej źle odczytany kraj zabierałby kwoty VAT bez wyjścia. Samochód z UE ma swoją kartę.
 */
export function czyPokazacPoleSprzedawcy(pojazd: StanPrzyKoszcie | 'blad' | null): boolean {
  return pojazd !== null && pojazd !== 'blad' && pojazd.stan === 'zwykly' && pojazd.mozeZamknac;
}
