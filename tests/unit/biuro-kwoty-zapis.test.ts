import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  czytajWyslaneKwoty,
  czytajWyslaneWersje,
  czytajZatwierdzoneKwoty,
  oznaczKwoteZaplacona,
  potwierdzKwotyProgramu,
  wyslijKwotyKlientom,
  zatwierdzMiesiacKlienta,
} from '@/lib/biuro/kwoty-zapis';

/**
 * Z-025 bez bazy: wywołania funkcji z 00245 i treść migracji.
 * Zachowanie na prawdziwej bazie: tests/rls-biuro-kwoty.test.ts.
 */
const T1 = '00000000-0000-4000-8000-000000000001';
const T2 = '00000000-0000-4000-8000-000000000002';

type Odpowiedz = { data?: unknown; error?: { code?: string; message: string } | null };

function atrapa(odpowiedz: Odpowiedz | Error) {
  const wywolania: unknown[][] = [];
  const wynik = async () => {
    if (odpowiedz instanceof Error) throw odpowiedz;
    return { data: null, error: null, ...odpowiedz };
  };
  const zapytanie: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'not', 'order']) {
    zapytanie[m] = (...a: unknown[]) => { wywolania.push([m, ...a]); return zapytanie; };
  }
  zapytanie.limit = (...a: unknown[]) => { wywolania.push(['limit', ...a]); return wynik(); };
  const client = {
    rpc: (...a: unknown[]) => { wywolania.push(a); return wynik(); },
    from: (...a: unknown[]) => { wywolania.push(['from', ...a]); return zapytanie; },
  } as unknown as SupabaseClient;
  return { client, wywolania };
}

const wiersz = (pola: Record<string, unknown> = {}) => ({
  id: 'k1', biuro_id: null, tenant_id: T1, miesiac: '2026-11-01', wersja: 2, rodzaj: 'zus_spoleczne', kwota_gr: 100,
  termin: '2026-12-21', zatwierdzil: null, zatwierdzono_o: '2026-12-02T10:00:00Z', wyslano_o: null, zaplacono_o: null,
  zaplacil: null, ...pola,
});

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

const BEZ = { koszty: [], sprzedaz: [] };

