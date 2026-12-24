import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getCosts } from '@/lib/dashboard/costs';
import { czytajDecyzjePrzyKoszcie } from '@/lib/expenses/srodek-trwaly-dane';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import type { Forma, WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czytajVat } from '@/lib/ksiegowosc/vat-dane';
import { getKpirData } from '@/lib/reports/kpir-data';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-106 (art. 22d ust. 1 ustawy o PIT, R-0093-v3): zakup rzeczy droższej niż 10 000 zł czeka na decyzję,
 * czy to środek trwały. Prawdziwe odczyty na bazie w pamięci; kto decyduje: tests/rls-srodek-trwaly.test.ts.
 */
const m = vi.hoisted(() => ({ wlaczony: true }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.wlaczony }) }));

const FIRMA = 'firma-a';
const ZWOLNIONA = 'art. 113 ust. 1 ustawy o VAT';
const profil = (forma: Forma): WersjaProfilu => ({
  id: 'p1', validFrom: '2026-01-01', forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false,
});
const koszt = (id: string, pola: Row = {}): Row => ({
  id, tenant_id: FIRMA, source: 'manual', ksef_invoice_id: null, issue_date: '2027-01-12', document_number: `FV/${id}`, document_type: 'invoice',
  seller_name: 'Dostawca', seller_nip: null, seller_address: null, net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23,
  kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_deductible: true, is_reviewed: true, ocr_extracted_data: null, ...pola,
});
/** Koszt o podanej kwocie netto i VAT 23 %. */
const zakup = (netto: number, pola: Row = {}): Row => {
  const vat = Math.round(netto * 23) / 100;
  return koszt('serwer', { net_amount: netto, vat_amount: vat, gross_amount: Math.round((netto + vat) * 100) / 100, vat_deductible_amount: vat, ...pola });
};
/** Zdjęcie faktury z pozycjami (`ocr_extracted_data.line_items`, kwoty brutto). */
const zPozycjami = (netto: number, brutto: number[], odczyt: Row = {}): Row => {
  const k = zakup(netto, { source: 'ocr_photo' });
  return { ...k, ocr_extracted_data: { gross_amount: k.gross_amount, vat_rate: '23', line_items: brutto.map((gross) => ({ name: 'Pozycja', quantity: 1, unit_price: null, gross })), ...odczyt } };
};
const decyzja = (srodek_trwaly: string | null, brutto = 14_760): Row => ({ id: 's1', expense_id: 'serwer', tenant_id: FIRMA, stan: 'zwykly', srodek_trwaly, srodek_trwaly_brutto: brutto });

let tabele: MemoryTables;
let zBiurem: boolean;
const klient = () => ({
  ...memoryClient(tabele),
  rpc: async () => ({ data: zBiurem, error: null }),
}) as unknown as SupabaseClient;

async function kpir(forma: Forma = 'skala', rok = 2027) {
  const w = await czytajKpir(klient(), FIRMA, rok, { wersje: [profil(forma)] });
  if (!w.ok) throw new Error(w.komunikat);
  return { koszty: w.kpir.wiersze.map((x) => [x.dowod, x.kwoty.k13 ?? x.kwoty.k10]), braki: w.kpir.braki };
}
/** Czeka: kosztu nie ma w księdze, a miesiąc ma brak. Nie czeka: jest w księdze i braku nie ma. */
async function czeka(k: Row, forma: Forma = 'skala'): Promise<boolean> {
  tabele.expenses = [k];
  const { koszty, braki } = await kpir(forma, Number(String(k.issue_date).slice(0, 4)));
  expect([koszty.length, braki.length]).toEqual(braki.length > 0 ? [0, 1] : [1, 0]);
  return braki.length > 0;
}
const eksportVat = () =>
  fetchInvoicesForExport(
    { tenantId: FIRMA, periodStart: '2027-01-01', periodEnd: '2027-01-31', direction: 'both', includeExpenses: true, includeCorrections: true, okresVat: true },
    klient() as unknown as Parameters<typeof fetchInvoicesForExport>[1],
  );
beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  zBiurem = true;
  m.wlaczony = true;
  tabele = {
    tenants: [{ id: FIRMA, nip: '1234567890', name: 'Firma testowa', address_json: null, vat_exemption_basis: null }],
    expenses: [zakup(12_000), koszt('zwykly')],
  };
});
afterEach(() => vi.unstubAllEnvs());

const ZWYKLY = ['FV/zwykly', 10_000];

