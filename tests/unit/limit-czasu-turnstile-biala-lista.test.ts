import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));

import { verifyTurnstile } from '@/lib/security/turnstile';
import { checkBankAccountAssignment, checkNipInWhitelist } from '@/lib/validation/whitelist-client';

/**
 * LIM-05 (plan skalowania 3000): limit czasu obejmuje całą odpowiedź, nie
 * tylko nagłówki. Serwer, który wysłał nagłówki i stanął, nie może trzymać
 * logowania ani sprawdzenia kontrahenta bez końca. Atrapa `fetch` celowo nie
 * słucha sygnału: limit musi działać na samym odczycie treści.
 */

const TURNSTILE_LIMIT_MS = 5000;
const BIALA_LISTA_LIMIT_MS = 8000;
const NIP = '1234567890';
const RACHUNEK = '12345678901234567890123456';

function odpowiedz(body: ReadableStream<Uint8Array> | string, status = 200): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));
}

/** Nagłówki przyszły, treść nie przychodzi nigdy. */
const wiszaca = () => new ReadableStream<Uint8Array>({ start() {} });

/** Przesuwa zegar o `ms` i zwraca wynik obietnicy albo `'wisi'`. */
async function poCzasie<T>(obietnica: Promise<T>, ms: number): Promise<T | 'wisi'> {
  let wynik: T | 'wisi' = 'wisi';
  void obietnica.then((value) => {
    wynik = value;
  });
  await vi.advanceTimersByTimeAsync(ms);
  return wynik;
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const key of ['APP_ENV', 'NEXT_PUBLIC_APP_ENV', 'VERCEL_ENV', 'LOAD_TEST_MODE']) vi.stubEnv(key, '');
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('TURNSTILE_SECRET_KEY', 'sekret-testowy');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Turnstile: limit czasu na całą odpowiedź', () => {
  it('wisząca treść kończy się w limicie odmową jak przy błędzie sieci', async () => {
    odpowiedz(wiszaca());
    expect(await poCzasie(verifyTurnstile('token-testowy-123'), TURNSTILE_LIMIT_MS)).toEqual({
      success: false,
      errors: ['network'],
    });
  });

  it('poprawna odpowiedź przechodzi i nie zostawia zegara', async () => {
    odpowiedz(JSON.stringify({ success: true }));
    expect(await verifyTurnstile('token-testowy-123')).toEqual({ success: true, errors: undefined });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Biała Lista, search/nip: limit czasu na całą odpowiedź', () => {
  it('wisząca treść kończy się w limicie komunikatem o limicie czasu', async () => {
    odpowiedz(wiszaca());
    expect(await poCzasie(checkNipInWhitelist(NIP, '2026-11-30'), BIALA_LISTA_LIMIT_MS)).toEqual({
      success: false,
      error: 'Biała Lista nie odpowiada (timeout)',
      errorCode: 'TIMEOUT',
    });
  });

  it('zły JSON nadal jest błędem API i nie zostawia zegara', async () => {
    odpowiedz('<html>');
    expect(await checkNipInWhitelist(NIP, '2026-11-30')).toMatchObject({ errorCode: 'API_ERROR' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Biała Lista, check/bank-account: limit czasu na całą odpowiedź', () => {
  const sprawdz = () => checkBankAccountAssignment(NIP, RACHUNEK, '2026-11-30');

  it('wisząca treść kończy się w limicie komunikatem o limicie czasu', async () => {
    odpowiedz(wiszaca());
    expect(await poCzasie(sprawdz(), BIALA_LISTA_LIMIT_MS)).toEqual({
      status: 'error',
      error: 'wykaz nie odpowiada',
      errorCode: 'TIMEOUT',
    });
  });

  it('przy kodzie błędu z wiszącą treścią zostaje błąd API ze statusem', async () => {
    odpowiedz(wiszaca(), 503);
    expect(await poCzasie(sprawdz(), BIALA_LISTA_LIMIT_MS)).toEqual({
      status: 'error',
      error: 'wykaz odpowiedział błędem 503',
      errorCode: 'API_ERROR',
    });
  });

  it('zły JSON nadal jest odpowiedzią bez wyniku', async () => {
    odpowiedz('<html>');
    expect(await sprawdz()).toMatchObject({ errorCode: 'BAD_RESPONSE' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
