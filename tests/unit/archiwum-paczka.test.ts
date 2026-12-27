import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Krok 6.4 planu kompletnej aplikacji, część 1: składanie paczki ZIP
 * (archiwum dokumentów i paczka na kontrolę) na prawdziwej ścieżce
 * `buildArchivePackage`, z atrapą bazy i magazynu. Brak pliku nie przerywa
 * paczki, tylko trafia do spisu z powodem; JPK_FA, którego generator nie
 * obsłuży, też trafia do spisu jako brak, a nie do paczki.
 */

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  xml: vi.fn(),
  r2: vi.fn(),
  photo: vi.fn(),
  pdf: vi.fn(),
  fetchJpk: vi.fn(),
  office: vi.fn(),
  address: vi.fn(),
  jpk: vi.fn(),
  xsd: vi.fn(),
  oryginal: vi.fn(),
  ksiegi: vi.fn(),
}));

/**
 * Atrapa klienta PostgREST: filtry eq/in/gte/lte/gt na wierszach tabeli, `range`
 * i `limit` tną stronę, `order('id')` sortuje, `count`/`head` jak w PostgREST
 * (odczyt stronami po `id` z licznikiem, FZ-033).
 */
class Query implements PromiseLike<{ data: Row[] | null; count: number | null; error: null }> {
  private rows: Row[];
  private countMode = false;
  private headMode = false;
  private sortById = false;
  private take: number | null = null;
  private columns: string[] | null = null;
  constructor(rows: Row[]) {
    this.rows = [...rows];
  }
  select(cols?: string, opts?: { count?: string; head?: boolean }) {
    this.columns = cols ? cols.split(',').map((c) => c.trim()) : null;
    this.countMode = opts?.count === 'exact';
    this.headMode = opts?.head === true;
    return this;
  }
  order(column?: string) {
    if (column === 'id') this.sortById = true;
    return this;
  }
  gt(column: string, value: string) {
    this.rows = this.rows.filter((r) => String(r[column]) > value);
    return this;
  }
  limit(n: number) {
    this.take = n;
    return this;
  }
  eq(column: string, value: unknown) {
    this.rows = this.rows.filter((r) => r[column] === value);
    return this;
  }
  in(column: string, values: readonly unknown[]) {
    this.rows = this.rows.filter((r) => values.includes(r[column]));
    return this;
  }
  gte(column: string, value: string) {
    this.rows = this.rows.filter((r) => String(r[column]) >= value);
    return this;
  }
  lte(column: string, value: string) {
    this.rows = this.rows.filter((r) => String(r[column]) <= value);
    return this;
  }
  range(from: number, to: number) {
    this.rows = this.rows.slice(from, to + 1);
    return this;
  }
  /** Tylko pola z `select`: zapytanie, które pola nie pobiera, go nie dostaje. */
  private project(row: Row): Row {
    return this.columns ? Object.fromEntries(this.columns.map((c) => [c, row[c]])) : row;
  }
  maybeSingle() {
    return Promise.resolve({ data: this.rows[0] ? this.project(this.rows[0]) : null, error: null });
  }
  then<A, B>(
    ok?: ((v: { data: Row[] | null; count: number | null; error: null }) => A | PromiseLike<A>) | null,
    bad?: ((e: unknown) => B | PromiseLike<B>) | null,
  ) {
    const all = this.sortById ? [...this.rows].sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0)) : this.rows;
    const count = this.countMode ? all.length : null;
    const data = this.headMode ? null : (this.take === null ? all : all.slice(0, this.take)).map((r) => this.project(r));
    return Promise.resolve({ data, count, error: null as null }).then(ok, bad);
  }
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: (table: string) => new Query(h.tables[table] ?? []) }),
}));
vi.mock('@/lib/storage/r2', () => ({ downloadInvoiceXml: h.xml, downloadFromR2: h.r2 }));
vi.mock('@/lib/storage/expenses', () => ({ downloadExpensePhoto: h.photo }));
vi.mock('@/lib/import/outside-ksef-oryginal', () => ({ pobierzOryginalSpozaKsef: h.oryginal }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: h.ksiegi }));
vi.mock('@/lib/pdf/invoice-pdf', () => ({ generateInvoicePdf: h.pdf }));
vi.mock('@/lib/exports/data-fetcher', () => ({ fetchInvoicesForExport: h.fetchJpk }));
vi.mock('@/lib/exports/tax-office', async (orig) => ({ ...(await orig<object>()), readTenantTaxOffice: h.office }));
vi.mock('@/lib/exports/issuer-address', async (orig) => ({ ...(await orig<object>()), readIssuerRegisteredAddress: h.address }));
vi.mock('@/lib/exports/jpk-fa-generator', async (orig) => ({ ...(await orig<object>()), generateJpkFa: h.jpk }));
vi.mock('@/lib/exports/jpk-schema-check', async (orig) => ({ ...(await orig<object>()), assertJpkMatchesSchema: h.xsd }));

