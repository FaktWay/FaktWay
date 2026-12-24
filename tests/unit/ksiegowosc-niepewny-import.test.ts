import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { zWiersza } from '@/lib/ksiegowosc/profil';
import { wierszeOkresu } from '@/lib/ksiegowosc/ewidencja';
import { czytajEwidencje, czytajFakturyRoku } from '@/lib/ksiegowosc/ewidencja-dane';
import { generujJpkEwp } from '@/lib/ksiegowosc/jpk-ewp';
import { validateJpkEwp, validateJpkPkpir } from '@/lib/ksiegowosc/jpk-ewp-walidator';
import { generujJpkPkpir } from '@/lib/ksiegowosc/jpk-pkpir';
import { wierszeKpirOkresu, zbudujKpir } from '@/lib/ksiegowosc/kpir';

/**
 * F11-C4: ewidencja i KPiR liczyły faktury z importu KSeF, którym JPK odmawia,
 * bo ich danych FaktWay nie zna pewnie:
 *  - import sprzed odczytu daty sprzedaży i adnotacji z pliku KSeF (C5b): data
 *    sprzedaży nieznana, więc przychód mógł wejść w zły miesiąc;
 *  - pozycje z różnymi datami sprzedaży albo nieczytelna data (`saleDates.unclear`);
 *  - sumy faktury nieznane (`lineAmountTotalsUnknown`): netto 0 i faktura
 *    znikała po cichu.
 * Teraz każda taka faktura to brak z numerem i wyjściem (jak FP), a miesiąc
 * nie ma sum. Ścieżka: `czytajEwidencje` na atrapie bazy; KPiR z tych samych
 * faktur przez `zbudujKpir`.
 */

type Wiersz = Record<string, unknown>;

function atrapa(faktury: Wiersz[], wersje: Wiersz[]): SupabaseClient {
  const from = (tabela: string) => {
    const stan = { head: false };
    const wynik = () => {
      if (tabela === 'invoices' && stan.head) return { count: 0, error: null };
      if (tabela === 'invoices') return { data: faktury, count: faktury.length, error: null };
      if (tabela === 'invoice_line_items') return { data: [], count: 0, error: null };
      if (tabela === 'tax_profiles') return { data: wersje, error: null };
      if (tabela === 'ledger_manual_entries') return { data: [], count: 0, error: null };
      throw new Error(`nieoczekiwana tabela ${tabela}`);
    };
    const lancuch: Record<string, unknown> = new Proxy(
      {},
      {
        get(_, prop) {
          if (prop === 'then') return (ok: (v: unknown) => unknown, nie: (e: unknown) => unknown) => Promise.resolve().then(wynik).then(ok, nie);
          return (...args: unknown[]) => {
            if (prop === 'select' && (args[1] as { head?: boolean } | undefined)?.head) stan.head = true;
            return lancuch;
          };
        },
      },
    );
    return lancuch;
  };
  return { from } as unknown as SupabaseClient;
}

const PROFIL_RYCZALT = { id: 'p1', valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: null };

function faktura(id: string, numer: string, z: Wiersz = {}): Wiersz {
  return {
    id,
    internal_number: numer,
    issue_date: '2026-09-03',
    sale_date: '2026-09-03',
    net_total: 1000,
    invoice_kind: 'regular',
    invoice_type: 'VAT',
    advance_invoice_ids: null,
    currency: 'PLN',
    ksef_number: '1234567890-20260903-0A1B2C-3D4E5F-6A',
    buyer_data: { nip: '1234567890', name: 'Nabywca Testowy' },
    fp: null,
    origin: 'ksef_import',
    import_adnotacje: { splitPayment: false },
    import_daty_niejasne: null,
    import_sumy_nieznane: null,
    ...z,
  };
}

const PRZED_ODCZYTEM = faktura('f1', 'FA/1/09/2026', { import_adnotacje: null });
const ROZNE_DATY = faktura('f2', 'FA/2/09/2026', { import_daty_niejasne: 'true' });
const BEZ_SUM = faktura('f3', 'FA/3/09/2026', { import_sumy_nieznane: 'true', net_total: 0 });
const PEWNA = faktura('f4', 'FA/4/09/2026');
const Z_FAKTWAY = faktura('f5', 'FV/5/09/2026', { origin: 'app', import_adnotacje: null });

