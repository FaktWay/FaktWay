// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KSEF_RESEND_SOURCE_COLUMN_KEYS } from '@/lib/invoices/ksef-requeue-event';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, SKLADKI, wyliczenie } from './helpers/miesiac-klienta';

/**
 * Z-116: dokument otwarty z „Miesiąca klienta” ma powrót do tej strony. Prawdziwe są trzy strony
 * dokumentów, „Miesiąc klienta”, formularz kosztu, zapis i usunięcie kosztu oraz sprawdzenie biura.
 * Atrapą jest baza, sesja, nawigacja, przełączenie firmy i treść faktury oraz banku.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({
  flaga: true,
  biura: ['biuro-1'] as string[],
  biuroPada: false,
  baza: null as unknown,
  /** Odczyty bazy po kolei: tabele i funkcje, a przy fladze `flaga:<nazwa>`. */
  zapytania: [] as string[],
  odmowaZapisu: false,
  push: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  useRouter: () => ({ push: m.push, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [], get: () => undefined, set: () => {}, delete: () => {} }) }));
vi.mock('@supabase/ssr', () => ({ createServerClient: () => m.baza }));
vi.mock('sonner', () => ({ toast: m.toast }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: async () => ({ success: true }) }));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async (nazwa: string) => {
    m.zapytania.push(`flaga:${nazwa}`);
    return m.flaga;
  },
}));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: async () => wyliczenie(SKLADKI) }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({
  ...(await orig<object>()),
  requireUserAndActiveOrg: async () => ({ supabase: m.baza, user: { id: id(2) }, tenantId: id(1) }),
}));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({ supabase: m.baza, tenantId: id(1), user: { id: id(2) }, role: 'accountant' }),
}));
// Sekcje pod formularzem czytają same i mają własne testy (koszt-watek-strona, koszt-akceptacja-strona).
vi.mock('@/app/(dashboard)/expenses/[id]/_components/expense-thread', () => ({ ExpenseThread: () => null }));
vi.mock('@/app/(dashboard)/expenses/[id]/_components/expense-acceptance', () => ({ ExpenseAcceptance: () => null }));
vi.mock('@/components/invoices/invoice-detail-view', () => ({ InvoiceDetailView: () => <p>treść faktury</p> }));
vi.mock('@/components/bank/bank-view', () => ({ BankView: () => <p>treść banku</p> }));

const { default: MiesiacKlientaPage } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/page');
const { default: StronaKosztu } = await import('@/app/(dashboard)/expenses/[id]/page');
const { default: StronaFaktury } = await import('@/app/(dashboard)/invoices/[id]/page');
const { default: StronaBanku } = await import('@/app/(dashboard)/bank/page');

const T = id(1);
const MIESIAC_KLIENTA = `/biuro/klient/${T}?miesiac=2026-11`;
const KOSZT = `/expenses/${id(10)}`;
const FAKTURA = `/invoices/${id(61)}`;

const koszt = (n: number, o: Row = {}): Row => ({
  id: id(n), tenant_id: T, issue_date: '2026-11-10', seller_name: `Dostawca ${n}`, seller_nip: '5252241585', document_number: `FV/${n}`,
  net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23, vat_rate: '23', kpir_column: 'col_13', category_label: 'Pozostałe wydatki',
  categorization_method: 'manual', categorization_confidence: 1, is_deductible: true, is_reviewed: false, notes: null, source: 'manual',
  ksef_invoice_id: null, ocr_extracted_data: null, source_file_path: null, faktura: null, updated_at: '2026-11-10T10:00:00Z', ...o,
});
const korekta: Row = {
  ...Object.fromEntries(KSEF_RESEND_SOURCE_COLUMN_KEYS.map((kolumna) => [kolumna, null])),
  id: id(61), tenant_id: T, direction: 'outgoing', origin: 'app', ksef_status: 'accepted', ksef_environment: 'test', invoice_kind: 'correction',
  invoice_type: 'KOR', internal_number: 'KOR/61', issue_date: '2026-11-12', sale_date: null, net_total: '-50.05', currency: 'PLN', correction_cause: null,
};
/** Klient odpowiedział „nie wiem” na pytanie o przelew: wyjątek bez kosztu, który otwiera bank. */
const pytanie: Row = {
  id: id(20), tenant_id: T, kind: 'payment.unknown', status: 'done', expires_at: '2027-12-31T00:00:00Z', payload: { month: '2026-11' }, title: 'Co to za przelew?', created_at: '2026-11-20T10:00:00Z',
  executed_at: '2026-12-06T10:00:00Z',
};
/** Zgoda, która zamknęła kartę: ta sama chwila co `executed_at` (Z-109). */
const nieWiem: Row = {
  id: id(40), tenant_id: T, proposal_id: id(20), user_id: id(2), consumed_at: '2026-12-06T10:00:00Z',
  snapshot: { input: { value: 'nie_wiem' }, payload: { odpowiedzi: [{ id: 'inne', label: 'Inne' }, { id: 'nie_wiem', label: 'Nie wiem, zapytaj biuro' }] } },
};