import { MissingIssuerAddressError } from '@/lib/exports/issuer-address';
import { JpkDocumentNotSupportedError } from '@/lib/exports/jpk-fa-generator';
import { MissingTaxOfficeError } from '@/lib/exports/tax-office';
import { AcceptedInvoiceEnvironmentIncompleteError } from '@/lib/ksef/accounting-provenance';
import { ArchiveTooLargeError, buildArchivePackage, layOutDocuments } from '@/lib/archiwum/paczka';
import { renderInvoicePdf } from '@/lib/pdf/invoice-renderer';
import { finalizeInvoice } from '@/lib/xml/invoice-calculator';
import type { Invoice } from '@/types/invoice';

const T = '0178aaaa-0000-4000-8000-000000000001';
const ORDER = { id: '0178bbbb-0000-4000-8000-000000000001', tenantId: T, periodStart: '2026-03-01', periodEnd: '2026-03-31' };
const NOW = new Date('2026-11-09T13:35:00Z');
const ADRES = { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' };

/** Wpisy ZIP z katalogu centralnego, rozpakowane (jak program do archiwów). */
function rozpakuj(zip: Buffer): Map<string, Buffer> {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(eocd + 10);
  let cd = zip.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(cd + 10);
    const size = zip.readUInt32LE(cd + 20);
    const nameLen = zip.readUInt16LE(cd + 28);
    const extraLen = zip.readUInt16LE(cd + 30);
    const commentLen = zip.readUInt16LE(cd + 32);
    const name = zip.subarray(cd + 46, cd + 46 + nameLen).toString('utf8');
    const lh = zip.readUInt32LE(cd + 42);
    const start = lh + 30 + zip.readUInt16LE(lh + 26) + zip.readUInt16LE(lh + 28);
    const raw = zip.subarray(start, start + size);
    out.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    cd += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function missingObject(): Error {
  return Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.tables = {
    tenants: [{ id: T, nip: '1234567890', name: 'Firma Testowa' }],
    invoices: [
      {
        id: 's1', tenant_id: T, direction: 'outgoing', internal_number: 'FV/1/2026', ksef_number: '1234567890-20260305-0100A1-AB',
        ksef_status: 'accepted', ksef_environment: 'test', origin: 'manual', issue_date: '2026-03-05', sale_date: '2026-03-05',
        payment_due_date: '2026-03-19', net_total: 1000, vat_total: 230, gross_total: 1230, currency: 'PLN',
        buyer_data: { name: 'Nabywca; Sp. z o.o.', nip: '5260001246', address: ADRES }, buyer_nip: '5260001246', seller_nip: '1234567890',
        seller_data: { name: 'Firma Testowa', address: ADRES }, xml_storage_path: `${T}/2026/03/s1.xml`,
      },
      {
        // Zakup z pełnymi danymi stron (import z pliku FA(3)); wiersz ze Skrzynki KSeF (bez stron) jest w teście FZ-032 niżej.
        id: 'z1', tenant_id: T, direction: 'incoming', internal_number: 'ZK/7', ksef_number: '5260001246-20260307-0200B2-CD',
        ksef_status: 'accepted', ksef_environment: 'test', origin: 'ksef_import', issue_date: '2026-03-07', sale_date: null,
        payment_due_date: null, net_total: 100, vat_total: 23, gross_total: 123, currency: 'PLN',
        seller_data: { name: 'Hurtownia', nip: '5260001246', address: ADRES }, seller_nip: '5260001246',
        buyer_data: { name: 'Firma Testowa', nip: '1234567890', address: ADRES }, buyer_nip: '1234567890',
        xml_storage_path: `${T}/ksef-import/z1.xml`,
      },
      // Szkic nie jest dokumentem: ani w paczce, ani na liście braków.
      { id: 'd1', tenant_id: T, direction: 'outgoing', internal_number: null, ksef_status: 'draft', issue_date: '2026-03-10' },
    ],
    xml_documents: [
      // Wiersze jak w bazie, z `id` (odczyt plików faktur stronami po `id`, FZ-033).
      { id: 'x-s1', tenant_id: T, invoice_id: 's1', storage_path: `${T}/2026/03/s1.xml`, sha256_hash: 'h-s1' },
      { id: 'x-z1', tenant_id: T, invoice_id: 'z1', storage_path: `${T}/ksef-import/z1.xml`, sha256_hash: 'h-z1' },
    ],
    upo_receipts: [
      { id: 'u-s1', tenant_id: T, invoice_id: 's1', status: 'downloaded', upo_xml_path: `upo/${T}/s1.xml`, created_at: '2026-03-05T10:00:00Z' },
    ],
    expenses: [
      {
        id: 'e1', tenant_id: T, issue_date: '2026-03-09', document_number: 'PAR/12', document_type: 'receipt', seller_name: 'Sklep',
        seller_nip: null, net_amount: 10, vat_amount: 2.3, gross_amount: 12.3, source: 'ocr_photo',
        source_file_path: `tenants/${T}/expenses/2026/03/e1.jpg`, source_file_mime: 'image/jpeg', ksef_invoice_id: null,
      },
    ],
  };
  h.xml.mockImplementation(async (path: string) => `<Faktura>${path}</Faktura>`);
  h.r2.mockImplementation(async (key: string) => Buffer.from(`<UPO>${key}</UPO>`));
  h.photo.mockImplementation(async () => ({ buffer: Buffer.from('JPEG'), mimeType: 'image/jpeg' }));
  h.pdf.mockImplementation(async (id: string) => ({ success: true, pdf: Buffer.from(`%PDF ${id}`), filename: 'x.pdf', qrStateKey: 'k', missingKodI: false }));
  h.office.mockResolvedValue('1471');
  h.address.mockResolvedValue({ wojewodztwo: 'mazowieckie' });
  h.xsd.mockResolvedValue(undefined);
  h.ksiegi.mockResolvedValue({ wlaczony: false });
});

describe('archiwum dokumentów: faktura wystawiona poza KSeF (D25 b, D40)', () => {
  const KLUCZ = `tenants/${T}/outside-ksef/o1.pdf`;
  const poza = (pola: Row = {}): Row => ({
    id: 'o1', tenant_id: T, direction: 'outgoing', internal_number: 'FV/9/2026', ksef_number: null, ksef_status: 'accepted',
    ksef_environment: 'test', origin: 'outside_ksef', issue_date: '2026-03-12', sale_date: null, payment_due_date: null,
    net_total: 100, vat_total: 23, gross_total: 123, currency: 'PLN', xml_storage_path: null,
    buyer_data: { name: 'Klient', nip: '5260001246', address: ADRES }, buyer_nip: '5260001246', seller_nip: '1234567890',
    seller_data: { name: 'Firma Testowa', address: ADRES }, outside_ksef_original_path: KLUCZ, ...pola,
  });

  it('oryginał PDF wchodzi do paczki, a XML i UPO z KSeF nie trafiają do braków (ich nie ma i nie będzie)', async () => {
    h.tables.invoices = [poza()];
    h.tables.xml_documents = [];
    h.tables.upo_receipts = [];
    h.tables.expenses = [];
    h.oryginal.mockResolvedValue(Buffer.from('%PDF oryginal'));
    const built = await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW });
    const files = rozpakuj(built.zip);
    expect(files.get('faktury-sprzedazy/2026-03-12_FV_9_2026.oryginal.pdf')?.toString()).toBe('%PDF oryginal');
    expect(files.has('faktury-sprzedazy/2026-03-12_FV_9_2026.pdf')).toBe(true);
    expect([...files.keys()].some((k) => k.endsWith('.xml'))).toBe(false);
    expect(h.oryginal).toHaveBeenCalledWith(T, KLUCZ);
    expect(built.missing).toEqual([]);
    expect(files.get('faktury.csv')!.toString('utf8')).toContain('wystawiona poza KSeF');
  });

  it('wpis bez oryginału (wpisany ręcznie) nie jest brakiem; oryginał, którego nie ma w magazynie, jest', async () => {
    h.tables.invoices = [poza({ outside_ksef_original_path: null })];
    h.tables.xml_documents = [];
    h.tables.upo_receipts = [];
    h.tables.expenses = [];
    expect((await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW })).missing).toEqual([]);

    h.tables.invoices = [poza()];
    h.oryginal.mockRejectedValueOnce(missingObject());
    const built = await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW });
    expect(built.missing.map((m) => `${m.dokument} | ${m.plik}`)).toEqual(['Faktura sprzedaży FV/9/2026 | oryginał PDF']);
  });
});

