import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-003: flaga `biuroEnabled` włącza panel biura, więc brak wiersza i `false`
 * znaczą „wyłączone”. Zachowanie tabel i funkcji sprawdza na prawdziwej bazie
 * `tests/rls-biuro.test.ts`; atrapą jest tu tylko odpowiedź bazy.
 */

const mocks = vi.hoisted(() => ({ wiersz: vi.fn() }));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: (_kolumna: string, flaga: string) => ({ maybeSingle: () => mocks.wiersz(flaga) }) }) }),
  }),
}));

import { GLOBAL_FLAGS, getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';

beforeEach(() => {
  mocks.wiersz.mockReset();
});

describe('flaga biuroEnabled', () => {
  it('jest na liście flag globalnych', () => {
    expect(GLOBAL_FLAGS).toContain('biuroEnabled');
  });

  it.each([
    ['brak wiersza', null, false],
    ['wiersz z false (stan po migracji)', { enabled: false }, false],
    ['wiersz z true', { enabled: true }, true],
  ])('odczyt: %s', async (_opis, data, oczekiwane) => {
    mocks.wiersz.mockResolvedValue({ data, error: null });
    await expect(getGlobalFlagForExecution('biuroEnabled')).resolves.toBe(oczekiwane);
    expect(mocks.wiersz).toHaveBeenCalledWith('biuroEnabled');
  });

  it('błąd odczytu rzuca, a nie udaje włączonej', async () => {
    mocks.wiersz.mockResolvedValue({ data: null, error: { message: 'baza nie odpowiada' } });
    await expect(getGlobalFlagForExecution('biuroEnabled')).rejects.toThrow();
  });

  it('migracja wstawia wiersz wyłączony i nie nadpisuje istniejącego', () => {
    const katalog = join(process.cwd(), 'supabase/migrations');
    const pliki = readdirSync(katalog).filter((plik) => {
      const sql = readFileSync(join(katalog, plik), 'utf8').replace(/--[^\n]*/g, '');
      return /VALUES \(\s*'biuroEnabled',\s*false,[^;]*ON CONFLICT \(flag\) DO NOTHING;/.test(sql);
    });
    expect(pliki).toEqual(['00243_biura.sql']);
  });
});
