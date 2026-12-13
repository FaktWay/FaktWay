import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkVatInVies } from '@/lib/validation/vies-client';

/**
 * Krok 2.3, PR3a (RP-VIES-01): odpowiedź VIES, której nie da się rozstrzygnąć,
 * to „nie wiemy”, nigdy „numer nieaktywny”. REST VIES oddaje przy awarii
 * państwa członkowskiego HTTP 200 z `isValid: false` i `userError`
 * (`MS_UNAVAILABLE`, `TIMEOUT`, `MS_MAX_CONCURRENT_REQ`...). Dotąd klient
 * czytał to jako „nieaktywny”, a dla WDT (0 %) to fałszywy sygnał w obie strony.
 */
function odpowiedz(body: unknown, status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('VIES: odpowiedź nierozstrzygnięta nie jest „nieaktywny”', () => {
  it.each(['MS_UNAVAILABLE', 'TIMEOUT', 'MS_MAX_CONCURRENT_REQ', 'SERVICE_UNAVAILABLE', 'GLOBAL_MAX_CONCURRENT_REQ'])(
    'userError %s z HTTP 200 to brak odpowiedzi',
    async (userError) => {
      odpowiedz({ isValid: false, userError });
      const r = await checkVatInVies('DE', '123456789');
      expect(r.success).toBe(false);
      if (!r.success) expect(r.errorCode).toBe('SERVICE_DOWN');
    },
  );

  it('ciało bez pola isValid to błąd API, nie „nieaktywny”', async () => {
    odpowiedz({ cos: 'innego' });
    const r = await checkVatInVies('DE', '123456789');
    expect(r.success).toBe(false);
    if (!r.success) expect(r.errorCode).toBe('API_ERROR');
  });

  it('ciało niebędące obiektem to błąd API', async () => {
    odpowiedz('OK');
    const r = await checkVatInVies('DE', '123456789');
    expect(r.success).toBe(false);
  });

  it('INVALID z VIES to rozstrzygnięty „nieaktywny”', async () => {
    odpowiedz({ isValid: false, userError: 'INVALID' });
    const r = await checkVatInVies('DE', '123456789');
    expect(r.success).toBe(true);
    if (r.success) expect(r.isValid).toBe(false);
  });

  it('VALID z VIES to „aktywny”', async () => {
    odpowiedz({ isValid: true, userError: 'VALID', name: 'ACME GmbH', address: 'Berlin' });
    const r = await checkVatInVies('DE', '123456789');
    expect(r.success).toBe(true);
    if (r.success) expect(r.isValid).toBe(true);
  });
});
