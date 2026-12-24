// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SprawaPojazdu } from '@/lib/biuro/pojazdy-z-ue-fakty';
import { czytajFakty, type FaktyPojazdu } from '@/lib/ksiegowosc/pojazd-z-ue-fakty';

/**
 * Z-095: sekcja „Samochód z innego kraju UE” w „Miesiącu klienta”. Atrapą jest baza, dostęp do panelu
 * i nawigacja; formularz, akcja, schemat i terminy są prawdziwe. Dostęp do zapisu sprawdza
 * na prawdziwej bazie tests/rls-pojazdy-z-ue.test.ts.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({ rpc: vi.fn(), refresh: vi.fn(), sukces: vi.fn(), blad: vi.fn(), dostep: true }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh, push: () => {} }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('sonner', () => ({ toast: { error: m.blad, success: m.sukces } }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: vi.fn() }));
vi.mock('@/lib/biuro/dostep', () => ({ maDostepDoBiura: async () => m.dostep }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: async () => ({ supabase: { rpc: m.rpc } }) }));

const { PojazdyZUe } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/_components/pojazdy-z-ue');

const TENANT = '00950095-0000-4000-8000-000000000001';
const KOSZT = '00950095-0000-4000-8000-000000000002';
/** Grupa I z reguły R-0095-v7: nowy samochód z 18.01.2027. */
const KOMPLET: FaktyPojazdu = {
  ...czytajFakty({}),
  kraj: 'DE', doPolski: 'tak', sprzedawca: 'firma_vat', numerSprzedawcy: 'DE123456789', jednaFaktura: 'tak', podatekNaFakturze: 'bez_vat', aukcja: 'nie',
  naKlienta: 'tak', uzywanie: 'firma', rodzaj: 'osobowy', pojemnosc: 1998, moc: 110.5, przebieg: 15, odbior: '2027-01-18', faktura: '2027-01-18',
  rozliczanieVat: 'co_miesiac', klientVatUe: 'przed_zakupem', numerKlienta: 'PL1234567890', podalNumer: 'tak', rejestracjaWPolsce: 'tak',
};
const sprawa = (o: Partial<SprawaPojazdu> = {}): SprawaPojazdu => ({
  expenseId: KOSZT, stan: 'czeka', data: '2027-01-18', dokument: 'RE-18', fakty: czytajFakty({}), zmienionoO: null, ...o,
});

