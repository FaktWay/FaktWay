import type { SupabaseClient } from '@supabase/supabase-js';
import fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { sumyOkresu, wierszeOkresu } from '@/lib/ksiegowosc/ewidencja';
import { czytajEwidencje, KOMUNIKAT_ODCZYT, KOMUNIKAT_SRODOWISKO } from '@/lib/ksiegowosc/ewidencja-dane';
import { sumyKpir, wierszeKpirOkresu } from '@/lib/ksiegowosc/kpir';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import { PARAMETRY, parametryRoku } from '@/lib/ksiegowosc/parametry';
import type { ParametryRoku } from '@/lib/ksiegowosc/parametry/typy';
import { pytaniaMiesiaca, pytanieDlaTelefonu } from '@/lib/ksiegowosc/pytania';
import { ryczaltMiesiaca } from '@/lib/ksiegowosc/ryczalt';
import { czytajTenMiesiac, doZatwierdzenia } from '@/lib/ksiegowosc/ten-miesiac-dane';
import { fakePostgrest } from '../helpers/fake-postgrest';
import { odpowiedziKorekt } from '../helpers/odpowiedzi-korekt';

/**
 * Z-074 (reguła R-0039-v4, art. 14 ust. 1e ustawy o PIT): przychód z usługi
 * rozliczanej okresami powstaje ostatniego dnia okresu, od razu w kwocie po
 * korekcie. Za jaki okres jest faktura, mówi klient; bez odpowiedzi miesiąc ma
 * brak. Prawdziwa ścieżka: `czytajEwidencje`, `czytajKpir` i `czytajTenMiesiac`
 * na atrapie bazy, która filtruje wiersze. Podpis sekcji parametrów jest podstawiony.
 */

const m = vi.hoisted(() => ({ biuro: false }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), firmaMaBiuro: async () => m.biuro, widziKwotyBiura: async () => true }));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({ ...(await orig<object>()), czytajVat: async () => ({ ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true }) }));

const FIRMA = 'firma-1';
const ENV = process.env.KSEF_ENV as string;
type Wiersz = Record<string, unknown> & { id: string };

const Z_PLIKU = { ...PARAMETRY };
beforeAll(() => {
  for (const [rok, zPliku] of Object.entries(Z_PLIKU)) {
    const p = structuredClone(zPliku);
    for (const sekcja of Object.values(p)) if (typeof sekcja === 'object') sekcja.sprawdzila = { kto: 'test', data: '2026-12-01' };
    (PARAMETRY as Record<string, ParametryRoku>)[rok] = p;
  }
});
afterAll(() => void Object.assign(PARAMETRY, Z_PLIKU));

const faktura = (id: string, dzien: string, netto: number, z: Record<string, unknown> = {}): Wiersz => ({
  id, tenant_id: FIRMA, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: ENV,
  internal_number: id.toUpperCase(), ksef_number: `1234567890-${id}`, issue_date: dzien, sale_date: dzien, net_total: netto,
  invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: null, parent_invoice_id: null, correction_cause: null,
  currency: 'PLN', buyer_data: { nip: '1234567890', name: 'Najemca' }, origin: null, fa3_data: {}, recurring_invoice_id: null, recurring_period: null, ...z,
});
const korekta = (id: string, dzien: string, netto: number, pierwotna: string, z: Record<string, unknown> = {}) =>
  faktura(id, dzien, netto, { invoice_kind: 'correction', invoice_type: 'KOR', sale_date: null, parent_invoice_id: pierwotna, correction_cause: 'nowa_okolicznosc', ...z });
const cykliczna = (id: string, dzien: string, netto: number, z: Record<string, unknown> = {}) =>
  faktura(id, dzien, netto, { recurring_invoice_id: 'szablon-1', recurring_period: dzien.slice(0, 7), ...z });
const odp = (dotyczyId: string, odpowiedz: Record<string, string>, dotyczy = 'faktura'): Wiersz =>
  ({ id: `o-${dotyczyId}`, tenant_id: FIRMA, rodzaj: 'okres_uslugi', dotyczy, dotyczy_id: dotyczyId, odpowiedz });
/** Odpowiedź firmy na jedno pytanie o noclegi (Z-132); „nie” zostawia pytanie o okres przy każdej fakturze najmu. */
const doby = (wybor: string): Wiersz => ({ id: 'o-doby', tenant_id: FIRMA, rodzaj: 'noclegi', dotyczy: 'firma', dotyczy_id: FIRMA, odpowiedz: { doby: wybor } });

