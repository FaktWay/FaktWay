// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

/** Pole `tenantId` w `FormData` nie ma typu, więc jego wysłanie sprawdza test, nie kompilator. */
const m = vi.hoisted(() => ({ wlicz: vi.fn(async (_dane: FormData) => ({ success: false, error: 'odmowa z serwera' })) }));
vi.mock('@/app/actions/faktury-spoza-ksef', () => ({ wliczCsvDoKsiegAction: m.wlicz }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { OutsideKsefCsvImport } from '@/app/(dashboard)/invoices/spoza-ksef/_components/outside-ksef-csv';
import { FirmaKarty } from '@/components/dashboard/firma-karty';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('import CSV wysyła firmę karty i pokazuje odmowę', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(<FirmaKarty id="firma-a"><OutsideKsefCsvImport /></FirmaKarty>));
  const pole = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(pole, 'files', { value: [new File(['numer'], 'faktury.csv', { type: 'text/csv' })] });
  await act(async () => { pole.dispatchEvent(new Event('change', { bubbles: true })); });
  await act(async () => { [...host.querySelectorAll('button')].find((b) => /sprawdź|podgląd/i.test(b.textContent ?? ''))!.click(); });
  expect(m.wlicz.mock.calls.map(([dane]) => dane.get('tenantId'))).toEqual(['firma-a']);
  expect(host.textContent).toContain('odmowa z serwera');
  await act(async () => root.unmount());
});
