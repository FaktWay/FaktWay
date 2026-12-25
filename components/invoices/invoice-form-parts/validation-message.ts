import type { FieldErrors } from 'react-hook-form';

import type { InvoiceFormValues } from '@/lib/schemas/invoice-form';

/** Puste pole ceny netto to NaN, a schemat nie ma na to własnego zdania: bez tego toast był angielskim tekstem biblioteki. */
const PUSTA_CENA_NETTO = 'Podaj cenę netto pozycji';

/** Pierwszy komunikat z drzewa błędów walidacji — do toastu przy zapisie i wysyłce. */
export function firstValidationMessage(errors: FieldErrors<InvoiceFormValues>): string {
  const walk = (node: unknown, field = ''): string | null => {
    if (!node || typeof node !== 'object') return null;
    const o = node as Record<string, unknown>;
    if (typeof o.message === 'string' && o.message.length) {
      return field === 'unitPriceNet' && o.type === 'invalid_type' ? PUSTA_CENA_NETTO : o.message;
    }
    if (Array.isArray(o)) {
      for (const item of o) {
        const m = walk(item);
        if (m) return m;
      }
      return null;
    }
    for (const [key, v] of Object.entries(o)) {
      const m = walk(v, key);
      if (m) return m;
    }
    return null;
  };
  return walk(errors) ?? 'Sprawdź pola formularza (czerwone podpowiedzi).';
}
