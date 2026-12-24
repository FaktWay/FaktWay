// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { zbudujEwidencje, type Ewidencja } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import type { StanWykonania } from '@/lib/ksiegowosc/wykonanie-zamowienia';
import { POWOD_ZALICZKA_CZEKA } from '@/lib/ksiegowosc/zaliczki';

import { memoryDb, type Row } from './helpers/ponowienie-specjalne-baza';

/** Z-107: prawdziwe są pole, akcja i strony; atrapy: baza, rola, wyłącznik i odczyt ksiąg. Zapis i odczyt stanu z bazy sprawdza `rls-zaliczki-wykonanie`. */

const FIRMA = '11111111-1111-4111-8111-111111111111';
const ZAL = '33333333-3333-4333-8333-333333333331';
const ZAL2 = '33333333-3333-4333-8333-333333333332';

const m = vi.hoisted(() => ({
  db: null as null | import('./helpers/ponowienie-specjalne-baza').MemoryDb,
  rola: 'accountant',
  wlaczony: true,
  stan: vi.fn(),
  profil: null as unknown,
  ksiegi: null as unknown,
  rpc: vi.fn(),
  odswiez: vi.fn(),
  rolaAkcji: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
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
vi.mock('@/lib/ksiegowosc/sprzedaz-majatku', async (orig) => ({ ...(await orig<object>()), oznaczeniaDoPrzelacznikow: async () => null }));
vi.mock('@/lib/ksiegowosc/wykonanie-zamowienia', () => ({ stanWykonania: m.stan }));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({ ...(await orig<object>()), czytajWersjeProfilu: async () => [m.profil] }));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({ ...(await orig<object>()), czytajEwidencje: async () => m.ksiegi }));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({ czytajKpir: async () => m.ksiegi }));
vi.mock('@/components/invoices/invoice-detail-view', () => ({ InvoiceDetailView: () => <p>widok faktury</p> }));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => null }));

const { DzienWykonaniaZamowienia } = await import('@/components/ksiegowosc/dzien-wykonania-zamowienia');
const { default: StronaFaktury } = await import('@/app/(dashboard)/invoices/[id]/page');
const { default: StronaEwidencji } = await import('@/app/(dashboard)/reports/ewidencja/page');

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
const pole = () => ekran.querySelector<HTMLInputElement>('input[type="date"]');
const kliknij = (nazwa: string) => act(async () => [...ekran.querySelectorAll('button')].find((b) => b.textContent === nazwa)!.click());
const wpisz = (dzien: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole(), dzien);
    pole()!.dispatchEvent(new Event('input', { bubbles: true }));
  });

const ta = { id: ZAL, nazwa: 'ZAL/1 z 15.12.2026', bruttoGr: 984_000, otrzymana: '2026-12-15' };
const druga = { id: ZAL2, nazwa: 'ZAL/2 z 04.01.2027', bruttoGr: 584_000, otrzymana: '2027-01-04' };
const calaCena: StanWykonania = { rodzaj: 'bez_dnia', ta, wartoscGr: 984_000, inne: [] };
const karta = (stan: StanWykonania) => <DzienWykonaniaZamowienia firma={FIRMA} stan={stan} dzis="2027-01-20" />;

