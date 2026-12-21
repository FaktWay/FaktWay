import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Kadry i płace, krok K1 (PLAN-KADRY-I-PLACE.md, sekcja 6 i 7, B1-B6): cały
 * moduł za wyłącznikiem `kadryEnabled`, domyślnie wyłączonym. WŁĄCZNIK, nie
 * hamulec: brak wiersza, `false` albo błąd odczytu = moduł zamknięty, a strona
 * to 404. Po włączeniu K1 pokazuje tylko informację „wkrótce”, bez żadnej
 * kwoty i bez porad (I-4, I-9, I-15). Odczyt rzeczywistej flagi jest
 * atrapą tylko na granicy bazy (`getGlobalFlagForExecution`).
 */

const mocks = vi.hoisted(() => ({ flag: vi.fn() }));

vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: mocks.flag,
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));

import KadryPage from '@/app/(dashboard)/kadry/page';
import { GLOBAL_FLAGS } from '@/lib/feature-flags/global-flags';
import { czyKadryWlaczone, kadryDostepne } from '@/lib/kadry/wylacznik';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('wyłącznik kadryEnabled', () => {
  it('flaga jest na liście flag globalnych', () => {
    expect(GLOBAL_FLAGS).toContain('kadryEnabled');
  });

  it('włączony tylko przy true; błąd odczytu rzuca, a ekran widzi wyłączony', async () => {
    mocks.flag.mockResolvedValueOnce(true);
    await expect(czyKadryWlaczone()).resolves.toBe(true);
    mocks.flag.mockResolvedValueOnce(false);
    await expect(czyKadryWlaczone()).resolves.toBe(false);
    mocks.flag.mockRejectedValueOnce(new Error('baza'));
    await expect(czyKadryWlaczone()).rejects.toThrow();
    mocks.flag.mockRejectedValueOnce(new Error('baza'));
    await expect(kadryDostepne()).resolves.toBe(false);
    expect(mocks.flag).toHaveBeenCalledWith('kadryEnabled');
  });
});

describe('strona /kadry', () => {
  it('przy wyłączonym wyłączniku to 404', async () => {
    mocks.flag.mockResolvedValue(false);
    await expect(KadryPage()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('przy błędzie odczytu to 404, nie ekran', async () => {
    mocks.flag.mockRejectedValue(new Error('baza'));
    await expect(KadryPage()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('po włączeniu pokazuje „wkrótce”, bez kwot i bez porad', async () => {
    mocks.flag.mockResolvedValue(true);
    const html = renderToStaticMarkup(await KadryPage());
    const tekst = html.replace(/<[^>]+>/g, ' ');
    expect(tekst).toMatch(/wkrótce/i);
    expect(tekst).not.toMatch(/\d/);
    expect(tekst).not.toMatch(/zapłać|zalecamy|powinien|warto wybrać/i);
  });
});