describe('kwoty biura: zapis', () => {
  it('zatwierdzenie wysyła tylko pola kwoty i jej źródło, gdy jest znane, i oddaje numer wersji', async () => {
    const { client, wywolania } = atrapa({ data: 3 });
    const kwota = { rodzaj: 'zdrowotna' as const, kwota_gr: 43_258, termin: '2026-12-21' };
    expect(await zatwierdzMiesiacKlienta(client, T1, '2026-11', [{ ...kwota, dodatkowe: 1 } as typeof kwota], BEZ)).toEqual({ ok: true, wersja: 3 });
    expect(wywolania).toEqual([['biuro_zatwierdz_miesiac_sprawdzony', { p_tenant: T1, p_miesiac: '2026-11-01', p_kwoty: [kwota], p_dokumenty: BEZ, p_sprawdzone: [] }]]);
    await zatwierdzMiesiacKlienta(client, T1, '2026-11', [{ ...kwota, zrodlo: 'biuro' }], BEZ);
    expect(wywolania[1]).toEqual(['biuro_zatwierdz_miesiac_sprawdzony', { p_tenant: T1, p_miesiac: '2026-11-01', p_kwoty: [{ ...kwota, zrodlo: 'biuro' }], p_dokumenty: BEZ, p_sprawdzone: [] }]);
  });

  describe('kwoty programu przed zatwierdzeniem (00296, Z-178)', () => {
    const [zus, zdrowotna] = [
      { rodzaj: 'zus_spoleczne' as const, kwota_gr: 42_086, termin: '2026-12-21', zrodlo: 'program' as const },
      { rodzaj: 'zdrowotna' as const, kwota_gr: 49_835, termin: '2026-12-21', zrodlo: 'biuro' as const },
    ];
    const gdzie = { userId: T2, tenantId: T1, miesiac: '2026-11' };
    const serwer = (odpowiedz: () => Promise<{ error: unknown }>) => {
      const insert = vi.fn((_wiersze: Record<string, unknown>[]) => odpowiedz());
      const from = vi.fn((_tabela: string) => ({ insert }));
      return { client: { from } as unknown as SupabaseClient, from, insert };
    };

    it('serwer zapisuje tylko kwotę programu, a zatwierdzenie podaje numer tego zapisu', async () => {
      const { client, from, insert } = serwer(async () => ({ error: null }));
      const wynik = await potwierdzKwotyProgramu(client, gdzie, [zus, zdrowotna]);
      if (!wynik.ok) throw new Error(wynik.powod);
      const { potwierdzenie } = wynik.kwoty[0]!;
      expect(potwierdzenie).toMatch(/^[0-9a-f-]{36}$/);
      expect(from).toHaveBeenCalledExactlyOnceWith('biuro_kwoty_policzone');
      expect(insert).toHaveBeenCalledExactlyOnceWith([{ id: potwierdzenie, user_id: T2, tenant_id: T1, miesiac: '2026-11-01', rodzaj: 'zus_spoleczne', kwota_gr: 42_086 }]);

      const sesja = atrapa({ data: 1 });
      await zatwierdzMiesiacKlienta(sesja.client, T1, '2026-11', wynik.kwoty, BEZ);
      expect((sesja.wywolania[0]![1] as { p_kwoty: unknown }).p_kwoty).toEqual([{ ...zus, potwierdzenie }, zdrowotna]);
      // Ponowienie dostaje nowy numer, bo zużyty już nie działa.
      const drugi = await potwierdzKwotyProgramu(client, gdzie, [zus, zdrowotna]);
      expect(drugi.ok && drugi.kwoty[0]!.potwierdzenie).not.toBe(potwierdzenie);
    });

    it('kwota bez podanego źródła liczy się jako kwota programu', async () => {
      const { client, insert } = serwer(async () => ({ error: null }));
      const { zrodlo: _zrodlo, ...bezZrodla } = zus;
      expect(await potwierdzKwotyProgramu(client, gdzie, [bezZrodla])).toMatchObject({ ok: true, kwoty: [{ potwierdzenie: expect.any(String) }] });
      expect(insert).toHaveBeenCalledOnce();
    });

    it.each<[string, () => Promise<{ error: unknown }>, string]>([
      ['błąd bazy', async () => ({ error: { code: 'XX000', message: 'awaria' } }), 'blad'],
      ['przerwane połączenie', async () => { throw new Error('ECONNRESET'); }, 'blad'],
      ['wartość spoza więzów tabeli', async () => ({ error: { code: '23514', message: 'więz' } }), 'odrzucone'],
    ])('%s: odmowa zamiast kwot bez potwierdzenia', async (_opis, odpowiedz, powod) => {
      expect(await potwierdzKwotyProgramu(serwer(odpowiedz).client, gdzie, [zus, zdrowotna])).toEqual({ ok: false, powod });
    });
  });

  it.each([null, 0, '1'])('zatwierdzenie: odpowiedź %j zamiast numeru wersji to błąd', async (data) => {
    expect(await zatwierdzMiesiacKlienta(atrapa({ data }).client, T1, '2026-11', [], BEZ)).toEqual({ ok: false, powod: 'blad' });
  });

  it.each([
    [{ code: '42501', message: 'insufficient_role' }, 'brak_dostepu'],
    [{ code: 'P0001', message: 'newer_version_sent' }, 'nowsza_wersja'],
    [{ code: '23514', message: 'więz' }, 'odrzucone'],
    [{ code: '22023', message: 'invalid_amounts' }, 'odrzucone'],
    [{ code: '22P02', message: 'zły uuid' }, 'odrzucone'],
    [{ code: 'PGRST202', message: 'brak funkcji' }, 'blad'],
    [{ message: 'fetch failed' }, 'blad'],
  ])('błąd bazy %j daje powód %s w każdym wywołaniu', async (error, powod) => {
    const { client } = atrapa({ error });
    const oczekiwane = { ok: false, powod };
    expect(await zatwierdzMiesiacKlienta(client, T1, '2026-11', [], BEZ)).toEqual(oczekiwane);
    expect(await wyslijKwotyKlientom(client, [T1], '2026-11')).toEqual(oczekiwane);
    expect(await oznaczKwoteZaplacona(client, 'k1', true)).toEqual(oczekiwane);
    expect(await czytajWyslaneKwoty(client, T1)).toEqual(oczekiwane);
  });

  it('kwota wpisana albo wycofana w trakcie zatwierdzania ma własny powód', async () => {
    const { client } = atrapa({ error: { code: 'P0001', message: 'amounts_changed' } });
    expect(await zatwierdzMiesiacKlienta(client, T1, '2026-11', [], BEZ)).toEqual({ ok: false, powod: 'zmienione' });
  });

  it('zerwane połączenie to błąd, a nie wyjątek ani sukces', async () => {
    const { client } = atrapa(new Error('zerwane'));
    const blad = { ok: false, powod: 'blad' };
    expect(await zatwierdzMiesiacKlienta(client, T1, '2026-11', [], BEZ)).toEqual(blad);
    expect(await wyslijKwotyKlientom(client, [T1], '2026-11')).toEqual(blad);
    expect(await oznaczKwoteZaplacona(client, 'k1', true)).toEqual(blad);
    expect(await czytajZatwierdzoneKwoty(client, T1, '2026-11')).toEqual(blad);
  });

  it('wysłanie: każda firma raz i z wynikiem; brak wyniku albo nieznany wynik to błąd', async () => {
    const pelne = [{ tenant_id: T1, wynik: 'wyslano' }, { tenant_id: T2, wynik: 'niezatwierdzony' }];
    const { client, wywolania } = atrapa({ data: pelne });
    const wynik = await wyslijKwotyKlientom(client, [T1, T2, T1], '2026-11');
    expect(wynik.ok && [...wynik.wyniki]).toEqual([[T1, 'wyslano'], [T2, 'niezatwierdzony']]);
    expect(wywolania).toEqual([['biuro_wyslij_kwoty', { p_tenants: [T1, T2], p_miesiac: '2026-11-01' }]]);
    for (const data of [pelne.slice(1), null, [pelne[0], { tenant_id: T2, wynik: 'inne' }]]) {
      expect(await wyslijKwotyKlientom(atrapa({ data }).client, [T1, T2], '2026-11')).toEqual({ ok: false, powod: 'blad' });
    }
  });

  it('wysłanie bez firm i ponad 1000 firm nie woła bazy', async () => {
    const { client, wywolania } = atrapa({ data: [] });
    expect(await wyslijKwotyKlientom(client, [], '2026-11')).toEqual({ ok: true, wyniki: new Map() });
    const duzo = Array.from({ length: 1001 }, (_, i) => `firma-${i}`);
    expect(await wyslijKwotyKlientom(client, duzo, '2026-11')).toEqual({ ok: false, powod: 'odrzucone' });
    expect(wywolania).toEqual([]);
  });
});

