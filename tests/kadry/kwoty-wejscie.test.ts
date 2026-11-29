import { describe, expect, it } from 'vitest';

import { groszeNaZloty, zlotyNaGrosze } from '@/lib/kadry/kwoty-wejscie';

describe('kwoty z formularza (I-1)', () => {
  it.each([
    ['0', 0],
    ['1234,56', 123_456],
    ['1234.5', 123_450],
    ['1 234,56', 123_456],
    ['0,07', 7],
    ['5000', 500_000],
  ])('%s to %i groszy', (tekst, oczekiwane) => {
    expect(zlotyNaGrosze(tekst)).toBe(oczekiwane);
  });

  it.each(['', ' ', '-5', '1,234', 'abc', '1,2,3', '12e3', '9999999999999,99'])('%s nie jest kwotą', (tekst) => {
    expect(zlotyNaGrosze(tekst)).toBeNull();
  });

  it('powrót do tekstu bez ułamków zmiennoprzecinkowych', () => {
    expect(groszeNaZloty(123_456)).toBe('1234,56');
    expect(groszeNaZloty(7)).toBe('0,07');
    expect(zlotyNaGrosze(groszeNaZloty(500_005))).toBe(500_005);
  });
});
