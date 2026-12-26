/**
 * Pole „VAT do odliczenia” przy koszcie (Z-156): kwota, którą program proponuje, i zakres, w jakim człowiek może ją zmienić.
 * Te same funkcje woła formularz i serwer (`lib/expenses/{review,manual-expense}.ts`). Moduł bez zależności serwerowych.
 */
import { deductibleAfterVatChange } from '@/lib/categorization/vat-deduction';
import { formatPlMoney } from '@/lib/format/pl';
import { roundToCents } from '@/lib/xml/invoice-calculator';

export const ZDANIE_OBCA_WALUTA = 'Jest 0,00 zł, bo VAT z dokumentu w obcej walucie nie odlicza się sam; kwotę w złotych wpisuje się po sprawdzeniu dokumentu.';

/** Komunikat przy polu albo `null`. Kwota ma znak VAT z dokumentu (korekta na minus) i nie jest od niego większa. */
export function bladOdliczenia(kwota: unknown, vat: number): string | null {
  if (typeof kwota !== 'number' || !Number.isFinite(kwota)) return 'Podaj VAT do odliczenia liczbą.';
  if (roundToCents(kwota) !== kwota) return 'VAT do odliczenia ma najwyżej dwa miejsca po przecinku.';
  if (kwota === 0) return null;
  if (vat < 0) return kwota > 0 || kwota < vat ? `Przy korekcie na minus VAT do odliczenia to kwota od ${formatPlMoney(vat)} zł do 0,00 zł.` : null;
  return kwota < 0 || kwota > vat ? `VAT do odliczenia to kwota od 0,00 zł do ${formatPlMoney(vat)} zł, czyli do kwoty VAT z dokumentu.` : null;
}

/** Odliczenie po zmianie samej kwoty VAT: ta sama proporcja co przed zmianą. Dokument w obcej walucie zostaje przy 0,00 zł. */
export function odliczeniePoZmianieVat(przed: { vat: number; deductible: number }, vat: number, obcaWaluta: boolean): number {
  if (vat === przed.vat) return przed.deductible;
  return obcaWaluta ? 0 : deductibleAfterVatChange(przed, vat);
}
