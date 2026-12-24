import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';

/** Z-024: odczyt faktur firmy do porównania z JPK. Atrapa filtruje wiersze tak, jak każe zapytanie. */
const T = '00000000-0000-4000-8000-000000000001';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Wiersz = Record<string, unknown>;

const wiersz = (n: number, o: Wiersz = {}): Wiersz => ({
  id: id(n), tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: `K${n}`, internal_number: `FV/${n}`,
  issue_date: '2026-11-10', sale_date: '2026-11-09', net_total: 100.1, vat_total: '23.02', gross_total: 123.12, currency: 'PLN', origin: 'app', invoice_kind: 'regular',
  advance_invoice_ids: [], buyer_nip: '5252241585', buyer_name: 'Nabywca', seller_nip: '1234567890', seller_name: 'Sprzedawca', inbox_seller_name: null,
  amounts_unknown: null, margin: null, fx_rate: null, fx_lines: null, invoice_type: 'VAT', receipt: null, ksef_fp: null, ...o,
});

function baza(invoices: Wiersz[], o: { bladStrony?: number; tenants?: Wiersz[]; poKontroli?: Wiersz[] } = {}) {
  let strony = 0;
  const from = (tabela: string) => {
    let wynik = tabela === 'tenants' ? (o.tenants ?? [{ id: T, nip: '1234567890' }]) : invoices;
    let limit = Infinity;
    let glowa = false;
    const q: Record<string, unknown> = {};
    const filtr = (f: (w: Wiersz) => boolean) => { wynik = wynik.filter(f); return q; };
    q.select = (_: string, opcje?: { head?: boolean }) => { glowa = opcje?.head === true; return q; };
    q.eq = (k: string, v: unknown) => filtr((w) => w[k] === v);
    q.not = (k: string) => filtr((w) => w[k] !== null);
    // Jedyny `or` w tym odczycie: kontrola środowiska KSeF.
    q.or = (warunek: string) => {
      const inne = /^ksef_environment\.is\.null,ksef_environment\.neq\.(\w+)$/.exec(warunek)?.[1];
      if (!inne) throw new Error(`atrapa nie zna warunku ${warunek}`);
      return filtr((w) => w.ksef_environment === null || w.ksef_environment !== inne);
    };
    q.in = (k: string, v: unknown[]) => filtr((w) => v.includes(w[k]));
    q.gt = (k: string, v: string) => filtr((w) => String(w[k]) > v);
    q.gte = (k: string, v: string) => filtr((w) => String(w[k]) >= v);
    q.lte = (k: string, v: string) => filtr((w) => String(w[k]) <= v);
    q.order = (k: string) => { wynik = [...wynik].sort((a, b) => String(a[k]).localeCompare(String(b[k]))); return q; };
    q.limit = (n: number) => { limit = n; return q; };
    q.returns = () => q;
    q.maybeSingle = async () => ({ data: wynik[0] ?? null, error: null });
    q.then = (ok: (w: unknown) => unknown) => {
      if (glowa) {
        const count = wynik.length;
        // Faktury zapisane między kontrolą środowiska a odczytem.
        invoices = [...invoices, ...(o.poKontroli ?? [])];
        return Promise.resolve({ data: null, error: null, count }).then(ok);
      }
      if (limit !== Infinity) strony += 1;
      const padla = limit !== Infinity && strony === o.bladStrony;
      return Promise.resolve(padla ? { data: null, error: { message: 'awaria' } } : { data: wynik.slice(0, limit), error: null }).then(ok);
    };
    return q;
  };
  return { from } as unknown as SupabaseClient;
}
const czytaj = async (invoices: Wiersz[], o = {}) => (await czytajFakturyFirmy(baza(invoices, o), T, '2026-11')).faktury;
const jedna = async (o: Wiersz, inne: Wiersz[] = []) => (await czytaj([wiersz(1, o), ...inne]))[0];

