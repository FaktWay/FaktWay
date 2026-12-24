// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

/** Przeglądarkowa połowa `koszt-wlasciwa-firma.test.ts`: przycisk odsyła firmę karty i pokazuje odmowę trasy. */
const m = vi.hoisted(() => ({ wyslane: [] as FormData[], blad: vi.fn() }));
vi.mock('next/navigation', async (orig) => ({
  ...(await orig<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: m.blad } }));
vi.mock('@/app/actions/expenses', () => ({ getOcrJobStatusAction: vi.fn() }));

import { FirmaKarty } from '@/components/dashboard/firma-karty';
import { ExpenseCaptureCard } from '@/components/expenses/expense-capture-card';
import { EXPENSE_TENANT_CHANGED_MESSAGE } from '@/lib/upload-limit';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('przycisk wysyła firmę karty i pokazuje odmowę', async () => {
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    m.wyslane.push(init.body as FormData);
    return new Response(JSON.stringify({ success: false, error: EXPENSE_TENANT_CHANGED_MESSAGE }), { status: 409 });
  });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(<FirmaKarty id="firma-a"><ExpenseCaptureCard /></FirmaKarty>));
  const pole = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(pole, 'files', { value: [new File(['x'], 'paragon.jpg', { type: 'image/jpeg' })] });
  await act(async () => {
    pole.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(m.blad).toHaveBeenCalled());
  });
  expect(m.wyslane.map((f) => f.get('tenantId'))).toEqual(['firma-a']);
  expect(m.blad).toHaveBeenCalledWith(EXPENSE_TENANT_CHANGED_MESSAGE);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(EXPENSE_TENANT_CHANGED_MESSAGE);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
