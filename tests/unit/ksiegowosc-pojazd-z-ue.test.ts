import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getCosts } from '@/lib/dashboard/costs';
import type { Row, Tables } from '@/lib/demo/fake-postgrest';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import {
  bezPojazdowZUe, czyPojazdZUe, KRAJE_UE_BEZ_PL, ODMOWA_POJAZDU_Z_UE, powodPojazduZUe, powodVatPojazduZUe,
} from '@/lib/expenses/pojazd-z-ue';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czytajVat } from '@/lib/ksiegowosc/vat-dane';
import { PARAMETRY } from '@/lib/ksiegowosc/parametry';
import { tenMiesiac } from '@/lib/ksiegowosc/ten-miesiac';
import { getKpirData } from '@/lib/reports/kpir-data';
import { EU_COUNTRY_CODES } from '@/lib/validation/vies-client';

/**
 * Z-093, reguła R-0095-v7: samochód od sprzedawcy z innego kraju UE nie wchodzi
 * do KPiR ani do odliczenia VAT, a dopóki czeka, miesiąc ma „brak” z powodem.
 * Prawdziwe odczyty na atrapie PostgREST-a. Sprawę zakłada i zmienia baza
 * (tests/rls-pojazdy-z-ue.test.ts).
 */
const FIRMA = 'firma-a';
const SKALA: WersjaProfilu = {
  id: 'p1', validFrom: '2026-01-01', forma: 'skala', stawkaDomyslna: null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false,
};
/** 30 000 EUR po kursie NBP 4,2500. */
const CENA_PLN = 127_500;

const koszt = (id: string, pola: Row = {}): Row => ({
  id, tenant_id: FIRMA, source: 'manual', ksef_invoice_id: null, issue_date: '2027-01-20', document_number: `FV/${id}`, document_type: 'invoice',
  seller_name: 'Dostawca', seller_nip: null, seller_address: null, net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23,
  kpir_column: 'col_13', category_label: 'Usługi obce', is_deductible: true, is_reviewed: true, ocr_extracted_data: null, ...pola,
});
/** Zdjęcie faktury z Niemiec z 18.01.2027, tak jak zapisuje je process-ocr. */
const samochod = (pola: Row = {}): Row => koszt('auto', {
  source: 'ocr_photo', issue_date: '2027-01-18', document_number: 'RE-2027-18', seller_name: 'Autohaus Muster GmbH',
  net_amount: CENA_PLN, vat_amount: 0, gross_amount: CENA_PLN, vat_deductible_amount: 0, is_reviewed: false,
  ocr_extracted_data: { currency: 'EUR', gross_amount: 30_000, seller_country: 'DE', vehicle_purchase: true, fx: { currency: 'EUR', mid: 4.25 }, pojazd_z_ue: true },
  ...pola,
});

let tabele: Tables;
let zBiurem: boolean;
const sprawa = (stan: string, expense_id = 'auto', tenant_id = FIRMA): Row => ({ id: `s-${expense_id}`, expense_id, tenant_id, stan });

/** Tabela z filtrami, od których zależy wynik; pozostałe metody (`or`, `is`, `not`) dotyczą tylko pustej sprzedaży. */
function zapytanie(tabela: string) {
  let wynik = tabele[tabela] ?? [];
  let limit = Infinity;
  const porownaj = (test: (a: string, b: string) => boolean) => (k: string, v: unknown) => zostaw((w) => test(String(w[k]), String(v)));
  const zostaw = (test: (w: Row) => boolean) => {
    wynik = wynik.filter(test);
    return q;
  };
  const metody: Record<string, unknown> = {
    eq: (k: string, v: unknown) => zostaw((w) => w[k] === v),
    in: (k: string, v: unknown[]) => zostaw((w) => v.includes(w[k])),
    gt: porownaj((x, y) => x > y), gte: porownaj((x, y) => x >= y), lt: porownaj((x, y) => x < y), lte: porownaj((x, y) => x <= y),
    order: (k: string) => {
      wynik = [...wynik].sort((x, y) => String(x[k]).localeCompare(String(y[k])));
      return q;
    },
    limit: (n: number) => {
      limit = n;
      return q;
    },
    single: async () => ({ data: wynik[0] ?? null, error: null }),
    maybeSingle: async () => ({ data: wynik[0] ?? null, error: null }),
    then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: wynik.slice(0, limit), count: wynik.length, error: null }).then(ok),
  };
  const q: Record<string, unknown> = new Proxy(metody, { get: (m, k: string) => m[k] ?? (() => q) });
  return q;
}

