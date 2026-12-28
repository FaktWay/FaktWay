import { readdirSync, readFileSync } from 'node:fs';

import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { czytajEwidencje, KOMUNIKAT_ODCZYT, KOMUNIKAT_SRODOWISKO, kontrahentJpk, rodzajFaktury } from '@/lib/ksiegowosc/ewidencja-dane';
import { kwotaNaGrosze, wpisSchema } from '@/lib/ksiegowosc/wpisy-reczne';
import { odpowiedziKorekt } from '../helpers/odpowiedzi-korekt';

/**
 * Odczyt ewidencji (plan księgowości JDG, K3) na atrapie Supabase, która
 * zapisuje wywołania: te same filtry co KPiR (PLAN-FINORA §2.4), faktury
 * wystawione w roku albo później za sprzedaż z roku (F11-C3), FP, waluty
 * i komunikaty fail-closed.
 */

// Podpis księgowej w atrapie tylko dla testu progu najmu (Z-018); pozostałe testy idą na prawdziwych sekcjach.
const podpis = vi.hoisted(() => ({ jest: false, bezProgu: false }));
vi.mock('@/lib/ksiegowosc/parametry', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/ksiegowosc/parametry')>();
  // Stopa Funduszu Pracy z testu, nie z pliku parametrów (Z-023).
  const { zeStopaFunduszuPracy } = await import('./helpers/fundusz-pracy');
  return {
    ...prawdziwe,
    brakujace: (...a: Parameters<typeof prawdziwe.brakujace>) => (podpis.jest ? [] : prawdziwe.brakujace(...a)),
    parametryRoku: (rok: number) => {
      const p = zeStopaFunduszuPracy(prawdziwe.parametryRoku(rok));
      if (!p || !podpis.bezProgu) return p;
      return { ...p, ryczalt: { ...p.ryczalt, liczby: { ...p.ryczalt.liczby, progStawki8_5: { ...p.ryczalt.liczby.progStawki8_5, wartosc: null } } } };
    },
  };
});

// Kto jest pracownikiem biura, sprawdza `biuro-widok-kwot.test.tsx`; tu odbiorca `biuro` nim jest.
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({
  ...(await orig<typeof import('@/lib/biuro/widok-kwot')>()),
  widziKwotyBiura: async () => true,
  firmaMaBiuro: async () => strona.zBiurem,
}));

// Strona i plik JPK_EWP (Z-018): obszar włączony, a baza strony to ta sama atrapa co w odczycie.
const strona = vi.hoisted(() => ({ supabase: null as unknown, audyt: vi.fn(), rola: 'owner', zBiurem: false }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()),
  czyKsiegowoscWlaczona: async () => ({ wlaczony: true }),
}));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ tenantId: 'firma-1', role: strona.rola, supabase: strona.supabase }) }));
vi.mock('@/lib/audit/log', () => ({ logAudit: strona.audyt }));
vi.mock('@/lib/exports/tax-office', async (orig) => ({ ...(await orig<object>()), readTenantTaxOffice: async () => '0271' }));
vi.mock('next/navigation', async (orig) => ({ ...(await orig<typeof import('next/navigation')>()), useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => '/reports/ewidencja', useSearchParams: () => new URLSearchParams() }));

type Wywolanie = { tabela: string; metoda: string; args: unknown[] };

interface Dane {
  faktury?: Record<string, unknown>[];
  /** Faktury poza rokiem, czytane tylko po `in('id', …)` (faktury pierwotne korekt, D35). */
  rodzice?: Record<string, unknown>[];
  pozycje?: Record<string, unknown>[];
  wersje?: Record<string, unknown>[];
  wpisy?: Record<string, unknown>[] | 'brak_tabeli';
  niepelneSrodowisko?: number;
  bladFaktur?: boolean;
}

