import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';
import type { MemoryTables, Row } from './helpers/baza-w-pamieci';

/**
 * Z-156 (R-0108-v1; art. 88 ust. 1 pkt 4 ustawy o VAT): VAT z noclegów i gastronomii nie wchodzi do odliczenia.
 * Prawdziwe: zadania skrzynki i zdjęcia, odczyt pozycji z pliku KSeF, `getCosts`, eksport, deklaracja VAT.
 * Atrapy: baza w pamięci, magazyn plików, model AI, klasyfikator, powiadomienia. Nazwy firm są zmyślone.
 */
const m = vi.hoisted(() => ({ tables: {} as MemoryTables, xml: null as string | null, awaria: false, zepsuta: '', pewnosc: 0.75, doc: {} as Record<string, unknown> }));

vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return {
    createAdminClient: () => {
      const klient = memoryClient(m.tables);
      return { from: (tabela: string) => { if (tabela === m.zepsuta) throw new Error('baza nie odpowiada'); return klient.from(tabela); } };
    },
  };
});
vi.mock('@/lib/supabase/server', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => memoryClient(m.tables) };
});
vi.mock('@/lib/ksef/inbox-xml', () => ({ archiveInboxInvoiceXml: async () => ({ archived: m.xml !== null, reason: 'not-applicable' }) }));
vi.mock('@/lib/storage/r2', () => ({ downloadFromR2: async () => {
  if (m.awaria) throw new Error('magazyn nie odpowiada');
  return Buffer.from(m.xml ?? '');
} }));
vi.mock('@/lib/categorization', () => ({
  categorizeExpense: async () => ({ kpir_column: 'col_13', category_label: 'Podróże służbowe', method: 'ml_heuristic', confidence: m.pewnosc }),
}));
vi.mock('@/lib/nbp/client', async (orig) => ({
  ...(await orig<object>()),
  nbpRateForCost: async () => ({ found: true, rate: { currency: 'EUR', mid: 4.25, tableNo: '218/A/NBP/2026', effectiveDate: '2026-11-10' }, gapDays: 1 }),
}));
vi.mock('@/lib/ai/tenant-ai-budget', () => ({ checkTenantAiBudget: async () => ({ allowed: true }), recordTenantAiUsage: async () => undefined }));
vi.mock('@/lib/ocr/engine', () => ({ extractInvoiceFromImage: async () => ({ success: true, data: m.doc, inputTokens: 1, outputTokens: 1, processingTimeMs: 1 }) }));
vi.mock('@/lib/storage/expenses', () => ({ downloadExpensePhoto: async () => ({ buffer: Buffer.from('x'), mimeType: 'image/jpeg' }) }));
vi.mock('@/lib/push/sender', () => ({ sendPushToUser: vi.fn() }));
vi.mock('@/lib/flo/proposals', () => ({ createProposal: vi.fn() }));
vi.mock('@/lib/jobs/runners/tenant-boundary', () => ({ requireTenantMember: vi.fn(async () => undefined) }));
vi.mock('@/lib/notifications/in-app', async (orig) => ({ ...(await orig<object>()), publishAppNotification: vi.fn() }));

import { kpirCostAmount, type KpirCostInput } from '@/lib/categorization/kpir-cost';
import { getCosts } from '@/lib/dashboard/costs';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { vatPurchases } from '@/lib/exports/jpk-v7m-generator';
import { createProposal } from '@/lib/flo/proposals';
import { runAutoCategorizeInbox } from '@/lib/jobs/runners/auto-categorize-inbox';
import { runProcessOcr } from '@/lib/jobs/runners/process-ocr';
import { vatMiesiaca } from '@/lib/ksiegowosc/vat';
import type { PageContext } from '@/lib/supabase/page-context';
import { memoryClient } from './helpers/baza-w-pamieci';

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const F = '11111111-1111-4111-8111-111111111111';
const OCR = '22222222-2222-4222-8222-222222222222';
const ctx: JobContext = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_n, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
};