describe('archiwum dokumentów: składanie paczki', () => {
  it('komplet: XML z KSeF, PDF i UPO sprzedaży, XML i PDF zakupu, zdjęcie kosztu, listy CSV i spis', async () => {
    const built = await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW });
    const files = rozpakuj(built.zip);

    expect([...files.keys()].sort()).toEqual([
      'CO-JEST-W-PACZCE.txt',
      'faktury-sprzedazy/2026-03-05_FV_1_2026.pdf',
      'faktury-sprzedazy/2026-03-05_FV_1_2026.upo.xml',
      'faktury-sprzedazy/2026-03-05_FV_1_2026.xml',
      'faktury-zakupu/2026-03-07_5260001246_ZK_7.pdf',
      'faktury-zakupu/2026-03-07_5260001246_ZK_7.xml',
      'faktury.csv',
      'koszty.csv',
      'koszty/2026-03-09_PAR_12.jpg',
    ]);
    expect(built.fileName).toBe('Archiwum_1234567890_2026-03-01_2026-03-31.zip');
    expect(built.filesCount).toBe(6);
    expect(built.missing).toEqual([]);
    // XML czytany z weryfikacją skrótu zapisanego przy wysyłce.
    expect(h.xml).toHaveBeenCalledWith(`${T}/2026/03/s1.xml`, 'h-s1', T);
    expect(files.get('faktury-sprzedazy/2026-03-05_FV_1_2026.xml')?.toString()).toBe(`<Faktura>${T}/2026/03/s1.xml</Faktura>`);

    const spis = files.get('CO-JEST-W-PACZCE.txt')!.toString('utf8');
    expect(spis).toContain('Okres: od 01.03.2026 do 31.03.2026');
    expect(spis).toContain('Utworzono: 09.11.2026, 14:35');
    expect(spis).toContain('Plików dokumentów w paczce: 6');
    expect(spis).toContain('Braki: nie ma');
    expect(spis).not.toMatch(/[—–]/);

    const csv = files.get('faktury.csv')!.toString('utf8');
    expect(csv.startsWith('﻿Rodzaj;Numer;Numer KSeF;Data wystawienia')).toBe(true);
    // Średnik w nazwie kontrahenta nie rozbija kolumn.
    expect(csv).toContain('sprzedaż;FV/1/2026;1234567890-20260305-0100A1-AB;2026-03-05;2026-03-05;2026-03-19;"Nabywca; Sp. z o.o.";5260001246;1000,00;230,00;1230,00;PLN;przyjęta w KSeF');
    expect(csv).toContain('zakup;ZK/7;5260001246-20260307-0200B2-CD;2026-03-07;;;Hurtownia;5260001246;100,00;23,00;123,00;PLN;przyjęta w KSeF');
    expect(csv).not.toContain('d1');
    expect(files.get('koszty.csv')!.toString('utf8')).toContain('2026-03-09;PAR/12;paragon;Sklep;;10,00;2,30;12,30;PLN;koszty/2026-03-09_PAR_12.jpg');
  });

  it('brak pliku w magazynie nie przerywa paczki: trafia do spisu z powodem i wyjściem', async () => {
    h.xml.mockRejectedValueOnce(missingObject());
    h.photo.mockRejectedValueOnce(missingObject());
    h.tables.upo_receipts = [];

    const built = await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW });
    const files = rozpakuj(built.zip);

    expect(files.has('faktury-sprzedazy/2026-03-05_FV_1_2026.xml')).toBe(false);
    expect(files.has('faktury-sprzedazy/2026-03-05_FV_1_2026.pdf')).toBe(true);
    expect(files.has('koszty/2026-03-09_PAR_12.jpg')).toBe(false);
    expect(built.missing.map((m) => `${m.dokument} | ${m.plik}`)).toEqual([
      'Faktura sprzedaży FV/1/2026 | XML z KSeF',
      'Faktura sprzedaży FV/1/2026 | UPO',
      'Koszt PAR/12 z 09.03.2026 (Sklep) | zdjęcie dokumentu',
    ]);
    const spis = files.get('CO-JEST-W-PACZCE.txt')!.toString('utf8');
    expect(spis).toContain('Braki (3)');
    expect(spis).toContain('Aplikacji Podatnika KSeF');
    expect(spis).not.toMatch(/[—–]/);
    expect(built.filesCount).toBe(3);
  });

  it('inny błąd magazynu niż brak obiektu przerywa próbę (ponowienie), a nie udaje braku', async () => {
    h.xml.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }));
    await expect(buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW })).rejects.toThrow('socket hang up');
  });

  it('paczka na kontrolę: JPK_FA, którego generator nie obsłuży, idzie do spisu jako brak z komunikatem generatora', async () => {
    h.fetchJpk.mockResolvedValue({ issuer: { nip: '1234567890', name: 'Firma Testowa', address: {} }, issuedInvoices: [{ invoiceNumber: 'FV/1/2026' }], receivedInvoices: [], expenses: [] });
    h.jpk.mockImplementation(() => {
      throw new JpkDocumentNotSupportedError('FV/1/2026', '1234567890-20260305-0100A1-AB', 'ma stawkę VAT „0 WDT”, której FaktWay jeszcze nie wykazuje w JPK.');
    });

    const built = await buildArchivePackage({ ...ORDER, kind: 'audit' }, { now: NOW });
    const files = rozpakuj(built.zip);

    expect(built.fileName).toBe('Kontrola_1234567890_2026-03-01_2026-03-31.zip');
    expect([...files.keys()].some((n) => n.startsWith('JPK_FA'))).toBe(false);
    expect(built.missing).toEqual([
      expect.objectContaining({ dokument: 'JPK_FA za okres', plik: 'JPK_FA', powod: expect.stringContaining('faktura FV/1/2026') }),
    ]);
    const spis = files.get('CO-JEST-W-PACZCE.txt')!.toString('utf8');
    expect(spis).toContain('paczka na kontrolę');
    expect(spis).toContain('JPK_PKPIR, JPK_EWP i JPK_ST');
    // Komunikat generatora ma długi myślnik; spis go nie powtarza.
    expect(spis).not.toMatch(/[—–]/);
  });

  it('paczka na kontrolę: JPK_FA z generatora eksportu, sprawdzony XSD, trafia do paczki', async () => {
    h.fetchJpk.mockResolvedValue({ issuer: { nip: '1234567890', name: 'Firma Testowa', address: {} }, issuedInvoices: [{ invoiceNumber: 'FV/1/2026' }], receivedInvoices: [], expenses: [] });
    h.jpk.mockReturnValue('<JPK/>');

    const built = await buildArchivePackage({ ...ORDER, kind: 'audit' }, { now: NOW });
    const files = rozpakuj(built.zip);

    expect(files.get('JPK_FA_1234567890_2026-03-01_2026-03-31.xml')?.toString()).toBe('<JPK/>');
    expect(h.xsd).toHaveBeenCalledWith('JPK_FA', '<JPK/>');
    expect(h.fetchJpk).toHaveBeenCalledWith(expect.objectContaining({ tenantId: T, periodStart: '2026-03-01', periodEnd: '2026-03-31', direction: 'issued', includeExpenses: false }));
    expect(h.jpk).toHaveBeenCalledWith(expect.objectContaining({ issuer: expect.objectContaining({ taxOfficeCode: '1471' }) }));
    expect(built.filesCount).toBe(7);
  });

  it('za duża paczka kończy się odmową z wyjściem (krótszy okres), zanim zapełni pamięć workera', async () => {
    await expect(buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW, maxSourceBytes: 10 })).rejects.toBeInstanceOf(ArchiveTooLargeError);
  });
});