describe('kwoty biura: odczyt', () => {
  it('oddaje tylko najnowszą wersję, a klientowi tylko wysłaną', async () => {
    const data = [wiersz(), wiersz({ id: 'k0', wersja: 1 })];
    const klient = atrapa({ data });
    expect(await czytajWyslaneKwoty(klient.client, T1)).toEqual({ ok: true, kwoty: [data[0]] });
    expect(klient.wywolania).toContainEqual(['not', 'wyslano_o', 'is', null]);
    expect(klient.wywolania).toContainEqual(['eq', 'tenant_id', T1]);
    const biuro = atrapa({ data });
    expect(await czytajZatwierdzoneKwoty(biuro.client, T1, '2026-11')).toEqual({ ok: true, kwoty: [data[0]] });
    expect(biuro.wywolania).toContainEqual(['eq', 'miesiac', '2026-11-01']);
    expect(biuro.wywolania.some(([m]) => m === 'not')).toBe(false);
  });

  it('starszy miesiąc nie dokleja się do nowszego z jedną kwotą', async () => {
    const data = [wiersz(), wiersz({ id: 'k0', miesiac: '2026-10-01', rodzaj: 'zdrowotna' })];
    expect(await czytajWyslaneKwoty(atrapa({ data }).client, T1)).toEqual({ ok: true, kwoty: [data[0]] });
  });

  it.each([{ kwota_gr: '100' }, { kwota_gr: -1 }, { kwota_gr: null }, { rodzaj: 'vat' }, { termin: null }])(
    'wiersz %j to błąd, a nie kwota', async (pola) => {
      expect(await czytajWyslaneKwoty(atrapa({ data: [wiersz(pola)] }).client, T1)).toEqual({ ok: false, powod: 'blad' });
    });

  it('brak wysłanych kwot to pusta lista', async () => {
    expect(await czytajWyslaneKwoty(atrapa({ data: [] }).client, T1)).toEqual({ ok: true, kwoty: [] });
  });
});

