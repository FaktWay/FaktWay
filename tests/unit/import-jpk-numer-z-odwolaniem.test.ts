import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'xmlbuilder2';

import { memoryClient, type MemoryTables } from './helpers/baza-w-pamieci';

/**
 * Z-013: import JPK_FA sprzed dekodowania odwołań zapisał numer „FV&#47;1/2026”
 * dosłownie. Ten sam plik wgrany ponownie daje „FV/1/2026” i nie może utworzyć
 * drugiej faktury. Prawdziwa ścieżka: `runBulkImportFile` (parser i silnik);
 * zastąpione są tylko magazyn plików i baza.
 */
const state = vi.hoisted(() => ({ client: null as unknown, plik: '' }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => state.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => state.client }));
vi.mock('@/lib/import/file-storage', () => ({ downloadImportFile: vi.fn(async () => Buffer.from(state.plik, 'utf8')) }));

import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { processImportedInvoices } from '@/lib/import/import-engine';
import { dawnyNumerZImportu, numerDokumentu, numerZOryginalu } from '@/lib/import/numer-z-importu';
import { runBulkImportFile } from '@/lib/jobs/runners/bulk-import';
import type { JobContext } from '@/lib/jobs/registry';

const T = '11111111-1111-4111-8111-111111111111';
const INNA = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';
const PLIK = `imports/${T}/jpk.xml`;
const NIP = '1234567890';

const faktura = (numer: string) => `<Faktura><KodWaluty>PLN</KodWaluty><P_1>2026-09-15</P_1><P_2A>${numer}</P_2A><P_5B>${NIP}</P_5B><P_3A>Nabywca</P_3A><P_13_1>100.00</P_13_1><P_14_1>23.00</P_14_1><P_15>123.00</P_15><RodzajFaktury>VAT</RodzajFaktury></Faktura>
<FakturaWiersz><P_2B>${numer}</P_2B><P_7>Usługa</P_7><P_8A>szt.</P_8A><P_8B>1</P_8B><P_9A>100</P_9A><P_11>100.00</P_11><P_12>23</P_12></FakturaWiersz>`;
const jpk = (...numery: string[]) => `<?xml version="1.0" encoding="UTF-8"?><JPK><Naglowek><KodFormularza wariantFormularza="4">JPK_FA</KodFormularza><DataOd>2026-09-01</DataOd><DataDo>2026-09-30</DataDo></Naglowek><Podmiot1><IdentyfikatorPodmiotu><NIP>${NIP}</NIP><PelnaNazwa>Sprzedawca</PelnaNazwa></IdentyfikatorPodmiotu></Podmiot1>${numery.map(faktura).join('')}</JPK>`;

const ctx: JobContext = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_name, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
};
const zapisana = (id: string, tenant_id: string, internal_number: string) => ({
  id, tenant_id, direction: 'outgoing', seller_nip: NIP, issue_date: '2026-09-15', internal_number,
  ksef_number: null, ksef_status: 'draft', ksef_environment: null, xml_storage_path: null, origin: 'file_import', notes: null as string | null,
});

let tables: MemoryTables;
beforeEach(() => {
  tables = {
    import_jobs: [{ id: JOB, tenant_id: T, source: 'jpk_fa', source_file_path: PLIK, status: 'pending' }],
    contractors: [], products: [], invoice_line_items: [], xml_documents: [],
    invoices: [
      zapisana('a0000001-0000-4000-8000-000000000000', T, 'FV&#47;1/2026'),
      zapisana('a0000002-0000-4000-8000-000000000000', INNA, 'FV&#47;2/2026'),
    ],
  };
  state.client = memoryClient(tables, { maxRows: 1000 });
});