describe('FZ-032: faktura zakupu ze Skrzynki KSeF bez danych stron', () => {
  // `inbox-polling` zapisuje fakturę ze Skrzynki z samymi metadanymi (`lib/jobs/runners/inbox-polling.ts`,
  // bez `seller_data`, `buyer_data` i `payment_data`), a renderer PDF czyta sprzedawcę i nabywcę wprost
  // (`lib/pdf/invoice-renderer.ts`, `invoice.seller.name`). Paczka robiła PDF każdej faktury bez sprawdzenia,
  // więc jedna taka faktura kończyła całą paczkę błędem, także przy fakturze w PLN.
  const zeSkrzynki = {
    id: 'z2', tenant_id: T, direction: 'incoming', internal_number: 'FA/99/2026', ksef_number: '5260001246-20260311-0300C3-EF',
    ksef_status: 'received', ksef_environment: 'test', origin: 'ksef_inbox', issue_date: '2026-03-11', sale_date: null,
    payment_due_date: null, net_total: 50, vat_total: 11.5, gross_total: 61.5, currency: 'PLN',
    seller_data: null, seller_nip: '5260001246', buyer_data: null, buyer_nip: '1234567890', xml_storage_path: `${T}/ksef-inbox/z2.xml`,
  };

  /** Strona, którą renderer drukuje: nazwa i adres (`invoice.seller.name`, `invoice.seller.address.addressLine1`). */
  const drukowalna = (strona: unknown) =>
    !!strona && typeof strona === 'object' && !!(strona as { name?: unknown }).name && !!(strona as { address?: unknown }).address;

  /** PDF jak naprawdę: renderer rzuca, gdy faktura nie ma danych stron (atrapa tylko zamiast plików i bazy PDF). */
  function pdfJakRenderer() {
    h.pdf.mockImplementation(async (id: string) => {
      const row = h.tables.invoices!.find((r) => r.id === id)!;
      if (!drukowalna(row.seller_data) || !drukowalna(row.buyer_data)) throw new TypeError("Cannot read properties of null (reading 'name')");
      return { success: true, pdf: Buffer.from(`%PDF ${id}`), filename: 'x.pdf', qrStateKey: 'k', missingKodI: false };
    });
  }

  it('prawdziwy renderer PDF rzuca przy fakturze bez sprzedawcy i nabywcy (dlatego paczka sprawdza strony przed wydrukiem)', async () => {
    const faktura = finalizeInvoice({
      internalNumber: 'FA/99/2026', type: 'VAT', issueDate: '2026-03-11',
      seller: { nip: '5260001246', name: 'Hurtownia', address: ADRES },
      buyer: { nip: '1234567890', name: 'Firma Testowa', address: ADRES },
      payment: { currency: 'PLN', method: 'transfer' },
      lines: [{ ordinal: 1, name: 'Towar', unit: 'szt.', quantity: 1, unitPriceNet: 50, vatRate: '23' }],
    } as Parameters<typeof finalizeInvoice>[0]);
    await expect(renderInvoicePdf({ ...faktura, seller: null, buyer: null } as unknown as Invoice)).rejects.toThrow(/Cannot read properties of null/);
  });

  it('paczka powstaje: XML z KSeF w paczce, brak PDF w spisie z powodem, reszta dokumentów bez zmian', async () => {
    h.tables.invoices!.push(zeSkrzynki);
    h.tables.xml_documents!.push({ id: 'x-z2', tenant_id: T, invoice_id: 'z2', storage_path: `${T}/ksef-inbox/z2.xml`, sha256_hash: 'h-z2' });
    pdfJakRenderer();

    const built = await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW });
    const files = rozpakuj(built.zip);

    expect(files.has('faktury-zakupu/2026-03-11_5260001246_FA_99_2026.xml')).toBe(true);
    expect(files.has('faktury-zakupu/2026-03-11_5260001246_FA_99_2026.pdf')).toBe(false);
    // Pozostałe faktury mają PDF jak dotąd (dla nich renderer działa).
    expect(files.has('faktury-sprzedazy/2026-03-05_FV_1_2026.pdf')).toBe(true);
    expect(files.has('faktury-zakupu/2026-03-07_5260001246_ZK_7.pdf')).toBe(true);
    expect(built.missing).toEqual([
      expect.objectContaining({ dokument: 'Faktura zakupu FA/99/2026 (NIP 5260001246)', plik: 'PDF', powod: expect.stringMatching(/Oryginałem faktury jest plik XML z KSeF/) }),
    ]);
    // Wydruku nie próbujemy: renderer padłby na braku stron.
    expect(h.pdf).not.toHaveBeenCalledWith('z2', T);
    const spis = files.get('CO-JEST-W-PACZCE.txt')!.toString('utf8');
    expect(spis).toContain('FA/99/2026');
    expect(spis).toMatch(/nie ma pełnych danych sprzedawcy i nabywcy/);
    expect(spis).not.toMatch(/[—–]/);
  });

  it('nieprzewidziany błąd wydruku faktury ze stronami: paczka powstaje, brak PDF w spisie z powodem, XML zostaje', async () => {
    // Uwaga N3 czytelnika: wydruk to wizualizacja, oryginałem jest XML z KSeF, więc inny rzut renderera
    // (np. brak danych płatności) nie może kończyć całej paczki dokumentów do przechowania.
    h.pdf.mockImplementation(async (id: string) => {
      if (id === 'z1') throw new TypeError("Cannot read properties of undefined (reading 'method')");
      return { success: true, pdf: Buffer.from(`%PDF ${id}`), filename: 'x.pdf', qrStateKey: 'k', missingKodI: false };
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const built = await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW });
    const files = rozpakuj(built.zip);
    // Wpis dla operatora w logu workera (id faktury i treść błędu, bez danych klienta).
    expect(log).toHaveBeenCalledWith('[archiwum] wydruk PDF faktury', 'z1', expect.stringContaining("reading 'method'"));
    log.mockRestore();

    expect(files.has('faktury-zakupu/2026-03-07_5260001246_ZK_7.xml')).toBe(true);
    expect(files.has('faktury-zakupu/2026-03-07_5260001246_ZK_7.pdf')).toBe(false);
    expect(files.has('faktury-sprzedazy/2026-03-05_FV_1_2026.pdf')).toBe(true);
    expect(built.missing).toEqual([
      expect.objectContaining({ dokument: 'Faktura zakupu ZK/7 (NIP 5260001246)', plik: 'PDF', powod: expect.stringMatching(/nie udało się zrobić wydruku PDF/) }),
    ]);
  });

  it('odmowa wydruku z `generateInvoicePdf` (np. waluta inna niż PLN, #905 FZ-021, kod 409 w trasie): brak PDF w spisie z treścią odmowy, paczka powstaje', async () => {
    const odmowa = 'Wydruku faktury w walucie innej niż PLN FaktWay jeszcze nie robi. Oryginałem faktury jest plik XML z KSeF.';
    h.pdf.mockImplementation(async (id: string) =>
      id === 's1'
        ? { success: false, code: 'CURRENCY_NOT_SUPPORTED', error: odmowa }
        : { success: true, pdf: Buffer.from(`%PDF ${id}`), filename: 'x.pdf', qrStateKey: 'k', missingKodI: false },
    );

    const built = await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW });
    const files = rozpakuj(built.zip);

    expect(files.has('faktury-sprzedazy/2026-03-05_FV_1_2026.xml')).toBe(true);
    expect(files.has('faktury-sprzedazy/2026-03-05_FV_1_2026.pdf')).toBe(false);
    expect(built.missing).toEqual([expect.objectContaining({ dokument: 'Faktura sprzedaży FV/1/2026', plik: 'PDF', powod: odmowa })]);
  });
});