describe('wszystkie wysłane wersje miesiąca, dla przypomnienia (Z-161)', () => {
  const WYSLANA = { wyslano_o: '2026-12-10T10:00:00Z' };

  it('pyta o jedną firmę, jeden miesiąc i tylko wysłane, a ostatnią wersję oddziela od wcześniejszych', async () => {
    const [w3, w2, w1] = [3, 2, 1].map((wersja) => wiersz({ ...WYSLANA, id: `k${wersja}`, wersja }));
    const { client, wywolania } = atrapa({ data: [w3, w2, w1] });
    expect(await czytajWyslaneWersje(client, T1, '2026-11')).toEqual({ ok: true, kwoty: [w3], wczesniejsze: [w2, w1] });
    expect(wywolania).toEqual(expect.arrayContaining([['eq', 'tenant_id', T1], ['eq', 'miesiac', '2026-11-01'], ['not', 'wyslano_o', 'is', null]]));
  });

  it.each<[string, unknown]>([
    ['wiersz poza kształtem', [wiersz({ ...WYSLANA, kwota_gr: '100' })]],
    ['odpowiedź, która nie jest listą', {}],
    // PostgREST ucina po 1000 wierszy, więc przy pełnej odpowiedzi nie wiadomo, czy nie brakuje zapłaconej wersji.
    ['pełna strona wierszy', Array.from({ length: 1000 }, (_, i) => wiersz({ ...WYSLANA, wersja: 1000 - i }))],
  ])('%s to błąd, a nie historia bez zmian', async (_n, data) => {
    expect(await czytajWyslaneWersje(atrapa({ data }).client, T1, '2026-11')).toEqual({ ok: false, powod: 'blad' });
  });

  it('błąd bazy to błąd', async () => {
    expect(await czytajWyslaneWersje(atrapa({ error: { code: 'XX000', message: 'awaria' } }).client, T1, '2026-11')).toEqual({ ok: false, powod: 'blad' });
  });
});

