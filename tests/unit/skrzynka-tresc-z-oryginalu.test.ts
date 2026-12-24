import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

import { memoryClient, type Row } from './helpers/baza-w-pamieci';
import { korygowana, plikFa3, type PlikFa3 } from './helpers/fa3-plik';

/**
 * Z-090: dane z oryginału KSeF (dzień dostawy, stawki, metoda kasowa, poprawiane faktury) przy fakturze ze
 * skrzynki i przy korekcie z importu historii. Atrapy: KSeF, magazyn plików i baza w pamięci; parser jest prawdziwy.
 */
const m = vi.hoisted(() => ({
  client: null as unknown,
  pliki: new Map<string, string | Error>(),
  pobrania: [] as string[],
  zKsef: vi.fn(),
  komunikat: vi.fn(),
  wyjatek: vi.fn(),
  czekajace: vi.fn(async () => ({ rows: [] })),
}));
vi.mock('@sentry/nextjs', () => ({ captureMessage: m.komunikat, captureException: m.wyjatek }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/ksef/history-fetcher', () => ({ fetchInvoiceXmlBytes: m.zKsef }));
vi.mock('@/lib/storage/xml-documents', () => ({ recordXmlDocument: vi.fn(async () => undefined) }));
vi.mock('@/lib/jobs/boss', () => ({ startBoss: async () => ({ getDb: () => ({ executeSql: m.czekajace }) }) }));
vi.mock('@/lib/storage/r2', () => ({
  uploadToR2IfAbsent: vi.fn(async () => true),
  downloadFromR2: vi.fn(async (klucz: string) => {
    m.pobrania.push(klucz);
    const plik = m.pliki.get(klucz) ?? Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
    if (plik instanceof Error) throw plik;
    return Buffer.from(plik, 'utf8');
  }),
}));

import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { mapParsedKindToFaVatType } from '@/lib/import/imported-invoice-row';
import { runInboxBackfill } from '@/lib/jobs/runners/inbox-backfill';
import { CONTENT_BACKFILL_GIVE_UP_MS, CONTENT_BACKFILL_MAX_ATTEMPTS } from '@/lib/ksef/inbox-content';
import { archiveInboxInvoiceXml } from '@/lib/ksef/inbox-xml';
import { loadInvoiceForPdf } from '@/lib/pdf/invoice-data';

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const nr = (n: number, dzien = '20270130') => `5252241585-${dzien}-010000${String(n).padStart(6, '0')}-AB`;
const sciezka = (n: number) => `${T}/ksef-import/${nr(n)}.xml`;

/** Wiersz taki, jaki zapisuje odbiór skrzynki (`inbox-polling.ts`), po domknięciu kosztu. */
const zeSkrzynki = (n: number, o: Row = {}): Row => ({
  id: `inv-${String(n).padStart(3, '0')}`, tenant_id: T, direction: 'incoming', origin: 'ksef_inbox', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: nr(n),
  internal_number: `Z/${n}`, invoice_kind: 'regular', invoice_type: 'VAT', issue_date: '2027-01-30', sale_date: null, net_total: 1000, vat_total: 230, gross_total: 1230,
  currency: 'PLN', parent_invoice_id: null, xml_storage_path: sciezka(n), created_at: `2027-01-30T10:00:${String(n % 60).padStart(2, '0')}Z`, updated_at: '2027-01-30T10:00:00Z',
  fa3_data: { _source: 'inbox-metadata', _pendingFullFetch: false, invoiceType: 'Vat', seller: { nip: '5252241585', name: 'Dostawca testowy' } }, ...o,
});
/** Korekta sprzedaży z importu historii sprzed Z-090: treść jest, poprawianych faktur brak. */
const zHistorii = (n: number, o: Row = {}): Row => zeSkrzynki(n, {
  direction: 'outgoing', origin: 'ksef_import', invoice_type: 'KOR',
  fa3_data: { import: { source: 'ksef_history' }, parsed: { invoiceTypeCode: 'KOR', lines: [{ position: 1, vatRate: '23' }], totals: { netTotal: 1000 } }, annotations: { cashMethod: 2 } }, ...o,
});

let faktury: Row[];
const fa3 = (n: number) => faktury.find((f) => f.id === `inv-${String(n).padStart(3, '0')}`)!.fa3_data as Record<string, unknown> & { parsed?: Record<string, unknown> };
const bezTresci = () => faktury.map(({ fa3_data: _tresc, ...reszta }) => ({ ...reszta }));
const plik = (n: number, o: PlikFa3 | Error | string = {}) => m.pliki.set(sciezka(n), o instanceof Error || typeof o === 'string' ? o : plikFa3(o));

const sendEvent = vi.fn(async () => undefined);
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const przebieg = () => runInboxBackfill({
  attempt: 0, logger, step: { run: async (_n: string, fn: () => unknown) => fn(), sleep: vi.fn(), sendEvent, scheduleAfter: vi.fn() },
} as unknown as JobContext);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('KSEF_ENV', 'test');
  m.pliki.clear();
  m.pobrania.length = 0;
  faktury = [];
  m.client = memoryClient({ get invoices() { return faktury; }, tenants: [] } as never);
});

