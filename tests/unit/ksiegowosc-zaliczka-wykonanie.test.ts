import { readdirSync, readFileSync } from 'node:fs';

import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { sumyOkresu, wierszeOkresu } from '@/lib/ksiegowosc/ewidencja';
import { czytajEwidencje, KOMUNIKAT_ODCZYT } from '@/lib/ksiegowosc/ewidencja-dane';
import { sumyKpir, wierszeKpirOkresu } from '@/lib/ksiegowosc/kpir';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import { parametryRoku } from '@/lib/ksiegowosc/parametry';
import { tenMiesiac } from '@/lib/ksiegowosc/ten-miesiac';
import { doZatwierdzenia, skrotPozycji } from '@/lib/ksiegowosc/ten-miesiac-dane';
import { zdanieCzekajacychZaliczek } from '@/lib/ksiegowosc/zaliczki';
import { fakePostgrest } from '../helpers/fake-postgrest';

// Tabela dochodzi w następnym PR; te testy sprawdzają księgę tak, jakby już była.
const tabela = vi.hoisted(() => ({ jest: true }));
vi.mock('@/lib/ksiegowosc/zaliczki-tabela', () => ({
  get JEST_TABELA_DNI_WYKONANIA() {
    return tabela.jest;
  },
}));

/**
 * Z-107 (reguły R-0032-v4 i R-0076-v4, decyzja D36): zaliczki na całą cenę nie mają faktury rozliczającej
 * (art. 106f ust. 3 i 4 ustawy o VAT), więc dzień wykonania zamówienia wpisuje firma (`zaliczki_wykonanie`, 00268).
 * Prawdziwa ścieżka: `czytajKpir` i `czytajEwidencje` na atrapie bazy, która naprawdę filtruje wiersze.
 */

const FIRMA = 'firma-1';
const ENV = process.env.KSEF_ENV as string;
type Wiersz = Record<string, unknown> & { id: string };

const dokument = (id: string, dzien: string, netto: number, z: Record<string, unknown> = {}): Wiersz => ({
  id, tenant_id: FIRMA, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: ENV,
  internal_number: id.toUpperCase(), ksef_number: `1234567890-${id}`, issue_date: dzien, sale_date: dzien, net_total: netto,
  invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: null, parent_invoice_id: null, correction_cause: null,
  currency: 'PLN', buyer_data: { nip: '1234567890', name: 'Nabywca' }, origin: null, fa3_data: {}, ...z,
});
/** Wartość zamówienia brutto na fakturze zaliczkowej; `zaliczka` domyślnie obejmuje całą cenę. */
const zamowienie = (netto: number) => ({ fa3_data: { advanceEnvelope: { totalContractAmount: netto * 1.23 } } });
const zaliczka = (id: string, dzien: string, netto: number, z: Record<string, unknown> = {}) =>
  dokument(id, dzien, netto, { invoice_kind: 'advance', invoice_type: 'ZAL', gross_total: netto * 1.23, ...zamowienie(netto), ...z });
const rozliczajaca = (id: string, dzien: string, netto: number, zaliczki: string[], z: Record<string, unknown> = {}) =>
  dokument(id, dzien, netto, { invoice_kind: 'final', invoice_type: 'ROZ', advance_invoice_ids: zaliczki, ...z });
/** Dzień wykonania jednego zamówienia, wspólny dla jego zaliczek (00268). */
const wykonanie = (dzien: string, ...zaliczki: string[]): Wiersz[] =>
  zaliczki.map((z) => ({ id: `w-${z}`, invoice_id: z, tenant_id: FIRMA, zamowienie_id: `zam-${zaliczki[0]}`, dzien_wykonania: dzien }));

