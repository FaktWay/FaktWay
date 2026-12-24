// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

/** Nadwyżka VAT z poprzedniej deklaracji idzie do adresu razem z firmą, w której ją wpisano. */
const m = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: m.push, refresh: vi.fn() }) }));
vi.mock('@/app/actions/ksiegowosc-vat', () => ({}));

import { FirmaKarty } from '@/components/dashboard/firma-karty';
import { NadwyzkaPoprzednia } from '@/components/ksiegowosc/vat-akcje';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function przelicz(ramka: string, strona: string) {
  m.push.mockReset();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(
    <FirmaKarty id={ramka}><FirmaKarty id={strona}><NadwyzkaPoprzednia adres="/reports/vat?month=10&year=2026" poprzedni="wrzesień 2026" wartosc={5000} /></FirmaKarty></FirmaKarty>,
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
