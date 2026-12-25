import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FinanceCardProps } from '@/components/dashboard/finora/chart-finance';
import type { StatisticsImpressionCardProps } from '@/components/dashboard/finora/statistics-impression-card';
import { czytajZakupyZZagranicy, rozpoznajZakupZZagranicy } from '@/lib/expenses/zakup-z-zagranicy';
import type { PageContext } from '@/lib/supabase/page-context';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-122: miesiąc, za który strona VAT odmawia kwot przez samochód z innego kraju UE albo zakup
 * od firmy z zagranicy, nie ma kwoty VAT także na Pulpicie.
 * Prawdziwe: sloty, odczyty i `czytajVat`. Atrapa: baza w pamięci, która wykonuje `is` i `or`, a nieznany warunek rzuca.
 */
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient: klientBiura } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => klientBiura({}) };
});
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ prefetch: () => {}, push: () => {}, refresh: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const sloty = await import('@/components/dashboard/finora/sloty');
const { PulpitCardError } = await import('@/components/dashboard/pulpit/card-states');
const { VatSummarySlotCard } = await import('@/components/przeplywy/przeplywy-grid');
const { czytajVat } = await import('@/lib/ksiegowosc/vat-dane');

const T = 'firma-a';
const STYCZEN = '2027-01-15T10:00:00.000Z';
const KWIECIEN = '2027-04-15T10:00:00.000Z';

let tables: MemoryTables;
let zBiurem: boolean;
/** Tabela, której odczyt pada. */
let awaria: string | null;
let odczyty: string[];

function faktura(numer: string, dzien: string, net: number): void {
  const vat = net * 0.23;
  tables.invoices!.push({
    id: numer, tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', invoice_kind: 'regular', invoice_type: 'VAT',
    origin: 'faktway', internal_number: numer, ksef_number: null, currency: 'PLN', issue_date: dzien, sale_date: dzien, advance_invoice_ids: null,
    buyer_nip: '5252241585', buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: {}, is_b2c: false,
    net_total: net, vat_total: vat, gross_total: net + vat, fa3_data: null,
  });
  tables.invoice_line_items!.push({
    id: `p-${numer}`, invoice_id: numer, tenant_id: T, ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1,
    unit_price_net: net, net_amount: net, vat_rate: '23', vat_amount: vat,
  });
}
const koszt = (id: string, dzien: string, pola: Row = {}): void => void tables.expenses!.push({
  id, tenant_id: T, source: 'manual', ksef_invoice_id: null, issue_date: dzien, document_number: id, document_type: 'invoice',
  seller_name: 'Dostawca', seller_nip: null, net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23, vat_rate: '23',
  kpir_column: 'col_13', category_label: 'Usługi obce', is_deductible: true, is_reviewed: true, ocr_extracted_data: null, ...pola,
});
/** Zdjęcie faktury za samochód z Niemiec, jak zapisuje je process-ocr, i sprawa z wyzwalacza (00258). */
function samochod(dzien: string, stan: string, fakty: Row | null = null, odczyt: Row = { seller_country: 'DE', vehicle_purchase: true }): void {
  koszt('RE-18', dzien, { source: 'ocr_photo', net_amount: 40_000, vat_amount: 0, gross_amount: 40_000, vat_deductible_amount: 0, vat_rate: null, ocr_extracted_data: odczyt });
  tables.pojazdy_z_ue!.push({ id: 's1', tenant_id: T, expense_id: 'RE-18', stan, fakty });
}
/** Reklamy z Irlandii bez VAT na dokumencie. */
const reklamy = (dzien: string, odczyt: Row = {}): void =>
  koszt('IE-77', dzien, { source: 'ocr_photo', vat_amount: 0, vat_deductible_amount: 0, vat_rate: 'np', ocr_extracted_data: { seller_country: 'IE', ...odczyt } });

