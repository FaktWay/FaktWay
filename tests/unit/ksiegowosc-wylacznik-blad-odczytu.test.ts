import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * KSW-01 (nocny zespół, 08.12.2026): błąd odczytu wyłącznika Księgowości to
 * „nie wiem”, a nie „ta część nie jest jeszcze dostępna dla tej firmy”.
 *
 * `czyKsiegowoscWlaczona` celowo rzuca przy błędzie odczytu flagi firmy albo
 * globalnego stopu (RP-WYL-01, F11-B6: „nie wiem” to nie „nie”), ale każda
 * ścieżka zapisu i pliku łapała ten wyjątek i zwracała zdanie o wyłączonym
 * module, bez śladu dla operatora. Klient z pilotażu słyszał, że rozliczenie,
 * ewidencja, KPiR albo VAT „nie są dla niego dostępne”.
 *
 * Niezmiennik dla każdego wejścia (16 miejsc w 5 plikach, 14 funkcji):
 * - błąd odczytu (flaga firmy albo globalny stop): odmowa ze zdaniem o błędzie
 *   odczytu (bez „dostępn…”), zgłoszenie w Sentry i żadnego innego zapytania
 *   do bazy (nic się nie zapisuje);
 * - obszar wyłączony (odczyt udany): odmowa ze zdaniem o niedostępności jak
 *   dotąd, bez zgłoszenia.
 * Atrapy tylko dla bazy (klient Supabase, odczyt flag globalnych), sesji i Sentry.
 */

const mocks = vi.hoisted(() => ({
  globalnyStop: vi.fn(),
  requireOrgRole: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: mocks.captureException, captureMessage: vi.fn() }));
vi.mock('@/lib/storage/r2', () => ({ downloadFromR2: vi.fn(), uploadToR2IfAbsent: vi.fn() }));
vi.mock('@/lib/feature-flags/global-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: mocks.globalnyStop,
}));
vi.mock('@/lib/supabase/auth-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/auth-context')>()),
  requireOrgRole: mocks.requireOrgRole,
}));

import type { SupabaseClient } from '@supabase/supabase-js';

import { pobierzUpoJpkAction, sprawdzStatusJpkAction, wyslijJpkV7mAction } from '@/app/actions/ksiegowosc-vat';
import { pobierzJpkEwp, pobierzJpkPkpir } from '@/lib/ksiegowosc/ewidencja-pliki';
import { dodajSpis, dodajWpisKpir, dodajWpisReczny, usunSpis, usunWpisReczny } from '@/lib/ksiegowosc/ewidencja-zapis';
import { dodajZaplateReczna, oznaczZaplacone, zatwierdzMiesiac } from '@/lib/ksiegowosc/ten-miesiac-zapis';
import { pobierzJpkV7m } from '@/lib/ksiegowosc/vat-plik';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const OSOBA = { imie: 'Jan', nazwisko: 'Testowy', dataUrodzenia: '1980-01-01' };

const NIEDOSTEPNE_ROZLICZENIE = 'Rozliczenie miesiąca nie jest jeszcze dostępne dla tej firmy.';
const NIEDOSTEPNA_EWIDENCJA = 'Ewidencja przychodów nie jest jeszcze dostępna dla tej firmy.';
const NIEDOSTEPNA_KPIR = 'KPiR w module księgowości jest chwilowo niedostępna dla tej firmy.';
const NIEDOSTEPNY_VAT = 'VAT w Księgowości nie jest jeszcze dostępny dla tej firmy.';

type Flaga = 'blad' | 'wylaczona';

/** Klient bazy: `tenant_feature_flags` z błędem albo z `false`; każde inne zapytanie jest zapisane (nie powinno paść). */
function fakeKlient(flaga: Flaga) {
  const zapytania: string[] = [];
  const wynikDla = (cel: string) =>
    cel === 'tenant_feature_flags'
      ? flaga === 'blad'
        ? { data: null, error: { code: 'XX000', message: 'terminating connection due to administrator command' } }
        : { data: { ksiegowosc_enabled: false }, error: null }
      : { data: null, error: { code: 'XX000', message: `nieoczekiwane zapytanie: ${cel}` } };
  const lancuch = (cel: string): unknown => {
    const wynik = wynikDla(cel);
    const proxy: unknown = new Proxy(function lancuchZapytania() {}, {
      get(_cel, klucz) {
        if (klucz === 'then') {
          return (ok: (v: unknown) => unknown, blad: (e: unknown) => unknown) => Promise.resolve(wynik).then(ok, blad);
        }
        if (klucz === 'maybeSingle' || klucz === 'single') return () => Promise.resolve(wynik);
        return () => proxy;
      },
    });
    return proxy;
  };
  const client = {
    from: (tabela: string) => {
      zapytania.push(tabela);
      return lancuch(tabela);
    },
    rpc: (nazwa: string) => {
      zapytania.push(`rpc:${nazwa}`);
      return lancuch(`rpc:${nazwa}`);
    },
  } as unknown as SupabaseClient;
  return { client, zapytania };
}

