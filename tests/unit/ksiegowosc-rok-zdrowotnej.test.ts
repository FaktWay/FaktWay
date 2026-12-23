import { describe, expect, it } from 'vitest';

import { rokZdrowotnej } from '@/lib/ksiegowosc/rok-zdrowotnej';

describe('rok kwot składki zdrowotnej według formy (Z-021)', () => {
  it('styczeń: ryczałt z nowego roku, skala i liniowy z roku składkowego od lutego poprzedniego roku', () => {
    expect(rokZdrowotnej('2027-01', 'ryczalt')).toBe(2027);
    expect(rokZdrowotnej('2027-01', 'skala')).toBe(2026);
    expect(rokZdrowotnej('2027-01', 'liniowy')).toBe(2026);
  });

  it('od lutego do grudnia: rok miesiąca przy każdej formie', () => {
    for (let nr = 2; nr <= 12; nr++) {
      for (const forma of ['ryczalt', 'skala', 'liniowy'] as const) expect(rokZdrowotnej(`2027-${String(nr).padStart(2, '0')}`, forma)).toBe(2027);
    }
  });

  it('zły zapis miesiąca to błąd także przy ryczałcie, a nie rok z byle czego', () => {
    for (const forma of ['ryczalt', 'skala'] as const) expect(() => rokZdrowotnej('2027-1', forma)).toThrow('Oczekiwano miesiąca');
  });
});
