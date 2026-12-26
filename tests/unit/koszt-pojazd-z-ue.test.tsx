// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StanPrzyKoszcie } from '@/lib/expenses/pojazd-z-ue';

/** Z-093: przełącznik „Samochód z innego kraju UE” przy koszcie, od kliknięcia do funkcji bazy. Atrapą są sesja i baza. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({
  rpc: vi.fn(),
  rola: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
  refresh: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: m.toast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/supabase/auth-context', () => ({ ActionAuthError: class extends Error {}, requireOrgRole: m.rola }));

const { PojazdZUeKarta } = await import('@/components/expenses/pojazd-z-ue-karta');
const { ActionAuthError } = await import('@/lib/supabase/auth-context');

const FIRMA = '11111111-1111-4111-8111-111111111111';
const KOSZT = '22222222-2222-4222-8222-222222222222';
const WLASCICIEL: StanPrzyKoszcie = { stan: 'czeka', maBiuro: false, mozeZmienic: true, mozeZamknac: true };

let host: HTMLElement;
let root: Root;
async function pokaz(pojazd: StanPrzyKoszcie | 'blad' | null) {
  await act(async () => root.render(<PojazdZUeKarta tenantId={FIRMA} expenseId={KOSZT} pojazd={pojazd} />));
}
const tekst = () => host.textContent ?? '';
const przelacznik = () => host.querySelector<HTMLElement>('[role="switch"]')!;
const zamknij = () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Sprawa załatwiona');
const kliknij = (e: HTMLElement) => act(async () => e.click());

beforeEach(() => {
  vi.clearAllMocks();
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

it('włączony przełącznik zapisuje „czeka”, a wyłączony „zwykly”, w firmie z ekranu', async () => {
  await pokaz({ ...WLASCICIEL, stan: 'zwykly' });
  await kliknij(przelacznik());
  await pokaz(WLASCICIEL);
  await kliknij(przelacznik());
  expect(m.rpc.mock.calls).toEqual([
    ['pojazd_z_ue_zapisz', { p_expense_id: KOSZT, p_stan: 'czeka' }],
    ['pojazd_z_ue_zapisz', { p_expense_id: KOSZT, p_stan: 'zwykly' }],
  ]);
  expect(m.rola).toHaveBeenCalledWith(['owner', 'admin', 'accountant'], { expectedTenantId: FIRMA });
  expect(m.refresh).toHaveBeenCalledTimes(2);
});

describe('zamknięcie', () => {
  it('w firmie bez biura robi to właściciel, a opis mówi, co przygotować dla księgowej', async () => {
    await pokaz(WLASCICIEL);
    expect(tekst()).toContain('Księgowej potrzebne są: faktura');
    await kliknij(zamknij()!);
    expect(m.rpc).toHaveBeenCalledWith('pojazd_z_ue_zapisz', { p_expense_id: KOSZT, p_stan: 'zalatwione' });
  });

  it('w firmie z biurem klient włącza przełącznik, ale sprawy ani nie zamknie, ani nie wyłączy; pracownik biura tak', async () => {
    const klient = { ...WLASCICIEL, maBiuro: true, mozeZamknac: false };
    await pokaz({ ...klient, stan: 'zwykly' });
    expect(tekst()).toContain('Po włączeniu wyłączy go tylko biuro rachunkowe.');
    await kliknij(przelacznik());
    expect(m.rpc).toHaveBeenCalledWith('pojazd_z_ue_zapisz', { p_expense_id: KOSZT, p_stan: 'czeka' });
    m.rpc.mockClear();
    await pokaz(klient);
    expect(zamknij()).toBeUndefined();
    expect(tekst()).toContain('Przełącznik wyłącza i sprawę zamyka tylko biuro rachunkowe');
    await kliknij(przelacznik());
    expect(m.rpc).not.toHaveBeenCalled();
    await pokaz({ ...klient, stan: 'zalatwione' });
    expect(tekst()).toContain('wpisem ręcznym');
    expect(tekst()).toContain('kwoty VAT za ten i poprzedni miesiąc rozlicza się poza FaktWay');
    await kliknij(przelacznik());
    expect(m.rpc).not.toHaveBeenCalled();
    await pokaz({ ...klient, mozeZamknac: true });
    await kliknij(przelacznik());
    expect(m.rpc).toHaveBeenCalledWith('pojazd_z_ue_zapisz', { p_expense_id: KOSZT, p_stan: 'zwykly' });
  });
});

it.each([
  ['tylko biuro', { data: 'tylko_biuro', error: null }, 'Tę sprawę zamyka, otwiera ponownie i wyłącza tylko Twoje biuro rachunkowe.'],
  ['brak roli', { data: null, error: { code: '42501', message: 'insufficient_role' } }, 'Nie masz uprawnień do tego kosztu. Odśwież stronę.'],
  ['awaria', { data: null, error: { message: 'x' } }, 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
])('odmowa (%s) to komunikat, nie sukces', async (_nazwa, odpowiedz, komunikat) => {
  m.rpc.mockResolvedValue(odpowiedz);
  await pokaz(WLASCICIEL);
  await kliknij(zamknij()!);
  expect(m.toast.error).toHaveBeenCalledWith(komunikat);
  expect(m.toast.success).not.toHaveBeenCalled();
});

it('firma zmieniona w innej karcie: odmowa sesji trafia do klienta', async () => {
  m.rola.mockRejectedValue(new ActionAuthError('Aktywna firma się zmieniła'));
  await pokaz(WLASCICIEL);
  await kliknij(zamknij()!);
  expect(m.rpc).not.toHaveBeenCalled();
  expect(m.toast.error).toHaveBeenCalledWith('Aktywna firma się zmieniła');
});

it('koszt z KSeF i osoba bez uprawnień nie mają przełącznika, a błąd odczytu nie wygląda jak zwykły koszt', async () => {
  await pokaz(null);
  expect(host.innerHTML).toBe('');
  await pokaz({ ...WLASCICIEL, stan: 'zwykly', mozeZmienic: false, mozeZamknac: false });
  expect(host.innerHTML).toBe('');
  await pokaz('blad');
  expect(tekst()).toContain('Nie udało się sprawdzić');
});

/**
 * 00282 (Z-128) odmawia usunięcia w sesji klienta. Nowe miejsce z kluczem serwera ominęłoby odmowę,
 * a w telefonie potrzebowałoby własnego zdania. Dziś telefon nie usuwa kosztów wcale.
 */