const profil = (forma: 'skala' | 'ryczalt') => ({
  id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma, stawka_domyslna: forma === 'ryczalt' ? 850 : null,
  zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: null, najem: false,
});
const kurs = vi.fn(async () => ({ found: false as const }));
type Zapytanie = { or(f: string): Zapytanie; lte?: unknown };
/** `dni`: tabela 00268; `null`: jeszcze jej nie ma, `blad`: baza nie odpowiada. */
type Dni = Wiersz[] | null | 'blad';
function klient(invoices: Wiersz[], forma: 'skala' | 'ryczalt', dni: Dni): SupabaseClient {
  const baza = fakePostgrest({ invoices, tax_profiles: [profil(forma)], zaliczki_wykonanie: Array.isArray(dni) ? dni : [] } as never) as unknown as { from(t: string): Zapytanie };
  return {
    from(tabela: string) {
      const q = baza.from(tabela);
      q.lte = (k: string, v: string) => q.or(`${k}.lte.${v}`);
      if (tabela !== 'zaliczki_wykonanie' || Array.isArray(dni)) return q;
      const error = dni === null ? { code: 'PGRST205', message: 'Could not find the table' } : { code: '57014', message: 'timeout' };
      const pusta: Record<string, unknown> = { then: (ok: (w: unknown) => unknown) => Promise.resolve({ data: null, count: null, error }).then(ok) };
      for (const f of ['select', 'eq', 'gt', 'order', 'limit', 'range']) pusta[f] = () => pusta;
      return pusta;
    },
  } as unknown as SupabaseClient;
}

const okres = (m: string): [string, string] => [`${m}-01`, `${m}-31`];
async function ksiegi(rok: number, faktury: Wiersz[], dni: Dni = []) {
  const k = await czytajKpir(klient(faktury, 'skala', dni), FIRMA, rok, { kurs: kurs as never });
  const e = await czytajEwidencje(klient(faktury, 'ryczalt', dni), FIRMA, rok, { kurs: kurs as never });
  if (!k.ok || !e.ok) throw new Error([k, e].map((w) => (w.ok ? '' : w.komunikat)).join(' '));
  return { kpir: k.kpir, ewidencja: e.ewidencja };
}
/** Przychód miesiąca w złotych; KPiR i ewidencja muszą dać to samo. */
async function przychod(m: string, faktury: Wiersz[], dni?: Dni): Promise<number> {
  const { kpir, ewidencja } = await ksiegi(Number(m.slice(0, 4)), faktury, dni);
  const zKpir = sumyKpir(wierszeKpirOkresu(kpir, ...okres(m))).kolumny.k7;
  expect(sumyOkresu(wierszeOkresu(ewidencja, ...okres(m))).razemGr).toBe(zKpir);
  return zKpir / 100;
}
const przychody = (miesiace: string[], faktury: Wiersz[], dni?: Dni) => Promise.all(miesiace.map((m) => przychod(m, faktury, dni)));
/** Zdanie o czekających zaliczkach z obu ksiąg roku. */
async function zdania(rok: number, doDnia: string, faktury: Wiersz[], dni?: Dni) {
  const { kpir, ewidencja } = await ksiegi(rok, faktury, dni);
  const [zKpir, zEwidencji] = [kpir, ewidencja].map((k) => zdanieCzekajacychZaliczek(k, doDnia));
  expect(zEwidencji).toBe(zKpir);
  return zKpir;
}

const NA_CALA_CENE = [zaliczka('zal-1', '2026-12-15', 8_000)];

