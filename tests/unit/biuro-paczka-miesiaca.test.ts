import { describe, expect, it } from 'vitest';

import { kluczPliku, nazwaPliku } from '@/lib/biuro/paczka-miesiaca';
import { isOfficePackageFileKey, isTenantStoragePath } from '@/lib/storage/tenant-path';

/** Paczka miesiąca biura (Z-181): gdzie leży plik. Dostęp i odmowy bazy: `tests/rls-biuro-paczka.test.ts`. */

const PACZKA = '00298298-0000-4000-8000-000000000001';
const BIURO = '00298298-0000-4000-8000-0000000000b1';
const firma = (n: number) => `00298298-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;

describe('klucz pliku paczki', () => {
  it('leży w katalogu biura i zlecenia, a zwykłą drogą nie otworzy go żadna firma', () => {
    const klucz = kluczPliku(BIURO, PACZKA, nazwaPliku('2026-11', 1));
    expect(klucz).toBe(`biura/${BIURO}/paczki/${PACZKA}/Paczka_2026-11.zip`);
    expect(nazwaPliku('2026-11', 2)).toBe('Paczka_2026-11_2.zip');
    expect(isOfficePackageFileKey(klucz, PACZKA)).toBe(true);
    expect(isOfficePackageFileKey(klucz, BIURO)).toBe(false);
    expect([firma(1), BIURO].some((id) => isTenantStoragePath(klucz, id))).toBe(false);
  });

  it.each([
    `biura/${BIURO}/logo/${PACZKA}.png`,
    `biura/${BIURO}/paczki/${PACZKA}/../x.zip`,
    `biura/${BIURO}/paczki/${PACZKA}/dalej/x.zip`,
    `biura/${BIURO}/paczki/${PACZKA}/`,
    `biura/x/paczki/${PACZKA}/x.zip`,
    `exports/${BIURO}/paczki/${PACZKA}/x.zip`,
  ])('odmowa: %s', (klucz) => expect(isOfficePackageFileKey(klucz, PACZKA)).toBe(false));
});
