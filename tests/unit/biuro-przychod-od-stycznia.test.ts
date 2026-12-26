import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listaKontrolna } from '@/lib/biuro/lista-kontrolna';
import { czytajMiesiacDoWysylki, czytajMiesiacKlienta, type DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { powodPonowienia, przeszkody, skladkiMiesiaca } from '@/lib/biuro/zatwierdzenie';
import { PARAMETRY } from '@/lib/ksiegowosc/parametry';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, powiazanie, SKLADKI, wyliczenie, zapis } from './helpers/miesiac-klienta';

/**
 * Z-121: składka zdrowotna przy ryczałcie zależy od przychodu od 1 stycznia, a program zna tylko ten, który ma
 * w FaktWay. Prawdziwe: odczyt miesiąca, reguła kwot, lista kontrolna, wyjątki i przeszkody. Atrapą jest baza
 * i wynik silnika (sam silnik z tą regułą: `biuro-zdrowotna-z-podpisem.test.ts`).
 */
const m = vi.hoisted(() => ({ client: null as unknown, tenMiesiac: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: async () => m.client }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: m.tenMiesiac }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));

const [T, BIURO, POPRZEDNIE] = [id(1), id(901), id(902)];
const TERAZ = new Date('2027-01-10T12:00:00Z');
const TYTUL = 'Przychód od stycznia';

interface Firma {
  powiazano?: string;
  start?: string | null;
  przychodGr?: number;
  zdrowotnaGr?: number;
  forma?: string;
  rodzaj?: 'dzialalnosc' | 'spolka';
  biuro?: string;
  tabele?: MemoryTables;
  pada?: string;
}

async function czytaj(miesiac: string, o: Firma = {}, odczyt: typeof czytajMiesiacKlienta | typeof czytajMiesiacDoWysylki = czytajMiesiacKlienta): Promise<DaneKlienta> {
  const { powiazano = '2027-01-04T10:00:00Z', start = '2019-05-01', przychodGr = 5_000_000, zdrowotnaGr = 49_835, forma = 'ryczalt', rodzaj = 'dzialalnosc', biuro = BIURO, tabele = {}, pada } = o;
  m.tenMiesiac.mockResolvedValue(
    wyliczenie([SKLADKI[0], { ...SKLADKI[1], kwotaGr: zdrowotnaGr }], { miesiac, profil: { forma, zusEtap: 'preferencyjny' }, przychodGr: 0, zdrowotna: { przychodNarastajacoGr: przychodGr } }),
  );
  const pamiec = memoryClient({ biuro_klienci: [powiazanie(biuro, T, powiazano)], tenants: [{ id: T, business_started_on: start }], ...tabele }, { maxRows: 1000 });
  const awaria = { data: null, error: { message: 'awaria' } };
  const padnij = () => {
    const q: Record<string, unknown> = new Proxy({}, { get: (_c, k) => (k === 'then' ? (tak: (w: unknown) => unknown) => Promise.resolve(awaria).then(tak) : () => q) });
    return q;
  };
  m.client = {
    auth: { getUser: async () => ({ data: { user: { id: id(2) } }, error: null }) },
    rpc: (nazwa: string) =>
      nazwa === 'moi_klienci_biura'
        ? memoryClient({ w: [{ tenant_id: T, biuro_id: biuro, rodzaj }] }).from('w').select()
        : Promise.resolve(awaria),
    from: (tabela: string) => {
      if (tabela === pada) return padnij();
      const q = pamiec.from(tabela);
      return Object.assign(q, { returns: () => q });
    },
  };
  const wynik = await odczyt(T, miesiac, TERAZ);
  if (!wynik.ok) throw new Error(wynik.powod);
  return wynik.dane as DaneKlienta;
}

const pozycja = (d: DaneKlienta, rodzaj: string) => skladkiMiesiaca(d).find((p) => p.rodzaj === rodzaj);
const zdrowotna = (d: DaneKlienta) => pozycja(d, 'zdrowotna');
const wyjatekPrzychodu = (d: DaneKlienta) => wyjatki(d).otwarte.find((w) => w.tytul === TYTUL);
const potwierdzony = (klucz: string, miesiac: string, o: Row = {}): MemoryTables => ({ biuro_miesiace: [{ ...zapis(), biuro_id: BIURO, tenant_id: T, miesiac: `${miesiac}-01`, sprawdzone_wyjatki: [klucz], ...o }] });

