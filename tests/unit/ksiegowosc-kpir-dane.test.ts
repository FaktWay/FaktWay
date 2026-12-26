import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';

import { memoryClient } from './helpers/baza-w-pamieci';

/**
 * Odczyt KPiR (plan księgowości JDG, K7): komunikat zależy od przyczyny.
 * Koszt z KSeF w walucie bez przeglądu kursu odsyła do Kosztów, a błąd
 * zapytania o waluty to zwykły błąd odczytu z ponowieniem. Wersje profilu
 * podane przez wołającego nie są czytane drugi raz. Atrapy dla bazy, faktur,
 * wpisów i środowiska KSeF; strażnik walut jest prawdziwy.
 */

const SKALA: WersjaProfilu = {
  id: 'p1',
  validFrom: '2026-01-01',
  forma: 'skala',
  stawkaDomyslna: null,
  zusEtap: 'pelny',
  zusOd: null,
  chorobowe: false,
  nrsZus: null,
  najem: false,
};

const mocks = vi.hoisted(() => ({
  waluty: { data: [] as unknown[] | null, error: null as unknown },
  odczytyProfilu: 0,
  zaplacone: [] as unknown[],
  bladZaplat: null as { code: string; message: string } | null,
  koszty: null as unknown[] | null,
}));

vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajFakturyRoku: async () => ({ ok: true, faktury: [], kursy: new Map() }),
}));
vi.mock('@/lib/ksiegowosc/wpisy-reczne', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/wpisy-reczne')>()),
  czytajWpisyKpir: async () => [],
}));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async () => {
    mocks.odczytyProfilu += 1;
    return [SKALA];
  },
}));
vi.mock('@/lib/ksef/claim-environment', () => ({ requireConfiguredKsefEnvironment: () => 'test' }));
vi.mock('@/lib/expenses/ksef-environment', () => ({
  filterExpensesForKsefEnvironment: async (_c: unknown, _t: string, _e: string, wiersze: unknown[]) => wiersze,
}));
vi.mock('@/lib/exports/data-fetcher', async (orig) => ({
  ...(await orig<typeof import('@/lib/exports/data-fetcher')>()),
  attachKsefNumbers: async () => undefined,
}));

const { czytajKpir, KOMUNIKAT_WALUTA_KOSZTU } = await import('@/lib/ksiegowosc/kpir-dane');
const { KOMUNIKAT_ODCZYT } = await import('@/lib/ksiegowosc/ewidencja-dane');

const KOSZT_KSEF = {
  id: 'k1',
  source: 'ksef_inbox',
  ksef_invoice_id: 'f-ksef-1',
  issue_date: '2026-03-12',
  document_number: 'FZ/1',
  document_type: 'invoice',
  seller_name: 'Dostawca',
  seller_nip: '5260001246',
  seller_address: 'Kraków',
  net_amount: 300,
  vat_amount: 69,
  gross_amount: 369,
  vat_deductible_amount: 69,
  kpir_column: 'col_13',
  category_label: 'Usługi',
  is_reviewed: false,
  ocr_extracted_data: null,
};

function lancuch(wynik: () => unknown) {
  const l: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'gt', 'gte', 'lte', 'order', 'in']) l[m] = () => l;
  // Strona: `range` (OFFSET) albo `limit` (po kluczu, QRY-07); jedna strona danych.
  l.range = async () => wynik();
  l.limit = async () => wynik();
  l.then = (ok: (v: unknown) => unknown, blad: (e: unknown) => unknown) => Promise.resolve(wynik()).then(ok, blad);
  return l;
}

const client = {
  from: (tabela: string) => {
    if (tabela === 'expenses') {
      const koszty = mocks.koszty ?? [KOSZT_KSEF];
      return lancuch(() => ({ data: koszty, count: koszty.length, error: null }));
    }
    if (tabela === 'invoices') return lancuch(() => mocks.waluty);
    if (tabela === 'tax_settlements') return lancuch(() => ({ data: mocks.bladZaplat ? null : mocks.zaplacone, count: mocks.zaplacone.length, error: mocks.bladZaplat }));
    // Spisy z natury (K7.4) mają własny test odczytu; tu żadnych.
    if (tabela === 'ledger_inventory_counts') return lancuch(() => ({ data: [], count: 0, error: null }));
    if (tabela === 'pojazdy_z_ue') return lancuch(() => ({ data: [], error: null }));
    throw new Error(tabela);
  },
} as unknown as import('@supabase/supabase-js').SupabaseClient;