function atrapa(dane: Dane) {
  const wywolania: Wywolanie[] = [];
  const from = (tabela: string) => {
    const stan = { head: false, tylkoZeStawka: false, ids: null as string[] | null, idsFaktur: null as string[] | null, rodzaj: '', firma: '', korekty: false };
    const wynik = () => {
      if (tabela === 'invoices' && stan.head) return { count: dane.niepelneSrodowisko ?? 0, error: null };
      if (tabela === 'invoices') {
        if (dane.bladFaktur) return { data: null, count: null, error: { message: 'timeout' } };
        if (stan.idsFaktur) {
          const r = [...(dane.faktury ?? []), ...(dane.rodzice ?? [])].filter((x) => stan.idsFaktur!.includes(x.id as string));
          return { data: r, count: r.length, error: null };
        }
        // Odczyt korekt firmy ze wszystkich lat (Z-076) widzi też dokumenty spoza roku.
        const f = stan.korekty ? [...(dane.faktury ?? []), ...(dane.rodzice ?? [])].sort((a, b) => String(a.id).localeCompare(String(b.id))) : (dane.faktury ?? []);
        return { data: f, count: f.length, error: null };
      }
      if (tabela === 'invoice_line_items') {
        const p = (dane.pozycje ?? []).filter(
          (x) => (!stan.ids || stan.ids.includes(x.invoice_id as string)) && (!stan.tylkoZeStawka || x.ryczalt_rate !== null),
        );
        return { data: p, count: p.length, error: null };
      }
      if (tabela === 'tax_profiles') return { data: dane.wersje ?? [], error: null };
      if (tabela === 'ledger_manual_entries') {
        if (dane.wpisy === 'brak_tabeli') return { data: null, count: null, error: { code: 'PGRST205', message: 'brak tabeli' } };
        const w = dane.wpisy ?? [];
        return { data: w, count: w.length, error: null };
      }
      if (tabela === 'tenants') return { data: { nip: '1234563218' }, error: null };
      if (tabela === 'odpowiedzi_ksiegowe' && stan.rodzaj === 'korekta') {
        if (stan.firma === '') throw new Error('odpowiedzi o korekty czytane bez firmy');
        const o = odpowiedziKorekt([...(dane.faktury ?? []), ...(dane.rodzice ?? [])]);
        return { data: o, count: o.length, error: null };
      }
      if (tabela === 'odpowiedzi_ksiegowe' && dane.wersje?.some((w) => w.najem)) {
        // Z-074: o okres czynszu program pyta. Te testy są o progu i zasłanianiu, więc klient odpowiedział już „to nie usługa za okres”.
        const o = (dane.faktury ?? []).map((f) => ({ id: `o-${String(f.id)}`, dotyczy: 'faktura', dotyczy_id: f.id, odpowiedz: { okres: 'nie' } }));
        return { data: o, count: o.length, error: null };
      }
      if (['tax_settlements', 'sprzedaz_majatku', 'odpowiedzi_ksiegowe', 'recurring_invoices', 'zaliczki_wykonanie'].includes(tabela)) return { data: [], count: 0, error: null };
      throw new Error(`nieoczekiwana tabela ${tabela}`);
    };
    const lancuch: Record<string, unknown> = new Proxy(
      {},
      {
        get(_, prop) {
          if (prop === 'then') return (ok: (v: unknown) => unknown, nie: (e: unknown) => unknown) => Promise.resolve().then(wynik).then(ok, nie);
          return (...args: unknown[]) => {
            wywolania.push({ tabela, metoda: String(prop), args });
            if (prop === 'select' && (args[1] as { head?: boolean } | undefined)?.head) stan.head = true;
            if (prop === 'or' && String(args[0]).includes('invoice_kind.eq.correction')) stan.korekty = true;
            if (prop === 'eq' && args[0] === 'rodzaj') stan.rodzaj = String(args[1]);
            if (prop === 'eq' && args[0] === 'tenant_id') stan.firma = String(args[1]);
            if (prop === 'not') stan.tylkoZeStawka = true;
            if (prop === 'in' && args[0] === 'invoice_id') stan.ids = args[1] as string[];
            if (prop === 'in' && args[0] === 'id' && tabela === 'invoices') stan.idsFaktur = args[1] as string[];
            return lancuch;
          };
        },
      },
    );
    return lancuch;
  };
  return { client: { from } as unknown as SupabaseClient, wywolania };
}

const PROFIL = { id: 'p1', valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: null, zus_inne_osoby: 'nie', zus_wyzsza_podstawa: 'nie', zus_inne_tytuly: 'bez_tytulow_i_zwolnien', zus_miesiac_wieku: '2050-05' };

function faktura(z: Record<string, unknown> = {}) {
  return {
    id: 'f1',
    internal_number: 'FV/1/2026',
    issue_date: '2026-03-10',
    sale_date: '2026-03-10',
    net_total: 1000,
    invoice_kind: 'regular',
    invoice_type: 'VAT',
    advance_invoice_ids: null,
    currency: 'PLN',
    ksef_number: '1234567890-20260310-0A1B2C-3D4E5F-6A',
    buyer_data: { nip: '123-456-78-90', name: 'Nabywca' },
    fp: null,
    ...z,
  };
}