let host: HTMLDivElement;
let root: Root;
const pokaz = (sprawy: SprawaPojazdu[] | null) => act(async () => root.render(<PojazdyZUe tenantId={TENANT} nazwa="Klient Testowy" sprawy={sprawy} />));
const pole = (nazwa: string) => host.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${nazwa}"]`)!;
const wpisz = (nazwa: string, wartosc: string) =>
  act(async () => {
    const el = pole(nazwa);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, wartosc);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
const przycisk = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const zapisz = () => act(async () => przycisk().click());
const lista = (nazwa: string) => [...host.querySelectorAll(`ul[aria-label="${nazwa}"] li`)].map((li) => li.textContent);

beforeEach(() => {
  for (const f of [m.rpc, m.refresh, m.sukces, m.blad]) f.mockReset();
  m.dostep = true;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('co widać', () => {
  it('bez faktów: zdanie o 14 dniach, powody i lista spraw, bez terminów', async () => {
    await pokaz([sprawa()]);
    expect(host.textContent).toContain('Część terminów przy takim zakupie to tylko 14 dni');
    expect(lista('Terminy')).toEqual([]);
    expect(lista('Dlaczego nie ma terminów').length).toBeGreaterThan(10);
    expect(lista('Sprawy dla biura')).toHaveLength(5);
  });

  it('z kompletem faktów: terminy, a lista spraw zostaje, także po załatwieniu', async () => {
    await pokaz([sprawa({ fakty: KOMPLET, stan: 'zalatwione' })]);
    expect(lista('Terminy')).toEqual(['JPK_V7Mdo 25.02.2027', 'Zapłata VATdo 25.02.2027', 'VAT-23 Z kopią faktury.do 25.02.2027', 'Informacja podsumowująca VAT-UEdo 25.02.2027']);
    expect(lista('Sprawy dla biura')).toHaveLength(5);
    expect(host.textContent).toContain('Sprawa załatwiona. VAT i JPK_V7M z tym zakupem rozlicza się poza FaktWay');
  });

  it('kwot nie ma nigdzie, a każde pytanie ma odpowiedź „Nie wiem”', async () => {
    await pokaz([sprawa({ fakty: KOMPLET })]);
    expect(host.textContent).not.toMatch(/\d\s*(?:zł|PLN|EUR|€|%)/);
    const listy = [...host.querySelectorAll('select')];
    expect(listy.every((s) => s.options[0]?.value === '' && s.options[0].text === 'Nie wiem')).toBe(true);
    expect(listy.length + host.querySelectorAll('form input').length).toBe(Object.keys(KOMPLET).length);
    expect(host.textContent).toContain('Puste pole znaczy „nie wiem”');
  });
});

describe('zapis', () => {
  it('wysyła komplet faktów ze znacznikiem, a następny zapis używa znacznika z odpowiedzi', async () => {
    await pokaz([sprawa({ fakty: KOMPLET, zmienionoO: 'z1' })]);
    expect(przycisk().disabled).toBe(true);
    await wpisz('kraj', 'FR');
    await wpisz('moc', '99,5');
    await wpisz('vin', '');
    expect(host.textContent).toContain('Zmiany nie są zapisane, a terminy wyżej są z ostatniego zapisu.');
    m.rpc.mockResolvedValueOnce({ data: { status: 'zapisano', zmieniono_o: 'z2' }, error: null });
    await zapisz();
    expect(m.rpc).toHaveBeenCalledExactlyOnceWith('biuro_pojazd_z_ue_zapisz_fakty', {
      p_tenant: TENANT, p_expense_id: KOSZT, p_fakty: { ...KOMPLET, kraj: 'FR', moc: 99.5 }, p_znane: 'z1',
    });
    expect(m.sukces).toHaveBeenCalledOnce();
    expect(przycisk().disabled).toBe(true);
    await wpisz('kraj', 'IT');
    m.rpc.mockResolvedValueOnce({ data: { status: 'zapisano', zmieniono_o: 'z3' }, error: null });
    await zapisz();
    expect(m.rpc.mock.lastCall?.[1]).toMatchObject({ p_znane: 'z2' });
  });

  it.each<[string, () => void, RegExp]>([
    ['brak dostępu do firmy', () => m.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'x' } }), /Nie masz już dostępu do tej firmy/],
    ['błąd bazy', () => m.rpc.mockResolvedValue({ data: null, error: { message: 'x' } }), /Nie udało się zapisać/],
    ['ktoś zapisał wcześniej', () => m.rpc.mockResolvedValue({ data: { status: 'zmienione' }, error: null }), /Ktoś zapisał te fakty w międzyczasie/],
    ['koszt bez sprawy', () => m.rpc.mockResolvedValue({ data: { status: 'nie_ma_sprawy' }, error: null }), /nie jest już oznaczony/],
    ['wyłączony panel', () => { m.dostep = false; }, /Panel biura jest niedostępny/],
  ])('odmowa zostawia wpisane dane: %s', async (_opis, ustaw, komunikat) => {
    ustaw();
    await pokaz([sprawa()]);
    await wpisz('marka', 'Testowa');
    await zapisz();
    expect(m.blad).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(komunikat));
    expect(m.sukces).not.toHaveBeenCalled();
    expect(pole('marka').value).toBe('Testowa');
    expect(przycisk().disabled).toBe(false);
  });

  it('zła liczba nie wychodzi z formularza i nie zmienia się w „nie wiem”', async () => {
    await pokaz([sprawa()]);
    await wpisz('przebieg', 'ok. 6 tys.');
    await zapisz();
    expect(m.rpc).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Potrzebna jest sama liczba.');
    expect(pole('przebieg').value).toBe('ok. 6 tys.');
  });

  it('cudzy zapis w międzyczasie: jego odpowiedzi wchodzą w pola, których nikt tu nie zmienił', async () => {
    await pokaz([sprawa()]);
    await wpisz('marka', 'Moja');
    await pokaz([sprawa({ fakty: { ...czytajFakty({}), marka: 'Cudza', model: 'Cudzy' }, zmienionoO: 'z9' })]);
    expect([pole('marka').value, pole('model').value]).toEqual(['Moja', 'Cudzy']);
    m.rpc.mockResolvedValue({ data: { status: 'zapisano', zmieniono_o: 'z10' }, error: null });
    await zapisz();
    expect(m.rpc.mock.lastCall?.[1]).toMatchObject({ p_znane: 'z9', p_fakty: { marka: 'Moja', model: 'Cudzy' } });
  });
});