function klient() {
  return {
    from: zapytanie,
    rpc: async (nazwa: string, a: { p_tenant: string }) => {
      if (nazwa !== 'pojazd_z_ue_zamyka_biuro' || a.p_tenant !== FIRMA) throw new Error(nazwa);
      return { data: zBiurem, error: null };
    },
  };
}
const sesja = () => klient() as unknown as SupabaseClient;

async function kpir(rok = 2027) {
  const wynik = await czytajKpir(sesja(), FIRMA, rok, { wersje: [SKALA] });
  if (!wynik.ok) throw new Error(wynik.komunikat);
  return { koszty: wynik.kpir.wiersze.map((w) => [w.dowod, w.kwoty.k13]), braki: wynik.kpir.braki };
}
const eksport = (od = '2027-01-01', doDnia = '2027-01-31', okresVat = false) =>
  fetchInvoicesForExport(
    { tenantId: FIRMA, periodStart: od, periodEnd: doDnia, direction: 'both', includeExpenses: true, includeCorrections: true, okresVat },
    klient() as unknown as Parameters<typeof fetchInvoicesForExport>[1],
  );

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  zBiurem = true;
  tabele = {
    tenants: [{ id: FIRMA, nip: '1234567890', name: 'Firma testowa', address_json: null, vat_exemption_basis: null }],
    expenses: [samochod(), koszt('zwykly')],
    pojazdy_z_ue: [sprawa('czeka')],
    invoices: [], invoice_line_items: [], tax_settlements: [], ledger_inventory_counts: [], ledger_manual_entries: [], jpk_submissions: [],
  };
});
afterEach(() => vi.unstubAllEnvs());

const ZWYKLY = ['FV/zwykly', 10_000];