beforeEach(() => { vi.stubEnv('KSEF_ENV', 'test'); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('czytajFakturyFirmy: które faktury', () => {
  it('oba kierunki z numerem KSeF, od pierwszego dnia poprzedniego miesiąca do końca miesiąca pliku', async () => {
    const wynik = await czytajFakturyFirmy(baza([
      wiersz(1, { issue_date: '2026-09-30' }), wiersz(2, { issue_date: '2026-10-01' }), wiersz(3, { direction: 'incoming', issue_date: '2026-11-30' }),
      wiersz(4, { issue_date: '2026-12-01' }), wiersz(5, { ksef_number: null }), wiersz(6, { ksef_status: 'rejected' }),
      wiersz(8, { tenant_id: 'inna' }), wiersz(9, { tenant_id: 'inna', ksef_environment: null }),
    ]), T, '2026-11');
    expect(wynik).toMatchObject({ nip: '1234567890', miesiac: '2026-11' });
    expect(wynik.faktury).toEqual([
      { kierunek: 'sprzedaz', numerKsef: 'K2', numerDokumentu: 'FV/2', kontrahent: 'Nabywca', nipKontrahenta: '5252241585', dataWystawienia: '2026-10-01', dataSprzedazy: '2026-11-09', nettoGr: 10_010, vatGr: 2_302 },
      { kierunek: 'zakupy', numerKsef: 'K3', numerDokumentu: 'FV/3', kontrahent: 'Sprzedawca', nipKontrahenta: '1234567890', dataWystawienia: '2026-11-30', dataSprzedazy: null, nettoGr: 10_010, vatGr: 2_302 },
    ]);
  });

  it('zakup ze skrzynki KSeF: nazwa sprzedawcy z metadanych', async () => {
    expect(await jedna({ direction: 'incoming', origin: 'ksef_inbox', seller_name: null, inbox_seller_name: 'Dostawca' })).toMatchObject({ kontrahent: 'Dostawca' });
  });

  it('czyta wszystkie strony, a błąd drugiej strony to wyjątek, nie krótsza lista', async () => {
    const duzo = Array.from({ length: 1203 }, (_, i) => wiersz(i + 1));
    expect(await czytaj(duzo)).toHaveLength(1203);
    await expect(czytaj(duzo, { bladStrony: 2 })).rejects.toThrow('awaria');
  });

  it('brak dostępu do firmy zatrzymuje odczyt', async () => {
    await expect(czytaj([], { tenants: [] })).rejects.toThrow('brak dostępu');
  });

  it.each([
    ['sprzedaż bez środowiska', { ksef_environment: null }],
    ['sprzedaż z innego środowiska', { ksef_environment: 'production' }],
    ['zakup bez środowiska', { direction: 'incoming', ksef_environment: null }],
    ['zakup z innego środowiska', { direction: 'incoming', ksef_environment: 'production' }],
  ])('%s zatrzymuje odczyt w obu czytanych miesiącach, a poza nimi nie', async (_opis, pola) => {
    for (const issue_date of ['2026-10-01', '2026-11-30']) {
      await expect(czytaj([wiersz(1), wiersz(2, { ...pola, issue_date })])).rejects.toMatchObject({ name: 'AcceptedInvoiceEnvironmentIncompleteError' });
    }
    expect(await czytaj([wiersz(1), wiersz(2, { ...pola, issue_date: '2026-09-30' })])).toHaveLength(1);
  });

  it('faktura z innego środowiska albo bez niego, zapisana tuż po kontroli, nie wchodzi do porównania', async () => {
    const poKontroli = [wiersz(2, { ksef_environment: 'production' }), wiersz(3, { ksef_environment: null }), wiersz(4)];
    expect((await czytaj([wiersz(1)], { poKontroli })).map((f) => f.numerKsef)).toEqual(['K1', 'K4']);
  });
});

describe('czytajFakturyFirmy: data sprzedaży', () => {
  it.each([
    ['zwykła', {}, '2026-11-09'],
    ['do paragonu z FaktWay', { receipt: { date: '2026-10-30' } }, null],
    ['do paragonu z importu', { origin: 'ksef_import', ksef_fp: 'true' }, null],
    ['zaliczka', { invoice_kind: 'advance' }, null],
    ['korekta z importu', { origin: 'ksef_import', invoice_type: 'KOR' }, null],
    ['zakup', { direction: 'incoming' }, null],
  ])('%s', async (_, pola, data) => {
    expect(await jedna(pola)).toMatchObject({ dataSprzedazy: data });
  });
});

describe('czytajFakturyFirmy: kwoty', () => {
  it('faktura rozliczeniowa: reszta po zaliczkach', async () => {
    const zaliczka = wiersz(2, { invoice_kind: 'advance', issue_date: '2026-08-01', net_total: 40, vat_total: 9.2, gross_total: 49.2 });
    expect(await jedna({ invoice_kind: 'final', advance_invoice_ids: [id(2)] }, [zaliczka])).toMatchObject({ nettoGr: 6_010, vatGr: 1_382 });
  });

  it('korekta na minus zostaje na minusie', async () => {
    expect(await jedna({ invoice_kind: 'correction', net_total: -10.01, vat_total: -2.3 })).toMatchObject({ nettoGr: -1_001, vatGr: -230 });
  });

  it('waluta: własna zwykła faktura po kursie, reszta nieznana', async () => {
    const eur = {
      currency: 'EUR', net_total: 100, vat_total: 23, fx_rate: { rate: 4.25 }, fx_lines: [{ vatRate: '23', netAmount: 100, vatAmount: 23 }],
    };
    expect(await jedna(eur)).toMatchObject({ nettoGr: 42_500, vatGr: 9_775 });
    for (const invoice_kind of ['final', 'advance', 'correction']) {
      expect(await jedna({ ...eur, invoice_kind, advance_invoice_ids: [id(2)] }, [wiersz(2, { ...eur, invoice_kind: 'advance' })])).toMatchObject({ nettoGr: null, vatGr: null });
    }
    expect(await jedna({ currency: null })).toMatchObject({ nettoGr: null, vatGr: null });
    expect(await jedna({ ...eur, fx_rate: null })).toMatchObject({ nettoGr: null, vatGr: null });
    expect(await jedna({ ...eur, origin: 'ksef_import' })).toMatchObject({ nettoGr: null, vatGr: null });
    expect(await jedna({ ...eur, origin: 'ksef_inbox', direction: 'incoming', vat_total: 97.75 })).toMatchObject({ nettoGr: null, vatGr: null });
  });

  it('marża i brak kwoty w bazie to kwota nieznana, nie zero', async () => {
    expect(await jedna({ margin: 'P_PMarzy_3_1' })).toMatchObject({ nettoGr: null, vatGr: null });
    expect(await jedna({ origin: 'ksef_import', net_total: 0, vat_total: 0, amounts_unknown: 'true' })).toMatchObject({ nettoGr: null, vatGr: null });
    expect(await jedna({ vat_total: null })).toMatchObject({ nettoGr: 10_010, vatGr: null });
  });
});