function klient() {
  const baza = memoryClient(tables);
  return {
    from: (t: string) => {
      odczyty.push(t);
      const q = baza.from(t);
      if (t === awaria) Object.assign(q, { maybeSingle: () => q, then: (ok: (w: unknown) => unknown) => Promise.resolve({ data: null, count: null, error: { message: 'timeout' } }).then(ok) });
      return q;
    },
    rpc: async (nazwa: string) => {
      if (nazwa !== 'pojazd_z_ue_zamyka_biuro') throw new Error(nazwa);
      return { data: zBiurem, error: null };
    },
  } as unknown as PageContext['supabase'];
}

async function karta<P>(slot: Promise<unknown>): Promise<ReactElement<P>> {
  const el = ((await slot) as ReactElement<{ children: ReactElement<P> }>).props.children;
  expect(el.type).not.toBe(PulpitCardError);
  return el;
}
const props = (nowIso: string) => ({ supabase: klient(), tenantId: T, nowIso, tryb: 'prawdziwe' as const, kosztyKsefOd: null });
const kartaVat = (nowIso = STYCZEN) => karta<StatisticsImpressionCardProps>(sloty.VatSlot(props(nowIso)));
const finanse = (nowIso = STYCZEN) => karta<FinanceCardProps>(sloty.FinanseSlot(props(nowIso)));

/** 12 miesięcy karty, od najstarszego. */
function okno(nowIso: string): string[] {
  const [rok, miesiac] = nowIso.split('-').map(Number) as [number, number];
  return Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(rok, miesiac - 12 + i, 1)).toISOString().slice(0, 7));
}
async function vatKarty(nowIso = STYCZEN): Promise<Record<string, number | null>> {
  const { points } = (await kartaVat(nowIso)).props;
  return Object.fromEntries(okno(nowIso).map((key, i) => [key, points[i]!.value]));
}
const bezKwoty = async (nowIso = STYCZEN) => Object.entries(await vatKarty(nowIso)).filter(([, v]) => v === null).map(([key]) => key);
async function odmowyStronyVat(nowIso = STYCZEN): Promise<string[]> {
  const out: string[] = [];
  for (const key of okno(nowIso)) if (!(await czytajVat(klient() as never, T, key, 0)).ok) out.push(key);
  return out;
}

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  zBiurem = false;
  awaria = null;
  odczyty = [];
  tables = {
    tenants: [{ id: T, nip: '1234567890', name: 'Firma testowa', vat_exemption_basis: null, business_started_on: '2020-01-01' }],
    invoices: [], invoice_line_items: [], expenses: [], pojazdy_z_ue: [], zakupy_z_zagranicy: [],
  };
  faktura('FV/10', '2026-10-10', 500);
  faktura('FV/11', '2026-11-10', 1_000);
  faktura('FV/12', '2026-12-10', 10_000);
  faktura('FV/01', '2027-01-10', 2_000);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ODBIOR_WRZESIEN = { seller_country: null, currency: 'EUR', gross_amount: 9_000, fx: { currency: 'EUR', mid: 4.4 }, service_date: '2026-09-30' };
const ZDANIE =
  'Nie pokazujemy VAT należnego za listopad 2026 i grudzień 2026, bo VAT od zakupu z zagranicy (koszt RE-18) nalicza kupujący, a FaktWay go nie liczy.';