describe('6.4: JPK_EWP i JPK_PKPIR w paczce na kontrolę (firma w module księgowości)', () => {
  beforeEach(() => {
    h.fetchJpk.mockResolvedValue({ issuer: { nip: '1234567890', name: 'Firma Testowa', address: {} }, issuedInvoices: [], receivedInvoices: [], expenses: [] });
  });

  it('firma w pilotażu: brak JPK_EWP albo JPK_PKPIR idzie do braków z powodem i wyjściem, a spis nie twierdzi, że moduł jest w pilotażu', async () => {
    h.ksiegi.mockResolvedValue({ wlaczony: true });
    const built = await buildArchivePackage({ ...ORDER, kind: 'audit' }, { now: NOW });
    const spis = rozpakuj(built.zip).get('CO-JEST-W-PACZCE.txt')!.toString('utf8');

    expect(h.ksiegi).toHaveBeenCalledWith(expect.anything(), T, 'ewidencja');
    expect(built.missing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dokument: 'JPK_EWP albo JPK_PKPIR za okres',
          powod: expect.stringMatching(/imienia, nazwiska i daty urodzenia.*Raportach/),
        }),
      ]),
    );
    expect(spis).toContain('JPK_EWP albo JPK_PKPIR za okres');
    expect(spis).not.toContain('moduł księgowości FaktWay jest w pilotażu');
    expect(spis).not.toMatch(/[—–]/);
  });

  it('firma poza modułem: zostaje dotychczasowa informacja, bez nowego braku', async () => {
    h.ksiegi.mockResolvedValue({ wlaczony: false });
    const built = await buildArchivePackage({ ...ORDER, kind: 'audit' }, { now: NOW });
    expect(built.missing.some((m) => m.dokument.startsWith('JPK_EWP'))).toBe(false);
    expect(rozpakuj(built.zip).get('CO-JEST-W-PACZCE.txt')!.toString('utf8')).toContain('JPK_PKPIR, JPK_EWP i JPK_ST');
  });

  it('okres sprzed 2026: moduł nie obejmuje tych lat, więc bez nowego braku', async () => {
    h.ksiegi.mockResolvedValue({ wlaczony: true });
    const built = await buildArchivePackage({ ...ORDER, kind: 'audit', periodStart: '2025-03-01', periodEnd: '2025-03-31' }, { now: NOW });
    expect(built.missing.some((m) => m.dokument.startsWith('JPK_EWP'))).toBe(false);
  });

  it('błąd odczytu wyłącznika nie przerywa paczki: wraca dotychczasowa informacja', async () => {
    h.ksiegi.mockRejectedValue(new Error('baza'));
    const built = await buildArchivePackage({ ...ORDER, kind: 'audit' }, { now: NOW });
    expect(built.missing.some((m) => m.dokument.startsWith('JPK_EWP'))).toBe(false);
  });

  it('archiwum zwykłe nie pyta o moduł księgowości', async () => {
    h.ksiegi.mockResolvedValue({ wlaczony: true });
    await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW });
    expect(h.ksiegi).not.toHaveBeenCalled();
  });
});