describe('00245: treść migracji', () => {
  const PLIK = 'supabase/migrations/00245_biuro_kwoty.sql';
  const kod = existsSync(PLIK) ? readFileSync(PLIK, 'utf8').replace(/--.*$/gm, '') : '';
  const cialo = (nazwa: string) =>
    new RegExp(`CREATE OR REPLACE FUNCTION public\\.${nazwa}\\([\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`).exec(kod)?.[0] ?? '';

  it.each([
    ['moje_wyslane_kwoty', '', 'get_current_tenant_id()'],
    ['biuro_zatwierdz_miesiac', 'UUID, DATE, JSONB', 'moi_klienci_biura()'],
    ['biuro_wyslij_kwoty', 'UUID[], DATE', 'moi_klienci_biura()'],
    ['klient_oznacz_zaplacone', 'UUID, BOOLEAN', 'has_org_role('],
  ])('%s: SECURITY DEFINER, pusty search_path, tylko dla zalogowanych, dostęp ze wspólnej funkcji', (nazwa, argumenty, dostep) => {
    expect(cialo(nazwa)).toMatch(/SECURITY DEFINER\s+SET search_path = ''/);
    expect(cialo(nazwa)).toContain(`public.${dostep}`);
    const podpis = `public.${nazwa}(${argumenty})`;
    expect(kod).toContain(`REVOKE ALL ON FUNCTION ${podpis} FROM PUBLIC, anon, authenticated, service_role;`);
    expect(kod).toContain(`GRANT EXECUTE ON FUNCTION ${podpis} TO authenticated;`);
  });

  it('sesja użytkownika dostaje do tabeli tylko odczyt', () => {
    expect(kod).toMatch(/ALTER TABLE public\.biuro_kwoty ENABLE ROW LEVEL SECURITY;/);
    expect(kod).toMatch(/REVOKE ALL ON public\.biuro_kwoty FROM PUBLIC, anon, authenticated;/);
    expect(kod.match(/GRANT [A-Z, ]+ ON public\.biuro_kwoty[^;]*;/g)).toEqual(['GRANT SELECT ON public.biuro_kwoty TO authenticated;']);
    expect(kod.match(/CREATE POLICY \w+ ON public\.biuro_kwoty\s+FOR \w+/g)?.every((p) => p.endsWith('FOR SELECT'))).toBe(true);
  });

  it('tax_settlements zostaje bez zmian', () => {
    expect(kod).not.toBe('');
    expect(kod).not.toContain('tax_settlements');
  });
});