describe('samochód z Niemiec z fakturą z 10.12.2026', () => {
  it('listopad i grudzień bez kwoty na obu kartach i ze zdaniem, październik i styczeń z kwotą; przychód, koszty i zysk bez zmian', async () => {
    const przed = (await finanse()).props;
    expect((await vatKarty())['2026-12']).toBe(2_300);
    samochod('2026-12-10', 'czeka');

    const vat = await vatKarty();
    expect([vat['2026-10'], vat['2026-11'], vat['2026-12'], vat['2027-01']]).toEqual([115, null, null, 460]);
    const po = (await finanse()).props;
    expect(po.months.slice(-4).map((m) => m.vatDue)).toEqual([115, null, null, 460]);
    const bezVat = (m: FinanceCardProps['months'][number]) => [m.month, m.revenue, m.costsAmount, m.result];
    expect(po.months.map(bezVat)).toEqual(przed.months.map(bezVat));
    expect(po.report).toEqual(przed.report);

    for (const el of [await kartaVat(), await finanse()]) expect(renderToStaticMarkup(el)).toContain(`${ZDANIE} Rozlicza go księgowa.`);
    zBiurem = true;
    for (const el of [await kartaVat(), await finanse()]) expect(renderToStaticMarkup(el)).toContain(`${ZDANIE} Rozlicza go biuro rachunkowe.`);
  });

  it('dzień odbioru z odczytu w innym miesiącu: jedno zdanie o samochodzie, bez odsyłania do pola, którego przy nim nie ma', async () => {
    samochod('2026-12-10', 'czeka', null, ODBIOR_WRZESIEN);
    expect((await kartaVat()).props.note).toBe(ZDANIE.replace('listopad 2026 i grudzień 2026', '4 miesiące (od: wrzesień 2026, do: grudzień 2026)') + ' Rozlicza go księgowa.');
  });

  it('nieudany odczyt zwolnienia z VAT: obie karty to karta błędu, a „Przychód netto” działa', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    awaria = 'tenants';
    const typ = async (slot: Promise<unknown>) => ((await slot) as ReactElement<{ children: ReactElement }>).props.children.type;
    expect(await typ(sloty.FinanseSlot(props(STYCZEN)))).toBe(PulpitCardError);
    expect(await typ(sloty.VatSlot(props(STYCZEN)))).toBe(PulpitCardError);
    expect(await typ(sloty.PrzychodSlot(props(STYCZEN)))).not.toBe(PulpitCardError);
  });

  it('faktura bez ustalonego miesiąca obok samochodu: oba zdania, każde ze swoim miesiącem', async () => {
    samochod('2026-12-10', 'czeka');
    faktura('FV/KASOWA', '2026-09-10', 100);
    tables.invoices!.at(-1)!.fa3_data = { annotations: { cashMethod: 1 } };
    const { note } = (await kartaVat()).props;
    expect(note).toContain('za wrzesień 2026, bo miesiąc VAT faktury FV/KASOWA trzeba ustalić z księgową.');
    expect(note).toContain(ZDANIE);
    expect(await bezKwoty()).toEqual(['2026-09', '2026-11', '2026-12']);
  });

  it('bieżący miesiąc: „Brak kwoty” zamiast 460 zł, bez zmiany procentowej, a „Podsumowanie podatku VAT” bez kwot i ze zdaniem', async () => {
    samochod('2027-01-12', 'czeka');
    expect((await kartaVat()).props).toMatchObject({ value: 'Brak kwoty', side: null });
    const el = (await VatSummarySlotCard({ supabase: klient(), tenantId: T, nowIso: STYCZEN })) as ReactElement<{ totalVat: number | null; vatNote?: string }>;
    expect(el.props.totalVat).toBeNull();
    expect(el.props.vatNote).toContain('za styczeń 2027, bo VAT od zakupu z zagranicy (koszt RE-18) nalicza kupujący');
  });
});

it('fakty „odbiór 10.01.2027, faktura 20.03.2027”: styczeń, luty i marzec bez kwoty, na stronie VAT i na Pulpicie', async () => {
  samochod('2027-03-20', 'zalatwione', { odbior: '2027-01-10', faktura: '2027-03-20' });
  expect(await bezKwoty(KWIECIEN)).toEqual(['2027-01', '2027-02', '2027-03']);
  expect(await odmowyStronyVat(KWIECIEN)).toEqual(['2027-01', '2027-02', '2027-03']);
});

