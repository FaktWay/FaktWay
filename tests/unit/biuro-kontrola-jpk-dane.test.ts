import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';
import type { PlikJpkV7m } from '@/lib/import/jpk-v7m-parser';

/** Z-024 i Z-088: odczyt faktur firmy do porównania z JPK. Atrapa filtruje wiersze tak, jak każe zapytanie. */
const T = '00000000-0000-4000-8000-000000000001';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Wiersz = Record<string, unknown>;

const wiersz = (n: number, o: Wiersz = {}): Wiersz => ({
  id: id(n), tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: `K${n}`, internal_number: `FV/${n}`,
  issue_date: '2026-11-10', sale_date: '2026-11-09', net_total: 100.1, vat_total: '23.02', gross_total: 123.12, currency: 'PLN', origin: 'app', invoice_kind: 'regular',
  advance_invoice_ids: [], buyer_nip: '5252241585', buyer_name: 'Nabywca', seller_nip: '1234567890', seller_name: 'Sprzedawca', inbox_seller_name: null,
  amounts_unknown: null, margin: null, fx_rate: null, fx_lines: null, invoice_type: 'VAT', receipt: null, ksef_fp: null,
  parent_invoice_id: null, file_type: null, metadata_type: null, file_lines: null, annotations: null, annotation_problems: null, sale_dates: null,
  seller_country: 'PL', buyer_country: 'PL', ...o,
});
/** Numer KSeF z dniem nadania; zakupy czytamy po miesiącu z numeru. */
const nr = (n: number, dzien: string) => `5252241585-${dzien}-010000${String(n).padStart(6, '0')}-AB`;
const zakup = (n: number, o: Wiersz = {}) => wiersz(n, { direction: 'incoming', ksef_number: nr(n, '20261110'), sale_date: null, seller_nip: '5252241585', buyer_nip: '1234567890', ...o });
/** Plik, z którego odczyt bierze tylko numery KSeF. */
const zNumerami = (...numery: string[]) => ({
  sprzedaz: [], zakupy: numery.map((numer) => ({ oznaczenie: { rodzaj: 'numer', numer } })),
}) as unknown as PlikJpkV7m;
const PUSTY = zNumerami();

/** Jeden warunek z `or(...)`: kolumna, operator i wartość; ścieżki JSON mają w atrapie nazwy z odczytu. */
const SCIEZKI: Record<string, string> = { 'fa3_data->parsed->>invoiceTypeCode': 'file_type', 'fa3_data->>invoiceType': 'metadata_type' };
const pasuje = (wzorzec: string, wartosc: unknown, i = '') =>
  typeof wartosc === 'string' && new RegExp(`^${wzorzec.replace(/[%*]/g, '.*').replace(/_/g, '.')}$`, i).test(wartosc);
function warunek(w: Wiersz, tekst: string): boolean {
  const [, kolumna, op, wartosc] = /^(.+?)\.(eq|neq|is|gte|like|ilike)\.(.+)$/.exec(tekst)!;
  const v = w[SCIEZKI[kolumna] ?? kolumna];
  if (op === 'is') return v === null;
  if (op === 'like' || op === 'ilike') return pasuje(wartosc, v, op === 'ilike' ? 'i' : '');
  if (op === 'gte') return String(v) >= wartosc;
  return v !== null && (op === 'eq') === (v === wartosc);
}