describe('F11-C4: faktury z importu, których danych FaktWay nie zna pewnie', () => {
  it.each([
    [PRZED_ODCZYTEM, 'FA/1/09/2026'],
    [ROZNE_DATY, 'FA/2/09/2026'],
    [BEZ_SUM, 'FA/3/09/2026'],
  ])('ewidencja: brak z numerem zamiast wiersza (%#)', async (f, numer) => {
    const wynik = await czytajEwidencje(atrapa([f, PEWNA], [PROFIL_RYCZALT]), 'firma-1', 2026, { kurs: vi.fn() });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    const braki = wynik.ewidencja.braki.filter((b) => b.dokument === numer);
    expect(braki).toHaveLength(1);
    expect(braki[0]?.komunikat).toContain(numer);
    expect(wynik.ewidencja.wiersze.map((w) => w.dowod)).not.toContain(numer);
  });

  it('straże: pewna faktura z importu i faktura z FaktWay bez adnotacji importu wchodzą do ewidencji', async () => {
    const wynik = await czytajEwidencje(atrapa([PEWNA, Z_FAKTWAY], [PROFIL_RYCZALT]), 'firma-1', 2026, { kurs: vi.fn() });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.ewidencja.braki).toEqual([]);
    expect(wynik.ewidencja.wiersze.map((w) => w.dowod).sort()).toEqual(['FA/4/09/2026', 'FV/5/09/2026']);
  });

  it('KPiR z tych samych faktur: braki dla trzech niepewnych, wiersz dla pewnej', async () => {
    const odczyt = await czytajFakturyRoku(atrapa([PRZED_ODCZYTEM, ROZNE_DATY, BEZ_SUM, PEWNA], [PROFIL_RYCZALT]), 'firma-1', 2026, { kurs: vi.fn() });
    if (!odczyt.ok) throw new Error(odczyt.komunikat);
    const wersje = [zWiersza({ ...PROFIL_RYCZALT, id: 'p2', forma: 'skala', stawka_domyslna: null } as unknown as Parameters<typeof zWiersza>[0])];
    const kpir = zbudujKpir({ rok: 2026, faktury: odczyt.faktury, koszty: [], wpisy: [], wersje, kursy: odczyt.kursy });
    expect(kpir.braki.map((b) => b.dokument).sort()).toEqual(['FA/1/09/2026', 'FA/2/09/2026', 'FA/3/09/2026']);
    expect(kpir.wiersze.map((w) => w.dowod)).toEqual(['FA/4/09/2026']);
  });
});

/**
 * Z-084: po uzupełnieniu adnotacji faktura z dawnym zapisem numeru („FV&#47;1”) nie jest już
 * brakiem, więc wchodzi do ewidencji i plików. Ma tam numer z faktury, a nie zapis z bazy.
 */
describe('Z-084: dawny zapis numeru z importu w JPK_EWP i JPK_PKPIR', () => {
  const OKRES = { od: '2026-01-01', do: '2026-12-31' };
  const DANE_PLIKU = {
    ...OKRES, celZlozenia: 1 as const, kodUrzedu: '1433',
    podatnik: { nip: '1234567890', imie: 'Jan', nazwisko: 'Testowy', dataUrodzenia: '1980-01-01' },
  };
  async function pliki(f: Wiersz) {
    const ryczalt = await czytajEwidencje(atrapa([f], [PROFIL_RYCZALT]), 'firma-1', 2026, { kurs: vi.fn() });
    if (!ryczalt.ok) throw new Error(ryczalt.komunikat);
    const ewp = generujJpkEwp({ ...DANE_PLIKU, wiersze: wierszeOkresu(ryczalt.ewidencja, OKRES.od, OKRES.do) });
    const odczyt = await czytajFakturyRoku(atrapa([f], [PROFIL_RYCZALT]), 'firma-1', 2026, { kurs: vi.fn() });
    if (!odczyt.ok) throw new Error(odczyt.komunikat);
    const wersje = [zWiersza({ ...PROFIL_RYCZALT, id: 'p2', forma: 'skala', stawka_domyslna: null } as unknown as Parameters<typeof zWiersza>[0])];
    const kpir = zbudujKpir({ rok: 2026, faktury: odczyt.faktury, koszty: [], wpisy: [], wersje, kursy: odczyt.kursy });
    const pkpir = generujJpkPkpir({ ...DANE_PLIKU, wiersze: wierszeKpirOkresu(kpir, OKRES.od, OKRES.do) });
    expect((await validateJpkEwp(ewp)).errors).toEqual([]);
    expect((await validateJpkPkpir(pkpir)).errors).toEqual([]);
    return { ewp, pkpir };
  }

  it.each(['FA&#47;6/09/2026', 'FA&#x2F;6/09/2026'])('%s z importu: numer jak na fakturze', async (zapis) => {
    const { ewp, pkpir } = await pliki(faktura('f6', zapis, { notes: 'notatka klienta' }));
    expect(ewp).toContain('<K_4>FA/6/09/2026</K_4>');
    expect(pkpir).toContain('<K_3A>FA/6/09/2026</K_3A>');
  });

  it('import z origin = app i śladem tylko w notatce: numer jak na fakturze', async () => {
    const { ewp, pkpir } = await pliki(faktura('f8', 'FA&#x2F;8/09/2026', { origin: 'app', notes: '[import] fa3_xml job=dawny' }));
    expect(ewp).toContain('<K_4>FA/8/09/2026</K_4>');
    expect(pkpir).toContain('<K_3A>FA/8/09/2026</K_3A>');
  });

  it('numer wpisany ręcznie zostaje dosłownie', async () => {
    const reczna = faktura('f7', 'FA&#47;7/09/2026', { origin: 'app', notes: null });
    const odczyt = await czytajFakturyRoku(atrapa([reczna], [PROFIL_RYCZALT]), 'firma-1', 2026, { kurs: vi.fn() });
    if (!odczyt.ok) throw new Error(odczyt.komunikat);
    expect(odczyt.faktury.map((f) => f.numer)).toEqual(['FA&#47;7/09/2026']);
  });

  it('brak przed uzupełnieniem też podaje numer z faktury', async () => {
    const wynik = await czytajEwidencje(atrapa([faktura('f8', 'FA&#47;8/09/2026', { import_adnotacje: null })], [PROFIL_RYCZALT]), 'firma-1', 2026, { kurs: vi.fn() });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.ewidencja.braki.map((b) => b.dokument)).toEqual(['FA/8/09/2026']);
  });
});
