// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const zapis = vi.hoisted(() => vi.fn());
vi.mock('@/app/actions/reminders', () => ({ updateReminderSettingsAction: zapis }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ReminderSettingsForm } from '@/components/reminders/reminder-settings-form';

/** Z-179: liczby w ustawieniach przypomnień wpisane cyfra po cyfrze idą do zapisu takie, jak je wpisano. */

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  zapis.mockReset().mockResolvedValue({ success: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it('godzina 12 i limit 15 zapisują się jako 12 i 15, a nie przycięte po pierwszej cyfrze', async () => {
  await act(async () => root.render(<ReminderSettingsForm initialSettings={null} tenantName="Pracownia Testowa" />));
  const pole = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`)!;
  const napisz = async (id: string, liczba: string) => {
    let tekst = '';
    for (const cyfra of liczba) {
      // Pierwsza cyfra zastępuje zaznaczoną liczbę, następna dochodzi do tego, co pole naprawdę pokazuje.
      tekst = `${tekst === '' ? '' : pole(id).value}${cyfra}`;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole(id), tekst);
        pole(id).dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
  };
  await napisz('send-hour', '12');
  await napisz('max-reminders', '15');
  await act(async () => {
    [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Zapisz'))!.click();
  });
  expect(zapis).toHaveBeenCalledTimes(1);
  expect(zapis.mock.calls[0]![0]).toMatchObject({ send_hour: 12, max_reminders_per_invoice: 15 });
});