describe('serwer za 12 000 zł netto z 12.01.2027 u czynnego podatnika VAT', () => {
  it('do decyzji nie ma go w KPiR, a styczeń ma brak z numerem dokumentu i powodem', async () => {
    const { koszty, braki } = await kpir();
    expect(koszty).toEqual([ZWYKLY]);
    expect(braki).toEqual([{ dzien: '2027-01-12', dokument: 'FV/serwer', komunikat: expect.stringContaining('koszt FV/serwer z 12.01.2027 czeka na decyzję') }]);
    expect(braki[0]!.komunikat).toMatch(/wpisem ręcznym.*Decyduje biuro rachunkowe\./);
    zBiurem = false;
    expect((await kpir()).braki[0]!.komunikat).toContain('Decyduje właściciel albo administrator firmy');
  });

  it('„zwykły koszt”: jest w styczniu; „środek trwały”: nie ma go; brak znika w obu przypadkach', async () => {
    tabele.pojazdy_z_ue = [decyzja('zwykly_koszt')];
    expect(await kpir()).toEqual({ koszty: [['FV/serwer', 1_200_000], ZWYKLY], braki: [] });
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect(await kpir()).toEqual({ koszty: [ZWYKLY], braki: [] });
  });

  it('wyłączone oznaczenie samochodu z UE to nie decyzja, a kwota zmieniona po „zwykły koszt” czeka od nowa', async () => {
    tabele.pojazdy_z_ue = [decyzja(null)];
    expect((await kpir()).braki).toHaveLength(1);
    tabele.pojazdy_z_ue = [decyzja('zwykly_koszt', 14_000)];
    expect((await kpir()).braki).toHaveLength(1);
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly', 14_000)];
    expect(await kpir()).toEqual({ koszty: [ZWYKLY], braki: [] });
  });

  it('„Zgadza się” i opisanie kosztu sprawy nie zamykają', async () => {
    for (const pola of [{ is_reviewed: false }, { is_reviewed: true, category_label: 'Oprogramowanie' }, { category_label: null }]) {
      expect(await czeka(zakup(12_000, pola))).toBe(true);
    }
  });

  it('VAT do odliczenia i JPK_V7M są takie same przed decyzją i po każdej decyzji', async () => {
    const wyniki = [];
    for (const d of [[], [decyzja('zwykly_koszt')], [decyzja('srodek_trwaly')]]) {
      tabele.pojazdy_z_ue = d;
      const vat = await czytajVat(klient(), FIRMA, '2027-01', 0);
      expect(vat.ok).toBe(true);
      wyniki.push([JSON.stringify(vat), (await eksportVat()).expenses.map((e) => [e.id, e.vatDeductibleAmount])]);
    }
    expect(wyniki[0]![1]).toEqual([['serwer', 2_760], ['zwykly', 23]]);
    expect(wyniki[1]).toEqual(wyniki[0]);
    expect(wyniki[2]).toEqual(wyniki[0]);
  });
});

describe('próg 10 000 zł', () => {
  it.each([
    ['czynny podatnik VAT, netto', null, zakup(10_000), false],
    ['czynny podatnik VAT, netto', null, zakup(10_000.01), true],
    ['zwolniony z VAT, brutto', ZWOLNIONA, koszt('serwer', { net_amount: 8_130.08, vat_amount: 1_869.92, gross_amount: 10_000, vat_deductible_amount: 0 }), false],
    ['zwolniony z VAT, brutto', ZWOLNIONA, koszt('serwer', { net_amount: 8_130.09, vat_amount: 1_869.92, gross_amount: 10_000.01, vat_deductible_amount: 0 }), true],
    ['zwolniony z art. 43, brutto', 'art. 43 ust. 1 pkt 19 ustawy o VAT', zakup(9_000, { vat_deductible_amount: 0 }), true],
    ['połowa VAT nieodliczona: w KPiR byłoby 10 592,50 zł', null, zakup(9_500, { vat_deductible_amount: 1_092.5 }), true],
  ])('%s (%s)', async (_opis, podstawa, k, wynik) => {
    tabele.tenants![0]!.vat_exemption_basis = podstawa;
    expect(await czeka(k)).toBe(wynik);
  });

  it.each([
    ['dwie pozycje po 7 500 zł', zPozycjami(15_000, [9_225, 9_225]), false],
    ['pozycje za 12 000 zł i 3 000 zł', zPozycjami(15_000, [14_760, 3_690]), true],
    ['pozycje nie składają się na sumę faktury', zPozycjami(15_000, [9_225]), true],
    ['rabat jako ujemna pozycja', zPozycjami(15_000, [22_140, -3_690]), true],
    ['różne stawki VAT: ceny netto pozycji nie znamy', zPozycjami(15_000, [9_225, 9_225], { vat_rate: 'mixed' }), true],
    ['faktura w euro: udział pozycji w kwocie złotowej', zPozycjami(15_000, [2_170, 2_170], { gross_amount: 4_340 }), false],
  ])('cena jednej rzeczy: %s', async (_opis, k, wynik) => {
    expect(await czeka(k)).toBe(wynik);
  });

  it('faktura ze Skrzynki KSeF: program ma z niej tylko sumy, więc liczy się cały dokument', async () => {
    tabele.invoices = [{ id: 'f1', tenant_id: FIRMA, direction: 'incoming', ksef_status: 'accepted', ksef_environment: 'test', currency: 'PLN', ksef_number: null }];
    expect(await czeka(zakup(15_000, { source: 'ksef_inbox', ksef_invoice_id: 'f1' }))).toBe(true);
    expect(await czeka(zakup(10_000, { source: 'ksef_inbox', ksef_invoice_id: 'f1' }))).toBe(false);
  });
});

