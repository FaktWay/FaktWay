/**
 * VAT do odliczenia przy koszcie (Z-156): kwota, którą program wpisuje i proponuje, i zakres, w jakim człowiek może ją zmienić.
 * Te same funkcje woła formularz i serwer (`lib/expenses/{review,manual-expense}.ts`). Moduł bez zależności serwerowych.
 */
import { odliczenieNowegoKosztu, uslugaBezOdliczenia, type DokumentDoRozpoznania } from '@/lib/categorization/bez-odliczenia-vat';
import { deductibleAfterVatChange } from '@/lib/categorization/vat-deduction';
import { monthLabel } from '@/lib/expenses/month';
import { formatPlMoney } from '@/lib/format/pl';
import { roundToCents } from '@/lib/xml/invoice-calculator';

/** Dlaczego przy noclegu i gastronomii stoi 0,00 zł (R-0108-v1). */
export const ZDANIE_BEZ_ODLICZENIA =
  'Jest 0,00 zł, bo VAT z noclegów i gastronomii się nie odlicza (art. 88 ust. 1 pkt 4 ustawy o VAT); kwotę zmienia się, ' +
  'gdy na dokumencie są też inne pozycje, np. parking, albo nocleg kupiono do odsprzedaży.';
/** Zero z samej nazwy sprzedawcy, gdy pozycje albo poprawiona nazwa na nocleg i gastronomię już nie wskazują. */
export const ZDANIE_SPRAWDZ_ZERO = 'Zapisane jest 0,00 zł, bo nazwa sprzedawcy wskazywała na nocleg albo gastronomię. Pozycje i obecna nazwa na to nie wskazują, więc gdy VAT można odliczyć, kwotę wpisuje się tutaj.';
export const ZDANIE_OBCA_WALUTA = 'Jest 0,00 zł, bo VAT z dokumentu w obcej walucie nie odlicza się sam; kwotę w złotych wpisuje się po sprawdzeniu dokumentu.';

/**
 * Zdanie przy polu, gdy zmiana dotyczy kosztu z miesiąca, który się już skończył: plik JPK_V7M mógł już pójść. Miesiąc bierze się
 * z daty wystawienia, tak jak koszty w tym pliku (`fetchExpensesForExport`). Bez dodatkowych
 * odczytów i bez blokady, decyduje sama data kosztu.
 */
export function zdanieMinionyMiesiac(dataKosztu: string, dzis: string): string | null {
  const miesiac = dataKosztu.slice(0, 7);
  return miesiac < dzis.slice(0, 7) ? `Ta zmiana zmieni VAT za ${monthLabel(miesiac).toLowerCase()}. Gdy plik JPK_V7M za ten miesiąc już wysłano, potrzebna jest jego korekta.` : null;
}

/** Komunikat przy polu albo `null`. Kwota ma znak VAT z dokumentu (korekta na minus) i nie jest od niego większa. */
export function bladOdliczenia(kwota: unknown, vat: number): string | null {
  if (typeof kwota !== 'number' || !Number.isFinite(kwota)) return 'Podaj VAT do odliczenia liczbą.';
  if (roundToCents(kwota) !== kwota) return 'VAT do odliczenia ma najwyżej dwa miejsca po przecinku.';
  if (kwota === 0) return null;
  if (vat < 0) return kwota > 0 || kwota < vat ? `Przy korekcie na minus VAT do odliczenia to kwota od ${formatPlMoney(vat)} zł do 0,00 zł.` : null;
  return kwota < 0 || kwota > vat ? `VAT do odliczenia to kwota od 0,00 zł do ${formatPlMoney(vat)} zł, czyli do kwoty VAT z dokumentu.` : null;
}