const podpisZus = PARAMETRY[2026]!.zus.sprawdzila;
beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  PARAMETRY[2026]!.zus.sprawdzila = podpisZus;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('biuro od 4 stycznia 2027, grudzień 2026: „brak” z powodem przy składce zdrowotnej, a składki społeczne bez zmian', async () => {
  const d = await czytaj('2026-12');
  const powod = expect.stringMatching(/od 1 stycznia 2026, a biuro prowadzi firmę w FaktWay od rozliczenia za grudzień 2026 i nie wiemy, czy jest tu cały wcześniejszy przychód\./);
  expect(zdrowotna(d)).toMatchObject({ rodzaj: 'zdrowotna', stan: 'brak', powod });
  expect(listaKontrolna(d).find((w) => w.id === 'wyliczenie')).toMatchObject({ stan: 'uwaga', zdanie: 'Policzone składki: 1 z 2.' });
  expect(przeszkody(d, TERAZ)).toContain('Wpisz kwotę: składka zdrowotna.');
  expect(pozycja(d, 'zus_spoleczne')).toMatchObject({ stan: 'kwota', kwotaGr: 42_086 });
  expect(wyjatekPrzychodu(d)).toMatchObject({
    link: '/reports/ewidencja?year=2026&month=12', powod: expect.stringContaining('od rozliczenia za grudzień 2026, a próg składki zdrowotnej zależy od przychodu od 1 stycznia 2026. Sprawdź przychód sprzed współpracy,'),
  });
});

describe('potwierdzenie', () => {
  it('z grudnia oddaje 498,35 zł w grudniu i w listopadzie, a w innym roku nie działa', async () => {
    const { klucz } = wyjatekPrzychodu(await czytaj('2026-12'))!;
    const tabele = potwierdzony(klucz, '2026-12');
    for (const miesiac of ['2026-12', '2026-11']) {
      const d = await czytaj(miesiac, { tabele });
      expect(zdrowotna(d)).toMatchObject({ stan: 'kwota', kwotaGr: 49_835 });
      expect(wyjatekPrzychodu(d)).toBeUndefined();
    }
    // Biuro od maja 2027: potwierdzony rok 2026 nic nie mówi o 2027.
    const pozniej = { powiazano: '2027-06-01T10:00:00Z' };
    const za2026 = wyjatekPrzychodu(await czytaj('2026-12', pozniej))!.klucz;
    expect(zdrowotna(await czytaj('2027-05', { ...pozniej, tabele: potwierdzony(za2026, '2026-12') }))).toMatchObject({ stan: 'brak' });
  });

  it.each<[string, Row]>([
    ['w wierszu poprzedniego biura', { biuro_id: POPRZEDNIE }],
    // Wiersz miesiąca przechodzi na nowe biuro razem ze sprawdzonymi wyjątkami (00244).
    ['w wierszu, który przejęło nowe biuro', { biuro_id: BIURO }],
  ])('poprzedniego biura nic nie daje nowemu: %s', async (_opis, wiersz) => {
    const { klucz } = wyjatekPrzychodu(await czytaj('2026-12', { biuro: POPRZEDNIE }))!;
    const d = await czytaj('2026-12', { tabele: potwierdzony(klucz, '2026-12', wiersz) });
    expect(zdrowotna(d)).toMatchObject({ stan: 'brak' });
    expect(wyjatekPrzychodu(d)).toBeDefined();
  });

  it('po ponownym powiązaniu firmy trzeba potwierdzić jeszcze raz', async () => {
    const { klucz } = wyjatekPrzychodu(await czytaj('2026-12', { powiazano: '2026-06-01T10:00:00Z' }))!;
    expect(zdrowotna(await czytaj('2026-12', { tabele: potwierdzony(klucz, '2026-05') }))).toMatchObject({ stan: 'brak' });
  });

  it('kwota wraca także przy wysyłce, a bez potwierdzenia zatwierdzonych kwot nie uznaje się za aktualne', async () => {
    const zatwierdzone = (klucze: string[]): MemoryTables => ({
      biuro_miesiace: [{ ...zapis(), biuro_id: BIURO, tenant_id: T, miesiac: '2026-12-01', sprawdzone_wyjatki: klucze, zatwierdzono_o: '2027-01-05T10:00:00Z' }],
      biuro_kwoty: [['zus_spoleczne', 42_086], ['zdrowotna', 49_835]].map(([rodzaj, kwota_gr], i) => ({
        id: id(70 + i), biuro_id: BIURO, tenant_id: T, miesiac: '2026-12-01', wersja: 1, rodzaj, kwota_gr, termin: '2026-12-21', zatwierdzil: null, zatwierdzono_o: '2027-01-05T10:00:00Z', wyslano_o: null, zaplacono_o: null, zaplacil: null,
      })),
    });
    const { klucz } = wyjatekPrzychodu(await czytaj('2026-12'))!;
    expect(powodPonowienia(await czytaj('2026-12', { tabele: zatwierdzone([]) }, czytajMiesiacDoWysylki))).toContain('nie wiemy, czy zatwierdzone są nadal aktualne');
    expect(powodPonowienia(await czytaj('2026-12', { tabele: zatwierdzone([klucz]) }, czytajMiesiacDoWysylki))).toBeNull();
  });
});

