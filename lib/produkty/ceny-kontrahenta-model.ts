import { z } from 'zod';

import { parseProductPrice } from '@/lib/produkty/model';

/**
 * Ceny produktów dla konkretnego kontrahenta (plan kompletnej aplikacji, krok 2.6;
 * migracja 00227). Część wspólna dla serwera i przeglądarki: nazwa wyłącznika,
 * schemat ceny i komunikaty. Odczyt wyłącznika i bazy: `ceny-kontrahenta.ts`.
 */

/** Flaga w `global_feature_flags`. WŁĄCZNIK: brak wiersza, `false` albo błąd odczytu = wyłączone. */
export const CONTRACTOR_PRICES_FLAG = 'contractorPricesEnabled' as const;

export const CONTRACTOR_PRICES_OFF =
  'Ceny dla kontrahentów nie są jeszcze dostępne w FaktWay, więc ceny nie zapisaliśmy. Cenę wpiszesz wprost w pozycji faktury.';
export const CONTRACTOR_PRICES_UNKNOWN =
  'Nie udało się sprawdzić, czy ceny dla kontrahentów są dostępne, więc ceny nie zapisaliśmy. Spróbuj ponownie za chwilę.';
export const CONTRACTOR_PRICE_NOT_FOUND =
  'Nie znaleziono produktu albo kontrahenta w tej firmie. Mógł go usunąć ktoś inny albo w innej karcie wybrano inną firmę. Odśwież katalog produktów i spróbuj jeszcze raz.';

const NET_ERROR = 'Podaj cenę netto, na przykład 1250,00 (najwyżej dwa miejsca po przecinku, bez minusa).';
const GROSS_ERROR = 'Podaj cenę brutto, na przykład 1537,50 (najwyżej dwa miejsca po przecinku, bez minusa).';
export const CONTRACTOR_PRICE_EMPTY = 'Podaj cenę netto albo brutto dla tego kontrahenta.';

function priceField(message: string) {
  return z
    .union([z.number(), z.string(), z.null()])
    .optional()
    .transform((raw, ctx) => {
      if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return null;
      const value = parseProductPrice(raw);
      if (value === null) {
        ctx.addIssue({ code: 'custom', message });
        return z.NEVER;
      }
      return value;
    });
}

/** Cena netto, brutto albo obie; co najmniej jedna. */
export const contractorPriceSchema = z
  .object({ priceNet: priceField(NET_ERROR), priceGross: priceField(GROSS_ERROR) })
  .refine((d) => d.priceNet !== null || d.priceGross !== null, { message: CONTRACTOR_PRICE_EMPTY });

export type ContractorPriceInput = z.input<typeof contractorPriceSchema>;

/** Wiersz listy cen produktu: kto i za ile. */
export interface ContractorPriceItem {
  contractorId: string;
  contractorName: string;
  contractorNip: string;
  priceNet: number | null;
  priceGross: number | null;
}
