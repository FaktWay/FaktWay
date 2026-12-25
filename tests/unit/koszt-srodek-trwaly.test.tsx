// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { powodSrodkaTrwalego, type DecyzjaPrzyKoszcie } from '@/lib/expenses/srodek-trwaly';

/** Z-106: decyzja przy zakupie powyżej 10 000 zł, od kliknięcia do funkcji bazy. Atrapą są sesja i baza. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({ przelacznik: true, rpc: vi.fn(), rola: vi.fn(), toast: { success: vi.fn(), error: vi.fn() }, refresh: vi.fn() }));
vi.mock('@/lib/expenses/srodek-trwaly', async (orig) => ({ ...(await orig<object>()), get SRODKI_TRWALE_WLACZONE() { return m.przelacznik; } }));
vi.mock('sonner', () => ({ toast: m.toast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/supabase/auth-context', () => ({ ActionAuthError: class extends Error {}, requireOrgRole: m.rola }));

const { SrodekTrwalyKarta } = await import('@/components/expenses/srodek-trwaly-karta');
const { ActionAuthError } = await import('@/lib/supabase/auth-context');

const FIRMA = '11111111-1111-4111-8111-111111111111';
const KOSZT = '22222222-2222-4222-8222-222222222222';
const DECYDUJE: DecyzjaPrzyKoszcie = { stan: 'czeka', korekta: false, brutto: 14_760, maBiuro: false, moze: true };

let host: HTMLElement;
let root: Root;
const pokaz = (decyzja: DecyzjaPrzyKoszcie | 'blad' | null) => act(async () => root.render(<SrodekTrwalyKarta tenantId={FIRMA} expenseId={KOSZT} decyzja={decyzja} />));
const przyciski = () => [...host.querySelectorAll('button')].map((b) => b.textContent);
const kliknij = (nazwa: string) => act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === nazwa)!.click());

beforeEach(() => {
  vi.clearAllMocks();
  m.przelacznik = true;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.rpc.mockResolvedValue({ data: 'zapisano', error: null });
  m.rola.mockResolvedValue({ supabase: { rpc: m.rpc } });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it('czekający koszt ma dwie decyzje, a podjętą można zmienić', async () => {
  await pokaz(DECYDUJE);
  expect(przyciski()).toEqual(['Zwykły koszt', 'Środek trwały']);
  await kliknij('Środek trwały');
  await pokaz({ ...DECYDUJE, stan: 'srodek_trwaly' });
  expect(przyciski()).toEqual(['Zmień na: zwykły koszt']);
  expect(host.textContent).toContain('wpisem ręcznym');
  await kliknij('Zmień na: zwykły koszt');
  expect(m.rpc.mock.calls).toEqual([
    ['srodek_trwaly_zapisz', { p_expense_id: KOSZT, p_decyzja: 'srodek_trwaly', p_brutto: 14_760 }],
    ['srodek_trwaly_zapisz', { p_expense_id: KOSZT, p_decyzja: 'zwykly_koszt', p_brutto: 14_760 }],
  ]);
  expect(m.rola).toHaveBeenCalledWith(['owner', 'admin', 'accountant'], { expectedTenantId: FIRMA });
  expect(m.refresh).toHaveBeenCalledTimes(2);
});

it('przy wyłączonym przełączniku decyzji nie da się zapisać', async () => {
  m.przelacznik = false;
  await pokaz(DECYDUJE);
  await kliknij('Zwykły koszt');
  expect(m.rpc).not.toHaveBeenCalled();
  expect(m.toast.success).not.toHaveBeenCalled();
});

it('kto nie decyduje, widzi, na kogo koszt czeka; błąd odczytu nie wygląda jak brak sprawy', async () => {
  await pokaz({ stan: 'czeka', korekta: false, brutto: 14_760, maBiuro: true, moze: false });
  expect([przyciski(), host.textContent]).toEqual([[], expect.stringContaining('Decyduje biuro rachunkowe.')]);
  await pokaz({ stan: 'czeka', korekta: false, brutto: 14_760, maBiuro: false, moze: false });
  expect(host.textContent).toContain('Decyduje właściciel albo administrator firmy.');
  await pokaz({ ...DECYDUJE, korekta: true });
  expect(host.textContent).toContain('Ta korekta może dotyczyć zakupu od tego samego sprzedawcy');
  await pokaz('blad');
  expect(host.textContent).toContain('Nie udało się sprawdzić');
  await pokaz(null);
  expect(host.innerHTML).toBe('');
});

it.each([
  ['brak prawa', { data: null, error: { code: '42501', message: 'insufficient_role' } }, 'Nie możesz podjąć tej decyzji. Odśwież stronę.'],
  ['zmieniona kwota', { data: 'zmienione', error: null }, 'Kwota kosztu zmieniła się w międzyczasie. Sprawdź ją i zdecyduj jeszcze raz.'],
  ['awaria', { data: null, error: { message: 'x' } }, 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
])('odmowa (%s) to komunikat, nie sukces', async (_nazwa, odpowiedz, komunikat) => {
  m.rpc.mockResolvedValue(odpowiedz);
  await pokaz(DECYDUJE);
  await kliknij('Zwykły koszt');
  expect(m.toast.error).toHaveBeenCalledWith(komunikat);
  m.rola.mockRejectedValue(new ActionAuthError('Aktywna firma się zmieniła'));
  await kliknij('Zwykły koszt');
  expect(m.toast.error).toHaveBeenLastCalledWith('Aktywna firma się zmieniła');
  expect(m.toast.success).not.toHaveBeenCalled();
});

it.each([true, false])('powód (z biurem: %s) mówi, co się stanie, bez trybu rozkazującego', (zBiurem) => {
  const powod = powodSrodkaTrwalego({ data: '2027-01-12', dokument: 'FV/12' }, zBiurem);
  expect(powod).toContain('koszt FV/12 z 12.01.2027 czeka na decyzję, czy to środek trwały');
  const korekta = powodSrodkaTrwalego({ data: '2027-03-02', dokument: 'KOR/1', korekta: true }, zBiurem);
  expect(korekta).toContain('Zakup powyżej 10 000 zł: korekta KOR/1 z 02.03.2027 może dotyczyć');
  expect(`${powod} ${korekta}`).not.toMatch(/\b(uzupełnij|wpisz|dodaj|sprawdź|zaznacz|wybierz|zdecyduj)\b|[—–]/i);
});