describe('00271: treść migracji', () => {
  const PLIK = 'supabase/migrations/00271_biuro_kwota_z_programu.sql';
  const kod = existsSync(PLIK) ? readFileSync(PLIK, 'utf8').replace(/--.*$/gm, '') : '';

  it.each([
    ['biuro_wpisz_kwote', 'UUID, DATE, TEXT, BIGINT'],
    ['biuro_wycofaj_kwote', 'UUID, DATE, TEXT'],
    ['biuro_wyslij_kwoty', 'UUID[], DATE'],
    ['biuro_zatwierdz_miesiac', 'UUID, DATE, JSONB'],
  ])('%s: SECURITY DEFINER, pusty search_path, tylko dla zalogowanych, dostęp ze wspólnej funkcji', (nazwa, argumenty) => {
    const cialo = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${nazwa}\\([\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`).exec(kod)?.[0] ?? '';
    expect(cialo).toMatch(/SECURITY DEFINER\s+SET search_path = ''/);
    expect(cialo).toContain('public.moi_klienci_biura()');
    const podpis = `public.${nazwa}(${argumenty})`;
    expect(kod).toContain(`REVOKE ALL ON FUNCTION ${podpis} FROM PUBLIC, anon, authenticated, service_role;`);
    expect(kod).toContain(`GRANT EXECUTE ON FUNCTION ${podpis} TO authenticated;`);
  });
});

describe('00296: treść migracji (Z-178)', () => {
  const plik = readFileSync('supabase/migrations/00296_biuro_kwoty_policzone.sql', 'utf8');
  const bezKomentarzy = (tekst: string) => tekst.replace(/--.*$/gm, '');
  const kod = bezKomentarzy(plik);
  const zatwierdzenie = (sql: string) => /CREATE OR REPLACE FUNCTION public\.biuro_zatwierdz_miesiac\([\s\S]*?\$\$;/.exec(sql)![0];

  it('biuro_zatwierdz_miesiac to treść z 00271 z jednym nowym wywołaniem, po porównaniu z wpisanymi', () => {
    const WYWOLANIE = 'PERFORM public.biuro_sprawdz_policzone(v_user, v_biuro, p_tenant, p_miesiac, p_kwoty);';
    const linie = (tekst: string) => bezKomentarzy(tekst).split('\n').map((l) => l.trimEnd()).filter(Boolean);
    const nowe = linie(zatwierdzenie(plik));
    const dawne = linie(zatwierdzenie(readFileSync('supabase/migrations/00271_biuro_kwota_z_programu.sql', 'utf8')));
    const miejsce = nowe.indexOf(`  ${WYWOLANIE}`);
    expect(nowe.slice(0, miejsce).join('\n')).toContain("'amounts_changed'");
    expect(nowe.slice(0, miejsce).join('\n')).not.toContain('INSERT INTO');
    expect(nowe.toSpliced(miejsce, 1)).toEqual(dawne);
  });

  it('do wgrania przed wdrożeniem; tabelę widzi tylko klucz serwera, a funkcji sprawdzającej nie woła nikt z zewnątrz', () => {
    expect(plik).toContain('-- KIEDY WGRAĆ: PRZED wdrożeniem');
    expect(kod).toContain('ALTER TABLE public.biuro_kwoty_policzone ENABLE ROW LEVEL SECURITY;');
    expect(kod).toContain('REVOKE ALL ON public.biuro_kwoty_policzone FROM PUBLIC, anon, authenticated, service_role;');
    expect(kod).not.toContain('CREATE POLICY');
    expect(kod).toContain('REVOKE ALL ON FUNCTION public.biuro_sprawdz_policzone(UUID, UUID, UUID, DATE, JSONB) FROM PUBLIC, anon, authenticated, service_role;');
    expect(kod.match(/GRANT [^;]+;/g)).toEqual([
      'GRANT SELECT, INSERT, DELETE ON public.biuro_kwoty_policzone TO service_role;',
      'GRANT EXECUTE ON FUNCTION public.biuro_zatwierdz_miesiac(UUID, DATE, JSONB) TO authenticated;',
    ]);
    expect(kod.match(/SECURITY DEFINER\s+SET search_path = ''/g)).toHaveLength(2);
  });
});

describe('00297: treść migracji (Z-178, krok 2)', () => {
  const NR = '00297';
  const nazwa = `${NR}_biuro_kwota_programu_z_potwierdzeniem.sql`;
  const czytaj = (plik: string) => readFileSync(`supabase/migrations/${plik}`, 'utf8');
  const sprawdzenie = (sql: string) => /CREATE OR REPLACE FUNCTION public\.biuro_sprawdz_policzone\([\s\S]*?\$\$;/.exec(sql)![0].replace(/^\s*--.*\n/gm, '');

  it('po wdrożeniu; różni się od 00296 tylko tym, że kwota programu zawsze potrzebuje potwierdzenia', () => {
    const [krok1, krok2] = [czytaj('00296_biuro_kwoty_policzone.sql'), czytaj(nazwa)];
    expect(krok2).toContain('-- KIEDY WGRAĆ: PO wdrożeniu');
    expect(sprawdzenie(krok1)).toContain('z.potwierdzenie IS NOT NULL AND ');
    expect(sprawdzenie(krok2)).toBe(sprawdzenie(krok1).replace('z.potwierdzenie IS NOT NULL AND ', ''));
    expect(krok2.replace(/--.*$/gm, '')).not.toMatch(/\bGRANT\b/);
  });

  it('kontrola przed nocnym wdrożeniem przepuszcza obie razem: 00296 przed, 00297 po', () => {
    const wynik = spawnSync('node', ['scripts/ops/kontrola-migracji.mjs', '--plik', 'supabase/migrations/00296_biuro_kwoty_policzone.sql', `supabase/migrations/${nazwa}`], { encoding: 'utf8' });
    expect([wynik.status, wynik.stdout.trim().split('\n')]).toEqual([0, ['00296\tprzed\tOK', `${NR}\tpo\tOK`]]);
  });
});