describe('czytajEwidencje: zapytania jak w KPiR', () => {
  it('faktury outgoing przyjęte w aktywnym środowisku, wystawione w roku albo później za sprzedaż z roku, stronami po id', async () => {
    const { client, wywolania } = atrapa({ faktury: [faktura()], wersje: [PROFIL] });
    const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs: vi.fn() });
    expect(wynik.ok).toBe(true);
    // Po zapytaniu o rok idą faktury z brzegów roku (Z-074), więc szukamy go po dacie, a nie na końcu.
    const zapytania = wywolania.filter((w) => w.tabela === 'invoices');
    const rok = zapytania.findIndex((w) => w.metoda === 'or' && String(w.args[0]).includes('correction_cause'));
    const faktur = zapytania.slice(rok - 6, rok + 3);
    // Pierwsza strona po kluczu (QRY-07, sesja 33): COUNT i `limit`, bez OFFSET i bez `gt`.
    expect(faktur.map((w) => [w.metoda, ...w.args.slice(0, 2)])).toEqual([
      ['select', expect.stringContaining('fp:fa3_data->ksefMarkers->>fp'), { count: 'exact', head: false }],
      ['eq', 'tenant_id', 'firma-1'],
      ['eq', 'direction', 'outgoing'],
      ['eq', 'ksef_status', 'accepted'],
      ['eq', 'ksef_environment', process.env.KSEF_ENV],
      ['gte', 'issue_date', '2026-01-01'],
      // F11-C3 (11.11): bez okna 60 dni po roku; faktura z marca za grudzień to przychód roku sprzedaży.
      ['or', 'issue_date.lte.2026-12-31,sale_date.lte.2026-12-31,correction_cause.eq.blad_rachunkowy'],
      ['order', 'id', { ascending: true }],
      ['limit', 500],
    ]);
    if (!wynik.ok) return;
    expect(wynik.ewidencja.wiersze.map((w) => [w.dowod, w.kwotaGr, w.stawkaPb, w.idKontrahenta])).toEqual([['FV/1/2026', 1_000_00, 1200, '1234567890']]);
  });

  it('FP z fa3_data, kontrahent z UE i faktura w EUR po kursie sprzed dnia przychodu', async () => {
    const kurs = vi.fn().mockResolvedValue({ found: true, gapDays: 1, rate: { currency: 'EUR', mid: 4.25, tableNo: '048/A/NBP/2026', effectiveDate: '2026-03-09' } });
    const { client } = atrapa({
      wersje: [PROFIL],
      faktury: [
        faktura({ id: 'a', internal_number: 'FV/FP', fp: 'true' }),
        faktura({ id: 'b', internal_number: 'FV/EUR', currency: 'eur', net_total: 100, buyer_data: { vatUeNumber: 'EL 123456789' } }),
      ],
    });
    const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(kurs).toHaveBeenCalledWith('EUR', '2026-03-10');
    // Krok 1.2 planu kompletnej aplikacji (świadoma zmiana testu): FP daje brak
    // zamiast pominięcia, do reguły pokrycia raportem kasy (następny PR, G30).
    expect(wynik.ewidencja.pominiete).toEqual([]);
    expect(wynik.ewidencja.braki.map((b) => b.dokument)).toEqual(['FV/FP']);
    expect(wynik.ewidencja.wiersze.map((w) => [w.dowod, w.kwotaGr, w.krajKontrahenta, w.idKontrahenta])).toEqual([['FV/EUR', 425_00, 'GR', '123456789']]);
  });

  it('pozycje z własną stawką dzielą fakturę; pozycje czyta się tylko dla takich faktur', async () => {
    const { client } = atrapa({
      wersje: [PROFIL],
      faktury: [faktura()],
      pozycje: [
        { id: 'l1', invoice_id: 'f1', net_amount: 400, ryczalt_rate: 8.5 },
        { id: 'l2', invoice_id: 'f1', net_amount: 600, ryczalt_rate: null },
      ],
    });
    const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs: vi.fn() });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.ewidencja.wiersze.map((w) => [w.stawkaPb, w.kwotaGr])).toEqual([[850, 400_00], [1200, 600_00]]);
  });

  it('przyjęte faktury bez środowiska KSeF albo błąd odczytu: brak kwot, komunikat po polsku', async () => {
    expect(await czytajEwidencje(atrapa({ niepelneSrodowisko: 2 }).client, 'firma-1', 2026)).toEqual({ ok: false, komunikat: KOMUNIKAT_SRODOWISKO });
    expect(await czytajEwidencje(atrapa({ bladFaktur: true }).client, 'firma-1', 2026)).toEqual({ ok: false, komunikat: KOMUNIKAT_ODCZYT });
  });

  it('przed wgraniem 00167 brak tabeli wpisów to brak wpisów, nie awaria', async () => {
    const wynik = await czytajEwidencje(atrapa({ faktury: [], wersje: [PROFIL], wpisy: 'brak_tabeli' }).client, 'firma-1', 2026);
    expect(wynik).toMatchObject({ ok: true, wpisy: [] });
  });
});

describe('mapowanie faktury', () => {
  it('rodzaj: korekta po invoice_kind albo typie KOR, zaliczki odejmuje tylko final (jak KPiR)', () => {
    expect(rodzajFaktury('correction', null)).toBe('korekta');
    expect(rodzajFaktury('regular', 'KOR_ZAL')).toBe('korekta');
    expect(rodzajFaktury('final', 'ROZ')).toBe('rozliczenie');
    expect(rodzajFaktury('regular', 'ROZ')).toBe('zwykla');
    expect(rodzajFaktury('regular', 'ZAL')).toBe('zaliczka');
  });

  it('kontrahent: NIP bez kresek, VAT UE z krajem, osoba bez identyfikatora pusta', () => {
    expect(kontrahentJpk({ nip: 'PL 123-456-78-90' })).toEqual({ kraj: 'PL', identyfikator: '1234567890' });
    expect(kontrahentJpk({ vatUeNumber: 'DE123456789' })).toEqual({ kraj: 'DE', identyfikator: '123456789' });
    expect(kontrahentJpk({ noIdMarker: true, name: 'Jan' })).toEqual({ kraj: null, identyfikator: null });
  });
});

describe('wpis ręczny: kwota i schemat', () => {
  it('kwota z formularza na grosze dokładnie, bez float', () => {
    expect(kwotaNaGrosze('1 234,56')).toBe(123456);
    expect(kwotaNaGrosze('-12,5')).toBe(-1250);
    expect(kwotaNaGrosze('100')).toBe(10000);
    expect(kwotaNaGrosze('0,07')).toBe(7);
    expect(kwotaNaGrosze('1,234')).toBeNull();
    expect(kwotaNaGrosze('abc')).toBeNull();
  });

  it('schemat: stawka ze słownika JPK_EWP, numer dowodu bez spacji na brzegach, pusty opis to null', () => {
    const ok = wpisSchema.safeParse({ rodzaj: 'inny', dataPrzychodu: '2026-02-01', dokument: '  DW/1  ', kwota: '10', stawkaPb: 1250, opis: '  ' });
    expect(ok.success && ok.data).toMatchObject({ dokument: 'DW/1', kwota: 1000, stawkaPb: 1250, opis: null });
    expect(wpisSchema.safeParse({ rodzaj: 'inny', dataPrzychodu: '2026-02-01', dokument: 'DW/1', kwota: '10', stawkaPb: 2300, opis: null }).success).toBe(false);
    expect(wpisSchema.safeParse({ rodzaj: 'inny', dataPrzychodu: '2025-12-31', dokument: 'DW/1', kwota: '10', stawkaPb: 300, opis: null }).success).toBe(false);
  });
});

