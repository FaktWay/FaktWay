import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getCosts, getCostsWithKsefPurchases } from '@/lib/dashboard/costs';
import { czytajDecyzjePrzyKoszcie } from '@/lib/expenses/srodek-trwaly-dane';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { exportScopeFor } from '@/lib/exports/export-scope';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import type { Forma, WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czytajVat } from '@/lib/ksiegowosc/vat-dane';
import { getKpirData } from '@/lib/reports/kpir-data';
import { Constants } from '@/types/database';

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
  kpir_column: 'col_13', category_label: 'Pozostałe wydatki', categorization_method: 'manual', categorization_confidence: null,
  is_deductible: true, is_reviewed: true, ocr_extracted_data: null, ...pola,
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
/** Faktura ze Skrzynki; rodzaj („Vat”, „Kor”) jest tylko w metadanych, a `invoice_type` to zawsze VAT. */
const fakturaKsef = (id: string, typ = 'Vat', srodowisko: string | null = 'test', tresc: Row = {}) => {
  tabele.invoices = [{ id, tenant_id: FIRMA, direction: 'incoming', invoice_type: 'VAT', ksef_status: 'accepted', ksef_environment: srodowisko, currency: 'PLN', ksef_number: null, fa3_data: { invoiceType: typ }, ...tresc }];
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

  it('wyłączone oznaczenie samochodu z UE to nie decyzja, a kwota zmieniona po każdej decyzji czeka od nowa', async () => {
    tabele.pojazdy_z_ue = [decyzja(null)];
    expect((await kpir()).braki).toHaveLength(1);
    tabele.pojazdy_z_ue = [decyzja('zwykly_koszt', 14_000)];
    expect((await kpir()).braki).toHaveLength(1);
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly', 14_000)];
    expect((await kpir()).braki).toHaveLength(1);
    // Poprawiony odczyt 12 000 → 1 200 zł: to już nie zakup powyżej progu, więc wchodzi w koszty.
    tabele.expenses = [zakup(1_200)];
    expect(await kpir()).toEqual({ koszty: [['FV/serwer', 120_000]], braki: [] });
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
    ['stawka nieodczytana: tak samo', zPozycjami(15_000, [9_225, 9_225], { vat_rate: null }), true],
    ['faktura w euro: udział pozycji w kwocie złotowej', zPozycjami(15_000, [2_250, 2_250], { gross_amount: 4_500, currency: 'EUR', fx: { mid: 4.1 } }), false],
    ['faktura w euro bez kursu: złote wpisał klient', zPozycjami(15_000, [2_250, 2_250], { gross_amount: 4_500, currency: 'EUR', pln_confirmation: {} }), true],
    ['koszt poprawiony na połowę faktury: jedna maszyna za 12 000 zł', zPozycjami(12_000, [14_760, 14_760], { gross_amount: 29_520 }), true],
    ['10 000,00 zł netto i drobna pozycja w cenach brutto', zPozycjami(10_001.63, [12_300, 2], { gross_amount: 12_302 }), false],
  ])('cena jednej rzeczy: %s', async (_opis, k, wynik) => {
    expect(await czeka(k)).toBe(wynik);
  });

  /** Faktura ze Skrzynki na 15 000 zł netto z pozycjami tak, jak zapisuje je `inbox-content.ts`. */
  const zPliku = (lines: Row[]) => {
    fakturaKsef('f1', 'Vat', 'test', { net_total: 15_000, gross_total: 18_450, fa3_data: { invoiceType: 'Vat', inboxContent: { lines } } });
    return zakup(15_000, { source: 'ksef_inbox', ksef_invoice_id: 'f1' });
  };
  it.each<[string, Row[], boolean]>([
    ['dwie rzeczy po 7 500 zł', [{ vatRate: '23', net: '7500.00' }, { vatRate: '23', net: '7500.00' }], false],
    ['10 000,00 zł i 5 000,00 zł', [{ vatRate: '23', net: '10000.00' }, { vatRate: '23', net: '5000.00' }], false],
    ['10 000,01 zł i 4 999,99 zł', [{ vatRate: '23', net: '10000.01' }, { vatRate: '23', net: '4999.99' }], true],
    ['ceny brutto', [{ vatRate: '23', gross: '9225.00' }, { vatRate: '23', gross: '9225.00' }], false],
    ['różne stawki, ale ceny netto jak w KPiR', [{ vatRate: '23', net: '7500.00' }, { vatRate: '8', net: '7500.00' }], false],
    ['różne stawki i ceny brutto: netto pozycji nie znamy', [{ vatRate: '23', gross: '9225.00' }, { vatRate: '8', gross: '9225.00' }], true],
    ['pozycje nie składają się na sumę', [{ vatRate: '23', net: '7500.00' }], true],
    ['nieczytelna kwota', [{ vatRate: '23', net: '7500.00' }, { vatRate: '23', net: '?' }], true],
    ['faktura zapisana bez kwot pozycji', [{ vatRate: '23' }, { vatRate: '23' }], true],
  ])('faktura ze Skrzynki KSeF: %s', async (_opis, lines, wynik) => {
    expect(await czeka(zPliku(lines))).toBe(wynik);
  });

  it('koszt z KSeF poprawiony na jedną z dwóch maszyn po 12 000 zł dalej czeka', async () => {
    fakturaKsef('f1', 'Vat', 'test', { net_total: 24_000, gross_total: 29_520, fa3_data: { invoiceType: 'Vat', inboxContent: { lines: [{ vatRate: '23', net: '12000.00' }, { vatRate: '23', net: '12000.00' }] } } });
    expect(await czeka(zakup(12_000, { source: 'ksef_inbox', ksef_invoice_id: 'f1' }))).toBe(true);
  });

  it('zwolniony z VAT: pozycje w cenach netto i jedna stawka, 6 000 zł netto to 7 380 zł brutto', async () => {
    tabele.tenants![0]!.vat_exemption_basis = ZWOLNIONA;
    fakturaKsef('f1', 'Vat', 'test', { net_total: 12_000, gross_total: 14_760, fa3_data: { invoiceType: 'Vat', inboxContent: { lines: [{ vatRate: '23', net: '6000.00' }, { vatRate: '23', net: '6000.00' }] } } });
    expect(await czeka(zakup(12_000, { vat_deductible_amount: 0, source: 'ksef_inbox', ksef_invoice_id: 'f1' }))).toBe(false);
  });

  it('faktura ze Skrzynki KSeF, której pliku program jeszcze nie odczytał: liczy się cały dokument', async () => {
    fakturaKsef('f1');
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

  it.each([
    ['koszt za 500 zł', zakup(500)],
    ['ujemny koszt bez zakupu powyżej progu', zakup(-500)],
  ])('decyzja przy koszcie, którego próg nie dotyczy, nic nie zmienia: %s', async (_opis, k) => {
    for (const d of ['srodek_trwaly', 'zwykly_koszt']) {
      tabele.pojazdy_z_ue = [decyzja(d, k.gross_amount as number)];
      expect(await czeka(k)).toBe(false);
    }
  });

  it('po „środek trwały” zmiana kategorii nie wpisuje ceny z powrotem w koszty, a po „zwykły koszt” dalej w nich jest', async () => {
    tabele.tax_profiles = [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'skala' }];
    for (const pola of [{ category_label: 'Usługi obce' }, { kpir_column: 'col_10', category_label: 'Zakup towarów' }]) {
      tabele.expenses = [zakup(12_000, pola)];
      tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
      expect(await kpir()).toEqual({ koszty: [], braki: [] });
      // Karta zostaje, więc osoba z prawem dalej może zmienić decyzję.
      expect(await czytajDecyzjePrzyKoszcie({ ...klient(), rpc: async () => ({ data: [{ ma_biuro: true, moze: true }], error: null }) }, FIRMA, tabele.expenses[0] as never)).toMatchObject({ stan: 'srodek_trwaly', moze: true });
      m.wlaczony = false;
      expect((await getCosts(klient() as never, FIRMA, { from: '2027-01-01', toExclusive: '2027-02-01' }))[0]!.cost).toBe(0);
      m.wlaczony = true;
      // Kwota zmieniona razem z kategorią: decyzja jej nie obejmuje, więc koszt czeka.
      tabele.pojazdy_z_ue = [decyzja('srodek_trwaly', 14_000)];
      expect((await kpir()).braki).toHaveLength(1);
      tabele.pojazdy_z_ue = [decyzja('zwykly_koszt')];
      expect((await kpir()).koszty.map((x) => x[0])).toEqual(['FV/serwer']);
    }
  });

  it('ryczałt i koszt poza KPiR', async () => {
    expect((await kpir('ryczalt')).braki.map((b) => b.komunikat).join()).not.toContain('10 000 zł');
    tabele.expenses = [zakup(12_000, { is_deductible: false })];
    expect(await kpir()).toEqual({ koszty: [], braki: [] });
  });
});

