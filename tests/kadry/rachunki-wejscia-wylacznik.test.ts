import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * I-17 dla K4: przy wyłączonym obszarze `kadry` ani strona rachunków, ani żadna
 * akcja nie dotyka bazy i nie pokazuje kwot; rola bez prawa zapisu nie zapisuje.
 */

const mocks = vi.hoisted(() => ({
  flag: vi.fn(),
  rola: 'owner' as 'owner' | 'admin' | 'accountant' | 'member',
  from: vi.fn(),
}));

vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: mocks.flag,
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/supabase/auth-context', async (orig) => {
  const real = await orig<typeof import('@/lib/supabase/auth-context')>();
  return {
    ...real,
    requireOrgRole: async (role: string | string[]) => {
      const dozwolone = Array.isArray(role) ? role : [role];
      if (!dozwolone.includes(mocks.rola)) throw new real.ActionAuthError('Niewystarczające uprawnienia');
      return { supabase: { from: mocks.from }, user: { id: 'u' }, tenantId: '11111111-1111-4111-8111-111111111111', role: mocks.rola };
    },
  };
});

import RachunkiPage from '@/app/(dashboard)/kadry/rachunki/page';
import { utworzKorekteRachunkuAction, zapiszSzkicRachunkuAction, zatwierdzRachunekAction } from '@/app/actions/kadry-rachunki';

const UUID = '22222222-2222-4222-8222-222222222222';
const szkic = {
  umowaId: UUID,
  dataWyplaty: '2026-06-10',
  dataPostawieniaDoDyspozycji: null,
  przychodGr: 500_000,
  naRzeczWlasnegoPracodawcy: false,
  chorobowe: true,
  ulgaDlaMlodych: false,
  podstawaInnegoTytuluGr: null,
  dotychczasPrzed: { podstawaLimituSpolecznychGr: 0, kosztyAutorskieGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rola = 'owner';
});

describe('K4: wyłącznik kadry na każdej ścieżce wejściowej (I-17)', () => {
  it.each([false, null, undefined])('strona rachunków przy fladze %s to 404, bez dotknięcia bazy', async (flaga) => {
    mocks.flag.mockResolvedValue(flaga);
    await expect(RachunkiPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('NEXT_NOT_FOUND');
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('strona przy błędzie odczytu flagi to 404', async () => {
    mocks.flag.mockRejectedValue(new Error('baza'));
    await expect(RachunkiPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('akcje przy wyłączonym obszarze odmawiają komunikatem, bez dotknięcia bazy i bez kwot', async () => {
    mocks.flag.mockResolvedValue(false);
    const wyniki = [
      await zapiszSzkicRachunkuAction(szkic),
      await zatwierdzRachunekAction(UUID),
      await utworzKorekteRachunkuAction(UUID, szkic),
    ];
    for (const w of wyniki) {
      expect(w.success).toBe(false);
      if (!w.success) expect(w.error).toMatch(/Rachunek/);
      expect(JSON.stringify(w)).not.toMatch(/Gr"/);
    }
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('księgowa i zwykły członek nie zapisują ani nie zatwierdzają', async () => {
    mocks.flag.mockResolvedValue(true);
    for (const rola of ['accountant', 'member'] as const) {
      mocks.rola = rola;
      for (const w of [
        await zapiszSzkicRachunkuAction(szkic),
        await zatwierdzRachunekAction(UUID),
        await utworzKorekteRachunkuAction(UUID, szkic),
      ]) {
        expect(w).toEqual({ success: false, error: 'Niewystarczające uprawnienia' });
      }
    }
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('zły kształt danych nie dochodzi do bazy', async () => {
    mocks.flag.mockResolvedValue(true);
    const w = await zapiszSzkicRachunkuAction({ ...szkic, przychodGr: 12.5 });
    expect(w.success).toBe(false);
    expect((await zatwierdzRachunekAction('nie-uuid')).success).toBe(false);
    expect(mocks.from).not.toHaveBeenCalled();
  });
});