describe('działa jak dotąd', () => {
  it.each(['Paliwo', 'Media', 'Energia', 'Telekomunikacja', 'Marketing', 'Podróże służbowe', 'Usługi obce', ' usługi finansowe ', 'Wynagrodzenia'])('kategoria %s', async (category_label) => {
    expect(await czeka(zakup(12_000, { category_label }))).toBe(false);
  });

  it('towary i materiały (kolumna 10), wynagrodzenia (kolumna 12) i koszt z grudnia 2026 r.', async () => {
    expect(await czeka(zakup(12_000, { kpir_column: 'col_10' }))).toBe(false);
    tabele.expenses = [zakup(12_000, { kpir_column: 'col_12' })];
    const w = await czytajKpir(klient(), FIRMA, 2027, { wersje: [profil('skala')] });
    expect(w.ok && [w.kpir.wiersze.map((x) => x.kwoty.k12), w.kpir.braki]).toEqual([[1_200_000], []]);
    expect(await czeka(zakup(12_000, { issue_date: '2026-12-31' }))).toBe(false);
    expect(await czeka(zakup(12_000, { issue_date: '2027-01-01' }), 'liniowy')).toBe(true);
  });

  it('ryczałt i koszt poza KPiR', async () => {
    expect((await kpir('ryczalt')).braki.map((b) => b.komunikat).join()).not.toContain('10 000 zł');
    tabele.expenses = [zakup(12_000, { is_deductible: false })];
    expect(await kpir()).toEqual({ koszty: [], braki: [] });
  });
});

it('samochód z Polski ze zdjęcia czeka, choć automat dał kategorię „Paliwo” od słowa „diesel”', async () => {
  const auto = zakup(100_000, { source: 'ocr_photo', category_label: 'Paliwo', ocr_extracted_data: { seller_country: 'PL', vehicle_purchase: true } });
  expect(await czeka(auto)).toBe(true);
});

it('kopia środka trwałego: ten sam dokument drugi raz dalej zatrzymuje księgę', async () => {
  const numer = { document_number: 'FV/12', seller_nip: '5252241585' };
  tabele.expenses = [zakup(12_000, numer), zakup(12_000, { ...numer, id: 'kopia', category_label: 'Usługi obce', source: 'ocr_photo' })];
  tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
  expect(await czytajKpir(klient(), FIRMA, 2027, { wersje: [profil('skala')] })).toMatchObject({ ok: false, komunikat: expect.stringContaining('w kosztach 2 razy') });
});

/** Psuje tylko odczyt decyzji, nie samochodów z UE z tej samej tabeli. */
const bezDecyzji = () => {
  const dobry = klient();
  return {
    ...dobry,
    from: (t: string) => {
      const q = dobry.from(t);
      return t !== 'pojazdy_z_ue' ? q : { select: (k: string) => { if (k.includes('srodek_trwaly')) throw new Error('awaria'); return q.select(k); } };
    },
  } as unknown as SupabaseClient;
};

it('błąd odczytu decyzji zatrzymuje księgę, zamiast wpisać cenę w koszty', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect((await czytajKpir(bezDecyzji(), FIRMA, 2027, { wersje: [profil('skala')] })).ok).toBe(false);
});

