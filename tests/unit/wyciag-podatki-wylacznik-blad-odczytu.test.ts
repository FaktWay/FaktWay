import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import iconv from 'iconv-lite';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { mikrorachunekZNip } from '@/lib/ksiegowosc/mikrorachunek';
import { nrbZNumeruBankuIRachunku } from '@/lib/import/bank/rachunek';

/**
 * KSW-02 (dziennik nocnego zespołu, noc 2026-12-08; ten sam błąd co KSW-01 w
 * #1087, szósty pomocnik). `czyKsiegowoscWlaczona` rzuca przy błędzie odczytu
 * flagi firmy albo globalnego stopu, bo „nie wiem” to nie „nie” (RP-WYL-01).
 * `zaplatyZWyciaguWlaczone` łapało ten wyjątek i odpowiadało „wyłączony”, więc:
 * - wgranie wyciągu po cichu pomijało przelewy do ZUS i urzędu, bez
 *   `taxUnavailable` (klient nie wie, że ma wgrać plik jeszcze raz);
 * - potwierdzenie i cofnięcie zapłaty mówiły „nie jest dostępne dla tej firmy”;
 * - sekcja „Zapłaty do ZUS i urzędu skarbowego” na ekranie „Bank” znikała;
 * i nic nie trafiało do Sentry.
 *
 * Niezmiennik dla każdego wejścia (wgranie, potwierdzenie, cofnięcie, ekran)
 * i każdego źródła błędu (flaga firmy, globalny stop): błąd odczytu wyłącznika
 * nigdy nie wygląda jak wyłączony moduł, nic się nie zapisuje (bez RPC zapłat),
 * klient dostaje zdanie z tym, co zrobić, a operator zgłoszenie w Sentry.
 * Wyłączony moduł zostaje jak dotąd (kontrola obok, bez Sentry).
 *
 * Prawdziwe akcje serwerowe, prawdziwe `czytajPrzelewyPodatkowe` i prawdziwy
 * wyłącznik; atrapy tylko dla sesji, RPC, odczytów z bazy i globalnej flagi
 * (jak `wyciag-podatki-akcje.test.ts` i `wyciag-podatki-dane.test.ts`).
 */

const m = vi.hoisted(() => ({
  rpc: vi.fn(),
  requireOrgRole: vi.fn(),
  invalidate: vi.fn(),
  revalidate: vi.fn(),
  globalStop: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }));
vi.mock('@/lib/cache/invalidation', () => ({ invalidateTenantDashboard: m.invalidate }));
vi.mock('@sentry/nextjs', () => ({ captureException: m.captureException }));
// Globalny stop księgowości czyta się rozstrzygająco (F11-B6, #553):
// `czyKsiegowoscWlaczona` woła `getGlobalFlagForExecution`, więc atrapa ma obie.
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: m.globalStop,
  getGlobalFlagForExecution: m.globalStop,
}));
vi.mock('@/lib/supabase/auth-context', () => {
  class ActionAuthError extends Error {}
  return { ActionAuthError, requireOrgRole: m.requireOrgRole };
});

const { importBankStatementAction, confirmBankTaxPaymentAction, undoBankTaxPaymentAction } = await import('@/app/actions/bank-statement');
const { czytajPrzelewyPodatkowe } = await import('@/lib/import/bank/podatki-dane');

const TENANT = '22222222-2222-4222-8222-222222222222';
const OPERATION = '66666666-6666-4666-8666-666666666666';
const SPOLECZNE = '77777777-7777-4777-8777-777777777771';
const NIP = '1234563218';
const MIKRO = mikrorachunekZNip(NIP)!;
const NRS = nrbZNumeruBankuIRachunku('60000002', '0260123456789012')!.slice(2);
const RACHUNEK = '61109010140000071219812874';

/** Stan atrapy bazy: flaga firmy (włączona, wyłączona albo błąd odczytu), NIP, ustawienia podatkowe. */
const db = { flaga: true as boolean | 'blad' };

function wynik(table: string) {
  if (table === 'tenant_feature_flags') {
    if (db.flaga === 'blad') return { data: null, error: { code: 'XX000', message: 'awaria odczytu' } };
    return { data: { ksiegowosc_enabled: db.flaga }, error: null };
  }
  if (table === 'tenants') return { data: { nip: NIP }, error: null };
  if (table === 'tax_profiles') {
    return {
      data: [{ id: 'p1', valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'pelny', zus_od: null, chorobowe: false, najem: false, nrs_zus: NRS }],
      error: null,
    };
  }
  throw new Error(`nieoczekiwana tabela ${table}`);
}

