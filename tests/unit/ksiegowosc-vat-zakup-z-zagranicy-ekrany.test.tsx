// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemoryTables } from './helpers/baza-w-pamieci';

/**
 * Z-101: strona VAT, telefon, „Ten miesiąc”, plik z modułu i kolejka eksportu podają ten sam powód,
 * gdy w miesiącu jest zakup bez VAT od firmy z zagranicy. Prawdziwe strony, trasa telefonu, `czytajVat`,
 * `czytajTenMiesiac` i runner eksportu; atrapy jak w ksiegowosc-vat-miesiac-sprzedazy.test.tsx.
 */
const T = 'firma-a';
const m = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, zBiurem: false, wysylka: false, wyslij: vi.fn(), rola: vi.fn() }));

async function klient() {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return Object.assign(memoryClient(m.tables as MemoryTables), { rpc: async () => ({ data: m.zBiurem, error: null }) });
}

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => Object.assign(memoryClient(m.tables as MemoryTables), { rpc: async () => ({ data: m.zBiurem, error: null }) }) };
});
vi.mock('@/lib/exports/suspended-formats', async (orig) => ({
  ...(await orig<typeof import('@/lib/exports/suspended-formats')>()),
  isExportFormatSuspended: () => false,
}));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({ tenantId: 'firma-a', role: 'owner', user: { id: 'u-1', email: 'jan@example.test' }, supabase: await klient() }),
}));
vi.mock('@/lib/format/warsaw-date', async (orig) => ({ ...(await orig<typeof import('@/lib/format/warsaw-date')>()), todayInWarsaw: () => '2027-03-10' }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()),
  czyKsiegowoscWlaczona: async (_c: unknown, _t: string, obszar: string) => ({ wlaczony: obszar !== 'wysylka_jpk' || m.wysylka }),
}));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<typeof import('@/lib/supabase/auth-context')>()), requireOrgRole: m.rola }));
// Sama bramka MF; akcja wysyłki, plik i odczyt miesiąca są prawdziwe.
vi.mock('@/lib/ksiegowosc/wysylka-jpk/wyslij', () => ({ wyslijJpk: m.wyslij }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/biuro/widok-kwot')>();
  return { ...prawdziwe, firmaMaBiuro: async () => m.zBiurem, brakVatOdBiura: async () => (m.zBiurem ? prawdziwe.VAT_POLICZY_BIURO : null) };
});
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => null }));
vi.mock('@/components/ksiegowosc/vat-akcje', () => ({
  NadwyzkaPoprzednia: () => null, JpkV7mPobierz: () => <i>plik do pobrania</i>, JpkV7mWyslij: () => null, SprawdzStatus: () => null, PobierzUpo: () => null,
}));
vi.mock('@/components/ksiegowosc/ten-miesiac-akcje', () => ({ ZatwierdzMiesiac: () => null, ZaplaconeRozliczenie: () => null, ZaplataReczna: () => null }));

const { wyslijJpkV7mAction } = await import('@/app/actions/ksiegowosc-vat');
const { default: VatPage } = await import('@/app/(dashboard)/reports/vat/page');
const { vatForMobile } = await import('@/lib/api/mobile/ksiegowosc-vat');
const { onExportsGenerateExhausted, runExportsGenerate } = await import('@/lib/jobs/runners/exports-generate');
const { czytajTenMiesiac } = await import('@/lib/ksiegowosc/ten-miesiac-dane');
const { pobierzJpkV7m } = await import('@/lib/ksiegowosc/vat-plik');

type Baza = Parameters<typeof czytajTenMiesiac>[0];
const baza = async () => (await klient()) as unknown as Baza;

const POWOD =
  'Zakup od firmy z zagranicy: przy koszcie IE-77 z 12.01.2027 VAT nalicza kupujący, a FaktWay go nie liczy, więc nie ma kwot VAT ani pliku JPK_V7M za ten miesiąc. ' +
  'Rozlicza go księgowa. Pomyłkę w odczycie poprawia się przy tym koszcie na stronie faktway.pl.';

const OSOBA = { imie: 'Jan', nazwisko: 'Testowy', dataUrodzenia: '1980-01-01', email: 'jan@example.test' };

