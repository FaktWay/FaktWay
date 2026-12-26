/**
 * VAT do odliczenia przy koszcie (Z-156): kwota, którą program wpisuje sam. Moduł bez zależności serwerowych.
 */
import { uslugaBezOdliczenia, type DokumentDoRozpoznania } from '@/lib/categorization/bez-odliczenia-vat';
import { deductibleAfterVatChange } from '@/lib/categorization/vat-deduction';

/** Nowy koszt czynnego podatnika z dokumentu, który daje odliczenie: cały VAT albo 0,00 zł od noclegu i gastronomii. */
export const odliczenieNowegoKosztu = (vat: number, dokument: DokumentDoRozpoznania): number => (uslugaBezOdliczenia(dokument) !== null ? 0 : vat);

/**
 * Odliczenie po zmianie samej kwoty VAT: ta sama proporcja co przed zmianą. Dokument w obcej walucie zostaje przy 0,00 zł,
 * a z VAT 0,00 zł proporcji nie widać, więc rozstrzyga rozpoznanie: przy noclegu i gastronomii dalej 0,00 zł.
 */
export function odliczeniePoZmianieVat(
  przed: { vat: number; deductible: number },
  vat: number,
  { obcaWaluta, dokument }: { obcaWaluta: boolean; dokument: DokumentDoRozpoznania },
): number {
  if (vat === przed.vat) return przed.deductible;
  if (obcaWaluta) return 0;
  return przed.vat === 0 ? odliczenieNowegoKosztu(vat, dokument) : deductibleAfterVatChange(przed, vat);
}

/** Nazwy pozycji z odczytu zdjęcia (`ocr_extracted_data.line_items`); koszt z KSeF i ręczny ich tam nie ma. */
export function pozycjeZOdczytu(odczyt: unknown): string[] {
  const wiersze = odczyt && typeof odczyt === 'object' && !Array.isArray(odczyt) ? (odczyt as { line_items?: unknown }).line_items : null;
  if (!Array.isArray(wiersze)) return [];
  return wiersze.flatMap((w: unknown) => (w && typeof w === 'object' && typeof (w as { name?: unknown }).name === 'string' ? [(w as { name: string }).name] : []));
}
