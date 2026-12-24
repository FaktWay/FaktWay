// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { zbudujEwidencje } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';

import { memoryDb, type Row } from './helpers/ponowienie-specjalne-baza';

/** Z-087: prawdziwe są przełącznik, akcja i strony; atrapy: baza, rola, wyłącznik i odczyt ksiąg. Zapis sprawdza `rls-sprzedaz-majatku`. */

const FIRMA = '11111111-1111-4111-8111-111111111111';
const FAKTURA = '33333333-3333-4333-8333-333333333331';
const WPIS = '44444444-4444-4444-8444-444444444441';
const SPRZEDAZ = 'To sprzedaż rzeczy używanej w firmie, a nie towaru';
const KOSZT = 'To koszt niezamortyzowanej części sprzedanej rzeczy używanej w firmie';

const m = vi.hoisted(() => ({
  db: null as null | import('./helpers/ponowienie-specjalne-baza').MemoryDb,
  rola: 'accountant',
  wlaczony: true,
  oznaczenia: null as unknown,
  profil: null as unknown,
  ksiegi: null as unknown,
  rpc: vi.fn(),
  toast: vi.fn(),
  odswiez: vi.fn(),
  rolaAkcji: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { error: m.toast, success: vi.fn() } }));
vi.mock('next/cache', () => ({ revalidatePath: m.odswiez }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (tabela: string) => m.db!.from(tabela),
    auth: { getUser: async () => ({ data: { user: { id: 'osoba' } }, error: null }) },
    rpc: async () => ({ data: [], error: null }),
  }),
}));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireOrgRole: m.rolaAkcji }));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ supabase: {}, tenantId: FIRMA, role: m.rola }) }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.wlaczony }) }));
vi.mock('@/lib/ksiegowosc/sprzedaz-majatku', async (orig) => ({ ...(await orig<object>()), oznaczeniaDoPrzelacznikow: async () => m.oznaczenia }));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({ ...(await orig<object>()), czytajWersjeProfilu: async () => [m.profil] }));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({ ...(await orig<object>()), czytajEwidencje: async () => m.ksiegi }));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({ czytajKpir: async () => m.ksiegi }));
vi.mock('@/components/invoices/invoice-detail-view', () => ({ InvoiceDetailView: () => <p>widok faktury</p> }));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => null }));

const { PrzelacznikSprzedazyMajatku } = await import('@/components/ksiegowosc/przelacznik-sprzedazy-majatku');
const { default: StronaFaktury } = await import('@/app/(dashboard)/invoices/[id]/page');
const { default: StronaEwidencji } = await import('@/app/(dashboard)/reports/ewidencja/page');

const profil = (forma: WersjaProfilu['forma']): WersjaProfilu => ({
  id: 'p1', validFrom: '2026-01-01', forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false,
});
const bezOznaczen = { faktury: new Set<string>(), wpisy: new Set<string>() };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let korzen: Root | null = null;
let ekran: HTMLElement;
const render = async (co: ReactElement) => {
  if (!korzen) {
    ekran = document.body.appendChild(document.createElement('div'));
    korzen = createRoot(ekran);
  }
  await act(async () => korzen!.render(co));
};
const cleanup = async () => {
  await act(async () => korzen?.unmount());
  korzen = null;
  document.body.innerHTML = '';
};
const przelaczniki = () => [...ekran.querySelectorAll<HTMLElement>('[role="switch"]')];
/** Nazwy przełączników i to, czy są włączone. */
const stany = () => Object.fromEntries(przelaczniki().map((p) => [p.getAttribute('aria-label'), p.getAttribute('aria-checked') === 'true']));
const kliknij = () => act(async () => przelaczniki()[0]!.click());

beforeEach(() => {
  m.rola = 'accountant';
  m.wlaczony = true;
  m.oznaczenia = bezOznaczen;
  m.rolaAkcji.mockResolvedValue({ supabase: { rpc: m.rpc }, tenantId: FIRMA, user: { id: 'osoba' }, role: 'accountant' });
});
afterEach(async () => {
  await cleanup();
  vi.clearAllMocks();
});

describe('przełącznik', () => {
  const NAZWA = `${SPRZEDAZ}: FV/1`;
  const przelacznik = (oznaczona = false) => <PrzelacznikSprzedazyMajatku firma={FIRMA} zrodlo={{ faktura: FAKTURA }} dokument="FV/1" oznaczona={oznaczona} />;

  it('zapisuje oznaczenie firmy karty i zostaje włączony po odświeżeniu strony', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'marked' }, error: null });
    await render(przelacznik());
    expect(stany()).toEqual({ [NAZWA]: false });
    await kliknij();
    expect(m.rolaAkcji).toHaveBeenCalledWith(['owner', 'admin', 'accountant'], { expectedTenantId: FIRMA });
    expect(m.rpc).toHaveBeenCalledWith('sprzedaz_majatku_oznacz', { p_firma: FIRMA, p_faktura: FAKTURA, p_wpis: null, p_oznacz: true });
    expect(m.odswiez).toHaveBeenCalledWith(`/invoices/${FAKTURA}`);
    await render(przelacznik(true));
    expect(stany()).toEqual({ [NAZWA]: true });
    expect(m.toast).not.toHaveBeenCalled();
  });

  const zBazy = (odpowiedz: unknown) => () => void m.rpc.mockResolvedValue(odpowiedz);
  it.each<[string, () => void, RegExp, number]>([
    ['odmowa bazy', zBazy({ data: { status: 'refused', code: 'correction' }, error: null }), /Oznacz fakturę pierwotną/, 1],
    ['błąd bazy', zBazy({ data: null, error: { message: 'timeout' } }), /nic się nie zmieniło/, 1],
    ['zerwane połączenie (serwer mógł zapisać)', () => void m.rolaAkcji.mockRejectedValue(new Error('Failed to fetch')), /Nie wiemy, czy/, 0],
    ['wyłączony moduł', () => void (m.wlaczony = false), /./, 0],
  ])('%s: przełącznik włącza się od razu, a potem cofa z komunikatem', async (_nazwa, ustaw, komunikat, zapisy) => {
    ustaw();
    let puscAkcje: () => void = () => {};
    const akcja = m.rolaAkcji.getMockImplementation()!;
    m.rolaAkcji.mockImplementation(async (...a: unknown[]) => {
      await new Promise<void>((r) => (puscAkcje = r));
      return akcja(...a);
    });
    await render(przelacznik());
    await kliknij();
    expect(stany()).toEqual({ [NAZWA]: true });
    await act(async () => puscAkcje());
    expect(m.toast).toHaveBeenCalledWith(expect.stringMatching(komunikat));
    expect(stany()).toEqual({ [NAZWA]: false });
    expect([m.rpc.mock.calls.length, m.odswiez.mock.calls.length]).toEqual([zapisy, 0]);
  });
});