describe('LIM-05: koszty.csv mówi, w jakiej walucie są kwoty kosztu', () => {
  // Kwoty kosztu w walucie obcej bez przeliczenia leżą w wierszu w walucie dokumentu, więc lista bez waluty czyta je jak złote.
  const FX = { currency: 'EUR', mid: 4.3, tableNo: '047/A/NBP/2026', effectiveDate: '2026-03-06', appliedFor: '2026-03-09' };
  const zdjecie = (id: string, trace: unknown, pola: Row = {}): Row => ({
    id, tenant_id: T, issue_date: '2026-03-09', document_number: id, document_type: 'invoice', seller_name: 'Sprzedawca', seller_nip: null,
    net_amount: 100, vat_amount: 0, gross_amount: 100, source: 'ocr_photo', source_file_path: null, source_file_mime: null,
    ksef_invoice_id: null, is_deductible: false, ocr_extracted_data: trace, ...pola,
  });
  const zKsef = (id: string, invoiceId: string | null, trace: unknown = null): Row =>
    zdjecie(id, trace, { source: 'ksef_inbox', ksef_invoice_id: invoiceId });
  // Faktury kosztów mają datę spoza okresu paczki: walutę czyta się po `id`, nie z listy faktur okresu.
  const faktura = (id: string, currency: string | null, tenant = T): Row => ({ id, tenant_id: tenant, direction: 'incoming', issue_date: '2026-02-27', currency });

  async function waluty(expenses: Row[], invoices: Row[] = []) {
    h.tables.invoices = invoices;
    h.tables.xml_documents = [];
    h.tables.upo_receipts = [];
    h.tables.expenses = expenses;
    const files = rozpakuj((await buildArchivePackage({ ...ORDER, kind: 'archive' }, { now: NOW })).zip);
    const [header, ...rows] = files.get('koszty.csv')!.toString('utf8').replace(/^\uFEFF/, '').trim().split('\r\n').map((l) => l.split(';'));
    expect(header).toEqual(['Data', 'Numer dokumentu', 'Rodzaj dokumentu', 'Sprzedawca', 'NIP sprzedawcy', 'Netto', 'VAT', 'Brutto', 'Waluta', 'Plik w paczce']);
    return {
      kolumna: Object.fromEntries(rows.map((r) => [r[1], r[8]])),
      spis: files.get('CO-JEST-W-PACZCE.txt')!.toString('utf8'),
    };
  }

  it('koszt ze zdjęcia: waluta dokumentu bez kursu i potwierdzenia, PLN z kursem, po potwierdzeniu i przy złotych', async () => {
    const { kolumna } = await waluty([
      zdjecie('bez-kursu', { currency: 'AED' }),
      // Samo włączenie do KPiR nie dowodzi, że kwoty są w złotych.
      zdjecie('w-kpir', { currency: 'AED' }, { is_deductible: true }),
      zdjecie('z-kursem', { currency: 'EUR', fx: FX }),
      zdjecie('potwierdzony', { currency: 'AED', pln_confirmation: { confirmed_by: 'u', confirmed_at: '2026-03-10T10:00:00Z' } }),
      zdjecie('zlotowy', { currency: 'PLN' }),
      zdjecie('reczny', null, { source: 'manual' }),
    ]);
    expect(kolumna).toEqual({ 'bez-kursu': 'AED', 'w-kpir': 'AED', 'z-kursem': 'PLN', potwierdzony: 'PLN', zlotowy: 'PLN', reczny: 'PLN' });
  });

  it('koszt z KSeF: waluta faktury, PLN tylko z kursem NBP; bez potwierdzonej waluty nigdy PLN', async () => {
    const { kolumna, spis } = await waluty(
      [
        zKsef('ksef-pln', 'p-pln'),
        zKsef('ksef-eur', 'p-eur'),
        zKsef('ksef-eur-kurs', 'p-eur2', { source: 'ksef_inbox', currency: 'EUR', fx: FX }),
        zKsef('ksef-bez-waluty', 'p-null'),
        zKsef('ksef-bez-faktury', 'p-nie-ma'),
        zKsef('ksef-bez-id', null),
        zKsef('ksef-cudza', 'p-cudza'),
        zdjecie('powiazany', null, { ksef_invoice_id: 'p-eur' }),
      ],
      [faktura('p-pln', 'PLN'), faktura('p-eur', 'EUR'), faktura('p-eur2', 'EUR'), faktura('p-null', null), faktura('p-cudza', 'PLN', 'inna-firma')],
    );
    expect(kolumna).toEqual({
      'ksef-pln': 'PLN', 'ksef-eur': 'EUR', 'ksef-eur-kurs': 'PLN', 'ksef-bez-waluty': 'nieustalona',
      'ksef-bez-faktury': 'nieustalona', 'ksef-bez-id': 'nieustalona', 'ksef-cudza': 'nieustalona', powiazany: 'EUR',
    });
    expect(spis).toContain('nie zawsze w złotych');
    expect(spis).toContain('„nieustalona”');
  });
});