describe('dzień wykonania zamówienia opłaconego zaliczkami', () => {
  it('zaliczka na całą cenę z 15.12.2026, wykonanie 14.01.2027: grudzień 0 zł, styczeń 8 000 zł', async () => {
    const dni = wykonanie('2027-01-14', 'zal-1');
    expect(await przychody(['2026-12', '2027-01', '2027-02'], NA_CALA_CENE, dni)).toEqual([0, 8_000, 0]);
    const styczen = await ksiegi(2027, NA_CALA_CENE, dni);
    expect(styczen.kpir.wiersze.map((w) => [w.data, w.dowod, w.uwagi])).toEqual([['2027-01-14', 'ZAL-1', 'Zaliczka, zamówienie wykonane 14.01.2027']]);
    // Wpis do ewidencji stycznia nie może mieć daty z grudnia.
    expect(styczen.ewidencja.wiersze.map((w) => [w.dataWpisu, w.dataPrzychodu, w.stawkaPb, w.uwagi])).toEqual([['2027-01-14', '2027-01-14', 850, 'Zaliczka, zamówienie wykonane 14.01.2027']]);
    // W grudniu zaliczka nie znika bez słowa.
    const grudzien = await ksiegi(2026, NA_CALA_CENE, dni);
    for (const k of [grudzien.kpir, grudzien.ewidencja]) expect(k.pominiete).toEqual([{ numer: 'ZAL-1', dzien: '2026-12-15', powod: expect.stringContaining('w dniu wykonania') }]);
  });

  it('dwie zaliczki na całą cenę i jeden dzień: jeden przychód w pełnej kwocie, także gdy druga jest z miesiąca wykonania', async () => {
    const faktury = [zaliczka('zal-1', '2026-12-15', 3_000, zamowienie(8_000)), zaliczka('zal-2', '2027-01-04', 5_000, zamowienie(8_000))];
    const dni = wykonanie('2027-01-14', 'zal-1', 'zal-2');
    expect(await przychody(['2026-12', '2027-01'], faktury, dni)).toEqual([0, 8_000]);
    expect(await zdania(2027, '2027-01-31', faktury, dni)).toBeNull();
  });

  it('przyjęta faktura rozliczająca: liczy się jej data i kwota, a wpisany dzień nic nie zmienia', async () => {
    const dni = wykonanie('2027-01-14', 'zal-1', 'zal-2');
    const zaliczki = [zaliczka('zal-1', '2026-12-15', 3_000, zamowienie(8_000)), zaliczka('zal-2', '2026-12-16', 5_000, zamowienie(8_000))];
    const miesiace = ['2026-12', '2027-01', '2027-02'];
    const obie = [...zaliczki, rozliczajaca('roz-1', '2027-02-10', 8_000, ['zal-1', 'zal-2'])];
    expect(await przychody(miesiace, obie, dni)).toEqual([0, 0, 8_000]);
    expect(await przychody(miesiace, obie, [])).toEqual([0, 0, 8_000]);
    // Rozliczenie jednej z dwóch zaliczek też wyłącza wspólny dzień: pełną kwotę zamówienia ma faktura rozliczająca.
    expect(await przychody(miesiace, [...zaliczki, rozliczajaca('roz-1', '2027-02-10', 8_000, ['zal-2'])], dni)).toEqual([0, 0, 8_000]);
    // Rozliczająca bez daty wykonania daje brak, a nie drugi przychód; odrzucona niczego nie rozlicza.
    const bezDaty = await ksiegi(2027, [...zaliczki, rozliczajaca('roz-1', '2027-02-10', 8_000, ['zal-1', 'zal-2'], { sale_date: null })], dni);
    for (const k of [bezDaty.kpir, bezDaty.ewidencja]) expect([k.wiersze, k.braki.map((b) => b.dokument)]).toEqual([[], ['ROZ-1']]);
    expect(await przychod('2027-01', [...zaliczki, rozliczajaca('roz-1', '2027-02-10', 8_000, ['zal-1'], { ksef_status: 'rejected' })], dni)).toBe(8_000);
  });

  it('poprawka dnia przenosi przychód między miesiącami, a wyczyszczenie go zabiera', async () => {
    const miesiace = ['2027-01', '2027-02'];
    expect(await przychody(miesiace, NA_CALA_CENE, wykonanie('2027-01-14', 'zal-1'))).toEqual([8_000, 0]);
    expect(await przychody(miesiace, NA_CALA_CENE, wykonanie('2027-02-03', 'zal-1'))).toEqual([0, 8_000]);
    expect(await przychody(miesiace, NA_CALA_CENE, [])).toEqual([0, 0]);
  });

  it('stała mówi prawdę o tabeli: do migracji księga nie pyta o dni, a migracja bez zmiany stałej nie przejdzie', async () => {
    const { JEST_TABELA_DNI_WYKONANIA } = await vi.importActual<typeof import('@/lib/ksiegowosc/zaliczki-tabela')>('@/lib/ksiegowosc/zaliczki-tabela');
    const migracje = readdirSync('supabase/migrations').map((p) => readFileSync(`supabase/migrations/${p}`, 'utf8'));
    expect(JEST_TABELA_DNI_WYKONANIA).toBe(migracje.some((sql) => /CREATE TABLE[^;(]*zaliczki_wykonanie/i.test(sql)));
    tabela.jest = false;
    try {
      expect(await przychod('2027-01', NA_CALA_CENE, 'blad')).toBe(0);
    } finally {
      tabela.jest = true;
    }
  });

  it('korekta zaliczki z wpisanym dniem: brak, a nie pełna kwota bez korekty', async () => {
    const faktury = [...NA_CALA_CENE, dokument('kor-1', '2027-01-20', -1_000, { invoice_kind: 'correction', invoice_type: 'KOR', parent_invoice_id: 'zal-1' })];
    const { kpir, ewidencja } = await ksiegi(2027, faktury, wykonanie('2027-01-14', 'zal-1'));
    for (const k of [kpir, ewidencja]) expect(k.braki).toEqual([{ dokument: 'KOR-1', dzien: '2027-01-20', komunikat: expect.stringMatching(/dniem wykonania.*po zgłoszeniu w Pomocy/) }]);
  });

  it('zaliczka wystawiona w grudniu, otrzymana i wykonana w styczniu: przychód stycznia jest jeden', async () => {
    const faktury = [zaliczka('zal-1', '2026-12-20', 8_000, { sale_date: '2027-01-05' })];
    expect(await przychody(['2026-12', '2027-01'], faktury, wykonanie('2027-01-14', 'zal-1'))).toEqual([0, 8_000]);
    expect((await zdania(2027, '2027-01-31', faktury))?.match(/ZAL-1/g)).toHaveLength(1);
  });

  it('zaliczka do paragonu z wpisanym dniem: zostaje w swoim miesiącu, w raporcie kasy, i nie wchodzi drugi raz', async () => {
    const faktury = [zaliczka('zal-1', '2027-01-10', 8_000, { fa3_data: { receipt: { number: '1' }, ...zamowienie(8_000).fa3_data } })];
    const { kpir, ewidencja } = await ksiegi(2027, faktury, wykonanie('2027-02-14', 'zal-1'));
    for (const k of [kpir, ewidencja]) expect([k.wiersze, k.braki.map((b) => [b.dokument, b.dzien])]).toEqual([[], [['ZAL-1', '2027-01-10']]]);
  });

  it('wpisany dzień przy zaliczkach, które nie dają całej ceny albo nie są w złotych: brak, nie niższy przychód', async () => {
    const druga = (z: Record<string, unknown>) => [zaliczka('zal-1', '2027-01-10', 3_000, zamowienie(8_000)), zaliczka('zal-2', '2027-01-11', 5_000, { ...zamowienie(8_000), ...z })];
    const inneSrodowisko = ENV === 'test' ? 'production' : 'test';
    for (const [faktury, dni] of [
      [druga({}), wykonanie('2027-02-14', 'zal-1')],
      [druga({ currency: 'EUR' }), wykonanie('2027-02-14', 'zal-1', 'zal-2')],
      [[zaliczka('zal-1', '2027-01-10', 8_000, { currency: 'EUR' })], wykonanie('2027-02-14', 'zal-1')],
      [druga({ ksef_environment: inneSrodowisko, issue_date: '2026-12-20', sale_date: '2026-12-20' }), wykonanie('2027-02-14', 'zal-1', 'zal-2')],
      [druga({ fa3_data: {} }), wykonanie('2027-02-14', 'zal-1', 'zal-2')],
    ] as const) {
      const { kpir, ewidencja } = await ksiegi(2027, [...faktury], [...dni]);
      for (const k of [kpir, ewidencja]) {
        expect(k.wiersze).toEqual([]);
        expect(k.braki).toContainEqual({ dokument: 'ZAL-1', dzien: '2027-02-14', komunikat: expect.stringMatching(/nie dają razem całej jego ceny.*po zgłoszeniu w Pomocy/) });
      }
    }
  });

  it('zły wpis przy zaliczce z poprzedniego roku: brak w roku wpisanego dnia, a zdanie nie mówi, że dnia nie znamy', async () => {
    const czesc = [zaliczka('zal-1', '2026-12-15', 3_000, zamowienie(8_000))];
    const wystawionaPrzedZaplata = [zaliczka('zal-1', '2026-12-20', 8_000, { sale_date: '2027-01-15' })];
    for (const [faktury, dzien] of [[czesc, '2027-01-14'], [wystawionaPrzedZaplata, '2027-01-10']] as const) {
      const { kpir, ewidencja } = await ksiegi(2027, faktury, wykonanie(dzien, 'zal-1'));
      for (const k of [kpir, ewidencja]) expect([k.wiersze, k.braki.map((b) => [b.dokument, b.dzien])]).toEqual([[], [['ZAL-1', dzien]]]);
      expect(await zdania(2027, '2027-01-31', faktury, wykonanie(dzien, 'zal-1'))).toBeNull();
    }
  });

  it('zapisany dzień sprzed otrzymania zaliczki: brak w miesiącu otrzymania, a nie przychód zgubiony w obu latach', async () => {
    const { kpir, ewidencja } = await ksiegi(2027, [zaliczka('zal-1', '2027-02-10', 8_000)], wykonanie('2026-12-20', 'zal-1'));
    for (const k of [kpir, ewidencja]) {
      expect(k.pominiete).toEqual([]);
      expect(k.braki).toEqual([{ dokument: 'ZAL-1', dzien: '2027-02-10', komunikat: expect.stringMatching(/wcześniejszym niż jej otrzymanie.*po zgłoszeniu w Pomocy/) }]);
    }
  });

  it('tabela dni wykonania: dwa dni jednej zaliczki, baza bez odpowiedzi i brak tabeli to błąd odczytu, nie niższy przychód', async () => {
    const dwa = [...wykonanie('2027-01-14', 'zal-1'), ...wykonanie('2027-02-14', 'zal-1').map((w) => ({ ...w, id: 'w-drugi' }))];
    await expect(ksiegi(2027, NA_CALA_CENE, dwa)).rejects.toThrow(KOMUNIKAT_ODCZYT);
    await expect(ksiegi(2027, NA_CALA_CENE, null)).rejects.toThrow(KOMUNIKAT_ODCZYT);
    await expect(ksiegi(2027, NA_CALA_CENE, 'blad')).rejects.toThrow(KOMUNIKAT_ODCZYT);
  });
});

describe('„Ten miesiąc” po zmianie dnia', () => {
  /** Rozliczenia miesiąca ze skrótem (D6), z ewidencji odczytanej z bazy, jak robi to `czytajTenMiesiac`. */
  async function miesiac(m: string, dni: Dni) {
    const faktury = [zaliczka('zal-1', '2026-09-15', 8_000)];
    const e = await czytajEwidencje(klient(faktury, 'ryczalt', dni), FIRMA, 2026, { kurs: kurs as never });
    if (!e.ok) throw new Error(e.komunikat);
    const w = tenMiesiac({ miesiac: m, ewidencja: e.ewidencja, wersje: e.wersje, platnosci: [], parametry: parametryRoku });
    if (!w.ok) throw new Error(w.braki.join(' '));
    return { wynik: w.wynik, pozycje: w.wynik.pozycje.map((p) => (p.ok ? { ...p, wejsciaHash: skrotPozycji(m, p) } : p)) };
  }
  /** Rodzaje do ponownego zatwierdzenia, gdy zatwierdzono `przed`, a teraz jest `po`. */
  const zmienione = (przed: Awaited<ReturnType<typeof miesiac>>, po: Awaited<ReturnType<typeof miesiac>>) => {
    const rozliczenia = przed.pozycje.flatMap((p) => ('wejsciaHash' in p ? [{ rodzaj: p.rodzaj, wersja: 1, wejsciaHash: p.wejsciaHash }] : []));
    return doZatwierdzenia({ pozycje: po.pozycje, rozliczenia } as never).map((p) => p.rodzaj);
  };

  it('poprawka i usunięcie dnia zmieniają oba miesiące, a zatwierdzony miesiąc prosi o nowe zatwierdzenie', async () => {
    const [pazdziernik, listopad] = ['2026-10', '2026-11'];
    const [przed, po] = [wykonanie('2026-10-20', 'zal-1'), wykonanie('2026-11-05', 'zal-1')];
    const p = { przed: await miesiac(pazdziernik, przed), po: await miesiac(pazdziernik, po), bez: await miesiac(pazdziernik, []) };
    const l = { przed: await miesiac(listopad, przed), po: await miesiac(listopad, po) };
    expect([p.przed, p.po, p.bez, l.przed, l.po].map((x) => x.wynik.przychodGr)).toEqual([800_000, 0, 0, 0, 800_000]);
    for (const [a, b] of [[p.przed, p.po], [p.przed, p.bez], [l.przed, l.po]] as const) expect(zmienione(a, b)).toContain('ryczalt');
    expect(zmienione(p.przed, await miesiac(pazdziernik, przed))).toEqual([]);
    expect([p.bez.wynik.czekajaceZaliczki, p.przed.wynik.czekajaceZaliczki]).toEqual([expect.stringContaining('ZAL-1'), undefined]);
  });

  it('grudniowa zaliczka bez wykonania stoi w „Ten miesiąc” za styczeń 2027 także przy skali', async () => {
    const k = await czytajKpir(klient(NA_CALA_CENE, 'skala', []), FIRMA, 2027, { kurs: kurs as never });
    if (!k.ok) throw new Error(k.komunikat);
    const w = tenMiesiac({ miesiac: '2027-01', kpir: { rok: k.kpir, poprzedni: null }, wersje: k.wersje, platnosci: [], parametry: parametryRoku });
    expect(w.ok && w.wynik.czekajaceZaliczki).toContain('ZAL-1');
  });

  it('grudniowa zaliczka bez wykonania stoi w „Ten miesiąc” za styczeń 2027', async () => {
    const e = await czytajEwidencje(klient(NA_CALA_CENE, 'ryczalt', []), FIRMA, 2027, { kurs: kurs as never });
    if (!e.ok) throw new Error(e.komunikat);
    const w = tenMiesiac({ miesiac: '2027-01', ewidencja: e.ewidencja, wersje: e.wersje, platnosci: [], parametry: parametryRoku });
    expect(w.ok && w.wynik.czekajaceZaliczki).toContain('ZAL-1');
  });
});

describe('zdanie o zaliczkach, które czekają', () => {
  it('grudniowa zaliczka bez wykonania jest w zdaniu za styczeń następnego roku, a z dniem wykonania już nie', async () => {
    expect(await zdania(2027, '2027-01-31', NA_CALA_CENE)).toMatch(/: ZAL-1\. .*po zgłoszeniu w Pomocy/);
    expect(await zdania(2027, '2027-01-31', NA_CALA_CENE, wykonanie('2027-01-14', 'zal-1'))).toBeNull();
    for (const dzien of ['2026-12-20', '2027-01-20']) {
      expect(await zdania(2027, '2027-01-31', [...NA_CALA_CENE, rozliczajaca('roz-1', dzien, 8_000, ['zal-1'])])).toBeNull();
    }
  });

  it('zaliczka otrzymana w grudniu, z fakturą ze stycznia: też jest w zdaniach nowego roku, a po wykonaniu w przychodzie', async () => {
    const faktury = [zaliczka('zal-1', '2027-01-10', 8_000, { sale_date: '2026-12-28' })];
    expect((await zdania(2027, '2027-01-31', faktury))?.match(/ZAL-1/g)).toHaveLength(1);
    expect(await zdania(2026, '2026-12-31', faktury)).toContain(': ZAL-1. ');
    const dni = wykonanie('2027-01-14', 'zal-1');
    expect(await zdania(2027, '2027-01-31', faktury, dni)).toBeNull();
    expect(await przychody(['2026-12', '2027-01'], faktury, dni)).toEqual([0, 8_000]);
  });

  it('stare i nowe razem, bez paragonów, innego środowiska KSeF i zaliczek po dniu, na który jest zdanie', async () => {
    const faktury = [
      ...NA_CALA_CENE, zaliczka('zal-2', '2027-01-10', 100), zaliczka('zal-3', '2027-02-10', 100),
      zaliczka('zal-4', '2026-12-10', 100, { fa3_data: { receipt: { number: '1' } } }),
      zaliczka('zal-5', '2026-12-10', 100, { ksef_environment: ENV === 'test' ? 'production' : 'test' }),
      zaliczka('zal-6', '2026-12-10', 100, { ksef_status: 'draft' }),
    ];
    expect(await zdania(2027, '2027-01-31', faktury)).toContain(': ZAL-1, ZAL-2. ');
  });

  it('długa lista jest skrócona', async () => {
    const faktury = Array.from({ length: 14 }, (_, i) => zaliczka(`z-${10 + i}`, '2026-12-10', 100));
    expect(await zdania(2027, '2027-01-31', faktury)).toContain(' Z-19 i jeszcze 4. ');
  });
});
