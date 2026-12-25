import { zodResolver } from '@hookform/resolvers/zod';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { firstValidationMessage } from '@/components/invoices/invoice-form-parts/validation-message';

/** Z-109: pole ceny bez własnego komunikatu w schemacie, jak `unitPriceNet` w fakturze. */
it('pusta cena netto ma polskie zdanie, a błąd z własnym komunikatem zostaje bez zmian', async () => {
  const schema = z.object({ lines: z.array(z.object({ unitPriceNet: z.number().nonnegative('Cena nie może być ujemna') })) });
  const komunikat = async (unitPriceNet: number) => {
    const { errors } = await zodResolver(schema)({ lines: [{ unitPriceNet }] }, undefined, { fields: {}, shouldUseNativeValidation: false });
    return firstValidationMessage(errors as never);
  };
  expect(await komunikat(Number.NaN)).toBe('Podaj cenę netto pozycji');
  expect(await komunikat(-1)).toBe('Cena nie może być ujemna');
});