describe('samochód z Niemiec za 30 000 EUR z 18.01.2027 czeka na rozliczenie', () => {
  it('KPiR: ceny nie ma w kosztach, a styczeń ma brak z dokumentem i powodem', async () => {
    const { koszty, braki } = await kpir();
    expect(koszty).toEqual([ZWYKLY]);
    expect(braki).toEqual([{ dzien: '2027-01-18', dokument: 'RE-2027-18', komunikat: expect.stringContaining('RE-2027-18 z 18.01.2027') }]);
  });

  it('VAT i eksport stycznia odmawiają z tym samym powodem, a luty i grudzień liczą się jak zawsze', async () => {
    await expect(eksport()).rejects.toThrow(ODMOWA_POJAZDU_Z_UE);
    expect(await czytajVat(sesja(), FIRMA, '2027-01', 0)).toMatchObject({ ok: false, komunikat: expect.stringContaining('RE-2027-18') });
    expect((await eksport('2027-02-01', '2027-02-28')).expenses).toEqual([]);
    expect((await eksport('2026-12-01', '2026-12-31')).expenses).toEqual([]);
  });

  it.each(['czeka', 'zalatwione'])('VAT grudnia przy fakturze ze stycznia (%s): bez kwot, bo odbiór mógł być przed fakturą; listopad i luty liczą się', async (stan) => {
    tabele.pojazdy_z_ue = [sprawa(stan)];
    const grudzien = await czytajVat(sesja(), FIRMA, '2026-12', 0);
    expect(grudzien).toEqual({ ok: false, komunikat: powodVatPojazduZUe({ data: '2027-01-18', dokument: 'RE-2027-18' }, true) });
    for (const miesiac of ['2026-11', '2027-02']) expect((await czytajVat(sesja(), FIRMA, miesiac, 0)).ok).toBe(true);
    // KPiR grudnia zostaje bez zmian: koszt należy do dnia faktury.
    expect((await kpir(2026)).braki).toEqual([]);
  });

  it('faktura późno po odbiorze: odbiór 10.01, faktura 20.03, obowiązek 15.02, więc luty i marzec nie mają kwot VAT', async () => {
    tabele.expenses = [samochod({ issue_date: '2027-03-20' })];
    tabele.pojazdy_z_ue = [sprawa('zalatwione')];
    for (const miesiac of ['2027-02', '2027-03']) {
      expect(await czytajVat(sesja(), FIRMA, miesiac, 0)).toMatchObject({ ok: false, komunikat: expect.stringContaining('RE-2027-18 z 20.03.2027') });
    }
  });

  it('styczeń i luty nie mają sum ani składki zdrowotnej, dopóki sprawa czeka, a po załatwieniu mają', async () => {
    const luty = async () => {
      const wynik = await czytajKpir(sesja(), FIRMA, 2027, { wersje: [SKALA] });
      if (!wynik.ok) throw new Error(wynik.komunikat);
      const m = tenMiesiac({ miesiac: '2027-02', kpir: { rok: wynik.kpir, poprzedni: null }, wersje: [SKALA], platnosci: [], parametry: (rok) => PARAMETRY[rok as keyof typeof PARAMETRY] ?? null });
      if (!m.ok) throw new Error(m.braki.join());
      return m.wynik.pozycje.filter((p) => !p.ok).map((p) => (p.ok ? '' : p.brak)).join(' ');
    };
    const brakStycznia = /KPiR ma braki w miesiącach: styczeń 2027/;
    expect(await luty()).toMatch(brakStycznia);
    tabele.pojazdy_z_ue = [sprawa('zalatwione')];
    expect(await luty()).not.toMatch(brakStycznia);
  });

  it('firma zwolniona z VAT dalej jest zwolniona, a nie „z brakiem VAT”', async () => {
    tabele.tenants[0]!.vat_exemption_basis = 'Art. 113 ust. 1 ustawy o VAT';
    expect(await czytajVat(sesja(), FIRMA, '2027-01', 0)).toMatchObject({ ok: false, zwolniona: true });
  });

  it('koszt i sprawa zapisane w trakcie odczytu: cena nie wchodzi do KPiR bez braku', async () => {
    tabele.pojazdy_z_ue = [];
    const baza = klient();
    const wTrakcie = { ...baza, from: (t: string) => {
      const q = baza.from(t);
      if (t === 'expenses') tabele.pojazdy_z_ue = [sprawa('czeka')];
      return q;
    } };
    const wynik = await czytajKpir(wTrakcie as unknown as SupabaseClient, FIRMA, 2027, { wersje: [SKALA] });
    expect(wynik.ok && wynik.kpir.braki.map((b) => b.dokument)).toEqual(['RE-2027-18']);
  });

  it('JPK_V7M (okresVat): samochód z 28.12.2026 należy do grudnia, a w styczniu nie ma ani jego, ani VAT', async () => {
    tabele.expenses = [samochod({ issue_date: '2026-12-28', vat_amount: 1_000, vat_deductible_amount: 1_000 }), koszt('zwykly')];
    await expect(eksport('2026-12-01', '2026-12-31', true)).rejects.toThrow('RE-2027-18 z 28.12.2026');
    expect((await eksport('2027-01-01', '2027-01-31', true)).expenses.map((e) => [e.id, e.vatDeductibleAmount])).toEqual([['zwykly', 23]]);
  });

  it('samochód spoza okna dat, który trafił do odczytu, też zatrzymuje okres, a załatwiony wypada', async () => {
    const auto = { id: 'auto' };
    const okres = { od: '2027-02-01', doDnia: '2027-02-28', koszty: [auto, { id: 'zwykly' }], vat: false };
    await expect(bezPojazdowZUe(klient(), FIRMA, okres)).rejects.toThrow(ODMOWA_POJAZDU_Z_UE);
    tabele.pojazdy_z_ue = [sprawa('zalatwione')];
    expect(await bezPojazdowZUe(klient(), FIRMA, okres)).toEqual([{ id: 'zwykly' }]);
  });

  it('raport KPiR jest wstrzymany, a koszt nie jest w tabeli', async () => {
    const raport = await getKpirData(klient() as never, FIRMA, { month: '1', year: '2027' } as never, new Date('2027-02-10T10:00:00Z'));
    expect(raport.currencyBlocked).toContain(ODMOWA_POJAZDU_Z_UE);
    expect(raport.expenses.map((e) => e.id)).toEqual(['zwykly']);
  });

  it('karty kosztów: pieniądze wyszły, ale to nie koszt ani VAT do odliczenia', async () => {
    tabele.expenses = [samochod({ vat_amount: 1_000, vat_deductible_amount: 1_000 })];
    const [wpis] = await getCosts(klient() as never, FIRMA, { from: '2027-01-01', toExclusive: '2027-02-01' });
    expect(wpis).toMatchObject({ cost: 0, vatDeductible: 0, outflow: CENA_PLN });
  });

  it.each([
    ['„Zgadza się” i opisanie kosztu', { is_reviewed: true, category_label: 'Pozostałe wydatki', kpir_column: 'col_13' }],
    ['wyłączone „Uwzględnij w KPiR”', { is_deductible: false, is_reviewed: true }],
    ['bez kursu NBP, w euro, bez potwierdzonych złotych', { gross_amount: 30_000, ocr_extracted_data: { currency: 'EUR', pojazd_z_ue: true } }],
  ])('%s: sprawa dalej czeka', async (_nazwa, pola) => {
    tabele.expenses = [samochod(pola), koszt('zwykly')];
    const { koszty, braki } = await kpir();
    expect(koszty).toEqual([ZWYKLY]);
    expect(braki.map((b) => b.dokument)).toEqual(['RE-2027-18']);
    await expect(eksport()).rejects.toThrow(ODMOWA_POJAZDU_Z_UE);
  });
});