const zakup = (sprzedawca: string, o: Row = {}): Row => ({
  id: F, tenant_id: T, direction: 'incoming', origin: 'ksef_inbox', ksef_status: 'accepted', ksef_environment: 'test',
  ksef_number: '5260001246-20261112-000000000001-00', internal_number: 'FV/12/2026', issue_date: '2026-11-12', sale_date: '2026-11-12', currency: 'PLN',
  seller_nip: '5260001246', seller_data: { name: sprzedawca, nip: '5260001246' }, fa3_data: {}, invoice_line_items: [],
  net_total: 300, vat_total: 24, gross_total: 324, xml_storage_path: 'x.xml', ...o,
});
/** Sprzedaż miesiąca: 10 000,00 zł i 2 300,00 zł VAT. */
const sprzedaz: Row = {
  id: 'inv-s', tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', invoice_kind: 'regular', origin: 'faktway',
  internal_number: 'FS/1/11/2026', ksef_number: '1234567890-20261110-0100A0B0C0D1-AF', currency: 'PLN', issue_date: '2026-11-10', sale_date: '2026-11-10',
  buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: {}, net_total: 10_000, vat_total: 2300, gross_total: 12_300, fa3_data: null,
};
const plikKsef = (...pozycje: string[]) =>
  `<Faktura><Fa><KodWaluty>PLN</KodWaluty>${pozycje.map((p) => `<FaWiersz><P_7>${p}</P_7></FaWiersz>`).join('')}</Fa></Faktura>`;

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  Object.assign(m, { xml: null, awaria: false, zepsuta: '', pewnosc: 0.75 });
  m.tables = {
    invoices: [], expenses: [], invoice_line_items: [{ id: 'li-1', invoice_id: 'inv-s', tenant_id: T, ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1, unit_price_net: 10_000, net_amount: 10_000, vat_rate: '23', vat_amount: 2300 }],
    tenants: [{ id: T, vat_exemption_basis: null }],
    memberships: [{ organization_id: T, user_id: 'u-1', status: 'active', role: 'owner' }],
    ocr_jobs: [{ id: OCR, tenant_id: T, created_by: 'u-1', source_file_path: 'r2/x.jpg', source_file_mime: 'image/jpeg', extracted_data: null }],
  };
});
afterEach(() => vi.unstubAllEnvs());

/** Domyślna wartość kolumny z 00034, której atrapa bazy nie wstawia. */
const zapisany = (): Row => Object.assign(m.tables.expenses![0]!, { is_deductible: true });
const zeSkrzynki = async (faktura: Row): Promise<Row> => {
  m.tables.invoices = [faktura, sprzedaz];
  await runAutoCategorizeInbox({ invoiceId: F, tenantId: T, environment: 'test' }, ctx);
  return zapisany();
};
const zeZdjecia = async (sprzedawca: string, pozycje: string[] | null, o: Row = {}): Promise<Row> => {
  m.doc = {
    seller_name: sprzedawca, seller_nip: '5260001246', seller_address: null, document_number: 'FV/12/2026', document_type: 'invoice', issue_date: '2026-11-12',
    net_amount: 300, vat_amount: 24, gross_amount: 324, vat_rate: '8', ocr_confidence: 0.95, notes: null,
    line_items: pozycje?.map((name) => ({ name, quantity: 1, unit_price: null, gross: null })) ?? null, ...o,
  };
  await runProcessOcr({ ocrJobId: OCR, tenantId: T }, ctx);
  return zapisany();
};
const baza = () => memoryClient(m.tables) as unknown as PageContext['supabase'];
const LISTOPAD = { from: '2026-11-01', toExclusive: '2026-12-01' };
async function vatListopada() {
  const dane = await fetchInvoicesForExport({ tenantId: T, periodStart: '2026-11-01', periodEnd: '2026-11-30', direction: 'issued', okresVat: true, includeExpenses: true } as never);
  const vat = vatMiesiaca({ sprzedaz: dane.issuedInvoices, koszty: dane.expenses ?? [] } as never, 0);
  if (!vat.ok) throw new Error(vat.brak);
  return { doZaplaty: vat.doZaplatyGr, zakupy: vatPurchases(dane.expenses ?? []).length };
}

it('faktura z KSeF od hotelu: 0,00 zł do odliczenia, nie ma jej w JPK_V7M, do zapłaty 2 300 zł, koszt w KPiR 324,00 zł', async () => {
  const koszt = await zeSkrzynki(zakup('Hotel Testowy Sp. z o.o.'));
  expect(koszt).toMatchObject({ net_amount: 300, vat_amount: 24, gross_amount: 324, vat_deductible_amount: 0 });
  const [wpis] = await getCosts(baza(), T, LISTOPAD);
  expect(wpis).toMatchObject({ vatDeductible: 0, cost: 324, outflow: 324, vat: 24 });
  expect(kpirCostAmount(koszt as unknown as KpirCostInput)).toBe(324);
  expect(await vatListopada()).toEqual({ doZaplaty: 230_000, zakupy: 0 });
});

