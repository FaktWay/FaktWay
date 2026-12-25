import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listaKontrolna } from '@/lib/biuro/lista-kontrolna';
import { czytajMiesiacDoWysylki, czytajMiesiacKlienta, type DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { stanFirmy } from '@/lib/biuro/stan-klienta';
import { sprzedazDoSprawdzenia, wyjatki } from '@/lib/biuro/wyjatki';
import { przeszkody, skladkiMiesiaca } from '@/lib/biuro/zatwierdzenie';
import { PARAMETRY } from '@/lib/ksiegowosc/parametry';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, powiazanie, zapis } from './helpers/miesiac-klienta';

/**
 * Z-125: zaliczka bez dnia wykonania zamówienia nie jest przychodem w żadnym miesiącu (Z-073), więc próg składki
 * zdrowotnej przy ryczałcie (R-0041-v1) może wyjść za niski. Prawdziwe: odczyt miesiąca, ewidencja, silnik, reguła kwot,
 * wyjątki i przeszkody, wszystko na bazie w pamięci. Atrapy: wyłącznik modułu, VAT, kurs NBP i podpis sekcji ZUS.
 */
const m = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: async () => m.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({ ...(await orig<object>()), czytajVat: async () => ({ ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true }) }));
vi.mock('@/lib/nbp/client', async (orig) => ({ ...(await orig<object>()), nbpRateForCost: async () => ({ found: false }) }));

const [FIRMA, OSOBA, BIURO, INNE_BIURO] = [id(1), id(2), id(901), id(902)];
const [SPRZEDAZ, ZALICZKA, ROZLICZENIE] = [id(10), id(11), id(12)];
/** Próg 60 000 zł: do niego 498,35 zł, ponad nim 830,58 zł (kwoty na 2026 r. z R-0041-v1). */
const [NIZSZA, WYZSZA] = [49_835, 83_058];

const dokument = (nr: string, dzien: string, netto: number, o: Row = {}): Row => ({
  id: nr, tenant_id: FIRMA, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', internal_number: `FV/${nr.slice(-2)}`, ksef_number: `1234567890-${nr}`,
  issue_date: dzien, sale_date: dzien, net_total: netto, gross_total: netto * 1.23, invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: null, parent_invoice_id: null,
  correction_cause: null, currency: 'PLN', buyer_data: { nip: '1234567890', name: 'Nabywca' }, origin: null, fa3_data: {}, created_at: `${dzien}T10:00:00Z`, ...o,
});
/** Wartość zamówienia na fakturze jest brutto. */
const naZamowienie = (netto: number) => ({ fa3_data: { advanceEnvelope: { totalContractAmount: netto * 1.23 } } });
const zaliczka = (netto = 40_000, o: Row = {}, dzien = '2026-05-10') => dokument(ZALICZKA, dzien, netto, { internal_number: 'ZAL/1', invoice_kind: 'advance', invoice_type: 'ZAL', ...naZamowienie(netto), ...o });
const sprzedaz = (netto = 50_000) => dokument(SPRZEDAZ, '2026-03-10', netto);
const wykonanie = (dzien: string): MemoryTables => ({ zaliczki_wykonanie: [{ id: id(20), tenant_id: FIRMA, invoice_id: ZALICZKA, zamowienie_id: id(21), dzien_wykonania: dzien }] });
const sprawdzone = (miesiac: string, klucze: string[], biuro_id = BIURO): MemoryTables => ({ biuro_miesiace: [{ ...zapis(), biuro_id, tenant_id: FIRMA, miesiac: `${miesiac}-01`, sprawdzone_wyjatki: klucze }] });

interface Opcje {
  faktury?: Row[];
  tabele?: MemoryTables;
  forma?: string;
  rodzaj?: 'dzialalnosc' | 'spolka';
  biuro?: string;
  teraz?: string;
  /** Tabela, której odczyt się nie udaje; `kolumna` zawęża awarię do zapytań z tą kolumną. */
  pada?: { tabela: string; kolumna?: string };
}