function from(table: string) {
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'order', 'limit', 'in', 'range']) chain[method] = () => chain;
  chain.maybeSingle = async () => wynik(table);
  chain.single = async () => wynik(table);
  chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve().then(() => wynik(table)).then(resolve, reject);
  return chain;
}

const client = { rpc: m.rpc, from };

/** Wyciąg CSV PKO BP (Elixir): wpływ, przelew do ZUS, przelew na mikrorachunek. */
const ELIXIR = [
  `111,20261015,123000,11402004,10901014,"PL27114020040000300201355387","${RACHUNEK}","NABYWCA SP. Z O.O.|||","|||",00000000,10901014,"FV/1/10/2026|||","","3370523300000016","",""`,
  `222,20261015,200000,10901014,60000002,"PL${NRS}","${RACHUNEK}","ZUS|||","|||",00000000,60000002,"SKLADKI 09/2026|||","","3170516000000251","",""`,
  `222,20261015,123400,10901014,10100071,"PL${MIKRO}","${RACHUNEK}","URZAD SKARBOWY|||","|||",00000000,10100071,"/TI/N${NIP}/OKR/26M09/SFP/PPE/|||","","3170516000000252","",""`,
].join('\r\n');

function plik(text: string): FormData {
  const form = new FormData();
  form.set('file', new File([new Uint8Array(iconv.encode(text, 'win1250'))], 'wyciag.txt'));
  return form;
}

const ZRODLA_BLEDU = [
  ['flaga firmy', () => { db.flaga = 'blad'; }],
  ['globalny stop', () => { m.globalStop.mockRejectedValue(new Error('awaria odczytu globalnej flagi')); }],
] as const;

/** Zdanie o wyłączonym module (`TAX_UNAVAILABLE`): przy błędzie odczytu nie wolno go pokazać. */
const WYLACZONY = 'nie jest dostępne';

/** Zgłoszenie dla operatora: wyjątek wyłącznika z tagiem obszaru i firmą, bez danych osobowych. */
const ZGLOSZENIE = [expect.any(Error), { tags: { area: 'bank.zaplaty-podatkow' }, extra: { tenantId: TENANT, obszar: 'ten_miesiac' } }] as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-09T10:00:00Z'));
  db.flaga = true;
  m.globalStop.mockResolvedValue(false);
  m.requireOrgRole.mockResolvedValue({ supabase: client, tenantId: TENANT, user: { id: 'u' }, role: 'owner' });
});

