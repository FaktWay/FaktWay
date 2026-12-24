import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getCosts } from '@/lib/dashboard/costs';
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
const eksport = (okresVat = false) =>
  fetchInvoicesForExport(
    { tenantId: FIRMA, periodStart: '2027-01-01', periodEnd: '2027-01-31', direction: 'both', includeExpenses: true, includeCorrections: true, okresVat },
    klient() as unknown as Parameters<typeof fetchInvoicesForExport>[1],
  );
const raport = () => getKpirData(klient() as never, FIRMA, { month: '1', year: '2027' });
const pulpit = () => getCosts(klient() as never, FIRMA, { from: '2027-01-01', toExclusive: '2027-02-01' });

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  m.wlaczony = true;
  zBiurem = true;
  tabele = {
    tenants: [{ id: FIRMA, nip: '1234567890', name: 'Firma testowa', address_json: null, vat_exemption_basis: null }],
    tax_profiles: [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'skala', stawka_domyslna: null, zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: null }],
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

  it('raport KPiR, eksport KPiR i Pulpit mówią to samo co księga', async () => {
    expect((await raport()).currencyBlocked).toContain('FV/serwer');
    await expect(eksport()).rejects.toThrow('Zakup powyżej 10 000 zł: koszt FV/serwer');
    expect((await pulpit()).map((k) => [k.id, k.cost, k.outflow, k.vatDeductible])).toEqual([['serwer', 0, 14_760, 2_760], ['zwykly', 100, 123, 23]]);

    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect([(await raport()).currencyBlocked, (await raport()).expenses.map((e) => e.id)]).toEqual([null, ['zwykly']]);
    expect((await eksport()).expenses.map((e) => e.id)).toEqual(['zwykly']);

    tabele.pojazdy_z_ue = [decyzja('zwykly_koszt')];
    expect((await raport()).expenses.map((e) => e.id)).toEqual(['serwer', 'zwykly']);
    expect((await eksport()).expenses.map((e) => e.id)).toEqual(['serwer', 'zwykly']);
    expect((await pulpit())[0]!.cost).toBe(12_000);
  });

  it('bez włączonego modułu księgowości forma nie jest znana, więc raport i eksport liczą jak dotąd', async () => {
    m.wlaczony = false;
    expect((await raport()).currencyBlocked).toBeNull();
    expect((await eksport()).expenses).toHaveLength(2);
  });

  it('VAT do odliczenia i JPK_V7M są takie same przed decyzją i po każdej decyzji', async () => {
    const wyniki = [];
    for (const d of [[], [decyzja('zwykly_koszt')], [decyzja('srodek_trwaly')]]) {
      tabele.pojazdy_z_ue = d;
      const vat = await czytajVat(klient(), FIRMA, '2027-01', 0);
      expect(vat.ok).toBe(true);
      wyniki.push([JSON.stringify(vat), (await eksport(true)).expenses.map((e) => [e.id, e.vatDeductibleAmount])]);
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

  it.each([
    ['dwie pozycje po 7 500 zł', [[7_500, 1, 'szt.'], [7_500, 1, 'szt.']], false],
    ['pięć laptopów po 3 000 zł', [[15_000, 5, 'szt.']], false],
    ['jedna maszyna', [[15_000, 1, 'szt.']], true],
    ['100 m² podłogi: metr to nie rzecz', [[15_000, 100, 'm2']], true],
    ['kwoty pozycji nie zgadzają się z kosztem', [[7_500, 1, 'szt.'], [7_000, 1, 'szt.']], true],
    ['faktura bez pozycji', [], true],
  ])('faktura z KSeF: %s', async (_opis, pozycje, wynik) => {
    tabele.invoices = [{ id: 'f1', tenant_id: FIRMA, direction: 'incoming', ksef_status: 'accepted', ksef_environment: 'test', currency: 'PLN', ksef_number: null }];
    tabele.invoice_line_items = pozycje.map(([net_amount, quantity, unit], i) => ({ id: `l${i}`, invoice_id: 'f1', net_amount, vat_amount: null, gross_amount: null, quantity, unit }));
    expect(await czeka(zakup(15_000, { source: 'ksef_inbox', ksef_invoice_id: 'f1' }))).toBe(wynik);
  });
});

describe('działa jak dotąd', () => {
  it.each(['Paliwo', 'Media', 'Energia', 'Telekomunikacja', 'Marketing', 'Podróże służbowe', 'Usługi obce', ' usługi finansowe ', 'Wynagrodzenia'])('kategoria %s', async (category_label) => {
    expect(await czeka(zakup(12_000, { category_label }))).toBe(false);
  });

  it('towary i materiały (kolumna 10), wynagrodzenia (kolumna 12) i koszt z grudnia 2026 r.', async () => {
    expect(await czeka(zakup(12_000, { kpir_column: 'col_10' }))).toBe(false);
    tabele.expenses = [zakup(12_000, { kpir_column: 'col_12' })];
    expect((await kpir()).braki).toEqual([]);
    expect(await czeka(zakup(12_000, { issue_date: '2026-12-31' }))).toBe(false);
    expect(await czeka(zakup(12_000, { issue_date: '2027-01-01' }), 'liniowy')).toBe(true);
  });

  it('ryczałt, firma bez formy opodatkowania (np. spółka) i koszt poza KPiR', async () => {
    expect((await kpir('ryczalt')).braki.map((b) => b.komunikat).join()).not.toContain('10 000 zł');
    for (const profile of [[{ ...tabele.tax_profiles![0]!, forma: 'ryczalt' }], []]) {
      tabele.tax_profiles = profile;
      expect((await raport()).currencyBlocked).toBeNull();
      expect((await eksport()).expenses).toHaveLength(2);
    }
    tabele.expenses = [zakup(12_000, { is_deductible: false })];
    expect(await kpir()).toEqual({ koszty: [], braki: [] });
  });
});

it('błąd odczytu decyzji zatrzymuje księgę, zamiast wpisać cenę w koszty', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const zwykly = klient();
  const pada = { ...zwykly, from: (t: string) => (t === 'pojazdy_z_ue' ? { select: () => { throw new Error('awaria'); } } : zwykly.from(t)) } as unknown as SupabaseClient;
  expect((await czytajKpir(pada, FIRMA, 2027, { wersje: [profil('skala')] })).ok).toBe(false);
});
