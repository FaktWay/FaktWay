import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryClient, type MemoryTables } from './helpers/baza-w-pamieci';

const db = vi.hoisted(() => ({ tables: {} as MemoryTables, failUpdateOf: [] as string[] }));
vi.mock('@/lib/supabase/server', async () => {
  const { memoryClient: client } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => client(db.tables, { failUpdateOf: db.failUpdateOf }) };
});
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient: client } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => client(db.tables, { failUpdateOf: db.failUpdateOf }) };
});

import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { exportScopeFor } from '@/lib/exports/export-scope';
import { jpkFaBlocker } from '@/lib/exports/jpk-fa-readiness';
import { generateJpkFa } from '@/lib/exports/jpk-fa-generator';
import { validateJpkFa } from '@/lib/exports/jpk-fa-validator';
import { generateJpkV7m, summarizeJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { validateJpkV7m } from '@/lib/exports/jpk-v7m-validator';
import { fa3ImportContent } from '@/lib/import/fa3-content';
import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { processImportedInvoices } from '@/lib/import/import-engine';
import { parentAnnotationsForCorrection } from '@/lib/invoices/correction-annotations';
import { generateFA3Xml } from '@/lib/xml/fa3-generator';
import { finalizeInvoice } from '@/lib/xml/invoice-calculator';
import { validateFA3 } from '@/lib/xml/validator';
import type { Invoice, VatRate } from '@/types/invoice';

/**
 * C5b (plan „zero zgubionych faktur”, C5): import historii z KSeF gubił datę
 * sprzedaży (P_6, OkresFa, P_6A — `sale_date` zawsze NULL) i całe Adnotacje
 * (metoda kasowa, MPP, samofakturowanie, odwrotne obciążenie, zwolnienie,
 * procedury szczególne). JPK dostawał wtedy „nie dotyczy” tam, gdzie oryginał
 * w KSeF mówi „tak”, a faktury z procedurą, której FaktWay nie wykazuje
 * (P_23, marża, nowe środki transportu, FP, TP, GTU…), szły do JPK po cichu.
 *
 * Prawdziwy łańcuch jak w C5a: plik FA(3) z generatora (zmieniony tak, jak
 * wystawiłby go inny program, i sprawdzony XSD MF) → `parseFa3Xml` →
 * `processImportedInvoices` → `fetchInvoicesForExport` → JPK z walidacją XSD.
 * Atrapa tylko bazy. NIP fikcyjny 1234567890 (AGENTS.md).
 */

const T = 'firma-a';
const NIP = '1234567890';
const ADRES = {
  voivodeship: 'MAZOWIECKIE', county: 'Warszawa', commune: 'Mokotów', street: 'ul. Testowa',
  buildingNumber: '1', city: 'Warszawa', postCode: '00-001',
};
const BASIS = 'art. 113 ust. 1 ustawy o VAT';

let ksefCounter = 0;
const ksefNumber = () => `${NIP}-20260910-0100A0B0C0D${++ksefCounter}-AF`.slice(0, 35);

function invoice(number: string, lines: Array<{ rate: VatRate; net: number }>, o: Partial<Invoice> = {}): Invoice {
  const finalized = finalizeInvoice({
    internalNumber: number,
    type: 'VAT',
    issueDate: '2026-09-10',
    saleDate: '2026-09-10',
    seller: { nip: NIP, name: 'Firma testowa', address: { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' } },
    buyer: { nip: NIP, name: 'Nabywca testowy', address: { countryCode: 'PL', addressLine1: 'ul. Testowa 2', addressLine2: '00-002 Warszawa' } },
    lines: lines.map((l, i) => ({ ordinal: i + 1, name: `Usługa ${i + 1}`, unit: 'usł.', quantity: 1, unitPriceNet: l.net, vatRate: l.rate })),
    payment: { currency: 'PLN', dueDate: '2026-09-24', method: 'transfer', bankAccount: '61109010140000071219812874' },
    ...o,
  } as Invoice);
  const needsBasis = lines.some((l) => l.rate === 'zw');
  return (needsBasis ? { ...finalized, annotations: { vatExemptionBasis: BASIS } } : finalized) as Invoice;
}

// Fikcyjny NIP nie ma sumy kontrolnej — walidacja treści wyłączona, XSD sprawdzamy osobno.
const xmlOf = (inv: Invoice) => generateFA3Xml(inv, { validate: false, generatedAt: new Date('2026-09-10T08:00:00Z') });
const xml23 = (number: string) => xmlOf(invoice(number, [{ rate: '23', net: 1000 }]));

// ── Zmiany pliku, jakie robi inny program wystawiający fakturę ───────────────
const replaceOnce = (xml: string, from: string, to: string) => {
  expect(xml, `brak ${from} w pliku`).toContain(from);
  return xml.replace(from, to);
};
const setP6 = (xml: string, date: string) => xml.replace(/<P_6>[^<]*<\/P_6>/, `<P_6>${date}</P_6>`);
const noP6 = (xml: string) => xml.replace(/<P_6>[^<]*<\/P_6>/, '');
const period = (xml: string, from: string, to: string) =>
  xml.replace(/<P_6>[^<]*<\/P_6>/, `<OkresFa><P_6_Od>${from}</P_6_Od><P_6_Do>${to}</P_6_Do></OkresFa>`);
const lineDates = (xml: string, dates: string[]) =>
  dates.reduce((x, d, i) => replaceOnce(x, `<NrWierszaFa>${i + 1}</NrWierszaFa>`, `<NrWierszaFa>${i + 1}</NrWierszaFa><P_6A>${d}</P_6A>`), xml);
const flag = (xml: string, field: string, value: string) => replaceOnce(xml, `<${field}>2</${field}>`, `<${field}>${value}</${field}>`);
const afterRodzaj = (xml: string, fragment: string) => replaceOnce(xml, '</RodzajFaktury>', `</RodzajFaktury>${fragment}`);
const afterP12 = (xml: string, fragment: string) => replaceOnce(xml, '</P_12>', `</P_12>${fragment}`);

async function expectSchemaValid(xml: string) {
  const result = await validateFA3(xml);
  expect(result.errors, 'plik testowy musi przejść XSD FA(3) — taki KSeF przyjmuje').toEqual([]);
  expect(result.valid).toBe(true);
}

async function importXml(xml: string, o: { direction?: 'outgoing' | 'incoming'; ksef?: string; source?: 'ksef_history' | 'fa3_xml' } = {}) {
  return processImportedInvoices({
    tenantId: T,
    importJobId: 'job-1',
    source: o.source ?? 'ksef_history',
    invoiceDirection: o.direction ?? 'outgoing',
    invoiceKsefStatus: 'accepted',
    ksefEnvironment: 'test',
    invoices: [parseFa3Xml(xml, { ksefNumber: o.ksef ?? ksefNumber() })],
  });
}

const stored = (number: string) => db.tables.invoices!.find((r) => r.internal_number === number)!;
const fa3 = (number: string) => stored(number).fa3_data as Record<string, unknown>;

async function exportData() {
  return fetchInvoicesForExport({ tenantId: T, periodStart: '2026-09-01', periodEnd: '2026-09-30', direction: 'issued' });
}
async function jpkFa() {
  const data = await exportData();
  return generateJpkFa({
    issuer: { ...data.issuer, taxOfficeCode: '1433', registeredAddress: ADRES },
    periodStart: '2026-09-01', periodEnd: '2026-09-30', issuedInvoices: data.issuedInvoices,
    generatedAt: new Date('2026-10-01T08:00:00Z'),
  });
}
async function jpkV7m() {
  const data = await exportData();
  return generateJpkV7m({
    issuer: { nip: NIP, name: 'Firma testowa', email: 'biuro@example.test', taxOfficeCode: '1433' },
    periodStart: '2026-09-01', periodEnd: '2026-09-30', issuedInvoices: data.issuedInvoices,
    generatedAt: new Date('2026-10-01T10:00:00Z'),
  });
}
function fragment(xml: string, start: string, end: string): string {
  const i = xml.indexOf(start);
  expect(i, `brak ${start}`).toBeGreaterThanOrEqual(0);
  return xml.slice(i, xml.indexOf(end, i));
}
/** Odmowa obu plików z numerem faktury i powodem (bez RegExp z danych — CodeQL). */
async function expectJpkRefusal(number: string, reason: RegExp) {
  const refusal = (p: Promise<unknown>) => p.then(() => '', (e: unknown) => (e instanceof Error ? e.message : String(e)));
  for (const message of [await refusal(jpkFa()), await refusal(jpkV7m())]) {
    expect(message).toContain('JPK wstrzymany:');
    expect(message).toContain(`faktura ${number}`);
    expect(message).toMatch(reason);
  }
}

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  ksefCounter = 0;
  db.failUpdateOf = [];
  db.tables = {
    tenants: [{ id: T, nip: NIP, name: 'Firma testowa', address_json: null }],
    invoices: [], invoice_line_items: [], contractors: [], products: [], expenses: [], xml_documents: [],
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('C5b: data sprzedaży z pliku KSeF (P_6, OkresFa, P_6A)', () => {
  it('P_6 inna niż data wystawienia → sale_date, JPK_FA P_6, JPK_V7M DataSprzedazy (XSD MF)', async () => {
    const xml = setP6(xml23('FV/P6/1'), '2026-08-28');
    await expectSchemaValid(xml);
    await importXml(xml);

    expect(stored('FV/P6/1').sale_date).toBe('2026-08-28');
    const fa = await jpkFa();
    expect(fragment(fa, '<P_2A>FV/P6/1', '</Faktura>')).toContain('<P_6>2026-08-28</P_6>');
    expect((await validateJpkFa(fa)).errors).toEqual([]);
    const v7m = await jpkV7m();
    expect(fragment(v7m, 'FV/P6/1', '</SprzedazWiersz>')).toContain('<DataSprzedazy>2026-08-28</DataSprzedazy>');
    expect((await validateJpkV7m(v7m)).errors).toEqual([]);
  });

  it('bez P_6 → sale_date NULL (data sprzedaży = data wystawienia)', async () => {
    await importXml(noP6(xml23('FV/P6/2')));
    expect(stored('FV/P6/2').sale_date).toBeNull();
  });

  it('OkresFa → sale_date = koniec okresu (P_6_Do), okres zapisany w fa3_data.saleDates', async () => {
    const xml = period(xml23('FV/OKR/1'), '2026-09-01', '2026-09-30');
    await expectSchemaValid(xml);
    await importXml(xml);
    expect(stored('FV/OKR/1').sale_date).toBe('2026-09-30');
    expect(fa3('FV/OKR/1').saleDates).toEqual({ period: { from: '2026-09-01', to: '2026-09-30' } });
  });

  it('P_6A ta sama na każdej pozycji, bez P_6 → sale_date z pozycji', async () => {
    const xml = lineDates(noP6(xmlOf(invoice('FV/P6A/1', [{ rate: '23', net: 1000 }, { rate: '8', net: 100 }]))), ['2026-09-05', '2026-09-05']);
    await expectSchemaValid(xml);
    await importXml(xml);
    expect(stored('FV/P6A/1').sale_date).toBe('2026-09-05');
  });

  it('pozycje z różnymi P_6A → bez jednej daty: ostrzeżenie na początku raportu i odmowa JPK z numerem', async () => {
    const xml = lineDates(noP6(xmlOf(invoice('FV/P6A/2', [{ rate: '23', net: 1000 }, { rate: '8', net: 100 }]))), ['2026-08-28', '2026-09-05']);
    await expectSchemaValid(xml);
    const result = await importXml(xml);

    expect(result.invoicesImported).toBe(1);
    expect(stored('FV/P6A/2').sale_date).toBeNull();
    expect(fa3('FV/P6A/2').saleDates).toMatchObject({ unclear: true });
    expect(result.warnings[0]).toContain('FV/P6A/2');
    expect(result.warnings[0]).toContain('P_6A');
    await expectJpkRefusal('FV/P6A/2', /różnymi datami sprzedaży/);
  });

  it('P_6 sprzeczna z P_6A wszystkich pozycji → niejasna data, odmowa JPK (recenzja projektu, B2)', async () => {
    const xml = lineDates(setP6(xml23('FV/P6A/3'), '2026-08-28'), ['2026-09-05']);
    await expectSchemaValid(xml);
    await importXml(xml);
    expect(fa3('FV/P6A/3').saleDates).toMatchObject({ unclear: true });
    await expectJpkRefusal('FV/P6A/3', /różnymi datami sprzedaży/);
  });

  it.each([
    ['P_6 nieczytelna (2026-02-30)', (x: string) => setP6(x, '2026-02-30')],
    ['P_6A nieczytelna', (x: string) => lineDates(noP6(x), ['10.09.2026'])],
    ['tylko część pozycji z P_6A (reszta = data wystawienia)', (x: string) => lineDates(noP6(x), ['2026-09-05'])],
    ['P_6A poza OkresFa', (x: string) => lineDates(period(x, '2026-09-01', '2026-09-15'), ['2026-09-20'])],
    ['OkresFa odwrócony (P_6_Od po P_6_Do)', (x: string) => period(x, '2026-09-30', '2026-09-01')],
  ])('%s → data niejasna, ostrzeżenie i odmowa JPK', async (_name, change) => {
    const two = xmlOf(invoice('FV/DATA/1', [{ rate: '23', net: 1000 }, { rate: '8', net: 100 }]));
    const result = await importXml(change(two));
    expect(result.invoicesImported).toBe(1);
    expect(fa3('FV/DATA/1').saleDates).toMatchObject({ unclear: true });
    expect(result.warnings[0]).toContain('FV/DATA/1');
    await expectJpkRefusal('FV/DATA/1', /datami sprzedaży|datę sprzedaży/);
  });

  it('zaliczka z P_6 (data otrzymania zaliczki) → sale_date NULL, jak zaliczki FaktWay', async () => {
    await importXml(replaceOnce(setP6(xml23('ZAL/P6/1'), '2026-08-28'), '<RodzajFaktury>VAT</RodzajFaktury>', '<RodzajFaktury>ZAL</RodzajFaktury>'));
    expect(stored('ZAL/P6/1').sale_date).toBeNull();
  });
});

describe('C5b: adnotacje z pliku KSeF w fa3_data.annotations (jak faktury FaktWay)', () => {
  it('P_16 i P_18A = 1 → liczby 1|2 dla wszystkich flag; JPK_FA P_16/P_18A; korekta dziedziczy', async () => {
    const xml = flag(flag(xml23('FV/MPP/1'), 'P_16', '1'), 'P_18A', '1');
    await expectSchemaValid(xml);
    await importXml(xml);

    expect(fa3('FV/MPP/1').annotations).toEqual({
      cashMethod: 1, selfInvoicing: 2, reverseCharge: 2, splitPayment: 1, simplifiedProcedure: 2, newMeansOfTransport: 2,
    });
    const fa = fragment(await jpkFa(), '<P_2A>FV/MPP/1', '</Faktura>');
    expect(fa).toContain('<P_16>true</P_16>');
    expect(fa).toContain('<P_18A>true</P_18A>');
    expect(parentAnnotationsForCorrection(stored('FV/MPP/1').fa3_data)).toEqual({ cashMethod: 1, splitPayment: 1 });
  });

  it('zwolnienie P_19 + P_19A → podstawa i rodzaj P_19A; JPK_FA P_19A', async () => {
    const xml = xmlOf(invoice('FV/ZW/1', [{ rate: 'zw', net: 500 }]));
    await expectSchemaValid(xml);
    await importXml(xml);
    expect(fa3('FV/ZW/1').annotations).toMatchObject({ vatExemptionBasis: BASIS, vatExemptionBasisKind: 'P_19A' });
    const fa = await jpkFa();
    expect(fragment(fa, '<P_2A>FV/ZW/1', '</Faktura>')).toContain(`<P_19A>${BASIS}</P_19A>`);
    expect((await validateJpkFa(fa)).errors).toEqual([]);
  });

  it('podstawa zwolnienia z dyrektywy (P_19B) → JPK_FA P_19B, nie P_19A (decyzja Bartosza 06.10)', async () => {
    const basis = 'art. 132 ust. 1 lit. i dyrektywy 2006/112/WE';
    const xml = replaceOnce(xmlOf(invoice('FV/ZW/2', [{ rate: 'zw', net: 500 }])), `<P_19A>${BASIS}</P_19A>`, `<P_19B>${basis}</P_19B>`);
    await expectSchemaValid(xml);
    await importXml(xml);
    const fa = await jpkFa();
    const f = fragment(fa, '<P_2A>FV/ZW/2', '</Faktura>');
    expect(f).toContain(`<P_19B>${basis}</P_19B>`);
    expect(f).not.toContain('<P_19A>');
    expect((await validateJpkFa(fa)).errors).toEqual([]);
  });

  it('samofakturowanie (P_17 = 1) → JPK_FA P_17 true', async () => {
    const xml = flag(xml23('FV/P17/1'), 'P_17', '1');
    await expectSchemaValid(xml);
    await importXml(xml);
    expect(fragment(await jpkFa(), '<P_2A>FV/P17/1', '</Faktura>')).toContain('<P_17>true</P_17>');
  });

  it('jawne odwrotne obciążenie (P_18 = 1) przy pozycji „np I” → JPK_FA P_18 true', async () => {
    const xml = flag(xmlOf(invoice('FV/P18/1', [{ rate: 'np', net: 700 }])), 'P_18', '1');
    await expectSchemaValid(xml);
    await importXml(xml);
    expect(fragment(await jpkFa(), '<P_2A>FV/P18/1', '</Faktura>')).toContain('<P_18>true</P_18>');
  });

  it('zwolnienie (P_19) przy pozycji 23% → niezgodne ze stawkami, odmowa JPK', async () => {
    const xml = replaceOnce(xml23('FV/ZW/3'), '<Zwolnienie><P_19N>1</P_19N></Zwolnienie>', `<Zwolnienie><P_19>1</P_19><P_19A>${BASIS}</P_19A></Zwolnienie>`);
    await expectSchemaValid(xml);
    await importXml(xml);
    await expectJpkRefusal('FV/ZW/3', /zwolnienie z VAT \(P_19\) niezgodne ze stawkami/);
  });

  it('adnotacja nieczytelna (P_16 „tak”) → faktura zapisana, ostrzeżenie, odmowa JPK — nigdy domyślne „nie”', async () => {
    // Plik celowo spoza XSD (KSeF by go nie przyjął) — sprawdzamy, że import nie zgaduje.
    const xml = replaceOnce(xml23('FV/ADN/1'), '<P_16>2</P_16>', '<P_16>tak</P_16>');
    const result = await importXml(xml);

    expect(result.invoicesImported).toBe(1);
    expect(fa3('FV/ADN/1').annotations).not.toHaveProperty('cashMethod');
    expect(fa3('FV/ADN/1').annotationProblems).toEqual([expect.stringContaining('P_16')]);
    expect(result.warnings[0]).toContain('FV/ADN/1');
    await expectJpkRefusal('FV/ADN/1', /adnotacj.*nie udało się odczytać/);
  });

  it('plik FA(2) (inna przestrzeń nazw, kod „FA (2)”) → te same adnotacje i data sprzedaży', async () => {
    const xml = setP6(flag(xml23('FV/FA2/1'), 'P_16', '1'), '2026-08-28')
      .replace('http://crd.gov.pl/wzor/2025/06/25/13775/', 'http://crd.gov.pl/wzor/2023/06/29/12648/')
      .replace('kodSystemowy="FA (3)" wersjaSchemy="1-0E"', 'kodSystemowy="FA (2)" wersjaSchemy="1-0E"')
      .replace('<WariantFormularza>3</WariantFormularza>', '<WariantFormularza>2</WariantFormularza>');
    const parsed = parseFa3Xml(xml, { ksefNumber: ksefNumber() });
    expect(parsed.formCode).toBe('FA (2)');
    expect(parsed.warnings.join(' ')).not.toMatch(/Plik w formacie/);
    await processImportedInvoices({
      tenantId: T, importJobId: 'job-1', source: 'ksef_history', invoiceDirection: 'outgoing',
      invoiceKsefStatus: 'accepted', ksefEnvironment: 'test', invoices: [parsed],
    });
    expect(stored('FV/FA2/1').sale_date).toBe('2026-08-28');
    expect(fa3('FV/FA2/1').annotations).toMatchObject({ cashMethod: 1 });
  });
});

describe('C5b: kod formularza', () => {
  it('plik w innym formacie niż FA(2)/FA(3) (np. „FA (1)” z KSeF 1.0) → ostrzeżenie, odczyt bez zgadywania', () => {
    const xml = xml23('FV/FA1/1').replace('kodSystemowy="FA (3)"', 'kodSystemowy="FA (1)"');
    const parsed = parseFa3Xml(xml, { ksefNumber: ksefNumber() });
    expect(parsed.formCode).toBe('FA (1)');
    expect(parsed.warnings.join(' ')).toMatch(/Plik w formacie „FA \(1\)”/);
  });
});

describe('C5b: procedury i oznaczenia, których FaktWay nie wykazuje w JPK → zatrzymane z numerem', () => {
  const PODMIOT_UPOWAZNIONY = '<PodmiotUpowazniony><DaneIdentyfikacyjne><NIP>1234567890</NIP><Nazwa>Komornik Sądowy</Nazwa></DaneIdentyfikacyjne>' +
    '<Adres><KodKraju>PL</KodKraju><AdresL1>ul. Sądowa 1</AdresL1></Adres><RolaPU>1</RolaPU></PodmiotUpowazniony>';
  const NST = '<NoweSrodkiTransportu><P_22>1</P_22><P_42_5>2</P_42_5><NowySrodekTransportu><P_22A>2026-09-01</P_22A>' +
    '<P_NrWierszaNST>1</P_NrWierszaNST><P_22B>1500</P_22B></NowySrodekTransportu></NoweSrodkiTransportu>';

  it.each([
    ['procedura trójstronna (P_23)', (x: string) => flag(x, 'P_23', '1'), /procedura trójstronna \(P_23\)/],
    ['marża — towary używane', (x: string) => replaceOnce(x, '<PMarzy><P_PMarzyN>1</P_PMarzyN></PMarzy>', '<PMarzy><P_PMarzy>1</P_PMarzy><P_PMarzy_3_1>1</P_PMarzy_3_1></PMarzy>'), /towary używane/],
    ['nowe środki transportu (P_22)', (x: string) => replaceOnce(x, '<NoweSrodkiTransportu><P_22N>1</P_22N></NoweSrodkiTransportu>', NST), /nowych środków transportu \(P_22\)/],
    ['faktura do paragonu (FP)', (x: string) => afterRodzaj(x, '<FP>1</FP>'), /do paragonu \(FP\)/],
    ['powiązania stron (TP)', (x: string) => afterRodzaj(x, '<TP>1</TP>'), /powiązania .*\(TP\)/],
    ['procedura w pozycji (WSTO_EE)', (x: string) => afterP12(x, '<Procedura>WSTO_EE</Procedura>'), /WSTO_EE/],
    ['podmiot upoważniony (komornik, RolaPU 1)', (x: string) => replaceOnce(x, '</Podmiot2>', `</Podmiot2>${PODMIOT_UPOWAZNIONY}`), /podmiot upoważniony/],
  ])('%s → ostrzeżenie na początku raportu i odmowa JPK_FA i JPK_V7M', async (_name, change, reason) => {
    const xml = change(xml23('FV/PROC/1'));
    await expectSchemaValid(xml);
    const result = await importXml(xml);
    expect(result.invoicesImported).toBe(1);
    expect(result.warnings[0]).toContain('FV/PROC/1');
    expect(result.warnings[0]).toMatch(reason);
    await expectJpkRefusal('FV/PROC/1', reason);
  });

  it('oznaczenie GTU w pozycji (krok 2.6, część 2b-2) → JPK_V7M wykazuje GTU_12 w wierszu tej faktury (XSD), JPK_FA odmawia jak dotąd', async () => {
    const xml = afterP12(xml23('FV/GTU/1'), '<GTU>GTU_12</GTU>');
    await expectSchemaValid(xml);
    const result = await importXml(xml);
    expect(result.invoicesImported).toBe(1);
    expect(fa3('FV/GTU/1').ksefMarkers).toEqual({ gtu: ['GTU_12'] });
    // JPK_FA(4) bez zmian: zaimportowana faktura z GTU dalej go wstrzymuje (osobna decyzja), ostrzeżenie importu też.
    expect(result.warnings[0]).toMatch(/GTU_12/);
    await expect(jpkFa()).rejects.toThrow(/JPK wstrzymany: faktura FV\/GTU\/1 .*GTU_12/);
    const v7m = await jpkV7m();
    expect((await validateJpkV7m(v7m)).errors).toEqual([]);
    expect(fragment(v7m, '<DowodSprzedazy>FV/GTU/1', '</SprzedazWiersz>')).toMatch(/<\/NrKSeF>\s*<GTU_12>1<\/GTU_12>\s*<K_19>1000.00<\/K_19>/);
  });

  it('faktura zakupu z procedurą trójstronną → adnotacje zapisane, bez komunikatu o JPK (dotyczy sprzedaży)', async () => {
    const result = await importXml(flag(xml23('FZ/P23/1'), 'P_23', '1'), { direction: 'incoming' });
    expect(fa3('FZ/P23/1').annotations).toMatchObject({ simplifiedProcedure: 1 });
    expect(result.warnings.join('\n')).not.toMatch(/JPK_FA i JPK_V7M/);
  });
});

describe('Z-131: kwota VAT przy kilku dniach dostaw wymaga odczytania wszystkich dat', () => {
  const kwotaListopada = async () => {
    const data = await fetchInvoicesForExport({ tenantId: T, periodStart: '2026-11-01', periodEnd: '2026-11-30', direction: 'issued', okresVat: true });
    try {
      return summarizeJpkV7m({ issuedInvoices: data.issuedInvoices, expenses: [] }).vatDue;
    } catch (e) {
      return (e as Error).name;
    }
  };

  const DNI = ['2026-11-03', '2026-11-10', '2026-11-17'];
  // Faktura z 30.11: plik XML idzie przez prawdziwy import, a kwotę liczy ta sama droga co strona VAT.
  it.each<[string, boolean, string, (string | null)[]]>([
    ['kilka dni', true, '', DNI],
    ['kilka dni i pozycja bez daty', true, '', [...DNI, null]],
    ['P_6 z tego samego miesiąca', true, '<P_6>2026-11-20</P_6>', DNI],
    ['P_6 z października', false, '<P_6>2026-10-31</P_6>', DNI],
    ['nieczytelna P_6A', false, '', [...DNI, '2026-11-31']],
    ['nieczytelna P_6', false, '<P_6>31.10.2026</P_6>', DNI],
    ['odwrócony OkresFa', false, '<OkresFa><P_6_Od>2026-11-30</P_6_Od><P_6_Do>2026-10-01</P_6_Do></OkresFa>', DNI],
  ])('%s: kwota %s, także po uzupełnieniu dawnego importu', async (_nazwa, jest, naglowek, dni) => {
    const wynik = jest ? dni.length * 2_300 : 'JpkV7mOkresVatError';
    const lines = dni.map(() => ({ rate: '23' as VatRate, net: 10_000 }));
    const xml = dni.reduce<string>((x, d, i) => (d === null ? x : replaceOnce(x, `<NrWierszaFa>${i + 1}</NrWierszaFa>`, `<NrWierszaFa>${i + 1}</NrWierszaFa><P_6A>${d}</P_6A>`)),
      xmlOf(invoice('FV/1/11', lines, { issueDate: '2026-11-30' })).replace(/<P_6>[^<]*<\/P_6>/, naglowek));
    const ksef = ksefNumber();
    await importXml(xml, { ksef });
    expect(await kwotaListopada()).toBe(wynik);

    // Import sprzed C5b nie ma treści; ponowny import dopisuje ją razem z potwierdzeniem dat.
    const row = stored('FV/1/11');
    const { import: meta, parsed } = row.fa3_data as Record<string, unknown>;
    Object.assign(row, { fa3_data: { import: meta, parsed }, sale_date: null });
    await importXml(xml, { ksef });
    expect(await kwotaListopada()).toBe(wynik);
  });

  it('w walucie obcej import nie potwierdza kilku dni: każda dostawa może mieć inny kurs', () => {
    const xml = lineDates(noP6(xmlOf(invoice('FV/EUR/1', [{ rate: '23', net: 100 }, { rate: '23', net: 100 }]))), ['2026-09-05', '2026-09-07']);
    const dni = (x: string) => fa3ImportContent(parseFa3Xml(x, { allowForeignCurrency: true })).saleDates;
    expect(dni(xml)).toMatchObject({ unclear: true, onlySeveralDays: true });
    expect(dni(replaceOnce(xml, '<KodWaluty>PLN<', '<KodWaluty>EUR<'))).not.toHaveProperty('onlySeveralDays');
  });
});

describe('C5b: faktury zaimportowane przed C5b i ponowienie importu', () => {
  it('wiersz bez adnotacji (import sprzed C5b) → JPK odmawia z podpowiedzią; ponowny import uzupełnia datę i adnotacje', async () => {
    const xml = flag(setP6(xml23('FV/STARA/1'), '2026-08-28'), 'P_18A', '1');
    const ksef = ksefNumber();
    await importXml(xml, { ksef });
    // Stan sprzed C5b: tylko {import, parsed} i sale_date NULL.
    const row = stored('FV/STARA/1');
    const { import: meta, parsed } = row.fa3_data as Record<string, unknown>;
    row.fa3_data = { import: meta, parsed };
    row.sale_date = null;

    // Tekst po wycofaniu magicznego importu (decyzja Bartosza 22.10.2026).
    await expectJpkRefusal('FV/STARA/1', /zaimportowana przed .*uzupełnia te dane automatycznie/i);

    const again = await importXml(xml, { ksef });
    expect(again.invoicesFailed).toBe(0);
    expect(db.tables.invoices!.filter((r) => r.internal_number === 'FV/STARA/1')).toHaveLength(1);
    expect(stored('FV/STARA/1').sale_date).toBe('2026-08-28');
    expect(fa3('FV/STARA/1').annotations).toMatchObject({ splitPayment: 1 });
    expect(fragment(await jpkFa(), '<P_2A>FV/STARA/1', '</Faktura>')).toContain('<P_18A>true</P_18A>');
  });

  it.each(['FV&#47;STARA/2', 'FV&#x2F;STARA/2'])('Z-084: dawny zapis numeru %s, po uzupełnieniu JPK podaje numer z oryginału, a baza go nie zmienia', async (zapis) => {
    const xml = flag(xml23('FV/STARA/2'), 'P_18A', '1');
    const ksef = ksefNumber();
    await importXml(xml, { ksef });
    const row = stored('FV/STARA/2');
    const { import: meta, parsed } = row.fa3_data as Record<string, unknown>;
    Object.assign(row, { internal_number: zapis, notes: 'notatka klienta', fa3_data: { import: meta, parsed } });
    await expectJpkRefusal(zapis, /zaimportowana przed .*uzupełnia te dane automatycznie/i);

    expect((await importXml(xml, { ksef })).invoicesFailed).toBe(0);
    expect(db.tables.invoices).toHaveLength(1);
    expect(row.internal_number).toBe(zapis);
    expect(row.fa3_data).toMatchObject({ numerZOryginalu: 'FV/STARA/2' });

    const fa = await jpkFa();
    expect(fa).toContain('<P_2A>FV/STARA/2</P_2A>');
    expect(fa).toContain('<P_2B>FV/STARA/2</P_2B>');
    expect((await validateJpkFa(fa)).errors).toEqual([]);
    const v7m = await jpkV7m();
    expect(v7m).toContain('<DowodSprzedazy>FV/STARA/2</DowodSprzedazy>');
    expect((await validateJpkV7m(v7m)).errors).toEqual([]);
    for (const plik of [fa, v7m]) expect(plik).not.toMatch(/#47;|#x2F;/);
  });

  // Zakup z importu nie jest źródłem `DowodZakupu`: JPK_V7M bierze zakupy z kosztów, a koszt z KSeF
  // powstaje tylko z faktury `ksef_inbox` (odmowa dla importu: `auto-categorize-dedupe`, „Z-084”).
  it.each(['FV&#47;ZAKUP/1', 'FV&#x2F;ZAKUP/1'])('Z-084: zakup z dawnym zapisem %s po uzupełnieniu: eksporty zakupów mają numer z oryginału, a JPK_V7M go nie wykazuje', async (zapis) => {
    await importXml(xml23('FV/SPRZEDAZ/1'));
    const xml = xml23('FV/ZAKUP/1');
    const ksef = ksefNumber();
    await importXml(xml, { ksef, direction: 'incoming' });
    const row = stored('FV/ZAKUP/1');
    const { import: meta, parsed } = row.fa3_data as Record<string, unknown>;
    Object.assign(row, { internal_number: zapis, fa3_data: { import: meta, parsed } });
    expect((await importXml(xml, { ksef, direction: 'incoming' })).invoicesFailed).toBe(0);
    expect(row.fa3_data).toHaveProperty('annotations');

    const okres = { tenantId: T, periodStart: '2026-09-01', periodEnd: '2026-09-30' };
    const zakupy = await fetchInvoicesForExport({ ...okres, direction: 'received' });
    expect(zakupy.receivedInvoices.map((i) => i.invoiceNumber)).toEqual(['FV/ZAKUP/1']);

    // Zakres jak w `exports-generate` dla JPK_V7M.
    const zakres = exportScopeFor('jpk_v7m');
    const dane = await fetchInvoicesForExport({ ...okres, direction: zakres.invoiceDirection, includeExpenses: zakres.includeExpenses, okresVat: true });
    expect(dane.expenses).toEqual([]);
    const v7m = generateJpkV7m({
      issuer: { nip: NIP, name: 'Firma testowa', email: 'biuro@example.test', taxOfficeCode: '1433' },
      periodStart: okres.periodStart, periodEnd: okres.periodEnd, issuedInvoices: dane.issuedInvoices, expenses: dane.expenses,
      generatedAt: new Date('2026-10-01T10:00:00Z'),
    });
    expect((await validateJpkV7m(v7m)).errors).toEqual([]);
    expect(v7m).toContain('<DowodSprzedazy>FV/SPRZEDAZ/1</DowodSprzedazy>');
    expect(v7m).not.toMatch(/DowodZakupu|ZAKUP\/1/);
  });

  it.each([null, '[import] wpisane przez klienta'])('Z-084: numer wpisany ręcznie z „&#47;” zostaje w danych do JPK dosłownie (notatka: %s)', async (notes) => {
    await importXml(xml23('FV/RECZNA/1'));
    Object.assign(stored('FV/RECZNA/1'), { internal_number: 'FV&#47;RECZNA/1', origin: 'app', notes });
    expect((await exportData()).issuedInvoices.map((i) => i.invoiceNumber)).toEqual(['FV&#47;RECZNA/1']);
  });

  it.each([
    ['inny numer po rozkodowaniu', 'FV&#47;INNY/2', 'ksef_history', 1],
    ['plik FA(3) dopasowany po numerze KSeF', 'FV&#47;INNY/1', 'fa3_xml', 0],
  ] as const)('Z-084: %s: bez uzupełnienia i bez numeru z oryginału', async (_opis, zapis, source, bledy) => {
    const xml = xml23('FV/INNY/1');
    const ksef = ksefNumber();
    await importXml(xml, { ksef });
    const row = stored('FV/INNY/1');
    const { import: meta, parsed } = row.fa3_data as Record<string, unknown>;
    Object.assign(row, { internal_number: zapis, fa3_data: { import: meta, parsed } });
    const wynik = await importXml(xml, { ksef, source });
    expect(wynik).toMatchObject({ invoicesImported: 0, invoicesFailed: bledy });
    expect(row.internal_number).toBe(zapis);
    expect(row.fa3_data).toEqual({ import: meta, parsed });
  });

  it('Z-084: komunikat o wstrzymanym JPK po uzupełnieniu podaje numer z oryginału', async () => {
    // P_23: procedura, której JPK z FaktWay nie wykazuje, więc faktura dalej go wstrzymuje.
    const xml = flag(xml23('FV/POWOD/1'), 'P_23', '1');
    const ksef = ksefNumber();
    await importXml(xml, { ksef });
    const row = stored('FV/POWOD/1');
    const { import: meta, parsed } = row.fa3_data as Record<string, unknown>;
    Object.assign(row, { internal_number: 'FV&#x2F;POWOD/1', fa3_data: { import: meta, parsed } });
    const powod = () => jpkFaBlocker(memoryClient(db.tables) as unknown as Parameters<typeof jpkFaBlocker>[0], {
      tenantId: T, periodStart: '2026-09-01', periodEnd: '2026-09-30', includeCorrections: false,
    });
    expect(await powod()).toContain('FV&#x2F;POWOD/1');
    await importXml(xml, { ksef });
    expect(await powod()).toContain('FV/POWOD/1');
  });

  // Od Z-013 parser sam rozkodowuje odwołania, więc „&#47;” w bazie to wtedy prawdziwa część numeru.
  it('Z-084: numer z KSeF z dosłownym „&#47;” zostaje w JPK bez zmian, także po ponownym imporcie', async () => {
    const xml = replaceOnce(xml23('FV/DOSLOWNY/1'), '<P_2>FV/DOSLOWNY/1</P_2>', '<P_2>FV&amp;#47;DOSLOWNY/1</P_2>');
    const ksef = ksefNumber();
    await importXml(xml, { ksef });
    const row = stored('FV&#47;DOSLOWNY/1');
    expect((await exportData()).issuedInvoices.map((i) => i.invoiceNumber)).toEqual(['FV&#47;DOSLOWNY/1']);

    // Bez adnotacji, więc ponowny import naprawdę uzupełnia fakturę; numer jest ten sam, więc nic obok nie zapisuje.
    const { import: meta, parsed } = row.fa3_data as Record<string, unknown>;
    row.fa3_data = { import: meta, parsed };
    expect((await importXml(xml, { ksef })).invoicesFailed).toBe(0);
    expect(row.fa3_data).toHaveProperty('annotations');
    expect(row.fa3_data).not.toHaveProperty('numerZOryginalu');
    expect((await exportData()).issuedInvoices.map((i) => i.invoiceNumber)).toEqual(['FV&#47;DOSLOWNY/1']);
  });

  it('Z-084: faktura korygowana z dawnym zapisem też ma numer z oryginału', async () => {
    for (const numer of ['FV/PIERWOTNA/1', 'KOR/1']) await importXml(xml23(numer));
    const pierwotna = stored('FV/PIERWOTNA/1');
    Object.assign(pierwotna, { internal_number: 'FV&#47;PIERWOTNA/1', fa3_data: { ...(pierwotna.fa3_data as object), numerZOryginalu: 'FV/PIERWOTNA/1' } });
    Object.assign(stored('KOR/1'), { invoice_kind: 'correction', parent_invoice_id: pierwotna.id });

    const faktury = (await exportData()).issuedInvoices;
    expect(faktury.map((i) => i.invoiceNumber).sort()).toEqual(['FV/PIERWOTNA/1', 'KOR/1']);
    expect(faktury.find((i) => i.invoiceNumber === 'KOR/1')!.correctedInvoiceNumber).toBe('FV/PIERWOTNA/1');
  });

  it('wiersz z adnotacjami nie jest nadpisywany ponownym importem (warunek uzupełnienia), bez komunikatu „uzupełniono”', async () => {
    const xml = xml23('FV/NIE/1');
    const ksef = ksefNumber();
    await importXml(xml, { ksef });
    // Adnotacje na wierszu różne od pliku — ponowny import nie może ich ruszyć.
    const row = stored('FV/NIE/1');
    row.fa3_data = { ...(row.fa3_data as object), annotations: { splitPayment: 1 }, inny: 'klucz' };
    const again = await importXml(xml, { ksef });
    expect(again.invoicesFailed).toBe(0);
    expect(fa3('FV/NIE/1').annotations).toEqual({ splitPayment: 1 });
    expect(fa3('FV/NIE/1').inny).toBe('klucz');
    expect(again.warnings.join('\n')).not.toMatch(/uzupełniono/);
  });

  it('nieudane uzupełnienie (błąd zapisu) → faktura liczona jako nieudana z „ponów import”, wiersz bez zmian', async () => {
    const xml = flag(xml23('FV/BLAD/1'), 'P_18A', '1');
    const ksef = ksefNumber();
    await importXml(xml, { ksef });
    const row = stored('FV/BLAD/1');
    const { import: meta, parsed } = row.fa3_data as Record<string, unknown>;
    row.fa3_data = { import: meta, parsed };
    db.failUpdateOf = ['invoices'];
    const again = await importXml(xml, { ksef });
    expect(again.invoicesFailed).toBe(1);
    expect(again.warnings.join('\n')).toMatch(/FV\/BLAD\/1: nie uzupełniono daty sprzedaży i adnotacji z KSeF — ponów import/);
    expect(fa3('FV/BLAD/1')).not.toHaveProperty('annotations');
  });

  it('ponowienie importu tej samej faktury (job od zera) → duplikat bez błędu, adnotacje bez zmian', async () => {
    const xml = flag(xml23('FV/PON/1'), 'P_16', '1');
    const ksef = ksefNumber();
    await importXml(xml, { ksef });
    const before = structuredClone(fa3('FV/PON/1').annotations);
    const again = await importXml(xml, { ksef });
    expect(again.invoicesFailed).toBe(0);
    expect(again.invoicesImported).toBe(0);
    expect(fa3('FV/PON/1').annotations).toEqual(before);
    expect(again.warnings.join('\n')).not.toMatch(/uzupełniono/);
  });
});
