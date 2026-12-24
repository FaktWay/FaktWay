import { describe, expect, it } from 'vitest';

import { zdaniaPominietych } from '@/lib/ksiegowosc/pominiete';

describe('zdania o dokumentach poza przychodem', () => {
  it('każdy powód stoi przy swoich numerach, w kolejności pierwszego wystąpienia', () => {
    const p = (numer: string, powod: string) => ({ numer, dzien: '2027-01-10', powod });
    expect(zdaniaPominietych('Poza księgą', [p('FP/1', 'Z raportu kasy.'), p('ZAL/1', 'Przed wykonaniem.'), p('FP/2', 'Z raportu kasy.')])).toEqual([
      'Poza księgą: FP/1, FP/2. Z raportu kasy.',
      'Poza księgą: ZAL/1. Przed wykonaniem.',
    ]);
    expect(zdaniaPominietych('Poza ewidencją', [])).toEqual([]);
  });
});