it('po załatwieniu brak w KPiR znika, a kosztów nie przybywa; VAT i JPK_V7M zostają bez kwot, bo program nie wykazuje nabycia z UE', async () => {
  tabele.pojazdy_z_ue = [sprawa('zalatwione')];
  expect(await kpir()).toEqual({ koszty: [ZWYKLY], braki: [] });
  expect((await eksport()).expenses.map((e) => e.id)).toEqual(['zwykly']);
  const powod = powodVatPojazduZUe({ data: '2027-01-18', dokument: 'RE-2027-18' });
  await expect(eksport('2027-01-01', '2027-01-31', true)).rejects.toThrow(powod);
  expect(await czytajVat(sesja(), FIRMA, '2027-01', 0)).toEqual({ ok: false, komunikat: powod });
  expect((await czytajVat(sesja(), FIRMA, '2027-02', 0)).ok).toBe(true);
  tabele.tenants[0]!.vat_exemption_basis = 'Art. 113 ust. 1 ustawy o VAT';
  expect(await czytajVat(sesja(), FIRMA, '2027-01', 0)).toMatchObject({ ok: false, zwolniona: true });
});

describe('fakty od biura (Z-095) nie zdejmują braku VAT ani JPK_V7M', () => {
  it.each([
    ['faktura z marżą', { sprzedawca: 'firma_vat', podatekNaFakturze: 'marza', odbior: '2027-01-18', faktura: '2027-01-18' }],
    ['zakup od osoby prywatnej', { sprzedawca: 'osoba_prywatna', podatekNaFakturze: 'bez_vat', odbior: '2027-01-18', faktura: '2027-01-18' }],
    ['„nie wiem” na każde pytanie', { sprzedawca: null, podatekNaFakturze: null, odbior: null, faktura: null }],
  ])('%s, także po załatwieniu sprawy', async (_nazwa, fakty) => {
    const auto = { data: '2027-01-18', dokument: 'RE-2027-18' };
    for (const stan of ['czeka', 'zalatwione']) {
      tabele.pojazdy_z_ue = [{ ...sprawa(stan), fakty, fakty_zmieniono_o: '2027-01-20T10:00:00+00:00' }];
      const powod = stan === 'czeka' ? powodPojazduZUe(auto, true) : powodVatPojazduZUe(auto);
      expect(await czytajVat(sesja(), FIRMA, '2027-01', 0)).toEqual({ ok: false, komunikat: powod });
      await expect(eksport('2027-01-01', '2027-01-31', true)).rejects.toThrow(powod);
      expect(await czytajVat(sesja(), FIRMA, '2026-12', 0)).toEqual({ ok: false, komunikat: powodVatPojazduZUe(auto, true) });
    }
  });
});

