import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ flag: vi.fn() }));
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: mocks.flag,
}));

import { GLOBAL_FLAGS } from '@/lib/feature-flags/global-flags';
import { policzPodrozZaWylacznikiem } from '@/lib/podroze/wylacznik';

const wejscie = { czasMinut: 13 * 60, zagranica: false, podrozny: 'pracownik' as const };

beforeEach(() => vi.clearAllMocks());

describe('wyłącznik podrozeSluzboweEnabled (domyślnie wyłączony)', () => {
  it('flaga jest na liście flag globalnych', () => {
    expect(GLOBAL_FLAGS).toContain('podrozeSluzboweEnabled');
  });

  it.each([false, undefined, 'tak', 1])('wartość %s to odmowa bez kwot', async (v) => {
    mocks.flag.mockResolvedValueOnce(v);
    const w = await policzPodrozZaWylacznikiem(wejscie);
    expect(w).toMatchObject({ status: 'odmowa', kod: 'podroze_wylaczone' });
  });

  it('błąd odczytu flagi to odmowa', async () => {
    mocks.flag.mockRejectedValueOnce(new Error('baza'));
    expect(await policzPodrozZaWylacznikiem(wejscie)).toMatchObject({ kod: 'podroze_wylaczone' });
  });

  it('po włączeniu liczy', async () => {
    mocks.flag.mockResolvedValueOnce(true);
    const w = await policzPodrozZaWylacznikiem(wejscie);
    expect(w).toMatchObject({ status: 'ok', razemGr: 4500 });
  });
});

describe('brak stawek w kodzie liczącym', () => {
  it('kalkulator nie zawiera kwot ani udziałów diet na sztywno', () => {
    const kod = readFileSync('lib/podroze/kalkulator.ts', 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//') && !l.trim().startsWith('/*'))
      .join('\n');
    expect(kod).not.toMatch(/\b(4500|2250|6750|900|1125|90000|150|2000)\b/);
  });
});
