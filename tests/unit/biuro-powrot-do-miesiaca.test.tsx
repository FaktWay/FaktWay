// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KSEF_RESEND_SOURCE_COLUMN_KEYS } from '@/lib/invoices/ksef-requeue-event';
import { zbudujEwidencje, type FakturaEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import { parametryRoku } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { tenMiesiac } from '@/lib/ksiegowosc/ten-miesiac';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, powiazanie, SKLADKI, wyliczenie, WYNIK_RYCZALTU } from './helpers/miesiac-klienta';

/**
 * Z-116: dokument otwarty z „Miesiąca klienta” ma powrót do tej strony. Prawdziwe są trzy strony
 * dokumentów, „Miesiąc klienta”, formularz kosztu, zapis i usunięcie kosztu oraz sprawdzenie biura.
 * Atrapą jest baza, sesja, nawigacja, przełączenie firmy i treść faktury oraz banku.
 * Z-177: razem z miesiącem wracają filtry listy klientów, a po zmianie firmy w menu konta powrotu do cudzego miesiąca nie ma.
 * Z-148: tak samo „Wydatki” i „Ewidencja” otwarte z panelu. Powód braku kwoty daje prawdziwy silnik miesiąca.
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
  wyliczenie: null as unknown,
  ewidencja: null as unknown,
  kpir: null as unknown,
  /** Czy zalogowany pracuje w biurze firmy kosztu (`widziKwotyBiura`). */
  biuroFirmy: true,
  /** Odpowiedź `pojazd_z_ue_stan` (00258): od niej zależy, czy koszt ma pytanie o sprzedawcę. */
  stanPojazdu: [] as unknown[],
  sekcjaAkceptacji: null as unknown,
  /** Firma z menu konta: klient biura albo inna firma pracownika. */
  aktywna: '',
  push: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  usePathname: () => '/biuro/klienci',
  useSearchParams: () => new URLSearchParams(window.location.search),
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
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: async () => m.wyliczenie }));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({ ...(await orig<object>()), czytajEwidencje: async () => m.ewidencja }));
vi.mock('@/lib/ksiegowosc/kpir-dane', async (orig) => ({ ...(await orig<object>()), czytajKpir: async () => m.kpir }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), widziKwotyBiura: async () => m.biuroFirmy }));
vi.mock('@/lib/expenses/acceptance-load', () => ({
  loadExpenseAcceptance: async () => ({ ok: true, decidedByLabel: null, state: { currentFingerprint: 'f', decision: null, reason: null, decidedBy: null, decidedAt: null, isCurrent: false } }),
}));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({
  ...(await orig<object>()),
  requireUserAndActiveOrg: async () => ({ supabase: m.baza, user: { id: id(2) }, tenantId: id(1) }),
}));
// Z-156: strona kosztu sprawdza kluczem serwisowym, czy kwotę „VAT do odliczenia” ustalił człowiek (`audit_logs`).
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.baza }));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({ supabase: m.baza, tenantId: m.aktywna, user: { id: id(2) }, role: 'accountant' }),
}));
// Sekcje pod formularzem czytają same i mają własne testy (koszt-watek-strona, koszt-akceptacja-strona).
vi.mock('@/app/(dashboard)/expenses/[id]/_components/expense-thread', () => ({ ExpenseThread: () => null }));
// Komponent serwerowy z zapytaniem: strona podaje mu dane, a test renderuje jego prawdziwą treść (`akceptacja`).
vi.mock('@/app/(dashboard)/expenses/[id]/_components/expense-acceptance', async (orig) => ({
  ...(await orig<object>()),
  ExpenseAcceptance: (dane: unknown) => {
    m.sekcjaAkceptacji = dane;
    return null;
  },
}));
// Prawdziwa tabela, a nad nią numery dokumentów w kolejności z serwera.
vi.mock('@/components/expenses/finora/expenses-table', async (orig) => {
  const { ExpensesTable } = await orig<typeof import('@/components/expenses/finora/expenses-table')>();
  return {
    ExpensesTable: (p: Parameters<typeof ExpensesTable>[0]) => <><p>lista: {p.expenses.map((e) => e.document_number).join(', ')}</p><ExpensesTable {...p} /></>,
  };
});
// Lista miesięcy otwiera się tylko w przeglądarce; link pokazuje adres, który prawdziwy wybór daje dla października.
vi.mock('@/components/expenses/finora/month-selector', async (orig) => {
  const { monthHref } = await orig<typeof import('@/components/expenses/finora/month-selector')>();
  return {
    default: ({ month, basePath, query = 'miesiac', dodatek }: { month: string; basePath: string; query?: 'miesiac' | 'month-year'; dodatek?: string }) => (
      <p data-miesiac={month}><a href={monthHref(basePath, '2026-10', query, dodatek)}>inny miesiąc</a></p>
    ),
  };
});
vi.mock('@/components/invoices/invoice-detail-view', () => ({ InvoiceDetailView: () => <p>treść faktury</p> }));
vi.mock('@/components/bank/bank-view', () => ({ BankView: () => <p>treść banku</p> }));

const { default: KlienciPage } = await import('@/app/(dashboard)/biuro/klienci/page');
const { default: MiesiacKlientaPage } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/page');
const { default: StronaKosztu } = await import('@/app/(dashboard)/expenses/[id]/page');
const { default: StronaNowegoKosztu } = await import('@/app/(dashboard)/expenses/new/page');
const { default: StronaFaktury } = await import('@/app/(dashboard)/invoices/[id]/page');
const { default: StronaBanku } = await import('@/app/(dashboard)/bank/page');
const { default: StronaWydatkow } = await import('@/app/(dashboard)/(koszty)/expenses/page');
const { default: StronaEwidencji } = await import('@/app/(dashboard)/reports/ewidencja/page');
const { ExpenseAcceptanceContent } = await import('@/app/(dashboard)/expenses/[id]/_components/expense-acceptance');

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
/** Klient odpowiedział „nie wiem” na pytanie o przelew: wyjątek bez kosztu, więc bez przycisku do otwarcia (Z-136). */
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
/** Numer kosztu, który zakłada zapis formularza. */
const NOWY = 30;