/**
 * D35 (RP-KOR-01): korekta z błędu rachunkowego wchodzi w okres faktury
 * pierwotnej. Prawdziwa ścieżka odczytu (`czytajFakturyRoku` i ewidencja) na
 * atrapie bazy; faktury pierwotne czytane po `parent_invoice_id`.
 */
describe('korekta z błędu rachunkowego: okres faktury pierwotnej', () => {
  const pierwotna = (z: Record<string, unknown> = {}) => faktura({ id: 'p1', internal_number: 'FV/2/2026', issue_date: '2026-03-12', sale_date: '2026-03-10', ...z });
  const korekta = (z: Record<string, unknown> = {}) =>
    faktura({
      id: 'k1', internal_number: 'KOR/1/2026', issue_date: '2026-05-04', sale_date: null, net_total: -200, invoice_kind: 'correction', invoice_type: 'KOR',
      correction_cause: 'blad_rachunkowy', parent_invoice_id: 'p1', ...z,
    });

  it('korekta wchodzi w dzień przychodu faktury pierwotnej, a pierwotna jest czytana po id w obrębie firmy', async () => {
    const { client, wywolania } = atrapa({ faktury: [korekta()], rodzice: [pierwotna()], wersje: [PROFIL] });
    const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs: vi.fn() });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.ewidencja.wiersze.map((w) => [w.dowod, w.dataPrzychodu, w.kwotaGr])).toEqual([['KOR/1/2026', '2026-03-10', -200_00]]);
    expect(wynik.ewidencja.wiersze[0].uwagi).toContain('sprawdź, czy trzeba poprawić rozliczenie');
    const odczytPierwotnej = wywolania.filter((w) => w.tabela === 'invoices' && (w.metoda === 'in' || (w.metoda === 'eq' && w.args[0] === 'tenant_id')));
    expect(odczytPierwotnej.some((w) => w.metoda === 'in' && w.args[0] === 'id' && (w.args[1] as string[]).includes('p1'))).toBe(true);
  });

  it('korekta korekty: idzie po łańcuchu do pierwszej faktury, która nie jest korektą; kolejna korekta tej samej faktury ma brak (Z-076)', async () => {
    const { client } = atrapa({
      faktury: [korekta({ id: 'k2', internal_number: 'KOR/2/2026', parent_invoice_id: 'k0' })],
      rodzice: [korekta({ id: 'k0', internal_number: 'KOR/0/2026', issue_date: '2026-04-04', parent_invoice_id: 'p1' }), pierwotna()],
      wersje: [PROFIL],
    });
    const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs: vi.fn() });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect([wynik.ewidencja.wiersze, wynik.ewidencja.braki.map((b) => [b.dokument, b.dzien, b.komunikat.includes('kolejną korektą tej samej faktury')])]).toEqual([
      [],
      [['KOR/2/2026', '2026-03-10', true], ['KOR/2/2026', '2026-05-04', true]],
    ]);
  });

  it('łańcuch dłuższy niż limit albo brak faktury pierwotnej: brak przy tej korekcie w każdym możliwym miesiącu, z drogą do Pomocy, a nie odmowa całego roku', async () => {
    const lancuch = Array.from({ length: 8 }, (_, i) => korekta({ id: `c${i}`, internal_number: `KOR/C${i}`, correction_cause: null, parent_invoice_id: i === 7 ? 'p1' : `c${i + 1}` }));
    const dlugi = atrapa({ faktury: [korekta({ parent_invoice_id: 'c0' })], rodzice: [...lancuch, pierwotna()], wersje: [PROFIL] });
    const brak = atrapa({ faktury: [korekta()], rodzice: [], wersje: [PROFIL] });
    for (const { client } of [dlugi, brak]) {
      const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs: vi.fn() });
      if (!wynik.ok) throw new Error(wynik.komunikat);
      const braki = wynik.ewidencja.braki.filter((b) => b.dokument === 'KOR/1/2026');
      expect(braki.map((b) => b.dzien.slice(0, 7))).toEqual(['2026-01', '2026-02', '2026-03', '2026-04', '2026-05']);
      for (const b of braki) expect(b.komunikat).toMatch(/KOR\/1\/2026.*nie rozpoznaje.*Pomocy/);
      expect(wynik.ewidencja.wiersze.map((w) => w.dowod)).not.toContain('KOR/1/2026');
    }
  });

  it('korekta wystawiona po końcu roku trafia do roku faktury pierwotnej', async () => {
    const { client } = atrapa({
      faktury: [korekta({ issue_date: '2027-02-10' })],
      rodzice: [pierwotna({ issue_date: '2026-12-22', sale_date: '2026-12-20' })],
      wersje: [PROFIL],
    });
    const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs: vi.fn() });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.ewidencja.wiersze.map((w) => [w.dowod, w.dataPrzychodu])).toEqual([['KOR/1/2026', '2026-12-20']]);
  });

  it('waluta obca: brak w obu miesiącach, bo reguła korekt jest tylko dla złotych (Z-076)', async () => {
    const kurs = vi.fn().mockResolvedValue({ found: true, gapDays: 1, rate: { currency: 'EUR', mid: 4.25, tableNo: '048/A/NBP/2026', effectiveDate: '2026-03-09' } });
    const { client } = atrapa({ faktury: [korekta({ currency: 'EUR', net_total: -100 })], rodzice: [pierwotna({ currency: 'EUR' })], wersje: [PROFIL] });
    const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect(wynik.ewidencja.wiersze).toEqual([]);
    expect(wynik.ewidencja.braki.map((b) => [b.dzien, b.komunikat.includes('w innej walucie niż złoty')])).toEqual([['2026-03-10', true], ['2026-05-04', true]]);
  });

  it('inna przyczyna: dzień wystawienia korekty, choć faktura pierwotna jest z marca', async () => {
    for (const przyczyna of ['nowa_okolicznosc', 'blad_w_dniu_sprzedazy']) {
      const { client, wywolania } = atrapa({ faktury: [korekta({ correction_cause: przyczyna })], rodzice: [pierwotna()], wersje: [PROFIL] });
      const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs: vi.fn() });
      if (!wynik.ok) throw new Error(wynik.komunikat);
      expect(wynik.ewidencja.wiersze.map((w) => [w.dataPrzychodu, w.uwagi])).toEqual([['2026-05-04', 'Korekta (różnica)']]);
      // Z-074: okres faktury pierwotnej trzeba znać przy każdej korekcie, więc czytamy ją raz, po id.
      expect(wywolania.filter((w) => w.tabela === 'invoices' && w.metoda === 'in').map((w) => w.args)).toEqual([['id', [pierwotna().id]]]);
    }
  });

  it('korekta bez przyczyny: brak w miesiącu sprzedaży i korekty, z miejscem pytania (Z-076)', async () => {
    const { client } = atrapa({ faktury: [korekta({ correction_cause: null })], rodzice: [pierwotna()], wersje: [PROFIL] });
    const wynik = await czytajEwidencje(client, 'firma-1', 2026, { kurs: vi.fn() });
    if (!wynik.ok) throw new Error(wynik.komunikat);
    expect([wynik.ewidencja.wiersze, wynik.ewidencja.braki.map((b) => b.dzien)]).toEqual([[], ['2026-03-10', '2026-05-04']]);
    expect(wynik.ewidencja.braki[0].komunikat).toMatch(/nie ma podanej przyczyny.*Pytanie o tę korektę jest na jej stronie/);
  });
});

