import type { ReactElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

/** Strona „Bank” (Z-135): komu włącza „Przelewy bez dokumentu”. Atrapy: sesja, odczyty i sam widok. */

const m = vi.hoisted(() => ({ rola: 'owner', wlaczone: vi.fn(), widok: (() => null) as () => null }));
vi.mock('@/components/bank/bank-view', () => ({ BankView: m.widok }));
vi.mock('@/lib/import/bank/bez-dokumentu-dane', () => ({ pytaniaOPrzelewyWlaczone: m.wlaczone }));
vi.mock('@/lib/import/bank/podatki-dane', () => ({ czytajPrzelewyPodatkowe: async () => null }));
vi.mock('@/lib/import/bank/koszty-dane', () => ({ czytajZaplatyKosztow: async () => ({ ok: true, confirmedTotal: 0, decided: [] }) }));
vi.mock('@/lib/biuro/powrot', () => ({ powrotDoMiesiacaKlienta: async () => null }));
vi.mock('@/lib/ksef/claim-environment', () => ({ requireConfiguredKsefEnvironment: () => 'test' }));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({ supabase: { rpc: async () => ({ data: null, error: { code: 'x', message: 'x' } }) }, tenantId: 'ten-1', role: m.rola }),
}));

const { default: BankPage } = await import('@/app/(dashboard)/bank/page');
const pytania = async () => ((await BankPage({})) as ReactElement<{ children: ReactElement<{ bankQuestions: boolean }> }>).props.children.props.bankQuestions;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.wlaczone.mockReset();
});

it.each(['owner', 'admin', 'member'])('%s w firmie z biurem ma tę część, a bez biura nie', async (rola) => {
  m.rola = rola;
  m.wlaczone.mockResolvedValueOnce(true);
  expect(await pytania()).toBe(true);
  m.wlaczone.mockResolvedValueOnce(false);
  expect(await pytania()).toBe(false);
  expect(m.wlaczone.mock.calls.map((c) => c[1])).toEqual(['ten-1', 'ten-1']);
});

it('księgowa i pracownik biura jej nie mają i strona o nic nie pyta', async () => {
  m.rola = 'accountant';
  expect(await pytania()).toBe(false);
  expect(m.wlaczone).not.toHaveBeenCalled();
});

it('gdy nie wiadomo, czy firma ma biuro, ekran zapyta przy pliku i powie o błędzie', async () => {
  m.rola = 'owner';
  m.wlaczone.mockRejectedValueOnce(new Error('awaria'));
  expect(await pytania()).toBe(true);
});