let tabele: MemoryTables;

function ustawBaze() {
  const pamiec = memoryClient(tabele);
  const firma = { tenant_id: T, nazwa: 'Klient Testowy', nip: '1234567890', rodzaj: 'dzialalnosc', ksef_podlaczony: true, sprawdzone_wyjatki: [] };
  m.baza = {
    auth: { getUser: async () => ({ data: { user: { id: id(2) } }, error: null }) },
    rpc: (nazwa: string) => {
      m.zapytania.push(nazwa);
      if (nazwa === 'moje_biura') return Promise.resolve(m.biuroPada ? { data: null, error: { message: 'awaria' } } : { data: m.biura, error: null });
      if (nazwa === 'moi_klienci_biura') return memoryClient({ w: [{ tenant_id: T, biuro_id: id(3), rodzaj: 'dzialalnosc' }] }).from('w').select();
      if (nazwa === 'biuro_stan_miesiaca') return Promise.resolve({ data: [firma], error: null });
      if (nazwa === 'bank_operations') {
        return Promise.resolve({ data: { pending: [], decided: [], accounts: [], pending_total: 0, confirmed_total: 0, skipped_total: 0 }, error: null });
      }
      return Promise.resolve({ data: [], error: null });
    },
    from: (tabela: string) => {
      m.zapytania.push(tabela);
      const q = pamiec.from(tabela) as unknown as Record<string, unknown>;
      q.returns = () => q;
      const update = q.update as (p: Row) => unknown;
      q.update = (p: Row) => (m.odmowaZapisu ? odmowa() : update(p));
      return q;
    },
  };
}
const odmowa = () => {
  const q: Record<string, unknown> = { eq: () => q, select: () => q, maybeSingle: async () => ({ data: null, error: { message: 'Baza odmówiła zapisu' } }) };
  return q;
};

let host: HTMLDivElement;
let root: Root;

/** Otwiera adres tak jak router: ścieżka wybiera stronę, a parametry idą do `searchParams`. */
async function otworz(adres: string) {
  const url = new URL(adres, 'https://faktway.test');
  const [, pierwszy, drugi, trzeci] = url.pathname.split('/');
  const searchParams = Promise.resolve(Object.fromEntries([...new Set(url.searchParams.keys())].map((k) => {
    const wartosci = url.searchParams.getAll(k);
    return [k, wartosci.length > 1 ? wartosci : wartosci[0]!];
  })));
  let element: ReactNode;
  if (pierwszy === 'expenses') element = await StronaKosztu({ params: Promise.resolve({ id: drugi! }), searchParams });
  else if (pierwszy === 'invoices') element = await StronaFaktury({ params: Promise.resolve({ id: drugi! }), searchParams });
  else if (pierwszy === 'bank') element = await StronaBanku({ searchParams });
  else if (pierwszy === 'biuro') element = await MiesiacKlientaPage({ params: Promise.resolve({ tenantId: trzeci! }), searchParams });
  else throw new Error(`Test nie zna strony ${adres}`);
  await act(async () => root.render(<div key={adres}>{element}</div>));
}
const przycisk = (nazwa: string) =>
  [...host.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim().startsWith(nazwa));