const tekst = (html: string) => new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '';
const stronaVat = async (month = '1') =>
  tekst(renderToStaticMarkup(await VatPage({ searchParams: Promise.resolve({ month, year: '2027', nadwyzka: '0', firma: T }) })));
async function telefon() {
  const caller = { headers: {}, org: { tenantId: T, role: 'owner' }, db: await klient(), user: { id: 'u-1', email: 'jan@example.test' } } as unknown as Parameters<typeof vatForMobile>[0];
  const r = await vatForMobile(caller, new Request('https://app.example.test/api/mobile/v1/ksiegowosc/vat?miesiac=2027-01&nadwyzka=0'));
  return (await r.json()) as { kwoty: unknown; komunikat: string | null };
}
async function brakTenMiesiac() {
  const d = await czytajTenMiesiac(await baza(), T, '2027-01', { nadwyzkaVat: 0 });
  // Miesiąc bez podpisanych parametrów kończy się na samych brakach; powód VAT stoi wtedy na tej samej liście.
  if (!d.ok) return d.braki.join(' ');
  const p = d.pozycje.find((x) => x.rodzaj === 'vat');
  return p && !p.ok ? p.brak : null;
}

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  vi.stubEnv('JPK_MF_ENV', '');
  m.zBiurem = false;
  m.wysylka = false;
  m.wyslij.mockReset().mockResolvedValue({ numer: 'mf-1', duplikat: false });
  m.tables = {
    tenants: [{ id: T, nip: '1234567890', name: 'Firma testowa', address_json: null, vat_exemption_basis: null, tax_office_code: '1433' }],
    tax_profiles: [{
      id: 'p1', tenant_id: T, valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'preferencyjny', zus_od: '2026-01-01',
      chorobowe: true, nrs_zus: null, najem: false,
    }],
    expenses: [{
      id: 'reklamy', tenant_id: T, source: 'ocr_photo', ksef_invoice_id: null, issue_date: '2027-01-12', document_number: 'IE-77', document_type: 'invoice',
      seller_name: 'Ads Ireland Ltd', seller_nip: null, seller_address: null, net_amount: 850, vat_amount: 0, gross_amount: 850, vat_deductible_amount: 0, vat_rate: 'np',
      kpir_column: 'col_13', category_label: 'Marketing', is_deductible: true, is_reviewed: true,
      ocr_extracted_data: { currency: 'EUR', gross_amount: 200, seller_country: 'IE', fx: { currency: 'EUR', mid: 4.25 } },
    }],
    pojazdy_z_ue: [],
    zakupy_z_zagranicy: [],
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('zakup od firmy z zagranicy: ten sam powód wszędzie', () => {
  it('strona VAT: powód zamiast kwot i pliku, a luty bez takiego zakupu ma kwoty', async () => {
    const styczen = await stronaVat();
    expect(styczen).toContain(POWOD);
    expect(styczen).not.toContain('plik do pobrania');
    expect(await stronaVat('2')).toContain('plik do pobrania');
  });

  it('telefon, „Ten miesiąc” i plik z modułu', async () => {
    expect(await telefon()).toMatchObject({ kwoty: null, komunikat: POWOD });
    expect(await brakTenMiesiac()).toContain(POWOD);
    expect(
      await pobierzJpkV7m(
        { client: await baza(), tenantId: T, userId: 'u-1' },
        { miesiac: '2027-01', nadwyzka: 0, ...OSOBA },
      ),
    ).toEqual({ success: false, error: POWOD });
  });

  it('wysyłka do MF: nie startuje i niczego nie zapisuje, także przy ponowieniu', async () => {
    vi.stubEnv('JPK_MF_ENV', 'test');
    m.wysylka = true;
    m.tables.jpk_submissions = [];
    m.rola.mockResolvedValue({ supabase: await klient(), tenantId: T, user: { id: 'u-1' }, role: 'owner' });
    const wyslij = () => wyslijJpkV7mAction({ miesiac: '2027-01', nadwyzka: 0, ...OSOBA, kwotaGr: 100 }, T);
    for (let i = 0; i < 2; i += 1) expect(await wyslij()).toEqual({ success: false, error: POWOD });
    expect(m.wyslij).not.toHaveBeenCalled();
    expect(m.tables.jpk_submissions).toEqual([]);
    // Ten sam miesiąc bez zakupu z zagranicy dochodzi do bramki MF, więc odmowa wyżej nie wynika z atrap.
    m.tables.expenses = [];
    await wyslij();
    expect(m.wyslij).toHaveBeenCalledTimes(1);
  });

  it('plik JPK_V7M bez dokumentu z VAT innego kraju: ani wiersza, ani netta (P_42), ani podatku (P_43)', async () => {
    const reklamy = m.tables.expenses![0]!;
    const hotel = { ...reklamy, id: 'hotel', document_number: 'DE-HOTEL', net_amount: 420, vat_amount: 80, gross_amount: 500, vat_deductible_amount: 80, vat_rate: '23', ocr_extracted_data: { currency: 'PLN', seller_country: 'DE', vat_amount: 80 } };
    const krajowy = { ...hotel, id: 'krajowy', document_number: 'PL-1', seller_nip: '5260001246', net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23, ocr_extracted_data: null };
    m.tables.expenses = [hotel, krajowy];
    m.tables.zakupy_z_zagranicy = [{ id: 'o1', expense_id: 'hotel', tenant_id: T, odpowiedz: 'obcy_vat', dzien_uslugi: null }];
    const plik = await pobierzJpkV7m({ client: await baza(), tenantId: T, userId: 'u-1' }, { miesiac: '2027-01', nadwyzka: 0, ...OSOBA });
    if (!plik.success) throw new Error(plik.error);
    expect(plik.xml).toContain('PL-1');
    expect(plik.xml).not.toContain('DE-HOTEL');
    expect([/<P_42>(.*?)</.exec(plik.xml)?.[1], /<P_43>(.*?)</.exec(plik.xml)?.[1]]).toEqual(['100', '23']);
  });

  it('kolejka eksportu: odmowa bez ponawiania, z tym samym powodem', async () => {
    m.tables.memberships = [{ id: 'm1', user_id: 'u-1', organization_id: T, tenant_id: T, role: 'owner', status: 'active' }];
    m.tables.export_jobs = [{
      id: 'job-1', tenant_id: T, format: 'jpk_v7m', period_start: '2027-01-01', period_end: '2027-01-31', include_issued: true, include_received: true, include_corrections: true, status: 'pending',
    }];
    await expect(
      runExportsGenerate({ exportJobId: 'job-1' }, {
        attempt: 0,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        step: { run: async (_nazwa, krok) => krok(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
      }),
    ).rejects.toMatchObject({ name: 'NonRetriableError', message: POWOD });
    // Historia eksportu pokazuje ten powód, a nie ogólne „nie udało się”.
    await onExportsGenerateExhausted(new Error(POWOD), { exportJobId: 'job-1' });
    expect(m.tables.export_jobs[0]).toMatchObject({ status: 'failed', error_message: POWOD });
  });

  it('firma zwolniona: strona i telefon mówią o osobnej deklaracji tylko w miesiącu z takim zakupem', async () => {
    m.tables.tenants![0]!.vat_exemption_basis = 'Art. 113 ust. 1 ustawy o VAT';
    expect(await stronaVat()).toContain('VAT-8 albo VAT-9M');
    expect((await telefon()).komunikat).toContain('VAT-8 albo VAT-9M');
    const luty = await stronaVat('2');
    expect(luty).toContain('nie składa JPK_V7M');
    expect(luty).not.toContain('VAT-9M');
  });

  it('firma z biurem: bez pytania i bez odsyłania do pola, a „Ten miesiąc” zostaje przy zasadzie biura', async () => {
    m.zBiurem = true;
    (m.tables.expenses![0]!.ocr_extracted_data as Record<string, unknown>).seller_country = undefined;
    const strona = await stronaVat();
    expect(strona).toContain('Dane sprzedawcy przy koszcie poprawia pracownik biura.');
    expect(strona).not.toContain('Odpowiedź wybiera się');
    expect(await brakTenMiesiac()).toContain('VAT policzy biuro');
  });
});
