import { inflateRawSync } from 'node:zlib';

import ExcelJS from 'exceljs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { historyClient, historyDb, type HistoryDb, type Row } from './helpers/historia-ksef-baza';

/**
 * Paczka miesiąca biura (Z-181) na prawdziwej ścieżce: układanie dokumentów i zadanie `biuro.month-package.requested`.
 * Atrapą są baza i magazyn; dostęp i odmowy bazy sprawdza
 * `tests/rls-biuro-paczka.test.ts`.
 */

const h = vi.hoisted(() => ({
  db: null as unknown,
  magazyn: new Map<string, Buffer>(),
  zapisy: [] as string[],
  xml: vi.fn(),
  photo: vi.fn(),
  pdf: vi.fn(),
  eksport: vi.fn(),
  kpir: vi.fn(),
  upload: vi.fn(),
  usun: vi.fn(),
  gus: vi.fn(),
  modul: vi.fn(),
}));

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.db }));
vi.mock('@/lib/storage/r2', () => ({
  downloadInvoiceXml: h.xml,
  downloadFromR2: async (klucz: string) => Buffer.from(`<UPO>${klucz}</UPO>`),
  uploadOfficePackageFile: h.upload,
  deleteOfficePackageFile: h.usun,
}));
vi.mock('@/lib/storage/expenses', () => ({ downloadExpensePhoto: h.photo }));
vi.mock('@/lib/pdf/invoice-pdf', () => ({ generateInvoicePdf: h.pdf }));
vi.mock('@/lib/exports/data-fetcher', () => ({ fetchInvoicesForExport: h.eksport }));
vi.mock('@/lib/exports/kpir-generator', () => ({ generateKpirXlsx: h.kpir }));
vi.mock('@/lib/exports/issuer-address', async (orig) => ({ ...(await orig<object>()), readIssuerRegisteredAddress: h.gus }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: h.modul }));

import type { KlientPaczkiRow, PaczkaRow } from '@/lib/biuro/paczka-miesiaca';
import { ODMOWA_SRODKA_TRWALEGO } from '@/lib/expenses/srodek-trwaly';
import { AcceptedInvoiceEnvironmentIncompleteError } from '@/lib/ksef/accounting-provenance';
import { SrodekTrwalyError } from '@/lib/expenses/srodek-trwaly-dane';
import type { JobContext } from '@/lib/jobs/registry';
import { onBiuroMonthPackageExhausted, PONOWIEN_PACZKI, runBiuroMonthPackage } from '@/lib/jobs/runners/biuro-month-package';
import { isOfficePackageFileKey, isTenantStoragePath } from '@/lib/storage/tenant-path';