describe('Z-181: układanie plików oddzielone od pakowania nie zmienia archiwum', () => {
  /** Skrót nazw i treści wszystkich plików, w kolejności z ZIP; policzony na kodzie sprzed zmiany. */
  const odcisk = (zip: Buffer) => {
    const h1 = createHash('sha256');
    for (const [nazwa, tresc] of rozpakuj(zip)) h1.update(`${nazwa}\0`).update(tresc).update('\0');
    return h1.digest('hex').slice(0, 16);
  };

  it.each([
    ['archive', false, '9d15906c88722aeb'],
    ['archive', true, '63577f08e158fa7e'],
    ['audit', false, '413e431057c7add3'],
    ['audit', true, '476a10886689e6db'],
  ] as const)('%s, z brakami: %s: te same pliki, nazwy, listy i spis', async (kind, zBrakami, oczekiwany) => {
    h.fetchJpk.mockResolvedValue({ issuer: { nip: '1234567890', name: 'Firma Testowa', address: {} }, issuedInvoices: [{}], receivedInvoices: [], expenses: [] });
    h.jpk.mockReturnValue('<JPK/>');
    if (zBrakami) {
      h.tables.upo_receipts = [];
      h.photo.mockRejectedValueOnce(missingObject());
      h.ksiegi.mockResolvedValue({ wlaczony: true });
      h.jpk.mockImplementation(() => { throw new JpkDocumentNotSupportedError('Faktura FV/1/2026: nie do pliku.'); });
    }
    const { zip } = await buildArchivePackage({ ...ORDER, kind }, { now: NOW });
    expect(odcisk(zip)).toBe(oczekiwany);
  });
});

