import type { SupabaseClient } from '@supabase/supabase-js';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { sumyOkresu, wierszeOkresu, type FakturaEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { czytajEwidencje, KOMUNIKAT_ODCZYT, KOMUNIKAT_SRODOWISKO } from '@/lib/ksiegowosc/ewidencja-dane';
import { sumyKpir, wierszeKpirOkresu } from '@/lib/ksiegowosc/kpir';
import { parametryRoku } from '@/lib/ksiegowosc/parametry';
import { ryczaltMiesiaca } from '@/lib/ksiegowosc/ryczalt';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import { uwagiRozliczenia, zaliczkaNieJestPrzychodem, zdanieCzekajacychZaliczek } from '@/lib/ksiegowosc/zaliczki';
import { fakePostgrest } from '../helpers/fake-postgrest';
import { odpowiedziKorekt } from '../helpers/odpowiedzi-korekt';

/**
 * Z-073 (decyzja D36, reguły R-0032-v4 i R-0076-v4): zaliczka na zamówienie
 * wykonane w późniejszym miesiącu nie jest przychodem (art. 14 ust. 3 pkt 1
 * ustawy o PIT), a w dniu wykonania przychodem jest pełna kwota netto
 * zamówienia. Prawdziwa ścieżka: `czytajKpir` i `czytajEwidencje` na atrapie
 * bazy, która naprawdę filtruje wiersze.
 */

const FIRMA = 'firma-1';
const ENV = process.env.KSEF_ENV as string;
const INNE_ENV = ENV === 'test' ? 'production' : 'test';

type Wiersz = Record<string, unknown> & { id: string };

function dokument(id: string, dzien: string, netto: number, z: Record<string, unknown> = {}): Wiersz {
  return {
    id, tenant_id: FIRMA, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: ENV,
    internal_number: id.toUpperCase(), ksef_number: `1234567890-${id}`, issue_date: dzien, sale_date: dzien, net_total: netto,
    invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: null, parent_invoice_id: null, correction_cause: null,
    currency: 'PLN', buyer_data: { nip: '1234567890', name: 'Nabywca' }, origin: null, fa3_data: {}, ...z,
  };
}
const zaliczka = (id: string, dzien: string, netto: number, z: Record<string, unknown> = {}) =>
  dokument(id, dzien, netto, { invoice_kind: 'advance', invoice_type: 'ZAL', ...z });
const rozliczajaca = (id: string, dzien: string, netto: number, zaliczki: string[], z: Record<string, unknown> = {}) =>
  dokument(id, dzien, netto, { invoice_kind: 'final', invoice_type: 'ROZ', advance_invoice_ids: zaliczki, ...z });
const korekta = (id: string, dzien: string, netto: number, pierwotna: string | null, z: Record<string, unknown> = {}) =>
  dokument(id, dzien, netto, { invoice_kind: 'correction', invoice_type: 'KOR', parent_invoice_id: pierwotna, correction_cause: 'nowa_okolicznosc', ...z });
/** Import z KSeF: zwykła faktura z typem z pliku, bez powiązań, z odczytaną treścią. */
const zImportu = (id: string, typ: string, dzien: string, netto: number) =>
  dokument(id, dzien, netto, { invoice_type: typ, origin: 'ksef_import', fa3_data: { annotations: {} } });

const profil = (forma: 'skala' | 'ryczalt') => ({
  id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma, stawka_domyslna: forma === 'ryczalt' ? 850 : null,
  zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: null, najem: false,
});
const kurs = vi.fn(async () => ({ found: true as const, gapDays: 1, rate: { currency: 'EUR', mid: 4, tableNo: '001/A/NBP/2027', effectiveDate: '2027-02-01' } }));
type Zapytanie = { or(f: string): Zapytanie; lte?: unknown };
/** Wspólna atrapa bazy z `lte`, którego nie ma (kontrola środowiska, wpisy ręczne, spis z natury). */
function klient(invoices: Wiersz[], forma: 'skala' | 'ryczalt', raporty: Wiersz[] = []): SupabaseClient {
  const baza = fakePostgrest({ invoices, tax_profiles: [profil(forma)], ledger_manual_entries: raporty, odpowiedzi_ksiegowe: odpowiedziKorekt(invoices) } as never) as unknown as { from(t: string): Zapytanie };
  return {
    from(tabela: string) {
      const q = baza.from(tabela);
      q.lte = (k: string, v: string) => q.or(`${k}.lte.${v}`);
      return q;
    },
  } as unknown as SupabaseClient;
}

async function kpir(rok: number, faktury: Wiersz[], raport?: Wiersz) {
  const w = await czytajKpir(klient(faktury, 'skala', raport ? [{ ...raport, kolumna: 'k7' }] : []), FIRMA, rok, { kurs });
  if (!w.ok) throw new Error(w.komunikat);
  return w.kpir;
}
async function ewidencja(rok: number, faktury: Wiersz[], raport?: Wiersz) {
  const w = await czytajEwidencje(klient(faktury, 'ryczalt', raport ? [{ ...raport, stawka_pb: 850 }] : []), FIRMA, rok, { kurs });
  if (!w.ok) throw new Error(w.komunikat);
  return w.ewidencja;
}

const okres = (m: string): [string, string] => [`${m}-01`, `${m}-31`];
/** Przychód miesiąca w złotych: KPiR (kolumna 7) i ewidencja ryczałtu muszą dać to samo. */
async function przychod(m: string, faktury: Wiersz[]): Promise<number> {
  const rok = Number(m.slice(0, 4));
  const zKpir = sumyKpir(wierszeKpirOkresu(await kpir(rok, faktury), ...okres(m))).kolumny.k7;
  const zEwidencji = sumyOkresu(wierszeOkresu(await ewidencja(rok, faktury), ...okres(m))).razemGr;
  expect(zEwidencji).toBe(zKpir);
  return zKpir / 100;
}
/** Obie księgi naraz: braki i pominięte dokumenty. */
async function poza(rok: number, faktury: Wiersz[], raport?: Wiersz) {
  const [k, e] = [await kpir(rok, faktury, raport), await ewidencja(rok, faktury, raport)];
  return [k, e].map((x) => ({
    wiersze: x.wiersze.map((w) => w.dowod),
    braki: x.braki.map((b) => ({ numer: b.dokument, dzien: b.dzien, tekst: b.komunikat })),
    pominiete: x.pominiete.map((p) => ({ numer: p.numer, tekst: p.powod })),
  }));
}

describe('D36: pełna kwota zamówienia w miesiącu wykonania', () => {
  it.each([
    ['styczeń i luty', '2027-01', '2027-02'],
    ['marzec i kwiecień', '2027-03', '2027-04'],
  ])('zamówienie 20 000 zł, zaliczka 5 000 zł, %s 2027: 0 zł, potem 20 000 zł', async (_, mZaliczki, mWykonania) => {
    const faktury = [zaliczka('zal-1', `${mZaliczki}-12`, 5_000), rozliczajaca('roz-1', `${mWykonania}-15`, 20_000, ['zal-1'])];
    expect(await przychod(mZaliczki, faktury)).toBe(0);
    expect(await przychod(mWykonania, faktury)).toBe(20_000);
    for (const ksiega of await poza(2027, faktury)) {
      expect(ksiega.wiersze).toEqual(['ROZ-1']);
      expect(ksiega.braki).toEqual([]);
      expect(ksiega.pominiete).toEqual([{ numer: 'ZAL-1', tekst: expect.stringContaining('art. 14 ust. 3 pkt 1') }]);
    }
    const uwagi = 'Rozliczenie w pełnej kwocie, zaliczki poza przychodem 5000,00 PLN (ZAL-1)';
    expect((await kpir(2027, faktury)).wiersze[0].uwagi).toBe(uwagi);
    expect((await ewidencja(2027, faktury)).wiersze[0].uwagi).toBe(uwagi);
  });

  it('przełom roku: zamówienie 10 000 zł, zaliczka 3 000 zł w grudniu 2026, wykonanie w styczniu 2027; ryczałt 8,5 % to 850 zł', async () => {
    const faktury = [zaliczka('zal-1', '2026-12-18', 3_000), rozliczajaca('roz-1', '2027-01-20', 10_000, ['zal-1'])];
    expect(await przychod('2026-12', faktury)).toBe(0);
    expect(await przychod('2027-01', faktury)).toBe(10_000);
    const styczen = wierszeOkresu(await ewidencja(2027, faktury), ...okres('2027-01'));
    const w = ryczaltMiesiaca(
      { przychodWgStawekGr: sumyOkresu(styczen).stawki, spoleczneZaplaconeGr: 0, zdrowotnaZaplaconaGr: 0, nadwyzkaZPoprzednichGr: 0 },
      parametryRoku(2027)!.ryczalt.liczby,
    );
    expect(w.ok && w.ryczalt.ryczaltGr).toBe(850_00);
  });

  it('ten sam miesiąc (marzec 2027): zaliczka i rozliczenie dają jeden przychód 8 000 zł', async () => {
    const faktury = [zaliczka('zal-1', '2027-03-02', 3_000), rozliczajaca('roz-1', '2027-03-30', 8_000, ['zal-1'])];
    expect(await przychod('2027-03', faktury)).toBe(8_000);
    const k = await kpir(2027, faktury);
    expect(k.wiersze.map((w) => [w.dowod, w.kwoty.k7])).toEqual([['ZAL-1', 3_000_00], ['ROZ-1', 5_000_00]]);
    expect(k.wiersze[1].uwagi).toBe('Rozliczenie, pomniejszone o zaliczki 3000,00 PLN');
    expect(k.pominiete).toEqual([]);
  });

  it('dwie zaliczki, jedna z miesiąca wykonania: razem pełna kwota, w uwagach numer tej spoza przychodu', async () => {
    const faktury = [zaliczka('zal-1', '2027-01-12', 5_000), zaliczka('zal-2', '2027-02-03', 1_000), rozliczajaca('roz-1', '2027-02-15', 20_000, ['zal-1', 'zal-2'])];
    expect(await przychod('2027-01', faktury)).toBe(0);
    expect(await przychod('2027-02', faktury)).toBe(20_000);
    expect((await kpir(2027, faktury)).wiersze.map((w) => w.uwagi)).toEqual([
      'Zaliczka',
      'Rozliczenie, pomniejszone o zaliczki 1000,00 PLN; Zaliczki poza przychodem 5000,00 PLN (ZAL-1)',
    ]);
  });

  it('wykonanie w lutym, faktura rozliczająca w marcu: liczy się dzień sprzedaży, nie wystawienia', async () => {
    const faktury = [zaliczka('zal-1', '2027-02-03', 5_000), rozliczajaca('roz-1', '2027-03-10', 20_000, ['zal-1'], { sale_date: '2027-02-26' })];
    expect(await przychod('2027-02', faktury)).toBe(20_000);
    expect(await przychod('2027-03', faktury)).toBe(0);
  });

  it('waluta: pełna kwota po kursie z dnia wykonania, bez części po kursie z dnia zaliczki', async () => {
    const eur = { currency: 'EUR' };
    const faktury = [zaliczka('zal-1', '2027-01-12', 100, eur), rozliczajaca('roz-1', '2027-02-15', 1_000, ['zal-1'], eur)];
    expect(await przychod('2027-01', faktury)).toBe(0);
    expect(await przychod('2027-02', faktury)).toBe(4_000);
  });

  it('zaliczka w innej walucie niż rozliczenie: brak z wyjściem, nie różnica dwóch walut', async () => {
    const faktury = [zaliczka('zal-1', '2027-02-03', 5_000), rozliczajaca('roz-1', '2027-02-15', 20_000, ['zal-1'], { currency: 'EUR' })];
    for (const ksiega of await poza(2027, faktury)) {
      expect(ksiega.braki).toEqual([{ numer: 'ROZ-1', dzien: '2027-02-15', tekst: expect.stringMatching(/w innej walucie.*po zgłoszeniu w Pomocy/) }]);
    }
  });

  it('zaliczka do paragonu (jest w raporcie kasy): rozliczenie daje brak, a nie pełną kwotę drugi raz', async () => {
    for (const fa3_data of [{ receipt: { number: '12' } }, { ksefMarkers: { fp: true } }]) {
      for (const dzienZaliczki of ['2027-01-12', '2027-02-03']) {
        const faktury = [zaliczka('zal-1', dzienZaliczki, 5_000, { fa3_data }), rozliczajaca('roz-1', '2027-02-15', 20_000, ['zal-1'])];
        for (const ksiega of await poza(2027, faktury)) {
          expect(ksiega.wiersze).toEqual([]);
          expect(ksiega.braki.find((b) => b.numer === 'ROZ-1')).toMatchObject({ dzien: '2027-02-15', tekst: expect.stringMatching(/raportem kasy.*po zgłoszeniu w Pomocy/) });
        }
      }
    }
  });

  it('rozliczenie zaliczek bez daty wykonania (tak zapisuje je FaktWay): brak, a nie pełna kwota w miesiącu wystawienia', async () => {
    for (const dzienZaliczki of ['2027-02-03', '2027-03-02']) {
      const faktury = [zaliczka('zal-1', dzienZaliczki, 5_000), rozliczajaca('roz-1', '2027-03-10', 20_000, ['zal-1'], { sale_date: null })];
      for (const ksiega of await poza(2027, faktury)) {
        expect(ksiega.wiersze).toEqual([]);
        expect(ksiega.braki).toEqual([{ numer: 'ROZ-1', dzien: '2027-03-10', tekst: expect.stringMatching(/nie ma daty wykonania.*po zgłoszeniu w Pomocy/) }]);
        expect(ksiega.pominiete).toEqual([{ numer: 'ZAL-1', tekst: expect.stringContaining('po zgłoszeniu w Pomocy') }]);
      }
    }
  });

  it('zamówienie w toku: miesiąc się liczy, zaliczka stoi na liście z powodem', async () => {
    const faktury = [dokument('fv-1', '2027-01-20', 3_000), zaliczka('zal-1', '2027-01-12', 5_000)];
    expect(await przychod('2027-01', faktury)).toBe(3_000);
    for (const ksiega of await poza(2027, faktury)) {
      expect(ksiega.braki).toEqual([]);
      expect(ksiega.pominiete).toEqual([{ numer: 'ZAL-1', tekst: expect.stringMatching(/czeka na wykonanie zamówienia.*art\. 14 ust\. 3 pkt 1 ustawy o PIT.*po zgłoszeniu w Pomocy/) }]);
    }
  });

  it('zaliczka bez faktury rozliczającej, także z odrzuconą: czeka na liście pominiętych', async () => {
    const faktury = [zaliczka('zal-1', '2027-01-12', 5_000), rozliczajaca('roz-1', '2027-01-15', 20_000, ['zal-1'], { ksef_status: 'rejected' })];
    for (const ksiega of await poza(2027, faktury)) {
      expect(ksiega.wiersze).toEqual([]);
      expect(ksiega.braki).toEqual([]);
      expect(ksiega.pominiete).toEqual([{ numer: 'ZAL-1', tekst: expect.stringMatching(/czeka na wykonanie zamówienia.*Jeśli zamówienie już wykonano.*po zgłoszeniu w Pomocy/) }]);
    }
  });
});

describe('Z-132 (R-0032-v4, R-0076-v4): faktura rozliczająca wystawiona przed wykonaniem', () => {
  /** Miesiące z brakiem po numerze dokumentu, w obu księgach te same. */
  const miesiaceBrakow = async (rok: number, faktury: Wiersz[]) => {
    const [k, e] = (await poza(rok, faktury)).map((x) => ({ wiersze: x.wiersze, pominiete: x.pominiete.map((p) => p.numer), braki: x.braki.map((b) => [b.numer, b.dzien.slice(0, 7)]) }));
    expect(e).toEqual(k);
    return k!;
  };

  it('faktura z 25.01.2027 z wykonaniem 10.02.2027 na 20 000 zł i zaliczka do niej: brak, nie przychód stycznia', async () => {
    const faktury = [zaliczka('zal-1', '2027-01-12', 5_000), rozliczajaca('roz-1', '2027-01-25', 20_000, ['zal-1'], { sale_date: '2027-02-10' })];
    expect([await przychod('2027-01', faktury), await przychod('2027-02', faktury)]).toEqual([0, 0]);
    // Luty też nie jest miesiącem bez przychodu, tylko z brakiem.
    expect(await miesiaceBrakow(2027, faktury)).toEqual({ wiersze: [], pominiete: [], braki: expect.arrayContaining([['ZAL-1', '2027-01'], ['ROZ-1', '2027-01'], ['ROZ-1', '2027-02']]) });
    for (const ksiega of await poza(2027, faktury)) {
      expect(ksiega.braki).toHaveLength(3);
      const tekst = (numer: string) => ksiega.braki.find((b) => b.numer === numer)!.tekst;
      expect(tekst('ROZ-1')).toMatch(/^Faktura ROZ-1 .*10\.02\.2027.*styczeń 2027.*Pomocy\.$/);
      expect(tekst('ZAL-1')).toMatch(/^Faktura ZAL-1 .*ROZ-1.*Pomocy\.$/);
      for (const b of ksiega.braki) expect(b.tekst).not.toMatch(/[—–]|(?<!\p{L})(?:wybierz|podaj|wpisz|uzupełnij|sprawdź|dodaj|należy|musisz)(?!\p{L})/iu);
    }
  });

  it('przełom roku: rozliczenie z 28.12.2026 z wykonaniem 10.01.2027 daje brak w obu latach, a zaliczka z listopada nie jest przychodem', async () => {
    const faktury = [zaliczka('zal-1', '2026-11-12', 5_000), rozliczajaca('roz-1', '2026-12-28', 20_000, ['zal-1'], { sale_date: '2027-01-10' })];
    expect(await miesiaceBrakow(2026, faktury)).toEqual({ wiersze: [], pominiete: ['ZAL-1'], braki: [['ROZ-1', '2026-12']] });
    expect(await miesiaceBrakow(2027, faktury)).toEqual({ wiersze: [], pominiete: [], braki: [['ROZ-1', '2027-01']] });
    // Zaliczka jest rozliczona, więc zdanie o zaliczkach, które czekają, jej nie wymienia.
    expect(zdanieCzekajacychZaliczek(await ewidencja(2027, faktury), '2027-01-31')).toBeNull();
  });

  it('korekta takiego rozliczenia: do miesiąca wykonania ten sam brak, później brak z reguły korekt (Z-076), a błąd rachunkowy zawsze z fakturą', async () => {
    const roz = rozliczajaca('roz-1', '2027-01-25', 20_000, ['zal-1'], { sale_date: '2027-02-10' });
    const po = async (dzien: string, przyczyna: string) => {
      const faktury = [zaliczka('zal-1', '2027-01-12', 5_000), roz, korekta('kor-1', dzien, -1_000, 'roz-1', { correction_cause: przyczyna })];
      const { wiersze, braki } = await miesiaceBrakow(2027, faktury);
      return { wiersze, korekta: braki.filter(([numer]) => numer === 'KOR-1').map(([, m]) => m) };
    };
    expect(await po('2027-02-05', 'nowa_okolicznosc')).toEqual({ wiersze: [], korekta: ['2027-01', '2027-02'] });
    // Rozliczenia nie ma na zamkniętej liście reguły (R-0031-v5), więc miesiąc jego korekty ustala księgowa.
    expect(await po('2027-04-05', 'nowa_okolicznosc')).toEqual({ wiersze: [], korekta: ['2027-01', '2027-04'] });
    expect(await po('2027-04-05', 'blad_rachunkowy')).toEqual({ wiersze: [], korekta: ['2027-01', '2027-02', '2027-04'] });
    const tekst = (await poza(2027, [roz, korekta('kor-1', '2027-02-05', -1_000, 'roz-1')]))[0]!.braki.find((b) => b.numer === 'KOR-1')!.tekst;
    expect(tekst).toMatch(/^Faktura KOR-1 to korekta faktury ROZ-1 z dniem wykonania 10\.02\.2027.*Pomocy\.$/);
  });

  // D36 (Z-073): zaliczka nie jest przychodem, więc jej korekta nie zmienia przychodu w żadnym miesiącu i niczego nie wstrzymuje.
  it.each(['nowa_okolicznosc', 'blad_rachunkowy'])('korekta zaliczki z takiego zamówienia (%s) nie idzie za zaliczką: stoi na liście pominiętych, a brak mają tylko zaliczka i rozliczenie (Z-164)', async (correction_cause) => {
    const faktury = [
      zaliczka('zal-1', '2027-01-12', 5_000),
      rozliczajaca('roz-1', '2027-01-25', 20_000, ['zal-1'], { sale_date: '2027-02-10' }),
      korekta('kor-1', '2027-01-20', -1_000, 'zal-1', { correction_cause }),
    ];
    const { wiersze, pominiete, braki } = await miesiaceBrakow(2027, faktury);
    expect({ wiersze, pominiete }).toEqual({ wiersze: [], pominiete: ['KOR-1'] });
    expect(braki.map((b) => b.join(' ')).sort()).toEqual(['ROZ-1 2027-01', 'ROZ-1 2027-02', 'ZAL-1 2027-01']);
  });

  it('dwa rozliczenia tej samej zaliczki: decyduje wcześniejsze wykonanie, bez względu na kolejność z bazy', async () => {
    const zwykle = (id: string) => rozliczajaca(id, '2027-01-20', 8_000, ['zal-1']);
    const przed = (id: string) => rozliczajaca(id, '2027-01-25', 20_000, ['zal-1'], { sale_date: '2027-02-10' });
    for (const rozliczenia of [[zwykle('roz-1'), przed('roz-2')], [przed('roz-1'), zwykle('roz-2')]]) {
      expect((await miesiaceBrakow(2027, [zaliczka('zal-1', '2027-01-12', 5_000), ...rozliczenia])).braki.map(([numer]) => numer)).not.toContain('ZAL-1');
    }
  });

  it('wykonanie później w tym samym miesiącu nie zmienia miesiąca, więc przychód jest jak dotąd', async () => {
    const faktury = [zaliczka('zal-1', '2027-01-12', 5_000), rozliczajaca('roz-1', '2027-01-25', 20_000, ['zal-1'], { sale_date: '2027-01-29' })];
    expect(await przychod('2027-01', faktury)).toBe(20_000);
  });

  it('rozliczenie z importu z późniejszym wykonaniem: brak także w miesiącu wykonania', async () => {
    const faktury = [{ ...zImportu('roz-i', 'ROZ', '2027-01-25', 15_000), sale_date: '2027-02-10' }];
    expect((await miesiaceBrakow(2027, faktury)).braki).toEqual([['ROZ-I', '2027-01'], ['ROZ-I', '2027-02']]);
  });
});

describe('niezmiennik D36', () => {
  it('dowolne zaliczki, ich korekta i miesiąc wykonania: cały przychód zamówienia jest w miesiącu wykonania, w innych miesiącach zero', async () => {
    const mies = fc.integer({ min: 1, max: 12 });
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(mies, fc.integer({ min: 1, max: 500_000 })), { minLength: 1, maxLength: 4 }), mies, fc.integer({ min: 0, max: 900_000 }), mies, async (zaliczki, mW, resztaGr, mKorekty) => {
        const data = (m: number, d: number) => `2027-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const nettoGr = zaliczki.reduce((s, [, gr]) => s + gr, resztaGr);
        const faktury = [
          ...zaliczki.map(([m, gr], i) => zaliczka(`zal-${i}`, data(m, 5 + i), gr / 100)),
          rozliczajaca('roz-1', data(mW, 20), nettoGr / 100, zaliczki.map((_, i) => `zal-${i}`)),
          korekta('kor-1', data(mKorekty, 25), -zaliczki[0][1] / 100, 'zal-0'),
        ];
        const [k, e] = [await kpir(2027, faktury), await ewidencja(2027, faktury)];
        for (let m = 1; m <= 12; m++) {
          const [od, doDnia] = okres(data(m, 1).slice(0, 7));
          const oczekiwane = m === mW ? nettoGr : 0;
          expect([sumyKpir(wierszeKpirOkresu(k, od, doDnia)).kolumny.k7, sumyOkresu(wierszeOkresu(e, od, doDnia)).razemGr]).toEqual([oczekiwane, oczekiwane]);
        }
        const inne = ['KOR-1', ...zaliczki.flatMap(([m], i) => (m === mW ? [] : [`ZAL-${i}`]))].sort();
        for (const ksiega of [k, e]) {
          expect(ksiega.pominiete.map((p) => p.numer).sort()).toEqual(inne);
          expect(ksiega.braki).toEqual([]);
        }
      }),
      { numRuns: 60 },
    );
  });
});

describe('zaliczka i rozliczenie z importu nie mają powiązania', () => {
  it.each([
    ['zaliczka', 'ZAL', 'zaliczka z importu'],
    ['faktura rozliczająca', 'ROZ', 'faktura rozliczająca z importu'],
  ])('%s: brak z numerem i wyjściem w obu księgach, nie niższy przychód', async (_, typ, opis) => {
    for (const ksiega of await poza(2027, [zImportu('imp-1', typ, '2027-02-10', 5_000)])) {
      expect(ksiega.wiersze).toEqual([]);
      expect(ksiega.pominiete).toEqual([]);
      expect(ksiega.braki).toEqual([{ numer: 'IMP-1', dzien: '2027-02-10', tekst: expect.stringContaining('IMP-1') }]);
      expect(ksiega.braki[0].tekst).toContain(opis);
      expect(ksiega.braki[0].tekst).toContain('po zgłoszeniu w Pomocy');
    }
  });

  it('rozliczenie z importu do paragonu: brak także wtedy, gdy raport kasy pokrywa jego kwotę', async () => {
    const roz = { ...zImportu('imp-1', 'ROZ', '2027-02-10', 15_000), fa3_data: { annotations: {}, ksefMarkers: { fp: true } } };
    const raport = {
      id: 'rk-1', tenant_id: FIRMA, rodzaj: 'raport_kasy', data_przychodu: '2027-02-28', data_wpisu: '2027-02-28',
      dokument: 'RK/02', kwota_gr: 15_000_00, stawka_pb: null, kolumna: null, opis: null,
    };
    for (const ksiega of await poza(2027, [roz], raport)) {
      expect(ksiega.pominiete).toEqual([]);
      expect(ksiega.braki.map((b) => [b.numer, b.tekst.includes('faktura rozliczająca z importu')])).toEqual([['IMP-1', true]]);
    }
  });

  it('korekta z importu: rodzaj z pliku (KOR_ZAL, KOR_ROZ) daje brak, choć kolumna ma samo KOR; korekta zwykłej faktury wchodzi różnicą', async () => {
    const poprawia = { correctedInvoices: [{ ksefNumber: zImportu('imp-1', 'VAT', '2027-02-10', 5_000).ksef_number }] };
    const korektaZPliku = (rodzaj: string, z: object = {}) => ({ ...zImportu('imp-2', 'KOR', '2027-02-11', -1_000), correction_cause: 'nowa_okolicznosc', fa3_data: { annotations: {}, parsed: { invoiceTypeCode: rodzaj, ...z } } });
    // KOR_ROZ też: rozliczenie z importu ma samą resztę po zaliczkach, więc jego różnica nie jest różnicą zamówienia.
    for (const rodzaj of ['KOR_ZAL', 'KOR_ROZ']) {
      for (const ksiega of await poza(2027, [korektaZPliku(rodzaj)])) {
        expect(ksiega.wiersze).toEqual([]);
        expect(ksiega.braki.map((b) => [b.numer, /korekta zaliczki.*po zgłoszeniu w Pomocy/.test(b.tekst)])).toEqual([['IMP-2', true]]);
      }
    }
    // Import sprzed zapisu rodzaju z pliku: w firmie z zaliczkami korekty zwykłej faktury nie da się odróżnić od korekty zaliczki.
    const bezRodzaju = zImportu('imp-3', 'KOR', '2027-02-11', -1_000);
    // Bez zaliczek w firmie też brak: nie wiadomo, którą fakturę poprawia (Z-076).
    expect((await poza(2027, [bezRodzaju])).map((k) => [k.wiersze, [...new Set(k.braki.map((b) => b.numer))]])).toEqual([[[], ['IMP-3']], [[], ['IMP-3']]]);
    for (const ksiega of await poza(2027, [zaliczka('zal-1', '2027-01-12', 5_000), bezRodzaju])) {
      expect(ksiega.braki).toEqual([{ numer: 'IMP-3', dzien: '2027-02-11', tekst: expect.stringMatching(/bez zapisanego rodzaju.*po zgłoszeniu w Pomocy/) }]);
    }
    const faktury = [zImportu('imp-1', 'VAT', '2027-02-10', 5_000), korektaZPliku('KOR', poprawia)];
    expect(await przychod('2027-02', faktury)).toBe(4_000);
    // Z-076: korekta sprzed zapisu rodzaju bierze go z faktury, którą wskazuje numer w pliku (Z-090), także w firmie z zaliczkami.
    const wskazuje = (f: Wiersz) => ({ ...bezRodzaju, correction_cause: 'nowa_okolicznosc', fa3_data: { annotations: {}, parsed: { correctedInvoices: [{ ksefNumber: f.ksef_number }] } } });
    const zal = zaliczka('zal-1', '2027-01-12', 5_000);
    expect(await przychod('2027-02', [zal, faktury[0], wskazuje(faktury[0])])).toBe(4_000);
    // Numer zaliczki: korekta zaliczki nie zmienia przychodu (D36).
    for (const ksiega of await poza(2027, [{ ...zal, ksef_number: 'ZAL-W-KSEF' }, faktury[0], wskazuje({ ...zal, ksef_number: 'ZAL-W-KSEF' })])) {
      expect(ksiega.pominiete.find((p) => p.numer === 'IMP-3')?.tekst).toContain('Korekta zaliczki');
    }
  });
});

describe('korekta zaliczki', () => {
  const zal = zaliczka('zal-1', '2027-01-12', 5_000);
  const roz = rozliczajaca('roz-1', '2027-03-15', 20_000, ['zal-1']);

  it.each([null, 'nowa_okolicznosc', 'blad_rachunkowy'])('przyczyna %s: zaliczka nie jest przychodem, więc korekta nie zmienia żadnego miesiąca', async (correction_cause) => {
    const faktury = [zal, korekta('kor-1', '2027-02-05', -1_000, 'zal-1', { correction_cause }), roz];
    expect(await Promise.all(['2027-01', '2027-02', '2027-03', '2027-04'].map((m) => przychod(m, faktury)))).toEqual([0, 0, 20_000, 0]);
    for (const ksiega of await poza(2027, faktury)) {
      expect(ksiega.braki).toEqual([]);
      expect(ksiega.pominiete.find((p) => p.numer === 'KOR-1')?.tekst).toContain('Korekta zaliczki');
    }
  });

  it('zaliczka z poprzedniego roku, korekta w tym roku przed wykonaniem i po nim', async () => {
    const stara = zaliczka('zal-1', '2026-12-18', 5_000);
    const faktury = [stara, korekta('kor-1', '2027-01-05', -1_000, 'zal-1'), roz, korekta('kor-2', '2027-04-05', -500, 'zal-1')];
    expect(await Promise.all(['2027-01', '2027-03', '2027-04'].map((m) => przychod(m, faktury)))).toEqual([0, 20_000, 0]);
  });

  it('zaliczka z miesiąca wykonania: korekta też nie zmienia pełnej kwoty zamówienia; korekta zwykłej faktury wchodzi różnicą', async () => {
    const zamowienie = [zaliczka('zal-1', '2027-03-02', 3_000), rozliczajaca('roz-1', '2027-03-15', 8_000, ['zal-1']), korekta('kor-1', '2027-03-20', -1_000, 'zal-1')];
    expect(await przychod('2027-03', zamowienie)).toBe(8_000);
    expect(await przychod('2027-03', [dokument('fv-1', '2027-03-02', 3_000), korekta('kor-1', '2027-03-20', -1_000, 'fv-1')])).toBe(2_000);
  });

  it('korekta, której faktury pierwotnej nie ma w odczycie: w firmie z zaliczkami brak, nie różnica w przychodzie', async () => {
    const kor = korekta('kor-1', '2027-02-05', -1_000, 'nie-ma');
    for (const ksiega of await poza(2027, [zaliczka('zal-1', '2027-01-12', 5_000), kor])) {
      expect(ksiega.wiersze).toEqual([]);
      expect(ksiega.braki).toEqual([{ numer: 'KOR-1', dzien: '2027-02-05', tekst: expect.stringMatching(/nie udało się odczytać.*po zgłoszeniu w Pomocy/) }]);
    }
    // Łańcuch korekt dłuższy niż granica odczytu: też nie wiadomo, co koryguje ostatnia.
    const lancuch = Array.from({ length: 7 }, (_, i) => korekta(`k-${i}`, '2027-02-05', -10, i === 0 ? 'zal-1' : `k-${i - 1}`));
    const [ksiega] = await poza(2027, [zaliczka('zal-1', '2027-01-12', 5_000), ...lancuch]);
    expect([ksiega.wiersze, ksiega.braki.map((b) => b.numer)]).toEqual([[], ['K-6']]);
    // Bez żadnej zaliczki w firmie też brak: nie wiadomo, kiedy powstał przychód z poprawianej faktury (Z-076).
    for (const k of await poza(2027, [kor])) expect([k.wiersze, [...new Set(k.braki.map((b) => b.numer))]]).toEqual([[], ['KOR-1']]);
  });

  it('korekta zaliczki i rozliczenia z importu: brak w miesiącu korekty, bo pełnej kwoty zamówienia nie znamy', async () => {
    for (const typ of ['ZAL', 'ROZ']) {
      const zWystawiona = [zImportu('imp-1', typ, '2027-01-10', 5_000), korekta('kor-1', '2027-02-05', -1_000, 'imp-1')];
      for (const ksiega of await poza(2027, zWystawiona)) {
        expect(ksiega.wiersze).toEqual([]);
        expect(ksiega.braki.map((b) => [b.numer, b.dzien])).toEqual([['IMP-1', '2027-01-10'], ['KOR-1', '2027-02-05']]);
      }
    }
  });
});

describe('środowisko KSeF firmy', () => {
  // Dokument z innego środowiska w okresie zatrzymuje całą ewidencję (`assertAcceptedInvoiceEnvironmentComplete`),
  // więc nowe zapytania mogą go spotkać tylko poza rokiem: w grudniu przed nim albo w styczniu po nim.
  it('zaliczka z innego środowiska nie wchodzi ani do kwoty, ani na listę pominiętych, ani do uwag', async () => {
    const obca = zaliczka('zal-9', '2026-12-18', 5_000, { ksef_environment: INNE_ENV });
    const faktury = [obca, rozliczajaca('roz-1', '2027-01-15', 20_000, ['zal-9'])];
    expect(await przychod('2027-01', faktury)).toBe(20_000);
    for (const ksiega of await poza(2027, faktury)) expect([ksiega.pominiete, ksiega.braki, ksiega.wiersze]).toEqual([[], [], ['ROZ-1']]);
    expect((await kpir(2027, faktury)).wiersze[0].uwagi).toBeNull();
  });

  it('zaliczka z innego środowiska w tym samym roku zatrzymuje odczyt komunikatem, zamiast pomieszać kwoty', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const faktury = [zaliczka('zal-9', '2027-02-03', 5_000, { ksef_environment: INNE_ENV }), rozliczajaca('roz-1', '2027-02-15', 20_000, ['zal-9'])];
    expect(await czytajKpir(klient(faktury, 'skala'), FIRMA, 2027, { kurs })).toEqual({ ok: false, komunikat: KOMUNIKAT_SRODOWISKO });
    vi.restoreAllMocks();
  });

  it('rozliczenie z innego środowiska albo z innej firmy nie jest wykonaniem zaliczki', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-31T12:00:00Z') });
    try {
      const roz = (z: Record<string, unknown>) => rozliczajaca('roz-1', '2027-01-05', 20_000, ['zal-1'], { sale_date: '2026-12-30', ...z });
      const zal = zaliczka('zal-1', '2026-12-03', 5_000);
      // Kontrola: to samo rozliczenie ze środowiska firmy jest wykonaniem w grudniu.
      expect(await przychod('2026-12', [zal, roz({})])).toBe(20_000);
      for (const z of [{ ksef_environment: INNE_ENV }, { tenant_id: 'firma-2' }]) {
        for (const ksiega of await poza(2026, [zal, roz(z)])) expect([ksiega.wiersze, ksiega.pominiete.map((p) => p.numer)]).toEqual([[], ['ZAL-1']]);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('odczyt i forma opodatkowania', () => {
  it('zaliczka w firmie na ryczałcie nie trafia na listę pominiętych KPiR (i odwrotnie)', async () => {
    const faktury = [zaliczka('zal-1', '2027-01-12', 5_000)];
    const k = await czytajKpir(klient(faktury, 'ryczalt'), FIRMA, 2027, { kurs });
    const e = await czytajEwidencje(klient(faktury, 'skala'), FIRMA, 2027, { kurs });
    expect([k.ok && k.kpir.pominiete, e.ok && e.ewidencja.pominiete]).toEqual([[], []]);
  });

  it('błąd odczytu zaliczek kończy się komunikatem, nie kwotą bez zaliczek', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const rodzaj of ['advance', 'final']) {
      const baza = klient([zaliczka('zal-1', '2027-02-03', 5_000), rozliczajaca('roz-1', '2027-02-15', 20_000, ['zal-1'])], 'skala');
      const zBledem = {
        from: (t: string) => {
          const b = baza.from(t) as unknown as { eq: (c: string, v: unknown) => unknown; then: unknown };
          const eq = b.eq;
          b.eq = (c, v) => {
            if (c === 'invoice_kind' && v === rodzaj) b.then = (ok: (x: unknown) => unknown) => Promise.resolve({ data: null, count: null, error: { message: 'timeout' } }).then(ok);
            return eq(c, v);
          };
          return b;
        },
      } as unknown as SupabaseClient;
      expect(await czytajKpir(zBledem, FIRMA, 2027, { kurs })).toEqual({ ok: false, komunikat: KOMUNIKAT_ODCZYT });
      expect(await czytajKpir(baza, FIRMA, 2027, { kurs })).toMatchObject({ ok: true });
    }
    vi.restoreAllMocks();
  });
});

describe('uwagi i powody', () => {
  const f = (z: Partial<FakturaEwidencji>) => ({ rodzaj: 'rozliczenie', waluta: 'PLN', rozliczoneZaliczkiGr: 0, ...z }) as FakturaEwidencji;
  const zl = (gr: number) => String(gr / 100);

  it('długa lista numerów jest skrócona z liczbą pozostałych, więc kurs po niej mieści się w 256 znakach', () => {
    const numery = Array.from({ length: 30 }, (_, i) => `ZAL/${i + 1}/01/2027`);
    const [u] = uwagiRozliczenia(f({ zaliczkiPozaPrzychodem: { kwotaGr: 100, numery } }), zl);
    expect(u).toBe('Rozliczenie w pełnej kwocie, zaliczki poza przychodem 1 PLN (ZAL/1/01/2027, ZAL/2/01/2027, ZAL/3/01/2027, ZAL/4/01/2027 i jeszcze 26)');
    expect(uwagiRozliczenia(f({ rodzaj: 'zwykla' }), zl)).toEqual([]);
  });

  it('„Ten miesiąc”: zdanie o zaliczkach bez rozliczenia do końca miesiąca, bez rozliczonych w innym miesiącu', async () => {
    const { pominiete } = await kpir(2027, [
      zaliczka('zal-1', '2027-01-12', 5_000), rozliczajaca('roz-1', '2027-02-15', 20_000, ['zal-1']),
      zaliczka('zal-2', '2027-02-20', 700), zaliczka('zal-3', '2027-03-02', 800),
    ]);
    expect(zdanieCzekajacychZaliczek({ pominiete }, '2027-01-31')).toBeNull();
    expect(zdanieCzekajacychZaliczek({ pominiete }, '2027-02-28')).toMatch(/: ZAL-2\. .*zamówienie już wykonano.*po zgłoszeniu w Pomocy/);
  });

  it('miesiąc wykonania rozstrzyga: ten sam miesiąc innego roku to nie ten sam okres', () => {
    const z = { rodzaj: 'zaliczka', dataWystawienia: '2026-03-10', dataSprzedazy: '2026-03-10' } as const;
    expect(zaliczkaNieJestPrzychodem({ ...z, zaliczkaRozliczonaDnia: '2026-03-31' })).toBeNull();
    expect(zaliczkaNieJestPrzychodem({ ...z, zaliczkaRozliczonaDnia: '2027-03-10' })).toContain('nie jest przychodem');
    expect(zaliczkaNieJestPrzychodem({ ...z, rodzaj: 'zwykla' })).toBeNull();
  });
});