/**
 * Odliczenie po zmianie samej kwoty VAT: ta sama proporcja co przed zmianą. Dokument w obcej walucie zostaje przy 0,00 zł,
 * a z VAT 0,00 zł proporcji nie widać, więc koszt liczy się jak nowy: firma zwolniona podmiotowo (`zwolniona`, art. 113) nie odlicza
 * nic (Z-175), a u czynnego podatnika rozstrzyga rozpoznanie, przy noclegu i gastronomii dalej 0,00 zł. Koszt, który VAT już miał,
 * bywa z czasu, gdy firma płaciła VAT, więc dzisiejsze zwolnienie jego proporcji nie zmienia. Zwolnienie jest dzisiejsze, a nie z dnia
 * kosztu, bo `tenants.vat_exemption_basis` nie ma dat; tak samo liczy je nowy koszt.
 */
export function odliczeniePoZmianieVat(
  przed: { vat: number; deductible: number },
  vat: number,
  { obcaWaluta, zwolniona, dokument }: { obcaWaluta: boolean; zwolniona: boolean; dokument: DokumentDoRozpoznania },
): number {
  if (vat === przed.vat) return przed.deductible;
  if (obcaWaluta) return 0;
  if (przed.vat !== 0) return deductibleAfterVatChange(przed, vat);
  return zwolniona ? 0 : odliczenieNowegoKosztu(vat, dokument);
}

/** Pole przy zapisanym koszcie (`wczytajPoleOdliczenia`). */
export interface PoleOdliczenia {
  /** Nazwy pozycji z dokumentu, pusta lista, gdy ich nie ma; `null`, gdy pliku z KSeF nie udało się odczytać. */
  pozycje: string[] | null;
  /** Kwotę ustalił człowiek albo nie wiadomo, czy ustalił: program nie proponuje innej. */
  ustalone: boolean;
}

/**
 * Kwota, którą pokazuje pole, dopóki nikt niczego nie wpisał. Bez decyzji człowieka nocleg i gastronomia mają
 * 0,00 zł, także koszt sprzed Z-156 i po poprawieniu nazwy sprzedawcy. Propozycja nigdy nie jest większa od zapisanej kwoty: zero
 * mogło wynikać np. ze zwolnienia z VAT w dniu zakupu, więc w górę zmienia ją tylko człowiek.
 */
export function proponowaneOdliczenie(
  koszt: { vat: number; deductible: number },
  form: { vat: number; sprzedawca: string },
  { pozycje, ustalone }: PoleOdliczenia,
  obcaWaluta: boolean,
): number {
  const dokument = { sprzedawca: form.sprzedawca, pozycje };
  if (!obcaWaluta && !ustalone && uslugaBezOdliczenia(dokument) !== null) return 0;
  // Firma zwolniona nie ma tego pola (`wczytajPoleOdliczenia`), więc formularz niczego jej nie proponuje.
  return odliczeniePoZmianieVat(koszt, form.vat, { obcaWaluta, zwolniona: false, dokument });
}

/** Czy zapisane 0,00 zł wzięło się z samej nazwy sprzedawcy, a obecna nazwa i pozycje już go nie uzasadniają. Tylko do zdania przy polu. */
export const czyZeroDoSprawdzenia = (sprzedawcaPrzed: string, sprzedawca: string, { pozycje, ustalone }: PoleOdliczenia): boolean =>
  !ustalone && uslugaBezOdliczenia({ sprzedawca, pozycje }) === null && uslugaBezOdliczenia({ sprzedawca: sprzedawcaPrzed }) !== null;

/** Nazwy pozycji z odczytu zdjęcia (`ocr_extracted_data.line_items`); koszt z KSeF i ręczny ich tam nie ma. */
export function pozycjeZOdczytu(odczyt: unknown): string[] {
  const wiersze = odczyt && typeof odczyt === 'object' && !Array.isArray(odczyt) ? (odczyt as { line_items?: unknown }).line_items : null;
  if (!Array.isArray(wiersze)) return [];
  return wiersze.flatMap((w: unknown) => (w && typeof w === 'object' && typeof (w as { name?: unknown }).name === 'string' ? [(w as { name: string }).name] : []));
}