type Profil = 'najem' | 'ryczalt' | 'skala';
interface Baza { faktury: Wiersz[]; odpowiedzi?: Wiersz[]; szablony?: Wiersz[]; pozycje?: Wiersz[]; rozliczenia?: Wiersz[]; profil?: Profil; wersje?: [string, Profil][] }
type Zapytanie = { or(f: string): Zapytanie; lte?: unknown };
function klient(b: Baza): SupabaseClient {
  const wersje = b.wersje ?? [['2026-01-01', b.profil ?? 'najem'] as [string, Profil]];
  const baza = fakePostgrest({
    invoices: b.faktury,
    invoice_line_items: b.pozycje ?? [],
    odpowiedzi_ksiegowe: [...(b.odpowiedzi ?? []), ...odpowiedziKorekt(b.faktury)],
    recurring_invoices: b.szablony ?? [],
    tax_settlements: b.rozliczenia ?? [],
    tax_profiles: wersje.map(([od, profil]) => ({
      id: `p-${od}`, tenant_id: FIRMA, valid_from: od, forma: profil === 'skala' ? 'skala' : 'ryczalt', stawka_domyslna: { najem: 850, ryczalt: 1200, skala: null }[profil],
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

async function ewidencja(b: Baza, rok = 2027) {
  const w = await czytajEwidencje(klient(b), FIRMA, rok, { kwotyDlaBiura: true });
  if (!w.ok) throw new Error(w.komunikat);
  return w;
}
const okres = (miesiac: string): [string, string] => [`${miesiac}-01`, `${miesiac}-31`];
/** Przychód miesiąca w złotych albo „brak”. */
async function przychod(b: Baza, miesiac: string): Promise<number | 'brak'> {
  const { ewidencja: e } = await ewidencja(b, Number(miesiac.slice(0, 4)));
  if (e.braki.some((x) => x.dzien.startsWith(miesiac))) return 'brak';
  return sumyOkresu(wierszeOkresu(e, ...okres(miesiac))).razemGr / 100;
}
/** Ryczałt miesiąca w złotych, bez odliczeń. */
async function ryczalt(b: Baza, miesiac: string): Promise<number> {
  const { ewidencja: e } = await ewidencja(b, Number(miesiac.slice(0, 4)));
  expect(e.braki).toEqual([]);
  const w = ryczaltMiesiaca(
    { przychodWgStawekGr: sumyOkresu(wierszeOkresu(e, ...okres(miesiac))).stawki, spoleczneZaplaconeGr: 0, zdrowotnaZaplaconaGr: 0, nadwyzkaZPoprzednichGr: 0 },
    parametryRoku(Number(miesiac.slice(0, 4)))!.ryczalt.liczby,
  );
  if (!w.ok) throw new Error('ryczałt bez kwoty');
  return w.ryczalt.ryczaltGr / 100;
}

beforeEach(() => void (m.biuro = false));

describe('R-0039-v4: przychód ostatniego dnia okresu, w kwocie po korekcie', () => {
  const ROK = [
    faktura('wczesniej', '2027-09-30', 104_000),
    faktura('czynsz-10', '2027-10-05', 8_000),
    faktura('czynsz-11', '2027-10-28', 8_000),
    korekta('kor-11', '2027-10-30', -6_000, 'czynsz-11', { correction_cause: 'nowa_okolicznosc' }),
  ];
  const wystawienia = [odp('wczesniej', { okres: 'wystawienia' }), odp('czynsz-10', { okres: 'wystawienia' })];

  it('czynsz za listopad z fakturą z 28 października, obniżoną 30 października: ryczałt 1 000 zł za październik i 250 zł za listopad', async () => {
    const b = { faktury: ROK, odpowiedzi: [...wystawienia, odp('czynsz-11', { okres: 'nastepny' })] };
    expect([await ryczalt(b, '2027-10'), await ryczalt(b, '2027-11')]).toEqual([1_000, 250]);
    // „Inny okres” z tymi samymi dniami daje to samo.
    const zDat = { faktury: ROK, odpowiedzi: [...wystawienia, odp('czynsz-11', { okres: 'inny', od: '2027-11-01', do: '2027-11-30' })] };
    expect([await ryczalt(zDat, '2027-10'), await ryczalt(zDat, '2027-11')]).toEqual([1_000, 250]);
  });

  it('przełom roku: czynsz za styczeń 2027 z fakturą i korektą z grudnia 2026: grudzień bez przychodu, ryczałt za styczeń 170 zł, w KPiR 2 000 zł', async () => {
    const faktury = [cykliczna('czynsz-1', '2026-12-28', 8_000), korekta('kor-1', '2026-12-30', -6_000, 'czynsz-1')];
    const odpowiedzi = [odp('szablon-1', { okres: 'nastepny' }, 'szablon')];
    expect(await przychod({ faktury, odpowiedzi }, '2026-12')).toBe(0);
    expect(await ryczalt({ faktury, odpowiedzi }, '2027-01')).toBe(170);
    const { ewidencja: e } = await ewidencja({ faktury, odpowiedzi });
    expect(e.wiersze.map((w) => [w.dowod, w.dataPrzychodu, w.dataWpisu, w.uwagi])).toEqual([
      ['CZYNSZ-1', '2027-01-31', '2027-01-31', 'Usługa za okres do 31.01.2027'],
      ['KOR-1', '2027-01-31', '2027-01-31', 'Korekta (różnica); Usługa za okres do 31.01.2027'],
    ]);

    const kpir = async (rok: number) => {
      const w = await czytajKpir(klient({ faktury, odpowiedzi, profil: 'skala' }), FIRMA, rok);
      if (!w.ok) throw new Error(w.komunikat);
      expect(w.kpir.braki).toEqual([]);
      return w.kpir;
    };
    expect((await kpir(2026)).wiersze).toEqual([]);
    expect(sumyKpir(wierszeKpirOkresu(await kpir(2027), ...okres('2027-01'))).kolumny.k7).toBe(2_000_00);
  });

  it('okres roczny z fakturą z jesieni: faktura i jej korekta sprzed grudnia wchodzą w roku końca okresu', async () => {
    const faktury = [faktura('abonament', '2026-10-05', 1_200), korekta('kor', '2026-11-10', -200, 'abonament')];
    const odpowiedzi = [odp('abonament', { okres: 'inny', od: '2026-10-01', do: '2027-09-30' })];
    expect([await przychod({ faktury, odpowiedzi }, '2026-10'), await przychod({ faktury, odpowiedzi }, '2026-11'), await przychod({ faktury, odpowiedzi }, '2027-09')]).toEqual([0, 0, 1_000]);
  });

  it('korekta po końcu okresu zostaje w dniu wystawienia, a błąd rachunkowy wraca do okresu faktury', async () => {
    const dane = (przyczyna: string) => ({
      faktury: [faktura('czynsz', '2027-03-28', 8_000), korekta('kor', '2027-05-04', -1_000, 'czynsz', { correction_cause: przyczyna })],
      odpowiedzi: [odp('czynsz', { okres: 'nastepny' })],
    });
    const miesiace = async (p: string) => [await przychod(dane(p), '2027-03'), await przychod(dane(p), '2027-04'), await przychod(dane(p), '2027-05')];
    expect(await miesiace('nowa_okolicznosc')).toEqual([0, 8_000, -1_000]);
    expect(await miesiace('blad_rachunkowy')).toEqual([0, 7_000, 0]);
  });

  it('czynsz z dołu: faktura ze stycznia za grudzień należy do poprzedniego roku', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2028-02-10T10:00:00Z') });
    try {
      const faktury = [cykliczna('czynsz', '2028-01-03', 500)];
      expect(await przychod({ faktury }, '2027-12')).toBe('brak');
      const odpowiedzi = [odp('szablon-1', { okres: 'poprzedni' }, 'szablon')];
      expect([await przychod({ faktury, odpowiedzi }, '2027-12'), await przychod({ faktury, odpowiedzi }, '2028-01')]).toEqual([500, 0]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('KPiR: te same braki i ten sam dzień co w ewidencji', () => {
  const kpir = async (b: Baza, rok: number) => {
    const w = await czytajKpir(klient({ profil: 'skala', ...b }), FIRMA, rok);
    if (!w.ok) throw new Error(w.komunikat);
    return { ...w.kpir, pytania: w.pytania };
  };
  const braki = async (b: Baza, rok: number) => (await kpir(b, rok)).braki.map((x) => [x.dokument, x.dzien]);

  it('bez odpowiedzi: brak z numerem w każdym możliwym miesiącu czytanego roku, bez wiersza, z pytaniem', async () => {
    const maj = { faktury: [cykliczna('maj', '2027-05-28', 900, { sale_date: '2027-05-20' })] };
    const k = await kpir(maj, 2027);
    expect(k.braki.map((x) => [x.dokument, x.dzien])).toEqual([['MAJ', '2027-04-30'], ['MAJ', '2027-05-20'], ['MAJ', '2027-06-01']]);
    expect(k.braki[1].komunikat).toContain('Faktura MAJ jest fakturą cykliczną, a nie wiadomo, za jaki okres');
    expect([k.wiersze, k.pytania.map((p) => p.dotyczyId)]).toEqual([[], ['szablon-1']]);
    const grudzien = { faktury: [cykliczna('grudzien', '2026-12-28', 900)] };
    expect([await braki(grudzien, 2026), await braki(grudzien, 2027)]).toEqual([[['GRUDZIEN', '2026-11-30'], ['GRUDZIEN', '2026-12-28']], [['GRUDZIEN', '2027-01-01']]]);
  });

  it('miesiąc z ryczałtem ma brak w ewidencji, a nie w KPiR; miesiąc bez ustawień w obu', async () => {
    const faktury = [cykliczna('maj', '2027-05-28', 900)];
    const zmiana: Baza = { faktury, wersje: [['2026-01-01', 'skala'], ['2027-06-01', 'ryczalt']] };
    expect(await braki(zmiana, 2027)).toEqual([['MAJ', '2027-04-30'], ['MAJ', '2027-05-28']]);
    expect((await ewidencja(zmiana)).ewidencja.braki.map((x) => x.dzien)).toEqual(['2027-06-01']);
    const start: Baza = { faktury, wersje: [['2027-05-01', 'skala']] };
    expect((await braki(start, 2027)).map((x) => x[1])).toEqual(['2027-04-30', '2027-05-28', '2027-06-01']);
    expect((await ewidencja(start)).ewidencja.braki.map((x) => x.dzien)).toEqual(['2027-04-30']);
  });

  it('po odpowiedzi: dzień i uwaga z okresu, a gdy okres kończy się w dniu z dat, bez uwagi', async () => {
    const po = async (b: Baza) => (await kpir(b, 2027)).wiersze.map((w) => [w.dowod, w.data, w.kwoty.k7, w.uwagi]);
    const odpowiedzi = [odp('szablon-1', { okres: 'nastepny' }, 'szablon')];
    expect(await po({ faktury: [cykliczna('maj', '2027-05-28', 900), korekta('kor', '2027-05-30', -100, 'maj')], odpowiedzi })).toEqual([
      ['KOR', '2027-06-30', -100_00, 'Korekta (różnica); Usługa za okres do 30.06.2027'],
      ['MAJ', '2027-06-30', 900_00, 'Usługa za okres do 30.06.2027'],
    ]);
    expect(await po({ faktury: [cykliczna('maj', '2027-05-31', 900)], odpowiedzi: [odp('szablon-1', { okres: 'wystawienia' }, 'szablon')] })).toEqual([['MAJ', '2027-05-31', 900_00, null]]);
  });

  it('brak z importu mówi o księdze, nie o ewidencji', async () => {
    const imp = faktura('imp', '2027-05-10', 100, { origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true } } });
    const zal = faktura('zal', '2027-05-11', 100, { origin: 'ksef_import', invoice_type: 'ZAL', fa3_data: { annotations: {} } });
    const teksty = (await kpir({ faktury: [imp, zal] }, 2027)).braki.map((x) => x.komunikat);
    expect(teksty).toEqual([expect.stringContaining('nie wszedł do księgi z błędną datą'), expect.stringContaining('nie wszedł do księgi w złej kwocie')]);
  });
});

describe('niezmiennik: faktura i korekta są w dokładnie jednym miesiącu, a bez odpowiedzi w żadnym', () => {
  it('dowolne daty, okresy i korekty przez cztery lata', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-01-15T10:00:00Z') });
    const LATA = [2026, 2027, 2028, 2029];
    const dzien = (d: string, dni: number) => new Date(Date.parse(d) + dni * 86_400_000).toISOString().slice(0, 10);
    try {
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 40, max: 700 }), fc.integer({ min: -40, max: 60 }), fc.integer({ min: 0, max: 120 }), fc.constantFrom('wystawienia', 'poprzedni', 'nastepny', 'inny'), fc.integer({ min: 0, max: 300 }), async (start, sprzedaz, poFakturze, okresOdp, dlugosc) => {
          const wystawiona = dzien('2026-01-01', start);
          const faktury = [cykliczna('f', wystawiona, 1_000, { sale_date: dzien(wystawiona, sprzedaz), recurring_period: wystawiona.slice(0, 4) }), korekta('k', dzien(wystawiona, poFakturze), -300, 'f')];
          const odpowiedz: Record<string, string> = okresOdp === 'inny' ? { okres: 'inny', od: wystawiona, do: dzien(wystawiona, dlugosc) } : { okres: okresOdp };
          const wiersze: string[] = [];
          const zBrakow: string[] = [];
          for (const rok of LATA) {
            const po = await ewidencja({ faktury, profil: 'ryczalt', odpowiedzi: [odp('f', odpowiedz)] }, rok);
            // Korekta usługi za okres (nie czynszu), wystawiona po jego końcu, ma brak zamiast kwoty (Z-076).
            for (const b of po.ewidencja.braki) expect([b.dokument, b.komunikat.includes('poprawia fakturę za okres')]).toEqual(['K', true]);
            zBrakow.push(...po.ewidencja.braki.map((b) => b.dokument));
            wiersze.push(...po.ewidencja.wiersze.map((w) => w.dowod));
            const bez = await ewidencja({ faktury, profil: 'ryczalt' }, rok);
            expect(bez.ewidencja.wiersze).toEqual([]);
            // Miesiąc, do którego przychód trafi po odpowiedzi, bez niej ma brak.
            const zBrakiem = new Set(bez.ewidencja.braki.map((b) => b.dzien.slice(0, 7)));
            for (const w of po.ewidencja.wiersze) expect(zBrakiem).toContain(w.dataPrzychodu.slice(0, 7));
          }
          // Brak ma dokładnie korekta wystawiona po końcu okresu z odpowiedzi.
          const [rokF, mcF] = wystawiona.split('-').map(Number);
          const przesuniecie = okresOdp === 'poprzedni' ? -1 : okresOdp === 'nastepny' ? 1 : 0;
          const koniec = okresOdp === 'inny' ? dzien(wystawiona, dlugosc) : new Date(Date.UTC(rokF, mcF + przesuniecie, 0)).toISOString().slice(0, 10);
          const poOkresie = String(faktury[1].issue_date) > koniec;
          expect([wiersze.sort(), zBrakow.length > 0]).toEqual([poOkresie ? ['F'] : ['F', 'K'], poOkresie]);
        }),
        { numRuns: 60 },
      );
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);
});

describe('pytanie i brak', () => {
  it('bez odpowiedzi miesiąc wystawienia i sąsiednie mają brak z numerem faktury i pytanie, nigdy kwotę z samych dat', async () => {
    const b = { faktury: [faktura('czynsz', '2027-05-28', 8_000), korekta('kor', '2027-06-30', -500, 'czynsz')], odpowiedzi: [doby('nie')] };
    const { ewidencja: e, pytania } = await ewidencja(b);
    expect(e.wiersze).toEqual([]);
    expect(e.braki.filter((x) => x.dokument === 'CZYNSZ').map((x) => x.dzien)).toEqual(['2027-04-30', '2027-05-28', '2027-06-01', '2027-07-01', '2027-08-01', '2027-09-01', '2027-10-01', '2027-11-01', '2027-12-01']);
    expect(e.braki.find((x) => x.dzien === '2027-05-28')!.komunikat).toMatch(/^Faktura CZYNSZ ma stawkę najmu, a nie wiadomo, za jaki okres\..*maj 2027.*w najnowszej aplikacji FaktWay na telefonie/);
    expect(e.braki.some((x) => x.dokument === 'KOR' && x.dzien.startsWith('2027-06') && x.komunikat.includes('Korekta KOR dotyczy faktury CZYNSZ'))).toBe(true);
    expect(pytaniaMiesiaca(pytania, '2027-05').map(pytanieDlaTelefonu)).toMatchObject([
      { rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczyId: 'czynsz', tytul: 'Faktura CZYNSZ z 28.05.2027', odpowiedz: null, pola: [{ klucz: 'okres', rodzaj: 'wybor' }, { klucz: 'od', kluczDo: 'do', rodzaj: 'okres' }] },
      { rodzaj: 'noclegi', dotyczy: 'firma', odpowiedz: { doby: 'nie' } },
      { rodzaj: 'korekta', dotyczy: 'faktura', dotyczyId: 'kor', odpowiedz: { przyczyna: 'nowa_okolicznosc', okolicznosci: 'nie' } },
    ]);
    expect(pytaniaMiesiaca(pytania, '2027-03')).toEqual([]);
  });

  it('po odpowiedzi i po jej zmianie kwoty liczą się od nowa, a pytanie zostaje przy miesiącu z możliwością zmiany', async () => {
    const faktury = [faktura('czynsz', '2027-05-28', 8_000)];
    const po = async (okresOdp: string) => {
      const b = { faktury, odpowiedzi: [odp('czynsz', { okres: okresOdp })] };
      return [await przychod(b, '2027-04'), await przychod(b, '2027-05'), await przychod(b, '2027-06')];
    };
    expect([await po('poprzedni'), await po('wystawienia'), await po('nastepny'), await po('nie')]).toEqual([[8_000, 0, 0], [0, 8_000, 0], [0, 0, 8_000], [0, 8_000, 0]]);
    const { pytania } = await ewidencja({ faktury, odpowiedzi: [odp('czynsz', { okres: 'nastepny' })] });
    for (const miesiac of ['2027-05', '2027-06']) {
      expect(pytaniaMiesiaca(pytania, miesiac).map(pytanieDlaTelefonu)).toMatchObject([{ odpowiedz: { okres: 'nastepny' }, odpowiedzTekst: 'Za następny miesiąc (czerwiec 2027)' }]);
    }
  });

  it('zatwierdzony miesiąc pokazuje zmianę po zatwierdzeniu, gdy zmieniła się odpowiedź', async () => {
    const b: Baza = { profil: 'ryczalt', faktury: [cykliczna('abonament', '2027-05-28', 8_000)], odpowiedzi: [odp('szablon-1', { okres: 'wystawienia' }, 'szablon')], rozliczenia: [] };
    const ryczaltMaja = async () => {
      const dane = await czytajTenMiesiac(klient(b), FIRMA, '2027-05', { odbiorca: { biuro: 'pracownik' } });
      if (!dane.ok) throw new Error(dane.braki.join(' '));
      return doZatwierdzenia(dane).find((p) => p.rodzaj === 'ryczalt') ?? null;
    };
    const przed = await ryczaltMaja();
    expect(przed?.kwotaGr).toBe(960_00);
    b.rozliczenia = [{
      id: 'r1', tenant_id: FIRMA, okres: '2027-05-01', rodzaj: 'ryczalt', wersja: 1, kwota_gr: przed!.kwotaGr, termin: '2027-06-21', status: 'zatwierdzone',
      wejscia_hash: przed!.wejsciaHash, zatwierdzone_o: '2027-06-01T10:00:00Z', zaplacone_o: null, spoleczne_bez_fp: null,
    }];
    expect(await ryczaltMaja()).toBeNull();
    b.odpowiedzi = [odp('szablon-1', { okres: 'nastepny' }, 'szablon')];
    expect((await ryczaltMaja())?.kwotaGr).toBe(0);
  });

  it('„to nie jest usługa za okres” zostawia dzień z dat, a sprzedaż z późniejszego miesiąca niż wystawienie idzie do księgowej', async () => {
    const faktury = [faktura('zestaw', '2027-05-28', 900, { sale_date: '2027-07-02' })];
    expect([await przychod({ faktury, profil: 'ryczalt' }, '2027-05'), await przychod({ faktury, profil: 'ryczalt' }, '2027-07')]).toEqual(['brak', 'brak']);
    const b: Baza = { faktury, profil: 'ryczalt', odpowiedzi: [odp('zestaw', { okres: 'nie' })] };
    const { ewidencja: e } = await ewidencja(b);
    expect(e.braki.map((x) => x.dzien.slice(0, 7))).toEqual(['2027-05', '2027-06', '2027-07']);
    expect(e.braki[0]!.komunikat).toMatch(/ustala wtedy księgowa.*Pomocy/);
  });

  it('zwykła faktura bez żadnego z czterech powodów nie daje pytania; każdy powód daje', async () => {
    const zwykla = faktura('zwykla', '2027-05-10', 100);
    const importowana = faktura('import', '2027-05-10', 100, { origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { period: { from: '2027-05-01', to: '2027-05-31' } } } });
    const pytaniaDla = async (b: Baza) => (await ewidencja(b)).pytania.map((p) => p.faktura.numer);
    expect(await pytaniaDla({ profil: 'ryczalt', faktury: [zwykla] })).toEqual([]);
    expect((await ewidencja({ profil: 'ryczalt', faktury: [zwykla] })).ewidencja.wiersze).toHaveLength(1);
    // Najem włączony, ale pozycja ma inną stawkę: to nie czynsz.
    expect(await pytaniaDla({ faktury: [zwykla], pozycje: [{ id: 'l1', invoice_id: 'zwykla', net_amount: 100, ryczalt_rate: 12 }] })).toEqual([]);
    expect(await pytaniaDla({ faktury: [zwykla] })).toEqual(['ZWYKLA']);
    // Stawka najmu ponad progiem 100 000 zł to też czynsz.
    expect(await pytaniaDla({ faktury: [zwykla], pozycje: [{ id: 'l1', invoice_id: 'zwykla', net_amount: 100, ryczalt_rate: 12.5 }] })).toEqual(['ZWYKLA']);
    expect(await pytaniaDla({ profil: 'ryczalt', faktury: [cykliczna('cykl', '2027-05-10', 100)] })).toEqual(['CYKL']);
    expect(await pytaniaDla({ profil: 'ryczalt', faktury: [faktura('pozniej', '2027-05-10', 100, { sale_date: '2027-06-01' })] })).toEqual(['POZNIEJ']);
    const zImportu = await ewidencja({ profil: 'ryczalt', faktury: [importowana] });
    expect(pytanieDlaTelefonu(zImportu.pytania[0]!).tresc).toContain('okres od 01.05.2027 do 31.05.2027');
  });

  it('odpowiedź przy szablonie obowiązuje następne faktury bez nowego pytania; wzór, kwartalna i po usunięciu szablonu pyta o siebie', async () => {
    const szablony: Wiersz[] = [{ id: 'szablon-1', tenant_id: FIRMA, template_invoice_id: 'wzor', frequency: 'monthly' }];
    const faktury = [cykliczna('marzec', '2027-03-28', 100), cykliczna('kwiecien', '2027-04-28', 100)];
    const bez = await ewidencja({ profil: 'ryczalt', faktury, szablony });
    expect(pytaniaMiesiaca(bez.pytania, '2027-04')).toHaveLength(1);
    expect(pytanieDlaTelefonu(pytaniaMiesiaca(bez.pytania, '2027-03')[0]!)).toMatchObject({ dotyczy: 'szablon', dotyczyId: 'szablon-1', pola: [{ klucz: 'okres' }] });
    const b: Baza = { profil: 'ryczalt', faktury, szablony, odpowiedzi: [odp('szablon-1', { okres: 'nastepny' }, 'szablon')] };
    expect((await ewidencja(b)).ewidencja.wiersze.map((w) => [w.dowod, w.dataPrzychodu])).toEqual([['MARZEC', '2027-04-30'], ['KWIECIEN', '2027-05-31']]);
    const zWzorem = await ewidencja({ ...b, faktury: [faktura('wzor', '2027-02-28', 100), ...faktury] });
    expect(pytaniaMiesiaca(zWzorem.pytania, '2027-03')[0]).toMatchObject({ dotyczy: 'faktura', dotyczyId: 'wzor', odpowiedz: null });
    // Szablonu już nie ma, ale wyzwalacz z 00260 zapisał, że wzór dalej czeka.
    const dawny = await ewidencja({ profil: 'ryczalt', faktury: [faktura('wzor', '2027-02-28', 100)], odpowiedzi: [odp('wzor', { okres: 'czeka' })] });
    expect([dawny.ewidencja.wiersze, dawny.pytania.map((p) => p.dotyczyId)]).toEqual([[], ['wzor']]);
    const kwartalna = cykliczna('kwartal', '2027-04-02', 100, { recurring_period: '2027-Q2' });
    const bezSzablonu = cykliczna('dawna', '2027-04-02', 100, { recurring_invoice_id: null });
    for (const f of [kwartalna, bezSzablonu]) expect((await ewidencja({ ...b, faktury: [f] })).pytania).toMatchObject([{ dotyczy: 'faktura', dotyczyId: f.id, odpowiedz: null }]);
  });

  it('firma prowadzona przez biuro pytania nie dostaje, a kwoty są z dat jak dotąd, także przy zapisanej odpowiedzi', async () => {
    m.biuro = true;
    const faktury = [faktura('czynsz', '2027-10-28', 8_000), korekta('kor', '2027-10-30', -6_000, 'czynsz')];
    for (const odpowiedzi of [[], [odp('czynsz', { okres: 'nastepny' })]]) {
      const w = await ewidencja({ faktury, odpowiedzi });
      // O korektę program pyta także firmę z biurem (Z-076).
      expect(w.pytania.map((p) => p.rodzaj)).toEqual(['korekta']);
      expect(w.ewidencja.wiersze.map((x) => [x.dowod, x.dataPrzychodu, x.uwagi])).toEqual([['CZYNSZ', '2027-10-28', null], ['KOR', '2027-10-30', 'Korekta (różnica)']]);
    }
  });

  it('paragon i zaliczka mają własne zasady, więc program nie pyta o okres', async () => {
    const faktury = [faktura('fp', '2027-05-10', 100, { fa3_data: { ksefMarkers: { fp: 'true' } } }), faktura('zal', '2027-05-10', 100, { invoice_kind: 'advance', invoice_type: 'ZAL' })];
    expect((await ewidencja({ faktury })).pytania).toEqual([]);
  });

  it.each([
    ['różne daty sprzedaży', { saleDates: { unclear: true, period: { from: '2027-01-01', to: '2027-01-31' } } }],
    ['nieznane sumy', { saleDates: { period: { from: '2027-01-01', to: '2027-01-31' } }, lineAmountTotalsUnknown: true }],
  ])('import z okresem, %s: brak także w miesiącu okresu, a po odpowiedzi tylko tam, bez kwoty', async (_, tresc) => {
    const imp = faktura('imp', '2026-12-28', 8_000, { origin: 'ksef_import', sale_date: '2027-01-31', fa3_data: { annotations: {}, ...tresc } });
    const kor = korekta('kor', '2027-01-15', -6_000, 'x', { origin: 'ksef_import', parent_invoice_id: null, fa3_data: { annotations: {}, parsed: { invoiceTypeCode: 'KOR', correctedInvoices: [{ ksefNumber: '1234567890-imp' }] } } });
    const b: Baza = { profil: 'ryczalt', faktury: [imp, kor] };
    expect([await przychod(b, '2026-12'), await przychod(b, '2027-01')]).toEqual(['brak', 'brak']);
    const po = { ...b, odpowiedzi: [odp('imp', { okres: 'nastepny' })] };
    expect([await przychod(po, '2026-12'), await przychod(po, '2027-01')]).toEqual([0, 'brak']);
    expect((await ewidencja(po)).ewidencja.braki.map((x) => x.komunikat).join()).toContain('Faktura IMP');
  });

  it('faktura nieprzyjęta w KSeF nie jest w księdze w żadnym roku, z okresem i bez niego, więc nie wypada z obu lat przez okres', async () => {
    const nieprzyjeta = { ksef_status: 'draft', ksef_number: null, ksef_environment: null };
    for (const f of [cykliczna('czynsz', '2026-12-28', 100, nieprzyjeta), faktura('zwykla', '2026-12-28', 100, nieprzyjeta)]) {
      for (const rok of [2026, 2027]) {
        const w = await ewidencja({ faktury: [f], profil: 'ryczalt', odpowiedzi: [odp('szablon-1', { okres: 'nastepny' }, 'szablon')] }, rok);
        expect([w.ewidencja.wiersze, w.ewidencja.braki, w.pytania]).toEqual([[], [], []]);
      }
    }
  });

  it('próg i zasłanianie najmu działają po odpowiedzi: klient ma brak w miesiącu okresu, a nie w miesiącu faktury', async () => {
    const b = { faktury: [faktura('czynsz', '2027-05-28', 100)], odpowiedzi: [odp('czynsz', { okres: 'nastepny' })] };
    const klientBezBiura = await czytajEwidencje(klient(b), FIRMA, 2027);
    expect(klientBezBiura.ok && klientBezBiura.ewidencja.braki).toMatchObject([{ dokument: 'CZYNSZ', dzien: '2027-06-30', zasloniety: true }]);
  });

  it('nie wiadomo, z jakiego środowiska KSeF jest faktura z grudnia za styczeń: odmowa; z innego środowiska: pominięta', async () => {
    const wynik = (srodowisko: string | null) =>
      czytajEwidencje(klient({ faktury: [cykliczna('czynsz', '2026-12-28', 100, { ksef_environment: srodowisko })], profil: 'ryczalt' }), FIRMA, 2027);
    expect(await wynik(null)).toEqual({ ok: false, komunikat: KOMUNIKAT_SRODOWISKO });
    expect(await wynik(ENV === 'test' ? 'production' : 'test')).toMatchObject({ ok: true, ewidencja: { wiersze: [], braki: [] } });
  });

  it('kwartał i rok bez odpowiedzi: brak także tam, gdzie okres może się kończyć, w następnym roku też', async () => {
    const kwartal = { faktury: [cykliczna('kwartal', '2027-10-02', 8_000, { recurring_period: '2027-Q4' })], profil: 'ryczalt' as const };
    expect(await przychod(kwartal, '2027-12')).toBe('brak');
    const rok = { faktury: [cykliczna('rok', '2026-07-02', 1_200, { recurring_period: '2026' })], profil: 'ryczalt' as const };
    expect([await przychod(rok, '2027-06'), (await ewidencja(rok)).pytania.length]).toEqual(['brak', 1]);
    // Wzór szablonu rocznego nie ma zapisanego okresu.
    const wzor = { faktury: [faktura('wzor', '2026-07-02', 1_200)], szablony: [{ id: 'szablon-1', tenant_id: FIRMA, template_invoice_id: 'wzor', frequency: 'yearly' }], profil: 'ryczalt' as const };
    expect([await przychod(wzor, '2027-12'), await przychod(wzor, '2028-01')]).toEqual(['brak', 0]);
    // Abonament za cały 2027 r. wystawiony jesienią 2026 r.
    const zGory = { faktury: [cykliczna('rok', '2026-11-15', 12_000, { recurring_period: '2026' })], odpowiedzi: [odp('rok', { okres: 'inny', od: '2027-01-01', do: '2027-12-31' })], profil: 'ryczalt' as const };
    expect([await przychod(zGory, '2026-11'), await przychod(zGory, '2027-12')]).toEqual([0, 12_000]);
  });

  it('czynsz ze stycznia za grudzień ma pytanie, choć parametrów nowego roku jeszcze nie ma', async () => {
    const rokBez = Math.max(...Object.keys(Z_PLIKU).map(Number)) + 1;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${rokBez}-01-10T10:00:00Z`) });
    try {
      expect(await przychod({ faktury: [faktura('czynsz', `${rokBez}-01-03`, 8_000)] }, `${rokBez - 1}-12`)).toBe('brak');
    } finally {
      vi.useRealTimers();
    }
  });

  it('korekta z importu idzie za fakturą z numeru KSeF w pliku; bez numeru jest brak w tych samych miesiącach co dotąd, bez pytania (Z-076)', async () => {
    const IMPORT = { origin: 'ksef_import', parent_invoice_id: null };
    const czynsz = faktura('czynsz', '2027-10-28', 8_000, { origin: 'ksef_import', fa3_data: { annotations: {} } });
    const kor = (correctedInvoices: object[]) => korekta('kor', '2027-10-30', -6_000, 'czynsz', { ...IMPORT, fa3_data: { annotations: {}, parsed: { invoiceTypeCode: 'KOR', correctedInvoices } } });
    const odpowiedzi = [odp('czynsz', { okres: 'nastepny' })];
    const miesiace = async (b: Baza) => [await przychod(b, '2027-10'), await przychod(b, '2027-11')];
    expect(await miesiace({ faktury: [czynsz, kor([{ ksefNumber: '1234567890-czynsz' }])], odpowiedzi })).toEqual([0, 2_000]);
    const bez = { faktury: [czynsz, kor([])], odpowiedzi };
    // Nie wiadomo, którą fakturę poprawia, więc miesiąc ustala księgowa, także po dawnej odpowiedzi o okres.
    for (const dawna of [[], [odp('kor', { okres: 'nastepny' })]]) {
      const b = { ...bez, odpowiedzi: [...odpowiedzi, ...dawna] };
      expect(await miesiace(b)).toEqual(['brak', 'brak']);
      const w = await ewidencja(b);
      expect([w.ewidencja.braki.map((x) => x.dokument), w.pytania.map((p) => p.dotyczyId)]).toEqual([expect.arrayContaining(['KOR']), ['czynsz']]);
    }
  });

  it('korekta z grudnia bez odnalezionej faktury nie wypada z obu lat, choć usługi za okres są tylko w starym roku: brak stoi w obu', async () => {
    const kor = korekta('kor', '2026-12-28', -6_000, 'nieznana', { origin: 'ksef_import', parent_invoice_id: null, fa3_data: { annotations: {}, parsed: { invoiceTypeCode: 'KOR' } } });
    const b: Baza = { faktury: [cykliczna('maj', '2026-05-05', 100, { recurring_period: '2026-05' }), kor], odpowiedzi: [odp('szablon-1', { okres: 'wystawienia' }, 'szablon')], profil: 'ryczalt' };
    expect([await przychod(b, '2026-12'), await przychod(b, '2027-01')]).toEqual(['brak', 'brak']);
  });

  it('faktura z innego środowiska KSeF nie daje pytania, a zapis z odległym rokiem to brak odpowiedzi', async () => {
    const obca = cykliczna('obca', '2026-12-28', 100, { ksef_environment: ENV === 'test' ? 'production' : 'test' });
    expect((await ewidencja({ faktury: [obca], profil: 'ryczalt' })).pytania).toEqual([]);
    expect(await przychod({ faktury: [faktura('czynsz', '2027-05-28', 100)], odpowiedzi: [odp('czynsz', { okres: 'inny', od: '2072-05-01', do: '2072-05-31' })] }, '2027-05')).toBe('brak');
  });

  it.each<[string, [string, Profil][], string, string]>([
    ['najem dopiero od stycznia', [['2026-01-01', 'ryczalt'], ['2027-01-01', 'najem']], '2026-12-28', 'nastepny'],
    ['pierwsze ustawienia od stycznia', [['2027-01-01', 'najem']], '2026-12-28', 'nastepny'],
    ['skala, a od stycznia ryczałt z najmem', [['2026-01-01', 'skala'], ['2027-01-01', 'najem']], '2026-12-28', 'nastepny'],
    ['najem tylko do grudnia, czynsz z dołu', [['2026-01-01', 'najem'], ['2027-01-01', 'ryczalt']], '2027-01-03', 'poprzedni'],
  ])('czynsz na przełomie ustawień, %s: pytanie, potem miesiąc okresu', async (_, wersje, dzien, okresOdp) => {
    const faktury = [faktura('czynsz', dzien, 8_000)];
    const cel = okresOdp === 'nastepny' ? '2027-01' : '2026-12';
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-20T10:00:00Z') });
    try {
      expect(await przychod({ faktury, wersje }, cel)).toBe('brak');
      expect((await ewidencja({ faktury, wersje, odpowiedzi: [doby('nie')] }, Number(cel.slice(0, 4)))).pytania.map((p) => p.dotyczyId)).toEqual(['czynsz', FIRMA]);
      expect(await przychod({ faktury, wersje, odpowiedzi: [odp('czynsz', { okres: okresOdp })] }, cel)).toBe(8_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('korekta z grudnia, która może poprawiać zaliczkę (D36): brak w swoim roku, a w następnym ani wiersza, ani pytania', async () => {
    const kor = korekta('kor', '2026-12-28', -6_000, 'x', { origin: 'ksef_import', parent_invoice_id: null, fa3_data: { annotations: {} } });
    const b: Baza = {
      profil: 'ryczalt', faktury: [faktura('zal', '2026-06-01', 500, { invoice_kind: 'advance', invoice_type: 'ZAL' }), kor],
      odpowiedzi: [odp('szablon-1', { okres: 'wystawienia' }, 'szablon'), odp('kor', { okres: 'nastepny' })],
    };
    expect((await ewidencja(b, 2026)).ewidencja.braki.map((x) => [x.dokument, x.dzien])).toEqual([['KOR', '2026-12-28']]);
    const nowy = await ewidencja(b, 2027);
    expect([nowy.ewidencja.wiersze, nowy.ewidencja.braki, nowy.pytania]).toEqual([[], [], []]);
  });

  it('stara faktura bez środowiska KSeF nie zatrzymuje roku, do którego jej okres nie należy', async () => {
    const b: Baza = { profil: 'ryczalt', faktury: [cykliczna('luty', '2026-02-10', 100, { ksef_environment: null })], odpowiedzi: [odp('szablon-1', { okres: 'wystawienia' }, 'szablon')] };
    expect((await ewidencja(b, 2027)).ewidencja.wiersze).toEqual([]);
  });

  it('odległa data sprzedaży: brak zostaje przy miesiącu wystawienia i sprzedaży', async () => {
    const b = { faktury: [cykliczna('literowka', '2027-10-02', 100, { sale_date: '2024-05-31' })], profil: 'ryczalt' as const };
    expect([await przychod(b, '2027-09'), await przychod(b, '2027-10'), await przychod(b, '2027-11')]).toEqual(['brak', 'brak', 'brak']);
  });

  it('zaliczka z brzegu roku nie wchodzi z grudnia do stycznia, choć program czyta poprzedni rok', async () => {
    const faktury = [faktura('zal', '2026-12-10', 500, { invoice_kind: 'advance', invoice_type: 'ZAL' }), cykliczna('czynsz', '2026-12-28', 100)];
    const w = await ewidencja({ faktury, profil: 'ryczalt', odpowiedzi: [odp('szablon-1', { okres: 'nastepny' }, 'szablon')] });
    expect([w.ewidencja.wiersze.map((x) => x.dowod), w.ewidencja.pominiete, w.ewidencja.braki]).toEqual([['CZYNSZ'], [], []]);
  });

  it('nieodczytane odpowiedzi to odmowa, nie kwota z dat', async () => {
    const dobry = klient({ faktury: [faktura('czynsz', '2027-05-28', 8_000)] });
    const zly = { from: (t: string) => (t === 'odpowiedzi_ksiegowe' ? (() => { throw new Error('awaria'); })() : (dobry as unknown as { from(x: string): unknown }).from(t)) } as unknown as SupabaseClient;
    expect(await czytajEwidencje(zly, FIRMA, 2027)).toEqual({ ok: false, komunikat: KOMUNIKAT_ODCZYT });
  });
});

describe('Z-132: jedno pytanie o noclegi', () => {
  const MIESIACE = ['2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06'];
  /** 40 noclegów w miesiącu po 200 zł; faktura z 2. dnia następnego miesiąca zdarza się co dziesiąta. */
  const NOCLEGI = MIESIACE.flatMap((miesiac, i) =>
    Array.from({ length: 40 }, (_, n) => {
      const sprzedaz = `${miesiac}-${String((n % 28) + 1).padStart(2, '0')}`;
      return faktura(`noc-${i}-${n}`, n % 10 === 9 ? `2027-${String(i + 2).padStart(2, '0')}-02` : sprzedaz, 200, { sale_date: sprzedaz });
    }),
  );
  const cele = (p: readonly { rodzaj: string; dotyczy: string; dotyczyId: string }[]) => p.map((x) => `${x.rodzaj}:${x.dotyczy}:${x.dotyczyId}`);
  const wMiesiacu = async (b: Baza, miesiac: string) => pytaniaMiesiaca((await ewidencja(b)).pytania, miesiac);

  it('240 faktur za noclegi od stycznia do czerwca: jedno pytanie, a po „tak” kwoty w miesiącach sprzedaży', async () => {
    expect(NOCLEGI).toHaveLength(240);
    const bez = await ewidencja({ faktury: NOCLEGI });
    expect([bez.ewidencja.wiersze, cele(bez.pytania)]).toEqual([[], [`noclegi:firma:${FIRMA}`]]);
    for (const miesiac of MIESIACE) expect(pytaniaMiesiaca(bez.pytania, miesiac)).toHaveLength(1);
    // Brak odsyła do pytania, które naprawdę stoi na liście.
    expect(bez.ewidencja.braki[0]!.komunikat).toMatch(/ma stawkę najmu, a nie wiadomo, za jaki okres\..*Pytanie o wynajem na doby jest w najnowszej aplikacji/);
    expect(pytanieDlaTelefonu(bez.pytania[0]!)).toMatchObject({ rodzaj: 'noclegi', dotyczy: 'firma', dotyczyId: FIRMA, odpowiedz: null, pola: [{ klucz: 'doby', rodzaj: 'wybor', opcje: [{ wartosc: 'tak' }, { wartosc: 'nie' }] }] });

    const po = await ewidencja({ faktury: NOCLEGI, odpowiedzi: [doby('tak')] });
    expect(po.ewidencja.braki).toEqual([]);
    expect(MIESIACE.map((x) => sumyOkresu(wierszeOkresu(po.ewidencja, ...okres(x))).razemGr)).toEqual(MIESIACE.map(() => 8_000_00));
    // Pytanie zostaje do zmiany, dalej jedno.
    expect(pytaniaMiesiaca(po.pytania, '2027-03').map(pytanieDlaTelefonu)).toMatchObject([{ rodzaj: 'noclegi', odpowiedz: { doby: 'tak' } }]);
  });

  it('najem miesięczny: z szablonu pyta jak dziś, a bez szablonu po „nie” każda faktura pyta o siebie', async () => {
    expect(cele((await ewidencja({ faktury: [cykliczna('czynsz', '2027-05-28', 100)] })).pytania)).toEqual(['okres_uslugi:szablon:szablon-1']);
    const faktury = [faktura('maj', '2027-05-28', 100), faktura('czerwiec', '2027-06-28', 100)];
    const nie = await wMiesiacu({ faktury, odpowiedzi: [doby('nie')] }, '2027-06');
    expect(cele(nie)).toEqual(['okres_uslugi:faktura:maj', 'okres_uslugi:faktura:czerwiec', `noclegi:firma:${FIRMA}`]);
    expect(await przychod({ faktury, odpowiedzi: [doby('nie')] }, '2027-05')).toBe('brak');
  });

  it('odpowiedź przy jednej fakturze wygrywa z „tak” dla firmy', async () => {
    const faktury = [faktura('nocleg', '2027-05-10', 200), faktura('czynsz', '2027-05-28', 3_000)];
    const b = { faktury, odpowiedzi: [doby('tak'), odp('czynsz', { okres: 'nastepny' })] };
    expect([await przychod(b, '2027-05'), await przychod(b, '2027-06')]).toEqual([200, 3_000]);
    expect(cele(await wMiesiacu(b, '2027-06'))).toEqual(['okres_uslugi:faktura:czynsz']);
  });

  it('„tak” nie zdejmuje pytania z innego powodu: szablon, okres z pliku i sprzedaż z późniejszego miesiąca', async () => {
    const faktury = [
      cykliczna('cykl', '2027-05-10', 100), faktura('pozniej', '2027-05-10', 100, { sale_date: '2027-06-01' }),
      faktura('plik', '2027-05-10', 100, { origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { period: { from: '2027-05-01', to: '2027-05-31' } } } }),
    ];
    for (const odpowiedzi of [[], [doby('tak')]]) {
      expect(cele((await ewidencja({ faktury, odpowiedzi })).pytania).sort()).toEqual(['okres_uslugi:faktura:plik', 'okres_uslugi:faktura:pozniej', 'okres_uslugi:szablon:szablon-1']);
    }
  });

  it('korekta noclegu: przed odpowiedzią czeka z fakturą, po „tak” wchodzi w dniu wystawienia, a druga korekta tej samej faktury ma brak (Z-076)', async () => {
    const faktury = [faktura('nocleg', '2027-01-10', 200), korekta('kor', '2028-03-02', -50, 'nocleg', { correction_cause: 'blad_rachunkowy' }), korekta('kor-2', '2027-03-02', -30, 'nocleg')];
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2028-04-10T10:00:00Z') });
    try {
      expect(cele((await ewidencja({ faktury })).pytania)).toEqual([`noclegi:firma:${FIRMA}`, 'korekta:faktura:kor-2']);
      expect(await przychod({ faktury }, '2027-03')).toBe('brak');
      const b = { faktury, odpowiedzi: [doby('tak')] };
      // Drugiej korekty tej samej faktury nie ma na zamkniętej liście reguły (R-0031-v5), a brak w styczniu zatrzymuje próg najmu.
      expect([await przychod(b, '2027-01'), await przychod(b, '2027-03')]).toEqual(['brak', 'brak']);
      const jedna = { ...b, faktury: [faktury[0], faktury[2]] };
      expect([await przychod(jedna, '2027-01'), await przychod(jedna, '2027-03')]).toEqual([200, -30]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('dwie faktury za noclegi, każda z jedną korektą: po „tak” obie korekty wchodzą według swojej przyczyny', async () => {
    const faktury = [faktura('nocleg', '2027-01-10', 200), faktura('nocleg-2', '2027-01-12', 100), korekta('kor', '2027-04-02', -50, 'nocleg', { correction_cause: 'blad_rachunkowy' }), korekta('kor-2', '2027-03-02', -30, 'nocleg-2')];
    const b = { faktury, odpowiedzi: [doby('tak')] };
    expect([await przychod(b, '2027-01'), await przychod(b, '2027-03'), await przychod(b, '2027-04')]).toEqual([250, -30, 0]);
  });

  it('firma z biurem i firma bez najmu pytania nie dostają, a zapis spoza listy albo dla innej firmy to brak odpowiedzi', async () => {
    expect((await ewidencja({ profil: 'ryczalt', faktury: [faktura('zwykla', '2027-05-10', 100)] })).pytania).toEqual([]);
    for (const zly of [doby('moze'), { ...doby('tak'), dotyczy_id: 'inna' }]) {
      expect(await przychod({ faktury: [faktura('nocleg', '2027-05-10', 200)], odpowiedzi: [zly] }, '2027-05')).toBe('brak');
    }
    m.biuro = true;
    expect((await ewidencja({ faktury: NOCLEGI })).pytania).toEqual([]);
  });
});

describe('treść', () => {
  it('NZ-TRESC-04: pytania i braki bez trybu rozkazującego i długich myślników', async () => {
    const faktury = [
      faktura('najem', '2027-05-28', 100), cykliczna('cykl', '2027-05-28', 100), faktura('pozniej', '2027-05-28', 100, { sale_date: '2027-06-02' }), korekta('kor', '2027-05-30', -10, 'najem'),
      faktura('ksiegowa', '2027-05-28', 100, { sale_date: '2027-06-02' }),
    ];
    const w = await ewidencja({ faktury, odpowiedzi: [odp('ksiegowa', { okres: 'nie' })] });
    const teksty = [...w.ewidencja.braki.map((b) => b.komunikat), ...w.pytania.map((p) => JSON.stringify(pytanieDlaTelefonu(p)))];
    expect(teksty.length).toBeGreaterThan(10);
    for (const t of teksty) expect(t).not.toMatch(/[—–]|(?<!\p{L})(?:wybierz|podaj|wpisz|uzupełnij|sprawdź|dodaj|odpowiedz(?=[ ,.])|zaznacz|otwórz|przejdź|należy|musisz|powinieneś)(?!\p{L})/iu);
  });
});
