import type { ReactNode } from 'react';
import { prerenderToNodeStream } from 'react-dom/static';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-166: lista Wydatków otwarta za wybrany miesiąc ma nad sobą kafle tego miesiąca. Prawdziwe: układ sekcji Kosztów,
 * oba sloty, wybór kafla z adresu i sumy z `getCosts`. Atrapy: baza w pamięci, sesja, adres i kafel pobrania z KSeF.
 */

const FIRMA = 'aaaaaaaa-0000-4000-8000-000000000001';
const m = vi.hoisted(() => ({ adres: new URL('https://faktway.test/expenses'), baza: null as unknown }));

vi.mock('next/navigation', () => ({
  usePathname: () => m.adres.pathname,
  useSearchParams: () => m.adres.searchParams,
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ supabase: m.baza, tenantId: FIRMA, user: { id: 'u' } }) }));
vi.mock('@/app/(dashboard)/(koszty)/inbox/_components/inbox-stat-cells', () => ({ InboxLastFetchCell: () => <p>pobranie z KSeF</p> }));

const { default: KosztyLayout } = await import('@/app/(dashboard)/(koszty)/layout');
const { default: KafelWydatkow } = await import('@/app/(dashboard)/(koszty)/@kafelWydatkow/expenses/page');
const { default: KafelVat } = await import('@/app/(dashboard)/(koszty)/@kafelVat/expenses/page');
const { default: BezWydatkow } = await import('@/app/(dashboard)/(koszty)/@kafelWydatkow/default');
const { default: BezVat } = await import('@/app/(dashboard)/(koszty)/@kafelVat/default');
const { miesiacKafli } = await import('@/lib/expenses/month');

const koszt = (id: string, issue_date: string, gross: number, vat: number, pola: Row = {}): Row => ({
  id, tenant_id: FIRMA, source: 'manual', ksef_invoice_id: null, issue_date, seller_nip: '1234567890', seller_name: 'Dostawca', is_deductible: true, is_reviewed: true,
  document_type: 'invoice', net_amount: gross - vat, vat_amount: vat, gross_amount: gross, vat_deductible_amount: vat, ocr_extracted_data: null, kpir_column: 'col_13', ...pola,
});
let tabele: MemoryTables;

const parametry = () => Promise.resolve(Object.fromEntries([...new Set(m.adres.searchParams.keys())].map((k) => {
  const w = m.adres.searchParams.getAll(k);
  return [k, w.length > 1 ? w : w[0]!];
})));

async function html(node: ReactNode): Promise<string> {
  const { prelude } = await prerenderToNodeStream(node);
  let wynik = '';
  for await (const kawalek of prelude) wynik += String(kawalek);
  return wynik;
}
/** Cztery kafle sekcji: „wartość | podpis”, a przy błędzie sam podpis i komunikat. */
async function kafle(adres: string, sloty?: { kafelWydatkow: ReactNode; kafelVat: ReactNode }): Promise<string[]> {
  m.adres = new URL(adres, 'https://faktway.test');
  const zAdresu = m.adres.pathname === '/expenses'
    ? { kafelWydatkow: await KafelWydatkow({ searchParams: parametry() }), kafelVat: await KafelVat({ searchParams: parametry() }) }
    : { kafelWydatkow: BezWydatkow(), kafelVat: BezVat() };
  const strona = await html(await KosztyLayout({ children: <p>tabela</p>, ...(sloty ?? zAdresu) }));
  const karta = strona.slice(0, strona.indexOf('Rodzaje kosztów'));
  const zWartoscia = [...karta.matchAll(/<h4[^>]*>([^<]*)<\/h4><p[^>]*>([^<]*)<\/p>/g)].map(([, w, p]) => `${w} | ${p}`);
  const zBledem = [...karta.matchAll(/role="status"><p[^>]*>([^<]*)<\/p><p[^>]*>([^<]*)<\/p>/g)].map(([, p, k]) => `błąd | ${p} | ${k}`);
  return [...zWartoscia, ...zBledem].map((t) => t.replace(/\u00a0/g, ' '));
}