describe('kiedy przychód od stycznia jest znany bez potwierdzenia', () => {
  it.each<[string, string, string | null, string, 'kwota' | 'brak']>([
    ['pierwszy miesiąc to grudzień 2025', '2026-01-20T10:00:00Z', '2019-05-01', '2026-01', 'kwota'],
    ['pierwszy miesiąc to styczeń', '2026-02-10T10:00:00Z', '2019-05-01', '2026-03', 'kwota'],
    ['ostatnia chwila lutego w Warszawie', '2026-02-28T22:59:59Z', '2019-05-01', '2026-03', 'kwota'],
    ['pierwsza chwila marca w Warszawie', '2026-02-28T23:00:00Z', '2019-05-01', '2026-03', 'brak'],
    ['działalność od maja, biuro od rozliczenia za maj', '2026-06-01T10:00:00Z', '2026-05-05', '2026-06', 'kwota'],
    ['działalność od 1 maja', '2026-06-01T10:00:00Z', '2026-05-01', '2026-06', 'kwota'],
    ['działalność od ostatniego dnia kwietnia', '2026-06-01T10:00:00Z', '2026-04-30', '2026-06', 'brak'],
    ['działalność od marca, biuro od rozliczenia za maj', '2026-06-01T10:00:00Z', '2026-03-20', '2026-06', 'brak'],
    ['nieznany start działalności', '2026-06-01T10:00:00Z', null, '2026-06', 'brak'],
    ['miesiąc sprzed współpracy', '2026-06-01T10:00:00Z', '2019-05-01', '2026-03', 'brak'],
    ['następny rok po roku powiązania', '2026-06-01T10:00:00Z', '2019-05-01', '2027-01', 'kwota'],
  ])('%s', async (_opis, powiazano, start, miesiac, stan) => {
    const d = await czytaj(miesiac, { powiazano, start });
    expect(zdrowotna(d)?.stan).toBe(stan);
    expect(wyjatekPrzychodu(d) !== undefined).toBe(stan === 'brak');
  });

  it.each<[string, number, 'kwota' | 'brak']>([
    ['400 000 zł zostaje ponad 300 000 zł także po odjęciu pełnych składek', 40_000_000, 'kwota'],
    ['równo 300 000 zł', 30_000_000, 'brak'],
    ['200 000 zł, z dala od obu progów', 20_000_000, 'brak'],
  ])('znany przychód: %s', async (_opis, przychodGr, stan) => {
    PARAMETRY[2026]!.zus.sprawdzila = { kto: 'test', data: '2026-12-01' };
    const wynik = zdrowotna(await czytaj('2026-12', { przychodGr, zdrowotnaGr: 149_504 }));
    expect(wynik).toMatchObject(stan === 'kwota' ? { stan, kwotaGr: 149_504 } : { stan, doPotwierdzenia: { rok: '2026', odMiesiaca: '2026-12' } });
  });

  it.each<[string, number, boolean]>([
    ['65 000 zł blisko progu 60 000 zł', 6_500_000, true],
    ['310 000 zł blisko progu 300 000 zł', 31_000_000, true],
    ['400 000 zł bez podpisu sekcji ZUS', 40_000_000, false],
  ])('%s: potwierdzenie kwoty by nie oddało, więc go nie ma, a „brak” mówi o progu', async (_opis, przychodGr, podpis) => {
    PARAMETRY[2026]!.zus.sprawdzila = podpis ? { kto: 'test', data: '2026-12-01' } : null;
    const nieznany = await czytaj('2026-12', { przychodGr });
    expect(zdrowotna(nieznany)).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: expect.stringContaining('ponad próg') });
    expect(wyjatekPrzychodu(nieznany)).toBeUndefined();
    expect(zdrowotna(await czytaj('2026-12', { przychodGr, powiazano: '2025-06-01T10:00:00Z' }))).toEqual(zdrowotna(nieznany));
  });
});

it.each<[string, Firma]>([
  ['skala', { forma: 'skala' }],
  ['podatek liniowy', { forma: 'liniowy' }],
  ['spółka', { rodzaj: 'spolka' }],
])('%s: bez wyjątku, bo potwierdzenie nic by nie zmieniło', async (_opis, o) => {
  const d = await czytaj('2026-12', o);
  expect(wyjatekPrzychodu(d)).toBeUndefined();
  expect(zdrowotna(d)?.stan).not.toBe('kwota');
});

it.each<[string, Firma]>([
  ['dnia powiązania', { pada: 'biuro_klienci' }],
  ['startu działalności', { pada: 'tenants' }],
  ['potwierdzeń', { pada: 'biuro_miesiace' }],
  ['dnia powiązania, gdy go nie ma', { tabele: { biuro_klienci: [] } }],
  ['dnia powiązania, gdy jest nieczytelny', { powiazano: 'nie-data' }],
])('nieudany odczyt %s: „brak” z powodem błędu, także przy przychodzie ponad 300 000 zł', async (_opis, o) => {
  PARAMETRY[2026]!.zus.sprawdzila = { kto: 'test', data: '2026-12-01' };
  for (const przychodGr of [5_000_000, 40_000_000]) {
    const d = await czytaj('2026-12', { ...o, przychodGr });
    expect(zdrowotna(d)).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: expect.stringContaining('nie udało się sprawdzić, od kiedy biuro prowadzi firmę') });
    expect(wyjatekPrzychodu(d)).toBeUndefined();
    expect(przeszkody(d, TERAZ)).toContain('Wpisz kwotę: składka zdrowotna.');
  }
});