const PACZKA = '00298298-0000-4000-8000-000000000001';
const BIURO = '00298298-0000-4000-8000-0000000000b1';
const firma = (n: number) => `00298298-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const KLUCZ = `biura/${BIURO}/paczki/${PACZKA}/Paczka_2026-11.zip`;
const ADRES = { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' };
const ctx = { step: { run: (_n: string, fn: () => unknown) => fn() }, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, attempt: 0 } as unknown as JobContext;

let db: HistoryDb;
/** Firmy, do których osoba nie ma już dostępu. */
let bezDostepu: Set<string>;

function rozpakuj(zip: Buffer): Map<string, Buffer> {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let cd = zip.readUInt32LE(eocd + 16);
  const pliki = new Map<string, Buffer>();
  for (let i = 0; i < zip.readUInt16LE(eocd + 10); i++) {
    const [rozmiar, nazwa, dodatek, komentarz] = [zip.readUInt32LE(cd + 20), zip.readUInt16LE(cd + 28), zip.readUInt16LE(cd + 30), zip.readUInt16LE(cd + 32)];
    const lokalny = zip.readUInt32LE(cd + 42);
    const start = lokalny + 30 + zip.readUInt16LE(lokalny + 26) + zip.readUInt16LE(lokalny + 28);
    const tresc = zip.subarray(start, start + rozmiar);
    pliki.set(zip.subarray(cd + 46, cd + 46 + nazwa).toString('utf8'), zip.readUInt16LE(cd + 10) === 8 ? inflateRawSync(tresc) : Buffer.from(tresc));
    cd += 46 + nazwa + dodatek + komentarz;
  }
  return pliki;
}
const zip = (klucz = KLUCZ) => rozpakuj(h.magazyn.get(klucz)!);
const foldery = (pliki: Map<string, Buffer>) => [...new Set([...pliki.keys()].filter((n) => n.includes('/')).map((n) => n.split('/')[0]))];

async function arkusz(nazwa: 'Klienci' | 'Braki', klucz = KLUCZ): Promise<unknown[][]> {
  const skoroszyt = new ExcelJS.Workbook();
  await skoroszyt.xlsx.load(zip(klucz).get('zestawienie.xlsx')! as unknown as ArrayBuffer);
  const wiersze: unknown[][] = [];
  skoroszyt.getWorksheet(nazwa)!.eachRow((w, nr) => { if (nr > 1) wiersze.push((w.values as unknown[]).slice(1)); });
  return wiersze;
}

/** Firma `n` z jedną fakturą sprzedaży i jednym kosztem ze zdjęciem, w listopadzie 2026. */
function dodajFirme(n: number, { rodzaj = 'dzialalnosc', forma = 'skala' }: { rodzaj?: string; forma?: string } = {}) {
  const id = firma(n);
  const t = db.tables;
  t.tenants!.push({ id, name: `Firma Testowa ${n}`, nip: `123456789${n}` });
  t.biuro_klienci!.push({ id: `bk-${n}`, biuro_id: BIURO, tenant_id: id, rodzaj });
  t.tax_profiles!.push({ tenant_id: id, valid_from: '2026-01-01', forma });
  t.invoices!.push({
    id: `f${n}`, tenant_id: id, direction: 'outgoing', internal_number: `FV/${n}`, ksef_number: `KSEF-${n}`, ksef_status: 'accepted', ksef_environment: 'test',
    origin: 'manual', issue_date: '2026-11-05', net_total: 100, vat_total: 23, gross_total: 123, currency: 'PLN',
    seller_data: { name: `Firma Testowa ${n}`, address: ADRES }, buyer_data: { name: 'Nabywca', nip: '5260001246', address: ADRES }, xml_storage_path: `${id}/2026/11/f${n}.xml`,
  });
  t.xml_documents!.push({ id: `x${n}`, tenant_id: id, invoice_id: `f${n}`, storage_path: `${id}/2026/11/f${n}.xml`, sha256_hash: `h${n}` });
  t.upo_receipts!.push({ id: `u${n}`, tenant_id: id, invoice_id: `f${n}`, status: 'downloaded', upo_xml_path: `upo/${id}/f${n}.xml`, created_at: '2026-11-05T10:00:00Z' });
  t.expenses!.push({
    id: `k${n}`, tenant_id: id, issue_date: '2026-11-09', document_number: `PAR/${n}`, document_type: 'receipt', seller_name: 'Sklep', net_amount: 10, vat_amount: 2.3,
    gross_amount: 12.3, source: 'ocr_photo', source_file_path: `tenants/${id}/expenses/k${n}.jpg`, source_file_mime: 'image/jpeg',
  });
}

function zlec(klienci: { n: number; powod?: string }[]) {
  db.tables.biuro_paczki!.push({
    id: PACZKA, biuro_id: BIURO, user_id: 'osoba', miesiac: '2026-11-01', stan: 'czeka', utworzono_o: new Date().toISOString(),
    zakonczono_o: null, wygasa_o: null, pliki: [], blad: null, pliki_usunieto_o: null,
  });
  klienci.forEach(({ n, powod }, i) => db.tables.biuro_paczki_klienci!.push({
    id: `pk-${i + 1}`, paczka_id: PACZKA, tenant_id: firma(n), lp: i + 1, stan: powod ? 'pominiety' : 'czeka', powod: powod ?? null, plik: null, dokumentow: null, braki: [],
  }));
}
const paczka = () => db.tables.biuro_paczki![0] as unknown as PaczkaRow;
const klient = (n: number) => db.tables.biuro_paczki_klienci!.find((k) => k.tenant_id === firma(n)) as unknown as KlientPaczkiRow;
const sklad = (limit?: number, attempt = 0) => runBiuroMonthPackage({ paczkaId: PACZKA }, { ...ctx, attempt }, limit);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.magazyn.clear();
  h.zapisy = [];
  bezDostepu = new Set();
  db = historyDb({
    biuro_paczki: [], biuro_paczki_klienci: [], biuro_klienci: [], biuro_kwoty: [], tenants: [], invoices: [], expenses: [],
    xml_documents: [], upo_receipts: [], tax_profiles: [], expense_ksef_copies: [],
  });
  db.rpc = (fn, args) => (fn === 'biuro_paczka_dostep' ? { data: !bezDostepu.has(String(args.p_tenant)), error: null } : { data: null, error: { message: `brak funkcji ${fn}` } });
  h.db = historyClient(db);
  h.xml.mockImplementation(async (sciezka: string, _skrot: string, tenantId: string) => {
    // Jak `assertTenantStoragePath`: cudzy plik to błąd, a nie dokument.
    if (!sciezka.startsWith(`${tenantId}/`)) throw new Error('Storage path does not belong to this organization');
    return `<Faktura>${sciezka}</Faktura>`;
  });
  h.photo.mockImplementation(async (sciezka: string) => ({ buffer: Buffer.from(sciezka), mimeType: 'image/jpeg' }));
  h.pdf.mockImplementation(async (id: string, tenantId: string) => ({ success: true, pdf: Buffer.from(`%PDF ${id} ${tenantId}`) }));
  h.eksport.mockImplementation(async ({ tenantId }: { tenantId: string }) => ({
    issuer: { nip: '1234567890', name: tenantId }, issuedInvoices: [{}], receivedInvoices: [], expenses: [],
  }));
  h.kpir.mockImplementation(async ({ issuer }: { issuer: { name: string } }) => Buffer.from(`KPiR ${issuer.name}`));
  h.gus.mockResolvedValue(null);
  h.modul.mockResolvedValue({ wlaczony: true });
  h.upload.mockImplementation(async (klucz: string, id: string, tresc: Buffer) => {
    expect(isOfficePackageFileKey(klucz, id)).toBe(true);
    h.zapisy.push(klucz);
    h.magazyn.set(klucz, tresc);
  });
});

describe('zadanie paczki', () => {
  it('dwóch zatwierdzonych i jeden z pytaniem: dwa foldery z dokumentami właściwych firm, trzeci w zestawieniu z powodem', async () => {
    for (const n of [1, 2, 3]) dodajFirme(n);
    db.tables.biuro_kwoty!.push(...(['zus_spoleczne', 'zdrowotna'] as const).map((rodzaj, i): Row => ({
      id: `kw${i}`, biuro_id: BIURO, tenant_id: firma(1), miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr: 43_258 + i, termin: '2026-12-21', zatwierdzil: null,
      zatwierdzono_o: '2026-12-10T10:00:00Z', wyslano_o: '2026-12-10T11:00:00Z', zaplacono_o: i === 0 ? '2026-12-15T11:00:00Z' : null, zaplacil: null, zrodlo: 'biuro',
    })));
    zlec([{ n: 1 }, { n: 3, powod: 'Brakuje: odpowiedzi na 1 pytanie.' }, { n: 2 }]);
    await sklad();

    const pliki = zip();
    expect([...pliki.keys()].sort()).toEqual([
      ...[1, 2].flatMap((n) => ['CO-JEST-W-PACZCE.txt', `KPiR_123456789${n}_2026-11.xlsx`, `faktury-sprzedazy/2026-11-05_FV_${n}.pdf`, `faktury-sprzedazy/2026-11-05_FV_${n}.upo.xml`,
        `faktury-sprzedazy/2026-11-05_FV_${n}.xml`, 'faktury.csv', 'koszty.csv', `koszty/2026-11-09_PAR_${n}.jpg`].map((p) => `Firma_Testowa_${n}_123456789${n}/${p}`)),
      'zestawienie.xlsx',
    ]);
    // W folderze firmy nie ma śladu po żadnej innej.
    for (const n of [1, 2]) {
      const tresc = [...pliki].filter(([nazwa]) => nazwa.startsWith(`Firma_Testowa_${n}_`)).map(([, b]) => b.toString('utf8')).join('\n');
      expect(tresc).toContain(firma(n));
      for (const inna of [1, 2, 3].filter((x) => x !== n)) {
        expect(tresc).not.toContain(firma(inna));
        expect(tresc).not.toContain(`FV/${inna}`);
      }
    }
    expect(await arkusz('Klienci')).toEqual([
      ['Firma Testowa 1', '1234567891', 'tak', 'Firma_Testowa_1_1234567891', '', 2, 432.58, '21.12.2026', '15.12.2026', 432.59, '21.12.2026', 'nie oznaczono'],
      ['Firma Testowa 3', '1234567893', 'nie', '', 'Brakuje: odpowiedzi na 1 pytanie.', '', 'nie wysłano', '', '', 'nie wysłano', '', ''],
      ['Firma Testowa 2', '1234567892', 'tak', 'Firma_Testowa_2_1234567892', '', 2, 'nie wysłano', '', '', 'nie wysłano', '', ''],
    ]);
    expect(paczka()).toMatchObject({ stan: 'gotowa', pliki: [{ nr: 1, klucz: KLUCZ, nazwa: 'Paczka_2026-11.zip', rozmiar: h.magazyn.get(KLUCZ)!.length, doLp: 3 }] });
    // Katalog biura: żadna firma nie otworzy tego klucza zwykłą drogą.
    expect(isTenantStoragePath(KLUCZ, firma(1))).toBe(false);
  });

  it('rodzaj klienta pochodzi z biura, które zleciło paczkę, a nie z wpisu innego biura', async () => {
    dodajFirme(1);
    db.tables.biuro_klienci!.push({ id: 'zz-inne', biuro_id: 'inne-biuro', tenant_id: firma(1), rodzaj: 'spolka' });
    zlec([{ n: 1 }]);
    await sklad();
    expect([...zip().keys()].some((n) => n.includes('KPiR_'))).toBe(true);
  });

  it('ryczałt i spółka: bez KPiR i bez braku z tego powodu; spis mówi dlaczego', async () => {
    dodajFirme(1, { forma: 'ryczalt' });
    dodajFirme(2, { rodzaj: 'spolka' });
    zlec([{ n: 1 }, { n: 2 }]);
    await sklad();
    expect([...zip().keys()].some((n) => n.includes('KPiR_'))).toBe(false);
    expect(zip().get('Firma_Testowa_1_1234567891/CO-JEST-W-PACZCE.txt')!.toString()).toContain('firma jest na ryczałcie');
    expect((await arkusz('Braki')).filter((w) => w[2] === 'KPiR')).toEqual([]);
    expect((await arkusz('Klienci'))[1]).toContain('nie dotyczy');
  });

  it('brak XML, nieudany PDF i KPiR, którego nie da się zrobić: paczka powstaje, a ten sam powód u klienta to jeden wiersz', async () => {
    dodajFirme(1);
    dodajFirme(2);
    const pierwsza = db.tables.invoices![0]!;
    for (const nr of ['1a', '1b']) db.tables.invoices!.push({ ...pierwsza, id: `f${nr}`, internal_number: `FV/${nr}`, xml_storage_path: null });
    h.pdf.mockImplementation(async (id: string) => { if (id === 'f1') throw new Error('wydruk'); return { success: true, pdf: Buffer.from('%PDF') }; });
    h.eksport.mockImplementation(async ({ tenantId, includeExpenses }: { tenantId: string; includeExpenses: boolean }) => {
      if (tenantId === firma(1) && includeExpenses) throw new SrodekTrwalyError(`${ODMOWA_SRODKA_TRWALEGO}FZ/9.`);
      return { issuer: { nip: '1', name: tenantId }, issuedInvoices: [], receivedInvoices: [], expenses: includeExpenses ? [{}] : [] };
    });
    zlec([{ n: 1 }, { n: 2 }]);
    await sklad();

    const braki = (await arkusz('Braki')).filter((w) => w[0] === 'Firma Testowa 1').map((w) => [w[2], w[4]]);
    expect(braki).toEqual([['PDF', 1], ['XML z KSeF', 2], ['UPO', 2], ['KPiR', 1]]);
    expect((await arkusz('Braki')).filter((w) => w[0] === 'Firma Testowa 2')).toEqual([]);
    // Numery dokumentów stoją w spisie klienta.
    expect(zip().get('Firma_Testowa_1_1234567891/CO-JEST-W-PACZCE.txt')!.toString()).toMatch(/Faktura sprzedaży FV\/1a, XML z KSeF[\s\S]*Faktura sprzedaży FV\/1b, XML z KSeF/);
    expect(foldery(zip())).toHaveLength(2);
    expect(paczka().stan).toBe('gotowa');
  });

  const spis = () => zip().get('Firma_Testowa_1_1234567891/CO-JEST-W-PACZCE.txt')!.toString();
  const maKpir = () => [...zip().keys()].some((n) => n.includes('KPiR_'));
  it.each<[string, () => void, string, string[]]>([
    ['firma bez modułu księgowości', () => h.modul.mockResolvedValue({ wlaczony: false }), 'nie zna formy opodatkowania', ['KPiR']],
    ['firma bez ustawień podatkowych', () => { db.tables.tax_profiles = []; }, 'nie zna formy opodatkowania', ['KPiR']],
    ['błąd generatora KPiR', () => h.kpir.mockRejectedValue(new Error('xlsx')), 'nie udało się zrobić pliku KPiR', ['KPiR']],
    ['faktura bez środowiska KSeF', () => h.eksport.mockRejectedValue(new AcceptedInvoiceEnvironmentIncompleteError()), 'bez zapisanego środowiska', ['JPK_FA', 'KPiR']],
    ['pusty miesiąc', () => h.eksport.mockResolvedValue({ issuer: { nip: '1', name: 'x' }, issuedInvoices: [], receivedInvoices: [], expenses: [] }), 'nie ma sprzedaży ani kosztów', []],
  ])('KPiR nie powstaje (%s): paczka jest, a powód stoi w spisie i w „Brakach”', async (_opis, ustaw, zdanie, braki) => {
    dodajFirme(1);
    ustaw();
    zlec([{ n: 1 }]);
    await sklad();
    expect(paczka().stan).toBe('gotowa');
    expect(maKpir()).toBe(false);
    expect(spis()).toContain(zdanie);
    const wArkuszu = (await arkusz('Braki')).map((w) => w[2]);
    expect(wArkuszu.filter((p) => p === 'KPiR' || (p === 'JPK_FA' && braki.includes('JPK_FA')))).toEqual(braki);
    expect(JSON.stringify(await arkusz('Braki'))).not.toMatch(/[—–]/);
  });

  it('awaria bazy przy samym KPiR ponawia zadanie, a nie daje braku', async () => {
    dodajFirme(1);
    h.eksport.mockImplementation(async ({ includeExpenses }: { includeExpenses: boolean }) => {
      if (includeExpenses) throw new Error('expenses: canceling statement');
      return { issuer: { nip: '1', name: 'x' }, issuedInvoices: [], receivedInvoices: [], expenses: [] };
    });
    zlec([{ n: 1 }]);
    await expect(sklad()).rejects.toThrow('canceling statement');
    expect(klient(1).stan).toBe('czeka');
  });

  it('nieznany błąd jednego klienta: dwie próby ponawiają, a na ostatniej wypada tylko on', async () => {
    for (const n of [1, 2]) dodajFirme(n);
    h.eksport.mockImplementation(async ({ tenantId }: { tenantId: string }) => {
      if (tenantId === firma(1)) throw new Error('Linked invoice not found in organization');
      return { issuer: { nip: '1', name: 'x' }, issuedInvoices: [], receivedInvoices: [], expenses: [] };
    });
    zlec([{ n: 1 }, { n: 2 }]);
    for (let proba = 0; proba < PONOWIEN_PACZKI; proba++) await expect(sklad(undefined, proba)).rejects.toThrow('Linked invoice');
    await sklad(undefined, PONOWIEN_PACZKI);
    expect([klient(1).stan, klient(2).stan]).toEqual(['blad', 'gotowy']);
    expect(await arkusz('Braki')).toContainEqual(['Firma Testowa 1', '1234567891', 'cały folder klienta', klient(1).powod, 1]);
  });

  it('usunięte biuro: zadanie kończy się od razu, bez pliku', async () => {
    dodajFirme(1);
    zlec([{ n: 1 }]);
    paczka().biuro_id = null;
    await expect(sklad()).rejects.toThrow('nie istnieje');
    expect(h.zapisy).toEqual([]);
  });

  it('odmowa wydruku ma w treści numer faktury, a w „Brakach” trzy takie faktury to jeden wiersz', async () => {
    dodajFirme(1);
    for (const n of [2, 3]) db.tables.invoices!.push({ ...db.tables.invoices![0]!, id: `f1-${n}`, internal_number: `FV/1/${n}` });
    h.pdf.mockImplementation(async (id: string) => ({ success: false, code: 'PRINT_DATA_MISSING', error: `Faktura ${id} nie ma w FaktWay pełnych danych.`, powodOgolny: 'Faktura nie ma w FaktWay pełnych danych.' }));
    zlec([{ n: 1 }]);
    await sklad();
    expect((await arkusz('Braki')).filter((w) => w[2] === 'PDF')).toEqual([['Firma Testowa 1', '1234567891', 'PDF', 'Faktura nie ma w FaktWay pełnych danych.', 3]]);
    // Numery zostają w spisie klienta.
    for (const id of ['f1', 'f1-2', 'f1-3']) expect(spis()).toContain(`Faktura ${id} nie ma w FaktWay pełnych danych.`);
  });

  it('błąd z danych jednego klienta wyrzuca tylko jego, z powodem w obu arkuszach', async () => {
    for (const n of [1, 2]) dodajFirme(n);
    db.tables.expenses![0]!.issue_date = '2026-11-09';
    h.photo.mockImplementation(async (sciezka: string) => {
      if (sciezka.includes(firma(1))) throw new TypeError("Cannot read properties of null (reading 'x')");
      return { buffer: Buffer.from('JPEG'), mimeType: 'image/jpeg' };
    });
    zlec([{ n: 1 }, { n: 2 }]);
    await sklad();
    expect(foldery(zip())).toEqual(['Firma_Testowa_2_1234567892']);
    expect(klient(1)).toMatchObject({ stan: 'blad', plik: null });
    expect((await arkusz('Klienci'))[0]!.slice(0, 5)).toEqual(['Firma Testowa 1', '1234567891', 'nie', '', klient(1).powod]);
    expect(await arkusz('Braki')).toContainEqual(['Firma Testowa 1', '1234567891', 'cały folder klienta', klient(1).powod, 1]);
  });

  it('zdjęcie połączone z kosztem z KSeF jest oznaczone jako kopia i nie liczy się jako drugi dokument', async () => {
    dodajFirme(1);
    db.tables.expense_ksef_copies!.push({ id: 'kopia', tenant_id: firma(1), copy_expense_id: 'k1', ksef_expense_id: 'oryginal', status: 'linked' });
    db.tables.expenses!.push({ id: 'oryginal', tenant_id: firma(1), issue_date: '2026-11-08', document_number: 'FZ/1', source: 'ksef_inbox', ksef_invoice_id: 'fz1', gross_amount: 12.3 });
    dodajFirme(2);
    db.tables.expense_ksef_copies!.push({ id: 'kopia2', tenant_id: firma(2), copy_expense_id: 'k2', ksef_expense_id: 'z-pazdziernika', status: 'linked' });
    zlec([{ n: 1 }, { n: 2 }]);
    await sklad();
    expect(zip().get('Firma_Testowa_1_1234567891/koszty.csv')!.toString()).toContain('koszty/2026-11-09_PAR_1.jpg (kopia faktury z KSeF, nie drugi koszt)');
    expect(zip().get('Firma_Testowa_2_1234567892/koszty.csv')!.toString()).toContain('koszty/2026-11-09_PAR_2.jpg (kopia faktury z KSeF z innego miesiąca, nie drugi koszt)');
    expect([klient(1).dokumentow, klient(2).dokumentow]).toEqual([1, 1]);
  });

  it('nikt nie wszedł: zlecenie nieudane, bez pliku', async () => {
    dodajFirme(1);
    bezDostepu.add(firma(1));
    zlec([{ n: 1 }]);
    await sklad();
    expect(paczka()).toMatchObject({ stan: 'blad', pliki: [] });
    expect(h.zapisy).toEqual([]);
  });

  it('odebrany dostęp w trakcie: tej firmy nie ma w pliku, a zestawienie nie zdradza jej nazwy ani NIP', async () => {
    for (const n of [1, 2, 3]) dodajFirme(n);
    bezDostepu.add(firma(2)).add(firma(3));
    zlec([{ n: 1 }, { n: 2 }, { n: 3, powod: 'Miesiąc czeka na zatwierdzenie.' }]);
    await sklad();
    expect(foldery(zip())).toEqual(['Firma_Testowa_1_1234567891']);
    const wiersze = JSON.stringify([await arkusz('Klienci'), await arkusz('Braki')]);
    expect(wiersze).not.toMatch(/Testowa [23]|123456789[23]/);
    expect((await arkusz('Klienci')).map((w) => w[0])).toEqual(['Firma Testowa 1', 'Klient bez dostępu', 'Klient bez dostępu']);
    expect([klient(2).stan, klient(3).stan]).toEqual(['bez_dostepu', 'bez_dostepu']);
  });

  it('dwie firmy o tej samej nazwie i NIP mają osobne foldery', async () => {
    for (const n of [1, 2]) dodajFirme(n);
    for (const t of db.tables.tenants!) Object.assign(t, { name: 'Ta Sama', nip: '1234567890' });
    zlec([{ n: 1 }, { n: 2 }]);
    await sklad();
    expect(foldery(zip())).toEqual(['Ta_Sama_1234567890_1', 'Ta_Sama_1234567890_2']);
  });
});

describe('podział na pliki i ponowienie', () => {
  const DRUGI = KLUCZ.replace('.zip', '_2.zip');
  /** Zdjęcie waży 5000 bajtów, a z listami i spisem klient około 7000: w limicie mieszczą się dwaj, a trzeci już nie. */
  const LIMIT = 16_000;
  const duzeZdjecia = () => h.photo.mockImplementation(async () => ({ buffer: Buffer.alloc(5000, 7), mimeType: 'image/jpeg' }));
  const klienciPliku = (nr: number) => [1, 2, 3].filter((n) => klient(n).plik === nr);

  it('ponad limit: kolejny plik, klient nigdy nie jest podzielony, a ostatnie zestawienie zna wszystkich', async () => {
    for (const n of [1, 2, 3]) dodajFirme(n);
    duzeZdjecia();
    zlec([{ n: 1 }, { n: 2 }, { n: 3 }]);
    await sklad(LIMIT);
    const podzial = [klienciPliku(1), klienciPliku(2)];
    expect(paczka().pliki.map((p) => p.nr)).toEqual([1, 2]);
    expect(podzial).toEqual([[1, 2], [3]]);
    for (const [i, klucz] of [KLUCZ, DRUGI].entries()) {
      expect(foldery(zip(klucz))).toEqual(podzial[i]!.map((n) => `Firma_Testowa_${n}_123456789${n}`));
      for (const n of podzial[i]!) expect([...zip(klucz).keys()].filter((p) => p.startsWith(`Firma_Testowa_${n}_`))).toHaveLength(8);
    }
    expect((await arkusz('Klienci', DRUGI)).map((w) => w[2])).toEqual([1, 2, 3].map((n) => (podzial[1]!.includes(n) ? 'tak' : 'tak, w pliku nr 1')));
    expect((await arkusz('Klienci', KLUCZ)).at(-1)![2]).toBe('w następnym pliku');
  });

  it('klient większy niż cały plik wypada z powodem, także gdy był ostatni: dostaje go osobne zestawienie', async () => {
    for (const n of [1, 2]) dodajFirme(n);
    h.photo.mockImplementation(async (s: string) => ({ buffer: Buffer.alloc(s.includes(firma(2)) ? 50_000 : 10), mimeType: 'image/jpeg' }));
    zlec([{ n: 1 }, { n: 2 }]);
    await sklad(20_000);
    expect(klient(2)).toMatchObject({ stan: 'blad' });
    expect(klient(2).powod).toContain('150 MB');
    expect(foldery(zip(KLUCZ))).toEqual(['Firma_Testowa_1_1234567891']);
    expect([...zip(DRUGI).keys()]).toEqual(['zestawienie.xlsx']);
    expect((await arkusz('Klienci', DRUGI))[1]!.slice(0, 5)).toEqual(['Firma Testowa 2', '1234567892', 'nie', '', klient(2).powod]);
  });

  it('awaria przy ostatnim zestawieniu: ponowienie je dokańcza, więc klient, który wypadł ostatni, nie znika', async () => {
    for (const n of [1, 2]) dodajFirme(n);
    h.photo.mockImplementation(async (s: string) => ({ buffer: Buffer.alloc(s.includes(firma(2)) ? 50_000 : 10), mimeType: 'image/jpeg' }));
    zlec([{ n: 1 }, { n: 2 }]);
    const zapisz = h.upload.getMockImplementation()!;
    h.upload.mockImplementationOnce(zapisz).mockRejectedValueOnce(new Error('ServiceUnavailable'));
    await expect(sklad(20_000)).rejects.toThrow('ServiceUnavailable');
    await sklad(20_000);
    expect(paczka().stan).toBe('gotowa');
    expect(paczka().pliki.map((p) => p.rozmiar !== null)).toEqual([true, true]);
    expect((await arkusz('Klienci', DRUGI))[1]!.slice(0, 5)).toEqual(['Firma Testowa 2', '1234567892', 'nie', '', klient(2).powod]);
    // Następne ponowienie nie dokłada trzeciego pliku.
    Object.assign(paczka(), { stan: 'trwa', wygasa_o: null, zakonczono_o: null });
    await sklad(20_000);
    expect(paczka().pliki).toHaveLength(2);
  });

  it('klient, który wypadł po podziale, ma swoje zestawienie także wtedy, gdy za nim na liście stoi pominięty', async () => {
    for (const n of [1, 2, 3]) dodajFirme(n);
    h.photo.mockImplementation(async (s: string) => ({ buffer: Buffer.alloc(s.includes(firma(2)) ? 50_000 : 10), mimeType: 'image/jpeg' }));
    zlec([{ n: 1 }, { n: 2 }, { n: 3, powod: 'Miesiąc czeka na zatwierdzenie.' }]);
    await sklad(20_000);
    expect((await arkusz('Klienci'))[1]![2]).toBe('w następnym pliku');
    expect((await arkusz('Klienci', DRUGI)).map((w) => [w[2], w[4]])).toEqual([['tak, w pliku nr 1', ''], ['nie', klient(2).powod], ['nie', 'Miesiąc czeka na zatwierdzenie.']]);
    expect(await arkusz('Braki', DRUGI)).toContainEqual(['Firma Testowa 2', '1234567892', 'cały folder klienta', klient(2).powod, 1]);
    expect(paczka().pliki.map((p) => p.doLp)).toEqual([1, 3]);
  });

  it('dostęp odebrany po zapisie pierwszego pliku: firma stoi już w jego zestawieniu, więc jej stan zamyka pobranie', async () => {
    for (const n of [1, 2, 3]) dodajFirme(n);
    duzeZdjecia();
    zlec([{ n: 1 }, { n: 2 }, { n: 3 }]);
    const zapisz = h.upload.getMockImplementation()!;
    h.upload.mockImplementationOnce(async (...a: unknown[]) => { await zapisz(...a); bezDostepu.add(firma(3)); });
    await sklad(8_000);
    expect((await arkusz('Klienci'))[2]!.slice(0, 3)).toEqual(['Firma Testowa 3', '1234567893', 'w następnym pliku']);
    // `biuro_pobierz_paczke` (00298) pomija tylko `bez_dostepu`; przy każdym innym stanie firma bez dostępu daje odmowę.
    expect(klient(3).stan).toBe('blad');
    expect(JSON.stringify(await arkusz('Klienci', DRUGI))).not.toMatch(/Testowa 3|1234567893/);
  });

  it.each([
    ['magazyn zdjęć', () => h.photo.mockRejectedValueOnce(Object.assign(new Error('SlowDown'), { name: 'SlowDown' }))],
    ['zerwane połączenie', () => h.photo.mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNRESET') }))],
    ['zapis gotowego pliku', () => h.upload.mockRejectedValueOnce(new Error('ServiceUnavailable'))],
    ['baza', () => db.failures.add('invoices:select')],
  ])('awaria (%s) ponawia zadanie, a ponowienie daje jeden plik pod tym samym kluczem', async (_opis, zepsuj) => {
    for (const n of [1, 2]) dodajFirme(n);
    zlec([{ n: 1 }, { n: 2 }]);
    zepsuj();
    await expect(sklad()).rejects.toThrow();
    expect(paczka().stan).toBe('trwa');
    expect([klient(1).stan, klient(2).stan]).not.toContain('blad');
    db.failures.clear();
    await sklad();
    expect([...h.magazyn.keys()]).toEqual([KLUCZ]);
    expect(foldery(zip())).toHaveLength(2);
    expect(paczka().pliki).toHaveLength(1);
  });

  it('awaria po zapisie pierwszego pliku: ten sam podział, a skończony plik nie powstaje drugi raz', async () => {
    for (const n of [1, 2, 3]) dodajFirme(n);
    duzeZdjecia();
    zlec([{ n: 1 }, { n: 2 }, { n: 3 }]);
    await sklad(LIMIT);
    const wzor = paczka().pliki.map((p) => p.klucz);
    const podzial = [1, 2, 3].map((n) => klient(n).plik);

    db.tables.biuro_paczki = [];
    db.tables.biuro_paczki_klienci = [];
    h.zapisy = [];
    zlec([{ n: 1 }, { n: 2 }, { n: 3 }]);
    h.upload.mockImplementationOnce(async (klucz: string, _id: string, tresc: Buffer) => { h.zapisy.push(klucz); h.magazyn.set(klucz, tresc); });
    h.upload.mockRejectedValueOnce(new Error('ServiceUnavailable'));
    await expect(sklad(LIMIT)).rejects.toThrow('ServiceUnavailable');
    await sklad(LIMIT);
    expect(h.zapisy).toEqual(wzor);
    expect([1, 2, 3].map((n) => klient(n).plik)).toEqual(podzial);
  });

  it('skończone zlecenie nie składa się drugi raz, a wyczerpane próby zamykają tylko trwające', async () => {
    dodajFirme(1);
    zlec([{ n: 1 }]);
    await sklad();
    await sklad();
    expect(h.zapisy).toEqual([KLUCZ]);
    await onBiuroMonthPackageExhausted(new Error('x'), { paczkaId: PACZKA });
    expect(paczka().stan).toBe('gotowa');
    Object.assign(paczka(), { stan: 'trwa', wygasa_o: null });
    await onBiuroMonthPackageExhausted(new Error('x'), { paczkaId: PACZKA });
    expect(paczka()).toMatchObject({ stan: 'blad', blad: expect.stringContaining('Zleć ją ponownie') });
  });

  it('zlecenie zamknięte w trakcie zapisu: plik znika od razu i nic nie wraca do gotowych', async () => {
    dodajFirme(1);
    zlec([{ n: 1 }]);
    h.upload.mockImplementationOnce(async () => { Object.assign(paczka(), { stan: 'blad', blad: 'x' }); });
    await expect(sklad()).rejects.toThrow('zmieniło stan');
    expect(h.usun).toHaveBeenCalledWith(KLUCZ, PACZKA);
    expect(paczka().stan).toBe('blad');

    // Drugi worker zdążył skończyć tę samą paczkę: jej pliku nie wolno usunąć.
    h.usun.mockClear();
    Object.assign(paczka(), { stan: 'trwa', blad: null, pliki: [] });
    Object.assign(klient(1), { stan: 'czeka', plik: null, powod: null });
    h.upload.mockImplementationOnce(async () => { Object.assign(paczka(), { stan: 'gotowa' }); });
    await expect(sklad()).rejects.toThrow('zmieniło stan');
    expect(h.usun).not.toHaveBeenCalled();
  });
});