describe('odbiór dużo przed fakturą (Z-095): fakty dokładają brak VAT od miesiąca odbioru', () => {
  const PO_FAKTURZE = { data: '2027-03-20', dokument: 'RE-2027-18' };
  const vat = async (fakty: unknown, miesiac: string) => {
    tabele.expenses = [samochod({ issue_date: '2027-03-20' })];
    tabele.pojazdy_z_ue = [{ ...sprawa('zalatwione'), fakty }];
    return czytajVat(sesja(), FIRMA, miesiac, 0);
  };

  it.each([
    ['dzień odbioru', { odbior: '2027-01-10', faktura: '2027-03-20' }],
    ['dzień faktury z faktów wcześniejszy niż data przy koszcie', { odbior: null, faktura: '2027-01-31' }],
  ])('%s: styczeń i luty bez kwot VAT, grudzień z kwotami', async (_nazwa, fakty) => {
    for (const miesiac of ['2027-01', '2027-02']) {
      expect(await vat(fakty, miesiac)).toEqual({ ok: false, komunikat: powodVatPojazduZUe(PO_FAKTURZE, true) });
    }
    expect((await vat(fakty, '2026-12')).ok).toBe(true);
  });

  it('odbiór w miesiącu faktury i zła wartość niczego nie zdejmują: miesiąc przed fakturą dalej ma brak', async () => {
    for (const odbior of ['2027-03-20', null, 'styczeń', 10]) {
      expect((await vat({ odbior }, '2027-02')).ok).toBe(false);
      expect((await vat({ odbior }, '2027-01')).ok).toBe(true);
    }
  });
});

describe('koszt wpisany ręcznie i przełącznik', () => {
  it('oznaczony czeka tak samo, a wyłączony przełącznik przywraca zwykły koszt', async () => {
    tabele.expenses = [koszt('reczny', { net_amount: 50_000, vat_amount: 0, gross_amount: 50_000, vat_deductible_amount: 0 })];
    tabele.pojazdy_z_ue = [sprawa('czeka', 'reczny')];
    expect(await kpir()).toMatchObject({ koszty: [], braki: [{ dokument: 'FV/reczny' }] });
    tabele.pojazdy_z_ue = [sprawa('zwykly', 'reczny')];
    expect(await kpir()).toEqual({ koszty: [['FV/reczny', 5_000_000]], braki: [] });
    expect((await eksport()).expenses).toHaveLength(1);
  });

  it('sprawa innej firmy niczego nie zmienia', async () => {
    tabele.pojazdy_z_ue = [sprawa('czeka', 'zwykly', 'firma-b')];
    expect((await kpir()).koszty).toContainEqual(ZWYKLY);
  });
});

it('ryczałt nie prowadzi KPiR, więc sprawa nie daje w niej braku', async () => {
  const wynik = await czytajKpir(sesja(), FIRMA, 2027, { wersje: [{ ...SKALA, forma: 'ryczalt' }] });
  expect(wynik.ok && wynik.kpir.braki.filter((b) => b.dokument === 'RE-2027-18')).toEqual([]);
});

it('błąd odczytu spraw to błąd, nie zwykły koszt', async () => {
  const baza = klient();
  const odmowa = { select: () => odmowa, eq: () => odmowa, in: async () => ({ data: null, error: { message: 'x' } }) };
  const zBledem = { ...baza, from: (t: string) => (t === 'pojazdy_z_ue' ? odmowa : baza.from(t)) } as unknown as SupabaseClient;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect((await czytajKpir(zBledem, FIRMA, 2027, { wersje: [SKALA] })).ok).toBe(false);
});