function baza({ faktury = [sprzedaz(), zaliczka()], tabele = {}, forma = 'ryczalt', rodzaj = 'dzialalnosc', biuro = BIURO, pada }: Opcje) {
  const pamiec = memoryClient(
    {
      invoices: faktury,
      tax_profiles: [{ id: 'p1', tenant_id: FIRMA, valid_from: '2025-01-01', forma, stawka_domyslna: forma === 'ryczalt' ? 1200 : null, zus_etap: 'preferencyjny', zus_od: '2025-01-01', chorobowe: true, nrs_zus: null, najem: false, zus_inne_osoby: 'nie', zus_wylaczenie_ulg: 'nie', zus_wyzsza_podstawa: 'nie' }],
      tenants: [{ id: FIRMA, nip: '1234567890', business_started_on: '2019-05-01' }],
      global_feature_flags: [{ flag: 'biuroEnabled', enabled: true }],
      biuro_klienci: [powiazanie(biuro, FIRMA)],
      biuro_pracownicy: [{ id: 'bp1', biuro_id: biuro, user_id: OSOBA }],
      memberships: [{ id: 'c1', organization_id: FIRMA, user_id: OSOBA, role: 'accountant', status: 'active' }],
      ...tabele,
    },
    { maxRows: 1000 },
  );
  const awaria = { data: null, count: null, error: { message: 'awaria' } };
  const padnij = () => {
    const q: Record<string, unknown> = new Proxy({}, { get: (_c, k) => (k === 'then' ? (tak: (w: unknown) => unknown) => Promise.resolve(awaria).then(tak) : () => q) });
    return q;
  };
  return {
    auth: { getUser: async () => ({ data: { user: { id: OSOBA } }, error: null }) },
    rpc: (nazwa: string) => (nazwa === 'moi_klienci_biura' ? memoryClient({ w: [{ tenant_id: FIRMA, biuro_id: biuro, rodzaj }] }).from('w').select() : Promise.resolve(awaria)),
    from: (tabela: string) => {
      if (tabela === pada?.tabela && !pada.kolumna) return padnij();
      const q = pamiec.from(tabela);
      const { select } = q;
      return Object.assign(q, { returns: () => q, select: (kolumny?: string, o?: object) => (tabela === pada?.tabela && kolumny?.includes(pada.kolumna!) ? padnij() : select(kolumny, o)) });
    },
  };
}

async function czytaj(miesiac: string, o: Opcje = {}, odczyt: typeof czytajMiesiacKlienta | typeof czytajMiesiacDoWysylki = czytajMiesiacKlienta): Promise<DaneKlienta> {
  vi.setSystemTime(new Date(o.teraz ?? '2026-12-10T12:00:00Z'));
  m.client = baza(o);
  const wynik = await odczyt(FIRMA, miesiac, new Date());
  if (!wynik.ok) throw new Error(wynik.powod);
  return wynik.dane as DaneKlienta;
}
const zdrowotna = (d: DaneKlienta) => skladkiMiesiaca(d).find((p) => p.rodzaj === 'zdrowotna');
const wyjatkiZaliczek = (d: DaneKlienta) => wyjatki(d).otwarte.filter((w) => w.klucz.startsWith('zaliczka:'));