it('hotel w euro z kursem NBP: 0,00 zł ze skrzynki i ze zdjęcia', async () => {
  expect(await zeSkrzynki(zakup('Hotel Testowy', { currency: 'EUR' }))).toMatchObject({ vat_deductible_amount: 0 });
  m.tables.expenses = [];
  expect(await zeZdjecia('Hotel Testowy', ['Nocleg'], { currency: 'EUR' })).toMatchObject({ gross_amount: 1377, vat_deductible_amount: 0 });
});

it('zwykła faktura z KSeF dalej się odlicza', async () => {
  expect(await zeSkrzynki(zakup('Drukarnia Testowa'))).toMatchObject({ vat_deductible_amount: 24 });
  expect(await vatListopada()).toEqual({ doZaplaty: 227_600, zakupy: 1 });
});

it('korekta noclegu na minus nie zmniejsza odliczenia', async () => {
  expect(await zeSkrzynki(zakup('Hotel Testowy', { net_total: -300, vat_total: -24, gross_total: -324 }))).toMatchObject({ vat_amount: -24, vat_deductible_amount: 0 });
});

describe('pozycje z pliku KSeF rozstrzygają przed nazwą sprzedawcy', () => {
  it.each([
    ['Hotel Testowy', ['Wynajem sali konferencyjnej'], 24],
    ['Hotel Testowy', ['Usługa noclegowa', 'Parking'], 0],
    ['Willa Testowa', ['Nocleg ze śniadaniem'], 0],
    ['Restauracja Testowa', ['Catering na spotkanie'], 24],
    ['Restauracja Testowa', ['Rosół', 'Schabowy'], 0],
  ])('%s, %j: %d zł', async (sprzedawca, pozycje, oczekiwane) => {
    m.xml = plikKsef(...pozycje);
    expect((await zeSkrzynki(zakup(sprzedawca))).vat_deductible_amount).toBe(oczekiwane);
  });
});

describe('zdjęcie', () => {
  it.each([
    ['Hotel Testowy', null, 0],
    ['Willa Testowa', ['Nocleg', 'Kolacja'], 0],
    ['Kawiarnia Testowa', ['Kawa', 'Sernik'], 0],
    ['Hotel Testowy', ['Wynajem sali'], 24],
    ['Koleje Testowe', ['Bilet kolejowy'], 24],
  ])('%s, %j: %d zł', async (sprzedawca, pozycje, oczekiwane) => {
    expect((await zeZdjecia(sprzedawca, pozycje)).vat_deductible_amount).toBe(oczekiwane);
  });
});

it('firma zwolniona z VAT ma 0,00 zł przy każdym koszcie', async () => {
  m.tables.tenants = [{ id: T, vat_exemption_basis: 'art. 113 ust. 1 ustawy o VAT' }];
  expect((await zeSkrzynki(zakup('Drukarnia Testowa'))).vat_deductible_amount).toBe(0);
});

it('faktura bez pliku w archiwum (nic nie zawiodło) zostaje opisana przy pewnej kategorii', async () => {
  m.pewnosc = 0.95;
  expect(await zeSkrzynki(zakup('Drukarnia Testowa'))).toMatchObject({ vat_deductible_amount: 24, is_reviewed: true });
});

it.each([[true, false], [false, true]])('pewna kategoria, awaria magazynu %s: koszt opisany %s', async (awaria, opisany) => {
  m.pewnosc = 0.95;
  m.xml = plikKsef('Wynajem sali');
  m.awaria = awaria;
  expect(await zeSkrzynki(zakup('Hotel Testowy'))).toMatchObject({ vat_deductible_amount: awaria ? 0 : 24, is_reviewed: opisany });
});

