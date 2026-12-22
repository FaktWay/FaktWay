import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rachunekZaslepki, zaslepkaSprawdzeniaRachunku } from '@/lib/e2e/uslugi-zewnetrzne';
import { nrb } from '@/lib/expenses/elixir0';
import { normalizujRachunekFirmy } from '@/lib/expenses/rachunek-firmy';
import { fetchNbpTablesBefore, nbpRateForCost } from '@/lib/nbp/client';
import { checkVatInVies } from '@/lib/validation/vies-client';
import {
  checkBankAccountAssignment,
  checkBankAccountInWhitelist,
  checkNipInWhitelist,
} from '@/lib/validation/whitelist-client';
import { validateIban, validateNipChecksum } from '@/lib/xml/invoice-calculator';

import * as wyrocznia from '../filtr/wyrocznia/terminy';

/**
 * Z-001: nocny pełny zestaw E2E nie może zależeć od VIES, białej listy MF
 * i NBP. Zmienna `USLUGI_ZEWNETRZNE=zaslepki` włącza stałe odpowiedzi bez
 * sieci. Poza środowiskiem testowym zmienna to błąd, nie ciche przełączenie.
 */

const ENV_KEYS = ['USLUGI_ZEWNETRZNE', 'NODE_ENV', 'APP_ENV', 'NEXT_PUBLIC_APP_ENV', 'VERCEL_ENV'] as const;
const saved: Record<string, string | undefined> = {};
// `process.env.NODE_ENV` jest w typach Next tylko do odczytu; w Node da się go zmienić.
const env = process.env as Record<string, string | undefined>;
const fetchMock = vi.fn(() => {
  throw new Error('zaślepka nie może wołać sieci');
});

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const key of ENV_KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else env[key] = values[key];
  }
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  // Jak w nocy: build produkcyjny z jawnym znacznikiem środowiska testowego.
  setEnv({ USLUGI_ZEWNETRZNE: 'zaslepki', NODE_ENV: 'production', APP_ENV: 'test' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else env[key] = saved[key];
  }
});