beforeEach(() => {
  mocks.waluty = { data: [], error: null };
  mocks.odczytyProfilu = 0;
  mocks.zaplacone = [];
  mocks.bladZaplat = null;
  mocks.koszty = null;
});

describe('odczyt KPiR', () => {
  it('błąd zapytania o waluty faktur KSeF to błąd odczytu, a nie koszt czekający na przegląd kursu', async () => {
    mocks.waluty = { data: null, error: { message: 'boom' } };
    expect(await czytajKpir(client, 'firma-1', 2026)).toEqual({ ok: false, komunikat: KOMUNIKAT_ODCZYT });
  });

  it('koszt z KSeF w EUR bez przeglądu kursu: komunikat z odesłaniem do Kosztów', async () => {
    mocks.waluty = { data: [{ id: 'f-ksef-1', currency: 'EUR' }], error: null };
    expect(await czytajKpir(client, 'firma-1', 2026)).toEqual({ ok: false, komunikat: KOMUNIKAT_WALUTA_KOSZTU });
  });

  it('FZ-042: koszt ze zdjęcia w walucie bez potwierdzonych złotych zatrzymuje księgę z numerem i wyjściem', async () => {
    mocks.koszty = [{ ...KOSZT_KSEF, source: 'ocr_photo', ksef_invoice_id: null, ocr_extracted_data: { currency: 'EUR' } }];
    const wynik = await czytajKpir(client, 'firma-1', 2026, { wersje: [SKALA] });
    expect(wynik).toEqual({ ok: false, komunikat: expect.stringContaining('FZ/1 z 12.03.2026 (kwoty w EUR)') });
  });

  it('wersje profilu od wołającego nie są czytane drugi raz', async () => {
    mocks.waluty = { data: [{ id: 'f-ksef-1', currency: 'PLN' }], error: null };
    const wynik = await czytajKpir(client, 'firma-1', 2026, { wersje: [SKALA] });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.kpir.wiersze.map((w) => [w.dowod, w.kwoty.k13])).toEqual([['FZ/1', 30_000]]);
    expect(mocks.odczytyProfilu).toBe(0);
  });

  it('Fundusz Pracy (K7.3): zapłacone składki społeczne dają wiersz kolumny 13 w dniu zapłaty; przed 00168 bez wierszy, nie awaria', async () => {
    mocks.waluty = { data: [{ id: 'f-ksef-1', currency: 'PLN' }], error: null };
    mocks.zaplacone = [{ id: 'r1', okres: '2026-02-01', wersja: 1, kwota_gr: 192_676, zaplacone_o: '2026-03-10', spoleczne_bez_fp: 178_829 }];
    const wynik = await czytajKpir(client, 'firma-1', 2026, { wersje: [SKALA] });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.kpir.wiersze.map((w) => [w.data, w.dowod, w.kwoty.k13, w.zrodlo.typ])).toEqual([
      ['2026-03-10', 'Składki ZUS za 02/2026', 13_847, 'zaplata'],
      ['2026-03-12', 'FZ/1', 30_000, 'koszt'],
    ]);
    mocks.bladZaplat = { code: 'PGRST205', message: 'brak tabeli' };
    const przed00168 = await czytajKpir(client, 'firma-1', 2026, { wersje: [SKALA] });
    expect(przed00168.ok && przed00168.kpir.wiersze.map((w) => w.zrodlo.typ)).toEqual(['koszt']);
  });

  it('FZ-027: wersja, która dzieli tę samą kwotę inaczej między FP i część bez FP, to brak okresu w dniu obu zapłat', async () => {
    mocks.waluty = { data: [{ id: 'f-ksef-1', currency: 'PLN' }], error: null };
    mocks.zaplacone = [
      { id: 'r1', okres: '2026-02-01', wersja: 1, kwota_gr: 192_676, zaplacone_o: '2026-03-10', spoleczne_bez_fp: 178_829 },
      { id: 'r2', okres: '2026-02-01', wersja: 2, kwota_gr: 192_676, zaplacone_o: '2026-03-16', spoleczne_bez_fp: 192_676 },
    ];
    const wynik = await czytajKpir(client, 'firma-1', 2026, { wersje: [SKALA] });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.kpir.braki.map((b) => [b.dzien, b.dokument])).toEqual([['2026-03-10', 'Składki ZUS za 02/2026'], ['2026-03-16', 'Składki ZUS za 02/2026']]);
  });

  // F11-C1: ten sam dokument (NIP sprzedawcy i numer) jako dwa koszty, np.
  // zdjęcie faktury i ta sama faktura ze Skrzynki KSeF: dwa wiersze KPiR,
  // podwójny koszt i zaniżona zaliczka PIT. KPiR ma jeden wiersz na dowód.
  it('F11-C1: ten sam dokument dwa razy (Skrzynka KSeF i zdjęcie): brak z numerem i sprzedawcą, nie podwójny koszt', async () => {
    mocks.waluty = { data: [{ id: 'f-ksef-1', currency: 'PLN' }], error: null };
    mocks.koszty = [
      KOSZT_KSEF,
      { ...KOSZT_KSEF, id: 'k2', source: 'ocr_photo', ksef_invoice_id: null, document_number: ' fz/1 ', seller_nip: '526-000-12-46' },
    ];
    const wynik = await czytajKpir(client, 'firma-1', 2026, { wersje: [SKALA] });
    expect(wynik.ok).toBe(false);
    if (wynik.ok) return;
    expect(wynik.komunikat).toContain('FZ/1');
    expect(wynik.komunikat).toContain('Dostawca');
  });

  it.each(['simplified_invoice', 'receipt'])('FZ-022: zdjęcie z rodzajem %s i ta sama faktura ze Skrzynki KSeF: brak z numerem, datą i źródłami', async (rodzaj) => {
    mocks.waluty = { data: [{ id: 'f-ksef-1', currency: 'PLN' }], error: null };
    mocks.koszty = [
      KOSZT_KSEF,
      { ...KOSZT_KSEF, id: 'k2', source: 'ocr_photo', ksef_invoice_id: null, document_type: rodzaj, ocr_extracted_data: { document_type: rodzaj } },
    ];
    const wynik = await czytajKpir(client, 'firma-1', 2026, { wersje: [SKALA] });
    expect(wynik.ok).toBe(false);
    if (wynik.ok) return;
    expect(wynik.komunikat).toContain('FZ/1 z 12.03.2026');
    expect(wynik.komunikat).toContain('ze Skrzynki KSeF i ze zdjęcia');
  });

  it('FZ-022: ten sam numer tego samego sprzedawcy w innym roku to inny dokument: KPiR liczy oba', async () => {
    mocks.waluty = { data: [{ id: 'f-ksef-1', currency: 'PLN' }], error: null };
    mocks.koszty = [KOSZT_KSEF, { ...KOSZT_KSEF, id: 'k2', source: 'ocr_photo', ksef_invoice_id: null, issue_date: '2025-03-12' }];
    const wynik = await czytajKpir(client, 'firma-1', 2026, { wersje: [SKALA] });
    expect(wynik.ok).toBe(true);
  });

  it('F11-C1: dwa różne dokumenty tego samego sprzedawcy: KPiR liczy oba', async () => {
    mocks.waluty = { data: [{ id: 'f-ksef-1', currency: 'PLN' }], error: null };
    mocks.koszty = [KOSZT_KSEF, { ...KOSZT_KSEF, id: 'k2', source: 'ocr_photo', ksef_invoice_id: null, document_number: 'FZ/2' }];
    const wynik = await czytajKpir(client, 'firma-1', 2026, { wersje: [SKALA] });
    expect(wynik.ok).toBe(true);
  });

  it('Z-162: czytelne zdjęcie, którego nikt nie opisał, jest w księdze tak samo jak opisane', async () => {
    const ksiega = async (is_reviewed: boolean | null) => {
      const zdjecie = { ...KOSZT_KSEF, id: 'k2', tenant_id: 'firma-1', source: 'ocr_photo', ksef_invoice_id: null, is_reviewed, is_deductible: true, ocr_extracted_data: { currency: 'PLN', uwagi_odczytu: [] } };
      // Baza w pamięci stosuje filtry zapytania, więc warunek na `is_reviewed` byłoby tu widać.
      const baza = memoryClient({ expenses: is_reviewed === null ? [] : [zdjecie] });
      const wynik = await czytajKpir({ from: (t: string) => (t === 'expenses' ? baza.from(t) : client.from(t)) } as unknown as typeof client, 'firma-1', 2026, { wersje: [SKALA] });
      if (!wynik.ok) throw new Error(wynik.komunikat);
      return JSON.stringify(wynik).replace(/"is_?reviewed":(true|false)/gi, '');
    };
    expect(await ksiega(false)).toBe(await ksiega(true));
    expect(await ksiega(false)).toContain('FZ/1');
    expect(await ksiega(null)).not.toContain('FZ/1');
  });
});
