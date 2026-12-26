import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { porownajZJpk } from '@/lib/biuro/kontrola-jpk';
import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';
import { czytajKontroleJpk } from '@/lib/biuro/kontrola-jpk-zapis';
import { ocenJpk } from '@/lib/biuro/ocena-jpk';
import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { buildImportedInvoiceRow, importedInvoiceContent } from '@/lib/import/imported-invoice-row';
import type { PlikJpkV7m } from '@/lib/import/jpk-v7m-parser';
import { NUMER_Z_ORYGINALU } from '@/lib/import/numer-z-importu';
import { buildInvoiceFromForm, draftInvoiceRow } from '@/lib/invoices/build-from-form';
import { saveContentFromOriginal } from '@/lib/ksef/inbox-content';
import type { InvoiceFormValues } from '@/lib/schemas/invoice-form';
import { generateCorrectionInvoiceXml } from '@/lib/ksef/fa3-correction-generator';
import { generateFA3Xml } from '@/lib/xml/fa3-generator';
import type { CorrectionInvoiceData } from '@/types/invoice-types';

import { memoryClient } from './helpers/baza-w-pamieci';
import { korygowana, plikFa3, wierszKorekty } from './helpers/fa3-plik';

/** Z-024 i Z-088: odczyt faktur firmy do porównania z JPK. Atrapa filtruje wiersze tak, jak każe zapytanie. */
const T = '00000000-0000-4000-8000-000000000001';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Wiersz = Record<string, unknown>;

