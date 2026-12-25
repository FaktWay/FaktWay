import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { zbudujEwidencje, type Ewidencja } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { POWOD_ZALICZKA_CZEKA } from '@/lib/ksiegowosc/zaliczki';

/** Z-107: prawdziwa strona ewidencji i KPiR; atrapy: sesja, wyłącznik i odczyt ksiąg. */
const m = vi.hoisted(() => ({ profil: null as unknown, ksiegi: null as unknown }));
vi.mock('next/navigation', async (orig) => ({ ...(await orig<object>()), useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ supabase: {}, tenantId: 'firma-1', role: 'owner' }) }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/ksiegowosc/sprzedaz-majatku', async (orig) => ({ ...(await orig<object>()), oznaczeniaDoPrzelacznikow: async () => null }));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({ ...(await orig<object>()), czytajWersjeProfilu: async () => [m.profil] }));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({ ...(await orig<object>()), czytajEwidencje: async () => m.ksiegi }));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({ czytajKpir: async () => m.ksiegi }));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => null }));

const { default: StronaEwidencji } = await import('@/app/(dashboard)/reports/ewidencja/page');

describe('karta pliku JPK', () => {
  const profil = (forma: WersjaProfilu['forma']): WersjaProfilu => ({
    id: 'p1', validFrom: '2026-01-01', forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false,
  });
  const czekajaceZPoprzednichLat = [{ numer: 'ZAL/1', dzien: '2026-12-15', powod: POWOD_ZALICZKA_CZEKA }];
  const strona = async () => renderToStaticMarkup((await StronaEwidencji({ searchParams: Promise.resolve({ month: '1', year: '2027' }) })) as ReactElement);
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-02-03T10:00:00Z') }));
  afterEach(() => void vi.useRealTimers());

  it.each(['ryczalt', 'skala'] as const)('%s: zaliczka z grudnia 2026 bez wykonania stoi przy pliku za styczeń 2027, także pustym', async (forma) => {
    m.profil = profil(forma);
    const wspolne = { rok: 2027, faktury: [], wpisy: [], wersje: [profil(forma)], kursy: new Map() };
    const ksiega = (stare: Ewidencja['czekajaceZPoprzednichLat']) =>
      forma === 'ryczalt'
        ? { ok: true, ewidencja: { ...zbudujEwidencje(wspolne), czekajaceZPoprzednichLat: stare }, wpisy: [], wersje: [profil(forma)] }
        : { ok: true, kpir: { ...zbudujKpir({ ...wspolne, koszty: [] }), czekajaceZPoprzednichLat: stare }, wpisy: [], spisy: [], wersje: [profil(forma)] };
    m.ksiegi = ksiega(czekajaceZPoprzednichLat);
    expect(await strona()).toContain('nie znamy dnia wykonania zamówienia: ZAL/1.');
    m.ksiegi = ksiega([]);
    expect(await strona()).not.toContain('nie znamy dnia wykonania');
  });
});