describe('rozpoznanie z odczytu', () => {
  it.each([
    ['samochód od sprzedawcy z Niemiec', { seller_country: 'DE', vehicle_purchase: true }, true],
    ['paliwo, naprawa albo wynajem za granicą', { seller_country: 'DE', vehicle_purchase: false }, false],
    ['program w euro z Irlandii', { seller_country: 'IE' }, false],
    ['samochód od polskiego sprzedawcy', { seller_country: 'PL', vehicle_purchase: true }, false],
    ['samochód spoza UE', { seller_country: 'CH', vehicle_purchase: true }, false],
    ['samochód bez kraju sprzedawcy', { vehicle_purchase: true }, false],
    ['stary odczyt bez nowych pól', {}, false],
  ])('%s: %o', (_nazwa, odczyt, oczekiwane) => expect(czyPojazdZUe(odczyt)).toBe(oczekiwane));

  it('lista krajów to kraje UE bez Polski', () => {
    // VIES zna Grecję jako EL (odczyt zamienia na GR) i Irlandię Północną (XI), która nie jest w UE.
    const vies = EU_COUNTRY_CODES.filter((k) => k !== 'PL' && k !== 'XI').map((k) => (k === 'EL' ? 'GR' : k));
    expect([...KRAJE_UE_BEZ_PL].sort()).toEqual(vies.sort());
  });
});

describe('treść powodu (NZ-TRESC-04)', () => {
  /** Wyrażenia z tests/filtr/niezmienniki/braki-dubel.test.ts. */
  const ZAKAZANE = /(?<![\p{L}])(?:zapłać\p{L}*|musisz|musicie|powinieneś|powinnaś|powinniście|należy(?!\s+do\s+[^\d\s])|zalecamy|radzimy|wybierz\p{L}*|opłaca się|lepiej|najkorzystniej\p{L}*|uzupełnij|sprawdź|dodaj|wpisz|zmień|kliknij|przejdź|otwórz|zostaw|wyłącz|włącz|przygotuj|napisz|zapisz|skontaktuj|pamiętaj|ustaw|podaj|złóż|prześlij|wyślij|popraw|zaznacz)(?![\p{L}])/iu;
  it('VAT po załatwieniu: jedno zdanie z dokumentem, skutkiem i tym, gdzie rozlicza się VAT', () => {
    const powod = powodVatPojazduZUe({ data: '2027-01-18', dokument: 'RE-2027-18' });
    expect(powod + powodVatPojazduZUe({ data: '2027-01-18', dokument: 'RE-2027-18' }, true)).not.toMatch(ZAKAZANE);
    expect(powod).not.toMatch(/[—–]/);
    expect(powod).toMatch(/^Samochód z innego kraju UE: zakupu RE-2027-18 z 18\.01\.2027 .*JPK_V7M.*kwot VAT za ten miesiąc nie liczymy.*poza FaktWay, np\. u księgowej\.$/);
  });

  it.each([true, false])('biuro: %s', (zBiurem) => {
    const powod = powodPojazduZUe({ data: '2027-01-18', dokument: 'RE-2027-18' }, zBiurem);
    expect(powod).not.toMatch(ZAKAZANE);
    expect(powod).not.toMatch(/[—–]/);
    expect(powod.split(/\.\s+(?=[\p{Lu}„])/u)[0]).toMatch(/^Samochód z innego kraju UE: koszt RE-2027-18/);
    expect(powod).toMatch(/kosztach.*VAT.*nie liczymy/);
    expect(powod).toContain('tylko 14 dni');
    // Bez biura powód mówi, co przygotować dla księgowej; z biurem mówi, kto to zamyka.
    expect(powod).toContain(zBiurem ? 'biuro rachunkowe' : 'Księgowej potrzebne są: faktura, umowa, dzień odbioru');
  });
});