const kliknij = (nazwa: string) => act(async () => przycisk(nazwa)!.click());
const link = (tekst: string) => [...host.querySelectorAll('a')].find((a) => a.textContent?.trim() === tekst)?.getAttribute('href') ?? null;
const powrot = () => link('Miesiąc klienta');
const wyjatki = () => [...host.querySelectorAll('ul[aria-labelledby="wyjatki"] li p:first-child')].map((p) => p.textContent);
/** Adres, pod który poszła przeglądarka: dokładnie jedno przejście od ostatniego odczytu. */
const przejscie = (): string => {
  expect(m.push).toHaveBeenCalledOnce();
  const [[adres]] = m.push.mock.calls as [[string]];
  m.push.mockClear();
  return adres;
};
/** „Miesiąc klienta”, a w nim „Otwórz …” przy wyjątku o tym tytule. */
async function otworzZWyjatku(etykieta: string): Promise<void> {
  await otworz(MIESIAC_KLIENTA);
  await kliknij(etykieta);
  await otworz(przejscie());
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  Object.assign(m, { flaga: true, biura: ['biuro-1'], biuroPada: false, odmowaZapisu: false, zapytania: [] });
  tabele = {
    expenses: [koszt(10), koszt(11)],
    invoices: [{ ...korekta }],
    flo_proposals: [pytanie],
    flo_approvals: [nieWiem],
    tax_profiles: [{ id: id(50), tenant_id: T, valid_from: '2026-01-01', forma: 'ryczalt' }],
  };
  ustawBaze();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const DO_OPISANIA = 'Koszt do opisania: Dostawca 10';
/** Zwykły ekran kosztu: jedyny powrót prowadzi do listy, a zapis też tam przechodzi. */
async function toZwyklyEkranKosztu() {
  expect(powrot()).toBeNull();
  expect(link('Wydatki')).toBe('/expenses');
  await kliknij('Zaakceptuj');
  expect(przejscie()).toBe('/expenses');
}

describe('koszt otwarty z wyjątku za listopad 2026 r.', () => {
  it('ma u góry powrót do tej firmy i miesiąca zamiast powrotu do listy „Wydatki”', async () => {
    await otworzZWyjatku(`Otwórz dokument: ${DO_OPISANIA}`);
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    expect(host.querySelector('a')?.textContent?.trim()).toBe('Miesiąc klienta');
    expect(link('Wydatki')).toBeNull();
  });

  it('„Zaakceptuj” wraca na stronę miesiąca, na której tego kosztu nie ma już do opisania', async () => {
    await otworzZWyjatku(`Otwórz dokument: ${DO_OPISANIA}`);
    await kliknij('Zaakceptuj');
    expect(m.toast.error).not.toHaveBeenCalled();
    const cel = przejscie();
    expect(cel).toBe(MIESIAC_KLIENTA);
    await otworz(cel);
    expect(wyjatki()).not.toContain(DO_OPISANIA);
    expect(wyjatki()).toContain('Koszt do opisania: Dostawca 11');
  });

  it('„Zapisz zmiany” w opisanym koszcie wraca tam samo', async () => {
    tabele.expenses![0]!.is_reviewed = true;
    await otworz(`${KOSZT}?miesiac=2026-11`);
    await kliknij('Zapisz zmiany');
    expect(przejscie()).toBe(MIESIAC_KLIENTA);
  });

  it('usunięcie kosztu wraca tam samo, a kosztu nie ma na liście', async () => {
    await otworzZWyjatku(`Otwórz dokument: ${DO_OPISANIA}`);
    await kliknij('Usuń wydatek');
    const cel = przejscie();
    expect(cel).toBe(MIESIAC_KLIENTA);
    await otworz(cel);
    expect(wyjatki()).not.toContain(DO_OPISANIA);
  });

  it('koszt otwarty z sekcji „Samochód z innego kraju UE” ma ten sam powrót', async () => {
    tabele.pojazdy_z_ue = [{ tenant_id: T, expense_id: id(10), stan: 'czeka', fakty: {}, fakty_zmieniono_o: null }];
    await otworzZWyjatku('Otwórz koszt za samochód: FV/10');
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    await kliknij('Zaakceptuj');
    expect(przejscie()).toBe(MIESIAC_KLIENTA);
  });

  it('odmowa zapisu zostawia wpisane dane, komunikat i powrót', async () => {
    await otworzZWyjatku(`Otwórz dokument: ${DO_OPISANIA}`);
    const pole = [...host.querySelectorAll('input')].find((i) => i.value === 'Dostawca 10')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole, 'Dostawca poprawiony');
      pole.dispatchEvent(new Event('input', { bubbles: true }));
    });
    m.odmowaZapisu = true;
    await kliknij('Zaakceptuj');
    expect(m.toast.error).toHaveBeenCalledExactlyOnceWith('Baza odmówiła zapisu');
    expect(m.push).not.toHaveBeenCalled();
    expect(pole.isConnected && pole.value).toBe('Dostawca poprawiony');
    expect(powrot()).toBe(MIESIAC_KLIENTA);
  });
});