describe('kategoria nadana przez automat', () => {
  const automat = (category_label: string, pola: Row = {}) => zakup(12_000, { source: 'ocr_photo', category_label, categorization_method: 'ml_heuristic', categorization_confidence: 0.75, is_reviewed: false, ...pola });
  beforeEach(() => {
    fakturaKsef('f1');
  });

  it.each([
    ['panele fotowoltaiczne jako „Energia”', automat('Energia')],
    ['ekran LED jako „Marketing”', automat('Marketing', { categorization_method: 'ai_claude', categorization_confidence: 0.7 })],
    ['sprzęt jako „Usługi obce” z listy globalnej', automat('Usługi obce', { categorization_method: 'rule_global_keyword', categorization_confidence: 0.88 })],
    ['sprzęt jako towar (kolumna 10)', automat('Zakup towarów', { categorization_method: 'ai_claude', kpir_column: 'col_10' })],
    ['faktura ze Skrzynki opisana bez człowieka (pewność powyżej 0,9)', automat('Telekomunikacja', { source: 'ksef_inbox', ksef_invoice_id: 'f1', categorization_method: 'rule_global_nip', categorization_confidence: 0.95, is_reviewed: true })],
  ])('%s: czeka', async (_opis, k) => {
    expect(await czeka(k)).toBe(true);
  });

  it.each([
    ['„Zgadza się” i opisanie bez zmiany kategorii', automat('Energia', { is_reviewed: true })],
    ['to samo przy fakturze ze Skrzynki', automat('Energia', { source: 'ksef_inbox', ksef_invoice_id: 'f1', is_reviewed: true })],
    ['reguła firmy po sprzedawcy: tym razem sprzedał rzecz', automat('Usługi obce', { categorization_method: 'learned', categorization_confidence: 0.98 })],
  ])('%s: dalej czeka', async (_opis, k) => {
    expect(await czeka(k)).toBe(true);
  });

  it.each([
    ['klient sam zmienił kategorię', automat('Usługi obce', { categorization_method: 'manual', is_reviewed: true })],
  ])('%s: nie czeka', async (_opis, k) => {
    expect(await czeka(k)).toBe(false);
  });

  it('reguła firmy „towary” zwalnia dostawę dopiero, gdy przy innej tego sprzedawcy zapadła decyzja „zwykły koszt”', async () => {
    const dostawa = (id: string, pola: Row = {}) => ({ ...automat('Zakup towarów', { categorization_method: 'learned', categorization_confidence: 0.98, kpir_column: 'col_10', seller_nip: '5252241585', document_number: id, ...pola }), id });
    const czekaja = async (...koszty: Row[]) => { tabele.expenses = koszty; return (await kpir()).braki.map((b) => b.dokument); };
    expect(await czekaja(dostawa('serwer'), dostawa('druga'))).toEqual(['druga', 'serwer']);
    tabele.pojazdy_z_ue = [decyzja('zwykly_koszt')];
    expect(await czekaja(dostawa('serwer'), dostawa('druga'))).toEqual([]);
    expect(await czekaja(dostawa('serwer'), dostawa('druga', { seller_nip: '1234563218', seller_name: 'Inny' }))).toEqual(['druga']);
    expect(await czekaja(dostawa('serwer', { kpir_column: 'col_12' }), dostawa('druga'))).toEqual(['druga']);
    // Przy kategorii od automatu sprzedawcę może zmienić każdy, więc taka decyzja reguły nie potwierdza.
    expect(await czekaja(dostawa('serwer', { categorization_method: 'ai_claude' }), dostawa('druga'))).toEqual(['druga']);
    // Decyzja przy samym koszcie obejmuje jego kwotę, a nie późniejszą zmianę.
    expect(await czekaja(dostawa('serwer', { net_amount: 13_000, vat_amount: 2_990, gross_amount: 15_990, vat_deductible_amount: 2_990 }))).toEqual(['serwer']);
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect(await czekaja(dostawa('serwer'), dostawa('druga'))).toEqual(['druga']);
  });

  it('reprezentacji nie ma w KPiR przy żadnej decyzji, więc nie czeka i nie ma karty', async () => {
    tabele.expenses = [automat('Reprezentacja')];
    tabele.tax_profiles = [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'skala' }];
    expect(await kpir()).toEqual({ koszty: [], braki: [] });
    expect(await czytajDecyzjePrzyKoszcie(klient(), FIRMA, tabele.expenses[0] as never)).toBeNull();
  });
});