describe('Z-181: folder klienta w paczce biura (`biuro`)', () => {
  const uloz = (extra?: Parameters<typeof layOutDocuments>[1]) => layOutDocuments({ ...ORDER, kind: 'biuro' }, { now: NOW, ...extra });
  const brakiJpk = async () => (await uloz()).missing.filter((b) => b.plik === 'JPK_FA').map((b) => b.powod);
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.fetchJpk.mockResolvedValue({ issuer: { nip: '1234567890', name: 'Firma Testowa', address: {} }, issuedInvoices: [{}], receivedInvoices: [], expenses: [] });
    h.jpk.mockReturnValue('<JPK/>');
  });

  it('dokumenty, JPK_FA i dołożony plik, bez wskazówek o JPK_EWP i JPK_PKPIR z paczki na kontrolę', async () => {
    const extra = async () => [{ name: 'KPiR' as const, file: { filename: 'KPiR.xlsx', content: Buffer.from('K') }, note: 'KPiR: jest.' }];
    const { files, missing, documentsCount } = await uloz({ extra });
    const spis = files.find((f) => f.filename === 'CO-JEST-W-PACZCE.txt')!.content.toString('utf8');
    expect(files.map((f) => f.filename)).toEqual(expect.arrayContaining(['JPK_FA_1234567890_2026-03-01_2026-03-31.xml', 'KPiR.xlsx', 'faktury.csv', 'koszty.csv']));
    expect(spis).toContain('FaktWay: dokumenty klienta za miesiąc');
    expect(spis).toContain('- KPiR.xlsx: KPiR za okres');
    expect(spis).not.toMatch(/JPK_EWP|JPK_PKPIR/);
    expect([missing, documentsCount]).toEqual([[], 3]);
  });

  it('JPK_FA, którego nie da się zrobić, jest brakiem: błąd generatora, niedostępny GUS, faktura bez środowiska; bez urzędu nie pytamy GUS', async () => {
    h.jpk.mockImplementationOnce(() => { throw new Error('generator'); });
    expect(await brakiJpk()).toEqual([expect.stringContaining('nie udało się zrobić pliku JPK_FA')]);
    h.address.mockRejectedValueOnce(new Error('GUS: timeout'));
    h.jpk.mockImplementationOnce(({ issuer }: { issuer: { registeredAddress?: unknown } }) => { if (!issuer.registeredAddress) throw new MissingIssuerAddressError(); return '<JPK/>'; });
    expect(await brakiJpk()).toEqual([new MissingIssuerAddressError().message]);
    h.fetchJpk.mockRejectedValueOnce(new AcceptedInvoiceEnvironmentIncompleteError());
    expect(await brakiJpk()).toEqual([expect.stringContaining('środowisku KSeF')]);
    h.address.mockClear();
    h.office.mockResolvedValueOnce(null);
    expect(await brakiJpk()).toEqual([new MissingTaxOfficeError().message]);
    expect(h.address).not.toHaveBeenCalled();
  });

  it('błąd bazy przy JPK_FA dalej przerywa próbę', async () => {
    h.fetchJpk.mockRejectedValueOnce(new Error('invoices: canceling statement'));
    await expect(uloz()).rejects.toThrow('canceling statement');
  });
});