it('koszt usuwa tylko akcja strony, w sesji klienta', () => {
  const USUWA = /from\(\s*['"]expenses['"][^;]{0,60}?\)\s*\.delete\(/;
  const pliki = ['app', 'lib', 'mobile/src'].flatMap((katalog) =>
    readdirSync(katalog, { recursive: true, encoding: 'utf8' }).filter((p) => /\.tsx?$/.test(p)).map((p) => `${katalog}/${p}`));
  expect(pliki.filter((p) => USUWA.test(readFileSync(p, 'utf8')))).toEqual(['app/actions/expenses.ts']);
  const akcja = readFileSync('app/actions/expenses.ts', 'utf8').split('export async function deleteExpenseAction')[1]!.split('export ')[0]!;
  expect(akcja).toContain('requireUserAndActiveOrg()');
  expect(akcja).not.toContain('createAdminClient');
  // Jeden zapis przed odpowiedzią bazy: po jej odmowie nic nie znika.
  const [przed, po] = akcja.split('if (error)') as [string, string];
  expect(przed.match(/\bawait\b/g)).toHaveLength(2);
  // Po usunięciu kosztu tylko pytania o brakujący dokument (Z-151): kosztów ani plików to nie rusza.
  expect(po.match(/\bawait\b.*/g)).toEqual(['await closeFoundDocsAfterSave(tenantId, expenseId);']);

  // Żadna funkcja bazy nie usuwa kosztów, a anonimizację dziennika definiują tylko 00052 i 00282.
  const migracje = readdirSync('supabase/migrations').map((p) => [p, readFileSync(`supabase/migrations/${p}`, 'utf8')] as const);
  const z = (wzor: RegExp) => migracje.filter(([, sql]) => wzor.test(sql)).map(([p]) => p.slice(0, 5));
  expect(z(/DELETE\s+FROM\s+(?:ONLY\s+)?(?:public\.)?expenses\b/i)).toEqual([]);
  expect(z(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?anonymize_user_audit_logs/i)).toEqual(['00052', '00282']);
});
