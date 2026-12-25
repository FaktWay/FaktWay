import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Reset danych biura demo (Z-041) bez bazy: odmowy zadania, zlecenie i ocena stanu.
 * Pełna droga na prawdziwej bazie i kolejce: `tests/rls-biuro-demo-reset.test.ts`.
 */
const m = vi.hoisted(() => ({
  admin: null as unknown,
  /** Wynik zapytania o blokadę przebiegu i o czekające zadanie. */
  blokadaWolna: true,
  czeka: false,
  /** `killKsiegowosc` */
  ksiegowoscStoi: false,
  zapytania: [] as string[],
  wyslane: [] as unknown[],
}));
const tx = {
  executeSql: async (sql: string) => {
    m.zapytania.push(sql);
    if (sql.includes('pg_try_advisory')) return { rows: [{ wolne: m.blokadaWolna }] };
    return { rows: sql.includes('.job') && m.czeka ? [{}] : [] };
  },
};
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: async (flaga: string) => flaga === 'killKsiegowosc' && m.ksiegowoscStoi }));
vi.mock('@/lib/jobs/enqueue', () => ({
  withJobsTransaction: (praca: (t: typeof tx) => Promise<unknown>) => praca(tx),
  sendJobEvent: async (zdarzenie: unknown, opcje: { inTransaction: (t: typeof tx) => Promise<void> }) => {
    await opcje.inTransaction(tx);
    m.wyslane.push(zdarzenie);
    return { ids: ['1'] };
  },
}));

import { ocenStanResetu, zlecResetDemo, type OstatniReset } from '@/lib/jobs/biuro-demo-reset';
import { runBiuroDemoReset } from '@/lib/jobs/runners/biuro-demo-reset';

/** Baza, która zapisuje każde wywołanie. Czyta się z niej tylko wiersz biura i konta. */
function baza(biuro: { demo: boolean } | null, konta = true) {
  const wywolania: string[] = [];
  const tabela = (nazwa: string) => {
    const lancuch: Record<string, unknown> = {};
    for (const metoda of ['select', 'eq', 'in', 'update', 'upsert', 'insert', 'delete', 'or', 'limit']) {
      lancuch[metoda] = () => {
        wywolania.push(`${nazwa}.${metoda}`);
        return lancuch;
      };
    }
    lancuch.maybeSingle = async () => ({ data: biuro, error: null });
    return lancuch;
  };
  m.admin = {
    from: tabela,
    auth: { admin: { getUserById: async (id: string) => (konta ? { data: { user: { id } }, error: null } : { data: { user: null }, error: { status: 404, message: 'brak' } }) } },
  };
  return { zapisy: () => wywolania.filter((w) => /\.(update|upsert|insert|delete)$/.test(w)), wywolania };
}

beforeEach(() => {
  Object.assign(m, { blokadaWolna: true, czeka: false, ksiegowoscStoi: false, zapytania: [], wyslane: [] });
  vi.stubEnv('KSEF_ENV', 'test');
});
afterEach(() => vi.unstubAllEnvs());