describe('miesiące bez kwoty na Pulpicie to te, w których odmawia strona VAT', () => {
  const FAKTY = { odbior: '2026-10-02', faktura: '2026-12-10' };
  it.each<[string, () => void, string[]]>([
    ['samochód czeka', () => samochod('2026-12-10', 'czeka'), ['2026-11', '2026-12']],
    ['samochód załatwiony', () => samochod('2026-12-10', 'zalatwione'), ['2026-11', '2026-12']],
    ['samochód czeka, z faktami', () => samochod('2026-12-10', 'czeka', FAKTY), ['2026-10', '2026-11', '2026-12']],
    ['samochód załatwiony, z faktami', () => samochod('2026-12-10', 'zalatwione', FAKTY), ['2026-10', '2026-11', '2026-12']],
    ['samochód oznaczony ręcznie, bez kraju w odczycie', () => { samochod('2026-12-10', 'czeka', null, {}); tables.expenses![0]!.vat_amount = 500; }, ['2026-11', '2026-12']],
    ['samochód bez kraju, z dniem odbioru w odczycie', () => samochod('2026-12-10', 'czeka', null, ODBIOR_WRZESIEN), ['2026-09', '2026-10', '2026-11', '2026-12']],
    ['samochód z fakturą z następnego miesiąca', () => samochod('2027-02-03', 'czeka'), ['2027-01']],
    ['samochód sprzed okna karty', () => samochod('2026-01-20', 'czeka'), []],
    ['koszt oznaczony jako zwykły', () => { samochod('2026-12-10', 'zwykly', null, {}); tables.expenses![0]!.vat_amount = 500; }, []],
    ['reklamy z Irlandii', () => reklamy('2026-12-12'), ['2026-12']],
    ['reklamy z dniem usługi z innego miesiąca', () => reklamy('2026-12-12', { service_date: '2026-09-30' }), ['2026-09', '2026-10', '2026-12']],
    ['reklamy wystawione na początku okna z dniem usługi na końcu', () => reklamy('2026-03-12', { service_date: '2026-12-05' }), ['2026-03', '2026-12']],
    ['reklamy sprzed okna z dniem usługi w oknie', () => reklamy('2026-01-12', { service_date: '2026-02-03' }), ['2026-02']],
    ['dzień usługi wpisany przy koszcie sprzed okna', () => {
      reklamy('2026-01-12');
      tables.zakupy_z_zagranicy!.push({ id: 'z1', tenant_id: T, expense_id: 'IE-77', odpowiedz: 'tak', dzien_uslugi: '2026-03-04' });
    }, ['2026-03']],
    ['odpowiedź „sprzedawca z Polski”', () => {
      reklamy('2026-12-12');
      tables.zakupy_z_zagranicy!.push({ id: 'z1', tenant_id: T, expense_id: 'IE-77', odpowiedz: 'nie', dzien_uslugi: null });
    }, []],
    ['koszt bez kraju sprzedawcy', () => reklamy('2026-12-12', { seller_country: null }), ['2026-12']],
    ...['ksef_inbox', 'import', 'ocr_photo'].map((source): [string, () => void, string[]] => [`koszt z KSeF od sprzedawcy spoza Polski, źródło ${source}`, () => {
      reklamy('2026-12-12');
      Object.assign(tables.expenses![0]!, { source, ksef_invoice_id: 'zakup-1' });
      tables.invoices!.push({ ...tables.invoices![0]!, id: 'zakup-1', direction: 'incoming', origin: 'ksef_inbox', issue_date: '2026-12-12', sale_date: '2026-12-12' });
    }, []]),
    ['samochód innej firmy', () => { samochod('2026-12-10', 'czeka'); for (const t of ['expenses', 'pojazdy_z_ue']) tables[t]![0]!.tenant_id = 'firma-b'; }, []],
  ])('%s', async (_nazwa, dodaj, miesiace) => {
    dodaj();
    expect(await bezKwoty()).toEqual(miesiace);
    expect(await odmowyStronyVat()).toEqual(miesiace);
  });
});

it('koszt bez kraju sprzedawcy: zdanie mówi, czego nie widać i gdzie się to wybiera, a w firmie z biurem, kto to wyjaśnia', async () => {
  reklamy('2026-12-12', { seller_country: null });
  const poczatek = 'za grudzień 2026, bo przy koszcie IE-77 nie widać, czy sprzedawca jest spoza Polski, a wtedy VAT nalicza kupujący.';
  expect((await kartaVat()).props.note).toContain(`${poczatek} Odpowiedź wybiera się przy tym koszcie, w polu „Sprzedawca spoza Polski”.`);
  zBiurem = true;
  expect((await kartaVat()).props.note).toContain(`${poczatek} Wyjaśnia to biuro rachunkowe.`);
});