describe('pliku z KSeF nie dało się odczytać przy pierwszym przebiegu', () => {
  // Faktura jest z 12.11.2026, więc „dziś” to ten sam miesiąc.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T10:00:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); });
  const ponowienie = async (sprzedawca: string, pozycja: string, miedzy: Row = {}, ustaw: () => void = () => {}) => {
    m.xml = plikKsef(pozycja);
    m.awaria = true;
    const pierwszy = (await zeSkrzynki(zakup(sprzedawca))).vat_deductible_amount;
    Object.assign(m.tables.expenses![0]!, { payment_terms: null }, miedzy);
    ustaw();
    m.tables.invoices![0]!.expenses = [{ id: m.tables.expenses![0]!.id }];
    m.awaria = false;
    await runAutoCategorizeInbox({ invoiceId: F, tenantId: T, environment: 'test' }, ctx);
    expect(m.tables.expenses).toHaveLength(1);
    return [pierwszy, m.tables.expenses![0]!.vat_deductible_amount];
  };

  it.each([
    ['Hotel Testowy', 'Wynajem sali', 0, 24],
    ['Willa Testowa', 'Nocleg', 24, 0],
  ])('%s, „%s”: ponowienie z plikiem poprawia kwotę raz, z wpisem w dzienniku', async (sprzedawca, pozycja, zNazwy, zPliku) => {
    expect(await ponowienie(sprzedawca, pozycja)).toEqual([zNazwy, zPliku]);
    expect(m.tables.audit_logs).toMatchObject([{ action: 'expense.vat_deduction_corrected', tenant_id: T, metadata: { vatDeductibleAmount: zPliku, before: zNazwy } }]);
    // KPiR, kafle i JPK_V7M liczą z tej kwoty na bieżąco, więc po poprawce są takie jak przy koszcie utworzonym od razu z plikiem.
    const raporty = async () => ({ kpir: kpirCostAmount(m.tables.expenses![0] as unknown as KpirCostInput), kafle: (await getCosts(baza(), T, LISTOPAD))[0], vat: await vatListopada() });
    const poPoprawce = await raporty();
    expect(poPoprawce).toMatchObject({ kpir: 324 - zPliku, kafle: { cost: 324 - zPliku, vatDeductible: zPliku }, vat: { doZaplaty: 230_000 - zPliku * 100, zakupy: zPliku === 0 ? 0 : 1 } });
    const poprawiony = m.tables.expenses![0]!;
    m.tables.expenses = [];
    m.tables.invoices![0]!.expenses = [];
    expect((await zeSkrzynki(zakup(sprzedawca))).vat_deductible_amount).toBe(zPliku);
    expect(await raporty()).toMatchObject({ kpir: poPoprawce.kpir, vat: poPoprawce.vat });
    m.tables.expenses = [poprawiony];
    m.tables.invoices![0]!.expenses = [{ id: poprawiony.id }];
    Object.assign(m.tables.expenses![0]!, { vat_deductible_amount: zNazwy });
    await runAutoCategorizeInbox({ invoiceId: F, tenantId: T, environment: 'test' }, ctx);
    expect(m.tables.expenses![0]!.vat_deductible_amount).toBe(zNazwy); // plik był już odczytany
  });

  it.each([
    ['koszt opisany', { is_reviewed: true }, () => {}],
    ['opisany, z pewną kategorią', { is_reviewed: true, categorization_confidence: 0.95 }, () => {}],
    ['kwota od człowieka', { vat_deductible_amount: 10 }, () => {}],
    ['decyzja w dzienniku', { id: 'k-1' }, () => { m.tables.audit_logs = [{ id: 'a', tenant_id: T, entity_type: 'expense', entity_id: 'k-1', action: 'expense.vat_deduction_set' }]; }],
    ['koszt zaakceptowany przez księgową', { id: 'k-1' }, () => { m.tables.expense_acceptances = [{ expense_id: 'k-1', tenant_id: T, decision: 'accepted' }]; }],
    ['firma zwolniona z VAT', {}, () => { m.tables.tenants = [{ id: T, vat_exemption_basis: 'art. 113 ust. 1 ustawy o VAT' }]; }],
    ['koszt z minionego miesiąca', {}, () => { vi.setSystemTime(new Date('2026-12-01T10:00:00Z')); }],
    ['faktura w euro', {}, () => { m.tables.invoices![0]!.currency = 'EUR'; }],
  ])('ponowienie nie zmienia: %s', async (_opis, zmiana, ustaw) => {
    const [przed, po] = await ponowienie('Hotel Testowy', 'Wynajem sali', zmiana, ustaw);
    expect(po).toBe((zmiana as Row).vat_deductible_amount ?? przed);
  });

  it('błąd poprawki nie blokuje warunków płatności: kwota z nazwy zostaje, a termin i rachunek się zapisują', async () => {
    m.zepsuta = 'expense_acceptances';
    expect(await ponowienie('Hotel Testowy', 'Wynajem sali')).toEqual([0, 0]);
    expect(m.tables.expenses![0]!.payment_terms).not.toBeNull();
  });
});

it('faktura z KSeF z datą sprzed roku nie jest pytaniem do klienta: datę podaje KSeF, a nie odczyt zdjęcia (Z-175)', async () => {
  vi.mocked(createProposal).mockClear();
  const koszt = await zeSkrzynki(zakup('Drukarnia Testowa', { issue_date: '2025-11-12' }));
  expect(koszt).toMatchObject({ issue_date: '2025-11-12' });
  expect(koszt.ocr_extracted_data ?? {}).not.toHaveProperty('uwagi_odczytu');
  expect(createProposal).not.toHaveBeenCalled();
});
