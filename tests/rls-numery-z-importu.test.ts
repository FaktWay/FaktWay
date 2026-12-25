import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-108 na prawdziwej bazie: dawny zapis numeru faktury z importu („FV&#47;1/2026”) staje się zwykłym numerem.
 * Faktury zapisuje prawdziwy silnik importu, a test tylko cofa wiersz do postaci sprzed Z-013 (`postarz`).
 * Zastąpione są klient serwisowy (baza testowa) i miejsce, w którym test przerywa przebieg.
 */
const st = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => st.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => st.client }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { generateJpkFa } from '@/lib/exports/jpk-fa-generator';
import { generateJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { validateJpkV7m } from '@/lib/exports/jpk-v7m-validator';
import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { FILE_IMPORT_SOURCES } from '@/lib/import/file-sources';
import { processImportedInvoices } from '@/lib/import/import-engine';
import { draftInvoiceRow } from '@/lib/invoices/build-from-form';
import { getCorrectionParentContext, saveCorrectionDraft, type CorrectionIssueContext } from '@/lib/invoices/issue-correction';
import type { JobContext } from '@/lib/jobs/registry';
import { poprawNumeryZImportu, runNumeryZImportu } from '@/lib/jobs/runners/numery-z-importu';
import { generateCorrectionInvoiceXml } from '@/lib/ksef/fa3-correction-generator';
import { classifyForProcessing, type ClassifyContext } from '@/lib/ksef/history-sync/classify';
import type { CorrectionInvoiceData } from '@/types/invoice-types';

const hasDatabase = Boolean(process.env.RLS_TEST_DATABASE_URL?.trim());
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey) : (null as unknown as SupabaseClient);

type Wiersz = Record<string, unknown> & { id: string; internal_number: string; fa3_data: Record<string, unknown> & { import?: Record<string, unknown> } };
type Awaria = (tabela: string, operacja: 'insert' | 'update', dane: Record<string, unknown>) => void | Promise<void>;

