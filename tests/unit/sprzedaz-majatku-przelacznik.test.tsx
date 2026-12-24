// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { zbudujEwidencje } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';

import { memoryDb, type Row } from './helpers/ponowienie-specjalne-baza';

/**
 * Z-087: przełącznik „To sprzedaż rzeczy używanej w firmie” przy fakturze
 * sprzedaży i wpisie ręcznym. Prawdziwe: przełącznik, akcja i strony. Atrapy:
 * baza, rola, wyłącznik modułu i odczyt ksiąg. Zapis w bazie sprawdza
 * `tests/rls-sprzedaz-majatku.test.ts`.
 */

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
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<typeof import('@/lib/supabase/auth-context')>()), requireOrgRole: m.rolaAkcji }));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ supabase: {}, tenantId: FIRMA, role: m.rola }) }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.wlaczony }) }));
vi.mock('@/lib/ksiegowosc/sprzedaz-majatku', async (orig) => ({ ...(await orig<typeof import('@/lib/ksiegowosc/sprzedaz-majatku')>()), oznaczeniaDoPrzelacznikow: async () => m.oznaczenia }));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({ ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()), czytajWersjeProfilu: async () => [m.profil] }));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({ ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()), czytajEwidencje: async () => m.ksiegi }));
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

  it.each([
    ['odmowa bazy', { data: { status: 'refused', code: 'correction' }, error: null }, /Oznacz fakturę pierwotną/],
    ['błąd bazy', { data: null, error: { message: 'timeout' } }, /nic się nie zmieniło/],
  ])('%s cofa przełącznik i mówi dlaczego', async (_nazwa, odpowiedz, komunikat) => {
    let odpowiedzBazy: (v: unknown) => void = () => {};
    m.rpc.mockReturnValue(new Promise((r) => (odpowiedzBazy = r)));
    await render(przelacznik());
    await kliknij();
    expect(stany()).toEqual({ [NAZWA]: true });
    await act(async () => odpowiedzBazy(odpowiedz));
    expect(m.toast).toHaveBeenCalledWith(expect.stringMatching(komunikat));
    expect(stany()).toEqual({ [NAZWA]: false });
    expect(m.odswiez).not.toHaveBeenCalled();
  });

  it('zerwane połączenie: nie obiecuje, że nic się nie zmieniło', async () => {
    m.rolaAkcji.mockRejectedValue(new Error('Failed to fetch'));
    await render(przelacznik());
    await kliknij();
    expect(m.toast).toHaveBeenCalledWith(expect.stringMatching(/Nie wiemy, czy/));
  });

  it('wyłączony moduł: odmowa bez zapisu', async () => {
    m.wlaczony = false;
    await render(przelacznik());
    await kliknij();
    expect(m.toast).toHaveBeenCalled();
    expect(m.rpc).not.toHaveBeenCalled();
    expect(stany()).toEqual({ [NAZWA]: false });
  });
});

describe('strona faktury', () => {
  const strona = async (faktura: Row = {}) => {
    m.db = memoryDb({
      invoices: [{ id: FAKTURA, tenant_id: FIRMA, direction: 'outgoing', internal_number: 'FV/1', invoice_type: 'VAT', invoice_kind: 'regular', parent_invoice_id: null, issue_date: '2026-05-20', ksef_status: 'draft', ...faktura }],
      memberships: [{ user_id: 'osoba', organization_id: FIRMA, status: 'active', role: m.rola }],
      upo_receipts: [], ksef_submissions: [], xml_documents: [],
    });
    await render((await StronaFaktury({ params: Promise.resolve({ id: FAKTURA }) })) as ReactElement);
    expect(ekran.textContent).toContain('widok faktury');
    return stany();
  };

  it('faktura sprzedaży ma przełącznik ze stanem z bazy', async () => {
    expect(await strona()).toEqual({ [`${SPRZEDAZ}: FV/1`]: false });
    await cleanup();
    m.oznaczenia = { ...bezOznaczen, faktury: new Set([FAKTURA]) };
    expect(await strona()).toEqual({ [`${SPRZEDAZ}: FV/1`]: true });
  });

  it.each<[string, () => void, Row]>([
    ['faktura zakupu', () => {}, { direction: 'incoming' }],
    ['wyłączony moduł księgowości', () => void (m.wlaczony = false), {}],
    ['członek bez prawa do oznaczania', () => void (m.rola = 'member'), {}],
    ['korekta z fakturą pierwotną', () => {}, { invoice_kind: 'correction', invoice_type: 'KOR', parent_invoice_id: 'f-0' }],
    ['nieudany odczyt oznaczeń', () => void (m.oznaczenia = null), {}],
  ])('bez przełącznika: %s', async (_nazwa, ustaw, faktura) => {
    ustaw();
    expect(await strona(faktura)).toEqual({});
  });

  it('korekta z importu bez faktury pierwotnej ma własny przełącznik, a karty obu mówią, że oznacza się ją osobno', async () => {
    // Import zapisuje korektę jako `regular` z typem KOR i bez faktury pierwotnej.
    expect(Object.keys(await strona({ invoice_kind: 'regular', invoice_type: 'KOR' }))).toHaveLength(1);
    expect(ekran.textContent).toContain('z importu, więc oznacza się ją osobno');
    await cleanup();
    await strona();
    expect(ekran.textContent).toContain('Korektę z importu oznacza się osobno');
  });

  it('faktura do paragonu: zdanie o raporcie z kasy zamiast przełącznika, który nic by nie zmienił', async () => {
    expect(await strona({ fa3_data: { receipt: { number: '12', date: '2026-05-20' }, ksefFp: true } })).toEqual({});
    expect(ekran.textContent).toContain('raportu z kasy');
  });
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
