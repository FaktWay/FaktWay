// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PytanieOKorekte } from '@/lib/ksiegowosc/korekty';

import { memoryDb, type Row } from './helpers/ponowienie-specjalne-baza';

/**
 * Z-076: pytanie o korektę na jej stronie. Prawdziwe są strona, formularz, akcja i `zapiszOdpowiedz`; atrapy: baza, rola,
 * wyłącznik i odczyt pytań, bo księgi o korekty jeszcze nie pytają (test niżej). Kiedy program pyta: `korekta-przyczyna-miesiac`, zapis w bazie: `rls-odpowiedzi-ksiegowe`.
 */

const FIRMA = '11111111-1111-4111-8111-111111111111';
const KOREKTA = '33333333-3333-4333-8333-333333333331';
const PYTANIE: PytanieOKorekte = {
  rodzaj: 'korekta', dotyczy: 'faktura', dotyczyId: KOREKTA, faktura: { numer: 'KOR/1', dataWystawienia: '2027-02-10', dataSprzedazy: null }, poprawia: 'FV/1',
  oOmylke: 'KOR/0', oNowa: null, okolicznosci: ['sprzedaż była na kasie fiskalnej'], przyczyna: null, odpowiedz: null, miesiace: ['2027-01', '2027-02'],
};

const m = vi.hoisted(() => ({ db: null as null | import('./helpers/ponowienie-specjalne-baza').MemoryDb, rola: 'accountant', wlaczony: true, biuro: true, forma: 'ryczalt', pytania: [] as unknown[], rpc: vi.fn(), rolaAkcji: vi.fn(), odswiez: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('next/cache', () => ({ revalidatePath: m.odswiez }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => m.db!.from(t), auth: { getUser: async () => ({ data: { user: { id: 'osoba' } }, error: null }) }, rpc: async () => ({ data: [], error: null }) }),
}));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireOrgRole: m.rolaAkcji }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), firmaMaBiuro: async () => m.biuro }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.wlaczony }), statusObszaru: () => ({ wlaczony: true }) }));
vi.mock('@/lib/ksiegowosc/sprzedaz-majatku', async (orig) => ({ ...(await orig<object>()), oznaczeniaDoPrzelacznikow: async () => null }));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({ ...(await orig<object>()), czytajWersjeProfilu: async () => [{ id: 'p1', validFrom: '2026-01-01', forma: m.forma, najem: false }] }));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<object>()),
  czytajEwidencje: async () => ({ ok: true, pytania: m.pytania }),
}));
vi.mock('@/lib/ksiegowosc/pytanie-korekty', async (orig) => ({ ...(await orig<object>()), czytajPytanieOKorekte: async () => m.pytania[0] ?? null }));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({ czytajKpir: async () => ({ ok: true, pytania: m.pytania }) }));
vi.mock('@/components/invoices/invoice-detail-view', () => ({ InvoiceDetailView: () => <p>widok faktury</p> }));

