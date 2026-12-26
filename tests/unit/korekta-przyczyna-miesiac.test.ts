import type { SupabaseClient } from '@supabase/supabase-js';
import fc from 'fast-check';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { kwotyKlienta } from '@/lib/biuro/kwoty-miesiaca';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { SpornaKorektaVatError } from '@/lib/exports/okres-vat';
import { sumyOkresu, wierszeOkresu } from '@/lib/ksiegowosc/ewidencja';
import { czytajEwidencje, rodzajFaktury } from '@/lib/ksiegowosc/ewidencja-dane';
import { zapiszOdpowiedz } from '@/lib/ksiegowosc/ewidencja-zapis';
import { sumyKpir, wierszeKpirOkresu } from '@/lib/ksiegowosc/kpir';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import { PARAMETRY, parametryRoku } from '@/lib/ksiegowosc/parametry';
import type { ParametryRoku } from '@/lib/ksiegowosc/parametry/typy';
import { pytaniaMiesiaca, pytanieDlaTelefonu } from '@/lib/ksiegowosc/pytania';
import { czytajPytanieOKorekte } from '@/lib/ksiegowosc/pytanie-korekty';
import { ryczaltMiesiaca } from '@/lib/ksiegowosc/ryczalt';
import { czytajTenMiesiac, doZatwierdzenia } from '@/lib/ksiegowosc/ten-miesiac-dane';
import { fakePostgrest } from '../helpers/fake-postgrest';

/**
 * Z-076 (reguły R-0031-v5, R-0075-v7 i R-0039-v4; art. 14 ust. 1m ustawy o PIT, ryczałt przez art. 6 ust. 1 ustawy
 * o ryczałcie): miesiąc przychodu z korekty zależy od jej przyczyny. Prawdziwa ścieżka: `czytajEwidencje`
 * i `czytajKpir` na atrapie bazy, która filtruje wiersze. Podpis sekcji parametrów jest podstawiony.
 */