describe('korekta ceny zakupu powyżej 10 000 zł', () => {
  const NIP = { seller_nip: '5252241585' };
  const serwer = zakup(12_000, NIP);
  const korekta = (netto: number, pola: Row = {}) => ({ ...zakup(netto, { ...NIP, document_number: 'KOR/1', issue_date: '2027-03-02', ...pola }), id: 'korekta' });
  const zKsef = (typ: string) => {
    fakturaKsef('f2', typ);
    return { source: 'ksef_inbox', ksef_invoice_id: 'f2' };
  };
  const dokumenty = async () => {
    const w = await kpir();
    return { koszty: w.koszty.map((k) => k[0]), braki: w.braki.map((b) => b.dokument) };
  };

  it('po „środek trwały” korekta na minus nie obniża kosztów, tylko czeka na własną decyzję', async () => {
    tabele.expenses = [serwer, korekta(-1_000)];
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    const { koszty, braki } = await kpir();
    expect(koszty).toEqual([]);
    expect(braki).toEqual([{ dzien: '2027-03-02', dokument: 'KOR/1', komunikat: expect.stringContaining('korekta KOR/1 z 02.03.2027') }]);
    const wlasna = (d: string) => ({ ...decyzja(d, -1_230), id: 's2', expense_id: 'korekta' });
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly'), wlasna('srodek_trwaly')];
    expect(await dokumenty()).toEqual({ koszty: [], braki: [] });
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly'), wlasna('zwykly_koszt')];
    expect(await dokumenty()).toEqual({ koszty: ['KOR/1'], braki: [] });
  });

  it('czeka razem z zakupem, a po „zwykły koszt” liczy się jak dotąd', async () => {
    tabele.expenses = [serwer, korekta(-1_000)];
    expect(await dokumenty()).toEqual({ koszty: [], braki: ['FV/serwer', 'KOR/1'] });
    tabele.pojazdy_z_ue = [decyzja('zwykly_koszt')];
    expect(await dokumenty()).toEqual({ koszty: ['FV/serwer', 'KOR/1'], braki: [] });
  });

  it('korekta z KSeF podnosząca cenę o kwotę poniżej progu czeka, a zwykła faktura tego sprzedawcy nie', async () => {
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    for (const typ of ['Kor', 'VatCorrective']) {
      tabele.expenses = [serwer, korekta(500, zKsef(typ))];
      expect(await dokumenty()).toEqual({ koszty: [], braki: ['KOR/1'] });
    }
    tabele.expenses = [serwer, korekta(500, zKsef('Vat'))];
    expect(await dokumenty()).toEqual({ koszty: ['KOR/1'], braki: [] });
  });

  it('zmiana decyzji przy zakupie unieważnia starszą, sprzeczną decyzję przy korekcie', async () => {
    tabele.expenses = [serwer, korekta(-1_000)];
    const przyZakupie = (d: string, o: string) => ({ ...decyzja(d), srodek_trwaly_o: o });
    const przyKorekcie = (d: string) => ({ ...decyzja(d, -1_230), id: 's2', expense_id: 'korekta', srodek_trwaly_o: '2027-04-02T10:00:00+00:00' });
    const [przed, po] = ['2027-04-01T10:00:00+00:00', '2027-04-03T10:00:00.5+00:00'];
    tabele.pojazdy_z_ue = [przyZakupie('zwykly_koszt', po), przyKorekcie('srodek_trwaly')];
    expect(await dokumenty()).toEqual({ koszty: ['FV/serwer', 'KOR/1'], braki: [] });
    tabele.pojazdy_z_ue = [przyZakupie('srodek_trwaly', po), przyKorekcie('zwykly_koszt')];
    expect(await dokumenty()).toEqual({ koszty: [], braki: ['KOR/1'] });
    tabele.pojazdy_z_ue = [przyZakupie('srodek_trwaly', przed), przyKorekcie('zwykly_koszt')];
    expect(await dokumenty()).toEqual({ koszty: ['KOR/1'], braki: [] });
    tabele.pojazdy_z_ue = [przyZakupie('srodek_trwaly', po), przyKorekcie('srodek_trwaly')];
    expect(await dokumenty()).toEqual({ koszty: [], braki: [] });
    // Tak samo korekta z KSeF, która sama jest większa niż próg (+9 000 zł netto, 11 070 zł brutto); zwykły drugi zakup ma swoją decyzję.
    tabele.expenses = [serwer, korekta(9_000, { source: 'ksef_inbox', ksef_invoice_id: 'f2' })];
    tabele.pojazdy_z_ue = [przyZakupie('srodek_trwaly', po), { ...przyKorekcie('zwykly_koszt'), srodek_trwaly_brutto: 11_070 }];
    fakturaKsef('f2', 'Kor');
    expect((await kpir()).braki).toEqual([expect.objectContaining({ dokument: 'KOR/1', komunikat: expect.stringContaining('korekta KOR/1') })]);
    fakturaKsef('f2');
    expect(await dokumenty()).toEqual({ koszty: ['KOR/1'], braki: [] });
  });

  it('zakup z innego roku niż korekta też się liczy, a karta jest przy samej korekcie', async () => {
    const k = korekta(-1_000, { issue_date: '2028-02-10' });
    tabele.expenses = [serwer, k];
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect((await kpir('skala', 2028)).braki.map((b) => b.dokument)).toEqual(['KOR/1']);
    tabele.tax_profiles = [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'skala' }];
    const client = { ...klient(), rpc: async () => ({ data: [{ ma_biuro: false, moze: true }], error: null }) };
    expect(await czytajDecyzjePrzyKoszcie(client, FIRMA, k as never)).toEqual({ stan: 'czeka', korekta: true, brutto: -1_230, maBiuro: false, moze: true });
  });

  it.each([
    ['inny sprzedawca', { seller_nip: '1234563218', seller_name: 'Inny' }],
    ['korekta sprzed zakupu', { issue_date: '2027-01-05' }],
    ['korekta usługi, z kategorią od klienta', { category_label: 'Usługi obce', categorization_method: 'manual' }],
  ])('%s: liczy się jak dotąd', async (_opis, pola) => {
    tabele.expenses = [serwer, korekta(-1_000, pola)];
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect(await dokumenty()).toEqual({ koszty: ['KOR/1'], braki: [] });
  });

  it('zakup z innego środowiska KSeF niczego nie wstrzymuje', async () => {
    fakturaKsef('f3', 'Vat', 'production');
    tabele.expenses = [{ ...serwer, source: 'ksef_inbox', ksef_invoice_id: 'f3' }, korekta(-1_000)];
    expect(await dokumenty()).toEqual({ koszty: ['KOR/1'], braki: [] });
  });

  it('sprzedawca bez NIP: liczy się nazwa', async () => {
    tabele.expenses = [zakup(12_000), korekta(-1_000, { seller_nip: null, seller_name: ' DOSTAWCA ' })];
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect(await dokumenty()).toEqual({ koszty: [], braki: ['KOR/1'] });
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

it('kopia środka trwałego z numerem zapisanym inaczej też zatrzymuje księgę do odpowiedzi klienta (Z-077)', async () => {
  tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
  tabele.odpowiedzi_ksiegowe = [];
  tabele.expenses = [
    zakup(12_000, { document_number: 'FV/12/2027', seller_nip: '5260001246' }),
    zakup(12_000, { document_number: 'FV 12/2027', seller_nip: '5260001246', id: 'kopia', category_label: 'Usługi obce', source: 'ocr_photo' }),
  ];
  await expect(kpir()).rejects.toThrow('Dwa koszty wyglądają na ten sam dokument: ');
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
    expect(await karta(zakup(12_000))).toEqual({ stan: 'czeka', korekta: false, brutto: 14_760, maBiuro: true, moze: false });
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

  it('bez modułu zostaje decyzja „środek trwały”, a korekta takiego zakupu bez własnej decyzji idzie za nim', async () => {
    m.wlaczony = false;
    const korekta = { ...zakup(-1_000, { issue_date: '2027-01-20' }), id: 'korekta' };
    tabele.expenses = [zakup(12_000), korekta];
    expect(await karta(korekta)).toBeNull();
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect([await karta(zakup(12_000)), await karta(korekta)]).toEqual([expect.objectContaining({ stan: 'srodek_trwaly' }), expect.objectContaining({ stan: 'srodek_trwaly', korekta: true })]);
    tabele.pojazdy_z_ue.push({ ...decyzja('zwykly_koszt', -1_230), id: 's2', expense_id: 'korekta' });
    expect(await karta(korekta)).toBeNull();
  });

  it('faktura innego sprzedawcy bez środowiska KSeF nie psuje odczytu, a gdy próg firmy nie dotyczy, to także tego samego', async () => {
    fakturaKsef('f2', 'Vat', null);
    const zKsef = { source: 'ksef_inbox', ksef_invoice_id: 'f1' };
    const drogi = (seller_name: string) => ({ ...zakup(12_000, { source: 'ksef_inbox', ksef_invoice_id: 'f2', issue_date: '2027-01-10', seller_name }), id: 'inny' });
    tabele.expenses = [drogi('Inny')];
    expect(await karta(zakup(100, zKsef))).toBeNull();
    tabele.expenses = [drogi('Dostawca')];
    expect(await karta(zakup(100, zKsef))).toBe('blad');
    tabele.tax_profiles![0]!.forma = 'ryczalt';
    expect(await karta(zakup(100, zKsef))).toBeNull();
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

  it('koszty ma tylko plik KPiR i JPK_V7M, a w JPK_V7M dokument z całym VAT jest przed decyzją i po każdej decyzji', async () => {
    expect(Constants.public.Enums.export_format_enum.filter((f) => exportScopeFor(f).includeExpenses).sort()).toEqual(['jpk_v7m', 'kpir_excel']);
    const przedDecyzja = await eksportVat();
    for (const d of [[], [decyzja('zwykly_koszt')], [decyzja('srodek_trwaly')]]) {
      tabele.pojazdy_z_ue = d;
      // Cały plik bez zmian; podział na pola środków trwałych (K_40 i K_41) robi Z-171.
      expect(await eksportVat()).toEqual(przedDecyzja);
      expect((await eksportVat()).expenses.map((e) => [e.documentNumber, e.vatDeductibleAmount])).toEqual([['FV/serwer', 2_760], ['FV/zwykly', 23]]);
    }
  });

  it('każdy odczyt pobiera kolumny, od których zależy próg: paliwo od automatu czeka wszędzie, a wybrane przez człowieka nigdzie', async () => {
    // Baza w pamięci oddaje całe wiersze, więc tu koszt traci kolumny progu, których nie ma w `select`.
    const PROGOWE = ['net_amount', 'vat_amount', 'gross_amount', 'vat_deductible_amount', 'document_type', 'kpir_column', 'category_label', 'categorization_method', 'ksef_invoice_id', 'seller_nip', 'seller_name', 'ocr_extracted_data'];
    const tylkoWybrane = () => ({
      ...klient(),
      from: (t: string) => t !== 'expenses' ? klient().from(t) : {
        select: (kolumny: string, opcje?: { count: 'exact' }) => {
          const wybrane = kolumny.split(',').map((x) => x.trim());
          const expenses = tabele.expenses.map((w) => Object.fromEntries(Object.entries(w).filter(([k]) => kolumny === '*' || !PROGOWE.includes(k) || wybrane.includes(k))));
          return memoryClient({ expenses }).from(t).select(kolumny, opcje);
        },
      },
    }) as never;
    for (const [categorization_method, czekaTu] of [['ai_claude', true], ['manual', false]] as const) {
      tabele.expenses = [zakup(12_000, { category_label: 'Paliwo', categorization_method })];
      const ksiega = await czytajKpir(tylkoWybrane(), FIRMA, 2027, { wersje: [profil('skala')] });
      expect(ksiega.ok && ksiega.kpir.braki.length).toBe(czekaTu ? 1 : 0);
      expect((await getKpirData(tylkoWybrane(), FIRMA, { month: '1', year: '2027' })).currencyBlocked !== null).toBe(czekaTu);
      expect((await getCosts(tylkoWybrane(), FIRMA, { from: '2027-01-01', toExclusive: '2027-02-01' })).map((k) => k.cost)).toEqual([czekaTu ? 0 : 12_000]);
      if (czekaTu) await expect(eksport(tylkoWybrane())).rejects.toThrow('Zakup powyżej 10 000 zł: koszt FV/serwer');
      else expect((await eksport(tylkoWybrane())).expenses.map((e) => e.netAmount)).toEqual([12_000]);
    }
  });

  it('korekta z lutego do środka trwałego ze stycznia: luty czeka w raporcie, eksporcie i na Pulpicie, choć zakup jest poza okresem', async () => {
    const korekta = { ...zakup(-1_000, { document_number: 'KOR/2', issue_date: '2027-02-15' }), id: 'korekta' };
    tabele.expenses = [zakup(12_000), korekta];
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    const luty = { from: '2027-02-01', toExclusive: '2027-03-01' };
    const eksportLuty = () => fetchInvoicesForExport({ tenantId: FIRMA, periodStart: '2027-02-01', periodEnd: '2027-02-28', direction: 'both', includeExpenses: true, includeCorrections: true }, klient() as never);
    expect((await getKpirData(klient() as never, FIRMA, { month: '2', year: '2027' })).currencyBlocked).toContain('korekta KOR/2 z 15.02.2027');
    await expect(eksportLuty()).rejects.toThrow('korekta KOR/2 z 15.02.2027');
    expect((await getCosts(klient() as never, FIRMA, luty)).map((k) => [k.id, k.cost])).toEqual([['korekta', 0]]);
    // Bez wcześniejszego zakupu powyżej progu korekta liczy się od razu.
    tabele.expenses = [korekta];
    expect((await eksportLuty()).expenses.map((e) => e.netAmount)).toEqual([-1_000]);
    expect((await getCosts(klient() as never, FIRMA, luty)).map((k) => k.cost)).toEqual([-1_000]);
  });

  it('faktura z KSeF bez wydatku powyżej progu nie jest na Pulpicie kosztem, jak w KPiR, ale jest wydatkiem i ma VAT', async () => {
    const faktura = (id: string, netto: number, pola: Row = {}) => ({ id, tenant_id: FIRMA, direction: 'incoming', origin: 'ksef_import', invoice_type: 'VAT', ksef_status: 'accepted', ksef_environment: 'test', currency: 'PLN', ksef_number: null, internal_number: id, seller_nip: '5252241585', seller_data: null, issue_date: '2027-01-12', net_total: netto, vat_total: netto * 0.23, gross_total: netto * 1.23, fa3_data: { invoiceType: 'Vat' }, linked_expenses: [], ...pola });
    tabele.expenses = [];
    tabele.invoices = [faktura('duza', 12_000), faktura('mala', 10_000), faktura('z2026', 12_000, { issue_date: '2026-12-31' })];
    const karty = async () => (await getCostsWithKsefPurchases(klient() as never, FIRMA, { from: '2026-12-01', toExclusive: '2027-02-01' })).map((k) => [k.id, k.cost, k.outflow, k.vatDeductible]);
    expect(await karty()).toEqual([['z2026', 12_000, 14_760, 2_760], ['duza', 0, 14_760, 2_760], ['mala', 10_000, 12_300, 2_300]]);
    tabele.tax_profiles![0]!.forma = 'ryczalt';
    expect((await karty()).map((k) => k[1])).toEqual([12_000, 12_000, 10_000]);
  });

  it('zakup od innego sprzedawcy bez środowiska KSeF, z innego miesiąca, nie zatrzymuje okresu', async () => {
    tabele.invoices = [['f1', 'test'], ['f2', null]].map(([id, ksef_environment]) => ({ id, ksef_environment, tenant_id: FIRMA, direction: 'incoming', invoice_type: 'VAT', ksef_status: 'accepted', currency: 'PLN', ksef_number: null, fa3_data: { invoiceType: 'Vat' } }));
    tabele.expenses = [koszt('zwykly', { source: 'ksef_inbox', ksef_invoice_id: 'f1' }), zakup(12_000, { seller_name: 'Inny', source: 'ksef_inbox', ksef_invoice_id: 'f2', issue_date: '2027-03-10' })];
    expect((await raport()).expenses.map((e) => e.id)).toEqual(['zwykly']);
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

  it('bez modułu korekta środka trwałego też nie zmienia kosztów, chyba że ma decyzję „zwykły koszt”', async () => {
    m.wlaczony = false;
    tabele.expenses = [zakup(12_000), { ...zakup(-1_000, { document_number: 'KOR/1', issue_date: '2027-01-20' }), id: 'korekta' }];
    const wKosztach = async () => [(await raport()).expenses.map((e) => e.id), (await eksport()).expenses.map((e) => e.id), (await pulpit()).filter((k) => k.cost !== 0).map((k) => k.id)];
    tabele.pojazdy_z_ue = [decyzja('srodek_trwaly')];
    expect(await wKosztach()).toEqual([[], [], []]);
    tabele.pojazdy_z_ue.push({ ...decyzja('zwykly_koszt', -1_230), id: 's2', expense_id: 'korekta' });
    expect(await wKosztach()).toEqual([['korekta'], ['korekta'], ['korekta']]);
    tabele.pojazdy_z_ue = [];
    expect(await wKosztach()).toEqual([['serwer', 'korekta'], ['serwer', 'korekta'], ['serwer', 'korekta']]);
  });

  it('bez modułu i przy ryczałcie drogi zakup z innego miesiąca, bez środowiska KSeF, nie zatrzymuje raportu', async () => {
    tabele.invoices = [
      { id: 'f1', tenant_id: FIRMA, direction: 'incoming', invoice_type: 'VAT', ksef_status: 'accepted', ksef_environment: 'test', currency: 'PLN', ksef_number: null, fa3_data: { invoiceType: 'Vat' } },
      { id: 'f2', tenant_id: FIRMA, direction: 'incoming', invoice_type: 'VAT', ksef_status: 'accepted', ksef_environment: null, currency: 'PLN', ksef_number: null, fa3_data: { invoiceType: 'Vat' } },
    ];
    tabele.expenses = [koszt('zwykly', { source: 'ksef_inbox', ksef_invoice_id: 'f1' }), zakup(12_000, { source: 'ksef_inbox', ksef_invoice_id: 'f2', issue_date: '2027-03-10' })];
    m.wlaczony = false;
    expect((await raport()).expenses.map((e) => e.id)).toEqual(['zwykly']);
    m.wlaczony = true;
    tabele.tax_profiles![0]!.forma = 'ryczalt';
    expect((await raport()).expenses.map((e) => e.id)).toEqual(['zwykly']);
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
    // Z-077: numer zapisany inaczej to podejrzenie, też szukane wśród środków trwałych.
    tabele.odpowiedzi_ksiegowe = [];
    tabele.expenses[1]!.document_number = 'FV 12';
    expect((await raport()).currencyBlocked).toContain('Dwa koszty wyglądają na ten sam dokument');
    await expect(eksport()).rejects.toThrow('Dwa koszty wyglądają na ten sam dokument');
  });
});