describe('faktura i bank', () => {
  it.each([
    ['faktura z wyjątku „korekta bez przyczyny”', 'Otwórz dokument: Korekta bez przyczyny: KOR/61', 'treść faktury'],
    ['ekran „Bank” z pytania o przelew', 'Otwórz bank: Klient nie zna odpowiedzi', 'treść banku'],
  ])('%s: ten sam powrót w linii nad treścią', async (_opis, etykieta, tresc) => {
    await otworzZWyjatku(etykieta);
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    expect(host.textContent?.indexOf('Miesiąc klienta')).toBeLessThan(host.textContent!.indexOf(tresc));
  });

  it.each([[FAKTURA, 'treść faktury'], ['/bank', 'treść banku']])('%s bez parametru: sama treść i ani jednego pytania o biuro', async (adres, tresc) => {
    await otworz(adres);
    expect(host.textContent).toContain(tresc);
    expect(host.querySelector('a')).toBeNull();
    expect(m.zapytania).not.toContain('moje_biura');
    expect(m.zapytania).not.toContain('flaga:biuroEnabled');
  });
});

describe('zwykły ekran', () => {
  /** Odczyty strony kosztu sprzed Z-116, spisane z kodu na `main`. */
  const ODCZYTY_KOSZTU = [
    'expenses', 'expense_receipt_matches', 'expense_receipt_matches', 'expense_ksef_copies', 'expense_ksef_copies', 'pojazd_z_ue_stan', 'zakupy_z_zagranicy',
  ];

  it('koszt z listy „Wydatki”: powrót, przejście po zapisie i odczyty bazy jak przed Z-116', async () => {
    await otworz(KOSZT);
    expect(m.zapytania).toEqual(ODCZYTY_KOSZTU);
    await toZwyklyEkranKosztu();
  });

  it.each([
    ['miesiąc, którego nie ma', '2026-13'],
    ['tekst', 'listopad'],
    ['pusty', ''],
    ['przyszły', '2027-01'],
    ['pełny adres', encodeURIComponent('https://example.com/biuro')],
    ['adres bez protokołu', encodeURIComponent('//example.com')],
    ['miesiąc z doklejonym adresem', encodeURIComponent('2026-11/../../example')],
    ['podany dwa razy', '2026-11&miesiac=2026-11'],
  ])('parametr %s: jak bez parametru, bez dodatkowego odczytu', async (_opis, wartosc) => {
    await otworz(`${KOSZT}?miesiac=${wartosc}`);
    expect(m.zapytania).toEqual(ODCZYTY_KOSZTU);
    await toZwyklyEkranKosztu();
    for (const adres of [FAKTURA, '/bank']) {
      await otworz(`${adres}?miesiac=${wartosc}`);
      expect(host.querySelector('a'), adres).toBeNull();
    }
  });

  it('bieżący miesiąc liczy się według Polski (RP-MIES-01): grudzień daje powrót od północy w Warszawie', async () => {
    vi.setSystemTime(new Date('2026-11-30T22:59:59Z'));
    await otworz(`${KOSZT}?miesiac=2026-12`);
    expect(powrot()).toBeNull();
    vi.setSystemTime(new Date('2026-11-30T23:00:00Z'));
    await otworz(`${KOSZT}?miesiac=2026-12&chwila=pozniej`);
    expect(powrot()).toBe(`/biuro/klient/${T}?miesiac=2026-12`);
  });

  it.each<[string, () => void]>([
    ['osoba spoza biura', () => void (m.biura = [])],
    ['wyłączona flaga biuroEnabled', () => void (m.flaga = false)],
    ['nieudane sprawdzenie biura', () => void (m.biuroPada = true)],
  ])('%s: poprawny miesiąc też nie daje powrotu', async (_opis, ustaw) => {
    ustaw();
    await otworz(`${KOSZT}?miesiac=2026-11`);
    await toZwyklyEkranKosztu();
    for (const adres of [FAKTURA, '/bank']) {
      await otworz(`${adres}?miesiac=2026-11`);
      expect(host.querySelector('a'), adres).toBeNull();
    }
  });
});