function ustawBaze() {
  const pamiec = memoryClient(tabele);
  const firma = {
    tenant_id: T, nazwa: 'Klient Testowy', nip: '1234567890', rodzaj: 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0, najstarszy_miesiac_pytan: null,
    koszty_do_opisania: 0, dokumenty: 2, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: null, dokumenty_komplet_kto: null, sprawdzone_wyjatki: [],
    zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null,
  };
  m.baza = {
    auth: { getUser: async () => ({ data: { user: { id: id(2) } }, error: null }) },
    rpc: (nazwa: string, args: Row = {}) => {
      m.zapytania.push(nazwa);
      // Skutek funkcji 00212: źródło, firma i osoba z sesji, pozostałe pola z argumentów `p_*`.
      if (nazwa === 'expense_create_manual') {
        tabele.expenses!.push(koszt(NOWY, { created_by: id(2), created_at: new Date().toISOString(), is_reviewed: true, ...Object.fromEntries(Object.entries(args).map(([k, v]) => [k.slice(2), v])) }));
        return Promise.resolve({ data: id(NOWY), error: null });
      }
      if (nazwa === 'pojazd_z_ue_stan') return Promise.resolve({ data: m.stanPojazdu, error: null });
      if (nazwa === 'moje_biura') return Promise.resolve(m.biuroPada ? { data: null, error: { message: 'awaria' } } : { data: m.biura, error: null });
      // Jak w bazie: osoba spoza biura dostaje pustą listę, a warunek na firmę zawęża ją dopiero w zapytaniu.
      if (nazwa === 'moi_klienci_biura') {
        if (m.biuroPada) return { eq: () => Promise.resolve({ data: null, error: { message: 'awaria' } }) };
        return memoryClient({ w: m.biura.length === 0 ? [] : [{ tenant_id: T, biuro_id: id(3), rodzaj: 'dzialalnosc' }] }).from('w').select();
      }
      // Dwie osoby w biurze, więc lista ma widok „Moi” (Z-180); klienta prowadzi zalogowany.
      if (nazwa === 'biuro_osoby') {
        const osoby = [{ user_id: id(2), nazwa: 'Osoba Testowa', ja: true, firmy: [T] }, { user_id: id(8), nazwa: 'Druga Osoba', ja: false, firmy: [] }];
        return Promise.resolve({ data: osoby.map((o) => ({ biuro_id: id(3), rola: 'pracownik', widok: null, ...o })), error: null });
      }
      if (nazwa === 'biuro_klienci_bez_dostepu') return Promise.resolve({ data: 0, error: null });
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
  // Lista klientów czyta szukaną nazwę wprost z paska adresu.
  window.history.replaceState(null, '', `${url.pathname}${url.search}`);
  let element: ReactNode;
  if (pierwszy === 'expenses' && !drugi) element = await StronaWydatkow({ searchParams });
  else if (pierwszy === 'reports' && drugi === 'ewidencja') element = await StronaEwidencji({ searchParams });
  else if (pierwszy === 'expenses' && drugi === 'new') element = await StronaNowegoKosztu({ searchParams });
  else if (pierwszy === 'expenses') element = await StronaKosztu({ params: Promise.resolve({ id: drugi! }), searchParams });
  else if (pierwszy === 'invoices') element = await StronaFaktury({ params: Promise.resolve({ id: drugi! }), searchParams });
  else if (pierwszy === 'bank') element = await StronaBanku({ searchParams });
  else if (pierwszy === 'biuro' && drugi === 'klienci') element = await KlienciPage({ searchParams });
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
  Object.assign(m, { aktywna: T, flaga: true, biura: ['biuro-1'], biuroPada: false, odmowaZapisu: false, zapytania: [], wyliczenie: wyliczenie(SKLADKI), ewidencja: null, kpir: null, biuroFirmy: true, stanPojazdu: [] });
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
    // Do Z-076 stała tu korekta bez przyczyny; teraz ma pytanie w ewidencji, a wyjątkiem jest faktura bez przyjęcia w KSeF.
    ['faktura z wyjątku „bez przyjęcia w KSeF”', () => {
      Object.assign(tabele.invoices![0]!, { ksef_status: 'rejected', ksef_environment: null });
      return otworzZWyjatku('Otwórz dokument: Faktura bez przyjęcia w KSeF: KOR/61');
    }, 'treść faktury'],
    // Od Z-136 pozycja o przelewie nie otwiera banku, ale adres z miesiącem, np. z otwartej karty przeglądarki, dalej ma powrót.
    ['ekran „Bank” z miesiącem w adresie', () => otworz('/bank?miesiac=2026-11'), 'treść banku'],
  ])('%s: ten sam powrót w linii nad treścią', async (_opis, wejdz, tresc) => {
    await wejdz();
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    expect(host.textContent?.indexOf('Miesiąc klienta')).toBeLessThan(host.textContent!.indexOf(tresc));
  });

  it.each([[FAKTURA, 'treść faktury'], ['/bank', 'treść banku']])('%s bez parametru: sama treść i ani jednego pytania o biuro', async (adres, tresc) => {
    await otworz(adres);
    expect(host.textContent).toContain(tresc);
    expect(host.querySelector('a')).toBeNull();
    expect(m.zapytania).not.toContain('moi_klienci_biura');
    expect(m.zapytania).not.toContain('moje_biura');
    expect(m.zapytania).not.toContain('flaga:biuroEnabled');
  });
});

