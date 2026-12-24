// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

/** Nadwyżka VAT z poprzedniej deklaracji idzie do adresu razem z firmą, w której ją wpisano. */
const m = vi.hoisted(() => ({ push: vi.fn(), firma: 'firma-a', odczytana: undefined as number | null | undefined }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: m.push, refresh: vi.fn() }), notFound: vi.fn() }));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({
    tenantId: m.firma, role: 'owner', user: { id: 'u-1', email: null },
    supabase: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { nip: '1234563218' }, error: null }) }) }) }) },
  }),
}));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()),
  czyKsiegowoscWlaczona: async () => ({ wlaczony: true }),
}));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/vat-dane')>()),
  czytajVat: async (_c: unknown, _t: string, _m: string, nadwyzka: number | null) => {
    m.odczytana = nadwyzka;
    return { ok: false, komunikat: 'bez danych' };
  },
}));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ten-miesiac-dane')>()),
  czytajTenMiesiac: async (_c: unknown, _t: string, _m: string, opcje: { nadwyzkaVat: number | null }) => {
    m.odczytana = opcje.nadwyzkaVat;
    return { ok: false, komunikat: 'bez danych', braki: [], rozliczenia: [], zaplatyReczne: [] };
  },
}));
vi.mock('@/app/actions/ksiegowosc-vat', () => ({}));

import TenMiesiacPage from '@/app/(dashboard)/reports/ten-miesiac/page';
import VatPage from '@/app/(dashboard)/reports/vat/page';
import { FirmaKarty } from '@/components/dashboard/firma-karty';
import { NadwyzkaPoprzednia } from '@/components/ksiegowosc/vat-akcje';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function przelicz(ramka: string, strona: string, adres = '/reports/vat?month=10&year=2026') {
  m.push.mockReset();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(
    <FirmaKarty id={ramka}><FirmaKarty id={strona}><NadwyzkaPoprzednia adres={adres} poprzedni="wrzesień 2026" wartosc={5000} /></FirmaKarty></FirmaKarty>,
  ));
  await act(async () => { host.querySelector('button')!.click(); });
  const alert = host.querySelector('[role="alert"]')?.textContent ?? null;
  await act(async () => root.unmount());
  return { adresy: m.push.mock.calls, alert };
}

it('adres niesie kwotę i firmę', async () => {
  expect(await przelicz('firma-a', 'firma-a')).toEqual({ adresy: [['/reports/vat?month=10&year=2026&nadwyzka=5000&firma=firma-a']], alert: null });
});

it('ramka i strona z różnych firm: kwota nie idzie dalej, komunikat każe odświeżyć stronę', async () => {
  expect(await przelicz('firma-a', 'firma-b')).toEqual({ adresy: [], alert: expect.stringContaining('Odśwież stronę') });
});

it.each([
  ['VAT', '/reports/vat', VatPage],
  ['Ten miesiąc', '/reports/ten-miesiac', TenMiesiacPage],
])('%s: kwota wpisana na stronie wchodzi do jej wyliczenia, a po przełączeniu firmy już nie', async (_nazwa, sciezka, Strona) => {
  // Prawdziwa droga: formularz na stronie buduje adres, a strona czyta z niego parametry.
  const { adresy } = await przelicz('firma-a', 'firma-a', `${sciezka}?month=10&year=2026`);
  const adres = new URL(adresy[0]![0] as string, 'https://faktway.test');
  expect(adres.pathname).toBe(sciezka);
  const otworz = async (firma: string) => {
    m.firma = firma;
    m.odczytana = undefined;
    await Strona({ searchParams: Promise.resolve(Object.fromEntries(adres.searchParams)) });
    return m.odczytana;
  };
  expect(await otworz('firma-a')).toBe(5000);
  expect(await otworz('firma-b')).toBeNull();
});
