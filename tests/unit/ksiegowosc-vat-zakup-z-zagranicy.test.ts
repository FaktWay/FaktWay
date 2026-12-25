import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getCosts } from '@/lib/dashboard/costs';
import { exportFixFor } from '@/components/exports/export-fixes';
import type { Row, Tables } from '@/lib/demo/fake-postgrest';
import {
  miesiaceZakupu, ODMOWA_ZAKUPU_Z_ZAGRANICY, powodZakupuZZagranicy, ZakupZZagranicyError, type ZakupZZagranicy,
} from '@/lib/expenses/zakup-z-zagranicy';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czytajVat } from '@/lib/ksiegowosc/vat-dane';

/**
 * Z-101: zakup bez VAT na dokumencie od firmy z zagranicy (art. 17 ust. 1 pkt 3-5 ustawy o VAT).
 * VAT nalicza kupujący, a program go nie liczy, więc odmawia kwot VAT i pliku JPK_V7M.
 * Prawdziwe odczyty na atrapie PostgREST-a; ekrany i kolejka eksportu:
 * ksiegowosc-vat-zakup-z-zagranicy-ekrany.test.tsx, filtr po polu JSON na bazie: tests/rls-zakup-z-zagranicy.test.ts.
 */
const FIRMA = 'firma-a';
/** NIP z poprawną sumą kontrolną (fikcyjny). */
const POLSKI_NIP = '5260001246';
const SKALA: WersjaProfilu = {
  id: 'p1', validFrom: '2026-01-01', forma: 'skala', stawkaDomyslna: null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false,
};

/** Reklamy z Irlandii: 200 EUR po kursie 4,2500, bez VAT, tak jak zapisuje je process-ocr. */
const reklamy = (pola: Row = {}, odczyt: Row = {}): Row => ({
  id: 'reklamy', tenant_id: FIRMA, source: 'ocr_photo', ksef_invoice_id: null, issue_date: '2027-01-12', document_number: 'IE-77', document_type: 'invoice',
  seller_name: 'Ads Ireland Ltd', seller_nip: null, seller_address: null, net_amount: 850, vat_amount: 0, gross_amount: 850, vat_deductible_amount: 0, vat_rate: 'np',
  kpir_column: 'col_13', category_label: 'Marketing', is_deductible: true, is_reviewed: true,
  ocr_extracted_data: { currency: 'EUR', gross_amount: 200, seller_country: 'IE', fx: { currency: 'EUR', mid: 4.25 }, ...odczyt }, ...pola,
});
const BEZ_KRAJU = { seller_country: undefined };

let tabele: Tables;
let zBiurem: boolean;
/** Wiersz z `zakup_z_zagranicy_zapisz` (00262). */
const zapisz = (odpowiedz: string | null, dzien_uslugi: string | null = null) =>
  tabele.zakupy_z_zagranicy!.push({ id: 'o1', expense_id: 'reklamy', tenant_id: FIRMA, odpowiedz, dzien_uslugi });