const { default: StronaFaktury } = await import('@/app/(dashboard)/invoices/[id]/page');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let korzen: Root;
let ekran: HTMLElement;
beforeEach(() => {
  Object.assign(m, { rola: 'accountant', wlaczony: true, biuro: true, forma: 'ryczalt', pytania: [PYTANIE] });
  m.rpc.mockResolvedValue({ data: { status: 'saved' }, error: null });
  m.rolaAkcji.mockResolvedValue({ supabase: { rpc: m.rpc }, tenantId: FIRMA, user: { id: 'osoba' }, role: 'accountant' });
  ekran = document.body.appendChild(document.createElement('div'));
  korzen = createRoot(ekran);
});
afterEach(async () => {
  await act(async () => korzen.unmount());
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

async function otworz(faktura: Row = {}) {
  m.db = memoryDb({
    invoices: [{ id: KOREKTA, tenant_id: FIRMA, direction: 'outgoing', internal_number: 'KOR/1', invoice_type: 'KOR', invoice_kind: 'regular', parent_invoice_id: null, issue_date: '2027-02-10', ksef_status: 'accepted', net_total: -1000, gross_total: -1230, currency: 'PLN', fa3_data: {}, seller_data: {}, buyer_data: {}, ...faktura }],
    memberships: [{ user_id: 'osoba', organization_id: FIRMA, status: 'active', role: m.rola }],
    upo_receipts: [], ksef_submissions: [], xml_documents: [],
  });
  const strona = (await StronaFaktury({ params: Promise.resolve({ id: KOREKTA }) })) as ReactElement;
  await act(async () => korzen.render(strona));
}
const zaznacz = (pole: string, nazwa: string) => {
  const grupa = [...ekran.querySelectorAll<HTMLElement>('[role="radiogroup"]')].find((g) => document.getElementById(g.getAttribute('aria-labelledby')!)?.textContent === pole)!;
  const wiersz = [...grupa.querySelectorAll('label')].find((l) => l.textContent === nazwa)!.parentElement!;
  return act(async () => wiersz.querySelector<HTMLElement>('[role="radio"]')!.click());
};
const zapisz = () => act(async () => ekran.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
const OKOLICZNOSCI = 'Czy zdarzyła się któraś z tych okoliczności?';
const OMYLKA = 'Czy cofana korekta KOR/0 była oczywistą omyłką?';

describe('pytanie o korektę na jej stronie', () => {
  it.each(['ryczalt', 'skala'])('księgowa firmy z biura odpowiada, %s: zapis idzie do bazy, a strona i księgi się odświeżają', async (forma) => {
    m.forma = forma;
    await otworz();
    expect(ekran.textContent).toContain('widok faktury');
    expect(ekran.textContent).toContain('zamienione cyfry');
    expect(ekran.textContent).not.toContain(OMYLKA);
    await zaznacz('Przyczyna korekty', 'Cofnięcie wcześniejszej błędnej korekty');
    await zaznacz(OMYLKA, 'Tak');
    await zaznacz(OKOLICZNOSCI, 'Nie');
    await zapisz();
    expect(m.rolaAkcji).toHaveBeenCalledWith(['owner', 'admin', 'accountant'], { expectedTenantId: FIRMA });
    expect(m.rpc).toHaveBeenCalledWith('odpowiedz_ksiegowa_zapisz', {
      p_firma: FIRMA, p_rodzaj: 'korekta', p_dotyczy: 'faktura', p_dotyczy_id: KOREKTA, p_odpowiedz: { przyczyna: 'cofniecie_korekty', omylka: 'tak', okolicznosci: 'nie' },
    });
    for (const sciezka of [`/invoices/${KOREKTA}`, '/reports/ewidencja', '/reports/ten-miesiac']) expect(m.odswiez).toHaveBeenCalledWith(sciezka);
  });

  it('dopóki księgi o korekty nie pytają, prawdziwy odczyt nie dotyka bazy i nie daje ani pytania, ani komunikatu', async () => {
    const { czytajPytanieOKorekte } = await vi.importActual<typeof import('@/lib/ksiegowosc/pytanie-korekty')>('@/lib/ksiegowosc/pytanie-korekty');
    const from = vi.fn(() => { throw new Error('odczyt roku'); });
    expect(await czytajPytanieOKorekte({ from } as never, FIRMA, { id: KOREKTA, dataWystawienia: '2027-02-10' })).toBeNull();
    expect(from).not.toHaveBeenCalled();
  });

  it('akcja strony zapisuje tylko odpowiedź o korektę: innego rodzaju pytania ani obcego pola nie przyjmie', async () => {
    const { odpowiedzOKorekteAction } = await import('@/app/actions/ksiegowosc-ewidencja');
    const dobre = { firma: FIRMA, korekta: KOREKTA, miesiac: '2027-02', odpowiedz: { przyczyna: 'nowa_okolicznosc', okolicznosci: 'nie' } };
    for (const zmiana of [{ rodzaj: 'okres_uslugi' }, { dotyczy: 'szablon' }]) expect(await odpowiedzOKorekteAction({ ...dobre, ...zmiana })).toMatchObject({ success: false });
    expect(await odpowiedzOKorekteAction({ ...dobre, odpowiedz: { okres: 'nie' } })).toMatchObject({ success: false });
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<PytanieOKorekte>]>([
    ['data sprzedaży w innym miesiącu niż wystawienie', { faktura: { ...PYTANIE.faktura, dataSprzedazy: '2027-03-01' }, miesiace: ['2027-01', '2027-02', '2027-03'] }],
    ['korekta ze stycznia do sprzedaży z grudnia', { faktura: { ...PYTANIE.faktura, dataWystawienia: '2027-01-05' }, miesiace: ['2026-12', '2027-01'] }],
    ['pytanie bez miesiąca wystawienia', { miesiace: ['2027-01'] }],
  ])('%s: odpowiedź trafia do pytania i się zapisuje', async (_, zmiana) => {
    m.pytania = [{ ...PYTANIE, przyczyna: 'nowa_okolicznosc', oOmylke: null, ...zmiana }];
    await otworz({ issue_date: zmiana.faktura?.dataWystawienia ?? PYTANIE.faktura.dataWystawienia });
    await zaznacz(OKOLICZNOSCI, 'Nie');
    await zapisz();
    expect(ekran.querySelector('[role="alert"]')).toBeNull();
    expect(m.rpc).toHaveBeenCalledWith('odpowiedz_ksiegowa_zapisz', expect.objectContaining({ p_dotyczy_id: KOREKTA, p_odpowiedz: { przyczyna: 'nowa_okolicznosc', okolicznosci: 'nie' } }));
  });

  it('niepełna odpowiedź: komunikat przy polu, bez zapisu', async () => {
    await otworz();
    await zaznacz(OKOLICZNOSCI, 'Nie');
    await zapisz();
    expect(ekran.querySelector('[role="alert"]')?.textContent).toBe('Brak przyczyny korekty.');
    await zaznacz('Przyczyna korekty', 'Cofnięcie wcześniejszej błędnej korekty');
    await zapisz();
    expect(ekran.querySelector('[role="alert"]')?.textContent).toBe('Brak odpowiedzi, czy korekta KOR/0 była oczywistą omyłką.');
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('przyczyna z korekty jest zaznaczona i da się ją zmienić, a przy nieudanym odczycie roku jest zdanie zamiast pustego miejsca', async () => {
    m.pytania = [{ ...PYTANIE, przyczyna: 'blad_w_dniu_sprzedazy', oOmylke: null }];
    await otworz();
    expect(ekran.textContent).toContain('Na korekcie jest przyczyna: Inny błąd');
    await zaznacz(OKOLICZNOSCI, 'Nie');
    await zapisz();
    expect(m.rpc).toHaveBeenLastCalledWith('odpowiedz_ksiegowa_zapisz', expect.objectContaining({ p_odpowiedz: { przyczyna: 'blad_w_dniu_sprzedazy', okolicznosci: 'nie' } }));
    await zaznacz('Przyczyna korekty', 'Błędny NIP nabywcy (korekta do zera i nowa faktura)');
    await zapisz();
    expect(m.rpc).toHaveBeenLastCalledWith('odpowiedz_ksiegowa_zapisz', expect.objectContaining({ p_odpowiedz: { przyczyna: 'bledny_nip', okolicznosci: 'nie' } }));
    m.pytania = [{ komunikat: 'Nie udało się odczytać danych.' }];
    await otworz();
    expect(ekran.textContent).toContain('do którego miesiąca należy ta korekta. Nie udało się odczytać danych.');
  });

  it.each<[string, () => void, Row]>([
    ['członek bez prawa do odpowiedzi', () => void (m.rola = 'member'), {}],
    ['wyłączony moduł', () => void (m.wlaczony = false), {}],
    ['program o nic nie pyta', () => void (m.pytania = []), {}],
    ['zwykła faktura', () => {}, { invoice_type: 'VAT' }],
    ['korekta nieprzyjęta w KSeF', () => {}, { ksef_status: 'rejected' }],
    ['korekta zakupu', () => {}, { direction: 'incoming' }],
  ])('%s: strona bez pytania', async (_, ustaw, faktura) => {
    ustaw();
    await otworz(faktura);
    expect(ekran.textContent).toContain('widok faktury');
    expect(ekran.querySelector('form')).toBeNull();
  });
});