describe('nieudany odczyt', () => {
  it.each(['pojazdy_z_ue', 'zakupy_z_zagranicy'])('%s: Pulpit nie ma żadnej kwoty VAT i mówi dlaczego', async (tabela) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    awaria = tabela;
    const el = await kartaVat();
    expect(el.props.points.map((p) => p.value)).toEqual(Array(12).fill(null));
    expect(el.props).toMatchObject({ value: 'Brak kwoty', note: expect.stringContaining('nie udało się sprawdzić zakupów z zagranicy') });
    const { months, vatNote } = (await finanse()).props;
    expect(months.map((m) => m.vatDue)).toEqual(Array(7).fill(null));
    expect(months.at(-1)!.revenue).toBe(2_000);
    expect(vatNote).toBe(el.props.note);
  });
});

it('firma zwolniona z VAT: obie karty jak bez samochodu i bez pytania o zakupy z zagranicy', async () => {
  tables.tenants![0]!.vat_exemption_basis = 'art. 113 ust. 1 ustawy o VAT';
  const karty = async () => [renderToStaticMarkup(await kartaVat()), (await finanse()).props.months.map((m) => m.vatDue), (await finanse()).props.vatNote];
  const przed = await karty();
  expect(przed[0]).toContain('Limit VAT');
  samochod('2026-12-10', 'czeka');
  odczyty = [];
  expect(await karty()).toEqual(przed);
  expect(odczyty).not.toContain('zakupy_z_zagranicy');
});

it.each([['samochód', null], ['nieudany odczyt listy', 'zakupy_z_zagranicy']])('firma zwolniona z VAT, %s: „Podsumowanie podatku VAT” ma te same kwoty miesiąca i nie ma zdania', async (_nazwa, tabela) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tables.tenants![0]!.vat_exemption_basis = 'art. 113 ust. 1 ustawy o VAT';
  samochod('2027-01-12', 'czeka');
  awaria = tabela;
  const el = (await VatSummarySlotCard({ supabase: klient(), tenantId: T, nowIso: STYCZEN })) as ReactElement<Record<string, unknown>>;
  expect(el.props).toMatchObject({ totalNet: 2_000, totalVat: 460, totalGross: 2_460, vatNote: undefined });
  expect(odczyty).not.toContain('zakupy_z_zagranicy');
});

it('miesiąc między datą wystawienia a dniem usługi: zapytanie przepuszcza koszt, a odczyt go odrzuca', async () => {
  reklamy('2026-03-12', { service_date: '2026-12-05' });
  const numery = async (od: string, doDnia: string) => (await czytajZakupyZZagranicy(klient(), T, od, doDnia)).map((z) => z.dokument);
  expect(await numery('2026-06-01', '2026-06-30')).toEqual([]);
  for (const m of ['2026-03', '2026-12']) expect(await numery(`${m}-01`, `${m}-31`)).toEqual(['IE-77']);
});

it('koszt z KSeF nigdy nie jest zakupem z zagranicy, więc filtr zapytania niczego nie gubi', () => {
  const pola = { seller_nip: null, vat_amount: 0, vat_rate: 'np', ocr_extracted_data: { seller_country: 'IE' }, zapis: { odpowiedz: 'tak' as const, dzienUslugi: null } };
  for (const source of ['ksef_inbox', 'import', 'ocr_photo', 'manual', null]) {
    expect(rozpoznajZakupZZagranicy({ ...pola, source, ksef_invoice_id: 'zakup-1' })).toBeNull();
  }
  expect(rozpoznajZakupZZagranicy({ ...pola, source: 'ocr_photo', ksef_invoice_id: null })).toBe('zakup');
});