describe('zadanie resetu odmawia, zanim cokolwiek zmieni', () => {
  it.each([
    ['znacznik produkcji', { APP_ENV: 'production' }],
    ['serwer bez oznaczenia środowiska', { NODE_ENV: 'production', APP_ENV: '', NEXT_PUBLIC_APP_ENV: '' }],
  ])('%s: ani jednego zapytania do bazy', async (_opis, env) => {
    for (const [nazwa, wartosc] of Object.entries(env)) vi.stubEnv(nazwa, wartosc);
    const { wywolania } = baza({ demo: true });
    await expect(runBiuroDemoReset({})).rejects.toThrow('nie działa na produkcji');
    expect([...wywolania, ...m.zapytania]).toEqual([]);
  });

  it.each([
    ['biuro z demo = false', { demo: false }, true, 'nie ma ono znacznika demo'],
    ['brak biura', null, true, 'Nie ma biura demo'],
    ['brak konta logowania', { demo: true }, false, 'Brakuje konta „Konto Demo”'],
  ])('%s: żadnego zapisu ani usunięcia', async (_opis, biuro, konta, komunikat) => {
    const { zapisy } = baza(biuro, konta);
    await expect(runBiuroDemoReset({})).rejects.toThrow(komunikat);
    expect(zapisy()).toEqual([]);
  });

  it('globalny stop księgowości: żadnego zapisu ani usunięcia', async () => {
    m.ksiegowoscStoi = true;
    const { zapisy } = baza({ demo: true });
    await expect(runBiuroDemoReset({})).rejects.toThrow('killKsiegowosc');
    expect(zapisy()).toEqual([]);
  });

  it('poprzedni przebieg jeszcze pisze: żadnego zapytania o dane', async () => {
    m.blokadaWolna = false;
    const { wywolania } = baza({ demo: true });
    await expect(runBiuroDemoReset({})).rejects.toThrow('Poprzedni reset danych demo jeszcze trwa');
    expect(wywolania).toEqual([]);
  });

  it('miesiąc, który się jeszcze nie skończył: odmowa przed zapytaniem do bazy', async () => {
    const { wywolania } = baza({ demo: true });
    await expect(runBiuroDemoReset({ miesiac: '2099-01' })).rejects.toThrow('zakończony miesiąc');
    expect(wywolania).toEqual([]);
  });
});

describe('zlecenie resetu', () => {
  it('wysyła jedno zadanie, a gdy poprzednie czeka albo trwa, żadnego', async () => {
    expect(await zlecResetDemo('2026-10')).toBe('zlecony');
    expect(m.wyslane).toEqual([{ name: 'biuro/demo-reset.requested', data: { miesiac: '2026-10' } }]);
    // Blokada przed pytaniem o kolejkę: inaczej dwa kliknięcia naraz widzą ją pustą.
    expect(m.zapytania[0]).toContain('pg_advisory_xact_lock');
    m.czeka = true;
    expect(await zlecResetDemo('2026-10')).toBe('trwa');
    expect(m.wyslane).toHaveLength(1);
  });

  it('zły zapis miesiąca nie trafia do kolejki', async () => {
    await expect(zlecResetDemo('2026-13')).rejects.toThrow('RRRR-MM');
    expect(m.wyslane).toEqual([]);
  });
});

describe('stan resetu dla ekranu', () => {
  const zadanie = (o: Partial<OstatniReset>): OstatniReset => ({
    state: 'completed', utworzone: '2026-12-25T10:00:00Z', zakonczone: '2026-12-25T10:00:07Z', wynik: 'succeeded', powod: null, ...o,
  });
  const o = '2026-12-25T10:00:07.000Z';
  const PRZERWANY = 'Reset został przerwany. Uruchom go jeszcze raz.';

  it.each([
    ['nikt nie resetował', undefined, { stan: 'brak' }],
    ['czeka', zadanie({ state: 'created', zakonczone: null, wynik: null }), { stan: 'trwa', od: '2026-12-25T10:00:00.000Z' }],
    ['pracuje', zadanie({ state: 'active', zakonczone: null, wynik: null }), { stan: 'trwa', od: '2026-12-25T10:00:00.000Z' }],
    ['wznowienie po przerwanym', zadanie({ state: 'retry', zakonczone: null, wynik: 'failed' }), { stan: 'trwa', od: '2026-12-25T10:00:00.000Z' }],
    ['udany', zadanie({}), { stan: 'gotowe', o }],
    ['błąd zadania', zadanie({ wynik: 'failed', powod: 'Niczego nie usuwam.' }), { stan: 'blad', o, powod: 'Niczego nie usuwam.' }],
    ['porzucony przez workera, choć wcześniejszy przebieg się udał', zadanie({ state: 'failed' }), { stan: 'blad', o, powod: PRZERWANY }],
    ['skończony bez wpisu o wyniku', zadanie({ wynik: null }), { stan: 'blad', o, powod: PRZERWANY }],
  ])('%s', (_opis, wejscie, wynik) => {
    expect(ocenStanResetu(wejscie)).toEqual(wynik);
  });
});
