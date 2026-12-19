import { beforeEach, describe, expect, it, vi } from 'vitest';

/** I-17 dla silnika: przy wyłączonym obszarze kadry nic nie liczy i nic nie pokazuje. */
const mocks = vi.hoisted(() => ({ flag: vi.fn() }));
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: mocks.flag,
}));

import { policzRachunekZaWylacznikiem } from '@/lib/kadry/rachunek/za-wylacznikiem';
import { REJESTR_PODPISANY, wejscie } from './pomocnicze';

beforeEach(() => vi.clearAllMocks());

describe('rachunek za wyłącznikiem kadry (I-17)', () => {
  it.each([false, null, undefined, 'tak'])('flaga %s: odmowa kadry_wylaczone, bez kwot', async (wartosc) => {
    mocks.flag.mockResolvedValue(wartosc);
    const w = await policzRachunekZaWylacznikiem(wejscie(), REJESTR_PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.odmowa.powod).toBe('kadry_wylaczone');
      expect(JSON.stringify(w)).not.toMatch(/Gr"/);
    }
  });

  it('błąd odczytu flagi to odmowa, nie liczenie', async () => {
    mocks.flag.mockRejectedValue(new Error('baza'));
    const w = await policzRachunekZaWylacznikiem(wejscie(), REJESTR_PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('kadry_wylaczone');
  });

  it('włączony obszar liczy', async () => {
    mocks.flag.mockResolvedValue(true);
    const w = await policzRachunekZaWylacznikiem(wejscie(), REJESTR_PODPISANY);
    expect(w.ok).toBe(true);
  });
});