describe('zwykły ekran', () => {
  /** Odczyty strony kosztu sprzed Z-116, spisane z kodu na `main`; od Z-156 dochodzi zwolnienie z VAT (`tenants`) dla pola „VAT do odliczenia”. */
  const ODCZYTY_KOSZTU = [
    'expenses', 'expense_receipt_matches', 'expense_receipt_matches', 'expense_ksef_copies', 'expense_ksef_copies', 'pojazd_z_ue_stan', 'zakupy_z_zagranicy', 'tenants',
  ];

  it('koszt z listy „Wydatki”: powrót, przejście po zapisie i odczyty bazy bez miesiąca klienta', async () => {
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

describe('Ewidencja z powodu braku kwoty (Z-148)', () => {
  const PROFIL: WersjaProfilu = {
    id: 'p1', validFrom: '2026-01-01', forma: 'ryczalt', stawkaDomyslna: 1200, zusEtap: 'pelny', zusOd: null, chorobowe: true, nrsZus: null, najem: false,
  };
  /** Faktura w euro bez kursu NBP: brak w księdze w miesiącu faktury. */
  const bezKursu = (dzien: string): FakturaEwidencji => ({
    id: `f-${dzien}`, numer: `FV/${dzien}`, dataWystawienia: dzien, dataSprzedazy: dzien, rodzaj: 'zwykla', nettoGr: 100_000, waluta: 'EUR', numerKsef: null,
    fp: false, kontrahent: { kraj: null, identyfikator: null }, rozliczoneZaliczkiGr: 0, pozycje: null,
  });
  // Maj przed marcem: przycisk bierze najwcześniejszy miesiąc, a nie pierwszy z listy.
  const FAKTURY = [bezKursu('2026-05-10'), bezKursu('2026-03-10')];

  function brakWKsiedze(forma: 'ryczalt' | 'skala', miesiac = '2026-11') {
    const wersje: WersjaProfilu[] = [{ ...PROFIL, forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null }];
    tabele.tax_profiles = [{ id: id(50), tenant_id: T, valid_from: '2026-01-01', forma, stawka_domyslna: wersje[0]!.stawkaDomyslna, zus_etap: 'pelny', chorobowe: true }];
    const ewidencja = zbudujEwidencje({ rok: 2026, faktury: FAKTURY, wpisy: [], wersje, kursy: new Map() });
    const kpir = zbudujKpir({ rok: 2026, faktury: FAKTURY, koszty: [], wpisy: [], wersje, kursy: new Map() });
    m.ewidencja = { ok: true, ewidencja, wpisy: [], wersje };
    m.kpir = { ok: true, kpir, wpisy: [], wersje, spisy: [], pytania: [] };
    const w = tenMiesiac({ miesiac, ewidencja, kpir: { rok: kpir, poprzedni: null }, wersje, platnosci: [], parametry: parametryRoku });
    if (!w.ok) throw new Error(w.braki.join(' '));
    m.wyliczenie = wyliczenie(w.wynik.pozycje, w.wynik);
  }
  const wierszZdrowotnej = () => [...host.querySelectorAll('ul[aria-labelledby="kwoty"] > li')].find((li) => li.textContent?.startsWith('Składka zdrowotna'))!;

  it.each([
    ['ryczalt', 'Ewidencja przychodów ma braki w miesiącach:', 'Braki w ewidencji za marzec 2026'],
    ['skala', 'KPiR ma braki w miesiącach:', 'Braki w KPiR za marzec 2026'],
  ] as const)('%s: przycisk przy powodzie otwiera marzec, a stamtąd jest powrót do listopada', async (forma, powod, naglowek) => {
    brakWKsiedze(forma);
    await otworz(MIESIAC_KLIENTA);
    expect(wierszZdrowotnej().textContent).toContain(powod);
    expect(wierszZdrowotnej().querySelector('button')?.textContent).toBe('Otwórz Ewidencję');
    await kliknij('Otwórz Ewidencję');
    const adres = przejscie();
    expect(adres).toBe('/reports/ewidencja?month=3&year=2026&powrot=2026-11');
    await otworz(adres);
    expect(host.textContent).toContain(naglowek);
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    // Braki bywają w kilku miesiącach: zmiana miesiąca zostawia powrót.
    expect(link('inny miesiąc')).toBe('/reports/ewidencja?month=10&year=2026&powrot=2026-11');
  });

  it('wyjątek „Przychód od stycznia” otwiera Ewidencję za miesiąc z ekranu z tym samym powrotem', async () => {
    tabele.biuro_klienci = [powiazanie(id(3), T, '2026-12-04T10:00:00Z')];
    tabele.tenants = [{ id: T, business_started_on: '2019-05-01' }];
    brakWKsiedze('ryczalt');
    m.wyliczenie = wyliczenie(SKLADKI, WYNIK_RYCZALTU);
    await otworzZWyjatku('Otwórz ewidencję: Przychód od stycznia');
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    expect(link('inny miesiąc')).toBe('/reports/ewidencja?month=10&year=2026&powrot=2026-11');
  });

  it('powód, który nie jest brakiem w księdze, i sama kwota nie mają przycisku', async () => {
    m.wyliczenie = wyliczenie([SKLADKI[0], { ok: false, rodzaj: 'zdrowotna', termin: null, brak: 'Ewidencja przychodów ma braki w miesiącach: marzec 2026.' }]);
    await otworz(MIESIAC_KLIENTA);
    expect(wierszZdrowotnej().textContent).toContain('marzec 2026');
    expect(przycisk('Otwórz Ewidencję')).toBeUndefined();
  });

  it.each<[string, string, () => void]>([
    ['bez parametru', '', () => {}],
    ['zły miesiąc', '&powrot=2026-13', () => {}],
    ['przyszły miesiąc', '&powrot=2027-01', () => {}],
    ['osoba spoza biura', '&powrot=2026-11', () => void (m.biura = [])],
  ])('Ewidencja bez powrotu: %s', async (_opis, parametr, ustaw) => {
    brakWKsiedze('ryczalt');
    ustaw();
    await otworz(`/reports/ewidencja?month=3&year=2026${parametr}`);
    expect(host.textContent).toContain('Braki w ewidencji za marzec 2026');
    expect(powrot()).toBeNull();
    expect(link('inny miesiąc')).toBe('/reports/ewidencja?month=10&year=2026');
  });
});

describe('„Otwórz dokumenty klienta” (Z-148)', () => {
  const WYDATKI = '/expenses?miesiac=2026-11&powrot=2026-11';
  const miesiacListy = () => host.querySelector('[data-miesiac]')?.getAttribute('data-miesiac');

  it('w grudniu przy listopadzie otwiera Wydatki za listopad z powrotem, także po zmianie miesiąca i widoku', async () => {
    tabele.expenses!.push(koszt(12, { issue_date: '2026-12-02' }));
    await otworz(MIESIAC_KLIENTA);
    await kliknij('Otwórz dokumenty klienta');
    const adres = przejscie();
    expect(adres).toBe(WYDATKI);
    await otworz(adres);
    expect(miesiacListy()).toBe('2026-11');
    expect(host.textContent).toContain('lista: FV/10, FV/11');
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    expect(link('inny miesiąc')).toBe('/expenses?miesiac=2026-10&powrot=2026-11');
    expect(link('Miesiąc')).toBe(WYDATKI);
    expect(link('Do opisania')).toBe('/expenses?filter=unreviewed&powrot=2026-11');
    await otworz(link('Do opisania')!);
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    await otworz(link('Do zapłaty')!);
    expect(powrot()).toBe(MIESIAC_KLIENTA);
  });

  /** Adresy kosztu z listy: „Szczegóły” (`aria-label`), „Opisz” z menu i cały wiersz na wąskim ekranie. */
  async function linkiDoKosztu(numer: string) {
    const nr = numer.split('/')[1];
    const linki = [...host.querySelectorAll('a')].filter((a) => a.getAttribute('href')?.startsWith(`/expenses/${id(Number(nr))}`));
    await kliknij(`Więcej akcji: Dostawca ${nr}`);
    const opisz = [...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.trim() === 'Opisz');
    return {
      szczegoly: linki.find((a) => a.getAttribute('aria-label') === `Szczegóły wydatku: Dostawca ${nr}`)?.getAttribute('href'),
      wiersz: linki.find((a) => a.textContent?.includes(numer))?.getAttribute('href'),
      opisz: opisz?.getAttribute('href'),
    };
  }
  const wszystkie = (adres: string) => ({ szczegoly: adres, wiersz: adres, opisz: adres });

  it.each([
    ['lista za listopad', '/expenses?miesiac=2026-11&powrot=2026-11'],
    ['„Do opisania”', '/expenses?filter=unreviewed&powrot=2026-11'],
    ['inny miesiąc z tej samej listy', '/expenses?miesiac=2026-10&powrot=2026-11'],
  ])('Z-166, %s: koszt wraca do listopada tego klienta, także po zapisie opisu', async (_opis, adres) => {
    if (adres.includes('2026-10')) tabele.expenses![0]!.issue_date = '2026-10-15';
    await otworz(adres);
    const linki = await linkiDoKosztu('FV/10');
    expect(linki).toEqual(wszystkie(`${KOSZT}?miesiac=2026-11`));
    await otworz(linki.opisz!);
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    expect(link('Wydatki')).toBeNull();
    await kliknij('Zaakceptuj');
    expect(przejscie()).toBe(MIESIAC_KLIENTA);
  });

  it.each([
    ['lista za listopad', '/expenses?miesiac=2026-11', '2026-11', '/expenses?miesiac=2026-11'],
    ['bieżący miesiąc bez parametru', '/expenses', '2026-12', '/expenses?miesiac=2026-12'],
    ['„Do opisania”', '/expenses?filter=unreviewed', 'unreviewed', '/expenses?filter=unreviewed'],
  ])('Z-179, %s: klient wraca na nią po zapisie, po usunięciu i z linku „Wydatki”', async (_opis, adres, lista, cel) => {
    tabele.expenses![0]!.issue_date = lista === '2026-12' ? '2026-12-02' : '2026-11-10';
    await otworz(adres);
    const linki = await linkiDoKosztu('FV/10');
    expect(linki).toEqual(wszystkie(`${KOSZT}?lista=${lista}`));
    await otworz(linki.opisz!);
    expect(powrot()).toBeNull();
    expect(link('Wydatki')).toBe(cel);
    await kliknij('Zaakceptuj');
    expect(przejscie()).toBe(cel);
    await kliknij('Usuń wydatek');
    expect(przejscie()).toBe(cel);
  });

  it.each(['2027-01', '2026-13', 'https://example.com', '//example.com', '2026-11&lista=2026-10'])('Z-179, zły parametr listy %s: zwykła lista', async (lista) => {
    await otworz(`${KOSZT}?lista=${lista}`);
    expect(link('Wydatki')).toBe('/expenses');
    await toZwyklyEkranKosztu();
  });

  it('Z-179: biuro wraca do miesiąca klienta także wtedy, gdy adres ma oba parametry', async () => {
    await otworz(`${KOSZT}?miesiac=2026-11&lista=2026-10`);
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    await kliknij('Zaakceptuj');
    expect(przejscie()).toBe(MIESIAC_KLIENTA);
  });

  it('Z-166, „Do zapłaty”: tytuł kosztu też niesie powrót, a bez biura wraca na „Do zapłaty” (Z-179)', async () => {
    Object.assign(tabele.expenses![0]!, {
      payment_due_date: '2026-12-20', paid_at: null, payment_account: null, payment_split: null, payment_terms: null,
      faktura: { ksef_number: null, internal_number: 'FV/10', currency: 'PLN', ksef_environment: 'test', issue_date: '2026-11-10' },
    });
    await otworz('/expenses?filter=do-zaplaty&powrot=2026-11');
    expect(link('Dostawca 10')).toBe(`${KOSZT}?miesiac=2026-11`);
    await otworz('/expenses?filter=do-zaplaty');
    expect(link('Dostawca 10')).toBe(`${KOSZT}?lista=do-zaplaty`);
    await otworz(link('Dostawca 10')!);
    expect(link('Wydatki')).toBe('/expenses?filter=do-zaplaty');
    await kliknij('Zaakceptuj');
    expect(przejscie()).toBe('/expenses?filter=do-zaplaty');
    await kliknij('Usuń wydatek');
    expect(przejscie()).toBe('/expenses?filter=do-zaplaty');
  });

  it.each<[string, string, () => void]>([
    ['klient sam otworzył listę', '/expenses?miesiac=2026-11', () => {}],
    ['klient z adresem od biura', '/expenses?miesiac=2026-11&powrot=2026-11', () => void (m.biura = [])],
  ])('Z-166, %s: bez miesiąca klienta, a powrót prowadzi na tę listę (Z-179)', async (_opis, adres, ustaw) => {
    ustaw();
    await otworz(adres);
    const linki = await linkiDoKosztu('FV/10');
    expect(linki).toEqual(wszystkie(`${KOSZT}?lista=2026-11`));
    await otworz(linki.szczegoly!);
    expect(powrot()).toBeNull();
    expect(link('Wydatki')).toBe('/expenses?miesiac=2026-11');
    await kliknij('Zaakceptuj');
    expect(przejscie()).toBe('/expenses?miesiac=2026-11');
  });

  it.each<[string, string, () => void]>([
    ['zwykła lista', '/expenses', () => {}],
    ['miesiąc wybrany na zwykłej liście', '/expenses?miesiac=2026-11', () => {}],
    ['miesiąc, którego nie ma', '/expenses?miesiac=2026-11&powrot=2026-13', () => {}],
    ['adres zamiast miesiąca', `/expenses?miesiac=2026-11&powrot=${encodeURIComponent('//example.com')}`, () => {}],
    ['podany dwa razy', '/expenses?miesiac=2026-11&powrot=2026-11&powrot=2026-11', () => {}],
    ['osoba spoza biura', WYDATKI, () => void (m.biura = [])],
  ])('bez powrotu: %s', async (_opis, adres, ustaw) => {
    ustaw();
    await otworz(adres);
    expect(powrot()).toBeNull();
    expect(link('Miesiąc')).toBe('/expenses');
    expect(link('Do opisania')).toBe('/expenses?filter=unreviewed');
    expect(link('inny miesiąc')).toBe('/expenses?miesiac=2026-10');
    if (!adres.includes('powrot=2026-11') || adres.includes('powrot=2026-11&')) {
      expect(m.zapytania).not.toContain('moi_klienci_biura');
      expect(m.zapytania).not.toContain('moje_biura');
    }
  });
});

describe('„Dodaj wydatek” z miesiąca klienta', () => {
  const LISTA = '/expenses?miesiac=2026-11&powrot=2026-11';
  const FORMULARZ = '/expenses/new?miesiac=2026-11';
  const BEZ_RACHUNKU = 'Klient ma rachunek na 1 850,00 zł, jeszcze go nie dodał';
  const przelewy = () => wyjatki().map((t) => t!.replace(/\u00a0/g, ' ')).filter((t) => t === BEZ_RACHUNKU);
  const pole = (nazwa: string) => host.querySelector<HTMLInputElement>(`#manual-expense-${nazwa}`)!;
  const wpisz = (nazwa: string, wartosc: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole(nazwa), wartosc);
    pole(nazwa).dispatchEvent(new Event('input', { bubbles: true }));
  });
  const przyciskiDodania = () => [...host.querySelectorAll('button')].filter((b) => b.textContent === '+ Dodaj wydatek');
  /** „+ Dodaj wydatek” na otwartej liście (w tabeli albo pływający), a w arkuszu „Wpisz ręcznie”; adres formularza. */
  async function wpiszRecznie(ktory = 0): Promise<string> {
    await act(async () => przyciskiDodania()[ktory]!.click());
    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Wpisz ręcznie'))!.click());
    return przejscie();
  }
  async function wypelnijIZapisz(nip = '5252241585', przyciskZapisu = 'Zapisz koszt') {
    await wpisz('seller', 'Podwykonawca');
    await wpisz('nip', nip);
    await wpisz('number', 'R/7');
    await wpisz('net', '1850');
    await wpisz('category', 'Usługi obce');
    await kliknij(przyciskZapisu);
    await act(async () => {});
    expect(host.querySelector('[role="alert"]')?.textContent ?? '').toBe('');
  }

  beforeEach(() => {
    const odpowiedzi = [{ id: 'podwykonawca', label: 'Podwykonawca, mam rachunek' }, { id: 'inne', label: 'Inne' }, { id: 'nie_wiem', label: 'Nie wiem, zapytaj biuro' }];
    tabele.flo_proposals = [{ ...pytanie, payload: { month: '2026-11', kwotaGr: 185_000, waluta: 'PLN', kontrahent: 'Podwykonawca', data: '2026-11-14', odpowiedzi } }];
    tabele.flo_approvals = [{ ...nieWiem, snapshot: { input: { value: 'podwykonawca' }, payload: { odpowiedzi } } }];
    tabele.tenants = [{ id: T, name: 'Klient Testowy' }];
  });

  it('w grudniu: data z listopada, a po zapisie miesiąc klienta, w którym rachunku już nie brakuje', async () => {
    await otworz(MIESIAC_KLIENTA);
    expect(przelewy()).toEqual([BEZ_RACHUNKU]);
    await kliknij('Otwórz dokumenty klienta');
    await otworz(przejscie());
    const formularz = await wpiszRecznie();
    expect(formularz).toBe(FORMULARZ);
    await otworz(formularz);
    expect(pole('date').value).toBe('2026-11-30');
    expect(host.textContent).toContain('Podpowiadamy ostatni dzień miesiąca: listopad 2026. Na dokumencie może być inna data.');
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    expect(link('Anuluj')).toBe(MIESIAC_KLIENTA);
    expect(link('zrobić zdjęcie')).toBe(LISTA);
    await wypelnijIZapisz();
    const cel = przejscie();
    expect(cel).toBe(MIESIAC_KLIENTA);
    await otworz(cel);
    expect(przelewy()).toEqual([]);
    await otworz(LISTA);
    expect(host.textContent).toContain('R/7');
  });

  it('drugi przycisk na liście, pływający na wąskim ekranie, niesie ten sam miesiąc', async () => {
    await otworz(LISTA);
    expect(przyciskiDodania()).toHaveLength(2);
    expect(await wpiszRecznie(1)).toBe(FORMULARZ);
  });

  it('samochód z innego kraju UE: formularz mówi, gdzie się go zaznacza, a „Zapisz i otwórz koszt” tam prowadzi, z powrotem', async () => {
    m.stanPojazdu = [{ stan: 'zwykly', ma_biuro: true, moze_zmienic: true, moze_zamknac: true }];
    await otworz(FORMULARZ);
    expect(host.textContent).toContain('Samochód kupiony w innym kraju UE zaznacza się na stronie kosztu');
    // Polski NIP: samego pytania o sprzedawcę ten koszt nie ma.
    await wypelnijIZapisz('5252241585', 'Zapisz i otwórz koszt');
    const adres = przejscie();
    expect(adres).toBe(`/expenses/${id(NOWY)}?miesiac=2026-11`);
    await otworz(adres);
    expect(host.textContent).toContain('Samochód z innego kraju UE');
    expect(host.textContent).not.toContain('Sprzedawca spoza Polski');
    expect(powrot()).toBe(MIESIAC_KLIENTA);
  });

  it('koszt bez VAT i bez polskiego NIP: najpierw pytanie o sprzedawcę spoza Polski, a po zapisie kosztu miesiąc klienta', async () => {
    m.stanPojazdu = [{ stan: 'zwykly', ma_biuro: true, moze_zmienic: true, moze_zamknac: true }];
    await otworz(FORMULARZ);
    await wypelnijIZapisz('');
    const adres = przejscie();
    expect(adres).toBe(`/expenses/${id(NOWY)}?miesiac=2026-11`);
    await otworz(adres);
    expect(host.textContent).toContain('Sprzedawca spoza Polski');
    expect(powrot()).toBe(MIESIAC_KLIENTA);
    await kliknij('Zapisz zmiany');
    expect(przejscie()).toBe(MIESIAC_KLIENTA);
  });

  it('datę można zmienić: zapisuje się ta z dokumentu', async () => {
    await otworz(FORMULARZ);
    await wpisz('date', '2026-11-18');
    await wypelnijIZapisz();
    expect(przejscie()).toBe(MIESIAC_KLIENTA);
    expect(tabele.expenses!.at(-1)).toMatchObject({ id: id(NOWY), issue_date: '2026-11-18' });
  });

  it('miesiąc, który trwa: data z dziś, bo przyszłej zapis nie przyjmuje, a powrót zostaje', async () => {
    await otworz('/expenses/new?miesiac=2026-12');
    expect(pole('date').value).toBe('2026-12-10');
    expect(host.textContent).not.toContain('Podpowiadamy ostatni dzień');
    expect(link('Anuluj')).toBe(`/biuro/klient/${T}?miesiac=2026-12`);
  });

  it.each<[string, string, string, () => void]>([
    ['menu Wydatki', '/expenses', '/expenses/new', () => {}],
    ['klient na liście za listopad', '/expenses?miesiac=2026-11', '/expenses/new', () => {}],
    ['klient z adresem od biura', LISTA, FORMULARZ, () => void (m.biura = [])],
  ])('%s: jak dotąd', async (_opis, lista, adresFormularza, ustaw) => {
    ustaw();
    await otworz(lista);
    expect(await wpiszRecznie()).toBe('/expenses/new');
    await otworz(adresFormularza);
    expect(pole('date').value).toBe('2026-12-10');
    expect(powrot()).toBeNull();
    expect([link('Anuluj'), link('zrobić zdjęcie')]).toEqual(['/expenses', '/expenses']);
    expect(przycisk('Zapisz i otwórz koszt')).toBeUndefined();
    expect(host.textContent).not.toContain('Samochód kupiony w innym kraju UE');
    await wypelnijIZapisz();
    expect(przejscie()).toBe(`/expenses/${id(NOWY)}`);
  });
});

describe('jeden przycisk akceptacji nieopisanego kosztu (Z-148)', () => {
  /** Strona kosztu razem z treścią „Akceptacji księgowej”, którą strona dostaje w osobnej granicy. */
  async function otworzKoszt(adres: string) {
    await otworz(adres);
    const sekcja = await ExpenseAcceptanceContent(m.sekcjaAkceptacji as Parameters<typeof ExpenseAcceptanceContent>[0]);
    const formularz = [...host.querySelectorAll('button')].map((b) => b.textContent!.trim());
    await act(async () => root.render(sekcja));
    const akceptacja = [...host.querySelectorAll('button')].map((b) => b.textContent!.trim());
    return { zaakceptuj: [...formularz, ...akceptacja].filter((t) => t.startsWith('Zaakceptuj')), akceptacja, tekst: host.textContent! };
  }

  it('pracownik biura: zamiast „Zaakceptuj koszt” zdanie o opisie, a po zapisie opisu sekcja jak dziś i pozycja znika', async () => {
    const przed = await otworzKoszt(`${KOSZT}?miesiac=2026-11`);
    expect(przed.zaakceptuj).toEqual(['Zaakceptuj']);
    expect(przed.akceptacja).toEqual(['Oznacz do poprawy']);
    expect(przed.tekst).toContain('Najpierw zapisz opis kosztu w formularzu');
    await otworz(`${KOSZT}?miesiac=2026-11`);
    await kliknij('Zaakceptuj');
    const cel = przejscie();
    await otworz(cel);
    expect(wyjatki()).not.toContain(DO_OPISANIA);
    const po = await otworzKoszt(`${KOSZT}?miesiac=2026-11&chwila=pozniej`);
    expect(po.akceptacja).toEqual(['Zaakceptuj koszt', 'Oznacz do poprawy']);
    expect(po.tekst).not.toContain('Najpierw zapisz opis');
  });

  it('księgowa w firmie bez biura ma oba przyciski jak dziś', async () => {
    m.biuroFirmy = false;
    const { zaakceptuj, akceptacja, tekst } = await otworzKoszt(KOSZT);
    expect(zaakceptuj).toEqual(['Zaakceptuj', 'Zaakceptuj koszt']);
    expect(akceptacja).toEqual(['Zaakceptuj koszt', 'Oznacz do poprawy']);
    expect(tekst).not.toContain('Najpierw zapisz opis');
  });
});

describe('filtry listy klientów wracają z dokumentu (Z-177)', () => {
  const FILTRY = '&stan=do_decyzji&rodzaj=dzialalnosc&szukaj=klient+testowy&widok=moi';
  const LISTA = `/biuro/klienci?miesiac=2026-11${FILTRY}`;
  const KLIENT = `${MIESIAC_KLIENTA}${FILTRY}`;
  const WYDATKI = `/expenses?miesiac=2026-11&powrot=2026-11${FILTRY}`;
  /** Link nad stroną klienta: w widoku „Moi” nazywa się „Moi klienci” (Z-180). */
  const naListe = () => link('Moi klienci');

  /** Lista z filtrem i nazwą, a z niej klient. */
  async function odListyDoKlienta() {
    tabele.biuro_klienci = [powiazanie(id(3), T)];
    await otworz(LISTA);
    await vi.waitFor(() => expect(host.textContent).not.toContain('Liczymy stan'));
    const klient = link('Klient Testowy');
    expect(klient).toBe(KLIENT);
    await otworz(klient!);
  }
  /** Powrót z dokumentu prowadzi do klienta, a stamtąd na tę samą listę. */
  async function wracaNaListe(adres = powrot()) {
    expect(adres).toBe(KLIENT);
    await otworz(adres!);
    expect(naListe()).toBe(LISTA);
  }

  it('„Otwórz dokument”, zapis opisu i powrót: lista ma ten sam stan i nazwę', async () => {
    await odListyDoKlienta();
    await kliknij(`Otwórz dokument: ${DO_OPISANIA}`);
    const adres = przejscie();
    expect(adres).toBe(`${KOSZT}?miesiac=2026-11${FILTRY}`);
    await otworz(adres);
    await kliknij('Zaakceptuj');
    await wracaNaListe(przejscie());
  });

  it('„Otwórz dokumenty klienta”: Wydatki pokazują to samo co bez filtrów, a koszt z listy i każdy widok niosą je dalej', async () => {
    await otworz('/expenses?miesiac=2026-11&powrot=2026-11');
    const bezFiltrow = host.textContent;
    await odListyDoKlienta();
    await kliknij('Otwórz dokumenty klienta');
    expect(przejscie()).toBe(WYDATKI);
    await otworz(WYDATKI);
    expect(host.textContent).toBe(bezFiltrow);
    expect(link('inny miesiąc')).toBe(`/expenses?miesiac=2026-10&powrot=2026-11${FILTRY}`);
    expect(link('Miesiąc')).toBe(WYDATKI);
    const doOpisania = link('Do opisania')!;
    const koszty = () => [...host.querySelectorAll('a')].map((a) => a.getAttribute('href')!).filter((h) => h.startsWith(`${KOSZT}?`));
    for (const adres of [WYDATKI, doOpisania]) {
      await otworz(adres);
      expect(new Set(koszty())).toEqual(new Set([`${KOSZT}?miesiac=2026-11${FILTRY}`]));
      expect(powrot()).toBe(KLIENT);
    }
    await otworz(link('Do zapłaty')!);
    expect(powrot()).toBe(KLIENT);
    await otworz(`${KOSZT}?miesiac=2026-11${FILTRY}`);
    await kliknij('Usuń wydatek');
    await wracaNaListe(przejscie());
  });

  it('nowy koszt: formularz z listy, „Anuluj”, link do zdjęcia i zapis', async () => {
    tabele.tenants = [{ id: T, name: 'Klient Testowy' }];
    await otworz(WYDATKI);
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === '+ Dodaj wydatek')!.click());
    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Wpisz ręcznie'))!.click());
    const formularz = przejscie();
    expect(formularz).toBe(`/expenses/new?miesiac=2026-11${FILTRY}`);
    await otworz(formularz);
    expect([link('Anuluj'), link('zrobić zdjęcie')]).toEqual([KLIENT, WYDATKI]);
    const wpisz = (nazwa: string, wartosc: string) => act(async () => {
      const pole = host.querySelector<HTMLInputElement>(`#manual-expense-${nazwa}`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole, wartosc);
      pole.dispatchEvent(new Event('input', { bubbles: true }));
    });
    for (const [nazwa, wartosc] of [['seller', 'Podwykonawca'], ['nip', '5252241585'], ['number', 'R/7'], ['net', '100'], ['category', 'Usługi obce']] as const) await wpisz(nazwa, wartosc);
    await kliknij('Zapisz i otwórz koszt');
    await act(async () => {});
    const koszt = przejscie();
    expect(koszt).toBe(`/expenses/${id(NOWY)}?miesiac=2026-11${FILTRY}`);
    await otworz(koszt);
    await wracaNaListe();
  });

  it.each<[string, string]>([
    ['faktura', FAKTURA],
    ['„Bank”', '/bank'],
  ])('%s', async (_opis, sciezka) => {
    await otworz(`${sciezka}?miesiac=2026-11${FILTRY}`);
    expect(powrot()).toBe(KLIENT);
    await wracaNaListe();
  });

  it('faktura z wyjątku i samochód z UE otwierają się z filtrami', async () => {
    Object.assign(tabele.invoices![0]!, { ksef_status: 'rejected', ksef_environment: null });
    tabele.pojazdy_z_ue = [{ tenant_id: T, expense_id: id(10), stan: 'czeka', fakty: {}, fakty_zmieniono_o: null }];
    await otworz(KLIENT);
    await kliknij('Otwórz dokument: Faktura bez przyjęcia w KSeF: KOR/61');
    expect(przejscie()).toBe(`${FAKTURA}?miesiac=2026-11${FILTRY}`);
    await kliknij('Otwórz koszt za samochód: FV/10');
    expect(przejscie()).toBe(`${KOSZT}?miesiac=2026-11${FILTRY}`);
  });

  it('Ewidencja, także po zmianie miesiąca księgi', async () => {
    m.ewidencja = { ok: true, ewidencja: zbudujEwidencje({ rok: 2026, faktury: [], wpisy: [], wersje: [], kursy: new Map() }), wpisy: [], wersje: [] };
    m.wyliczenie = wyliczenie([SKLADKI[0], { ok: false, rodzaj: 'zdrowotna', termin: null, brak: 'Ewidencja przychodów ma braki w miesiącach: marzec 2026.', miesiacBraku: '2026-03' }]);
    await otworz(KLIENT);
    await kliknij('Otwórz Ewidencję');
    const adres = przejscie();
    expect(adres).toBe(`/reports/ewidencja?month=3&year=2026&powrot=2026-11${FILTRY}`);
    await otworz(adres);
    expect(link('inny miesiąc')).toBe(`/reports/ewidencja?month=10&year=2026&powrot=2026-11${FILTRY}`);
    await wracaNaListe();
  });

  it.each([
    ['nieznane wartości', '&stan=wszystko&rodzaj=https://zly.example&widok=cudzy'],
    ['obcy adres w innym polu', '&next=%2F%2Fzly.example&href=https%3A%2F%2Fzly.example'],
    ['wartości podane dwa razy', '&stan=gotowy&stan=czeka&szukaj=a&szukaj=b'],
  ])('%s są pominięte, a miesiąc wraca', async (_opis, reszta) => {
    for (const adres of [`${KOSZT}?miesiac=2026-11${reszta}`, `/expenses?miesiac=2026-11&powrot=2026-11${reszta}`]) {
      await otworz(adres);
      expect(powrot(), adres).toBe(MIESIAC_KLIENTA);
    }
  });

  it('adres wpisany w szukaną nazwę zostaje tekstem na liście tego klienta', async () => {
    await otworz(`${KOSZT}?miesiac=2026-11&szukaj=${encodeURIComponent('//zly.example?miesiac=2020-01&x=1')}`);
    expect(powrot()).toBe(`${MIESIAC_KLIENTA}&szukaj=${encodeURIComponent('//zly.example?miesiac=2020-01&x=1')}`);
  });
});