const m = vi.hoisted(() => ({ biuro: false }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), firmaMaBiuro: async () => m.biuro, widziKwotyBiura: async () => true }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({ ...(await orig<object>()), czytajVat: async () => ({ ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const FIRMA = 'firma-1';
const ENV = process.env.KSEF_ENV as string;
type Wiersz = Record<string, unknown> & { id: string };
type Dane = Record<string, unknown>;

const Z_PLIKU = { ...PARAMETRY };
beforeAll(() => {
  for (const [rok, zPliku] of Object.entries(Z_PLIKU)) {
    const p = structuredClone(zPliku);
    for (const sekcja of Object.values(p)) if (typeof sekcja === 'object') sekcja.sprawdzila = { kto: 'test', data: '2026-12-01' };
    (PARAMETRY as Record<string, ParametryRoku>)[rok] = p;
  }
});
afterAll(() => void Object.assign(PARAMETRY, Z_PLIKU));
beforeEach(() => void (m.biuro = false));

const VAT = 0.23;
const kwoty = (netto: number) => ({ net_total: netto, vat_total: Math.round(netto * VAT * 100) / 100, gross_total: Math.round(netto * (1 + VAT) * 100) / 100 });
const NIP = '5252241585';
const faktura = (id: string, wystawiona: string, netto: number, z: Dane = {}): Wiersz => ({
  id, tenant_id: FIRMA, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: ENV, internal_number: id.toUpperCase(), ksef_number: `1234567890-${id.toUpperCase()}`,
  issue_date: wystawiona, sale_date: wystawiona, ...kwoty(netto), invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: null, parent_invoice_id: null,
  correction_cause: null, currency: 'PLN', buyer_data: { nip: NIP, name: 'Nabywca' }, origin: null, fa3_data: {}, special_data: null, recurring_invoice_id: null,
  recurring_period: null, created_at: `${wystawiona}T10:00:00Z`, ...z,
});
/** Korekta z FaktWay na całą kwotę (bez `special_data` program nie wie, co się stało z pozycjami). */
const korekta = (id: string, dzien: string, netto: number, pierwotna: string, przyczyna: string | null, z: Dane = {}) =>
  faktura(id, dzien, netto, {
    invoice_kind: 'correction', invoice_type: 'KOR', sale_date: null, parent_invoice_id: pierwotna, correction_cause: przyczyna,
    special_data: { correctionData: { correctionType: 'amount_change' } }, ...z,
  });
const zImportu = (id: string, dzien: string, netto: number, poprawia: string[], z: Dane = {}) =>
  faktura(id, dzien, netto, {
    invoice_type: 'KOR', origin: 'ksef_import', sale_date: null,
    fa3_data: { annotations: {}, parsed: { invoiceTypeCode: 'KOR', correctedInvoices: poprawia.map((p) => ({ ksefNumber: `1234567890-${p.toUpperCase()}`, issueDate: '2027-01-15' })) } }, ...z,
  });
const nowa = (id: string, dzien: string, netto: number, sprzedaz: string, z: Dane = {}) => faktura(id, dzien, netto, { sale_date: sprzedaz, buyer_data: { nip: '9480000050', name: 'Nabywca' }, ...z });
const odp = (id: string, z: Record<string, string> = {}): Wiersz =>
  ({ id: `o-${id}`, tenant_id: FIRMA, rodzaj: 'korekta', dotyczy: 'faktura', dotyczy_id: id, odpowiedz: { okolicznosci: 'nie', ...z } });
const okres = (id: string, miesiac: string): Wiersz => ({ id: `ok-${id}`, tenant_id: FIRMA, rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczy_id: id, odpowiedz: { okres: miesiac } });

type Profil = 'najem' | 'ryczalt' | 'skala' | 'liniowy';
interface Baza { faktury: Wiersz[]; odpowiedzi?: Wiersz[]; profil?: Profil; wersje?: [string, Profil][]; majatek?: string[]; pozycje?: Wiersz[]; rozliczenia?: Wiersz[]; wykonania?: Wiersz[] }
/** Odpowiedź bez podanej przyczyny ma tę z korekty, jak zaznaczona na jej stronie. */
const zPrzyczyna = (b: Baza, o: Wiersz): Wiersz => {
  const przyczyna = b.faktury.find((f) => f.id === o.dotyczy_id)?.correction_cause;
  return o.rodzaj === 'korekta' && przyczyna ? { ...o, odpowiedz: { przyczyna, ...(o.odpowiedz as object) } } : o;
};
type Zapytanie = { or(f: string): Zapytanie; lte?: unknown };
function klient(b: Baza): SupabaseClient {
  const wersje = b.wersje ?? [['2026-01-01', b.profil ?? 'ryczalt'] as [string, Profil]];
  const baza = fakePostgrest({
    invoices: b.faktury, invoice_line_items: b.pozycje ?? [], odpowiedzi_ksiegowe: (b.odpowiedzi ?? []).map((o) => zPrzyczyna(b, o)), recurring_invoices: [], tax_settlements: b.rozliczenia ?? [], ledger_manual_entries: [], expenses: [], zaliczki_wykonanie: b.wykonania ?? [],
    sprzedaz_majatku: (b.majatek ?? []).map((id) => ({ id: `sm-${id}`, tenant_id: FIRMA, invoice_id: id, ledger_entry_id: null })),
    tax_profiles: wersje.map(([od, profil]) => ({
      id: `p-${od}`, tenant_id: FIRMA, valid_from: od, forma: profil === 'najem' ? 'ryczalt' : profil, stawka_domyslna: { najem: 850, ryczalt: 850, skala: null, liniowy: null }[profil],
      zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: null, najem: profil === 'najem', zus_inne_osoby: 'nie', zus_wylaczenie_ulg: null,
    })),
  } as never) as unknown as { from(t: string): Zapytanie };
  const firma = { select: () => firma, eq: () => firma, single: async () => ({ data: { nip: NIP, name: 'Firma', address_json: null }, error: null }) };
  return {
    // Funkcja 00285: jedna odpowiedź na pytanie; role i firmę sprawdza na bazie `rls-odpowiedzi-ksiegowe`.
    async rpc(nazwa: string, p: Record<string, string>) {
      if (nazwa !== 'odpowiedz_ksiegowa_zapisz') throw new Error(`nieoczekiwana funkcja ${nazwa}`);
      const wiersz = { id: `o-${p.p_dotyczy_id}`, tenant_id: p.p_firma, rodzaj: p.p_rodzaj, dotyczy: p.p_dotyczy, dotyczy_id: p.p_dotyczy_id, odpowiedz: p.p_odpowiedz };
      b.odpowiedzi = [...(b.odpowiedzi ?? []).filter((o) => o.id !== wiersz.id), wiersz];
      return { data: { status: 'saved' }, error: null };
    },
    from(tabela: string) {
      if (tabela === 'tenants') return firma;
      const q = baza.from(tabela);
      q.lte = (k: string, v: string) => q.or(`${k}.lte.${v}`);
      return q;
    },
  } as unknown as SupabaseClient;
}

const dni = (miesiac: string): [string, string] => [`${miesiac}-01`, `${miesiac}-31`];
async function ewidencja(b: Baza, rok = 2027) {
  const w = await czytajEwidencje(klient(b), FIRMA, rok, { kwotyDlaBiura: true });
  if (!w.ok) throw new Error(w.komunikat);
  return w;
}
async function kpir(b: Baza, rok = 2027) {
  const w = await czytajKpir(klient({ profil: 'skala', ...b }), FIRMA, rok);
  if (!w.ok) throw new Error(w.komunikat);
  return w;
}
/** Przychód miesiąca w złotych albo „brak”. */
async function zEwidencji(b: Baza, miesiac: string): Promise<number | 'brak'> {
  const { ewidencja: e } = await ewidencja(b, Number(miesiac.slice(0, 4)));
  return e.braki.some((x) => x.dzien.startsWith(miesiac)) ? 'brak' : sumyOkresu(wierszeOkresu(e, ...dni(miesiac))).razemGr / 100;
}
async function zKpir(b: Baza, miesiac: string): Promise<number | 'brak'> {
  const { kpir: k } = await kpir(b, Number(miesiac.slice(0, 4)));
  return k.braki.some((x) => x.dzien.startsWith(miesiac)) ? 'brak' : sumyKpir(wierszeKpirOkresu(k, ...dni(miesiac))).kolumny.k7 / 100;
}

async function ryczalt(b: Baza, miesiac: string): Promise<number | 'brak'> {
  const { ewidencja: e } = await ewidencja(b);
  if (e.braki.some((x) => x.dzien.startsWith(miesiac))) return 'brak';
  const w = ryczaltMiesiaca(
    { przychodWgStawekGr: sumyOkresu(wierszeOkresu(e, ...dni(miesiac))).stawki, spoleczneZaplaconeGr: 0, zdrowotnaZaplaconaGr: 0, nadwyzkaZPoprzednichGr: 0 },
    parametryRoku(2027)!.ryczalt.liczby,
  );
  return w.ok ? w.ryczalt.ryczaltGr / 100 : 'brak';
}

describe('odpowiedź o przyczynie inna niż przyczyna na korekcie', () => {
  const PRZYCZYNY = ['blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc', 'bledny_nip', 'cofniecie_korekty'];
  const dane = (zapisana: string | null, odpowiedz: string | null, z: Dane = {}): Baza => ({
    faktury: [faktura('fv-1', '2027-01-15', 10_000), faktura('fv-2', '2027-03-05', 3_000), korekta('kor-1', '2027-02-10', -1_000, 'fv-1', zapisana, z)],
    odpowiedzi: odpowiedz ? [odp('kor-1', { przyczyna: odpowiedz })] : [],
  });
  const miesiace = async (b: Baza) => [
    [await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02'), await zEwidencji(b, '2027-03')],
    [await zKpir(b, '2027-01'), await zKpir(b, '2027-02'), await zKpir(b, '2027-03')],
  ];

  it('każda przyczyna przy każdej odpowiedzi: miesiąc wynika z odpowiedzi w obu księgach, a bez niej jest brak w miesiącu sprzedaży i korekty', async () => {
    for (const zapisana of [null, 'blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc']) {
      for (const odpowiedz of [null, ...PRZYCZYNY]) {
        // Błędny NIP bez wyzerowania i cofnięcie bez wcześniejszej korekty przeczą danym: brak.
        const oczekiwane = odpowiedz === 'blad_rachunkowy' ? [9_000, 0, 3_000] : ['blad_w_dniu_sprzedazy', 'nowa_okolicznosc'].includes(odpowiedz ?? '') ? [10_000, -1_000, 3_000] : ['brak', 'brak', 3_000];
        expect(await miesiace(dane(zapisana, odpowiedz)), `${zapisana} -> ${odpowiedz}`).toEqual([oczekiwane, oczekiwane]);
      }
    }
  });

  it('przed odpowiedzią: brak z numerem korekty i miejscem pytania, a pytanie zostaje także po odpowiedzi innej niż na korekcie', async () => {
    const { ewidencja: e, pytania } = await ewidencja(dane('nowa_okolicznosc', null));
    expect(e.braki.map((b) => [b.dokument, b.dzien])).toEqual([['KOR-1', '2027-01-15'], ['KOR-1', '2027-02-10']]);
    for (const tekst of ['Korekta KOR-1 z 10.02.2027', 'czeka na odpowiedź', 'styczeń 2027', 'na jej stronie']) expect(e.braki[0].komunikat).toContain(tekst);
    const pytanie = { rodzaj: 'korekta', dotyczyId: 'kor-1', przyczyna: 'nowa_okolicznosc', miesiace: ['2027-01', '2027-02'] };
    expect(pytania).toMatchObject([{ ...pytanie, odpowiedz: null }]);
    expect((await ewidencja(dane('nowa_okolicznosc', 'blad_rachunkowy'))).pytania).toMatchObject([{ ...pytanie, odpowiedz: { przyczyna: 'blad_rachunkowy' } }]);
  });

  it('odpowiedź na inne pytanie albo innej firmy to brak odpowiedzi, a waluta obca przy braku nie pyta o kurs', async () => {
    const b = dane('nowa_okolicznosc', 'blad_rachunkowy');
    for (const z of [{ tenant_id: 'firma-2' }, { rodzaj: 'okres_uslugi', odpowiedz: { okres: 'nie' } }]) {
      // Pominięta odpowiedź to nie spór: pytanie dalej czeka, a brak mówi o odpowiedzi, nie o niezgodności.
      const w = await ewidencja({ ...b, odpowiedzi: [{ ...b.odpowiedzi![0], ...z }] });
      expect(w.pytania, JSON.stringify(z)).toMatchObject([{ dotyczyId: 'kor-1', odpowiedz: null }]);
      for (const x of w.ewidencja.braki) expect(x.komunikat).toMatch(/czeka na odpowiedź/);
      expect(w.ewidencja.braki).toHaveLength(2);
    }
    const kurs = vi.fn();
    const w = await czytajEwidencje(klient(dane('nowa_okolicznosc', 'blad_rachunkowy', { currency: 'EUR' })), FIRMA, 2027, { kwotyDlaBiura: true, kurs });
    expect([w.ok, kurs.mock.calls.length]).toEqual([true, 0]);
  });

  it('odpowiedź zapisana bez przyczyny to brak odpowiedzi: pytanie wraca', async () => {
    // Na korekcie nie ma przyczyny, więc atrapa niczego do odpowiedzi nie dopisuje.
    const b: Baza = { ...dane(null, null), odpowiedzi: [odp('kor-1')] };
    expect(await miesiace(b)).toEqual([['brak', 'brak', 3_000], ['brak', 'brak', 3_000]]);
    expect((await ewidencja(b)).pytania).toMatchObject([{ dotyczyId: 'kor-1', odpowiedz: null }]);
  });

  it('korekta z następnego roku z błędem rachunkowym według odpowiedzi: różnica wchodzi w miesiącu sprzedaży, w obu księgach', async () => {
    const b: Baza = {
      faktury: [faktura('fv-1', '2026-12-15', 10_000), faktura('fv-2', '2026-11-05', 3_000), korekta('kor-1', '2027-02-10', -1_000, 'fv-1', 'nowa_okolicznosc')],
      odpowiedzi: [odp('kor-1', { przyczyna: 'blad_rachunkowy' })],
    };
    for (const zKsiegi of [zEwidencji, zKpir]) expect([await zKsiegi(b, '2026-11'), await zKsiegi(b, '2026-12'), await zKsiegi(b, '2027-02')]).toEqual([3_000, 9_000, 0]);
    b.odpowiedzi = [odp('kor-1')];
    for (const zKsiegi of [zEwidencji, zKpir]) expect([await zKsiegi(b, '2026-12'), await zKsiegi(b, '2027-02')]).toEqual([10_000, -1_000]);
  });

  it('odpowiedź „cofnięcie” bez wcześniejszej korekty: brak w miesiącu sprzedaży i korekty, a miesiące między nimi mają kwotę, bo nie ma czego cofać', async () => {
    const b = dane('nowa_okolicznosc', 'cofniecie_korekty');
    b.faktury[2] = { ...b.faktury[2], issue_date: '2027-04-10' };
    expect([await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02'), await zEwidencji(b, '2027-03'), await zEwidencji(b, '2027-04')]).toEqual(['brak', 0, 3_000, 'brak']);
  });

  it('poprawianej faktury nie ma w FaktWay: brak w każdym miesiącu do wystawienia korekty, a nie cisza', async () => {
    const b = dane('nowa_okolicznosc', 'blad_rachunkowy', { parent_invoice_id: 'nieznana' });
    for (const przyczyna of ['blad_rachunkowy', 'nowa_okolicznosc']) {
      b.odpowiedzi = [odp('kor-1', { przyczyna })];
      for (const zKsiegi of [zEwidencji, zKpir]) expect([await zKsiegi(b, '2026-06'), await zKsiegi(b, '2027-01'), await zKsiegi(b, '2027-02'), await zKsiegi(b, '2027-03')]).toEqual(['brak', 'brak', 'brak', 3_000]);
    }
    const w = await ewidencja(b);
    expect([w.ewidencja.braki[0].komunikat, w.pytania]).toEqual([expect.stringMatching(/nie rozpoznaje.*księgowa/), []]);
  });

  it('druga korekta tej samej faktury: brak w miesiącu pierwszej faktury, także gdy na poprzednią korektę wskazuje numer z pliku importu', async () => {
    const kor1 = korekta('kor-1', '2027-02-10', -1_000, 'fv-1', 'nowa_okolicznosc');
    const lancuch = (kor2: Wiersz, przyczyna: string): Baza => ({
      faktury: [faktura('fv-1', '2027-01-15', 10_000), faktura('fv-2', '2027-05-05', 3_000), kor1, kor2],
      odpowiedzi: [odp('kor-1'), { ...odp('kor-2'), odpowiedz: { okolicznosci: 'nie', przyczyna } }],
    });
    const miesiaceBraku = async (b: Baza) => Promise.all(
      [(await ewidencja(b)).ewidencja, (await kpir(b)).kpir].map((k) => [...new Set(k.braki.filter((x) => x.dokument === 'KOR-2').map((x) => x.dzien.slice(0, 7)))].sort()),
    );
    const poFakturze = korekta('kor-2', '2027-04-10', 500, 'kor-1', 'nowa_okolicznosc');
    expect(await miesiaceBraku(lancuch(poFakturze, 'blad_rachunkowy'))).toEqual([['2027-01', '2027-04'], ['2027-01', '2027-04']]);
    const wszystkie = ['2027-01', '2027-02', '2027-03', '2027-04'];
    expect(await miesiaceBraku(lancuch(poFakturze, 'cofniecie_korekty'))).toEqual([['2027-01', '2027-04'], ['2027-01', '2027-04']]);
    const zPliku = faktura('kor-2', '2027-04-10', 500, {
      invoice_type: 'KOR', origin: 'ksef_import', sale_date: null, fa3_data: { annotations: {}, parsed: { invoiceTypeCode: 'KOR', correctedInvoices: [{ ksefNumber: kor1.ksef_number }] } },
    });
    expect(await miesiaceBraku(lancuch(zPliku, 'blad_rachunkowy'))).toEqual([['2027-01', '2027-04'], ['2027-01', '2027-04']]);
    // Poprzednia korekta wystawiona w innym roku niż ta: program doczytuje ją i jej fakturę.
    const stara = lancuch({ ...zPliku, issue_date: '2028-04-10' }, 'blad_rachunkowy');
    expect((await ewidencja(stara, 2028)).ewidencja.braki.map((x) => [x.dokument, x.dzien.slice(0, 7)])).toEqual([['KOR-2', '2028-04']]);
    expect((await ewidencja(stara, 2027)).ewidencja.braki.map((x) => [x.dokument, x.dzien.slice(0, 7)])).toEqual([['KOR-2', '2027-01']]);
    // Dwa ogniwa z importu, każde zna tylko numer poprzedniego dokumentu; plik drugiego bez rodzaju dokumentu.
    const zNumeru = (id: string, dzien: string, numer: unknown, rodzaj?: string) =>
      faktura(id, dzien, 500, { invoice_type: 'KOR', origin: 'ksef_import', sale_date: null, fa3_data: { annotations: {}, parsed: { invoiceTypeCode: rodzaj, correctedInvoices: [{ ksefNumber: numer, issueDate: '2027-03-01' }] } } });
    const dwaImporty = (rok: string): Baza => ({
      faktury: [faktura('fv-1', '2027-01-15', 10_000), zNumeru('kor-1', '2027-03-01', '1234567890-FV-1', 'KOR'), zNumeru('kor-2', `${rok}-04-10`, '1234567890-KOR-1')],
      odpowiedzi: [{ ...odp('kor-2'), odpowiedz: { okolicznosci: 'nie', przyczyna: 'blad_rachunkowy' } }],
    });
    expect(await miesiaceBraku(dwaImporty('2027'))).toEqual([['2027-01', '2027-04'], ['2027-01', '2027-04']]);
    // Korekta bez rodzaju z pliku, z innego roku niż czytany: brak jest w obu latach.
    for (const [rok, miesiac] of [[2027, '2027-01'], [2028, '2028-04']] as const) {
      for (const k of [(await ewidencja(dwaImporty('2028'), rok)).ewidencja, (await kpir(dwaImporty('2028'), rok)).kpir]) {
        // KOR-1 czeka na własną odpowiedź: w miesiącu sprzedaży i w swoim.
        const kor1 = rok === 2027 ? [['KOR-1', '2027-01'], ['KOR-1', '2027-03']] : [];
        expect(k.braki.map((x) => [x.dokument, x.dzien.slice(0, 7)]).sort()).toEqual([...kor1, ['KOR-2', miesiac]]);
      }
    }
    // Numeru nie ma w FaktWay: data z pliku może być datą innej korekty, więc brak stoi w każdym miesiącu do wystawienia.
    expect(await miesiaceBraku(lancuch(zNumeru('kor-2', '2027-04-10', 'OBCY', 'KOR'), 'blad_rachunkowy'))).toEqual([wszystkie, wszystkie]);
  });

  it('korekta zaliczki z wpisanym dniem wykonania nie zmienia przychodu (D36): stoi na liście pominiętych, bez pytania i bez kwoty', async () => {
    const b = dane('nowa_okolicznosc', 'blad_rachunkowy');
    b.faktury[0] = { ...b.faktury[0], invoice_kind: 'advance', invoice_type: 'ZAL' };
    b.wykonania = [{ id: 'w-1', tenant_id: FIRMA, invoice_id: 'fv-1', zamowienie_id: 'zam-1', dzien_wykonania: '2027-03-20' }];
    const { ewidencja: e, pytania } = await ewidencja(b);
    for (const k of [e, (await kpir(b)).kpir]) {
      expect(k.pominiete.find((p) => p.numer === 'KOR-1')?.powod).toContain('Korekta zaliczki nie zmienia przychodu');
      expect([...k.braki.map((x) => x.dokument), ...k.wiersze.map((w) => w.dowod)]).not.toContain('KOR-1');
    }
    expect(pytania).toEqual([]);
  });

  it('usługa za okres z otwartym pytaniem: brak z korekty nie zasłania pytania, a pytanie braku', async () => {
    const b = dane('nowa_okolicznosc', 'blad_rachunkowy');
    b.faktury[0] = { ...b.faktury[0], recurring_period: '2027-01' };
    b.faktury[2] = { ...b.faktury[2], issue_date: '2027-04-10' };
    const { ewidencja: e } = await ewidencja(b);
    const korekty = e.braki.filter((x) => x.dokument === 'KOR-1').map((x) => x.dzien.slice(0, 7));
    expect(korekty).toEqual(expect.arrayContaining(['2027-01', '2027-04']));
    expect(new Set(korekty).size).toBe(korekty.length);
    expect(e.braki.some((x) => x.dokument === 'FV-1' && x.komunikat.includes('za jaki okres'))).toBe(true);
  });

  it('zapytanie o korekty firmy bierze dokładnie te dokumenty, które program uznaje za korektę, przy każdym rodzaju i typie', async () => {
    for (const kind of ['regular', 'correction', 'advance', 'final', null]) {
      for (const type of ['VAT', 'UPR', 'KOR', 'kor', 'KOR ', 'KOR_ZAL', 'KOR_ROZ', 'KOR_INNA', 'ZAL', 'ROZ', null]) {
        // Dokument z 2028 r. z błędem rachunkowym według odpowiedzi: w księdze 2027 r. jest tylko wtedy, gdy zapytanie o korekty go zwróciło.
        const k = korekta('kor-1', '2028-02-10', -1_000, 'fv-1', 'nowa_okolicznosc', { invoice_kind: kind, invoice_type: type, sale_date: '2028-02-10' });
        const b: Baza = { faktury: [faktura('fv-1', '2027-01-15', 10_000), k], odpowiedzi: [odp('kor-1', { przyczyna: 'blad_rachunkowy' })] };
        const { ewidencja: e } = await ewidencja(b, 2027);
        const wOdczycie = [...e.wiersze.map((x) => x.dowod), ...e.braki.map((x) => x.dokument)].includes('KOR-1');
        expect(wOdczycie, `${kind} ${type}`).toBe(rodzajFaktury(kind, type) === 'korekta');
      }
    }
  });

  it('strona korekty czyta pytanie z tego samego odczytu roku co księga: `null` bez pytania i sprzed 2026 r., a przy nieudanym odczycie zdanie bez numeru innej korekty', async () => {
    const strona = (b: Baza, dataWystawienia = '2027-02-10', id = 'kor-1') => czytajPytanieOKorekte(klient(b), FIRMA, { id, dataWystawienia });
    expect(await strona(dane('nowa_okolicznosc', null))).toEqual((await ewidencja(dane('nowa_okolicznosc', null))).pytania[0]);
    expect(await strona(dane('nowa_okolicznosc', 'nowa_okolicznosc'), '2027-02-10', 'inna')).toBeNull();
    const from = vi.fn(() => { throw new Error('odczyt roku'); });
    expect(await czytajPytanieOKorekte({ from } as never, FIRMA, { id: 'kor-1', dataWystawienia: '2025-02-10' })).toBeNull();
    expect(from).not.toHaveBeenCalled();
    // Faktura w walucie: strona nie pyta NBP o kurs, a odczyt się udaje.
    const zWaluta = dane('nowa_okolicznosc', 'nowa_okolicznosc');
    zWaluta.faktury.push(faktura('fv-eur', '2027-02-05', 100, { currency: 'EUR' }));
    expect(await strona(zWaluta, '2027-02-10', 'inna')).toBeNull();
    expect(await czytajPytanieOKorekte({ from } as never, FIRMA, { id: 'kor-1', dataWystawienia: '2027-02-10' })).toEqual({ komunikat: 'Powód widać w Księgowości, w roku 2027.' });
  });
});

describe('droga odpowiedzi: pytanie, zapis, księgi i VAT', () => {
  const baza = (zapisana: string | null): Baza => ({
    faktury: [faktura('fv-1', '2027-01-15', 10_000), faktura('fv-2', '2027-03-05', 3_000), korekta('kor-1', '2027-02-10', -1_000, 'fv-1', zapisana)], odpowiedzi: [],
  });
  const zapisz = (b: Baza, przyczyna: string) =>
    zapiszOdpowiedz({ client: klient(b), tenantId: FIRMA, userId: 'osoba' } as never, { miesiac: '2027-02', rodzaj: 'korekta', dotyczy: 'faktura', dotyczyId: 'kor-1', odpowiedz: { przyczyna, okolicznosci: 'nie' } });
  /** Prawdziwy odczyt sprzedaży do JPK_V7M za miesiąc: faktury z przyczyną, według której liczy VAT, albo odmowa. */
  const zVat = async (b: Baza, miesiac: string) => {
    try {
      const { issuedInvoices } = await fetchInvoicesForExport({ tenantId: FIRMA, periodStart: `${miesiac}-01`, periodEnd: `${miesiac}-28`, direction: 'issued', okresVat: true } as never, klient(b) as never);
      return issuedInvoices.map((f) => [f.invoiceNumber, f.correctionCause]);
    } catch (e) {
      if (e instanceof SpornaKorektaVatError) return 'odmowa';
      throw e;
    }
  };

  it.each([['ryczalt', false], ['skala', false], ['ryczalt', true]] as const)('%s, firma z biurem: %s: brak znika po zapisaniu odpowiedzi zgodnej z korektą, a kwota wchodzi do księgi', async (profil, biuro) => {
    m.biuro = biuro;
    const b: Baza = { ...baza('blad_rachunkowy'), profil };
    const zKsiegi = profil === 'skala' ? zKpir : zEwidencji;
    expect([await zKsiegi(b, '2027-01'), await zKsiegi(b, '2027-02')]).toEqual(['brak', 'brak']);
    expect(await zapisz(b, 'blad_rachunkowy')).toEqual({ success: true });
    expect([await zKsiegi(b, '2027-01'), await zKsiegi(b, '2027-02')]).toEqual([9_000, 0]);
  });

  it('zmniejszenie: księgi i VAT liczą według tej samej odpowiedzi, każdy podatek w swoim miesiącu', async () => {
    // Zmniejszenie o 1 000 zł do sprzedaży ze stycznia, wystawione w lutym. VAT: zawsze miesiąc wystawienia (art. 29a ust. 13 ustawy o VAT).
    // Podatek dochodowy: błąd rachunkowy wraca do stycznia, reszta zostaje w lutym (art. 14 ust. 1m ustawy o PIT).
    for (const zapisana of [null, 'blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc']) {
      for (const [przyczyna, styczen, luty] of [['blad_rachunkowy', 9_000, 0], ['blad_w_dniu_sprzedazy', 10_000, -1_000], ['nowa_okolicznosc', 10_000, -1_000]] as const) {
        const b = baza(zapisana);
        expect(await zapisz(b, przyczyna)).toEqual({ success: true });
        const opis = `${zapisana} -> ${przyczyna}`;
        for (const zKsiegi of [zEwidencji, zKpir]) expect([await zKsiegi(b, '2027-01'), await zKsiegi(b, '2027-02')], opis).toEqual([styczen, luty]);
        expect(await zVat(b, '2027-01'), opis).toEqual([['FV-1', undefined]]);
        expect(await zVat(b, '2027-02'), opis).toEqual([['KOR-1', przyczyna]]);
      }
    }
  });

  it('odpowiedź sprzeczna z danymi (błędny NIP bez wyzerowania, cofnięcie bez wcześniejszej korekty): brak w księgach i odmowa VAT w tych samych miesiącach', async () => {
    for (const przyczyna of ['bledny_nip', 'cofniecie_korekty']) {
      const b = baza('nowa_okolicznosc');
      expect(await zapisz(b, przyczyna)).toEqual({ success: true });
      for (const miesiac of ['2027-01', '2027-02', '2027-03']) {
        const odmowa = (await zVat(b, miesiac)) === 'odmowa';
        expect([await zEwidencji(b, miesiac) === 'brak', await zKpir(b, miesiac) === 'brak', odmowa], `${przyczyna}, ${miesiac}`).toEqual(Array(3).fill(miesiac !== '2027-03'));
      }
    }
  });

  it('korekta ze stycznia do sprzedaży z grudnia: księgi ujmują ją w roku sprzedaży, a VAT liczy w styczniu, bez odmowy w żadnym roku', async () => {
    const b: Baza = {
      faktury: [faktura('fv-1', '2026-12-15', 10_000), korekta('kor-1', '2027-01-10', -1_000, 'fv-1', 'nowa_okolicznosc')],
      odpowiedzi: [{ ...odp('kor-1'), odpowiedz: { okolicznosci: 'nie', przyczyna: 'blad_rachunkowy' } }],
    };
    for (const zKsiegi of [zEwidencji, zKpir]) expect([await zKsiegi(b, '2026-12'), await zKsiegi(b, '2027-01')]).toEqual([9_000, 0]);
    expect([await zVat(b, '2026-12'), await zVat(b, '2027-01')]).toEqual([[['FV-1', undefined]], [['KOR-1', 'blad_rachunkowy']]]);
    // Ta sama korekta z odpowiedzią, której księgi nie przyjęły: brak i odmowa w obu latach.
    b.odpowiedzi = [{ ...odp('kor-1'), odpowiedz: { okolicznosci: 'tak', przyczyna: 'blad_rachunkowy' } }];
    for (const miesiac of ['2026-12', '2027-01']) expect([await zEwidencji(b, miesiac), await zKpir(b, miesiac), await zVat(b, miesiac)]).toEqual(['brak', 'brak', 'odmowa']);
  });

  it('odpowiedź, której księgi nie przyjęły: VAT też jej nie liczy, tylko odmawia w tych samych miesiącach i odsyła do braku', async () => {
    const odpowiedz = (b: Baza, z: Record<string, string>): Baza => ({ ...b, odpowiedzi: [...(b.odpowiedzi ?? []), { ...odp('kor-1'), odpowiedz: { okolicznosci: 'nie', ...z } }] });
    const wGore = (zapisana: string) => ({ ...baza(zapisana), faktury: [faktura('fv-1', '2027-01-15', 10_000), korekta('kor-1', '2027-02-10', 1_000, 'fv-1', zapisana)] });
    const zerowanie = [faktura('fv-1', '2027-01-15', 10_000), korekta('kor-1', '2027-02-10', -10_000, 'fv-1', 'nowa_okolicznosc'), nowa('fv-2', '2027-02-10', 10_000, '2027-01-15')];
    const przywraca = [faktura('fv-1', '2027-01-15', 10_000), korekta('kor-0', '2027-02-05', -1_000, 'fv-1', 'nowa_okolicznosc'), korekta('kor-1', '2027-02-20', 1_000, 'fv-1', 'blad_rachunkowy')];
    const przypadki: [string, Baza][] = [
      ['nowa faktura to ta sama sprzedaż', odpowiedz({ faktury: zerowanie }, { przyczyna: 'blad_w_dniu_sprzedazy', nowa: 'tak' })],
      ['nie wiadomo, czy to ta sama sprzedaż', odpowiedz({ faktury: zerowanie }, { przyczyna: 'blad_w_dniu_sprzedazy', nowa: 'nie_wiem' })],
      ['zaszła szczególna okoliczność', odpowiedz(wGore('blad_w_dniu_sprzedazy'), { przyczyna: 'nowa_okolicznosc', okolicznosci: 'tak' })],
      ['przyczyna niezgodna z kwotami', odpowiedz({ faktury: przywraca, odpowiedzi: [odp('kor-0')] }, { przyczyna: 'nowa_okolicznosc' })],
    ];
    for (const [opis, b] of przypadki) {
      for (const miesiac of ['2027-01', '2027-02']) {
        expect([await zEwidencji(b, miesiac), await zKpir(b, miesiac), await zVat(b, miesiac)], `${opis}, ${miesiac}`).toEqual(['brak', 'brak', 'odmowa']);
      }
      expect(await zVat(b, '2027-03'), opis).toEqual([]);
      await expect(fetchInvoicesForExport({ tenantId: FIRMA, periodStart: '2027-02-01', periodEnd: '2027-02-28', direction: 'issued', okresVat: true } as never, klient(b) as never)).rejects.toThrow(/KOR-1.*ma brak.*w Księgowości/);
    }
    // Ta sama korekta w górę bez szczególnych okoliczności: księgi i VAT liczą ją w lutym.
    const przyjeta = odpowiedz(wGore('blad_w_dniu_sprzedazy'), { przyczyna: 'nowa_okolicznosc' });
    expect([await zEwidencji(przyjeta, '2027-02'), await zKpir(przyjeta, '2027-02'), await zVat(przyjeta, '2027-02')]).toEqual([1_000, 1_000, [['KOR-1', 'nowa_okolicznosc']]]);
  });

  it('nieudany odczyt ksiąg to błąd do ponowienia, a nie odmowa z powodem „brak w Księgowości”', async () => {
    const b = { ...baza('nowa_okolicznosc'), odpowiedzi: [{ ...odp('kor-1'), odpowiedz: { okolicznosci: 'nie', przyczyna: 'blad_rachunkowy' } }] };
    const dobry = klient(b) as unknown as { from(t: string): unknown };
    // Tabela, której VAT sam nie czyta, a odczyt roku tak.
    const zepsuty = { ...dobry, from: (t: string) => { if (t === 'zaliczki_wykonanie') throw new Error('przerwane połączenie'); return dobry.from(t); } };
    const odczyt = fetchInvoicesForExport({ tenantId: FIRMA, periodStart: '2027-02-01', periodEnd: '2027-02-28', direction: 'issued', okresVat: true } as never, zepsuty as never);
    const blad = await odczyt.catch((e: unknown) => e as Error);
    expect(blad).toBeInstanceOf(Error);
    expect(blad).not.toBeInstanceOf(SpornaKorektaVatError);
    expect((blad as Error).message).toContain('Nie udało się sprawdzić korekt w księgach za 2027');
  });

  it('korekta w euro z odpowiedzią inną niż na niej: reguła jest tylko dla złotych, więc brak w księgach i odmowa VAT', async () => {
    const b: Baza = { ...baza('nowa_okolicznosc'), odpowiedzi: [{ ...odp('kor-1'), odpowiedz: { okolicznosci: 'nie', przyczyna: 'blad_rachunkowy' } }] };
    b.faktury = b.faktury.map((f) => (f.id === 'fv-2' ? f : { ...f, currency: 'EUR' }));
    const e = await czytajEwidencje(klient(b), FIRMA, 2027, { kwotyDlaBiura: true, kurs: async () => ({ found: false, reason: 'no_table_before' }) });
    if (!e.ok) throw new Error(e.komunikat);
    expect(e.ewidencja.braki.filter((x) => x.dokument === 'KOR-1').map((x) => [x.dzien.slice(0, 7), x.komunikat.includes('w innej walucie niż złoty')])).toEqual([['2027-01', true], ['2027-02', true]]);
    expect([await zVat(b, '2027-01'), await zVat(b, '2027-02')]).toEqual(['odmowa', 'odmowa']);
  });

  it('nieznana faktura i błąd rachunkowy w firmie z zaliczkami: brak w każdym możliwym miesiącu obu ksiąg, bez kwoty korekty', async () => {
    const inna = korekta('kor-2', '2027-03-20', -100, 'fv-1', 'nowa_okolicznosc');
    for (const dodatkowe of [[], [inna]]) {
      const b: Baza = {
        faktury: [faktura('fv-1', '2027-01-15', 10_000), faktura('zal', '2027-01-20', 500, { invoice_kind: 'advance', invoice_type: 'ZAL' }), korekta('kor-1', '2027-03-10', -1_000, 'nieznana', 'blad_rachunkowy'), ...dodatkowe],
        odpowiedzi: [odp('kor-1'), odp('kor-2')],
      };
      for (const k of [(await ewidencja(b)).ewidencja, (await kpir(b)).kpir]) {
        expect(k.braki.filter((x) => x.dokument === 'KOR-1').map((x) => x.dzien.slice(0, 7)).sort()).toEqual(['2027-01', '2027-02', '2027-03']);
        expect(k.wiersze.map((w) => w.dowod)).not.toContain('KOR-1');
      }
    }
  });

  it('dwie korekty z jednego dnia bez chwili przyjęcia w KSeF: zła kolejność daje brak, nigdy kwotę w złym miesiącu', async () => {
    const b: Baza = {
      faktury: [faktura('fv-1', '2027-01-15', 10_000), korekta('b-zmiana', '2027-02-10', -1_000, 'fv-1', 'nowa_okolicznosc'), korekta('a-cofniecie', '2027-02-10', 1_000, 'fv-1', 'cofniecie_korekty')],
      odpowiedzi: [odp('b-zmiana'), odp('a-cofniecie')],
    };
    expect([await zEwidencji(b, '2027-02'), await zKpir(b, '2027-02')]).toEqual(['brak', 'brak']);
  });
});

describe('R-0031-v5: błędny NIP nabywcy niczego nie zmienia', () => {
  const styczen = faktura('fv-1', '2027-01-15', 10_000);
  const inna = faktura('fv-luty', '2027-02-20', 3_000);
  const zerowanie = korekta('kor-1', '2027-02-10', -10_000, 'fv-1', 'bledny_nip');
  const baza = (...faktury: Wiersz[]): Baza => ({ faktury: [styczen, inna, zerowanie, ...faktury], odpowiedzi: [odp('kor-1')] });

  it('korekta do zera i nowa faktura na te same kwoty: KPiR za styczeń 10 000 zł, za luty 3 000 zł', async () => {
    const b = baza(nowa('fv-2', '2027-02-10', 10_000, '2027-01-15'));
    expect([await zKpir(b, '2027-01'), await zKpir(b, '2027-02')]).toEqual([10_000, 3_000]);
    expect([await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02')]).toEqual([10_000, 3_000]);
    const { kpir: k } = await kpir(b);
    expect(k.pominiete.map((p) => [p.numer, p.powod.includes('nowa faktura FV-2')]).sort()).toEqual([['FV-2', true], ['KOR-1', true]]);
  });

  const NOWA = ['2027-02-10', 10_000, '2027-01-15'] as const;
  it.each<[string, Wiersz[]]>([
    ['inne kwoty na nowej fakturze', [nowa('fv-2', '2027-02-10', 9_000, '2027-01-15')]],
    ['brak nowej faktury', []],
    ['inny dzień sprzedaży', [nowa('fv-2', '2027-02-10', 10_000, '2027-01-16')]],
    ['dwie takie faktury', [nowa('fv-2', ...NOWA), nowa('fv-3', ...NOWA)]],
    ['ten sam NIP', [nowa('fv-2', ...NOWA, { buyer_data: { nip: NIP } })]],
    ['nowa faktura sprzed korekty', [nowa('fv-2', '2027-02-09', 10_000, '2027-01-15')]],
    ['nowa faktura nieprzyjęta w KSeF', [nowa('fv-2', ...NOWA, { ksef_status: 'rejected' })]],
  ])('%s: brak w obu miesiącach, nigdy kwota', async (_, faktury) => {
    const b = baza(...faktury);
    expect([await zKpir(b, '2027-01'), await zKpir(b, '2027-02'), await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02')]).toEqual(['brak', 'brak', 'brak', 'brak']);
  });

  it('nowa faktura na te same sumy, ale z innymi stawkami ryczałtu albo bez kwoty VAT: brak z powodem, a przy innej przyczynie pytanie o tę fakturę', async () => {
    const poz = (faktury: [string, [number, number | null][]][]) => faktury.flatMap(([id, l]) => l.map(([net_amount, ryczalt_rate], i) => ({ id: `${id}-${i}`, invoice_id: id, net_amount, ryczalt_rate })));
    const fv2 = nowa('fv-2', '2027-02-10', 10_000, '2027-01-15');
    const zeStawkami = (nowe: [number, number | null][]): Baza => ({ ...baza(fv2), pozycje: poz([['fv-1', [[4_000, 3], [6_000, 12]]], ['fv-2', nowe]]) as Wiersz[] });
    expect(await zEwidencji(zeStawkami([[6_000, 12], [4_000, 3]]), '2027-01')).toBe(10_000);
    const bezVat: Baza[] = [baza({ ...fv2, vat_total: null }), { ...baza(fv2), faktury: [{ ...styczen, vat_total: null }, inna, zerowanie, fv2] }];
    for (const [b, powod] of [[zeStawkami([[6_000, 3], [4_000, 12]]), 'stawkach ryczałtu'], [zeStawkami([[10_000, 3]]), 'stawkach ryczałtu'], ...bezVat.map((x) => [x, 'nie ma zapisanej kwoty VAT'] as const)] as const) {
      const { ewidencja: e } = await ewidencja(b);
      expect(e.braki.filter((x) => x.dokument === 'KOR-1').map((x) => [x.dzien.slice(0, 7), x.komunikat.includes(powod)])).toEqual([['2027-01', true], ['2027-02', true]]);
      // Klient wskazał inną przyczynę: ta sama nowa faktura może być drugim przychodem, więc program o nią pyta.
      const inaczej: Baza = { ...b, faktury: b.faktury.map((f) => (f.id === 'kor-1' ? { ...f, correction_cause: 'nowa_okolicznosc' } : f)) };
      expect((await ewidencja(inaczej)).pytania).toMatchObject([{ dotyczyId: 'kor-1', oNowa: 'FV-2' }]);
    }
  });

  it('nowa faktura po błędnym NIP z własną korektą: pytanie o jej okres zostaje, bo korekta na nie czeka', async () => {
    const czynsz = faktura('czynsz', '2027-03-05', 8_000);
    const b: Baza = {
      profil: 'najem',
      faktury: [czynsz, korekta('kor-1', '2027-10-05', -8_000, 'czynsz', 'bledny_nip'), nowa('nowa', '2027-10-05', 8_000, '2027-03-05'), korekta('kor-2', '2027-11-10', -500, 'nowa', 'nowa_okolicznosc')],
      odpowiedzi: [{ id: 'o-doby', tenant_id: FIRMA, rodzaj: 'noclegi', dotyczy: 'firma', dotyczy_id: FIRMA, odpowiedz: { doby: 'nie' } }, { id: 'ok-czynsz', tenant_id: FIRMA, rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczy_id: 'czynsz', odpowiedz: { okres: 'wystawienia' } }, odp('kor-1')],
    };
    const w = await ewidencja(b);
    expect(w.ewidencja.braki.some((x) => x.dokument === 'KOR-2' && x.komunikat.includes('Pytanie o okres'))).toBe(true);
    expect(w.pytania.map((p) => `${p.rodzaj}:${p.dotyczyId}`)).toContain('okres_uslugi:nowa');
    expect((await ewidencja({ ...b, faktury: b.faktury.slice(0, 3) })).pytania.map((p) => p.dotyczyId)).not.toContain('nowa');
  });

  it('jedna nowa faktura nie zastępuje dwóch wyzerowanych', async () => {
    const b = baza(nowa('fv-2', ...NOWA), faktura('fv-b', '2027-01-15', 10_000), korekta('kor-b', '2027-02-10', -10_000, 'fv-b', 'bledny_nip'));
    b.odpowiedzi!.push(odp('kor-b'));
    expect([await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02')]).toEqual(['brak', 'brak']);
  });

  it('korekta i nowa faktura z następnego roku nie zmieniają roku sprzedaży', async () => {
    const b: Baza = {
      faktury: [faktura('fv-1', '2026-12-15', 10_000), korekta('kor-1', '2027-02-10', -10_000, 'fv-1', 'bledny_nip'), nowa('fv-2', '2027-02-10', 10_000, '2026-12-15')],
      odpowiedzi: [odp('kor-1')],
    };
    expect([await zEwidencji(b, '2026-12'), await zEwidencji(b, '2027-02')]).toEqual([10_000, 0]);
  });
});

describe('R-0031-v5: cofnięcie wcześniejszej korekty', () => {
  const styczen = faktura('fv-1', '2027-01-15', 4_000);
  const luty = faktura('fv-2', '2027-02-05', 3_000);

  it('korekta -800 zł ujęta w lutym i jej cofnięcie w lutym: ryczałt za styczeń 340 zł, za luty 255 zł', async () => {
    const b: Baza = {
      faktury: [styczen, luty, korekta('kor-1', '2027-02-10', -800, 'fv-1', 'nowa_okolicznosc'), korekta('kor-2', '2027-02-17', 800, 'fv-1', 'cofniecie_korekty')],
      odpowiedzi: [odp('kor-1'), odp('kor-2')],
    };
    expect([await ryczalt(b, '2027-01'), await ryczalt(b, '2027-02')]).toEqual([340, 255]);
  });

  const dane = (przyczynaPierwszej: string, omylka?: string): Baza => ({
    faktury: [styczen, luty, korekta('kor-1', '2027-02-10', -800, 'fv-1', przyczynaPierwszej), korekta('kor-2', '2027-04-17', 800, 'fv-1', 'cofniecie_korekty')],
    odpowiedzi: [odp('kor-1'), odp('kor-2', omylka ? { omylka } : {})],
  });
  const miesiace = async (b: Baza) => [await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02'), await zEwidencji(b, '2027-04')];

  it('cofana korekta była oczywistą omyłką: cofnięcie wchodzi w miesiącu, w którym ją ujęto', async () => {
    expect(await miesiace(dane('nowa_okolicznosc', 'tak'))).toEqual([4_000, 3_000, 0]);
    expect(await miesiace(dane('blad_rachunkowy', 'tak'))).toEqual([4_000, 3_000, 0]);
  });

  it('cofana korekta nie była oczywistą omyłką: cofnięcie wchodzi w miesiącu swojego wystawienia', async () => {
    expect(await miesiace(dane('nowa_okolicznosc', 'nie'))).toEqual([4_000, 2_200, 800]);
  });

  it('cofana korekta czeka na odpowiedź: jej miesiąca nie znamy, więc cofnięcie też ma brak, a nie kwotę', async () => {
    const b = dane('nowa_okolicznosc', 'tak');
    b.odpowiedzi = b.odpowiedzi!.slice(1);
    expect(await miesiace(b)).toEqual(['brak', 'brak', 'brak']);
    expect((await ewidencja(b)).ewidencja.braki.find((x) => x.dokument === 'KOR-2')!.komunikat).toContain('której miesiąc nie jest jeszcze ustalony');
  });

  it.each([undefined, 'nie_wiem'])('odpowiedź o omyłkę %s: brak w miesiącu cofanej korekty i cofnięcia', async (omylka) => {
    expect((await miesiace(dane('nowa_okolicznosc', omylka))).slice(1)).toEqual(['brak', 'brak']);
  });
});

describe('R-0031-v5 i R-0075-v7: trzy dotychczasowe przyczyny jak przedtem', () => {
  it('błąd rachunkowy -1 000 zł do sprzedaży za 5 000 zł ze stycznia, wystawiony w lutym: w styczniu 4 000 zł', async () => {
    const b: Baza = { faktury: [faktura('fv-1', '2027-01-15', 5_000), korekta('kor-1', '2027-02-10', -1_000, 'fv-1', 'blad_rachunkowy')], odpowiedzi: [odp('kor-1')] };
    expect([await zKpir(b, '2027-01'), await zKpir(b, '2027-02'), await zEwidencji(b, '2027-01')]).toEqual([4_000, 0, 4_000]);
  });

  it.each(['blad_w_dniu_sprzedazy', 'nowa_okolicznosc'])('%s: korekta +500 zł z 10.04.2027 do faktury z lutego to kwiecień: w KPiR 500 zł, ryczałt 43 zł', async (przyczyna) => {
    const b: Baza = { faktury: [faktura('fv-1', '2027-02-15', 5_000), korekta('kor-1', '2027-04-10', 500, 'fv-1', przyczyna)], odpowiedzi: [odp('kor-1')] };
    expect([await zKpir(b, '2027-04'), await ryczalt(b, '2027-04'), await zEwidencji(b, '2027-02')]).toEqual([500, 43, 5_000]);
  });
});

describe('R-0039-v4: najem na ryczałcie', () => {
  const wczesniej = faktura('wczesniej', '2027-02-10', 96_000);
  const marzec = faktura('czynsz-3', '2027-03-10', 8_000);
  const pazdziernik = faktura('czynsz-10', '2027-10-05', 8_000);
  const okresy = ['wczesniej', 'czynsz-3', 'czynsz-10'].map((id) => okres(id, 'wystawienia'));

  it('błędny NIP najemcy: ryczałt za październik 1 000 zł, a o okres nowej faktury program nie pyta', async () => {
    const b: Baza = {
      profil: 'najem', odpowiedzi: [...okresy, odp('kor-1')],
      faktury: [wczesniej, marzec, pazdziernik, korekta('kor-1', '2027-10-12', -8_000, 'czynsz-3', 'bledny_nip'), nowa('czynsz-3b', '2027-10-12', 8_000, '2027-03-10')],
    };
    expect([await ryczalt(b, '2027-10'), await zEwidencji(b, '2027-03')]).toEqual([1_000, 8_000]);
    expect((await ewidencja(b)).pytania.map((p) => p.dotyczyId)).not.toContain('czynsz-3b');
  });

  it('inna korekta czynszu wchodzi w miesiącu wystawienia, także w firmie prowadzonej przez biuro', async () => {
    const b: Baza = { profil: 'najem', odpowiedzi: [...okresy, odp('kor-1')], faktury: [marzec, korekta('kor-1', '2027-05-12', -500, 'czynsz-3', 'nowa_okolicznosc')] };
    for (m.biuro of [false, true]) expect([await zEwidencji(b, '2027-03'), await zEwidencji(b, '2027-05')]).toEqual([8_000, -500]);
  });
});

describe('nowa przyczyna zapisana na samej korekcie (00293)', () => {
  // Kwoty po odpowiedzi, z przyczyną w tej samej kolumnie, sprawdzają sekcje „błędny NIP nabywcy” i „cofnięcie wcześniejszej korekty” wyżej.
  it.each([['bledny_nip', -1_000], ['bledny_nip', 1_000], ['cofniecie_korekty', -1_000], ['cofniecie_korekty', 1_000]] as const)('%s na %i zł bez odpowiedzi: brak z pytaniem w obu księgach, w miesiącu sprzedaży i wystawienia, nigdy kwota', async (przyczyna, netto) => {
    const b: Baza = { faktury: [faktura('fv-1', '2027-01-15', 5_000), korekta('kor-1', '2027-03-10', netto, 'fv-1', przyczyna)] };
    for (const licz of [zEwidencji, zKpir]) expect([await licz(b, '2026-12'), await licz(b, '2027-01'), await licz(b, '2027-03'), await licz(b, '2027-04')]).toEqual([0, 'brak', 'brak', 0]);
    for (const w of [await ewidencja(b), await kpir(b)]) expect(w.pytania.map((p) => `${p.rodzaj}:${p.dotyczyId}`)).toContain('korekta:kor-1');
    // Żadna z tych kwot nie zeruje faktury ani nie cofa wcześniejszej korekty, więc sama odpowiedź „nic z listy” kwoty nie daje.
    b.odpowiedzi = [odp('kor-1')];
    for (const licz of [zEwidencji, zKpir]) expect([await licz(b, '2027-01'), await licz(b, '2027-03')]).toEqual(['brak', 'brak']);
  });
});

describe('korekta pobrana z KSeF, bez przyczyny', () => {
  const styczen = faktura('fv-1', '2027-01-15', 5_000);
  const kor = zImportu('kor-1', '2027-02-10', -1_000, ['fv-1']);

  it('brak z numerem i pytaniem w KPiR i w ewidencji, w miesiącu sprzedaży i wystawienia; po odpowiedzi kwoty liczą się od nowa', async () => {
    const b: Baza = { faktury: [styczen, kor] };
    for (const { braki, pytania } of [{ ...(await ewidencja(b)).ewidencja, ...(await ewidencja(b)) }, { ...(await kpir(b)).kpir, ...(await kpir(b)) }].map((w) => ({ braki: w.braki, pytania: w.pytania }))) {
      expect(braki.map((x) => [x.dokument, x.dzien])).toEqual([['KOR-1', '2027-01-15'], ['KOR-1', '2027-02-10']]);
      expect(braki[1].komunikat).toMatch(/^Korekta KOR-1 z 10\.02\.2027 nie ma podanej przyczyny.*luty 2027.*na jej stronie w FaktWay w przeglądarce/);
      for (const miesiac of ['2027-01', '2027-02']) {
        expect(pytaniaMiesiaca(pytania, miesiac).map(pytanieDlaTelefonu)).toMatchObject([
          { rodzaj: 'korekta', dotyczy: 'faktura', dotyczyId: 'kor-1', tytul: 'Korekta KOR-1 z 10.02.2027', odpowiedz: null, pola: [{ klucz: 'przyczyna', rodzaj: 'wybor' }, { klucz: 'okolicznosci', rodzaj: 'wybor' }] },
        ]);
      }
    }
    const po = (przyczyna: string) => ({ ...b, odpowiedzi: [odp('kor-1', { przyczyna })] });
    expect([await zKpir(po('blad_rachunkowy'), '2027-01'), await zKpir(po('blad_rachunkowy'), '2027-02')]).toEqual([4_000, 0]);
    expect([await zKpir(po('nowa_okolicznosc'), '2027-01'), await zEwidencji(po('nowa_okolicznosc'), '2027-02')]).toEqual([5_000, -1_000]);
    expect((await ewidencja(po('blad_rachunkowy'))).pytania.map(pytanieDlaTelefonu)).toMatchObject([{ odpowiedz: { przyczyna: 'blad_rachunkowy' }, odpowiedzTekst: 'Błąd rachunkowy albo oczywista omyłka; szczególne okoliczności: nie' }]);
  });

  it('korekta z następnego roku cofnięta odpowiedzią do roku sprzedaży', async () => {
    const b: Baza = { faktury: [faktura('fv-1', '2026-12-15', 5_000), zImportu('kor-1', '2027-02-10', -1_000, ['fv-1'])] };
    expect([await zEwidencji(b, '2026-12'), await zEwidencji(b, '2027-02')]).toEqual(['brak', 'brak']);
    b.odpowiedzi = [odp('kor-1', { przyczyna: 'blad_rachunkowy' })];
    expect([await zEwidencji(b, '2026-12'), await zEwidencji(b, '2027-02')]).toEqual([4_000, 0]);
  });

  it('firma prowadzona przez biuro: składka zdrowotna liczy się po odpowiedzi, a zatwierdzony miesiąc pokazuje jej zmianę', async () => {
    m.biuro = true;
    const b: Baza = { profil: 'skala', faktury: [faktura('fv-1', '2027-01-15', 50_000), zImportu('kor-1', '2027-02-10', -20_000, ['fv-1'])], rozliczenia: [] };
    const zaLuty = async () => {
      const dane = await czytajTenMiesiac(klient(b), FIRMA, '2027-02', { odbiorca: { biuro: 'pracownik' } });
      if (!dane.ok) return dane.braki.join(' ');
      return doZatwierdzenia(dane).find((p) => p.rodzaj === 'zdrowotna') ?? null;
    };
    expect(JSON.stringify(await zaLuty())).not.toContain('kwotaGr');
    b.odpowiedzi = [odp('kor-1', { przyczyna: 'nowa_okolicznosc' })];
    const przed = (await zaLuty()) as { kwotaGr: number; wejsciaHash: string };
    expect(przed.kwotaGr).toBeGreaterThan(0);
    b.rozliczenia = [{
      id: 'r1', tenant_id: FIRMA, okres: '2027-02-01', rodzaj: 'zdrowotna', wersja: 1, kwota_gr: przed.kwotaGr, termin: '2027-03-22', status: 'zatwierdzone',
      wejscia_hash: przed.wejsciaHash, zatwierdzone_o: '2027-03-01T10:00:00Z', zaplacone_o: null, spoleczne_bez_fp: null,
    }];
    expect(await zaLuty()).toBeNull();
    b.odpowiedzi = [odp('kor-1', { przyczyna: 'blad_rachunkowy' })];
    expect(((await zaLuty()) as { kwotaGr: number }).kwotaGr).toBeLessThan(przed.kwotaGr);
  });

  it('ekran biura przy ryczałcie: zamiast wyjątku jest brak składki zdrowotnej od miesiąca sprzedaży, a po odpowiedzi kwota', async () => {
    m.biuro = true;
    const b: Baza = { profil: 'ryczalt', faktury: [faktura('fv-1', '2026-10-15', 5_000), zImportu('kor-1', '2026-11-10', -1_000, ['fv-1'])] };
    const zdrowotna = async (miesiac: string) => {
      const dane = await czytajTenMiesiac(klient(b), FIRMA, miesiac, { odbiorca: { biuro: 'pracownik' } });
      if (!dane.ok) throw new Error(dane.braki.join(' '));
      // Reszta danych ekranu jak w firmie, którą biuro prowadzi w FaktWay od stycznia i która nie ma zaliczek.
      return kwotyKlienta({ ...dane, przychodOdStycznia: { stan: 'znany' }, zaliczkiBezDnia: { stan: 'odczytane', niesprawdzone: [] } }).find((p) => p.rodzaj === 'zdrowotna');
    };
    for (const miesiac of ['2026-10', '2026-11', '2026-12']) expect(await zdrowotna(miesiac), miesiac).toMatchObject({ stan: 'brak', miesiacBraku: '2026-10' });
    b.odpowiedzi = [odp('kor-1', { przyczyna: 'nowa_okolicznosc' })];
    for (const miesiac of ['2026-10', '2026-11', '2026-12']) expect(await zdrowotna(miesiac), miesiac).toMatchObject({ stan: 'kwota' });
  });
});

describe('korekta z przełomu roku (pytanie 3 z Z-035)', () => {
  it('bez odpowiedzi składki zdrowotnej nie ma także w następnych miesiącach, bo zależą od przychodu od początku roku', async () => {
    const b: Baza = {
      profil: 'skala',
      faktury: [faktura('fv-1', '2026-12-15', 5_000), faktura('fv-2', '2027-03-10', 7_000), korekta('kor-1', '2027-01-12', -1_000, 'fv-1', null)],
    };
    const zdrowotna = async (miesiac: string) => {
      const dane = await czytajTenMiesiac(klient(b), FIRMA, miesiac, { odbiorca: { biuro: 'pracownik' } });
      const p = dane.ok ? doZatwierdzenia(dane).find((x) => x.rodzaj === 'zdrowotna') : null;
      return p ? 'kwota' : 'brak';
    };
    for (const miesiac of ['2027-01', '2027-02', '2027-03']) expect(await zdrowotna(miesiac), miesiac).toBe('brak');
    b.odpowiedzi = [odp('kor-1', { przyczyna: 'nowa_okolicznosc' })];
    for (const miesiac of ['2027-01', '2027-02', '2027-03']) expect(await zdrowotna(miesiac), miesiac).toBe('kwota');
  });
});

describe('przełom lat: korekta jest w dokładnie jednym roku, a brak w każdym miesiącu, do którego może należeć', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-01-15T10:00:00Z') }));
  afterEach(() => void vi.useRealTimers());

  const miesiace = async (b: Baza, lista: string[]) => Promise.all(lista.map((x) => zEwidencji(b, x)));

  it('cofnięcie wystawione rok po cofanej korekcie wchodzi w jej miesiącu, a bez odpowiedzi o omyłkę jest tam brak', async () => {
    const b: Baza = {
      faktury: [faktura('fv-1', '2026-12-15', 4_000), faktura('fv-2', '2027-03-05', 3_000), korekta('kor-1', '2027-03-10', -800, 'fv-1', 'nowa_okolicznosc'), korekta('kor-2', '2028-04-17', 800, 'fv-1', 'cofniecie_korekty')],
      odpowiedzi: [odp('kor-1'), odp('kor-2', { omylka: 'tak' })],
    };
    expect(await miesiace(b, ['2026-12', '2027-03', '2028-04'])).toEqual([4_000, 3_000, 0]);
    expect([await zKpir(b, '2027-03'), await zKpir(b, '2028-04')]).toEqual([3_000, 0]);
    b.odpowiedzi = [odp('kor-1'), odp('kor-2')];
    expect(await miesiace(b, ['2026-12', '2027-03', '2028-04'])).toEqual(['brak', 'brak', 'brak']);
  });

  it('czynsz z grudnia za styczeń: późna korekta i nowa faktura po błędnym NIP są widoczne w roku końca okresu', async () => {
    const czynsz = faktura('czynsz', '2026-12-20', 8_000);
    const b = (...faktury: Wiersz[]): Baza => ({ profil: 'najem', faktury: [czynsz, ...faktury], odpowiedzi: [okres('czynsz', 'nastepny')] });
    const blad = b(zImportu('kor-1', '2028-03-10', -500, ['czynsz']));
    expect(await miesiace(blad, ['2027-01', '2028-03'])).toEqual(['brak', 'brak']);
    blad.odpowiedzi!.push(odp('kor-1', { przyczyna: 'blad_rachunkowy' }));
    expect(await miesiace(blad, ['2026-12', '2027-01', '2028-03'])).toEqual([0, 7_500, 0]);
    const nip = b(korekta('kor-1', '2028-03-10', -8_000, 'czynsz', 'bledny_nip'), nowa('nowa', '2028-03-10', 8_000, '2026-12-20'));
    nip.odpowiedzi!.push(odp('kor-1'));
    expect(await miesiace(nip, ['2026-12', '2027-01', '2028-03'])).toEqual([0, 8_000, 0]);
    expect((await ewidencja(nip)).pytania.map((p) => p.dotyczyId)).not.toContain('nowa');
    // Usługa za okres inna niż czynsz: brak także w miesiącu końca okresu.
    const usluga: Baza = { profil: 'ryczalt', faktury: [{ ...czynsz, recurring_period: '2026-12' }, korekta('kor-1', '2028-03-10', -500, 'czynsz', 'nowa_okolicznosc')], odpowiedzi: [okres('czynsz', 'nastepny'), odp('kor-1')] };
    expect(await miesiace(usluga, ['2027-01', '2028-03'])).toEqual(['brak', 'brak']);
  });

  it('niezmiennik: dowolne dni sprzedaży, korekty i cofnięcia przez cztery lata', async () => {
    const dzien = (n: number) => new Date(Date.parse('2026-01-01') + n * 86_400_000).toISOString().slice(0, 10);
    const LATA = [2026, 2027, 2028, 2029];
    const przyczyna = fc.constantFrom('blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc');
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 600 }), fc.integer({ min: 1, max: 400 }), fc.integer({ min: 1, max: 400 }), przyczyna, fc.constantFrom('tak', 'nie'), async (sprzedaz, doKorekty, doCofniecia, p, omylka) => {
        const [dFv, dKor, dCof] = [dzien(sprzedaz), dzien(sprzedaz + doKorekty), dzien(sprzedaz + doKorekty + doCofniecia)];
        const faktury = [faktura('fv', dFv, 4_000), korekta('k', dKor, -800, 'fv', p), korekta('c', dCof, 800, 'fv', 'cofniecie_korekty')];
        const ujeta = p === 'blad_rachunkowy' ? dFv : dKor;
        const wiersze: [string, string][] = [];
        const zBrakiem = new Set<string>();
        for (const rok of LATA) {
          const po = (await ewidencja({ faktury, odpowiedzi: [odp('k'), odp('c', { omylka })] }, rok)).ewidencja;
          expect(po.braki).toEqual([]);
          wiersze.push(...po.wiersze.map((w): [string, string] => [w.dowod, w.dataPrzychodu.slice(0, 7)]));
          for (const x of (await ewidencja({ faktury }, rok)).ewidencja.braki) zBrakiem.add(`${x.dokument} ${x.dzien.slice(0, 7)}`);
        }
        expect(wiersze.sort()).toEqual([['C', (omylka === 'tak' ? ujeta : dCof).slice(0, 7)], ['FV', dFv.slice(0, 7)], ['K', ujeta.slice(0, 7)]]);
        // Bez odpowiedzi brak stoi w każdym miesiącu, do którego korekta trafia po odpowiedzi.
        for (const [dowod, x] of [['K', dFv], ['K', dKor], ['C', dFv], ['C', dCof]]) expect(zBrakiem).toContain(`${dowod} ${x.slice(0, 7)}`);
      }),
      { numRuns: 40 },
    );
  }, 20_000);
});

describe('zamknięta lista: każdy inny przypadek daje brak z powodem, nigdy kwotę', () => {
  const FV = faktura('fv-1', '2027-01-15', 5_000);
  const KOR = korekta('kor-1', '2027-02-10', -1_000, 'fv-1', 'nowa_okolicznosc');
  const zmien = (w: Wiersz, z: Dane): Wiersz => ({ ...w, ...z });
  const pozycja = (name: string, unitPriceNet: number) => ({ name, unit: 'szt.', quantity: 1, unitPriceNet, vatRate: '23' });
  const przedPo = (linesBefore: object[], linesAfter: object[]) => ({ special_data: { correctionData: { correctionType: 'before_after', linesBefore, linesAfter } } });
  const pierwsza = korekta('kor-0', '2027-01-20', -500, 'fv-1', 'nowa_okolicznosc');

  it('punkt odniesienia: ten sam zestaw bez wad daje kwotę', async () => {
    const b: Baza = { faktury: [FV, zmien(KOR, przedPo([pozycja('A', 3_000), pozycja('B', 2_000)], [pozycja('A', 2_000), pozycja('B', 2_000)]))], odpowiedzi: [odp('kor-1')] };
    expect([await zEwidencji(b, '2027-02'), await zKpir(b, '2027-02')]).toEqual([-1_000, -1_000]);
  });

  it.each<[string, RegExp, Baza]>([
    ['nieznana faktura pierwotna', /której FaktWay nie rozpoznaje/, { faktury: [zmien(KOR, { parent_invoice_id: 'nie-ma' })] }],
    ['korekta kilku faktur', /kilka faktur naraz/, { faktury: [FV, faktura('fv-2', '2027-01-16', 100), zImportu('kor-1', '2027-02-10', -1_000, ['fv-1', 'fv-2'])] }],
    ['faktura rozliczająca', /zaliczkową albo rozliczającą/, { faktury: [zmien(FV, { invoice_kind: 'final', invoice_type: 'ROZ' }), KOR] }],
    ['faktura do paragonu', /do paragonu/, { faktury: [zmien(FV, { fa3_data: { ksefMarkers: { fp: 'true' } } }), KOR] }],
    ['faktura za okres', /za okres/, { faktury: [zmien(FV, { recurring_invoice_id: 's-1', recurring_period: '2027-01' }), KOR], odpowiedzi: [okres('fv-1', 'wystawienia')] }],
    ['sprzedaż rzeczy używanej w firmie', /rzeczy używanej/, { faktury: [FV, KOR], majatek: ['fv-1'] }],
    ['waluta', /w innej walucie/, { faktury: [FV, zmien(KOR, { currency: 'EUR' })] }],
    ['sprzedaż z wielu dni', /bez pewnego dnia sprzedaży/, { faktury: [zmien(FV, { origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true } } }), KOR] }],
    ['korekta wcześniejsza niż sprzedaż', /wcześniejszą niż sprzedaż/, { faktury: [zmien(FV, { sale_date: '2027-01-25' }), zmien(KOR, { issue_date: '2027-01-20' })] }],
    ['jedne pozycje w górę, inne w dół', /podnosi jedne pozycje/, { faktury: [FV, zmien(KOR, przedPo([pozycja('A', 3_000), pozycja('B', 2_000)], [pozycja('A', 1_500), pozycja('B', 2_500)]))] }],
    ['nowa pozycja', /nową pozycję/, { faktury: [FV, zmien(KOR, przedPo([pozycja('A', 5_000)], [pozycja('A', 3_000), pozycja('B', 1_000)]))] }],
    ['druga korekta, która nie cofa pierwszej', /kolejną korektą/, { faktury: [FV, pierwsza, KOR], odpowiedzi: [odp('kor-0')] }],
    ['trzecia korekta', /kolejną korektą/, { faktury: [FV, pierwsza, korekta('kor-00', '2027-01-21', 500, 'fv-1', 'cofniecie_korekty'), KOR], odpowiedzi: [odp('kor-0'), odp('kor-00')] }],
    ['zmiana formy opodatkowania', /po zmianie formy opodatkowania/, { faktury: [zmien(FV, { issue_date: '2026-12-15', sale_date: '2026-12-15' }), KOR], wersje: [['2026-01-01', 'liniowy'], ['2027-01-01', 'ryczalt']] }],
    ['cofnięcie bez wcześniejszej korekty', /takiej korekty tej faktury nie ma/, { faktury: [FV, zmien(KOR, { correction_cause: 'cofniecie_korekty' })] }],
    ['przywrócenie kwot z inną przyczyną', /przywraca kwoty/, { faktury: [FV, korekta('kor-0', '2027-01-20', 1_000, 'fv-1', 'nowa_okolicznosc'), KOR], odpowiedzi: [odp('kor-0')] }],
    ['błędny NIP bez wyzerowania', /nie zeruje faktury/, { faktury: [FV, zmien(KOR, { correction_cause: 'bledny_nip' })] }],
    ['odpowiedź „tak”', /szczególnych okoliczności/, { faktury: [FV, KOR], odpowiedzi: [odp('kor-1', { okolicznosci: 'tak' })] }],
    ['odpowiedź „nie wiem”', /nie są znane/, { faktury: [FV, KOR], odpowiedzi: [odp('kor-1', { okolicznosci: 'nie_wiem' })] }],
  ])('%s', async (_, powod, dane) => {
    // Odpowiedź „nic z listy” nie otwiera żadnego z tych przypadków.
    const b: Baza = { ...dane, odpowiedzi: [...(dane.odpowiedzi ?? []), ...(dane.odpowiedzi?.some((o) => o.dotyczy_id === 'kor-1') ? [] : [odp('kor-1')])] };
    const { ewidencja: e } = await ewidencja(b);
    expect(e.wiersze.map((w) => w.dowod)).not.toContain('KOR-1');
    const braki = e.braki.filter((x) => x.dokument === 'KOR-1');
    expect(braki.length).toBeGreaterThan(0);
    for (const x of braki) expect(x.komunikat).toMatch(powod);
    expect(braki[0].komunikat).toMatch(/księgowa|na jej stronie/);
    if (!b.wersje) expect((await kpir({ ...b, profil: 'skala' })).kpir.wiersze.map((w) => w.dowod)).not.toContain('KOR-1');
  });

  it('korekta do zera, inna przyczyna i faktura innego nabywcy na te same kwoty: brak, dopóki klient nie powie, czy to ta sama sprzedaż', async () => {
    const b: Baza = { faktury: [FV, korekta('kor-1', '2027-02-10', -5_000, 'fv-1', 'blad_w_dniu_sprzedazy'), nowa('fv-2', '2027-02-10', 5_000, '2027-01-15')], odpowiedzi: [odp('kor-1')] };
    expect([await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02')]).toEqual(['brak', 'brak']);
    expect(pytanieDlaTelefonu((await ewidencja(b)).pytania[0]).pola[1]).toMatchObject({ klucz: 'nowa', etykieta: expect.stringContaining('FV-2') });
    for (const jest of ['tak', 'nie_wiem']) expect(await zEwidencji({ ...b, odpowiedzi: [odp('kor-1', { nowa: jest })] }, '2027-02')).toBe('brak');
    // Zwrot od jednego klienta i osobna sprzedaż innemu tego samego dnia za tę samą cenę: obie zostają w przychodzie.
    const osobna = { ...b, odpowiedzi: [odp('kor-1', { nowa: 'nie' })] };
    expect([await zEwidencji(osobna, '2027-01'), await zEwidencji(osobna, '2027-02'), await zKpir(osobna, '2027-01')]).toEqual([10_000, -5_000, 10_000]);
    b.odpowiedzi = [odp('kor-1', { przyczyna: 'bledny_nip' })];
    expect([await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02')]).toEqual([5_000, 0]);
  });

  it('niepewny import korekty: brak także w miesiącu sprzedaży, a korekta samej daty także w miesiącu nowej daty', async () => {
    const stary = zImportu('kor-1', '2027-02-10', -1_000, ['fv-1'], { fa3_data: { parsed: { correctedInvoices: [{ ksefNumber: '1234567890-FV-1' }] } } });
    const b: Baza = { faktury: [FV, stary] };
    expect([await zEwidencji(b, '2027-01'), await zKpir(b, '2027-01'), await zEwidencji(b, '2027-02')]).toEqual(['brak', 'brak', 'brak']);
    const data: Baza = { faktury: [FV, zImportu('kor-1', '2027-02-10', 0, ['fv-1'], { sale_date: '2026-12-28' })] };
    expect([await zEwidencji(data, '2026-12'), await zEwidencji(data, '2027-01'), await zEwidencji(data, '2027-02')]).toEqual(['brak', 'brak', 'brak']);
  });

  it('firma z biurem: faktura cykliczna może być za okres, a program o to tam nie pyta, więc jej korekta ma brak', async () => {
    m.biuro = true;
    const b: Baza = { faktury: [zmien(FV, { recurring_invoice_id: 's-1', recurring_period: '2027-01' }), KOR], odpowiedzi: [odp('kor-1')] };
    expect(await zEwidencji(b, '2027-02')).toBe('brak');
  });

  it('cofnięcie przywraca usuniętą pozycję, więc to nie nowa pozycja; cofnięcie korekty z błędnym NIP idzie do księgowej', async () => {
    const [A, B] = [pozycja('A', 3_000), pozycja('B', 2_000)];
    const b: Baza = {
      faktury: [FV, korekta('kor-0', '2027-02-10', -2_000, 'fv-1', 'nowa_okolicznosc', przedPo([A, B], [A])), korekta('kor-1', '2027-02-17', 2_000, 'fv-1', 'cofniecie_korekty', przedPo([A], [A, B]))],
      odpowiedzi: [odp('kor-0'), odp('kor-1')],
    };
    expect([await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02')]).toEqual([5_000, 0]);
    const nip: Baza = {
      faktury: [FV, korekta('kor-0', '2027-02-10', -5_000, 'fv-1', 'bledny_nip'), nowa('fv-2', '2027-02-10', 5_000, '2027-01-15'), korekta('kor-1', '2027-02-17', 5_000, 'fv-1', 'cofniecie_korekty')],
      odpowiedzi: [odp('kor-0'), odp('kor-1')],
    };
    expect((await ewidencja(nip)).ewidencja.braki[0].komunikat).toMatch(/błędny NIP i nie zmieniła przychodu.*księgowa/);
  });

  it('faktura wystawiona przed miesiącem sprzedaży i korekta samej daty', async () => {
    const wczesna = zmien(FV, { sale_date: '2027-03-02', recurring_period: null });
    const odpowiedzi = [okres('fv-1', 'nie'), odp('kor-1')];
    expect((await ewidencja({ faktury: [wczesna, zmien(KOR, { issue_date: '2027-04-10' })], odpowiedzi })).ewidencja.wiersze).toEqual([]);
    const data = zImportu('kor-1', '2027-02-10', 0, ['fv-1'], { sale_date: '2027-02-03' });
    expect((await ewidencja({ faktury: [FV, data], odpowiedzi })).ewidencja.braki[0].komunikat).toContain('poprawia samą datę sprzedaży');
    // Korekta na 0 zł bez zmiany daty (np. nazwy nabywcy) nie zmienia przychodu i o nic nie pyta.
    const nazwa = await ewidencja({ faktury: [FV, zImportu('kor-1', '2027-02-10', 0, ['fv-1'])] });
    expect([nazwa.ewidencja.braki, nazwa.pytania]).toEqual([[], []]);
  });

  it('o to, czego nie widać w danych, pyta jednym pytaniem, a treść jest bez trybu rozkazującego i długich myślników', async () => {
    const w = await ewidencja({ faktury: [FV, zImportu('kor-1', '2027-02-10', -1_000, ['fv-1'])], wersje: [['2027-02-01', 'ryczalt']] });
    const p = pytanieDlaTelefonu(w.pytania[0]);
    for (const t of ['na kasie fiskalnej', 'jeszcze jedna faktura', 'na próbę', 'ponad rok', 'firmy powiązane', 'dodaje nową pozycję', 'zmieniła się forma opodatkowania', 'zamienione cyfry']) expect(p.tresc).toContain(t);
    for (const t of [JSON.stringify(p), ...w.ewidencja.braki.map((x) => x.komunikat)]) {
      expect(t).not.toMatch(/[—–]|(?<!\p{L})(?:wybierz|podaj|wpisz|uzupełnij|sprawdź|dodaj|odpowiedz(?=[ ,.])|zaznacz|otwórz|przejdź|należy|musisz|powinieneś)(?!\p{L})/iu);
    }
  });

  it('faktura wystawiona przed miesiącem sprzedaży, która nie jest usługą za okres: brak podaje ten powód, a nie okres', async () => {
    const b: Baza = {
      faktury: [faktura('fv-1', '2027-01-20', 10_000, { sale_date: '2027-03-05' }), korekta('kor-1', '2027-06-10', -1_000, 'fv-1', 'nowa_okolicznosc')],
      odpowiedzi: [{ id: 'ok-1', tenant_id: FIRMA, rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczy_id: 'fv-1', odpowiedz: { okres: 'nie' } }, odp('kor-1')],
    };
    const braki = (await ewidencja(b)).ewidencja.braki.filter((x) => x.dokument === 'KOR-1');
    expect(braki.length).toBeGreaterThan(0);
    expect(braki.map((x) => x.komunikat).join()).not.toContain('poprawia fakturę za okres');
    expect(braki.at(-1)!.komunikat).toContain('przed miesiącem sprzedaży');
  });
});