function baza(invoices: Wiersz[], o: { bladStrony?: number; tenants?: Wiersz[]; klienci?: Wiersz[]; bladKlienta?: boolean; wTrakcie?: Wiersz[]; poKontroli?: Wiersz[] } = {}) {
  let strony = 0;
  const from = (tabela: string) => {
    const tabele: Record<string, Wiersz[]> = { tenants: o.tenants ?? [{ id: T, nip: '1234567890' }], biuro_klienci: o.klienci ?? [], invoices };
    let wynik = tabele[tabela];
    let limit = Infinity;
    let kontrola = false;
    const q: Record<string, unknown> = {};
    const filtr = (f: (w: Wiersz) => boolean) => { wynik = wynik.filter(f); return q; };
    // Pełny wiersz czyta tylko kontrola środowiska KSeF, ostatni odczyt faktur.
    q.select = (kolumny: string) => { kontrola = kolumny === '*'; return q; };
    q.eq = (k: string, v: unknown) => filtr((w) => w[k] === v);
    q.not = (k: string) => filtr((w) => w[k] !== null);
    q.or = (tekst: string) => filtr((w) => tekst.split(',').some((t) => warunek(w, t)));
    q.like = (k: string, v: string) => filtr((w) => pasuje(v, w[k]));
    q.in = (k: string, v: unknown[]) => filtr((w) => v.includes(w[k]));
    q.gt = (k: string, v: string) => filtr((w) => String(w[k]) > v);
    q.gte = (k: string, v: string) => filtr((w) => String(w[k]) >= v);
    q.lte = (k: string, v: string) => filtr((w) => String(w[k]) <= v);
    q.order = (k: string) => { wynik = [...wynik].sort((a, b) => String(a[k]).localeCompare(String(b[k]))); return q; };
    q.limit = (n: number) => { limit = n; return q; };
    q.returns = () => q;
    q.maybeSingle = async () => (tabela === 'biuro_klienci' && o.bladKlienta ? { data: null, error: { message: 'awaria klienta' } } : { data: wynik[0] ?? null, error: null });
    q.then = (ok: (w: unknown) => unknown) => {
      const strona = { data: wynik.slice(0, limit), error: null, count: wynik.length };
      // Faktury zapisane po pierwszej stronie sprzedaży, czyli w trakcie odczytu, i te zapisane dopiero po kontroli.
      if (limit !== Infinity && strony === 0) invoices = [...invoices, ...(o.wTrakcie ?? [])];
      if (kontrola) invoices = [...invoices, ...(o.poKontroli ?? [])];
      if (limit !== Infinity) strony += 1;
      const padla = limit !== Infinity && strony === o.bladStrony;
      return Promise.resolve(padla ? { data: null, error: { message: 'awaria' } } : strona).then(ok);
    };
    return q;
  };
  return { from } as unknown as SupabaseClient;
}
const DZIS = '2027-01-20';
const czytaj = async (invoices: Wiersz[], o = {}, plik = PUSTY) => (await czytajFakturyFirmy(baza(invoices, o), T, '2026-11', plik, DZIS)).faktury;
const jedna = async (o: Wiersz, inne: Wiersz[] = []) => (await czytaj([wiersz(1, o), ...inne]))[0];