const GRUDZIEN = ['0 zł | Wydatki w tym miesiącu', '0 zł | VAT do odliczenia', '1 | Do opisania'];
const LISTOPAD = ['861 zł | Wydatki za listopad 2026', '161 zł | VAT do odliczenia za listopad 2026', '1 | Do opisania'];

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tabele = {
    expenses: [koszt('a', '2026-11-05', 615, 115), koszt('b', '2026-11-30', 246, 46, { is_reviewed: false }), koszt('c', '2026-10-31', 999, 99)],
    invoices: [], zakupy_z_zagranicy: [], expense_ksef_copies: [], expense_receipt_matches: [],
  };
  m.baza = memoryClient(tabele);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('kafle nad listą kosztów w grudniu 2026', () => {
  it('lista za listopad: suma i VAT listopada z nazwą miesiąca, a „Do opisania” bez zmian', async () => {
    expect(await kafle('/expenses?miesiac=2026-11')).toEqual(LISTOPAD);
    expect(await kafle('/expenses?miesiac=2026-11&powrot=2026-11')).toEqual(LISTOPAD);
  });

  it.each([
    ['bez miesiąca w adresie', '/expenses'],
    ['„Do opisania”', '/expenses?filter=unreviewed'],
    ['„Do opisania” z powrotem biura', '/expenses?filter=unreviewed&powrot=2026-11'],
    ['„Do opisania” z miesiącem w adresie', '/expenses?filter=unreviewed&miesiac=2026-11'],
    ['„Do zapłaty”', '/expenses?filter=do-zaplaty&miesiac=2026-11'],
    ['skrzynka KSeF', '/inbox'],
    ['miesiąc, którego nie ma', '/expenses?miesiac=2026-13'],
    ['miesiąc podany dwa razy', '/expenses?miesiac=2026-11&miesiac=2026-10'],
  ])('jak dziś: %s', async (_n, adres) => {
    expect(await kafle(adres)).toEqual(GRUDZIEN);
  });

  it('przyszły miesiąc: lista pokazuje bieżący, więc kafel też, z jego nazwą', async () => {
    expect((await kafle('/expenses?miesiac=2027-03'))[0]).toBe('0 zł | Wydatki za grudzień 2026');
  });

  it('po przejściu z listopada do skrzynki KSeF router trzyma stary slot, a widać bieżący miesiąc', async () => {
    m.adres = new URL('https://faktway.test/expenses?miesiac=2026-11');
    const stare = { kafelWydatkow: await KafelWydatkow({ searchParams: parametry() }), kafelVat: await KafelVat({ searchParams: parametry() }) };
    expect(await kafle('/inbox', stare)).toEqual(GRUDZIEN);
  });

  it('nieudany odczyt miesiąca zostawia pozostałe kafle, także przy powrocie do bieżącego', async () => {
    // Koszt z KSeF w euro bez kursu zatrzymuje sumy listopada, ale nie licznik „Do opisania”.
    tabele.invoices = [{ id: 'eur', tenant_id: FIRMA, direction: 'incoming', origin: 'ksef_inbox', ksef_status: 'accepted', ksef_environment: 'test', currency: 'EUR', created_at: '2026-11-01T08:00:00Z' }];
    tabele.expenses!.push(koszt('eur', '2026-11-12', 100, 0, { source: 'ksef_inbox', ksef_invoice_id: 'eur', is_reviewed: false }));
    const zle = await kafle('/expenses?miesiac=2026-11');
    expect(zle.filter((k) => k.startsWith('błąd')).map((k) => k.split(' | ')[1])).toEqual(['Wydatki za listopad 2026', 'VAT do odliczenia za listopad 2026']);
    expect(zle).toContain('2 | Do opisania');
    expect(await kafle('/expenses')).toEqual([...GRUDZIEN.slice(0, 2), '2 | Do opisania']);
  });
});

describe('miesiacKafli', () => {
  it('nie pyta zegara, więc przeglądarka z przestawioną datą wybiera ten sam kafel co serwer', () => {
    vi.setSystemTime(new Date('2020-01-01T00:00:00Z'));
    expect(miesiacKafli({ miesiac: '2026-11' })).toBe('2026-11');
  });
});