describe('próg najmu z podpisaną sekcją ryczałtu (Z-018)', () => {
  it('klient dostaje brak przy wierszu najmu, a odczyt dla biura wiersz ze stawką', async () => {
    podpis.jest = true;
    try {
      const dane = { faktury: [faktura()], wersje: [{ ...PROFIL, stawka_domyslna: 850, najem: true }] };
      const klient = await czytajEwidencje(atrapa(dane).client, 'firma-1', 2026, { kurs: vi.fn() });
      // `zasloniety`: ekrany pomijają ten komunikat i piszą `zdanieZaslonietych` (test niżej).
      expect(klient.ok && klient.ewidencja.braki).toEqual([expect.objectContaining({ zasloniety: true, komunikat: expect.stringContaining('(ryczałt) tutaj nie pokazujemy') })]);
      const biuro = await czytajEwidencje(atrapa(dane).client, 'firma-1', 2026, { kurs: vi.fn(), kwotyDlaBiura: true });
      expect(biuro.ok && [biuro.ewidencja.braki, biuro.ewidencja.wiersze.map((w) => w.stawkaPb)]).toEqual([[], [850]]);
    } finally {
      podpis.jest = false;
    }
  });

  it('klient: strona i telefon nie pokazują stawki najmu ani sum, a plik JPK_EWP powstaje jak dotąd, z kompletem wierszy', async () => {
    podpis.jest = true;
    try {
      const dane = {
        faktury: [faktura({ id: 'f0', internal_number: 'FV/0/2026', issue_date: '2026-03-02', sale_date: '2026-03-02' }), faktura()],
        // Własna stawka pierwszej faktury: zwykły wiersz obok najmu, więc plik mógłby powstać bez wiersza najmu.
        pozycje: [{ id: 'p0', invoice_id: 'f0', net_amount: 1000, ryczalt_rate: 12 }],
        wersje: [{ ...PROFIL, stawka_domyslna: 850, najem: true }],
      };
      const { pobierzJpkEwp } = await import('@/lib/ksiegowosc/ewidencja-pliki');
      const plik = await pobierzJpkEwp(
        { client: atrapa(dane).client, tenantId: 'firma-1', userId: 'u1' } as never,
        { rok: 2026, doMiesiaca: 3, imie: 'Jan', nazwisko: 'Testowy', dataUrodzenia: '1990-01-01' },
      );
      if (!plik.success) throw new Error(plik.error);
      expect(plik.xml.match(/<EWPWiersz[ >]/g)).toHaveLength(2);
      expect(plik.xml).toContain('FV/0/2026');
      expect(plik.xml).toContain('FV/1/2026');
      expect(strona.audyt).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ liczbaWierszy: 2, sumaGr: 200_000 }) }));

      strona.supabase = atrapa(dane).client;
      const { default: EwidencjaPage } = await import('@/app/(dashboard)/reports/ewidencja/page');
      const { renderToStaticMarkup } = await import('react-dom/server');
      const html = renderToStaticMarkup(await EwidencjaPage({ searchParams: Promise.resolve({ month: '3', year: '2026' }) } as never));
      expect(html).toContain('nie pokazujemy na ekranie firmy');
      expect(html).toContain('(FV/1/2026)');
      expect(html).toContain('Plik od 01.01.2026 do 31.03.2026 obejmuje też przychody z najmu');
      expect(html).not.toMatch(/nie powstaje|Braki w ewidencji|zgłoszeniu w Pomocy|2[\s\u00a0]?000,00/);

      const { ledgerForMobile } = await import('@/lib/api/mobile/ksiegowosc-ksiegi');
      const wywolujacy = { headers: {}, org: { tenantId: 'firma-1', role: 'owner' }, db: atrapa(dane).client, user: { id: 'u1' } } as never;
      const telefon = await (await ledgerForMobile(wywolujacy, new Request('https://x.test/api/mobile/v1/ksiegowosc/ewidencja?miesiac=2026-03'))).json();
      expect(telefon).toMatchObject({
        braki: [], sumy: null, uwaga: expect.stringContaining('(FV/1/2026) nie pokazujemy na ekranie firmy'),
        plik: { mozna: true, opis: expect.stringContaining('obejmuje też przychody z najmu') },
      });
      expect(telefon.wiersze.map((w: { dowod: string }) => w.dowod)).toEqual(['FV/0/2026']);
      // Z-131: zdanie ewidencji sprzed zmiany zostaje co do słowa, z biurem i bez biura; komunikatu braku nie widać nigdzie.
      const zdanie = 'Stawek przychodów z najmu (FV/1/2026) nie pokazujemy na ekranie firmy, więc nie ma ich w tej ewidencji, a sum za ten miesiąc nie podajemy.';
      expect(html).toContain(zdanie);
      expect(telefon.uwaga).toBe(zdanie);
      expect(html + JSON.stringify(telefon)).not.toMatch(/biur|z tej części/i);
      strona.zBiurem = true;
      strona.supabase = atrapa(dane).client;
      expect(renderToStaticMarkup(await EwidencjaPage({ searchParams: Promise.resolve({ month: '3', year: '2026' }) } as never))).toBe(html);
      const zBiurem = { ...(wywolujacy as object), db: atrapa(dane).client } as never;
      expect(await (await ledgerForMobile(zBiurem, new Request('https://x.test/api/mobile/v1/ksiegowosc/ewidencja?miesiac=2026-03'))).json()).toEqual({ ...telefon, pytania: [] }); // pytań o fakturę firma z biurem nie dostaje
      strona.zBiurem = false;

      // Prawdziwy brak (przychód z dnia bez ustawień) obok zasłoniętego wiersza dalej zabiera plik, na ekranie i przy pobraniu.
      const zBrakiem = { ...dane, wersje: [{ ...dane.wersje[0], valid_from: '2026-03-05' }] };
      strona.supabase = atrapa(zBrakiem).client;
      const htmlBrak = renderToStaticMarkup(await EwidencjaPage({ searchParams: Promise.resolve({ month: '3', year: '2026' }) } as never));
      expect(htmlBrak).toContain('plik JPK_EWP nie powstaje');
      expect(htmlBrak).not.toContain('obejmuje też przychody z najmu');
      expect(htmlBrak).toContain('powstanie, gdy ewidencja nie będzie mieć braków');
      expect(await pobierzJpkEwp(
        { client: atrapa(zBrakiem).client, tenantId: 'firma-1', userId: 'u1' } as never,
        { rok: 2026, doMiesiaca: 3, imie: 'Jan', nazwisko: 'Testowy', dataUrodzenia: '1990-01-01' },
      )).toMatchObject({ success: false, error: expect.stringContaining('dopóki ewidencja ma braki') });

      // Miesiąc z samym najmem: ani strona, ani telefon nie piszą, że nie ma przychodów; plik dalej jest.
      const samNajem = { ...dane, faktury: [faktura()], pozycje: [] };
      strona.supabase = atrapa(samNajem).client;
      const htmlNajem = renderToStaticMarkup(await EwidencjaPage({ searchParams: Promise.resolve({ month: '3', year: '2026' }) } as never));
      expect(htmlNajem).toContain('(FV/1/2026) nie pokazujemy na ekranie firmy');
      expect(htmlNajem).not.toMatch(/ewidencja nie ma przychodów|nie ma wpisów, więc plik/);
      const telefonNajem = await (await ledgerForMobile({ ...(wywolujacy as object), db: atrapa(samNajem).client } as never, new Request('https://x.test/api/mobile/v1/ksiegowosc/ewidencja?miesiac=2026-03'))).json();
      expect(telefonNajem).toMatchObject({ wiersze: [], braki: [], uwaga: expect.stringContaining('FV/1/2026'), plik: { mozna: true } });

      // Prawdziwy brak we wcześniejszym miesiącu: marzec nie obiecuje pliku, a karta pliku odmawia.
      const brakWczesniej = { ...dane, faktury: [faktura({ id: 'f0', issue_date: '2026-01-05', sale_date: '2026-01-05' }), faktura()], pozycje: [], wersje: [{ ...dane.wersje[0], valid_from: '2026-02-01' }] };
      const telefonBrak = await (await ledgerForMobile({ ...(wywolujacy as object), db: atrapa(brakWczesniej).client } as never, new Request('https://x.test/api/mobile/v1/ksiegowosc/ewidencja?miesiac=2026-03'))).json();
      expect(telefonBrak.uwaga).not.toContain('JPK_EWP');
      expect(telefonBrak.plik).toMatchObject({ mozna: false, opis: expect.stringContaining('Braki są w miesiącach: styczeń 2026') });
      // Tabela ma tylko zwykły wiersz (stawki z formularza wpisu są poza nią), a sum miesiąca nie ma.
      const wiersze = /<tbody[\s\S]*?<\/tbody>/.exec(html)?.[0] ?? '';
      expect(wiersze).toContain('FV/0/2026');
      expect(wiersze).not.toMatch(/FV\/1\/2026|8,5/);
      expect(html).not.toContain('Przychód ze stawką');
    } finally {
      podpis.jest = false;
    }
  });

  const NAJEM = { ...PROFIL, stawka_domyslna: 850, najem: true };
  const DANE_PLIKU = { rok: 2026, doMiesiaca: 3, imie: 'Jan', nazwisko: 'Testowy', dataUrodzenia: '1990-01-01' };
  const ctx = (dane: Dane) => ({ client: atrapa(dane).client, tenantId: 'firma-1', userId: 'u1' }) as never;
  const ekrany = async (dane: Dane, rola: string) => {
    const [{ default: EwidencjaPage }, { renderToStaticMarkup }, { ledgerForMobile }] = await Promise.all([
      import('@/app/(dashboard)/reports/ewidencja/page'), import('react-dom/server'), import('@/lib/api/mobile/ksiegowosc-ksiegi'),
    ]);
    strona.rola = rola;
    strona.supabase = atrapa(dane).client;
    const html = renderToStaticMarkup(await EwidencjaPage({ searchParams: Promise.resolve({ month: '3', year: '2026' }) } as never));
    const wywolujacy = { headers: {}, org: { tenantId: 'firma-1', role: rola }, db: atrapa(dane).client, user: { id: 'u1' } } as never;
    const telefon = await (await ledgerForMobile(wywolujacy, new Request('https://x.test/api/mobile/v1/ksiegowosc/ewidencja?miesiac=2026-03'))).json();
    return { html, telefon };
  };
  afterEach(() => {
    podpis.jest = false;
    podpis.bezProgu = false;
    strona.rola = 'owner';
  });

  it('sekcja z podpisem, ale bez liczby progu: to prawdziwy brak, więc ekran nie obiecuje pliku, a pobranie odmawia', async () => {
    podpis.jest = true;
    podpis.bezProgu = true;
    const dane = { faktury: [faktura()], wersje: [NAJEM] };
    const { html, telefon } = await ekrany(dane, 'owner');
    expect(html).toContain('Brak progu najmu w parametrach');
    expect(html).not.toMatch(/obejmuje też przychody z najmu|nie pokazujemy na ekranie firmy/);
    expect(telefon).toMatchObject({ uwaga: null, braki: [expect.stringContaining('Brak progu najmu')], plik: { mozna: false } });
    expect(telefon).not.toHaveProperty('zasloniete');
    expect(await (await import('@/lib/ksiegowosc/ewidencja-pliki')).pobierzJpkEwp(ctx(dane), DANE_PLIKU)).toMatchObject({ success: false });
  });

  it('firma bez biura: podpis sekcji nie zabiera jej niczego z ekranu, a dokłada plik (strona, telefon, „Ten miesiąc”)', async () => {
    const { czytajTenMiesiac } = await import('@/lib/ksiegowosc/ten-miesiac-dane');
    const dane = {
      faktury: [faktura({ id: 'f0', internal_number: 'FV/0/2026' }), faktura()],
      pozycje: [{ id: 'p0', invoice_id: 'f0', net_amount: 1000, ryczalt_rate: 12 }],
      wersje: [NAJEM],
    };
    const widok = async () => {
      const { html, telefon } = await ekrany(dane, 'owner');
      const miesiac = await czytajTenMiesiac(atrapa(dane).client, 'firma-1', '2026-03');
      return {
        tabela: /<table[\s\S]*?<\/table>/.exec(html)?.[0], wiersze: telefon.wiersze, sumy: telefon.sumy,
        kwoty: miesiac.ok ? [miesiac.wynik.przychodGr, miesiac.pozycje.filter((p) => p.ok)] : [null, []], plik: telefon.plik.mozna,
      };
    };
    const przed = await widok();
    podpis.jest = true;
    const po = await widok();
    expect(przed.tabela).toContain('FV/0/2026');
    expect(przed).toMatchObject({ sumy: null, kwoty: [null, []], plik: false });
    expect(po).toEqual({ ...przed, plik: true });
  });

  // Zasłonięty wiersz znika z `wiersze` i jest w `braki`. Nowe miejsce czytające ewidencję musi świadomie wybrać jedną z dróg niżej.
  it('lista wywołań: plik z kompletem, „Ten miesiąc” z decyzją o biurze, dwa ekrany i budowa ewidencji w samym odczycie', () => {
    const pliki = ['app', 'lib', 'components', 'hooks', 'scripts'].flatMap((k) =>
      readdirSync(k, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(tsx?|mjs)$/.test(f)).map((f) => `${k}/${f}`),
    );
    const wolania = pliki.flatMap((plik) =>
      [...readFileSync(plik, 'utf8').matchAll(/(?<!function )\b(czytajEwidencje|progNajmuZParametrow|zbudujEwidencje)\((.*)/g)].map((w) => {
        const droga = /kwotyDlaBiura/.test(w[2]) ? 'decyzja o biurze' : /doPliku: true/.test(w[2]) ? 'komplet' : 'zasłonięte';
        return `${plik}: ${w[1]}, ${droga}`;
      }),
    );
    expect(wolania.sort()).toEqual([
      'app/(dashboard)/reports/ewidencja/page.tsx: czytajEwidencje, zasłonięte',
      'lib/api/mobile/ksiegowosc-ksiegi.ts: czytajEwidencje, zasłonięte',
      'lib/ksiegowosc/ewidencja-dane.ts: zbudujEwidencje, decyzja o biurze',
      'lib/ksiegowosc/ewidencja-pliki.ts: czytajEwidencje, komplet',
      // Z-074: zapis odpowiedzi bierze z odczytu same pytania, tak jak ekran.
      'lib/ksiegowosc/ewidencja-zapis.ts: czytajEwidencje, zasłonięte',
      'lib/ksiegowosc/ten-miesiac-dane.ts: czytajEwidencje, decyzja o biurze',
    ]);
  });

  it('silnik „Ten miesiąc” nie liczy podatku ani zdrowotnej z ewidencji z zasłoniętym najmem, tylko daje brak', async () => {
    podpis.jest = true;
    const { tenMiesiac } = await import('@/lib/ksiegowosc/ten-miesiac');
    const { parametryRoku } = await import('@/lib/ksiegowosc/parametry');
    // Zwykła faktura obok najmu: gdyby silnik pominął `braki`, policzyłby kwoty z samej tej faktury.
    const dane = {
      faktury: [faktura({ id: 'f0', internal_number: 'FV/0/2026' }), faktura()],
      pozycje: [{ id: 'p0', invoice_id: 'f0', net_amount: 1000, ryczalt_rate: 12 }],
      wersje: [NAJEM],
    };
    const policz = async (kwotyDlaBiura: boolean) => {
      const e = await czytajEwidencje(atrapa(dane).client, 'firma-1', 2026, { kurs: vi.fn(), kwotyDlaBiura });
      if (!e.ok) throw new Error(e.komunikat);
      const w = tenMiesiac({ miesiac: '2026-03', ewidencja: e.ewidencja, vat: null, wersje: e.wersje, platnosci: [], parametry: parametryRoku });
      if (!w.ok) throw new Error(w.braki.join(' '));
      return [w.wynik.przychodGr, w.wynik.pozycje.filter((p) => p.ok).map((p) => p.rodzaj)];
    };
    expect(await policz(false)).toEqual([null, ['zus_spoleczne']]);
    expect(await policz(true)).toEqual([200_000, ['ryczalt', 'zus_spoleczne', 'zdrowotna']]);
  });

  it('rola bez pobierania: opis pliku zostaje, a formularza i pobrania nie ma', async () => {
    podpis.jest = true;
    const { html, telefon } = await ekrany({ faktury: [faktura()], wersje: [NAJEM] }, 'member');
    expect(html).toContain('obejmuje też przychody z najmu');
    expect(html).toContain('Plik pobiera właściciel, administrator albo księgowa firmy.');
    expect(telefon).toMatchObject({ zasloniete: true, plik: { mozna: false, powod: expect.any(String) } });
  });

  it('rok bez ryczałtu: uwaga jak dotąd, bez znacznika zasłoniętych wierszy', async () => {
    podpis.jest = true;
    const { html, telefon } = await ekrany({ wersje: [{ ...PROFIL, forma: 'skala', stawka_domyslna: null }] }, 'owner');
    expect(html).not.toContain('nie pokazujemy na ekranie firmy');
    expect(telefon).not.toHaveProperty('zasloniete');
  });

  it('plik z najmem ponad progiem ma obie stawki, choć ekran ich nie pokazuje', async () => {
    podpis.jest = true;
    const wynik = await (await import('@/lib/ksiegowosc/ewidencja-pliki')).pobierzJpkEwp(ctx({ faktury: [faktura({ net_total: 150_000 })], wersje: [NAJEM] }), DANE_PLIKU);
    if (!wynik.success) throw new Error(wynik.error);
    expect(wynik.xml.match(/<EWPWiersz[ >]/g)).toHaveLength(2);
    expect(wynik.xml).toMatch(/>100000(\.00)?</);
    expect(wynik.xml).toMatch(/>50000(\.00)?</);
  });

  it('„Ten miesiąc” z prawdziwym odczytem ewidencji: biuro dostaje przychód i ryczałt z najmu, klient nie', async () => {
    podpis.jest = true;
    const { czytajTenMiesiac } = await import('@/lib/ksiegowosc/ten-miesiac-dane');
    const dane = { faktury: [faktura()], wersje: [NAJEM] };
    const biuro = await czytajTenMiesiac(atrapa(dane).client, 'firma-1', '2026-03', { odbiorca: { biuro: 'u1' } });
    if (!biuro.ok) throw new Error(biuro.braki.join(' '));
    expect(biuro.wynik.przychodGr).toBe(100_000);
    expect(biuro.pozycje.find((p) => p.rodzaj === 'ryczalt')).toMatchObject({ ok: true });
    const klient = await czytajTenMiesiac(atrapa(dane).client, 'firma-1', '2026-03');
    expect(klient.ok ? [klient.wynik.przychodGr, klient.pozycje.some((p) => p.ok)] : [null, false]).toEqual([null, false]);
  });
});