describe('VIES w trybie zaślepek', () => {
  it('odpowiada bez fetch i tak samo dla tego samego wejścia', async () => {
    const first = await checkVatInVies('DE', '123456789');
    const second = await checkVatInVies('de', '123 456 789');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(first).toEqual(second);
    expect(first).toMatchObject({ success: true, countryCode: 'DE', vatNumber: '123456789', isValid: true });
  });

  it('zły format dalej odrzuca przed zaślepką', async () => {
    const result = await checkVatInVies('US', '123456789');
    expect(result).toMatchObject({ success: false, errorCode: 'INVALID_FORMAT' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('biała lista MF w trybie zaślepek', () => {
  it('search/nip: bez fetch, stała odpowiedź, czynny podatnik z rachunkiem', async () => {
    const first = await checkNipInWhitelist('1234567890', '2026-12-01');
    const second = await checkNipInWhitelist('123-456-78-90', '2026-12-01');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(first).toEqual(second);
    expect(first).toMatchObject({ success: true, nip: '1234567890', vatStatus: 'active' });
    if (!first.success) throw new Error('oczekiwany sukces');
    expect(first.bankAccounts).toHaveLength(1);
    expect(first.bankAccounts[0]).toMatch(/^\d{26}$/);
  });

  it('rachunek z zaślepki jest w wykazie, inny nie', async () => {
    const found = await checkNipInWhitelist('1234567890', '2026-12-01');
    if (!found.success) throw new Error('oczekiwany sukces');
    const own = await checkBankAccountInWhitelist('1234567890', `PL${found.bankAccounts[0]}`, '2026-12-01');
    const other = await checkBankAccountInWhitelist('1234567890', '99999999999999999999999999', '2026-12-01');
    expect(own.status).toBe('in_list');
    expect(other.status).toBe('not_in_list');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('check: bez fetch, stała odpowiedź z numerem zapytania', async () => {
    const found = await checkNipInWhitelist('1234567890', '2026-12-01');
    if (!found.success) throw new Error('oczekiwany sukces');
    const account = found.bankAccounts[0];
    const first = await checkBankAccountAssignment('1234567890', account, '2026-12-01');
    const second = await checkBankAccountAssignment('1234567890', account, '2026-12-01');
    const other = await checkBankAccountAssignment('1234567890', '99999999999999999999999999', '2026-12-01');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(first).toEqual(second);
    expect(first).toMatchObject({ status: 'assigned' });
    expect(other).toMatchObject({ status: 'not_assigned' });
    if (first.status === 'error') throw new Error('oczekiwany wynik');
    expect(first.requestId).not.toBe('');
  });
});

/**
 * Z-009: rachunek z zaślepki trafia do ścieżek, które sprawdzają cyfry
 * kontrolne NRB (rachunek firmy, plik przelewów), a odpowiedź `check` do
 * dziennika jako dowód, więc oba mają mieć kształt prawdziwych danych.
 */
describe('rachunek i odpowiedź wykazu z zaślepki jak prawdziwe (Z-009)', () => {
  // Zmyślone NIP-y z poprawną cyfrą kontrolną.
  const NIPY = ['1111111111', '2222222222', '1000000006', '9876543210', '5550001119', '7000000009', '9000000016'];

  it.each(NIPY)('NIP %s: rachunek ma 26 cyfr i poprawne cyfry kontrolne', (nip) => {
    expect(validateNipChecksum(nip)).toBe(true);
    const account = rachunekZaslepki(nip);
    expect(account).toMatch(/^\d{26}$/);
    expect(validateIban(account)).toBe(true);
    expect(validateIban(`PL${account}`)).toBe(true);
    // Prawdziwe wejścia aplikacji: plik przelewów i rachunek firmy w Ustawieniach.
    expect(nrb(account)).toBe(account);
    expect(nrb(`PL${account}`)).toBe(account);
    expect(normalizujRachunekFirmy(`PL${account}`)).toBe(account);
    expect(rachunekZaslepki(nip)).toBe(account);
  });

  it('każdy z 2000 numerów 10-cyfrowych daje poprawny rachunek, także z cyframi kontrolnymi od zera', () => {
    let zeroNaPoczatku = 0;
    for (let i = 0; i < 2000; i++) {
      const account = rachunekZaslepki(String(1_000_000_000 + i * 4_321_987));
      expect(nrb(account), account).toBe(account);
      if (account.startsWith('0')) zeroNaPoczatku++;
    }
    expect(zeroNaPoczatku).toBeGreaterThan(0);
  });

  it('różne NIP-y mają różne rachunki', () => {
    expect(new Set(NIPY.map(rachunekZaslepki)).size).toBe(NIPY.length);
  });

  it.each(NIPY)('NIP %s: jego rachunek jest przypisany, rachunek innej firmy nie', (nip) => {
    const other = NIPY.find((n) => n !== nip)!;
    expect(zaslepkaSprawdzeniaRachunku(nip, rachunekZaslepki(nip), '2026-12-01').status).toBe('assigned');
    expect(zaslepkaSprawdzeniaRachunku(nip, rachunekZaslepki(other), '2026-12-01').status).toBe('not_assigned');
  });

  it('requestDateTime ma format odpowiedzi MF: DD-MM-RRRR GG:MM:SS', async () => {
    const result = await checkBankAccountAssignment(NIPY[0], rachunekZaslepki(NIPY[0]), '2026-12-01');
    if (result.status === 'error') throw new Error('oczekiwany wynik');
    expect(result.requestDateTime).toMatch(/^\d{2}-\d{2}-\d{4} \d{2}:\d{2}:\d{2}$/);
    expect(result.requestDateTime).toBe('01-12-2026 00:00:00');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('NBP w trybie zaślepek', () => {
  it('tabele bez fetch, stałe dla tego samego wejścia, tylko dni robocze przed datą', async () => {
    const first = await fetchNbpTablesBefore('EUR', '2026-12-07');
    const second = await fetchNbpTablesBefore('eur', '2026-12-07');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(first).toEqual(second);
    expect(first.length).toBeGreaterThan(0);
    for (const table of first) {
      expect(table.currency).toBe('EUR');
      expect(table.mid).toBeGreaterThan(0);
      expect(table.effectiveDate < '2026-12-07').toBe(true);
      const day = new Date(`${table.effectiveDate}T00:00:00.000Z`).getUTCDay();
      expect(day === 0 || day === 6).toBe(false);
    }
  });

  it('kurs do kosztu z poniedziałku to tabela z piątku', async () => {
    const lookup = await nbpRateForCost('EUR', '2026-12-07');
    expect(lookup).toMatchObject({ found: true });
    expect(JSON.stringify(lookup)).toContain('2026-12-04');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Z-009: `rateBefore` poznaje „ostatni dzień roboczy” po tym, że tabela
  // jest, więc tabela z dnia wolnego dałaby kurs, którego NBP nie ogłasza.
  it.each([
    ['po Bożym Narodzeniu (Wigilia wolna od 2025 r.)', '2026-12-28', '2026-12-23'],
    ['po Nowym Roku', '2027-01-02', '2026-12-31'],
    ['po Święcie Niepodległości', '2026-11-12', '2026-11-10'],
    ['po poniedziałku wielkanocnym', '2026-04-07', '2026-04-03'],
    ['po Bożym Ciele', '2026-06-05', '2026-06-03'],
  ])('kurs %s: tabela sprzed święta', async (_name, date, expected) => {
    const lookup = await nbpRateForCost('EUR', date);
    expect(lookup).toMatchObject({ found: true, rate: { effectiveDate: expected } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('każdy dzień 2026-2030: kurs z ostatniego dnia roboczego według niezależnej wyroczni', async () => {
    const doba = 86_400_000;
    const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
    for (let t = Date.UTC(2026, 0, 1); t <= Date.UTC(2030, 11, 31); t += doba) {
      let expected = t - doba;
      while (!wyrocznia.czyDzienTerminu(iso(expected))) expected -= doba;
      const lookup = await nbpRateForCost('EUR', iso(t));
      expect(lookup, iso(t)).toMatchObject({ found: true, rate: { effectiveDate: iso(expected) } });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('nieznana waluta to brak tabel, jak 404 z NBP', async () => {
    expect(await fetchNbpTablesBefore('XYZ', '2026-12-07')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('zmienna zaślepek poza środowiskiem testowym', () => {
  const calls: Array<[string, () => Promise<unknown>]> = [
    ['VIES', () => checkVatInVies('DE', '123456789')],
    ['biała lista search', () => checkNipInWhitelist('1234567890', '2026-12-01')],
    ['biała lista check', () => checkBankAccountAssignment('1234567890', '11111111111111111111111111', '2026-12-01')],
    ['NBP', () => fetchNbpTablesBefore('EUR', '2026-12-07')],
  ];

  it.each(calls)('%s: NODE_ENV=production bez znacznika rzuca błąd', async (_name, call) => {
    setEnv({ USLUGI_ZEWNETRZNE: 'zaslepki', NODE_ENV: 'production' });
    await expect(call()).rejects.toThrow(/USLUGI_ZEWNETRZNE/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(calls)('%s: znacznik produkcji wygrywa ze znacznikiem testu', async (_name, call) => {
    setEnv({ USLUGI_ZEWNETRZNE: 'zaslepki', NODE_ENV: 'production', APP_ENV: 'test', NEXT_PUBLIC_APP_ENV: 'production' });
    await expect(call()).rejects.toThrow(/USLUGI_ZEWNETRZNE/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(calls)('%s: VERCEL_ENV=production wygrywa z APP_ENV=test', async (_name, call) => {
    setEnv({ USLUGI_ZEWNETRZNE: 'zaslepki', NODE_ENV: 'production', APP_ENV: 'test', VERCEL_ENV: 'production' });
    await expect(call()).rejects.toThrow(/USLUGI_ZEWNETRZNE/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('nieznana wartość zmiennej też jest błędem', async () => {
    setEnv({ USLUGI_ZEWNETRZNE: 'zaslepka', NODE_ENV: 'test' });
    await expect(checkVatInVies('DE', '123456789')).rejects.toThrow(/USLUGI_ZEWNETRZNE/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('bez zmiennej klienci wołają sieć jak dotąd', () => {
  it('VIES, biała lista i NBP idą do fetch', async () => {
    setEnv({ NODE_ENV: 'test' });
    const ok = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }));
    vi.stubGlobal('fetch', ok);
    await checkVatInVies('DE', '123456789');
    await checkNipInWhitelist('1234567890', '2026-12-01');
    await fetchNbpTablesBefore('EUR', '2026-12-07');
    expect(ok).toHaveBeenCalledTimes(3);
  });
});