describe('karta przy koszcie', () => {
  const PRAWO = { data: [{ ma_biuro: true, moze: false }], error: null };
  const karta = (k: Row, client: SupabaseClient = klient(), prawo: unknown = PRAWO) =>
    czytajDecyzjePrzyKoszcie({ ...client, rpc: async () => prawo }, FIRMA, k as never);
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    tabele.tax_profiles = [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'skala' }];
  });

  it('jest przy każdym koszcie, który czeka albo ma decyzję, z prawem z bazy', async () => {
    expect(await karta(zakup(12_000))).toEqual({ stan: 'czeka', brutto: 14_760, maBiuro: true, moze: false });
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect(await karta(zakup(12_000))).toMatchObject({ stan: 'srodek_trwaly' });
  });

  it('nie ma jej poniżej progu, poza KPiR, przy ryczałcie i bez modułu księgowości', async () => {
    expect(await karta(zakup(10_000))).toBeNull();
    expect(await karta(zakup(12_000, { is_deductible: false }))).toBeNull();
    m.wlaczony = false;
    expect(await karta(zakup(12_000))).toBeNull();
    m.wlaczony = true;
    tabele.tax_profiles![0]!.forma = 'ryczalt';
    expect(await karta(zakup(12_000))).toBeNull();
  });

  it('błąd odczytu decyzji albo prawa to „blad”, nie brak karty', async () => {
    expect(await karta(zakup(12_000), bezDecyzji())).toBe('blad');
    expect(await karta(zakup(12_000), klient(), { data: null, error: { message: 'x' } })).toBe('blad');
  });
});

describe('raport KPiR, eksport KPiR i Pulpit mówią to samo co księga', () => {
  const raport = () => getKpirData(klient() as never, FIRMA, { month: '1', year: '2027' });
  const pulpit = () => getCosts(klient() as never, FIRMA, { from: '2027-01-01', toExclusive: '2027-02-01' });
  const eksport = (client: unknown = klient()) =>
    fetchInvoicesForExport(
      { tenantId: FIRMA, periodStart: '2027-01-01', periodEnd: '2027-01-31', direction: 'both', includeExpenses: true, includeCorrections: true },
      client as Parameters<typeof fetchInvoicesForExport>[1],
    );
  beforeEach(() => {
    tabele.tax_profiles = [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'skala' }];
  });

  it('przed decyzją i po każdej decyzji', async () => {
    expect((await raport()).currencyBlocked).toContain('FV/serwer');
    await expect(eksport()).rejects.toThrow('Zakup powyżej 10 000 zł: koszt FV/serwer');
    expect((await pulpit()).map((k) => [k.id, k.cost, k.outflow, k.vatDeductible])).toEqual([['serwer', 0, 14_760, 2_760], ['zwykly', 100, 123, 23]]);

    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect([(await raport()).currencyBlocked, (await raport()).expenses.map((e) => e.id)]).toEqual([null, ['zwykly']]);
    expect((await eksport()).expenses.map((e) => e.id)).toEqual(['zwykly']);
    expect((await pulpit()).map((k) => [k.id, k.cost, k.outflow, k.vatDeductible])).toEqual([['serwer', 0, 14_760, 2_760], ['zwykly', 100, 123, 23]]);

    tabele.pojazdy_z_ue = [decyzja('zwykly_koszt')];
    expect((await raport()).expenses.map((e) => e.id)).toEqual(['serwer', 'zwykly']);
    expect((await eksport()).expenses.map((e) => e.id)).toEqual(['serwer', 'zwykly']);
    expect((await pulpit())[0]!.cost).toBe(12_000);
  });

  it('bez modułu księgowości, przy ryczałcie i bez formy opodatkowania (np. spółka) liczą jak dotąd', async () => {
    const jakDotad = async () => expect([(await raport()).currencyBlocked, (await eksport()).expenses.length]).toEqual([null, 2]);
    m.wlaczony = false;
    await jakDotad();
    m.wlaczony = true;
    tabele.tax_profiles![0]!.forma = 'ryczalt';
    await jakDotad();
    tabele.tax_profiles = [];
    await jakDotad();
  });

  it('wyłączenie modułu nie wpisuje z powrotem w koszty ceny z decyzją „środek trwały”', async () => {
    m.wlaczony = false;
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect((await raport()).expenses.map((e) => e.id)).toEqual(['zwykly']);
    expect((await eksport()).expenses.map((e) => e.id)).toEqual(['zwykly']);
    expect((await pulpit())[0]!.cost).toBe(0);
  });

  it('błąd odczytu decyzji zatrzymuje raport, eksport i Pulpit', async () => {
    const pada = bezDecyzji() as never;
    await expect(getKpirData(pada, FIRMA, { month: '1', year: '2027' })).rejects.toThrow('awaria');
    await expect(getCosts(pada, FIRMA, { from: '2027-01-01', toExclusive: '2027-02-01' })).rejects.toThrow('awaria');
    await expect(eksport(pada)).rejects.toThrow('awaria');
  });

  it('kopia środka trwałego zatrzymuje raport i eksport tak samo jak księgę', async () => {
    const numer = { document_number: 'FV/12', seller_nip: '5252241585' };
    tabele.expenses = [zakup(12_000, numer), zakup(12_000, { ...numer, id: 'kopia', category_label: 'Usługi obce', source: 'ocr_photo' })];
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect((await raport()).currencyBlocked).toContain('FV/12');
    await expect(eksport()).rejects.toThrow('FV/12');
  });
});
