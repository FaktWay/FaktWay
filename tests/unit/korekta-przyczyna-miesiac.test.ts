import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { sumyOkresu, wierszeOkresu } from '@/lib/ksiegowosc/ewidencja';
import { czytajEwidencje, rodzajFaktury } from '@/lib/ksiegowosc/ewidencja-dane';
import { sumyKpir, wierszeKpirOkresu } from '@/lib/ksiegowosc/kpir';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import { PARAMETRY } from '@/lib/ksiegowosc/parametry';
import type { ParametryRoku } from '@/lib/ksiegowosc/parametry/typy';
import { czytajPytanieOKorekte } from '@/lib/ksiegowosc/pytanie-korekty';
import { fakePostgrest } from '../helpers/fake-postgrest';

/**
 * Z-076 (reguły R-0031-v5, R-0075-v7 i R-0039-v4; art. 14 ust. 1m ustawy o PIT, ryczałt przez art. 6 ust. 1 ustawy
 * o ryczałcie): miesiąc przychodu z korekty zależy od jej przyczyny. Prawdziwa ścieżka: `czytajEwidencje`
 * i `czytajKpir` na atrapie bazy, która filtruje wiersze. Podpis sekcji parametrów jest podstawiony.
 */

const m = vi.hoisted(() => ({ biuro: false }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), firmaMaBiuro: async () => m.biuro, widziKwotyBiura: async () => true }));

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
const odp = (id: string, z: Record<string, string> = {}): Wiersz =>
  ({ id: `o-${id}`, tenant_id: FIRMA, rodzaj: 'korekta', dotyczy: 'faktura', dotyczy_id: id, odpowiedz: { okolicznosci: 'nie', ...z } });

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
  return {
    from(tabela: string) {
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

  it('każda przyczyna przy każdej odpowiedzi: inna daje brak w miesiącu sprzedaży i korekty w obu księgach, ta sama i brak odpowiedzi kwotę jak dotąd', async () => {
    for (const zapisana of [null, 'blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc']) {
      const kwoty = zapisana === 'blad_rachunkowy' ? [9_000, 0, 3_000] : [10_000, -1_000, 3_000];
      for (const odpowiedz of [null, ...PRZYCZYNY]) {
        const oczekiwane = odpowiedz === null || odpowiedz === zapisana ? kwoty : ['brak', 'brak', 3_000];
        expect(await miesiace(dane(zapisana, odpowiedz)), `${zapisana} -> ${odpowiedz}`).toEqual([oczekiwane, oczekiwane]);
      }
    }
  });

  it('brak podaje numer korekty, miesiąc i drogę do księgowej, a żadna kwota korekty nie wchodzi do księgi', async () => {
    const { ewidencja: e } = await ewidencja(dane('nowa_okolicznosc', 'blad_rachunkowy'));
    expect(e.wiersze.map((w) => w.dowod)).toEqual(['FV-1', 'FV-2']);
    expect(e.braki.map((b) => [b.dokument, b.dzien])).toEqual([['KOR-1', '2027-01-31'], ['KOR-1', '2027-02-10']]);
    for (const tekst of ['Korekta KOR-1 z 10.02.2027', 'nie zgadza się z samą korektą', 'styczeń 2027', 'zgłoszeniu w Pomocy']) expect(e.braki[0].komunikat).toContain(tekst);
  });

  it('odpowiedź na inne pytanie albo innej firmy niczego nie zmienia, a waluta obca przy braku nie pyta o kurs', async () => {
    const b = dane('nowa_okolicznosc', 'blad_rachunkowy');
    for (const z of [{ tenant_id: 'firma-2' }, { rodzaj: 'okres_uslugi', odpowiedz: { okres: 'nie' } }]) {
      expect(await zEwidencji({ ...b, odpowiedzi: [{ ...b.odpowiedzi![0], ...z }] }, '2027-02'), JSON.stringify(z)).toBe(-1_000);
    }
    const kurs = vi.fn();
    const w = await czytajEwidencje(klient(dane('nowa_okolicznosc', 'blad_rachunkowy', { currency: 'EUR' })), FIRMA, 2027, { kwotyDlaBiura: true, kurs });
    expect([w.ok, kurs.mock.calls.length]).toEqual([true, 0]);
  });

  it('odpowiedź zapisana bez przyczyny to brak odpowiedzi, a nie spór, tak samo jak w VAT', async () => {
    // Na korekcie nie ma przyczyny, więc atrapa niczego do odpowiedzi nie dopisuje.
    const b: Baza = { ...dane(null, null), odpowiedzi: [odp('kor-1')] };
    expect(await miesiace(b)).toEqual([[10_000, -1_000, 3_000], [10_000, -1_000, 3_000]]);
  });

  it('korekta z następnego roku: brak stoi też w miesiącu sprzedaży, w obu księgach, a pozostałe miesiące mają kwotę', async () => {
    const b: Baza = {
      faktury: [faktura('fv-1', '2026-12-15', 10_000), faktura('fv-2', '2026-11-05', 3_000), korekta('kor-1', '2027-02-10', -1_000, 'fv-1', 'nowa_okolicznosc')],
      odpowiedzi: [odp('kor-1', { przyczyna: 'blad_rachunkowy' })],
    };
    for (const zKsiegi of [zEwidencji, zKpir]) expect([await zKsiegi(b, '2026-11'), await zKsiegi(b, '2026-12'), await zKsiegi(b, '2027-02')]).toEqual([3_000, 'brak', 'brak']);
    b.odpowiedzi = [odp('kor-1')];
    for (const zKsiegi of [zEwidencji, zKpir]) expect([await zKsiegi(b, '2026-12'), await zKsiegi(b, '2027-02')]).toEqual([10_000, -1_000]);
  });

  it('odpowiedź „cofnięcie”: brak także w miesiącach między sprzedażą a korektą, bo cofana korekta mogła być w każdym z nich', async () => {
    const b = dane('nowa_okolicznosc', 'cofniecie_korekty');
    b.faktury[2] = { ...b.faktury[2], issue_date: '2027-04-10' };
    expect([await zEwidencji(b, '2027-01'), await zEwidencji(b, '2027-02'), await zEwidencji(b, '2027-03'), await zEwidencji(b, '2027-04')]).toEqual(['brak', 'brak', 'brak', 'brak']);
  });

  it('poprawianej faktury nie ma w FaktWay: brak w każdym miesiącu do wystawienia korekty, a nie cisza', async () => {
    const b = dane('nowa_okolicznosc', 'blad_rachunkowy', { parent_invoice_id: 'nieznana' });
    for (const zKsiegi of [zEwidencji, zKpir]) expect([await zKsiegi(b, '2026-06'), await zKsiegi(b, '2027-01'), await zKsiegi(b, '2027-02'), await zKsiegi(b, '2027-03')]).toEqual(['brak', 'brak', 'brak', 3_000]);
  });

  it('sporna korekta korekty: brak w miesiącu pierwszej faktury, także gdy na poprzednią korektę wskazuje numer z pliku importu', async () => {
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
    expect(await miesiaceBraku(lancuch(poFakturze, 'cofniecie_korekty'))).toEqual([wszystkie, wszystkie]);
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
    // Sporna korekta bez rodzaju z pliku, z innego roku niż czytany: brak jest w obu latach.
    for (const [rok, miesiac] of [[2027, '2027-01'], [2028, '2028-04']] as const) {
      for (const k of [(await ewidencja(dwaImporty('2028'), rok)).ewidencja, (await kpir(dwaImporty('2028'), rok)).kpir]) {
        expect(k.braki.map((x) => [x.dokument, x.dzien.slice(0, 7)])).toEqual([['KOR-2', miesiac]]);
      }
    }
    // Numeru nie ma w FaktWay: data z pliku może być datą innej korekty, więc brak stoi w każdym miesiącu do wystawienia.
    expect(await miesiaceBraku(lancuch(zNumeru('kor-2', '2027-04-10', 'OBCY', 'KOR'), 'blad_rachunkowy'))).toEqual([wszystkie, wszystkie]);
  });

  it('korekta zaliczki z wpisanym dniem wykonania: brak stoi też w miesiącu wykonania, w którym jest przychód', async () => {
    const b = dane('nowa_okolicznosc', 'blad_rachunkowy');
    b.faktury[0] = { ...b.faktury[0], invoice_kind: 'advance', invoice_type: 'ZAL' };
    b.faktury[1] = { ...b.faktury[1], issue_date: '2027-05-05', sale_date: '2027-05-05' };
    b.faktury[2] = { ...b.faktury[2], issue_date: '2027-04-10' };
    b.wykonania = [{ id: 'w-1', tenant_id: FIRMA, invoice_id: 'fv-1', zamowienie_id: 'zam-1', dzien_wykonania: '2027-03-20' }];
    for (const [zKsiegi, odczyt] of [[zEwidencji, async () => (await ewidencja(b)).ewidencja], [zKpir, async () => (await kpir(b)).kpir]] as const) {
      expect([await zKsiegi(b, '2027-03'), await zKsiegi(b, '2027-04'), await zKsiegi(b, '2027-05')]).toEqual(['brak', 'brak', 3_000]);
      const braki = (await odczyt()).braki.filter((x) => x.dokument === 'KOR-1').map((x) => x.dzien.slice(0, 7));
      expect(braki).toEqual(expect.arrayContaining(['2027-03', '2027-04']));
      expect(new Set(braki).size).toBe(braki.length);
    }
  });

  it('usługa za okres z otwartym pytaniem: spór nie zasłania pytania, a pytanie nie zasłania sporu', async () => {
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
        // Dokument z 2028 r. ze sporną odpowiedzią: w odczycie 2027 r. widać go tylko wtedy, gdy zapytanie o korekty go zwróciło.
        const k = korekta('kor-1', '2028-02-10', -1_000, 'fv-1', 'nowa_okolicznosc', { invoice_kind: kind, invoice_type: type, sale_date: '2028-02-10' });
        const b: Baza = { faktury: [faktura('fv-1', '2027-01-15', 10_000), k], odpowiedzi: [odp('kor-1', { przyczyna: 'blad_rachunkowy' })] };
        const wOdczycie = (await ewidencja(b, 2027)).ewidencja.braki.some((x) => x.dokument === 'KOR-1');
        expect(wOdczycie, `${kind} ${type}`).toBe(rodzajFaktury(kind, type) === 'korekta');
      }
    }
  });

  it('strona korekty czyta pytanie z tego samego odczytu roku co księga: `null` bez pytania i sprzed 2026 r., a przy nieudanym odczycie zdanie bez numeru innej korekty', async () => {
    const strona = (b: Baza, dataWystawienia = '2027-02-10', id = 'kor-1') => czytajPytanieOKorekte(klient(b), FIRMA, { id, dataWystawienia });
    expect(await strona(dane('nowa_okolicznosc', 'nowa_okolicznosc'), '2027-02-10', 'inna')).toBeNull();
    const from = vi.fn(() => { throw new Error('odczyt roku'); });
    expect(await czytajPytanieOKorekte({ from } as never, FIRMA, { id: 'kor-1', dataWystawienia: '2025-02-10' })).toBeNull();
    expect(from).not.toHaveBeenCalled();
    // Faktura w walucie: strona nie pyta NBP o kurs, a odczyt się udaje.
    const zWaluta = dane('nowa_okolicznosc', 'nowa_okolicznosc');
    zWaluta.faktury.push(faktura('fv-eur', '2027-02-05', 100, { currency: 'EUR' }));
    expect(await strona(zWaluta, '2027-02-10', 'inna')).toBeNull();
    const zepsuta = dane('blad_rachunkowy', null, { parent_invoice_id: 'nieznana' });
    expect(await strona(zepsuta, '2027-02-10', 'inna')).toEqual({ komunikat: 'Powód widać w Księgowości, w roku 2027.' });
  });
});