const FIRMA = '01080108-0000-4000-8000-000000000001';
const UZYTKOWNIK = '01080108-0000-4000-8000-000000000002';
// Fikcyjne NIP-y z poprawną sumą kontrolną, której wymaga schemat korekty.
const NIP = '5260001246';
const NABYWCA = '5252241585';
const ADRES = { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' };
const OKRES = { periodStart: '2026-09-01', periodEnd: '2026-09-30' };
const numerKsef = (n: number) => `${NIP}-20260910-${String(n).padStart(12, '0')}-00`;
let licznik = 0;

const plik = (numer: string) => `<Faktura><Podmiot1><DaneIdentyfikacyjne><NIP>${NIP}</NIP><Nazwa>Firma Z-108</Nazwa></DaneIdentyfikacyjne><Adres><KodKraju>PL</KodKraju><AdresL1>ul. Testowa 1</AdresL1><AdresL2>00-001 Warszawa</AdresL2></Adres></Podmiot1><Podmiot2><DaneIdentyfikacyjne><NIP>${NABYWCA}</NIP><Nazwa>Nabywca</Nazwa></DaneIdentyfikacyjne><Adres><KodKraju>PL</KodKraju><AdresL1>ul. Testowa 2</AdresL1><AdresL2>00-002 Warszawa</AdresL2></Adres></Podmiot2><Fa><KodWaluty>PLN</KodWaluty><P_1>2026-09-10</P_1><P_2>${numer}</P_2><P_6>2026-09-10</P_6><P_13_1>100.00</P_13_1><P_14_1>23.00</P_14_1><P_15>123.00</P_15><Adnotacje><P_16>2</P_16><P_17>2</P_17><P_18>2</P_18><P_18A>2</P_18A><Zwolnienie><P_19N>1</P_19N></Zwolnienie><NoweSrodkiTransportu><P_22N>1</P_22N></NoweSrodkiTransportu><P_23>2</P_23><PMarzy><P_PMarzyN>1</P_PMarzyN></PMarzy></Adnotacje><RodzajFaktury>VAT</RodzajFaktury><FaWiersz><NrWierszaFa>1</NrWierszaFa><P_7>Usługa</P_7><P_8A>szt.</P_8A><P_8B>1</P_8B><P_9A>100</P_9A><P_11>100.00</P_11><P_12>23</P_12></FaWiersz></Fa></Faktura>`;

const importuj = (xml: string, ksef: string | null, source = 'jpk_fa') => processImportedInvoices({
  tenantId: FIRMA, importJobId: '01080108-0000-4000-8000-0000000000aa', catalogPolicy: { contractors: 'skip', products: 'skip' },
  ...(ksef
    ? { source: 'ksef_history', invoiceKsefStatus: 'accepted', ksefEnvironment: 'test' as const, invoices: [parseFa3Xml(xml, { ksefNumber: ksef })] }
    : { source, invoices: [parseFa3Xml(xml)] }),
});

async function sprawdz<T>(zapytanie: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await zapytanie;
  if (error) throw new Error(error.message);
  return data;
}
const czytaj = async (id: string) => (await sprawdz(admin.from('invoices').select('*').eq('id', id).single())) as Wiersz;
const ustaw = (id: string, zmiana: Record<string, unknown>) => sprawdz(admin.from('invoices').update(zmiana).eq('id', id).select('id'));
const wszystkie = async () => (await sprawdz(admin.from('invoices').select('*').eq('tenant_id', FIRMA).order('id'))) as Wiersz[];
const audyt = async (id: string) =>
  (await sprawdz(admin.from('audit_logs').select('action, metadata').eq('tenant_id', FIRMA).eq('entity_id', id).like('action', 'invoice.import_number%'))) as Array<{ action: string; metadata: Record<string, unknown> }>;

/** Faktura z prawdziwego importu ze zwykłym numerem. */
async function nowa(numer: string, ksef: string | null = numerKsef(++licznik)): Promise<Wiersz> {
  const przed = new Set((await wszystkie()).map((w) => w.id));
  const wynik = await importuj(plik(numer), ksef);
  expect(wynik, wynik.warnings.join('; ')).toMatchObject({ invoicesImported: 1, invoicesFailed: 0 });
  return (await wszystkie()).find((w) => !przed.has(w.id))!;
}
/** Wiersz, jaki zapisał import sprzed Z-013: numer dosłowny i ślad importu bez znacznika, z dawną datą. */
async function postarz(w: Wiersz, zapis: string, zmiana: Record<string, unknown> = {}): Promise<Wiersz> {
  const { numerRozkodowany: _znacznik, ...slad } = w.fa3_data.import!;
  await ustaw(w.id, { internal_number: zapis, fa3_data: { ...w.fa3_data, import: { ...slad, importedAt: '2026-10-01T10:00:00.000Z' } }, ...zmiana });
  return czytaj(w.id);
}
/** Pozycja listy faktur z KSeF: numer, jaki podaje KSeF. */
const wHistorii = (w: Wiersz, numer: string, environment = 'test') => sprawdz(admin.from('ksef_history_items').insert({
  tenant_id: FIRMA, environment, direction: w.direction, ksef_number: w.ksef_number, invoice_number: numer, issue_date: '2026-09-10', status: 'imported',
}).select('id'));
/** `dawna(zapis)`: faktura sprzed Z-013 z numerem w tym zapisie. Do pliku idzie numer pomocniczy, a KSeF podaje `oryginal`. */
async function dawna(zapis: string, zmiana: Record<string, unknown> = {}, ksef?: string | null, oryginal: string | null = zapis.replace(/&#(47|x2F);/, '/')) {
  const w = await postarz(await nowa(`POM/${licznik}`, ksef), zapis, zmiana);
  if (w.ksef_number && oryginal) await wHistorii(w, oryginal);
  return w;
}

/** Baza jest wspólna dla testów, a zadanie obejmuje wszystkie firmy: odczyty zawężamy do firmy testu. */
const klient = (awaria: Awaria = () => {}) => ({
  from: (t: string) => ({
    select: (k: string, o?: { count?: 'exact'; head?: boolean }) => {
      const zapytanie = admin.from(t).select(k, o);
      return t === 'invoice_line_items' ? zapytanie : zapytanie.eq('tenant_id', FIRMA);
    },
    update: (p: Record<string, unknown>) => {
      const zapytanie = admin.from(t).update(p);
      const wyslij = zapytanie.then.bind(zapytanie);
      zapytanie.then = ((ok: never, zle: never) => Promise.resolve(awaria(t, 'update', p)).then(() => wyslij((x) => x)).then(ok, zle)) as typeof zapytanie.then;
      return zapytanie;
    },
    insert: async (p: Record<string, unknown>) => {
      await awaria(t, 'insert', p);
      return admin.from(t).insert(p);
    },
  }),
}) as unknown as SupabaseClient;

async function przebieg(awaria?: Awaria) {
  const c = klient(awaria);
  st.client = c;
  try {
    return await poprawNumeryZImportu(c);
  } finally {
    st.client = admin;
  }
}

async function korekta(rodzic: Wiersz, status: string, numerRodzica = rodzic.internal_number): Promise<string> {
  const id = `01080108-0002-4000-8000-${String(++licznik).padStart(12, '0')}`;
  await sprawdz(admin.from('invoices').insert({
    id, tenant_id: FIRMA, direction: 'outgoing', origin: 'app', internal_number: `KOR/${licznik}`, invoice_type: 'KOR', invoice_kind: 'correction',
    parent_invoice_id: rodzic.id, correction_reason: 'test', correction_type: 'before_after', issue_date: '2026-09-20', seller_nip: NIP, buyer_nip: NABYWCA,
    gross_total: -12.3, net_total: -10, vat_total: -2.3, ksef_status: status, fa3_data: {}, seller_data: { nip: NIP }, buyer_data: { nip: NABYWCA },
    special_data: { correctionData: { parentInvoiceNumber: numerRodzica } },
    ...(status === 'accepted' ? { ksef_number: numerKsef(licznik), ksef_environment: 'test', xml_storage_path: 'k.xml' } : {}),
  }).select('id'));
  return id;
}

const pozycje = (xml: string, znacznik: string) => [...xml.matchAll(new RegExp(`<${znacznik}>([^<]*)</${znacznik}>`, 'g'))].map((m) => m[1]).sort();
async function jpkV7m() {
  const { issuedInvoices } = await fetchInvoicesForExport({ tenantId: FIRMA, ...OKRES, direction: 'issued' });
  const xml = generateJpkV7m({
    issuer: { nip: NIP, name: 'Firma Z-108', email: 'biuro@example.test', taxOfficeCode: '1433' }, ...OKRES, issuedInvoices, generatedAt: new Date('2026-10-01T10:00:00Z'),
  });
  expect((await validateJpkV7m(xml)).errors).toEqual([]);
  return pozycje(xml, 'DowodSprzedazy');
}
async function jpkFa() {
  const dane = await fetchInvoicesForExport({ tenantId: FIRMA, ...OKRES, direction: 'issued' });
  const registeredAddress = { voivodeship: 'MAZOWIECKIE', county: 'Warszawa', commune: 'Mokotów', street: 'Testowa', buildingNumber: '1', city: 'Warszawa', postCode: '00-001' };
  return pozycje(generateJpkFa({ issuer: { ...dane.issuer, taxOfficeCode: '1433', registeredAddress }, ...OKRES, issuedInvoices: dane.issuedInvoices, generatedAt: new Date('2026-10-01T10:00:00Z') }), 'P_2A');
}

describe.skipIf(!hasDatabase)('Z-108: dawny zapis numeru faktury z importu', () => {
  let boss: PgBoss;
  const sprzatnij = async () => {
    // Wyzwalacze bronią przyjętych faktur i dziennika: baza testowa, rola replica.
    await boss.getDb().executeSql(`BEGIN; SET LOCAL session_replication_role = replica;
      DELETE FROM public.audit_logs WHERE tenant_id = '${FIRMA}';
      DELETE FROM public.ksef_history_items WHERE tenant_id = '${FIRMA}';
      DELETE FROM public.ksef_submissions WHERE tenant_id = '${FIRMA}';
      DELETE FROM public.invoice_line_items WHERE invoice_id IN (SELECT id FROM public.invoices WHERE tenant_id = '${FIRMA}');
      DELETE FROM public.invoices WHERE tenant_id = '${FIRMA}'; COMMIT;`);
  };

  beforeAll(async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    st.client = admin;
    boss = new PgBoss({ connectionString: getRlsTestDatabaseUrl(), schema: 'pgboss', schedule: false, supervise: false });
    await boss.start();
    await sprzatnij();
    await sprawdz(admin.from('tenants').upsert({ id: FIRMA, nip: NIP, name: 'Firma Z-108', address_json: ADRES }, { onConflict: 'id' }).select('id'));
  }, 60_000);
  beforeEach(sprzatnij);
  afterAll(async () => {
    await sprzatnij();
    await admin.from('tenants').delete().eq('id', FIRMA);
    await boss.stop({ graceful: false, close: true });
    vi.unstubAllEnvs();
  });

  it('oba zapisy stają się zwykłym numerem, JPK_V7M go podaje, a drugi przebieg niczego nie zmienia', async () => {
    const [a, b] = [await dawna('FV&#47;1/2026'), await dawna('FV&#x2F;2/2026')];
    expect(await jpkV7m()).toContain('FV&amp;#x2F;2/2026');

    expect(await przebieg()).toEqual({ poprawiona: 2, zostawiona: 0, bez_zmian: 0, bledy: [] });
    const po = await wszystkie();
    expect(await jpkV7m()).toEqual(['FV/1/2026', 'FV/2/2026']);
    for (const [przed, numer] of [[a, 'FV/1/2026'], [b, 'FV/2/2026']] as const) {
      const w = po.find((x) => x.id === przed.id)!;
      const slad = { ...przed.fa3_data.import, numerRozkodowany: true, dawnyNumer: { numer: przed.internal_number, od: expect.any(String) } };
      // Poza numerem, śladem importu i `updated_at` wiersz jest bez zmian.
      expect(w).toEqual({ ...przed, internal_number: numer, fa3_data: { ...przed.fa3_data, import: slad }, updated_at: w.updated_at });
      expect(await audyt(w.id)).toEqual([{ action: 'invoice.import_number_corrected', metadata: { old_number: przed.internal_number, new_number: numer, changed_at: (w.fa3_data.import!.dawnyNumer as { od: string }).od, source: 'system' } }]);
    }

    // Dwie „bez zmian” to ponowne sprawdzenie świeżych poprawek.
    expect(await przebieg()).toEqual({ poprawiona: 0, zostawiona: 0, bez_zmian: 2, bledy: [] });
    expect(await wszystkie()).toEqual(po);
    expect(await audyt(a.id)).toHaveLength(1);
  });

  it('szkic z pliku, zakup i dawny import z origin app też dostają zwykły numer', async () => {
    const szkic = await dawna('FV&#47;3/2026', {}, null);
    const zakup = await dawna('FV&#47;4/2026', { direction: 'incoming' });
    const app = await dawna('FV&#47;5/2026', { origin: 'app', notes: 'notatka zmieniona przez klienta' });
    expect([szkic.ksef_status, szkic.origin]).toEqual(['draft', 'file_import']);
    expect(await przebieg()).toMatchObject({ poprawiona: 3, bledy: [] });
    expect(await Promise.all([szkic, zakup, app].map(async (w) => (await czytaj(w.id)).internal_number))).toEqual(['FV/3/2026', 'FV/4/2026', 'FV/5/2026']);
  });

  describe('zostają bez zmian', () => {
    const bezZmian = async (w: Wiersz) => {
      await przebieg();
      expect(await czytaj(w.id)).toEqual(w);
      return audyt(w.id);
    };

    it('numer z „&#47;” z nowego importu', async () => {
      // W pliku „&amp;#47;” to tekst „&#47;”: prawdziwa część numeru.
      const w = await nowa('FV&amp;#47;1/2026');
      expect(w.internal_number).toBe('FV&#47;1/2026');
      expect(await bezZmian(w)).toEqual([]);
    });

    // Prawdziwy wiersz formularza: `fa3_data` to cała faktura z formularza, więc śladu importu już nie ma.
    const zFormularza = draftInvoiceRow(FIRMA, { internalNumber: 'FV&#47;1/2026', seller: {}, buyer: {}, payment: {} } as never).fa3_data;
    it.each([
      ['numer wpisany ręcznie, także z notatką „[import]”', { origin: 'app', notes: '[import] wpisane przez klienta', fa3_data: { internalNumber: 'FV&#47;1/2026' } }],
      ['faktura wystawiona w FaktWay', { origin: 'app', notes: null, fa3_data: { internalNumber: 'FV&#47;1/2026', lines: [] } }],
      ['szkic z importu zapisany potem w formularzu', { origin: 'file_import', fa3_data: zFormularza }],
      ['faktura wysłana stąd do KSeF', { submitted_to_ksef_at: '2026-09-10T10:00:00Z' }],
      ['faktura z kolejki offline', { offline_idempotency_key: '01080108-0003-4000-8000-000000000001' }],
      ['szkic z pliku po nieudanej wysyłce', { ksef_status: 'failed' }, null],
    ])('%s', async (_opis, zmiana, ksef?: string | null) => {
      expect(await bezZmian(await dawna('FV&#47;1/2026', zmiana, ksef))).toEqual([]);
    });

    it('numer z CSV: ten sam plik poda go drugi raz i nie tworzy drugiej faktury', async () => {
      // Parsery CSV nie rozkodowują odwołań, więc „&#47;” to numer z pliku, przed Z-013 i dziś.
      const csv = () => importuj(plik('FV&amp;#47;1/2026'), null, 'fakturownia_csv');
      expect(await csv()).toMatchObject({ invoicesImported: 1 });
      const w = await postarz((await wszystkie())[0]!, 'FV&#47;1/2026');
      expect(await bezZmian(w)).toEqual([]);
      expect(await csv()).toMatchObject({ invoicesImported: 0, invoicesFailed: 0 });
      expect(await wszystkie()).toHaveLength(1);
    });

    it.each([...FILE_IMPORT_SOURCES, 'ocr_photo', 'nowe_zrodlo', null])('źródło %s: tylko importy z XML są na liście', async (source) => {
      const w = await dawna('FV&#47;1/2026', {}, null);
      await ustaw(w.id, { fa3_data: { ...w.fa3_data, import: { ...w.fa3_data.import, source } } });
      expect(await bezZmian(await czytaj(w.id))).toEqual([]);
    });

    const zostawiona = (reason: string, correct_number = 'FV/1/2026') =>
      ({ action: 'invoice.import_number_left', metadata: { reason, old_number: 'FV&#47;1/2026', correct_number, other_invoice_id: null, source: 'system' } });

    it.each(['2026-12-22T22:53:22.000Z', '2027-01-15T10:00:00.000Z', 'nieczytelna', null])('plik wczytany %s, gdy parser mógł już rozkodować numer: wpis dla operatora', async (importedAt) => {
      const w = await dawna('FV&#47;1/2026', {}, null);
      await ustaw(w.id, { fa3_data: { ...w.fa3_data, import: { ...w.fa3_data.import, importedAt } } });
      const przed = await czytaj(w.id);
      expect(await bezZmian(przed)).toEqual([zostawiona('import_date')]);
      expect(await bezZmian(przed)).toHaveLength(1);
    });

    it('KSeF podaje numer z „&#47;”: zapis w bazie jest poprawny', async () => {
      expect(await bezZmian(await dawna('FV&#47;1/2026', {}, undefined, 'FV&#47;1/2026'))).toEqual([]);
    });

    it('KSeF podaje jeszcze inny numer: wpis dla operatora z numerem z KSeF', async () => {
      expect(await bezZmian(await dawna('FV&#47;1/2026', {}, undefined, 'FV-1/2026'))).toEqual([zostawiona('original_differs', 'FV-1/2026')]);
    });

    it('numeru z KSeF jeszcze nie ma: wpis dla operatora, a gdy historia go poda, numer się poprawia', async () => {
      const w = await dawna('FV&#47;1/2026', {}, undefined, null);
      // Ta sama faktura w innym środowisku KSeF niczego nie dowodzi.
      await wHistorii(w, 'FV/1/2026', 'demo');
      expect(await bezZmian(w)).toEqual([zostawiona('original_unknown')]);
      await wHistorii(w, 'FV/1/2026');
      expect(await przebieg()).toMatchObject({ poprawiona: 1, zostawiona: 0 });
      expect((await czytaj(w.id)).internal_number).toBe('FV/1/2026');
    });

    it('faktura z próbą wysyłki i oryginał zapisany po decyzji o duplikacie', async () => {
      const wyslana = await dawna('FV&#47;1/2026');
      await sprawdz(admin.from('ksef_submissions').insert({ tenant_id: FIRMA, invoice_id: wyslana.id, submission_type: 'online', status: 'failed' }).select('id'));
      const oryginal = await dawna('FV&#47;2/2026');
      await ustaw(oryginal.id, { fa3_data: { ...oryginal.fa3_data, import: { ...oryginal.fa3_data.import, source: 'ksef_duplicate_decision' } } });
      expect(await bezZmian(await czytaj(oryginal.id))).toEqual([]);
      expect(await bezZmian(await czytaj(wyslana.id))).toEqual([]);
    });

    it.each(['draft', 'failed', 'rejected'])('faktura z niewysłaną korektą (%s): jeden wpis dla operatora, a po wysłaniu korekty numer się poprawia', async (status) => {
      const w = await dawna('FV&#47;1/2026');
      const kor = await korekta(w, status);
      const wpis = { action: 'invoice.import_number_left', metadata: { reason: 'unsent_correction', old_number: 'FV&#47;1/2026', correct_number: 'FV/1/2026', other_invoice_id: kor, source: 'system' } };
      expect(await bezZmian(w)).toEqual([wpis]);
      expect(await bezZmian(w)).toEqual([wpis]);

      await ustaw(kor, { ksef_status: 'accepted', ksef_number: numerKsef(900), ksef_environment: 'test', xml_storage_path: 'k.xml' });
      expect(await przebieg()).toMatchObject({ poprawiona: 1, zostawiona: 0 });
      expect((await czytaj(w.id)).internal_number).toBe('FV/1/2026');
    });

    it('numer zajęty przez inną fakturę firmy: jeden wpis dla operatora', async () => {
      const inna = await nowa('FV/1/2026');
      const w = await dawna('FV&#47;1/2026');
      const wpis = { action: 'invoice.import_number_left', metadata: { reason: 'number_taken', old_number: 'FV&#47;1/2026', correct_number: 'FV/1/2026', other_invoice_id: inna.id, source: 'system' } };
      expect(await bezZmian(w)).toEqual([wpis]);
      expect(await bezZmian(w)).toEqual([wpis]);
      expect(await czytaj(inna.id)).toEqual(inna);
    });

    it('zakup: ten sam numer blokuje tylko u tego samego sprzedawcy i dnia', async () => {
      const zakup = { direction: 'incoming' };
      const a = await dawna('FV&#47;1/2026', zakup);
      const b = await dawna('FV&#47;2/2026', zakup);
      const tenSam = await nowa('FV/1/2026');
      await ustaw(tenSam.id, zakup);
      const innySprzedawca = await nowa('FV/2/2026');
      await ustaw(innySprzedawca.id, { ...zakup, seller_nip: NABYWCA });
      expect(await przebieg()).toMatchObject({ poprawiona: 1, zostawiona: 1 });
      expect([(await czytaj(a.id)).internal_number, (await czytaj(b.id)).internal_number]).toEqual(['FV&#47;1/2026', 'FV/2/2026']);
    });
  });

  it('numer zajęty dopiero w chwili zapisu: indeks bazy odmawia, faktura zostaje z wpisem dla operatora', async () => {
    const w = await dawna('FV&#47;1/2026');
    let innaId = '';
    const wynik = await przebieg(async (tabela, operacja, dane) => {
      if (tabela === 'invoices' && operacja === 'update' && dane.internal_number === 'FV/1/2026') innaId = (await nowaObok()).id;
    });
    async function nowaObok() {
      const klientPrzebiegu = st.client;
      st.client = admin;
      const f = await nowa('POM/OBOK');
      await ustaw(f.id, { internal_number: 'FV/1/2026' });
      st.client = klientPrzebiegu;
      return f;
    }
    expect(wynik).toMatchObject({ poprawiona: 0, zostawiona: 1, bledy: [] });
    expect(await czytaj(w.id)).toEqual(w);
    expect(await audyt(w.id)).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ reason: 'number_taken', other_invoice_id: innaId }) })]);
  });

  it.each([
    ['przed zmianą numeru', 1, (t: string, o: string, d: Record<string, unknown>) => t === 'invoices' && o === 'update' && d.internal_number === 'FV/1/2026'],
    ['po ostatnim sprawdzeniu', 2, (t: string, o: string) => t === 'audit_logs' && o === 'insert'],
  ])('korekta z dawnym numerem zapisana %s: numer faktury zostaje poprawny, a operator dostaje jeden wpis', async (_opis, przebiegi, chwila) => {
    const w = await dawna('FV&#47;1/2026');
    let kor = '';
    for (let i = 0; i < przebiegi; i += 1) {
      await przebieg(async (t, o, d) => { if (!kor && chwila(t, o, d)) kor = await korekta(w, 'draft'); });
    }
    const wpisy = await audyt(w.id);
    expect(wpisy.map((x) => x.action).sort()).toEqual(['invoice.import_number_corrected', 'invoice.import_number_left']);
    expect(wpisy).toContainEqual({ action: 'invoice.import_number_left', metadata: { reason: 'correction_old_number', old_number: 'FV&#47;1/2026', correct_number: 'FV/1/2026', other_invoice_id: kor, source: 'system' } });
    // Wyjście z runbooka: klient usuwa szkic i wystawia korektę z poprawnym numerem.
    await sprawdz(admin.from('invoices').delete().eq('id', kor).select('id'));
    await korekta(await czytaj(w.id), 'accepted');
    await przebieg();
    expect((await czytaj(w.id)).internal_number).toBe('FV/1/2026');
    expect(await audyt(w.id)).toHaveLength(2);
  });

  it('uzupełnienie z historii KSeF w trakcie poprawki nie kasuje jej śladu', async () => {
    const w = await dawna('FV&#47;1/2026');
    const { import: slad, parsed } = w.fa3_data;
    await ustaw(w.id, { fa3_data: { import: slad, parsed } });
    let raz = true;
    // Silnik ma już odczytaną fakturę, a przed jego zapisem zadanie zmienia numer.
    st.client = klient(async (t, o, d) => {
      if (raz && t === 'invoices' && o === 'update' && d.fa3_data) { raz = false; await przebieg(); }
    });
    const uzupelnij = () => importuj(plik('FV&#47;1/2026'), w.ksef_number as string);
    expect(await uzupelnij()).toMatchObject({ invoicesFailed: 1 });
    st.client = admin;
    expect(await uzupelnij()).toMatchObject({ invoicesImported: 0, invoicesFailed: 0 });
    expect(await czytaj(w.id)).toMatchObject({ internal_number: 'FV/1/2026', fa3_data: { annotations: { splitPayment: 2 }, import: { dawnyNumer: { numer: 'FV&#47;1/2026' } } } });
    expect(await audyt(w.id)).toHaveLength(1);
  });

  it('faktura zmieniona w trakcie przebiegu zostaje, następny przebieg ją poprawia', async () => {
    const w = await dawna('FV&#47;1/2026');
    let raz = true;
    expect(await przebieg(async (tabela, operacja) => {
      if (raz && tabela === 'invoices' && operacja === 'update') { raz = false; await ustaw(w.id, { notes: 'zmiana klienta' }); }
    })).toMatchObject({ poprawiona: 0, bez_zmian: 1 });
    expect(await czytaj(w.id)).toMatchObject({ internal_number: 'FV&#47;1/2026', notes: 'zmiana klienta' });
    expect(await przebieg()).toMatchObject({ poprawiona: 1 });
    expect(await czytaj(w.id)).toMatchObject({ internal_number: 'FV/1/2026', notes: 'zmiana klienta' });
  });

  it('przebieg przerwany po zmianie numeru kończy następny, z jednym wpisem w audycie', async () => {
    const w = await dawna('FV&#47;1/2026');
    expect((await przebieg((t, o) => { if (t === 'audit_logs' && o === 'insert') throw new Error('worker zatrzymany'); })).bledy).toHaveLength(1);
    expect((await czytaj(w.id)).internal_number).toBe('FV/1/2026');
    expect(await audyt(w.id)).toEqual([]);

    expect(await przebieg()).toMatchObject({ poprawiona: 1, bledy: [] });
    expect(await przebieg()).toMatchObject({ poprawiona: 0, bledy: [] });
    expect(await audyt(w.id)).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ old_number: 'FV&#47;1/2026', new_number: 'FV/1/2026' }) })]);
  });

  it('błąd jednej faktury nie zatrzymuje pozostałych, a zadanie kończy się błędem, żeby ponowić', async () => {
    const [zla, dobra] = [await dawna('FV&#47;1/2026'), await dawna('FV&#47;2/2026')];
    st.client = klient((tabela, operacja, dane) => {
      if (tabela === 'invoices' && operacja === 'update' && dane.internal_number === 'FV/1/2026') throw new Error('limit czasu');
    });
    const ctx = { attempt: 0, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, step: { run: async (_n: string, fn: () => unknown) => fn() } } as unknown as JobContext;
    await expect(runNumeryZImportu(ctx)).rejects.toThrow('1 faktur z błędem');
    expect([(await czytaj(zla.id)).internal_number, (await czytaj(dobra.id)).internal_number]).toEqual(['FV&#47;1/2026', 'FV/2/2026']);
    st.client = klient();
    await expect(runNumeryZImportu(ctx)).resolves.toEqual({ poprawiona: 1, zostawiona: 0, bez_zmian: 1 });
    st.client = admin;
  });

  it('po poprawce historia KSeF i ponowny import tego samego pliku poznają fakturę', async () => {
    const zHistorii = await dawna('FV&#47;1/2026');
    const zPliku = await dawna('FV&#x2F;2/2026', {}, null);
    await przebieg();

    const ctx: ClassifyContext = { admin: admin as never, tenantId: FIRMA, environment: 'test', direction: 'outgoing', streamId: 'strumien' } as ClassifyContext;
    await expect(classifyForProcessing(ctx, {
      ksef_number: zHistorii.ksef_number as string, invoice_number: 'FV/1/2026', issue_date: '2026-09-10', reason_code: null,
      counterparty_nip: NABYWCA, gross_amount: 123, invoice_hash: null, invoice_id: null,
    } as never)).resolves.toMatchObject({ action: 'resolve', reason: 'already_present', invoiceId: zHistorii.id });
    expect(await importuj(plik('FV&#47;1/2026'), zHistorii.ksef_number as string)).toMatchObject({ invoicesImported: 0, invoicesFailed: 0 });
    for (const numer of ['FV&#47;1/2026', 'FV&#x2F;2/2026']) expect(await importuj(plik(numer), null)).toMatchObject({ invoicesImported: 0, invoicesFailed: 0 });
    expect((await wszystkie()).map((w) => w.id).sort()).toEqual([zHistorii.id, zPliku.id].sort());
  });

  it('faktura z numerem z oryginału ma w plikach JPK ten sam numer co przed poprawką', async () => {
    // Bez pozycji w historii: dowodem jest numer zapisany z oryginału.
    const w = await dawna('FV&#x2F;1/2026', {}, undefined, null);
    await ustaw(w.id, { fa3_data: { ...w.fa3_data, numerZOryginalu: 'FV/1/2026' } });
    const przed = [await jpkV7m(), await jpkFa()];
    expect(przed).toEqual([['FV/1/2026'], ['FV/1/2026']]);
    expect(await przebieg()).toMatchObject({ poprawiona: 1 });
    expect((await czytaj(w.id)).internal_number).toBe('FV/1/2026');
    expect([await jpkV7m(), await jpkFa()]).toEqual(przed);
  });

  it('korekta do poprawionej faktury ma w pliku FA(3) numer „FV/1/2026”, a z dawnym numerem się nie zapisze', async () => {
    const w = await dawna('FV&#x2F;1/2026');
    await przebieg();
    const zrodlo = async (): Promise<CorrectionIssueContext> => ({ supabase: admin, userId: UZYTKOWNIK, tenant: { id: FIRMA, nip: NIP, name: 'Firma Z-108', address: ADRES } });
    const rodzic = await getCorrectionParentContext(zrodlo, w.id);
    if (!rodzic.success) throw new Error(rodzic.error);
    const zapisz = (parentInvoiceNumber: string) => saveCorrectionDraft(zrodlo, {
      invoiceType: 'correction', internalNumber: 'KOR/1/2026', issueDate: '2026-09-20', paymentMethod: 'transfer', paymentDueDate: '2026-09-30',
      parentInvoiceId: w.id, parentInvoiceNumber, parentInvoiceIssueDate: rodzic.issueDate, parentKsefNumber: rodzic.ksefNumber!,
      correctionReason: 'Anulowanie', typKorekty: '2', correctionType: 'cancellation', seller: rodzic.seller, buyer: rodzic.buyer,
      linesBefore: rodzic.linesBefore, linesAfter: [],
    } as never);
    // Kopia robocza formularza sprzed poprawki, także po wielu dniach: zapis odmawia dawnego numeru.
    expect(await zapisz('FV&#x2F;1/2026')).toMatchObject({ success: false, error: expect.stringContaining('Wybierz ją ponownie') });
    const wynik = await zapisz(rodzic.internalNumber!);
    if (!wynik.success) throw new Error(wynik.error);
    const zapisana = (await czytaj(wynik.invoiceId)).special_data as { correctionData: CorrectionInvoiceData };
    expect(generateCorrectionInvoiceXml(zapisana.correctionData)).toContain('<NrFaKorygowanej>FV/1/2026</NrFaKorygowanej>');
  });
});