/** Wartość kolumny albo pola JSON (`kolumna->>pole`), jak w PostgREST. */
function wartosc(w: Row, kolumna: string): unknown {
  const [k, pole] = kolumna.split('->>');
  return pole === undefined ? w[k!] : (w[k!] as Row | null)?.[pole];
}
function zapytanie(tabela: string) {
  let wynik = tabele[tabela] ?? [];
  let limit = Infinity;
  const zostaw = (test: (w: Row) => boolean) => {
    wynik = wynik.filter(test);
    return q;
  };
  const porownaj = (test: (a: string, b: string) => boolean) => (k: string, v: unknown) =>
    zostaw((w) => wartosc(w, k) != null && test(String(wartosc(w, k)), String(v)));
  const metody: Record<string, unknown> = {
    eq: (k: string, v: unknown) => zostaw((w) => wartosc(w, k) === v),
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
const klient = () => ({ from: zapytanie, rpc: async () => ({ data: zBiurem, error: null }) }) as unknown as SupabaseClient;

const vat = (miesiac: string) => czytajVat(klient(), FIRMA, miesiac, 0);
const komunikatVat = async (miesiac = '2027-01') => {
  const wynik = await vat(miesiac);
  return wynik.ok ? null : wynik.komunikat;
};
/** Odczyt zadania JPK_V7M (`okresVat`) albo eksportu KPiR za styczeń 2027. */
const eksport = (okresVat: boolean) =>
  fetchInvoicesForExport(
    { tenantId: FIRMA, periodStart: '2027-01-01', periodEnd: '2027-01-31', direction: 'both', includeExpenses: true, includeCorrections: true, okresVat },
    klient() as unknown as Parameters<typeof fetchInvoicesForExport>[1],
  );

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  zBiurem = false;
  tabele = {
    tenants: [{ id: FIRMA, nip: '1234567890', name: 'Firma testowa', address_json: null, vat_exemption_basis: null }],
    expenses: [reklamy()],
    pojazdy_z_ue: [], zakupy_z_zagranicy: [], invoices: [], invoice_line_items: [], tax_settlements: [], ledger_inventory_counts: [], ledger_manual_entries: [], jpk_submissions: [],
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('faktura za reklamy z Irlandii z 12.01.2027 na 200 EUR bez VAT', () => {
  it('VAT stycznia ma brak z numerem dokumentu, a grudzień i luty liczą się jak zawsze', async () => {
    expect(await komunikatVat()).toMatch(/^Zakup od firmy z zagranicy: przy koszcie IE-77 z 12\.01\.2027 .*Rozlicza go księgowa/);
    expect((await vat('2026-12')).ok).toBe(true);
    expect((await vat('2027-02')).ok).toBe(true);
  });

  it('plik JPK_V7M nie powstaje z tym samym powodem, a historia eksportu prowadzi do Kosztów', async () => {
    const powod = await komunikatVat();
    await expect(eksport(true)).rejects.toThrow(new ZakupZZagranicyError(powod!));
    expect(exportFixFor({ status: 'failed', format: 'kpir_excel', error_message: powod, period_start: '2027-01-01', period_end: '2027-01-31' }))
      .toEqual({ kind: 'link', label: 'Koszty', href: '/expenses?miesiac=2027-01' });
  });

  it('koszt w KPiR i w eksporcie KPiR zostaje: 850 zł', async () => {
    const wynik = await czytajKpir(klient(), FIRMA, 2027, { wersje: [SKALA] });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.kpir.wiersze.map((w) => [w.dowod, w.kwoty.k13])).toEqual([['IE-77', 85_000]]);
    expect(wynik.kpir.braki).toEqual([]);
    expect((await eksport(false)).expenses).toMatchObject([{ documentNumber: 'IE-77', netAmount: 850 }]);
  });

  it('zatrzymuje też z wyłączonym „Uwzględnij w KPiR”, bo VAT od tego nie zależy', async () => {
    tabele.expenses = [reklamy({ is_deductible: false })];
    expect(await komunikatVat()).toContain('IE-77');
  });

  it('koszt innej firmy niczego nie zatrzymuje', async () => {
    tabele.expenses = [reklamy({ tenant_id: 'firma-b' })];
    expect((await vat('2027-01')).ok).toBe(true);
  });
});

describe('miesiąc usługi albo dostawy', () => {
  it('faktura z 3.01.2027 za usługę z grudnia 2026 r.: brak w grudniu i w styczniu, listopad i luty liczą się', async () => {
    tabele.expenses = [reklamy({ issue_date: '2027-01-03' }, { service_date: '2026-12-31' })];
    for (const miesiac of ['2026-12', '2027-01']) expect(await komunikatVat(miesiac)).toContain('IE-77 z 03.01.2027 (usługa albo dostawa: 31.12.2026)');
    for (const miesiac of ['2026-11', '2027-02']) expect((await vat(miesiac)).ok).toBe(true);
  });

  it('dzień wpisany przy koszcie: grudzień i styczeń; poprawiony źle odczytany dzień zwalnia tamten miesiąc', async () => {
    tabele.expenses = [reklamy({ issue_date: '2027-01-03' })];
    zapisz(null, '2026-12-31');
    for (const miesiac of ['2026-12', '2027-01']) expect(await komunikatVat(miesiac)).toContain('IE-77 z 03.01.2027');
    tabele.expenses = [reklamy({ issue_date: '2027-01-03' }, { service_date: '2026-10-12' })];
    tabele.zakupy_z_zagranicy = [];
    expect((await vat('2026-10')).ok).toBe(false);
    zapisz(null, null);
    expect((await vat('2026-10')).ok).toBe(true);
    expect(await komunikatVat('2027-01')).toContain('IE-77');
  });

  it('historia eksportu za grudzień prowadzi do stycznia, bo tam jest faktura', async () => {
    tabele.expenses = [reklamy({ issue_date: '2027-01-03' }, { service_date: '2026-12-31' })];
    const error_message = await komunikatVat('2026-12');
    expect(exportFixFor({ status: 'failed', format: 'kpir_excel', error_message, period_start: '2026-12-01', period_end: '2026-12-31' }))
      .toEqual({ kind: 'link', label: 'Koszty', href: '/expenses?miesiac=2027-01' });
  });

  it.each([
    ['bez dnia usługi: miesiąc wystawienia', '2027-01-12', null, ['2027-01']],
    ['ten sam miesiąc', '2027-01-12', '2027-01-10', ['2027-01']],
    ['usługa po fakturze (abonament)', '2027-01-12', '2027-02-11', ['2027-01', '2027-02']],
    ['dostawa 10.01, faktura 20.03: towar z UE ma obowiązek 15.02 (art. 20 ust. 5)', '2027-03-20', '2027-01-10', ['2027-03', '2027-01', '2027-02']],
  ])('%s', (_nazwa, data, dzienUslugi, miesiace) => expect(miesiaceZakupu({ data, dzienUslugi })).toEqual(miesiace));

  it('dostawa w styczniu z fakturą z marca zatrzymuje też luty', async () => {
    tabele.expenses = [reklamy({ issue_date: '2027-03-20' }, { service_date: '2027-01-10' })];
    for (const miesiac of ['2027-01', '2027-02', '2027-03']) expect(await komunikatVat(miesiac)).toContain('IE-77');
  });
});

/** Pełna tabela rozpoznania: koszt-sprzedawca-spoza-polski.test.tsx. */
describe('kwoty VAT stycznia', () => {
  it('zwykła faktura z KSeF, także ze stawką „np”, nie zatrzymuje VAT', async () => {
    tabele.expenses = [reklamy({ id: 'z-ksef', source: 'ksef_inbox', ksef_invoice_id: 'k1', ocr_extracted_data: null })];
    tabele.invoices = [{
      id: 'k1', tenant_id: FIRMA, direction: 'incoming', ksef_status: 'accepted', ksef_environment: 'test', currency: 'PLN', issue_date: '2027-01-12',
      ksef_number: '5260001246-20270112-0100A0B0C0D1-AF', invoice_kind: 'regular',
    }];
    const wynik = await vat('2027-01');
    expect(wynik.ok ? wynik.dane.expenses.map((k) => k.documentNumber) : wynik.komunikat).toEqual(['IE-77']);
  });

  it.each([
    ['faktura w euro od polskiej firmy z NIP', { seller_nip: POLSKI_NIP }, BEZ_KRAJU, true],
    ['kraj na dokumencie to Polska, waluta obca', {}, { seller_country: 'PL' }, true],
    ['firma z Irlandii z polskim NIP', { seller_nip: POLSKI_NIP }, {}, false],
    ['stawka „oo” w złotych, bez kraju i bez NIP', { vat_rate: 'oo' }, { ...BEZ_KRAJU, currency: 'PLN' }, false],
    ['dziesięć cyfr, które nie są polskim NIP', { seller_nip: '0123456780' }, BEZ_KRAJU, false],
    ['odpowiedź: na dokumencie jest VAT innego kraju, choć odczyt go nie widział', {}, { vat_amount: 0 }, true, 'obcy_vat'],
    ['dokument z obcym VAT (hotel, paliwo)', { vat_amount: 80 }, { vat_amount: 19 }, true],
    ['hotel z obcym VAT, który klient wyzerował w formularzu', {}, { vat_amount: 7 }, true],
    ['odpowiedź: sprzedawca z Polski', {}, BEZ_KRAJU, true, 'nie'],
    ['reklamy bez VAT, a klient wpisał VAT do odliczenia', { vat_amount: 195.5, vat_deductible_amount: 195.5 }, { currency: 'PLN', vat_amount: 0 }, false],
    ['koszt ręczny z odpowiedzią „tak”, a potem z VAT', { vat_amount: 195.5, vat_deductible_amount: 195.5 }, { ...BEZ_KRAJU, currency: 'PLN' }, false, 'tak'],
  ] as [string, Row, Row, boolean, string?][])('%s: %o %o', async (_nazwa, pola, odczyt, saKwoty, odpowiedz) => {
    tabele.expenses = [reklamy(pola, odczyt)];
    if (odpowiedz) zapisz(odpowiedz);
    expect((await vat('2027-01')).ok).toBe(saKwoty);
  });

  it('VAT innego kraju z dokumentu w złotych nie wchodzi do odliczenia po odpowiedzi „obcy VAT”, a w KPiR nic się nie zmienia', async () => {
    tabele.expenses = [reklamy({ net_amount: 420, vat_amount: 80, gross_amount: 500, vat_deductible_amount: 80, vat_rate: '23' }, { currency: 'PLN', seller_country: 'DE', vat_amount: 80 })];
    const odliczenie = async () => {
      const wynik = await vat('2027-01');
      return wynik.ok && wynik.wynik?.ok ? wynik.wynik.naliczonyGr : null;
    };
    // Z-142: „VAT do odliczenia” w Wydatkach i Analizach (`getCosts`) to ta sama kwota co P_43.
    const wydatki = async () => (await getCosts(klient() as never, FIRMA, { from: '2027-01-01', toExclusive: '2027-02-01' })).map((k) => [k.vatDeductible, k.cost, k.outflow]);
    expect([await odliczenie(), await wydatki()]).toEqual([8_000, [[80, 420, 500]]]);
    zapisz('obcy_vat');
    expect([await odliczenie(), await wydatki()]).toEqual([0, [[0, 420, 500]]]);
    expect((await eksport(false)).expenses).toMatchObject([{ vatAmount: 80, vatDeductibleAmount: 80 }]);
  });

  it('samochód z UE załatwiony, faktura z 20.03, odbiór 10.01: styczeń ma powód bez odsyłania do pola, którego przy nim nie ma', async () => {
    tabele.expenses = [reklamy({ issue_date: '2027-03-20' }, { ...BEZ_KRAJU, service_date: '2027-01-10' })];
    tabele.pojazdy_z_ue = [{ id: 's1', expense_id: 'reklamy', tenant_id: FIRMA, stan: 'zalatwione' }];
    const powod = await komunikatVat();
    expect(powod).toMatch(/IE-77 z 20\.03\.2027 \(usługa albo dostawa: 10\.01\.2027\) \(samochód z innego kraju UE\) .*Rozlicza go księgowa.*Pomocy\.$/);
    expect(powod).not.toMatch(/Odpowiedź wybiera się|nie widać/);
  });

  it('koszt w obcej walucie bez kraju zatrzymuje VAT i pyta; po odpowiedzi „z Polski” kwoty wracają', async () => {
    tabele.expenses = [reklamy({}, BEZ_KRAJU)];
    expect(await komunikatVat()).toMatch(/IE-77 z 12\.01\.2027 nie widać, czy sprzedawca jest spoza Polski.*Odpowiedź wybiera się przy tym koszcie/);
    zapisz('nie');
    expect((await vat('2027-01')).ok).toBe(true);
  });
});

describe('firma zwolniona z VAT', () => {
  beforeEach(() => {
    tabele.tenants[0]!.vat_exemption_basis = 'Art. 113 ust. 1 ustawy o VAT';
  });

  it('zdanie o osobnej deklaracji tylko w miesiącu z takim zakupem', async () => {
    expect(await vat('2027-01')).toEqual({
      ok: false, zwolniona: true,
      komunikat: 'Firma korzysta ze zwolnienia z VAT (art. 113), więc nie składa JPK_V7M. ' +
        'Zakup od firmy z zagranicy (koszt IE-77 z 12.01.2027) może jednak wymagać osobnej deklaracji: VAT-8 albo VAT-9M. Ustala to księgowa.',
    });
    expect(await komunikatVat('2027-02')).toBe('Firma korzysta ze zwolnienia z VAT (art. 113), więc nie składa JPK_V7M.');
  });

  it('kraju nie widać: zdanie mówi, gdzie odpowiedzieć, a klient firmy z biurem pytania nie dostaje', async () => {
    tabele.expenses = [reklamy({}, BEZ_KRAJU)];
    expect(await komunikatVat()).toMatch(/Przy koszcie IE-77 z 12\.01\.2027 nie widać, czy sprzedawca jest spoza Polski.*VAT-9M.*Odpowiedź wybiera się przy tym koszcie/);
    zBiurem = true;
    expect(await komunikatVat()).toBe('Firma korzysta ze zwolnienia z VAT (art. 113), więc nie składa JPK_V7M.');
  });

  it('samochód z UE (Z-093) nie dostaje tego zdania, bo nowy ma VAT-10', async () => {
    tabele.pojazdy_z_ue = [{ id: 's1', expense_id: 'reklamy', tenant_id: FIRMA, stan: 'czeka' }];
    expect(await komunikatVat()).not.toContain('VAT-9M');
  });
});

describe('treść powodu (NZ-TRESC-04)', () => {
  /** Wyrażenia z tests/filtr/niezmienniki/braki-dubel.test.ts. */
  const ZAKAZANE = /(?<![\p{L}])(?:zapłać\p{L}*|musisz|musicie|powinieneś|powinnaś|powinniście|należy(?!\s+do\s+[^\d\s])|zalecamy|radzimy|wybierz\p{L}*|opłaca się|lepiej|najkorzystniej\p{L}*|uzupełnij|sprawdź|dodaj|wpisz|zmień|kliknij|przejdź|otwórz|zostaw|wyłącz|włącz|przygotuj|napisz|zapisz|skontaktuj|pamiętaj|ustaw|podaj|złóż|prześlij|wyślij|popraw|zaznacz)(?![\p{L}])/iu;
  const zakup = (n: number, rozpoznanie: ZakupZZagranicy['rozpoznanie'] = 'zakup'): ZakupZZagranicy => ({ id: `z${n}`, data: '2027-01-12', dzienUslugi: null, dokument: `IE-${n}`, rozpoznanie });

  it.each([false, true])('dokument, skutek i co dalej, bez trybu rozkazującego i długich myślników (biuro: %s)', (biuro) => {
    const powod = powodZakupuZZagranicy([zakup(1), zakup(2, 'pytanie'), zakup(3)], biuro, new Set(['z3']));
    expect(powod.startsWith(ODMOWA_ZAKUPU_Z_ZAGRANICY)).toBe(true);
    expect(powod).not.toMatch(ZAKAZANE);
    expect(powod).not.toMatch(/[—–]/);
    expect(powod).toMatch(/przy koszcie IE-3 .*samochód.*Poza tym przy koszcie IE-1 z 12\.01\.2027.*nie ma kwot VAT ani pliku JPK_V7M.*Poza tym przy koszcie IE-2 z 12\.01\.2027 nie widać/);
    // Firma z biurem nie dostaje pytania: jej VAT liczy program biura.
    expect(powod.includes('Odpowiedź wybiera się')).toBe(!biuro);
    expect(powod).toContain(biuro ? 'Rozlicza go biuro rachunkowe' : 'Rozlicza go księgowa');
  });

  it('firma zwolniona z VAT: zdania bez trybu rozkazującego i długich myślników', async () => {
    tabele.tenants[0]!.vat_exemption_basis = 'Art. 113 ust. 1 ustawy o VAT';
    tabele.expenses = [reklamy(), reklamy({ id: 'drugi', document_number: 'US-5' }, BEZ_KRAJU)];
    const komunikat = await komunikatVat();
    expect(komunikat).toMatch(/koszt IE-77 .*Przy koszcie US-5 /);
    expect(komunikat).not.toMatch(ZAKAZANE);
    expect(komunikat).not.toMatch(/[—–]/);
  });

  it('dzień usługi w złym zapisie jest pomijany: zostaje miesiąc wystawienia', async () => {
    tabele.expenses = [reklamy({}, { service_date: '31.12.2026' })];
    expect((await vat('2026-12')).ok).toBe(true);
    expect(await komunikatVat()).toContain('IE-77');
  });

  it('więcej niż trzy dokumenty: trzy numery i liczba reszty', () => {
    expect(powodZakupuZZagranicy([1, 2, 3, 4, 5].map((n) => zakup(n)), false)).toContain('przy kosztach IE-1 z 12.01.2027, IE-2 z 12.01.2027, IE-3 z 12.01.2027 (i jeszcze 2) VAT');
  });
});