describe('KSW-02: błąd odczytu wyłącznika zapłat z wyciągu to „nie wiem”, nie „wyłączony”', () => {
  describe.each(ZRODLA_BLEDU)('błąd odczytu: %s', (_zrodlo, ustawBlad) => {
    it('wgranie wyciągu: wpływ wchodzi, przelewów podatkowych nie zgadujemy i mówimy o tym (taxUnavailable), zgłoszenie w Sentry', async () => {
      ustawBlad();
      m.rpc.mockResolvedValue({ data: { status: 'imported', received: 1, inserted: 1, duplicates: 0, tax_inserted: 0 }, error: null });

      const result = await importBankStatementAction(plik(ELIXIR));

      expect(m.rpc).toHaveBeenCalledTimes(1);
      const ops = m.rpc.mock.calls[0]![1].p_operations as Array<{ tax_kind?: string }>;
      expect(ops).toHaveLength(1);
      expect(ops[0]).not.toHaveProperty('tax_kind');
      expect(result).toMatchObject({ success: true, inserted: 1, taxUnavailable: true });
      expect(m.captureException).toHaveBeenCalledWith(...ZGLOSZENIE);
    });

    it('potwierdzenie zapłaty: odmowa bez RPC, ze zdaniem o błędzie odczytu zamiast „nie jest dostępne”, zgłoszenie w Sentry', async () => {
      ustawBlad();

      const result = await confirmBankTaxPaymentAction({ operationId: OPERATION, settlementIds: [SPOLECZNE], matchKind: 'amount' }, TENANT);

      expect(m.rpc).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      const error = result.success ? '' : result.error;
      expect(error).not.toContain(WYLACZONY);
      expect(error).toContain('Nie udało się sprawdzić');
      expect(error).toContain('nic się nie zmieniło');
      expect(m.captureException).toHaveBeenCalledWith(...ZGLOSZENIE);
    });

    it('cofnięcie zapłaty: odmowa bez RPC, ze zdaniem o błędzie odczytu zamiast „nie jest dostępne”, zgłoszenie w Sentry', async () => {
      ustawBlad();

      const result = await undoBankTaxPaymentAction(OPERATION, TENANT);

      expect(m.rpc).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      const error = result.success ? '' : result.error;
      expect(error).not.toContain(WYLACZONY);
      expect(error).toContain('Nie udało się sprawdzić');
      expect(error).toContain('nic się nie zmieniło');
      expect(m.captureException).toHaveBeenCalledWith(...ZGLOSZENIE);
    });

    it('ekran „Bank”: sekcja nie znika, tylko pokazuje komunikat błędu (bez odczytu przelewów), zgłoszenie w Sentry', async () => {
      ustawBlad();

      const dane = await czytajPrzelewyPodatkowe(client as never, TENANT);

      expect(dane).not.toBeNull();
      expect(dane).toEqual({ ok: false, error: expect.stringContaining('Nie udało się wczytać przelewów') });
      expect(m.rpc).not.toHaveBeenCalled();
      expect(m.captureException).toHaveBeenCalledWith(...ZGLOSZENIE);
    });
  });

  describe('kontrola: moduł naprawdę wyłączony zostaje jak dotąd (bez Sentry)', () => {
    beforeEach(() => {
      db.flaga = false;
    });

    it('wgranie: tylko wpływ, bez taxUnavailable', async () => {
      m.rpc.mockResolvedValue({ data: { status: 'imported', received: 1, inserted: 1, duplicates: 0, tax_inserted: 0 }, error: null });
      const result = await importBankStatementAction(plik(ELIXIR));
      expect(m.rpc.mock.calls[0]![1].p_operations).toHaveLength(1);
      expect(result).not.toHaveProperty('taxUnavailable');
      expect(m.captureException).not.toHaveBeenCalled();
    });

    it('potwierdzenie i cofnięcie: „nie jest dostępne”, bez RPC', async () => {
      const potwierdzenie = await confirmBankTaxPaymentAction({ operationId: OPERATION, settlementIds: [SPOLECZNE], matchKind: 'amount' }, TENANT);
      const cofniecie = await undoBankTaxPaymentAction(OPERATION, TENANT);
      expect(potwierdzenie).toEqual({ success: false, error: expect.stringContaining(WYLACZONY) });
      expect(cofniecie).toEqual({ success: false, error: expect.stringContaining(WYLACZONY) });
      expect(m.rpc).not.toHaveBeenCalled();
      expect(m.captureException).not.toHaveBeenCalled();
    });

    it('ekran: brak sekcji (null), bez odczytu przelewów', async () => {
      expect(await czytajPrzelewyPodatkowe(client as never, TENANT)).toBeNull();
      expect(m.rpc).not.toHaveBeenCalled();
      expect(m.captureException).not.toHaveBeenCalled();
    });
  });

  /**
   * Pułapka po zmianie typu: nazwę `zaplatyZWyciaguWlaczone` przypina graf
   * NZ-WYL-01, a wynik to napis z trzech stanów. `!(await …)` albo
   * `if (await …)` dalej się kompiluje, a niepusty napis `'wylaczony'` byłby
   * wtedy „włączony”. Każde wywołanie w kodzie aplikacji porównuje więc stan
   * wprost (`stan === 'blad'`, `stan !== 'wlaczony'`).
   */
  it('żadne wywołanie nie traktuje stanu jak wartości logicznej', () => {
    const korzen = process.cwd();
    const pliki: string[] = [];
    const idz = (katalog: string) => {
      for (const nazwa of readdirSync(join(korzen, katalog))) {
        const sciezka = `${katalog}/${nazwa}`;
        if (statSync(join(korzen, sciezka)).isDirectory()) idz(sciezka);
        else if (/\.tsx?$/.test(nazwa)) pliki.push(sciezka);
      }
    };
    for (const katalog of ['app', 'lib', 'components']) idz(katalog);

    const wywolania: string[] = [];
    const logiczne: string[] = [];
    for (const plik of pliki) {
      const zrodlo = readFileSync(join(korzen, plik), 'utf8');
      if (!zrodlo.includes('zaplatyZWyciaguWlaczone(')) continue;
      for (const linia of zrodlo.split('\n')) {
        if (!/zaplatyZWyciaguWlaczone\(/.test(linia) || /export async function zaplatyZWyciaguWlaczone/.test(linia)) continue;
        wywolania.push(`${plik}: ${linia.trim()}`);
        if (!/=\s*await zaplatyZWyciaguWlaczone\(/.test(linia)) logiczne.push(`${plik}: ${linia.trim()}`);
      }
    }
    expect(wywolania.length).toBeGreaterThanOrEqual(4);
    expect(logiczne).toEqual([]);
  });
});