beforeEach(() => { vi.stubEnv('KSEF_ENV', 'test'); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('czytajFakturyFirmy: które faktury', () => {
  it('sprzedaż od pierwszego dnia poprzedniego miesiąca do 15. dnia następnego, zakupy po miesiącu numeru KSeF', async () => {
    const wynik = await czytajFakturyFirmy(baza([
      wiersz(1, { issue_date: '2026-09-30' }), wiersz(2, { issue_date: '2026-10-01' }), zakup(3, { issue_date: '2026-11-30', seller_name: 'Sprzedawca' }),
      wiersz(4, { issue_date: '2026-12-15' }), wiersz(5, { ksef_number: null }), wiersz(6, { ksef_status: 'rejected' }),
      wiersz(8, { tenant_id: 'inna' }), wiersz(9, { issue_date: '2026-12-16' }), wiersz(13, { tenant_id: 'inna', ksef_environment: null }),
      zakup(10, { ksef_number: nr(10, '20261031') }), zakup(11, { ksef_number: nr(11, '20261201') }), zakup(12, { ksef_number: nr(12, '20261101'), issue_date: '2026-08-05' }),
    ]), T, '2026-11', PUSTY, DZIS);
    expect(wynik).toMatchObject({ nip: '1234567890', miesiac: '2026-11', rodzaj: null });
    expect(wynik.faktury.map((f) => f.numerDokumentu)).toEqual(['FV/2', 'FV/3', 'FV/4', 'FV/12']);
    expect(wynik.faktury.slice(0, 2)).toMatchObject([
      { kierunek: 'sprzedaz', numerKsef: 'K2', numerDokumentu: 'FV/2', kontrahent: 'Nabywca', nipKontrahenta: '5252241585', dataWystawienia: '2026-10-01', dataSprzedazy: '2026-11-09', nettoGr: 10_010, vatGr: 2_302 },
      { kierunek: 'zakupy', numerKsef: nr(3, '20261110'), numerDokumentu: 'FV/3', kontrahent: 'Sprzedawca', nipKontrahenta: '5252241585', dataWystawienia: '2026-11-30', dataSprzedazy: null, nettoGr: 10_010, vatGr: 2_302 },
    ]);
  });

  it('zakup ze skrzynki KSeF: nazwa sprzedawcy z metadanych', async () => {
    expect(await jedna({ direction: 'incoming', ksef_number: nr(1, '20261110'), origin: 'ksef_inbox', seller_name: null, inbox_seller_name: 'Dostawca' })).toMatchObject({ kontrahent: 'Dostawca' });
  });

  it('czyta wszystkie strony, a błąd drugiej strony to wyjątek, nie krótsza lista', async () => {
    const duzo = Array.from({ length: 1203 }, (_, i) => wiersz(i + 1));
    expect(await czytaj(duzo)).toHaveLength(1203);
    await expect(czytaj(duzo, { bladStrony: 2 })).rejects.toThrow('awaria');
  });

  it('brak dostępu do firmy zatrzymuje odczyt', async () => {
    await expect(czytaj([], { tenants: [] })).rejects.toThrow('brak dostępu');
  });

  const wMiesiacu = (n: number, dzien: string, pola: Wiersz) =>
    ('direction' in pola ? zakup(n, { ...pola, ksef_number: nr(n, dzien.replaceAll('-', '')), issue_date: dzien }) : wiersz(n, { ...pola, issue_date: dzien }));
  it.each([
    ['sprzedaż bez środowiska', { ksef_environment: null }, ['2026-10-01', '2026-12-15'], ['2026-09-30', '2026-12-16']],
    ['sprzedaż z innego środowiska', { ksef_environment: 'production' }, ['2026-10-01', '2026-12-15'], ['2026-09-30', '2026-12-16']],
    ['zakup bez środowiska', { direction: 'incoming', ksef_environment: null }, ['2026-11-01', '2026-11-30'], ['2026-10-31', '2026-12-01']],
    ['zakup z innego środowiska', { direction: 'incoming', ksef_environment: 'production' }, ['2026-11-01', '2026-11-30'], ['2026-10-31', '2026-12-01']],
  ])('%s zatrzymuje odczyt w czytanym zakresie, a poza nim nie', async (_opis, pola, w, poza) => {
    for (const dzien of w) await expect(czytaj([wiersz(1), wMiesiacu(2, dzien, pola)])).rejects.toMatchObject({ name: 'AcceptedInvoiceEnvironmentIncompleteError' });
    for (const dzien of poza) expect(await czytaj([wiersz(1), wMiesiacu(2, dzien, pola)])).toHaveLength(1);
  });

  it('faktura z innego środowiska albo bez niego, zapisana w trakcie odczytu, zatrzymuje go, a po kontroli nie wchodzi do porównania', async () => {
    const zle = [wiersz(2, { ksef_environment: 'production' }), wiersz(3, { ksef_environment: null })];
    for (const zla of zle) await expect(czytaj([wiersz(1)], { wTrakcie: [zla] })).rejects.toMatchObject({ name: 'AcceptedInvoiceEnvironmentIncompleteError' });
    expect((await czytaj([wiersz(1)], { poKontroli: [...zle, wiersz(4)] })).map((f) => f.numerKsef)).toEqual(['K1']);
  });

  it('dawne faktury i korekty bez środowiska KSeF zatrzymują odczyt', async () => {
    const odmowa = { name: 'AcceptedInvoiceEnvironmentIncompleteError' };
    for (const zla of [
      wiersz(1, { ksef_environment: null, issue_date: '2026-12-15' }), wiersz(1, { ksef_environment: 'production' }), zakup(1, { ksef_environment: null, issue_date: '2026-08-01' }),
      wiersz(1, { ksef_environment: null, issue_date: '2027-01-10', invoice_type: 'KOR' }),
      // Kontrola środowiska czyta pełny wiersz, bez skrótów z odczytu.
      zakup(1, { ksef_environment: null, ksef_number: nr(1, '20270110'), issue_date: '2027-01-10', fa3_data: { invoiceType: 'Kor' } }),
      // Korekta zakupu z numerem z miesiąca pliku, wystawiona dawno.
      zakup(1, { ksef_environment: null, issue_date: '2026-08-05', fa3_data: { invoiceType: 'Kor' } }),
    ]) await expect(czytaj([zla])).rejects.toMatchObject(odmowa);
    // Dawny zakup, którego numer jest w pliku: bez środowiska to odmowa, a nie „numer, którego firma nie ma”.
    const dawny = zakup(1, { ksef_environment: null, ksef_number: nr(1, '20260701'), issue_date: '2026-07-01' });
    await expect(czytaj([dawny], {}, zNumerami(nr(1, '20260701')))).rejects.toMatchObject(odmowa);
    expect(await czytaj([dawny])).toEqual([]);
  });

  it('każda faktura z numerem z pliku, także dawna, w obu zapisach numeru i ponad jedną paczkę', async () => {
    const zKreska = (numer: string) => numer.replace(/-([0-9A-F]{6})([0-9A-F]{6})-/, '-$1-$2-');
    const dawne = Array.from({ length: 120 }, (_, i) => zakup(i + 1, { ksef_number: i % 2 ? nr(i + 1, '20260701') : zKreska(nr(i + 1, '20260701')), issue_date: '2026-07-01' }));
    const plik = zNumerami(...dawne.map((_, i) => (i % 3 ? nr(i + 1, '20260701') : zKreska(nr(i + 1, '20260701')))));
    expect(await czytaj(dawne, {}, plik)).toHaveLength(120);
    expect(await czytaj(dawne)).toEqual([]);
  });

  it('korekty wystawione do dziś, od dnia najdawniejszej czytanej faktury', async () => {
    const korekty = [
      wiersz(1, { invoice_kind: 'correction', invoice_type: 'KOR', issue_date: '2027-01-20' }), wiersz(2, { origin: 'ksef_import', invoice_type: 'KOR', issue_date: '2027-01-05' }),
      zakup(3, { ksef_number: nr(3, '20270110'), issue_date: '2027-01-10', metadata_type: 'KorZal' }), zakup(4, { ksef_number: nr(4, '20270110'), issue_date: '2027-01-10', metadata_type: 'Vat' }),
      wiersz(5, { invoice_kind: 'correction', invoice_type: 'KOR', issue_date: '2027-01-21' }), zakup(6, { ksef_number: nr(6, '20260805'), issue_date: '2026-08-05', metadata_type: 'Kor' }),
    ];
    const numery = (f: Awaited<ReturnType<typeof czytaj>>) => f.filter((x) => x.korekta).map((x) => x.numerDokumentu);
    expect(numery(await czytaj(korekty))).toEqual(['FV/1', 'FV/2', 'FV/3']);
    const dawny = zakup(7, { ksef_number: nr(7, '20260801'), issue_date: '2026-08-01' });
    expect(numery(await czytaj([...korekty, dawny], {}, zNumerami(nr(7, '20260801'))))).toEqual(['FV/1', 'FV/2', 'FV/3', 'FV/6']);
  });

  it.each([
    [{ invoice_kind: 'correction' }, true], [{ invoice_type: 'KOR' }, true], [{ invoice_type: 'kor_zal' }, true], [{ file_type: 'KOR_ROZ' }, true], [{ metadata_type: 'KorVatRr' }, true],
    [{ metadata_type: 'VatCorrective' }, true], [{ metadata_type: 'Vat' }, false], [{ metadata_type: 'VatSimplified' }, false], [{ invoice_type: 'ZAL', file_type: 'ZAL' }, false],
  ])('korektę poznaje tak samo zapytanie i kod: %o', async (pola, korekta) => {
    // W zakresie odczytu sprzedaży decyduje kod, a poza nim samo zapytanie o korekty.
    expect(await jedna(pola)).toMatchObject({ korekta });
    expect(await czytaj([wiersz(1, { ...pola, issue_date: '2027-01-10' })])).toHaveLength(korekta ? 1 : 0);
  });

  it('rodzaj klienta z biura; błąd jego odczytu to wyjątek', async () => {
    for (const rodzaj of ['spolka', 'dzialalnosc']) {
      expect(await czytajFakturyFirmy(baza([], { klienci: [{ tenant_id: T, rodzaj }] }), T, '2026-11', PUSTY, DZIS)).toMatchObject({ rodzaj });
    }
    await expect(czytaj([], { bladKlienta: true })).rejects.toThrow('awaria klienta');
  });
});

describe('czytajFakturyFirmy: treść do oceny', () => {
  const pozycje = (...stawki: string[]) => stawki.map((vatRate) => ({ vatRate }));
  const zFaktway = { fx_lines: pozycje('23', '23', '8') };
  const zPliku = { origin: 'ksef_import', file_type: 'VAT', file_lines: pozycje('23'), annotations: { cashMethod: 2 } };
  const wzor = { rodzaj: 'VAT', dostawa: { dzien: '2026-11-09' }, stawki: ['23'], waluta: 'PLN', polskieFirmy: true, metodaKasowa: false, marza: false, doParagonu: false };

  it('faktura z FaktWay i z importu', async () => {
    expect(await jedna(zFaktway)).toMatchObject({ tresc: { ...wzor, stawki: ['23', '8'] }, korekta: false, korygowanyNumerKsef: null });
    expect((await jedna(zPliku)).tresc).toEqual(wzor);
  });

  it.each([
    ['brak dnia dostawy', { ...zPliku, sale_date: null }, { dostawa: 'brak' }],
    ['okres', { ...zPliku, sale_dates: { period: { from: '2026-11-01', to: '2026-11-30' } } }, { dostawa: 'niejasna' }],
    ['kilka dni', { ...zPliku, sale_dates: { unclear: true } }, { dostawa: 'niejasna' }],
    ['jeden dzień w pozycjach', { ...zPliku, sale_dates: { lines: [{ ordinal: 1, date: '2026-11-09' }] } }, { dostawa: { dzien: '2026-11-09' } }],
    ['metoda kasowa', { ...zPliku, annotations: { cashMethod: 1 } }, { metodaKasowa: true }],
    ['metoda kasowa z FaktWay', { ...zFaktway, annotations: { cashMethod: 1 } }, { metodaKasowa: true }],
    ['marża', { ...zPliku, margin: 'P_PMarzy_2' }, { marza: true }],
    ['uproszczona, którą import zapisał jako VAT', { ...zPliku, file_type: 'UPR' }, { rodzaj: 'UPR' }],
    ['zaliczka z FaktWay', { ...zFaktway, invoice_kind: 'advance' }, { rodzaj: 'ZAL' }],
    ['do paragonu', { ...zPliku, ksef_fp: 'true' }, { doParagonu: true }],
    ['nabywca bez NIP', { ...zFaktway, buyer_nip: null }, { polskieFirmy: false }],
    ['polski NIP, ale adres za granicą', { ...zFaktway, buyer_country: 'DE' }, { polskieFirmy: false }],
    ['kraju nabywcy nie znamy', { ...zFaktway, buyer_country: null }, { polskieFirmy: false }],
    ['waluta', { ...zFaktway, currency: 'EUR' }, { waluta: 'EUR' }],
  ])('%s', async (_, pola, tresc) => {
    expect((await jedna(pola)).tresc).toMatchObject(tresc);
  });

  it.each([
    ['zakup ze skrzynki KSeF', { direction: 'incoming', ksef_number: nr(1, '20261110'), origin: 'ksef_inbox', metadata_type: 'Vat' }],
    ['import bez adnotacji', { ...zPliku, annotations: null }],
    ['import bez metody kasowej w adnotacjach', { ...zPliku, annotations: {} }],
    ['adnotacje nie do odczytania', { ...zPliku, annotation_problems: ['P_16'] }],
    ['import bez rodzaju z pliku', { ...zPliku, file_type: null }],
    ['bez pozycji', { ...zPliku, file_lines: [] }],
    ['pozycja bez stawki', { ...zFaktway, fx_lines: [{ vatRate: '23' }, {}] }],
  ])('treść nieznana, a nie brak dnia dostawy: %s', async (_, pola) => {
    expect((await jedna({ sale_date: null, ...pola })).tresc).toBeNull();
  });

  it('korekta z FaktWay zna swoją fakturę, także spoza odczytu; z importu nie', async () => {
    const korekta = (o: Wiersz) => ({ invoice_kind: 'correction', invoice_type: 'KOR', ...o });
    const dawna = wiersz(2, { issue_date: '2026-03-01' });
    expect(await jedna(korekta({ parent_invoice_id: id(2) }), [dawna])).toMatchObject({ korekta: true, korygowanyNumerKsef: 'K2' });
    expect(await jedna(korekta({ parent_invoice_id: id(2) }), [wiersz(2)])).toMatchObject({ korygowanyNumerKsef: 'K2' });
    expect(await jedna(korekta({ parent_invoice_id: id(2) }), [wiersz(2, { ...korekta({}), issue_date: '2026-03-01' })])).toMatchObject({ korygowanyNumerKsef: null });
    expect(await jedna(korekta({ origin: 'ksef_import', invoice_kind: 'regular' }))).toMatchObject({ korekta: true, korygowanyNumerKsef: null });
  });
});

describe('czytajFakturyFirmy: data sprzedaży', () => {
  it.each([
    ['zwykła', {}, '2026-11-09'],
    ['do paragonu z FaktWay', { receipt: { date: '2026-10-30' } }, null],
    ['do paragonu z importu', { origin: 'ksef_import', ksef_fp: 'true' }, null],
    ['zaliczka', { invoice_kind: 'advance' }, null],
    ['korekta z importu', { origin: 'ksef_import', invoice_type: 'KOR' }, null],
    ['zakup', { direction: 'incoming', ksef_number: nr(1, '20261110') }, null],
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
    expect(await jedna({ ...eur, origin: 'ksef_inbox', direction: 'incoming', ksef_number: nr(1, '20261110'), vat_total: 97.75 })).toMatchObject({ nettoGr: null, vatGr: null });
  });

  it('marża i brak kwoty w bazie to kwota nieznana, nie zero', async () => {
    expect(await jedna({ margin: 'P_PMarzy_3_1' })).toMatchObject({ nettoGr: null, vatGr: null });
    expect(await jedna({ origin: 'ksef_import', net_total: 0, vat_total: 0, amounts_unknown: 'true' })).toMatchObject({ nettoGr: null, vatGr: null });
    expect(await jedna({ vat_total: null })).toMatchObject({ nettoGr: 10_010, vatGr: null });
  });
});