describe('zmiana firmy w menu konta zostawia adres (Z-177)', () => {
  const ODCZYTY = ['flaga:biuroEnabled', 'moi_klienci_biura'];
  beforeEach(() => void (tabele.tenants = [{ id: T, name: 'Klient Testowy' }, { id: id(7), name: 'Inna firma' }]));
  const oBiuro = () => m.zapytania.filter((z) => z === 'moje_biura' || ODCZYTY.includes(z));

  it.each([
    '/expenses?miesiac=2026-11&powrot=2026-11', '/expenses?filter=unreviewed&powrot=2026-11', '/expenses?filter=do-zaplaty&powrot=2026-11', '/expenses/new?miesiac=2026-11',
    '/bank?miesiac=2026-11', '/reports/ewidencja?month=3&year=2026&powrot=2026-11',
  ])(
    '%s: przy kliencie biura link jest, przy innej firmie go nie ma, a o dostęp pyta jeden odczyt',
    async (adres) => {
      m.ewidencja = { ok: true, ewidencja: zbudujEwidencje({ rok: 2026, faktury: [], wpisy: [], wersje: [], kursy: new Map() }), wpisy: [], wersje: [] };
      await otworz(adres);
      expect(powrot()).toBe(MIESIAC_KLIENTA);
      m.aktywna = id(7);
      m.zapytania = [];
      await otworz(`${adres}&odswiezone=1`);
      expect(powrot()).toBeNull();
      expect(oBiuro()).toEqual(ODCZYTY);
    },
  );

  it('lista innej firmy działa jak zwykła: jej koszty, zwykłe widoki i powrót z kosztu na listę', async () => {
    tabele.expenses!.push(koszt(15, { tenant_id: id(7) }));
    m.aktywna = id(7);
    await otworz('/expenses?miesiac=2026-11&powrot=2026-11&stan=do_decyzji');
    expect(host.textContent).toContain('lista: FV/15');
    expect(host.textContent).not.toContain('FV/10');
    expect([link('Miesiąc'), link('Do opisania'), link('inny miesiąc')]).toEqual(['/expenses', '/expenses?filter=unreviewed', '/expenses?miesiac=2026-10']);
    const doKosztu = [...host.querySelectorAll('a')].map((a) => a.getAttribute('href')!).filter((h) => h.startsWith(`/expenses/${id(15)}`));
    expect(new Set(doKosztu)).toEqual(new Set([`/expenses/${id(15)}?lista=2026-11`]));
  });

  it('bez miesiąca powrotu nic nie pyta o biuro', async () => {
    for (const adres of ['/expenses', '/expenses?miesiac=2026-11', '/expenses/new', KOSZT, FAKTURA, '/bank']) await otworz(adres);
    expect(oBiuro()).toEqual([]);
  });
});