const NIC = () => {};
// Import zapisuje korektę jako `regular` z typem KOR i bez faktury pierwotnej.
it.each<[string, () => void, Row, boolean | null, string]>([
  ['sprzedaż bez oznaczenia', NIC, {}, false, 'Korektę z importu oznacza się osobno'],
  ['sprzedaż oznaczona', () => void (m.oznaczenia = { ...bezOznaczen, faktury: new Set([FAKTURA]) }), {}, true, ''],
  ['korekta z importu', NIC, { invoice_type: 'KOR' }, false, 'z importu, więc oznacza się ją osobno'],
  ['korekta z fakturą pierwotną', NIC, { invoice_kind: 'correction', invoice_type: 'KOR', parent_invoice_id: 'f-0' }, null, ''],
  ['faktura do paragonu: oznaczenie nic by nie zmieniło', NIC, { fa3_data: { receipt: { number: '12' } } }, null, 'raportu z kasy'],
  ['zakup', NIC, { direction: 'incoming' }, null, ''],
  ['wyłączony moduł księgowości', () => void (m.wlaczony = false), {}, null, ''],
  ['członek bez prawa do oznaczania', () => void (m.rola = 'member'), {}, null, ''],
  ['nieudany odczyt oznaczeń', () => void (m.oznaczenia = null), {}, null, ''],
])('strona faktury, %s', async (_nazwa, ustaw, faktura, stan, tekst) => {
  ustaw();
  m.db = memoryDb({
    invoices: [{ id: FAKTURA, tenant_id: FIRMA, direction: 'outgoing', internal_number: 'FV/1', invoice_type: 'VAT', invoice_kind: 'regular', parent_invoice_id: null, issue_date: '2026-05-20', ksef_status: 'draft', ...faktura }],
    memberships: [{ user_id: 'osoba', organization_id: FIRMA, status: 'active', role: m.rola }],
    upo_receipts: [], ksef_submissions: [], xml_documents: [],
  });
  await render((await StronaFaktury({ params: Promise.resolve({ id: FAKTURA }) })) as ReactElement);
  expect(ekran.textContent).toContain('widok faktury');
  expect(ekran.textContent).toContain(tekst);
  expect(stany()).toEqual(stan === null ? {} : { [`${SPRZEDAZ}: FV/1`]: stan });
});

describe('wpisy ręczne na stronie ewidencji', () => {
  const strona = async () => {
    await render((await StronaEwidencji({ searchParams: Promise.resolve({ month: '3', year: '2026' }) })) as ReactElement);
    return stany();
  };

  it('ryczałt: przełącznik przy wpisie, także dla księgowej', async () => {
    m.profil = profil('ryczalt');
    const wpisy = [{ id: WPIS, rodzaj: 'inny' as const, dataPrzychodu: '2026-03-20', dataWpisu: '2026-03-20', dokument: 'Umowa 1', kwotaGr: 100_00, stawkaPb: 300, opis: null }];
    m.ksiegi = { ok: true, ewidencja: zbudujEwidencje({ rok: 2026, faktury: [], wpisy, wersje: [profil('ryczalt')], kursy: new Map() }), wpisy, wersje: [profil('ryczalt')] };
    m.oznaczenia = { ...bezOznaczen, wpisy: new Set([WPIS]) };
    expect(await strona()).toEqual({ [`${SPRZEDAZ}: Umowa 1`]: true });
    await cleanup();
    m.rola = 'member';
    expect(await strona()).toEqual({});
  });

  it('KPiR: przychód i koszt mają swoje zdania', async () => {
    m.profil = profil('skala');
    const wpis = (id: string, kolumna: 'k8' | 'k10' | 'k13') => ({ id, rodzaj: 'inny' as const, data: '2026-03-20', dokument: `W/${kolumna}`, kolumna, kwotaGr: 100_00, opis: null });
    // Zakup towarów (kolumna 10) to nie część sprzedanej rzeczy, więc bez przełącznika.
    const wpisy = [wpis(WPIS, 'k8'), wpis('w2', 'k13'), wpis('w3', 'k10')];
    m.ksiegi = { ok: true, kpir: zbudujKpir({ rok: 2026, faktury: [], koszty: [], wpisy, wersje: [profil('skala')], kursy: new Map() }), wpisy, spisy: [], wersje: [profil('skala')] };
    expect(await strona()).toEqual({ [`${SPRZEDAZ}: W/k8`]: false, [`${KOSZT}: W/k13`]: false });
  });
});