const wiersz = (n: number, o: Wiersz = {}): Wiersz => ({
  id: id(n), tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: `K${n}`, internal_number: `FV/${n}`,
  issue_date: '2026-11-10', sale_date: '2026-11-09', net_total: 100.1, vat_total: '23.02', gross_total: 123.12, currency: 'PLN', origin: 'app', invoice_kind: 'regular',
  advance_invoice_ids: [], buyer_nip: '5252241585', buyer_name: 'Nabywca', seller_nip: '1234567890', seller_name: 'Sprzedawca', inbox_seller_name: null,
  amounts_unknown: null, margin: null, fx_rate: null, fx_lines: null, invoice_type: 'VAT', receipt: null, ksef_fp: null, numer_z_oryginalu: null,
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

/** Prawdziwy wiersz tabeli widziany przez zapytanie: `alias:kolumna->pole->>pole`, brak pola to null jak w PostgREST. */
const widok = (w: Wiersz, kolumny: string): Wiersz => Object.fromEntries(kolumny.split(',').map((k) => {
  const [, alias, sciezka] = /^\s*(?:([a-z_]+):)?(.+?)\s*$/.exec(k)!;
  const [kolumna, ...pola] = sciezka.split(/->>?/);
  const wartosc = pola.reduce<unknown>((v, p) => (v as Wiersz | null | undefined)?.[p], w[kolumna]) ?? null;
  return [alias ?? kolumna, sciezka.includes('->>') && wartosc !== null ? String(wartosc) : wartosc];
}));

function baza(invoices: Wiersz[], o: { bladStrony?: number; tenants?: Wiersz[]; klienci?: Wiersz[]; bladKlienta?: boolean; wTrakcie?: Wiersz[]; poKontroli?: Wiersz[] } = {}) {
  let strony = 0;
  const from = (tabela: string) => {
    const tabele: Record<string, Wiersz[]> = { tenants: o.tenants ?? [{ id: T, nip: '1234567890' }], biuro_klienci: o.klienci ?? [], invoices };
    let wynik = tabele[tabela];
    let limit = Infinity;
    let kontrola = false;
    let kolumny = '*';
    const q: Record<string, unknown> = {};
    const filtr = (f: (w: Wiersz) => boolean) => { wynik = wynik.filter(f); return q; };
    // Pełny wiersz czyta tylko kontrola środowiska KSeF, ostatni odczyt faktur.
    q.select = (k: string) => { kolumny = k; kontrola = k === '*'; return q; };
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
      const strona = { data: wynik.slice(0, limit).map((w) => (w.prawdziwy && !kontrola ? widok(w, kolumny) : w)), error: null, count: wynik.length };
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

  it('Z-084: po uzupełnieniu numer z oryginału jak w JPK, a bez niego zapis z bazy', async () => {
    const zapis = { origin: 'ksef_import', internal_number: 'FV&#47;1' };
    expect(await jedna({ ...zapis, numer_z_oryginalu: 'FV/1' })).toMatchObject({ numerDokumentu: 'FV/1' });
    expect(await jedna(zapis)).toMatchObject({ numerDokumentu: 'FV&#47;1' });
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
    expect(await jedna(zFaktway)).toMatchObject({ tresc: { ...wzor, stawki: ['23', '8'] }, korekta: false, korygowaneNumeryKsef: [], korygujeNieznana: false });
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

  /** Z-158: faktura zbiorcza. Pewny jest tylko komplet dni z jednego miesiąca. */
  describe('kilka dni dostaw', () => {
    const STYCZEN = ['2027-01-05', '2027-01-12', '2027-01-26'];
    const kilka = (dni: string[], o: Wiersz = {}) => ({ unclear: true, onlySeveralDays: true, lines: dni.map((date, i) => ({ ordinal: i + 1, date })), ...o });
    const zDniami = (sale_dates: Wiersz, o: Wiersz = {}) => ({ ...zPliku, issue_date: '2027-01-31', sale_date: null, file_lines: pozycje('23', '23', '23'), sale_dates, ...o });
    const skrzynka = (saleDates: Wiersz, o: Wiersz = {}) => ({
      direction: 'incoming', ksef_number: nr(1, '20270131'), origin: 'ksef_inbox', sale_date: null, issue_date: '2027-01-31',
      inbox_content: { invoiceTypeCode: 'VAT', lines: pozycje('23', '23', '23'), annotations: { cashMethod: 2 }, saleDates, ...o },
    });
    const dostawa = async (o: Wiersz) => (await czytajFakturyFirmy(baza([wiersz(1, o)]), T, '2027-01', PUSTY, '2027-02-20')).faktury[0].tresc!.dostawa;

    it.each<[string, Wiersz, unknown]>([
      ['trzy dni stycznia: ostatni', zDniami(kilka(STYCZEN)), { dzien: '2027-01-26' }],
      ['kolejność pozycji nie ma znaczenia', zDniami(kilka([...STYCZEN].reverse())), { dzien: '2027-01-26' }],
      ['dzień z nagłówka z tego miesiąca', zDniami(kilka(STYCZEN), { sale_date: '2027-01-29' }), { dzien: '2027-01-29' }],
      ['dzień z nagłówka z innego miesiąca', zDniami(kilka(STYCZEN), { sale_date: '2027-02-01' }), 'niejasna'],
      ['dni z dwóch miesięcy', zDniami(kilka(['2027-01-28', '2027-02-03'])), 'niejasna'],
      ['ten sam miesiąc innego roku', zDniami(kilka(['2026-01-28', '2027-01-28', '2027-01-28'])), 'niejasna'],
      ['okres', zDniami(kilka(STYCZEN, { period: { from: '2027-01-01', to: '2027-01-31' } })), 'niejasna'],
      ['bez potwierdzenia, że to wszystkie daty', zDniami(kilka(STYCZEN, { onlySeveralDays: undefined })), 'niejasna'],
      // Pozycja bez dnia przy braku dnia w nagłówku ma dzień wystawienia (`fa3ImportContent`).
      ['pozycja bez dnia, wystawiona w tym miesiącu', zDniami(kilka(['2027-01-05', '2027-01-12'])), { dzien: '2027-01-31' }],
      ['pozycja bez dnia, wystawiona w następnym miesiącu', zDniami(kilka(['2027-01-05', '2027-01-12']), { issue_date: '2027-02-02' }), 'niejasna'],
      ['pozycja bez dnia ma dzień z nagłówka', zDniami(kilka(['2027-01-05', '2027-01-12']), { issue_date: '2027-02-02', sale_date: '2027-01-20' }), { dzien: '2027-01-20' }],
      ['zaliczka: dnia z nagłówka import nie zapisuje', zDniami(kilka(STYCZEN), { file_type: 'ZAL' }), 'niejasna'],
      ['korekta: dnia z nagłówka import nie zapisuje', zDniami(kilka(STYCZEN), { file_type: 'KOR', invoice_kind: 'correction' }), 'niejasna'],
      ['skrzynka: faktura bez dnia w nagłówku', skrzynka(kilka(STYCZEN, { headerDay: null })), { dzien: '2027-01-26' }],
      ['skrzynka: dzień z nagłówka z innego miesiąca', skrzynka(kilka(STYCZEN, { headerDay: '2027-02-01' })), 'niejasna'],
      ['skrzynka: zapis, w którym nie ma nic o nagłówku', skrzynka(kilka(STYCZEN)), 'niejasna'],
    ])('%s', async (_, pola, oczekiwana) => {
      expect(await dostawa(pola)).toEqual(oczekiwana);
    });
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

  describe('faktura zapisana prawdziwą ścieżką: formularz, plik FA(3), import', () => {
    const FORMULARZ: InvoiceFormValues = {
      internalNumber: 'FV/1', issueDate: '2026-11-10', saleDate: '2026-11-09', buyerNip: '5252241585', buyerName: 'Klient', buyerAddressLine1: 'ul. B 2',
      buyerAddressLine2: '00-002 Warszawa', buyerEmail: '', buyerIsConsumer: false, buyerPesel: '', buyerIdDocument: '', paymentMethod: 'transfer',
      paymentDueDate: '2026-11-27', bankAccount: 'PL61109010140000071219812874', notes: '', splitPayment: false,
      lines: [{ name: 'Projekt', unit: 'szt', quantity: 1, unitPriceNet: 100, vatRate: '23' }, { name: 'Druk', unit: 'szt', quantity: 1, unitPriceNet: 10, vatRate: '8' }],
    };
    const firma = { nip: '1234567890', name: 'Firma', address: { countryCode: 'PL', addressLine1: 'ul. A 1', addressLine2: '00-001 Warszawa' } };
    const zBazy = (w: object): Wiersz => ({
      invoice_kind: 'regular', origin: 'app', advance_invoice_ids: [], parent_invoice_id: null, ...w, prawdziwy: true,
      id: id(1), tenant_id: T, ksef_status: 'accepted', ksef_environment: 'test', ksef_number: nr(1, '20261110'),
    });
    const wystaw = (kasowa: boolean, o: Partial<InvoiceFormValues> = {}) => buildInvoiceFromForm({ ...FORMULARZ, ...o }, firma as Parameters<typeof buildInvoiceFromForm>[1], null, kasowa);
    async function zImportu(xml: string): Promise<Wiersz> {
      const parsed = parseFa3Xml(xml);
      const { content, amounts } = importedInvoiceContent(parsed);
      return zBazy(buildImportedInvoiceRow(parsed, {
        tenantId: T, direction: 'outgoing', origin: 'ksef_import', ksefStatus: 'accepted', ksefEnvironment: 'test', ksefAcceptedAt: null, ksefNumber: null, notes: null, provenance: {},
      }, content, amounts));
    }
    // Prawdziwy wiersz przez `widok`, więc sprawdza też ścieżkę kolumny, wspólną z ewidencją i JPK_FA.
    it('Z-084: numer z oryginału czytany z zapisanego fa3_data', async () => {
      const w = zBazy({ direction: 'outgoing', origin: 'ksef_import', internal_number: 'FV&#47;1', issue_date: '2026-11-10', net_total: 1, vat_total: 0, currency: 'PLN', fa3_data: { [NUMER_Z_ORYGINALU]: 'FV/1' } });
      expect((await czytaj([w]))[0]).toMatchObject({ numerDokumentu: 'FV/1' });
    });

    const oczekiwana = { ...wzor, stawki: ['23', '8'] };

    it.each([false, true])('metoda kasowa: %s', async (kasowa) => {
      const faktura = wystaw(kasowa);
      const tresc = { ...oczekiwana, metodaKasowa: kasowa };
      expect((await czytaj([zBazy(draftInvoiceRow(T, faktura))]))[0]).toMatchObject({ numerDokumentu: 'FV/1', nettoGr: 11_000, vatGr: 2_380, tresc });
      const xml = generateFA3Xml(faktura, { validate: false }); // fikcyjny NIP z AGENTS.md nie ma sumy kontrolnej
      expect(xml).toContain(`<P_16>${kasowa ? 1 : 2}</P_16>`);
      expect((await czytaj([await zImportu(xml)]))[0]).toMatchObject({ numerDokumentu: 'FV/1', nettoGr: 11_000, vatGr: 2_380, tresc });
    });

    /** Z-158: od pliku faktury zbiorczej do wyniku kontroli. Plik za styczeń 2027 r., faktura z 3.02.2027 r. */
    it.each<[(string | undefined)[], string, object]>([
      [['2027-01-05', '2027-01-12', '2027-01-26'], '', { wynik: 'zgodne', powody: [] }],
      // Pozycja bez P_6A ma dzień wystawienia, czyli tu luty.
      [['2027-01-05', '2027-01-12', undefined], '', { wynik: 'do_sprawdzenia', powody: ['faktura nie ma jednego dnia dostawy dla wszystkich pozycji'] }],
      [['2027-01-05', '2027-01-28', '2027-02-03'], '', { wynik: 'do_sprawdzenia', powody: ['faktura nie ma jednego dnia dostawy dla wszystkich pozycji'] }],
      [['2027-01-05', '2027-01-12', '2027-01-26'], '<P_6>2027-02-01</P_6>', { wynik: 'do_sprawdzenia', powody: ['faktura nie ma jednego dnia dostawy dla wszystkich pozycji'] }],
    ])('sprzedaż z dostawami %o i nagłówkiem „%s”', async (dni, naglowek, oczekiwany) => {
      const w = { ...await zImportu(plikFa3({ numer: 'FV/1', wystawiona: '2027-02-03', dostawa: naglowek, pozycje: dni.map((dzien) => ({ stawka: '23', dzien })) })), seller_nip: '5252241585', buyer_nip: '1234567890' };
      const plik: PlikJpkV7m = {
        naglowek: { kodSystemowy: 'JPK_V7M (3)', nip: '1234567890', rok: 2027, miesiac: 1, cel: 'zlozenie' }, zakupy: [],
        sprzedaz: [{ lp: 1, numerDokumentu: 'FV/1', nipKontrahenta: '1234567890', numerKontrahenta: '1234567890', krajKontrahenta: null, dataWystawienia: '2027-02-03', oznaczenie: { rodzaj: 'numer', numer: nr(1, '20261110') }, nettoGr: 100_000, vatGr: 23_000, marzaBruttoGr: 0, typDokumentu: null, dataSprzedazy: null }],
      };
      const dane = await czytajFakturyFirmy(baza([w], { klienci: [{ tenant_id: T, rodzaj: 'spolka' }] }), T, '2027-01', plik, '2027-02-20');
      const porownanie = porownajZJpk(dane, plik);
      if (!porownanie.ok) throw new Error(porownanie.komunikat);
      expect(ocenJpk(porownanie.dopasowanie, { spolka: true, sprzedaz: true, zakupy: true, korekty: true, wyjatki: [] }).faktury).toMatchObject([oczekiwany]);
    });

    it('dzień dostawy równy dniowi wystawienia nie jest na fakturze, a marża z pliku jest rozpoznana', async () => {
      const faktura = wystaw(false, { saleDate: '' });
      expect((await czytaj([zBazy(draftInvoiceRow(T, faktura))]))[0].tresc).toEqual({ ...oczekiwana, dostawa: 'brak' });
      const xml = generateFA3Xml(faktura, { validate: false }); // fikcyjny NIP z AGENTS.md nie ma sumy kontrolnej
      expect((await czytaj([await zImportu(xml)]))[0].tresc).toEqual({ ...oczekiwana, dostawa: 'brak' });
      expect(xml).toContain('<P_PMarzyN>1</P_PMarzyN>');
      const marza = xml.replace('<P_PMarzyN>1</P_PMarzyN>', '<P_PMarzy>1</P_PMarzy><P_PMarzy_3_1>1</P_PMarzy_3_1>');
      expect((await czytaj([await zImportu(marza)]))[0]).toMatchObject({ nettoGr: null, vatGr: null, tresc: { marza: true } });
    });
  });

  it('korekta z FaktWay zna swoją fakturę, także spoza odczytu; z importu bez listy z pliku nie', async () => {
    const korekta = (o: Wiersz) => ({ invoice_kind: 'correction', invoice_type: 'KOR', ...o });
    const dawna = wiersz(2, { issue_date: '2026-03-01' });
    expect(await jedna(korekta({ parent_invoice_id: id(2) }), [dawna])).toMatchObject({ korekta: true, korygowaneNumeryKsef: ['K2'], korygujeNieznana: false });
    expect(await jedna(korekta({ parent_invoice_id: id(2) }), [wiersz(2)])).toMatchObject({ korygowaneNumeryKsef: ['K2'] });
    expect(await jedna(korekta({ parent_invoice_id: id(2) }), [wiersz(2, { ...korekta({}), issue_date: '2026-03-01' })])).toMatchObject({ korygowaneNumeryKsef: [], korygujeNieznana: true });
    expect(await jedna(korekta({ origin: 'ksef_import', invoice_kind: 'regular' }))).toMatchObject({ korekta: true, korygowaneNumeryKsef: [], korygujeNieznana: true });
  });
});

describe('czytajFakturyFirmy: poprawiane faktury z pliku korekty', () => {
  it('korekta z importu i ze skrzynki zna faktury po numerze KSeF, w tym samym kierunku i środowisku', async () => {
    const lista = (...numery: string[]) => numery.map((ksefNumber) => ({ ksefNumber }));
    const zHistorii = { origin: 'ksef_import', invoice_type: 'KOR', corrected: lista('K2', 'K3') };
    const dawna = (n: number, o: Wiersz = {}) => wiersz(n, { issue_date: '2026-03-01', ...o });
    expect(await jedna(zHistorii, [dawna(2), dawna(3)])).toMatchObject({ korygowaneNumeryKsef: ['K2', 'K3'], korygujeNieznana: false });
    for (const o of [{ direction: 'incoming' }, { ksef_environment: 'production' }]) {
      expect(await jedna(zHistorii, [dawna(2), dawna(3, o)])).toMatchObject({ korygowaneNumeryKsef: ['K2'], korygujeNieznana: true });
    }
    const zeSkrzynki = zakup(1, { origin: 'ksef_inbox', metadata_type: 'Kor', corrected: lista(nr(2, '20260301')) });
    expect((await czytaj([zeSkrzynki, zakup(2, { ksef_number: nr(2, '20260301'), issue_date: '2026-03-01' })]))[0]).toMatchObject({ korygowaneNumeryKsef: [nr(2, '20260301')], korygujeNieznana: false });
  });
});

/** Z-092: ocena korekty potrzebuje jej faktury, innych korekt tej faktury i zmiany w pozycjach. */
describe('czytajFakturyFirmy: dane do oceny korekt', () => {
  const kor = (n: number, dzien: string, o: Wiersz = {}) => zakup(n, { origin: 'ksef_inbox', metadata_type: 'Kor', issue_date: dzien, ksef_number: nr(n, dzien.replaceAll('-', '')), corrected: [{ ksefNumber: nr(2, '20260301') }], ...o });
  const dawna = zakup(2, { ksef_number: nr(2, '20260301'), issue_date: '2026-03-01' });
  const odczyt = async (invoices: Wiersz[], plik = PUSTY) => {
    const w = await czytajFakturyFirmy(baza(invoices), T, '2026-11', plik, DZIS);
    return { faktury: w.faktury.map((f) => f.numerDokumentu), kontekst: w.kontekst!.map((f) => f.numerDokumentu), w };
  };

  it('dawna faktura poprawiana korektą z tego miesiąca i jej dawniejsza korekta są w kontekście, a nie na liście', async () => {
    const wynik = await odczyt([kor(1, '2026-11-20'), dawna, kor(3, '2026-04-10')]);
    expect(wynik).toMatchObject({ faktury: ['FV/1'], kontekst: ['FV/2', 'FV/3'] });
    expect(wynik.w.kontekst![1]).toMatchObject({ korekta: true, korygowaneNumeryKsef: [nr(2, '20260301')] });
  });

  it('korekta spoza miesiąca wchodzi do oceny tylko, gdy jej numer jest w pliku', async () => {
    const styczniowa = kor(1, '2027-01-10');
    expect(await odczyt([styczniowa, dawna])).toMatchObject({ faktury: ['FV/1'], kontekst: [] });
    expect(await odczyt([styczniowa, dawna], zNumerami(nr(1, '20270110')))).toMatchObject({ faktury: ['FV/1'], kontekst: ['FV/2'] });
  });

  it('korekta z 31.10 z numerem KSeF z listopada też ma doczytaną fakturę, a z numerem z października nie (Z-164)', async () => {
    const zNumerem = (dzien: string) => kor(1, '2026-10-31', { ksef_number: nr(1, dzien) });
    expect(await odczyt([zNumerem('20261102'), dawna])).toMatchObject({ faktury: ['FV/1'], kontekst: ['FV/2'] });
    expect(await odczyt([zNumerem('20261031'), dawna])).toMatchObject({ faktury: ['FV/1'], kontekst: [] });
  });

  it('dawniejsza korekta bez środowiska KSeF: korekty dawnych faktur bez oceny, a zwykłe faktury jak dotąd', async () => {
    const bez = kor(3, '2026-04-10', { ksef_environment: null, fa3_data: { invoiceType: 'Kor' } });
    expect(await odczyt([kor(1, '2026-11-20'), dawna, bez, wiersz(4)])).toMatchObject({ faktury: ['FV/1', 'FV/4'], kontekst: [] });
  });

  const pozycja = (name: string, unitPriceNet: number, vatRate: string) => ({ name, unit: 'szt.', quantity: 1, unitPriceNet, vatRate });
  const strona = (nazwa: string) => ({ name: nazwa, nip: '1234567890', address: { countryCode: 'PL', addressLine1: 'ul. A 1', addressLine2: '00-001 Warszawa' } });
  it.each([
    ['obniżka jednej z dwóch pozycji', [pozycja('A', 1500, '23'), pozycja('B', 80, '8')], [pozycja('A', 1000, '23'), pozycja('B', 80, '8')], -500, -115, { stawki: ['23'], wDol: true, innaStawka: false }],
    ['jedna w dół, druga w górę', [pozycja('A', 1500, '23'), pozycja('B', 80, '8')], [pozycja('A', 1000, '23'), pozycja('B', 90, '8')], -490, -114.2, { stawki: ['23', '8'], wDol: false, innaStawka: false }],
    ['zmiana stawki', [pozycja('A', 1500, '23')], [pozycja('A', 1000, '8')], -500, -265, { stawki: ['23', '8'], wDol: true, innaStawka: true }],
  ])('korekta z FaktWay i ta sama korekta z pliku: %s', async (_, linesBefore, linesAfter, net_total, vat_total, zmianaPozycji) => {
    const koperta = {
      invoiceType: 'correction', internalNumber: 'K/1', issueDate: '2026-11-20', paymentMethod: 'transfer', paymentDueDate: '2026-12-04', parentInvoiceId: id(2), parentInvoiceNumber: 'FV/2', parentInvoiceIssueDate: '2026-11-10',
      correctionType: 'before_after', correctionReason: 'Obniżka', typKorekty: '2', seller: strona('Sprzedawca'), buyer: { type: 'b2b', idType: 'nip', ...strona('Nabywca') }, linesBefore, linesAfter,
    } as unknown as CorrectionInvoiceData;
    const wspolne = { invoice_type: 'KOR', issue_date: '2026-11-20', net_total, vat_total };
    // `widok` czyta pola tą samą ścieżką co zapytanie: koperta w `special_data.correctionData`.
    const zApki = { ...wiersz(1, { ...wspolne, invoice_kind: 'correction', parent_invoice_id: id(2), correction_type: 'before_after', fa3_data: { lines: linesAfter }, special_data: { correctionData: koperta } }), prawdziwy: true };
    const zImportu = { ...wiersz(3, { ...wspolne, origin: 'ksef_import', fa3_data: { parsed: parseFa3Xml(generateCorrectionInvoiceXml(koperta)) } }), prawdziwy: true };
    expect((await czytaj([zApki, wiersz(2)]))[0]).toMatchObject({ korekta: true, zmianaPozycji });
    expect((await czytaj([zImportu]))[0]).toMatchObject({ korekta: true, zmianaPozycji });
  });

  it.each([['<OkresFaKorygowanej>IV kwartał 2026</OkresFaKorygowanej>', true], ['', false]])('opust za okres z importu i ze skrzynki: %s', async (okres, korektaOkresu) => {
    const xml = plikFa3({ rodzaj: 'KOR', kwoty: ['-500.00', '-115.00'], wiersze: wierszKorekty('Rabat', '-500.00'), korygowane: korygowana('2026-11-10', 'FV/2', nr(2, '20261110')) + okres });
    const zImportu = { ...wiersz(1, { origin: 'ksef_import', invoice_type: 'KOR', net_total: -500, vat_total: -115, fa3_data: { parsed: parseFa3Xml(xml) } }), prawdziwy: true };
    expect((await czytaj([zImportu]))[0]).toMatchObject({ korektaOkresu, zmianaPozycji: { wDol: true } });

    // Prawdziwy zapis treści ze skrzynki, a potem odczyt z `fa3_data.inboxContent`.
    const zeSkrzynki = { ...zakup(3, { origin: 'ksef_inbox', net_total: -500, vat_total: -115, fa3_data: { invoiceType: 'Kor' }, updated_at: 'a' }), prawdziwy: true };
    const magazyn = memoryClient({ invoices: [zeSkrzynki] });
    await saveContentFromOriginal(magazyn as unknown as SupabaseClient, { tenantId: T, invoiceId: id(3), bytes: Buffer.from(xml, 'utf8') });
    const { data } = await magazyn.from('invoices').select('*').eq('id', id(3)).maybeSingle();
    expect((await czytaj([data as Wiersz]))[0]).toMatchObject({ korektaOkresu, zmianaPozycji: { wDol: true } });
  });

  it('korekta kwotowa z FaktWay ma w dokumencie samą różnicę, a zwykła faktura nie ma zmiany pozycji', async () => {
    const kwotowa = { invoice_kind: 'correction', invoice_type: 'KOR', correction_type: 'amount_change', parent_invoice_id: id(2), net_total: -500, vat_total: -115, fx_lines: [{ name: 'Rabat', vatRate: '23', netAmount: -500, vatAmount: -115 }] };
    expect(await jedna(kwotowa, [wiersz(2)])).toMatchObject({ zmianaPozycji: { stawki: ['23'], wDol: true, innaStawka: false } });
    expect(await jedna({ ...kwotowa, correction_type: null }, [wiersz(2)])).toMatchObject({ zmianaPozycji: null });
    expect(await jedna({})).not.toHaveProperty('zmianaPozycji');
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

describe('czytajKontroleJpk: faktury, które doszły po kontroli (Z-037)', () => {
  beforeEach(() => { vi.useFakeTimers({ now: new Date('2027-01-20T12:00:00Z'), toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  /** Baza z zapisaną kontrolą, która znała `faktur_miesiaca` faktur. */
  const zKontrola = (invoices: Wiersz[], faktur_miesiaca: number | null, o: Parameters<typeof baza>[1] = {}) => {
    const faktury = baza(invoices, o);
    const q = { select: () => q, eq: () => q, order: () => q, limit: () => q, maybeSingle: async () => ({ data: faktur_miesiaca === null ? null : { faktur_miesiaca }, error: null }) };
    return { from: (tabela: string) => (tabela === 'biuro_kontrole_jpk' ? q : faktury.from(tabela)) } as unknown as SupabaseClient;
  };
  const doszlo = async (...a: Parameters<typeof zKontrola>) => (await czytajKontroleJpk(zKontrola(...a), T, '2026-11'))?.doszlo;
  const sprzedaz = (n: number, o: Wiersz = {}) => wiersz(n, { ksef_number: nr(n, '20261110'), ...o });
  // Sprzedaż i zakup z listopada; faktura z grudnia i zakup z numerem z grudnia do miesiąca nie należą.
  const listopad = [sprzedaz(1), zakup(2), sprzedaz(3, { issue_date: '2026-12-10', sale_date: '2026-12-09', ksef_number: nr(3, '20261210'), fx_lines: [{ vatRate: '23' }] }), zakup(4, { ksef_number: nr(4, '20261202') })];

  it('bez kontroli nie czyta faktur', async () => {
    expect(await czytajKontroleJpk(zKontrola([], null, { tenants: [] }), T, '2026-11')).toBeNull();
  });

  it('te same faktury: zero; nowa sprzedaż i zakup z miesiąca: dwie, także gdy KSeF przyjął je przed kontrolą', async () => {
    expect(await doszlo(listopad, 2)).toBe(0);
    expect(await doszlo([...listopad, sprzedaz(5, { ksef_accepted_at: '2026-11-10T08:00:00Z' }), zakup(6)], 2)).toBe(2);
  });

  it('awaria odczytu faktur to „nie wiadomo”, a wynik kontroli zostaje', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await czytajKontroleJpk(zKontrola(listopad, 2, { bladStrony: 1 }), T, '2026-11')).toMatchObject({ wynik: { faktur_miesiaca: 2 }, doszlo: null });
  });
});