const podpisZus = PARAMETRY[2026]!.zus.sprawdzila;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  PARAMETRY[2026]!.zus.sprawdzila = { kto: 'test', data: '2026-12-01' };
});
afterEach(() => {
  PARAMETRY[2026]!.zus.sprawdzila = podpisZus;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('zaliczka 40 000 zł z maja na całą cenę, przy 50 000 zł sprzedaży', () => {
  it('bez dnia wykonania: „brak” składki zdrowotnej z numerem faktury na liście kontrolnej, w przeszkodach i na liście „Do obejrzenia”', async () => {
    const d = await czytaj('2026-10');
    const powod = expect.stringMatching(/ZAL\/1 z 10\.05\.2026 na 40 000,00 zł netto.*dnia wykonania/);
    expect(zdrowotna(d)).toMatchObject({ stan: 'brak', powod });
    expect(listaKontrolna(d).find((w) => w.id === 'wyliczenie')).toMatchObject({ stan: 'uwaga', zdanie: powod });
    expect(przeszkody(d, new Date())).toEqual(expect.arrayContaining([powod, '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.']));
    expect(wyjatkiZaliczek(d)).toEqual([
      {
        klucz: expect.stringContaining(ZALICZKA), tytul: 'Zaliczka bez dnia wykonania: ZAL/1', link: `/invoices/${ZALICZKA}`,
        powod: expect.stringMatching(/na 40 000,00 zł netto.*wpisz ten dzień na stronie faktury.*do 31\.10\.2026 zamówienia nie wykonano/),
      },
    ]);
    expect(wyjatkiZaliczek(d)[0]!.klucz.length).toBeLessThanOrEqual(200);
    // Składki społeczne od przychodu nie zależą.
    expect(skladkiMiesiaca(d).find((p) => p.rodzaj === 'zus_spoleczne')).toMatchObject({ stan: 'kwota' });
  });

  it('dzień wykonania 20.05.2026: 830,58 zł i nie ma wyjątku', async () => {
    const d = await czytaj('2026-10', { tabele: wykonanie('2026-05-20') });
    expect(zdrowotna(d)).toMatchObject({ stan: 'kwota', kwotaGr: WYZSZA });
    expect(wyjatkiZaliczek(d)).toEqual([]);
  });

  it('dzień wykonania w listopadzie: w październiku 498,35 zł bez pytania, w listopadzie 830,58 zł', async () => {
    const tabele = wykonanie('2026-11-20');
    const pazdziernik = await czytaj('2026-10', { tabele });
    expect([zdrowotna(pazdziernik), wyjatkiZaliczek(pazdziernik)]).toMatchObject([{ stan: 'kwota', kwotaGr: NIZSZA }, []]);
    expect(zdrowotna(await czytaj('2026-11', { tabele }))).toMatchObject({ stan: 'kwota', kwotaGr: WYZSZA });
  });

  it('po „Sprawdzone” 498,35 zł za ten miesiąc, także przy wysyłce, a w listopadzie wyjątek wraca', async () => {
    const klucz = wyjatkiZaliczek(await czytaj('2026-10'))[0]!.klucz;
    const tabele = sprawdzone('2026-10', [klucz]);
    for (const odczyt of [czytajMiesiacKlienta, czytajMiesiacDoWysylki]) {
      const d = await czytaj('2026-10', { tabele }, odczyt);
      expect(zdrowotna(d)).toMatchObject({ stan: 'kwota', kwotaGr: NIZSZA });
      expect(sprzedazDoSprawdzenia(d)).toEqual([]);
    }
    const listopad = await czytaj('2026-11', { tabele });
    expect(zdrowotna(listopad)?.stan).toBe('brak');
    expect(wyjatkiZaliczek(listopad)).toHaveLength(1);
  });

  it('„Sprawdzone” poprzedniego biura nic nie daje nowemu, także w wierszu, który nowe przejęło', async () => {
    const klucz = wyjatkiZaliczek(await czytaj('2026-10', { biuro: INNE_BIURO }))[0]!.klucz;
    const d = await czytaj('2026-10', { tabele: sprawdzone('2026-10', [klucz]) });
    expect(zdrowotna(d)?.stan).toBe('brak');
    expect(wyjatkiZaliczek(d)).toHaveLength(1);
  });

  it('„Sprawdzone” kliknięte przed końcem miesiąca działa tylko do jego końca, bo zamówienie można było potem wykonać', async () => {
    const wTrakcie = await czytaj('2026-10', { teraz: '2026-10-15T12:00:00Z' });
    const [wyjatek] = wyjatkiZaliczek(wTrakcie);
    expect(wyjatek!.powod).toContain('zapytamy jeszcze raz');
    const tabele = sprawdzone('2026-10', [wyjatek!.klucz]);
    expect(wyjatkiZaliczek(await czytaj('2026-10', { tabele, teraz: '2026-10-31T12:00:00Z' }))).toEqual([]);
    // 1 listopada o 0:30 w Warszawie.
    const poKoncu = await czytaj('2026-10', { tabele, teraz: '2026-10-31T23:30:00Z' });
    expect(zdrowotna(poKoncu)?.stan).toBe('brak');
    expect(wyjatkiZaliczek(poKoncu)).toHaveLength(1);
  });

  it('kwota wpisana przez biuro z jego programu zastępuje „brak”, więc nie ma czego sprawdzać', async () => {
    const wpisana = { biuro_kwoty_wpisane: [{ id: id(30), tenant_id: FIRMA, biuro_id: BIURO, miesiac: '2026-10-01', rodzaj: 'zdrowotna', kwota_gr: WYZSZA, wpisal: null, wpisano_o: '2026-11-05T10:00:00Z', wycofano_o: null }] };
    const d = await czytaj('2026-10', { tabele: wpisana });
    expect(zdrowotna(d)).toMatchObject({ stan: 'kwota', kwotaGr: WYZSZA });
    expect(wyjatkiZaliczek(d)).toEqual([]);
  });
});

describe('kiedy próg może być inny', () => {
  it.each<[string, Row[], 'kwota' | 'brak']>([
    ['20 000 zł sprzedaży i zaliczka 10 000 zł', [sprzedaz(20_000), zaliczka(10_000)], 'kwota'],
    ['razem równo 60 000 zł', [sprzedaz(20_000), zaliczka(40_000)], 'kwota'],
    ['razem o grosz ponad 60 000 zł', [sprzedaz(20_000), zaliczka(40_000.01)], 'brak'],
    ['zaliczka 10 000 zł na zamówienie za 45 000 zł', [sprzedaz(20_000), zaliczka(10_000, naZamowienie(45_000))], 'brak'],
    ['zaliczka 10 000 zł, faktura bez wartości zamówienia', [sprzedaz(20_000), zaliczka(10_000, { fa3_data: {} })], 'kwota'],
    ['dwie zaliczki, które dopiero razem przekraczają próg', [sprzedaz(20_000), zaliczka(25_000), { ...zaliczka(25_000), id: id(13), internal_number: 'ZAL/2' }], 'brak'],
    ['zaliczka w euro: kwoty w złotych nie znamy', [sprzedaz(20_000), zaliczka(1_000, { currency: 'EUR' })], 'brak'],
    ['400 000 zł sprzedaży, wyższego progu nie ma', [sprzedaz(400_000), zaliczka(40_000)], 'kwota'],
  ])('%s', async (_opis, faktury, stan) => {
    const d = await czytaj('2026-10', { faktury });
    expect(zdrowotna(d)?.stan).toBe(stan);
    // Próg ten sam: kwota zostaje, ale zaliczka stoi na liście i zatrzymuje zatwierdzenie, bo w następnym miesiącu może go zmienić.
    expect(wyjatkiZaliczek(d)).toHaveLength(faktury.length - 1);
    expect(przeszkody(d, new Date()).join(' ')).toContain('z listy „Do obejrzenia”');
    expect(sprzedazDoSprawdzenia(d)).toHaveLength(faktury.length - 1);
    if (stan === 'kwota') {
      const po = await czytaj('2026-10', { faktury, tabele: sprawdzone('2026-10', wyjatkiZaliczek(d).map((w) => w.klucz)) });
      expect([zdrowotna(po), wyjatkiZaliczek(po)]).toEqual([zdrowotna(d), []]);
    }
  });

  it('jedna z dwóch zaliczek sprawdzona: „brak” liczy się już tylko z drugiej', async () => {
    const faktury = [sprzedaz(20_000), zaliczka(25_000), { ...zaliczka(25_000), id: id(13), internal_number: 'ZAL/2' }];
    const [pierwsza] = wyjatkiZaliczek(await czytaj('2026-10', { faktury }));
    const d = await czytaj('2026-10', { faktury, tabele: sprawdzone('2026-10', [pierwsza!.klucz]) });
    expect(zdrowotna(d)).toMatchObject({ stan: 'kwota', kwotaGr: NIZSZA });
    expect(wyjatkiZaliczek(d)).toHaveLength(1);
  });

  it('zaliczka na część ceny: powód mówi, że dzień poda faktura rozliczająca', async () => {
    const [wyjatek] = wyjatkiZaliczek(await czytaj('2026-10', { faktury: [sprzedaz(), zaliczka(10_000, naZamowienie(40_000))] }));
    expect(wyjatek!.powod).toMatch(/na 10 000,00 zł netto.*całe zamówienie to 49 200,00 zł brutto.*poda faktura rozliczająca/);
  });
});

describe('zaliczka bez wyjątku', () => {
  const rozliczona = dokument(ROZLICZENIE, '2026-06-10', 40_000, { invoice_kind: 'final', invoice_type: 'ROZ', advance_invoice_ids: [ZALICZKA] });
  it.each<[string, Opcje]>([
    ['skala', { forma: 'skala' }],
    ['podatek liniowy', { forma: 'liniowy' }],
    ['spółka', { rodzaj: 'spolka' }],
    ['rozliczona przyjętą fakturą', { faktury: [sprzedaz(), zaliczka(), rozliczona] }],
    ['z poprzedniego roku z wpisanym dniem', { faktury: [sprzedaz(), zaliczka(40_000, {}, '2025-12-15')], tabele: wykonanie('2025-12-30') }],
    ['otrzymana po tym miesiącu', { faktury: [sprzedaz(), zaliczka(40_000, {}, '2026-11-02')] }],
    ['nieprzyjęta w KSeF z tego środowiska', { faktury: [sprzedaz(), zaliczka(40_000, { ksef_environment: 'production' })] }],
    ['do paragonu, jest w raporcie kasy', { faktury: [sprzedaz(), zaliczka(40_000, { fa3_data: { receipt: { receiptNumber: '1' }, ...naZamowienie(40_000).fa3_data } })] }],
  ])('%s', async (_opis, o) => {
    expect(wyjatkiZaliczek(await czytaj('2026-10', o))).toEqual([]);
  });

  it('z poprzedniego roku bez dnia: tak samo jak tegoroczna', async () => {
    const d = await czytaj('2026-10', { faktury: [sprzedaz(), zaliczka(40_000, {}, '2025-12-15')] });
    expect(zdrowotna(d)).toMatchObject({ stan: 'brak', powod: expect.stringContaining('ZAL/1 z 15.12.2025') });
    expect(wyjatkiZaliczek(d)).toHaveLength(1);
  });

  it('wystawiona w listopadzie, otrzymana w październiku: jest w październiku, tak jak w ewidencji', async () => {
    const d = await czytaj('2026-10', { faktury: [sprzedaz(), zaliczka(40_000, { sale_date: '2026-10-30' }, '2026-11-03')] });
    expect(wyjatkiZaliczek(d)).toHaveLength(1);
  });
});

it.each<[string, NonNullable<Opcje['pada']>]>([
  // Kolumna, o którą pyta tylko odczyt czekających zaliczek, więc ewidencja działa.
  ['zaliczek', { tabela: 'invoices', kolumna: 'zamowienie_brutto:' }],
  ['sprawdzonych wyjątków', { tabela: 'biuro_miesiace' }],
])('nieudany odczyt %s: „brak” z powodem błędu, nigdy kwota, a stan klienta jest nieznany', async (_opis, pada) => {
  const d = await czytaj('2026-10', { pada, faktury: [sprzedaz(20_000), zaliczka(10_000)] });
  expect(zdrowotna(d)).toMatchObject({ stan: 'brak', powod: expect.stringContaining('nie udało się sprawdzić, czy są zaliczki') });
  expect(stanFirmy(d, new Date()).stan).toBe('nieznany');
});