afterEach(() => { vi.useRealTimers(); });

describe('zapis oryginału faktury otrzymanej', () => {
  const odbierz = async (o: PlikFa3) => {
    faktury = [zeSkrzynki(1, { xml_storage_path: null, fa3_data: { ...zeSkrzynki(1).fa3_data as Row, _pendingFullFetch: true, _backfillAttempts: 1 } })];
    m.zKsef.mockResolvedValue(Buffer.from(plikFa3(o), 'utf8'));
    await expect(archiveInboxInvoiceXml({ tenantId: T, invoiceId: 'inv-001', environment: 'test' })).resolves.toEqual({ archived: true });
    return fa3(1);
  };

  it('dostawa 29.01.2027, stawka 23 % i P_16 = 1 trafiają do fa3_data, a kwoty, daty i status się nie zmieniają', async () => {
    const przed = zeSkrzynki(1);
    const dane = await odbierz({ dostawa: '<P_6>2027-01-29</P_6>', metodaKasowa: 1 });
    expect(dane).toMatchObject({
      saleDates: { day: '2027-01-29' }, annotations: { cashMethod: 1 },
      parsed: { invoiceTypeCode: 'VAT', lines: [{ position: 1, vatRate: '23' }], seller: { countryCode: 'PL' }, buyer: { countryCode: 'PL' } },
    });
    // Metadane skrzynki i znaczniki kosztu zostają, a w kolumnach zmienia się tylko ścieżka pliku.
    expect(dane).toMatchObject({ _source: 'inbox-metadata', _pendingFullFetch: true, _backfillAttempts: 1, invoiceType: 'Vat', seller: { name: 'Dostawca testowy' } });
    const { fa3_data: _przed, ...kolumny } = przed;
    expect(bezTresci()).toEqual([kolumny]);
  });

  it.each<[string, PlikFa3, unknown]>([
    ['pozycje z różnymi dniami', { pozycje: [{ stawka: '23', dzien: '2027-01-28' }, { stawka: '23', dzien: '2027-01-29' }] }, { unclear: true, lines: [{ ordinal: 1, date: '2027-01-28' }, { ordinal: 2, date: '2027-01-29' }] }],
    ['dzień wspólny i inny dzień pozycji', { dostawa: '<P_6>2027-01-29</P_6>', pozycje: [{ stawka: '23', dzien: '2027-01-28' }] }, { unclear: true, lines: [{ ordinal: 1, date: '2027-01-28' }] }],
    ['okres zamiast dnia', { dostawa: '<OkresFa><P_6_Od>2027-01-01</P_6_Od><P_6_Do>2027-01-31</P_6_Do></OkresFa>' }, { unclear: true, period: { from: '2027-01-01', to: '2027-01-31' } }],
    ['nieczytelna data', { dostawa: '<P_6>2027-13-45</P_6>' }, { unclear: true }],
    ['ten sam dzień w każdej pozycji', { pozycje: [{ stawka: '23', dzien: '2027-01-29' }, { stawka: '8', dzien: '2027-01-29' }] }, { day: '2027-01-29', lines: [{ ordinal: 1, date: '2027-01-29' }, { ordinal: 2, date: '2027-01-29' }] }],
    ['bez dnia dostawy', {}, undefined],
  ])('dzień dostawy: %s', async (_opis, o, saleDates) => {
    expect((await odbierz(o)).saleDates).toEqual(saleDates);
  });

  it('marża i faktura w euro: treść jest, kwot program nie rusza', async () => {
    expect(await odbierz({ marza: '<P_PMarzy>1</P_PMarzy><P_PMarzy_3_1>1</P_PMarzy_3_1>', waluta: 'EUR' })).toMatchObject({ annotations: { marginScheme: 'P_PMarzy_3_1' }, parsed: { invoiceTypeCode: 'VAT' } });
    expect(faktury[0]).toMatchObject({ net_total: 1000, vat_total: 230, gross_total: 1230 });
  });

  it('PDF faktury otrzymanej ma adnotacje tylko z oryginału: bez treści nie ma żadnej', async () => {
    const adnotacje = async () => (await loadInvoiceForPdf('inv-001', T))?.invoice.annotations;
    faktury = [zeSkrzynki(1)];
    expect(await adnotacje()).toBeUndefined();
    await odbierz({ metodaKasowa: 1 });
    expect(await adnotacje()).toEqual({ cashMethod: 1 });
    await odbierz({ metodaKasowa: 2 });
    expect(await adnotacje()).toBeUndefined();
  });

  it('PDF i eksport faktur otrzymanych mają po zapisie treści te same pozycje i kwoty co przed nim', async () => {
    const pozycje = [{ id: 'poz-1', invoice_id: 'inv-001', ordinal: 1, name: 'Towar', unit: 'szt.', quantity: 1, unit_price_net: 1000, net_amount: 1000, vat_rate: '23', vat_amount: 230, gross_amount: 1230 }];
    m.client = memoryClient({ get invoices() { return faktury; }, tenants: [{ id: T, nip: '1234567890', name: 'Firma', address_json: null }], invoice_line_items: pozycje } as never);
    const odczyty = async () => {
      const pdf = (await loadInvoiceForPdf('inv-001', T))!.invoice;
      const eksport = await fetchInvoicesForExport({ tenantId: T, direction: 'received', periodStart: '2027-01-01', periodEnd: '2027-01-31', includeCorrections: true, includeExpenses: false });
      expect(eksport.receivedInvoices).toHaveLength(1);
      return { pdf: { ...pdf, annotations: null }, eksport: eksport.receivedInvoices.map((f) => ({ ...f, annotations: null })) };
    };
    faktury = [zeSkrzynki(1)];
    const przed = await odczyty();
    await odbierz({ dostawa: '<P_6>2027-01-29</P_6>', metodaKasowa: 1 });
    expect(await odczyty()).toEqual(przed);
  });

  it('kto czyta fa3_data.parsed: poza porównaniem z JPK_V7M tylko dzień zapłaty i rodzaj, których kształt skrzynki nie udaje', () => {
    const pliki = (katalog: string): string[] => readdirSync(katalog).flatMap((nazwa) => {
      const sciezka = join(katalog, nazwa);
      if (statSync(sciezka).isDirectory()) return pliki(sciezka);
      return /\.(ts|tsx|sql)$/.test(nazwa) ? [sciezka] : [];
    });
    const pola = new Map<string, Set<string>>();
    for (const sciezka of ['lib', 'app', 'components', 'supabase/migrations'].flatMap(pliki)) {
      const tekst = readFileSync(sciezka, 'utf8').replace(/^\s*(\*|\/\/|--).*$/gm, '');
      for (const [, pole] of tekst.matchAll(/->\s*'?parsed'?\s*->>?\s*'?(\w+)/g)) pola.set(sciezka, (pola.get(sciezka) ?? new Set()).add(pole));
      // Odczyt w kodzie, nie w zapytaniu: `(fa3Data as { parsed?: unknown }).parsed`, `dane?.parsed`, `fa3.parsed`.
      if (/\{ parsed\?: unknown \}|\b(fa3|dane|fa3Data)\??\.parsed\b/.test(tekst)) pola.set(sciezka, (pola.get(sciezka) ?? new Set()).add('(w kodzie)'));
    }
    const porownanie = ['lib/biuro/kontrola-jpk-dane.ts', 'lib/biuro/korygowane-faktury.ts', 'lib/ksef/inbox-content.ts'];
    for (const plikZ of porownanie) expect(pola.has(plikZ)).toBe(true);
    const inne = [...pola].filter(([sciezka]) => !porownanie.includes(sciezka));
    expect([...new Set(inne.flatMap(([, p]) => [...p]))].sort()).toEqual(['(w kodzie)', 'invoiceTypeCode', 'paidDate']);
    // Szczegóły faktury czytają w kodzie sam dzień zapłaty (`fa3PaidDate`).
    expect(inne.filter(([, p]) => p.has('(w kodzie)')).map(([sciezka]) => sciezka)).toEqual(['app/(dashboard)/invoices/[id]/page.tsx']);
  });

  it('korekta otrzymana ma wszystkie poprawiane faktury', async () => {
    const dane = await odbierz({ rodzaj: 'KOR', korygowane: korygowana('2026-12-10', 'Z/7', nr(7, '20261210')) + korygowana('2025-12-11', 'Z/8', null) });
    expect(dane.parsed).toMatchObject({
      invoiceTypeCode: 'KOR',
      correctedInvoices: [{ number: 'Z/7', issueDate: '2026-12-10', ksefNumber: nr(7, '20261210') }, { number: 'Z/8', issueDate: '2025-12-11', withoutKsefNumber: true }],
    });
  });

  it('błąd zapisu treści nie cofa zapisanego oryginału: fakturę dobierze zadanie uzupełniające', async () => {
    m.zKsef.mockResolvedValue(Buffer.from(plikFa3(), 'utf8'));
    faktury = [zeSkrzynki(1, { xml_storage_path: null })];
    const prawdziwa = m.client as ReturnType<typeof memoryClient>;
    m.client = {
      from: (t: string) => {
        const q = prawdziwa.from(t);
        const { update } = q;
        q.update = (p: Row) => { if ('fa3_data' in p) throw new Error('baza niedostępna'); return update(p); };
        return q;
      },
    };
    await expect(archiveInboxInvoiceXml({ tenantId: T, invoiceId: 'inv-001', environment: 'test' })).resolves.toEqual({ archived: true });
    expect(m.wyjatek).toHaveBeenCalledOnce();
    expect(faktury[0].xml_storage_path).toBe(sciezka(1));
    m.client = prawdziwa;
    plik(1);
    await przebieg();
    expect(fa3(1).parsed).toBeDefined();
  });
});

describe('inbox-backfill: wcześniejsze faktury z plików w magazynie', () => {
  it('uzupełnia fakturę ze skrzynki, korektę ze skrzynki i korektę z historii; drugi przebieg niczego nie zmienia i nie pyta KSeF', async () => {
    faktury = [zeSkrzynki(1), zeSkrzynki(2), zHistorii(3), zHistorii(4, { direction: 'incoming' })];
    plik(1, { dostawa: '<P_6>2027-01-29</P_6>' });
    plik(2, { rodzaj: 'KOR', korygowane: korygowana('2026-12-10', 'Z/7', nr(7, '20261210')) });
    plik(3, { rodzaj: 'KOR', korygowane: korygowana('2026-12-10', 'S/1', nr(8, '20261210')) + korygowana('2026-12-11', 'S/2', null) });
    plik(4, { rodzaj: 'KOR', korygowane: korygowana('2026-12-10', 'Z/9', nr(9, '20261210')) });
    const kolumny = bezTresci();
    const wczesniej = structuredClone(fa3(3));

    await przebieg();
    expect(fa3(1)).toMatchObject({ saleDates: { day: '2027-01-29' }, parsed: { invoiceTypeCode: 'VAT' } });
    expect(fa3(2).parsed).toMatchObject({ correctedInvoices: [{ ksefNumber: nr(7, '20261210') }] });
    // Przy fakturze z importu dochodzi tylko lista: pozycje i adnotacje, z których powstaje JPK, zostają.
    const { _ksefContent, ...trzecia } = fa3(3);
    expect(_ksefContent).toBe('ok');
    expect(trzecia).toEqual({ ...wczesniej, parsed: { ...wczesniej.parsed, correctedInvoices: [{ number: 'S/1', issueDate: '2026-12-10', ksefNumber: nr(8, '20261210') }, { number: 'S/2', issueDate: '2026-12-11', withoutKsefNumber: true }] } });
    expect(fa3(4).parsed).toMatchObject({ correctedInvoices: [{ number: 'Z/9' }] });
    expect(bezTresci()).toEqual(kolumny);

    const poPierwszym = structuredClone(faktury);
    m.pobrania.length = 0;
    await przebieg();
    expect(faktury).toEqual(poPierwszym);
    expect(m.pobrania).toEqual([]);
    expect(m.zKsef).not.toHaveBeenCalled();
    expect(sendEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['nie XML', 'to nie jest plik XML'],
    ['ucięty w połowie', plikFa3({ dostawa: '<P_6>2027-01-29</P_6>' }).slice(0, 900)],
    ['inny dokument', '<?xml version="1.0"?><Inny><Fa/></Inny>'],
  ])('uszkodzony plik (%s) nie zatrzymuje pozostałych i nie wraca', async (_opis, tekst) => {
    faktury = [zeSkrzynki(1), zeSkrzynki(2)];
    plik(1, tekst);
    plik(2);
    await przebieg();
    expect(fa3(1)).toMatchObject({ _source: 'inbox-metadata', _ksefContent: 'unreadable' });
    expect(fa3(1)).not.toHaveProperty('parsed');
    expect(fa3(1)).not.toHaveProperty('annotations');
    expect(fa3(2).parsed).toBeDefined();
    expect(m.komunikat).toHaveBeenCalledOnce();
    m.pobrania.length = 0;
    await przebieg();
    expect(m.pobrania).toEqual([]);
  });

  /** Przebiegi co 15 minut od podanej chwili, tak jak w cronie. */
  const START = Date.parse('2027-02-01T00:00:00Z');
  const KWADRANS = 15 * 60 * 1000;
  const przebiegOChwili = async (ms: number) => { vi.setSystemTime(START + ms); await przebieg(); };
  const bledy: [string, Error | null][] = [['pliku nie ma', null], ['stała odmowa dostępu', Object.assign(new Error('Access Denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })]];

  it.each(bledy)('trzy pliki nie do pobrania na początku kolejki (%s) nie zatrzymują pozostałych i nie wracają bez końca', async (_opis, blad) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    faktury = [...[1, 2, 3, 4, 5].map((n) => zeSkrzynki(n)), zHistorii(6)];
    if (blad) for (const n of [1, 2, 3]) plik(n, blad);
    for (const n of [4, 5]) plik(n);
    plik(6, { rodzaj: 'KOR', korygowane: korygowana('2026-12-10', 'S/1', nr(8, '20261210')) });
    await przebiegOChwili(0);
    // Korekty z importu mają własną listę, więc złe pliki ze skrzynki nie wstrzymują ich ani razu.
    expect(fa3(6)).toMatchObject({ _ksefContent: 'ok' });
    await przebiegOChwili(KWADRANS);
    for (const n of [4, 5]) expect(fa3(n)).toMatchObject({ _ksefContent: 'ok' });

    await przebiegOChwili(CONTENT_BACKFILL_GIVE_UP_MS - 1);
    for (let i = 0; i < CONTENT_BACKFILL_MAX_ATTEMPTS; i += 1) await przebiegOChwili(CONTENT_BACKFILL_GIVE_UP_MS + i * KWADRANS);
    for (const n of [1, 2, 3]) expect(fa3(n)).toMatchObject({ _source: 'inbox-metadata', _ksefContent: 'gave-up' });
    expect(m.komunikat).toHaveBeenCalledWith(expect.stringContaining('nie udało się pobrać'), expect.anything());
    m.pobrania.length = 0;
    await przebiegOChwili(2 * CONTENT_BACKFILL_GIVE_UP_MS);
    expect(m.pobrania).toEqual([]);
  });

  it('awaria magazynu przez dobę: trzy pobrania na przebieg, a po awarii każda faktura dostaje treść', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    faktury = Array.from({ length: 10 }, (_, i) => zeSkrzynki(i + 1));
    for (let n = 1; n <= 10; n += 1) plik(n, new Error('connect ECONNREFUSED'));
    for (let i = 0; i < 96; i += 1) await przebiegOChwili(i * KWADRANS);
    expect(m.pobrania).toHaveLength(3 * 96);
    expect(new Set(m.pobrania).size).toBe(10);
    expect(m.komunikat).not.toHaveBeenCalled();
    for (let n = 1; n <= 10; n += 1) plik(n);
    await przebiegOChwili(96 * KWADRANS);
    expect(faktury.map((f) => (f.fa3_data as Row)._ksefContent)).toEqual(Array(10).fill('ok'));
  });

  it('zapis w trakcie odczytu wygrywa: treść nie nadpisuje nowszego stanu faktury', async () => {
    faktury = [zeSkrzynki(1)];
    plik(1);
    const prawdziwa = m.client as ReturnType<typeof memoryClient>;
    let raz = true;
    m.client = {
      from: (t: string) => {
        const q = prawdziwa.from(t);
        const { update } = q;
        q.update = (p: Row) => {
          if (raz && 'fa3_data' in p) { raz = false; Object.assign(faktury[0], { fa3_data: { nowsze: true }, updated_at: '2027-01-30T11:00:00Z' }); }
          return update(p);
        };
        return q;
      },
    };
    await przebieg();
    expect(fa3(1)).toEqual({ nowsze: true });
    await przebieg();
    expect(fa3(1)).toMatchObject({ nowsze: true, parsed: { invoiceTypeCode: 'VAT' } });
  });

  it.each(['KOR', 'KOR_ZAL', 'KOR_ROZ'])('wcześniejsza korekta z importu z rodzajem %s też dostaje listę', async (rodzaj) => {
    const o: PlikFa3 = { rodzaj, korygowane: korygowana('2026-12-10', 'S/1', nr(8, '20261210')) };
    faktury = [zHistorii(1, { invoice_type: mapParsedKindToFaVatType(parseFa3Xml(plikFa3(o)).invoiceType) })];
    plik(1, o);
    await przebieg();
    expect(fa3(1).parsed).toMatchObject({ correctedInvoices: [{ number: 'S/1' }] });
  });

  it('treść, której baza stale nie przyjmuje, idzie na koniec kolejki i nie zatrzymuje pozostałych', async () => {
    faktury = [zeSkrzynki(1), zeSkrzynki(2)];
    plik(1);
    plik(2);
    const prawdziwa = m.client as ReturnType<typeof memoryClient>;
    m.client = {
      from: (t: string) => {
        const q = prawdziwa.from(t);
        const { eq, update } = q;
        let tresc = false;
        q.update = (p: Row) => { tresc = 'parsed' in (p.fa3_data as Row); return update(p); };
        q.eq = (k: string, v: unknown) => { if (tresc && v === 'inv-001') throw new Error('baza odmówiła'); return eq(k, v); };
        return q;
      },
    };
    await przebieg();
    expect(fa3(1)).toMatchObject({ _ksefContentTry: { count: 1 } });
    expect(fa3(1)).not.toHaveProperty('parsed');
    expect(fa3(2)).toMatchObject({ _ksefContent: 'ok' });
    m.pobrania.length = 0;
    faktury.push(zeSkrzynki(3));
    plik(3);
    await przebieg();
    expect(m.pobrania).toEqual([sciezka(3), sciezka(1)]);
  });

  it('nie rusza faktur z FaktWay, zwykłych z importu, bez pliku, z innego środowiska i nieprzyjętych', async () => {
    faktury = [
      zeSkrzynki(1, { origin: 'app', direction: 'outgoing' }), zHistorii(2, { invoice_type: 'VAT' }), zeSkrzynki(3, { xml_storage_path: null }),
      zeSkrzynki(4, { ksef_environment: 'production' }), zeSkrzynki(5, { ksef_status: 'draft' }),
    ];
    for (let n = 1; n <= 5; n += 1) plik(n);
    const przed = structuredClone(faktury);
    await przebieg();
    expect(faktury).toEqual(przed);
    expect(m.pobrania).toEqual([]);
  });

  it('błąd uzupełniania treści nie wywraca kategoryzacji kosztów', async () => {
    faktury = [zeSkrzynki(1, { created_at: '2026-01-01T00:00:00Z', xml_storage_path: null, fa3_data: { _pendingFullFetch: true } })];
    const prawdziwa = m.client as ReturnType<typeof memoryClient>;
    m.client = {
      from: (t: string) => {
        const q = prawdziwa.from(t);
        q.is = () => { throw new Error('baza niedostępna'); };
        return q;
      },
    };
    await expect(przebieg()).resolves.toMatchObject({ emitted: 1 });
    expect(m.wyjatek).toHaveBeenCalledOnce();
  });
});