type Wynik = { success: boolean; error?: string };
interface Wejscie {
  nazwa: string;
  niedostepne: string;
  wywolaj: (client: SupabaseClient) => Promise<Wynik>;
}

const ctx = (client: SupabaseClient) => ({ client, tenantId: TENANT, userId: USER });
const akcja = <T,>(fn: () => Promise<T>) => async (client: SupabaseClient) => {
  mocks.requireOrgRole.mockResolvedValue({ supabase: client, tenantId: TENANT, user: { id: USER, email: 'jan@example.test' }, role: 'owner' });
  return (await fn()) as unknown as Wynik;
};

const WEJSCIA: Wejscie[] = [
  {
    nazwa: 'Ten miesiąc: zatwierdzenie miesiąca',
    niedostepne: NIEDOSTEPNE_ROZLICZENIE,
    wywolaj: (c) => zatwierdzMiesiac(ctx(c), { miesiac: '2026-10', skroty: {} }),
  },
  {
    nazwa: 'Ten miesiąc: oznaczenie zapłaty',
    niedostepne: NIEDOSTEPNE_ROZLICZENIE,
    wywolaj: (c) => oznaczZaplacone(ctx(c), { id: ID, zaplacone: false, data: null }),
  },
  {
    nazwa: 'Ten miesiąc: zapłata spoza wyliczenia',
    niedostepne: NIEDOSTEPNE_ROZLICZENIE,
    wywolaj: (c) =>
      dodajZaplateReczna(ctx(c), { zaMiesiac: '2026-10', rodzaj: 'zdrowotna', kwota: '381,78', bezFp: '', dataZaplaty: '2026-11-10', tylkoWlasciciel: true }),
  },
  {
    nazwa: 'Ewidencja: dodanie wpisu ręcznego',
    niedostepne: NIEDOSTEPNA_EWIDENCJA,
    wywolaj: (c) =>
      dodajWpisReczny(ctx(c), { rodzaj: 'raport_kasy', dataPrzychodu: '2026-10-20', dokument: 'RK/10', kwota: '123,45', stawkaPb: 850, opis: null }),
  },
  {
    nazwa: 'Ewidencja: usunięcie wpisu ręcznego',
    niedostepne: NIEDOSTEPNA_EWIDENCJA,
    wywolaj: (c) => usunWpisReczny(ctx(c), ID),
  },
  {
    nazwa: 'Ewidencja: plik JPK_EWP',
    niedostepne: NIEDOSTEPNA_EWIDENCJA,
    wywolaj: (c) => pobierzJpkEwp(ctx(c), { rok: 2026, doMiesiaca: 10, ...OSOBA }),
  },
  {
    nazwa: 'KPiR: dodanie wpisu',
    niedostepne: NIEDOSTEPNA_KPIR,
    wywolaj: (c) =>
      dodajWpisKpir(ctx(c), { rodzaj: 'inny', dataPrzychodu: '2026-10-20', dokument: 'KO/1', kwota: '200,00', kolumna: 'k13', opis: 'Opłata' }),
  },
  {
    nazwa: 'KPiR: dodanie spisu z natury',
    niedostepne: NIEDOSTEPNA_KPIR,
    wywolaj: (c) => dodajSpis(ctx(c), { data: '2025-12-31', kwota: '4500,00', opis: 'Na początek roku' }),
  },
  {
    nazwa: 'KPiR: usunięcie spisu z natury',
    niedostepne: NIEDOSTEPNA_KPIR,
    wywolaj: (c) => usunSpis(ctx(c), ID),
  },
  {
    nazwa: 'KPiR: plik JPK_PKPIR',
    niedostepne: NIEDOSTEPNA_KPIR,
    wywolaj: (c) => pobierzJpkPkpir(ctx(c), { rok: 2026, doMiesiaca: 10, ...OSOBA }),
  },
  {
    nazwa: 'VAT: plik JPK_V7M',
    niedostepne: NIEDOSTEPNY_VAT,
    wywolaj: (c) => pobierzJpkV7m(ctx(c), { miesiac: '2026-10', nadwyzka: 50, ...OSOBA, email: 'jan@example.test' }),
  },
  {
    nazwa: 'VAT: wysyłka JPK_V7M (akcja)',
    niedostepne: NIEDOSTEPNY_VAT,
    wywolaj: akcja(() => wyslijJpkV7mAction({ miesiac: '2026-10', nadwyzka: 50, ...OSOBA, email: 'jan@example.test', kwotaGr: 1_000_000 }, TENANT)),
  },
  {
    nazwa: 'VAT: sprawdzenie statusu wysyłki (akcja)',
    niedostepne: NIEDOSTEPNY_VAT,
    wywolaj: akcja(() => sprawdzStatusJpkAction({ id: ID })),
  },
  {
    nazwa: 'VAT: pobranie UPO wysyłki (akcja)',
    niedostepne: NIEDOSTEPNY_VAT,
    wywolaj: akcja(() => pobierzUpoJpkAction({ id: ID })),
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.globalnyStop.mockResolvedValue(false);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-14T09:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('KSW-01: błąd odczytu wyłącznika Księgowości to nie „niedostępne dla tej firmy”', () => {
  for (const wejscie of WEJSCIA) {
    it(`${wejscie.nazwa}: błąd odczytu flagi firmy daje zdanie o błędzie odczytu, zgłoszenie i nic poza odczytem flagi`, async () => {
      const { client, zapytania } = fakeKlient('blad');
      const wynik = await wejscie.wywolaj(client);

      expect(wynik.success).toBe(false);
      expect(wynik.error).not.toBe(wejscie.niedostepne);
      expect(wynik.error).not.toMatch(/dostępn/);
      expect(wynik.error).toMatch(/^Nie udało się sprawdzić/);
      expect(mocks.captureException).toHaveBeenCalledTimes(1);
      expect(mocks.captureException.mock.calls[0]?.[1]).toMatchObject({ tags: { area: 'ksiegowosc.wylacznik' }, extra: { tenantId: TENANT } });
      expect(zapytania).toEqual(['tenant_feature_flags']);
    });

    it(`${wejscie.nazwa}: błąd odczytu globalnego stopu daje to samo i nie pyta bazy o nic więcej`, async () => {
      mocks.globalnyStop.mockRejectedValue(new Error('Nie można odczytać flagi killKsiegowosc'));
      const { client, zapytania } = fakeKlient('wylaczona');
      const wynik = await wejscie.wywolaj(client);

      expect(wynik.success).toBe(false);
      expect(wynik.error).not.toMatch(/dostępn/);
      expect(wynik.error).toMatch(/^Nie udało się sprawdzić/);
      expect(mocks.captureException).toHaveBeenCalledTimes(1);
      expect(zapytania).toEqual([]);
    });

    it(`${wejscie.nazwa}: obszar wyłączony (odczyt udany) daje zdanie o niedostępności jak dotąd, bez zgłoszenia`, async () => {
      const { client, zapytania } = fakeKlient('wylaczona');
      const wynik = await wejscie.wywolaj(client);

      expect(wynik).toMatchObject({ success: false, error: wejscie.niedostepne });
      expect(mocks.captureException).not.toHaveBeenCalled();
      expect(zapytania).toEqual(['tenant_feature_flags']);
    });
  }
});

/**
 * Pomocnicy zwracają stan z trzech (napis), nie boolean: `if (!(await pomocnik(…)))`
 * skompilowałoby się, a przepuściło każdy stan. Pilnujemy źródła pięciu plików.
 */
describe('KSW-01: pomocnicy wyłącznika nie są używani jak boolean', () => {
  const PLIKI = [
    'lib/ksiegowosc/ten-miesiac-zapis.ts',
    'lib/ksiegowosc/ewidencja-pliki.ts',
    'lib/ksiegowosc/ewidencja-zapis.ts',
    'lib/ksiegowosc/vat-plik.ts',
    'app/actions/ksiegowosc-vat.ts',
  ];
  it.each(PLIKI)('%s: każde wywołanie pomocnika porównuje stan z „wlaczony”, bez `!(await …)`', (plik) => {
    const zrodlo = readFileSync(join(process.cwd(), plik), 'utf8');
    expect(zrodlo).not.toMatch(/!\(await (wlaczony|wlaczona|kpirWlaczona|wlaczonyVat|stanEwidencji|stanKpir|stanVat|stanObszaru)\(/);
    expect(zrodlo).toMatch(/!== 'wlaczony'/);
  });
});