beforeEach(() => {
  m.rola = 'accountant';
  m.wlaczony = true;
  m.stan.mockResolvedValue(calaCena);
  m.rpc.mockResolvedValue({ data: { status: 'saved' }, error: null });
  m.rolaAkcji.mockResolvedValue({ supabase: { rpc: m.rpc }, tenantId: FIRMA, user: { id: 'osoba' }, role: 'accountant' });
});
afterEach(async () => {
  await act(async () => korzen?.unmount());
  korzen = null;
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('pole dnia wykonania', () => {
  it('cała cena w jednej zaliczce: zapis dnia dla firmy karty, od otrzymania zaliczki do dziś', async () => {
    await render(karta(calaCena));
    expect([pole()?.min, pole()?.max]).toEqual(['2026-12-15', '2027-01-20']);
    await wpisz('2027-01-14');
    await kliknij('Zapisz');
    expect(m.rolaAkcji).toHaveBeenCalledWith(['owner', 'admin', 'accountant'], { expectedTenantId: FIRMA });
    expect(m.rpc).toHaveBeenCalledWith('zaliczki_wykonanie_zapisz', { p_firma: FIRMA, p_zaliczki: [ZAL], p_dzien: '2027-01-14' });
    expect(m.odswiez.mock.calls.flat()).toEqual([`/invoices/${ZAL}`, '/reports/ewidencja', '/reports/ten-miesiac']);
  });

  it('część ceny: bez pola, z odesłaniem do faktury rozliczającej; druga zaliczka na to samo zamówienie je odsłania', async () => {
    await render(karta({ rodzaj: 'bez_dnia', ta: { ...ta, bruttoGr: 400_000 }, wartoscGr: 984_000, inne: [druga] }));
    expect(pole()).toBeNull();
    expect(ekran.textContent).toMatch(/Potrzebna jest faktura rozliczająca.*po zgłoszeniu w Pomocy/);
    await act(async () => ekran.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    // Zamówienie nie jest wykonane przed ostatnią zaliczką.
    expect(pole()?.min).toBe('2027-01-04');
    await wpisz('2027-01-14');
    await kliknij('Zapisz');
    expect(m.rpc).toHaveBeenCalledWith('zaliczki_wykonanie_zapisz', { p_firma: FIRMA, p_zaliczki: [ZAL, ZAL2], p_dzien: '2027-01-14' });
  });

  it('zapisany dzień da się usunąć', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'cleared' }, error: null });
    await render(karta({ rodzaj: 'zapisany', dzien: '2027-01-14', zaliczki: [ta] }));
    expect(pole()?.value).toBe('2027-01-14');
    await kliknij('Usuń dzień');
    expect(m.rpc).toHaveBeenCalledWith('zaliczki_wykonanie_zapisz', { p_firma: FIRMA, p_zaliczki: [ZAL], p_dzien: null });
  });

  it.each<[string, StanWykonania, RegExp]>([
    ['faktura rozliczająca ma pierwszeństwo', { rodzaj: 'rozliczona', numer: 'ROZ/1' }, /rozlicza faktura ROZ\/1/],
    ['nieznana wartość zamówienia', { rodzaj: 'bez_wartosci' }, /po\s+zgłoszeniu w Pomocy/],
  ])('%s: zdanie zamiast pola', async (_nazwa, stan, zdanie) => {
    await render(karta(stan));
    expect([pole(), zdanie.test(ekran.textContent ?? '')]).toEqual([null, true]);
  });

  it.each<[string, () => void, RegExp]>([
    ['częściowa zaliczka zapisana wprost', () => void m.rpc.mockResolvedValue({ data: { status: 'refused', code: 'partial' }, error: null }), /dzień wykonania podaje faktura rozliczająca/],
    ['dzień przed zaliczką', () => void m.rpc.mockResolvedValue({ data: { status: 'refused', code: 'before_payment' }, error: null }), /wcześniejszy niż otrzymanie zaliczki/],
    ['błąd bazy', () => void m.rpc.mockResolvedValue({ data: null, error: { message: 'timeout' } }), /nic się nie zmieniło/],
    ['wyłączony moduł', () => void (m.wlaczony = false), /nie jest jeszcze dostępna/],
    ['zerwane połączenie', () => void m.rolaAkcji.mockRejectedValue(new Error('Failed to fetch')), /Nie wiemy, czy/],
  ])('%s: odmowa stoi przy polu', async (_nazwa, ustaw, komunikat) => {
    ustaw();
    await render(karta(calaCena));
    await wpisz('2027-01-14');
    await kliknij('Zapisz');
    expect(ekran.querySelector('[role="alert"]')?.textContent).toMatch(komunikat);
    expect(m.odswiez).not.toHaveBeenCalled();
  });
});

const NIC = () => {};
it.each<[string, () => void, Row, boolean]>([
  ['przyjęta zaliczka', NIC, {}, true],
  ['szkic zaliczki', NIC, { ksef_status: 'draft' }, false],
  ['zwykła faktura', NIC, { invoice_kind: 'regular', invoice_type: 'VAT' }, false],
  ['wyłączony moduł księgowości', () => void (m.wlaczony = false), {}, false],
  ['członek bez prawa zapisu', () => void (m.rola = 'member'), {}, false],
])('strona faktury, %s', async (_nazwa, ustaw, faktura, jest) => {
  ustaw();
  m.db = memoryDb({
    invoices: [{ id: ZAL, tenant_id: FIRMA, direction: 'outgoing', internal_number: 'ZAL/1', invoice_type: 'ZAL', invoice_kind: 'advance', parent_invoice_id: null, issue_date: '2026-12-15', ksef_status: 'accepted', ...faktura }],
    memberships: [{ user_id: 'osoba', organization_id: FIRMA, status: 'active', role: m.rola }],
    upo_receipts: [], ksef_submissions: [], xml_documents: [],
  });
  await render((await StronaFaktury({ params: Promise.resolve({ id: ZAL }) })) as ReactElement);
  expect(ekran.textContent).toContain('widok faktury');
  expect(ekran.textContent?.includes('Dzień wykonania zamówienia')).toBe(jest);
  if (jest) expect(m.stan).toHaveBeenCalledWith(expect.anything(), FIRMA, ZAL);
  else expect(m.stan).not.toHaveBeenCalled();
});

describe('karta pliku JPK', () => {
  const profil = (forma: WersjaProfilu['forma']): WersjaProfilu => ({
    id: 'p1', validFrom: '2026-01-01', forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false,
  });
  const czekajaceZPoprzednichLat = [{ numer: 'ZAL/1', dzien: '2026-12-15', powod: POWOD_ZALICZKA_CZEKA }];
  const strona = async () => render((await StronaEwidencji({ searchParams: Promise.resolve({ month: '1', year: '2027' }) })) as ReactElement);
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
    await strona();
    expect(ekran.textContent).toContain('czekają na wykonanie zamówienia: ZAL/1.');
    m.ksiegi = ksiega([]);
    await strona();
    expect(ekran.textContent).not.toContain('czekają na wykonanie');
  });
});