describe('ponowny import JPK_FA z numerem zapisanym odwołaniem', () => {
  it('faktura sprzed zmiany jest duplikatem, a nowa i ta z innej firmy nie blokują się', async () => {
    state.plik = jpk('FV&#47;1/2026', 'FV&#47;2/2026');
    await expect(runBulkImportFile({ importJobId: JOB, tenantId: T, filePath: PLIK, source: 'jpk_fa' }, ctx))
      .resolves.toEqual({ success: true, imported: 1 });
    expect(tables.invoices!.filter((r) => r.tenant_id === T).map((r) => r.internal_number)).toEqual(['FV&#47;1/2026', 'FV/2/2026']);
    expect(tables.import_jobs![0]!.warnings).toContain('Pominięto duplikat (DB): FV/1/2026');
  });

  it('plik FA(3) z tym samym numerem też jest duplikatem, bez względu na źródło', async () => {
    const fa3 = `<Faktura><Podmiot1><DaneIdentyfikacyjne><NIP>${NIP}</NIP><Nazwa>Sprzedawca</Nazwa></DaneIdentyfikacyjne></Podmiot1><Podmiot2><DaneIdentyfikacyjne><NIP>${NIP}</NIP><Nazwa>Nabywca</Nazwa></DaneIdentyfikacyjne></Podmiot2><Fa><KodWaluty>PLN</KodWaluty><P_1>2026-09-15</P_1><P_2>FV&#47;1/2026</P_2><P_13_1>100.00</P_13_1><P_14_1>23.00</P_14_1><P_15>123.00</P_15><RodzajFaktury>VAT</RodzajFaktury><FaWiersz><NrWierszaFa>1</NrWierszaFa><P_7>Usługa</P_7><P_8A>szt.</P_8A><P_8B>1</P_8B><P_9A>100</P_9A><P_11>100.00</P_11><P_12>23</P_12></FaWiersz></Fa></Faktura>`;
    tables.invoices!.push({ ...zapisana('a0000003-0000-4000-8000-000000000000', T, 'FV&#47;1/2026'), direction: 'incoming' });
    for (const invoiceDirection of ['outgoing', 'incoming'] as const) {
      const wynik = await processImportedInvoices({
        tenantId: T, importJobId: JOB, source: 'fa3_xml', invoiceDirection, invoices: [parseFa3Xml(fa3)],
        catalogPolicy: { contractors: 'skip', products: 'skip' },
      });
      expect(wynik.invoicesImported).toBe(0);
      expect(wynik.warnings).toContain('Pominięto duplikat (DB): FV/1/2026');
    }
  });

  it('dawny import bez znacznika pochodzenia (origin app, notatka [import]) też jest duplikatem', async () => {
    tables.invoices = [{ ...zapisana('a0000005-0000-4000-8000-000000000000', T, 'FV&#47;1/2026'), origin: 'app', notes: '[import] jpk_fa' }];
    state.plik = jpk('FV&#47;1/2026');
    await expect(runBulkImportFile({ importJobId: JOB, tenantId: T, filePath: PLIK, source: 'jpk_fa' }, ctx))
      .resolves.toEqual({ success: true, imported: 0 });
  });

  it('Z-084: faktura z historii KSeF bez notatki [import] też jest duplikatem przy imporcie z pliku', async () => {
    tables.invoices = [{
      ...zapisana('a0000006-0000-4000-8000-000000000000', T, 'FV&#47;1/2026'),
      origin: 'ksef_import', notes: 'notatka klienta', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: `${NIP}-20260915-0A1B2C3D4E5F-7A`,
    }];
    state.plik = jpk('FV/1/2026');
    await expect(runBulkImportFile({ importJobId: JOB, tenantId: T, filePath: PLIK, source: 'jpk_fa' }, ctx))
      .resolves.toEqual({ success: true, imported: 0 });
    expect(tables.invoices).toHaveLength(1);
  });

  it('numer wpisany ręcznie w FaktWay nie jest dekodowany, więc nie blokuje innej faktury', async () => {
    tables.invoices = [{ ...zapisana('a0000004-0000-4000-8000-000000000000', T, 'FV&#47;1/2026'), origin: 'app' }];
    state.plik = jpk('FV/1/2026');
    await expect(runBulkImportFile({ importJobId: JOB, tenantId: T, filePath: PLIK, source: 'jpk_fa' }, ctx))
      .resolves.toEqual({ success: true, imported: 1 });
  });

  it('historia z KSeF nie zapisuje drugi raz faktury znanej z dawnego JPK_FA: konflikt do wyjaśnienia', async () => {
    state.plik = jpk('FV/1/2026');
    const { parseJpkFaXml } = await import('@/lib/import/jpk-fa-parser');
    const wynik = await processImportedInvoices({
      tenantId: T, importJobId: JOB, source: 'ksef_history', invoiceDirection: 'outgoing', invoiceKsefStatus: 'accepted', ksefEnvironment: 'test',
      invoices: [{ ...parseJpkFaXml(state.plik).invoices[0]!, ksefNumber: `${NIP}-20260915-0A1B2C3D4E5F-7A` }],
      catalogPolicy: { contractors: 'skip', products: 'skip' },
    });
    expect(wynik).toMatchObject({ invoicesImported: 0, invoicesFailed: 1 });
    expect(wynik.warnings).toContain('FV/1/2026: konflikt numeru faktury z innym numerem KSeF w bazie');
  });
});

describe('Z-084: dawny zapis numeru i numer z oryginału', () => {
  it.each([
    ['FV&#47;1&#x2F;2026', 'FV/1/2026'],
    ['A&B&#47;1', 'A&B/1'],
    ['A&amp;B&#47;1', 'A&B/1'],
    // Jedno przejście: rozkodowany „&” nie tworzy nowego odwołania.
    ['FV&#38;#47;1', 'FV&#47;1'],
    ['A&amp;B/1', null],
  ])('rozpoznanie tej samej faktury: %s z importu to %s, a wpisany ręcznie się nie liczy', (internal_number, numer) => {
    expect(dawnyNumerZImportu({ internal_number, origin: 'ksef_import', notes: null })).toBe(numer);
    expect(dawnyNumerZImportu({ internal_number, origin: 'app', notes: null })).toBeNull();
  });

  it.each([
    [{ numerZOryginalu: 'FV/1' }, 'FV/1'],
    [{ parsed: {} }, 'FV&#47;1'],
    [{ numerZOryginalu: '' }, 'FV&#47;1'],
    [{ numerZOryginalu: 5 }, 'FV&#47;1'],
    [null, 'FV&#47;1'],
    [[], 'FV&#47;1'],
  ])('numer do plików przy fa3_data %j: %s', (fa3, numer) => {
    expect(numerDokumentu({ internal_number: 'FV&#47;1', origin: 'ksef_import', numer_z_oryginalu: numerZOryginalu(fa3) })).toBe(numer);
  });

  it.each(['app', 'file_import', 'ksef_inbox', null])('klucz dopisany fakturze z origin = %s się nie liczy', (origin) => {
    expect(numerDokumentu({ internal_number: 'FV/1', origin, numer_z_oryginalu: 'X' })).toBe('FV/1');
  });
});

// Od tego zależy, które pliki JPK sprzed Z-084 miały zły numer (runbook `synchronizacja-historii-ksef.md`).
describe('Z-084: dawny zapis numeru wpisany do pliku przez xmlbuilder2', () => {
  it.each([
    ['dziesiętny zostaje odwołaniem, czyli „/”', 'FV&#47;1', 'FV&#47;1'],
    ['szesnastkowy ma zakodowany „&”, czyli dosłowne „&#x2F;”', 'FV&#x2F;1', 'FV&amp;#x2F;1'],
  ])('%s', (_opis, zapis, wPliku) => {
    // Surowy tekst: czytnik `xmlbuilder2` rozkodowuje dwa razy i ukryłby różnicę.
    expect(create().ele('Numer').txt(zapis).end()).toContain(`<Numer>${wPliku}</Numer>`);
  });
});
