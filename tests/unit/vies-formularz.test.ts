import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Krok 2.3, PR3a: VIES w formularzu faktury (RP-VIES-01). Sprawdzenie numeru
 * VAT-UE nabywcy z innego państwa UE jest za wyłącznikiem `viesFormEnabled`
 * (domyślnie wyłączony) i fail-closed: brak odpowiedzi VIES to „nie sprawdzono”,
 * nigdy „potwierdzony” ani „nieaktywny”.
 */

const state = vi.hoisted(() => ({
  validate: vi.fn(),
  flag: vi.fn(),
}));

vi.mock('@/lib/validation/cache', () => ({ validateNipCached: state.validate, validateMultipleNips: vi.fn() }));
vi.mock('@/lib/jobs/enqueue', () => ({ sendJobEvent: vi.fn() }));
vi.mock('@/lib/validation/vies-wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/validation/vies-wylacznik')>()),
  czyViesFormularzaWlaczony: state.flag,
}));
vi.mock('@/lib/supabase/auth-context', () => ({
  ActionAuthError: class ActionAuthError extends Error {},
  requireUserAndActiveOrg: async () => ({ user: { id: 'u1' }, tenantId: 't1', role: 'owner', supabase: {} }),
}));

import { sprawdzViesNabywcyAction } from '@/app/actions/validation';
import { ocenaViesDlaFormularza } from '@/lib/validation/vies-formularz';

const wynik = (over: Record<string, unknown>) => ({
  nip: '123456789',
  countryCode: 'DE',
  isValid: true,
  vatStatus: 'active',
  bankAccounts: [],
  fromCache: false,
  source: 'vies',
  ...over,
});

beforeEach(() => {
  state.validate.mockReset();
  state.flag.mockReset();
  state.flag.mockResolvedValue(true);
});

describe('sprawdzViesNabywcyAction', () => {
  it('przy wyłączniku odmawia i nie pyta VIES', async () => {
    state.flag.mockResolvedValue(false);
    const r = await sprawdzViesNabywcyAction('DE123456789');
    expect(r.success).toBe(false);
    expect(state.validate).not.toHaveBeenCalled();
  });

  it('błąd odczytu wyłącznika to odmowa, nie „włączone”', async () => {
    state.flag.mockRejectedValue(new Error('baza'));
    const r = await sprawdzViesNabywcyAction('DE123456789');
    expect(r.success).toBe(false);
    expect(state.validate).not.toHaveBeenCalled();
  });

  it('polski numer odsyła do NIP i nie pyta VIES', async () => {
    const r = await sprawdzViesNabywcyAction('PL5260250995');
    expect(r.success).toBe(false);
    expect(state.validate).not.toHaveBeenCalled();
  });

  it('zły format numeru nie pyta VIES', async () => {
    const r = await sprawdzViesNabywcyAction('DEDE123456789');
    expect(r.success).toBe(false);
    expect(state.validate).not.toHaveBeenCalled();
  });

  it('aktywny numer to „potwierdzony” z nazwą', async () => {
    state.validate.mockResolvedValue(wynik({ legalName: 'ACME GmbH' }));
    const r = await sprawdzViesNabywcyAction('de 123456789');
    expect(state.validate).toHaveBeenCalledWith('123456789', 'DE');
    expect(r).toMatchObject({ success: true, ocena: { stan: 'potwierdzony' } });
  });

  it('nieaktywny numer to „nieaktywny”', async () => {
    state.validate.mockResolvedValue(wynik({ isValid: false, vatStatus: 'inactive' }));
    const r = await sprawdzViesNabywcyAction('DE123456789');
    expect(r).toMatchObject({ success: true, ocena: { stan: 'nieaktywny' } });
  });

  it('brak odpowiedzi VIES (unavailable) to „brak-odpowiedzi”', async () => {
    state.validate.mockResolvedValue(
      wynik({ isValid: false, vatStatus: 'unknown', unavailable: true, warning: 'timeout' }),
    );
    const r = await sprawdzViesNabywcyAction('DE123456789');
    expect(r).toMatchObject({ success: true, ocena: { stan: 'brak-odpowiedzi' } });
  });

  it('wyjątek przy sprawdzaniu to „brak-odpowiedzi”, nie „potwierdzony”', async () => {
    state.validate.mockRejectedValue(new Error('sieć'));
    const r = await sprawdzViesNabywcyAction('DE123456789');
    expect(r).toMatchObject({ success: true, ocena: { stan: 'brak-odpowiedzi' } });
  });
});

describe('ocenaViesDlaFormularza', () => {
  it('wynik z cache starszy niż odpowiedź na żywo jest oznaczony', () => {
    const o = ocenaViesDlaFormularza(wynik({ fromCache: true }) as never);
    expect(o.stan).toBe('potwierdzony');
    expect(o.zCache).toBe(true);
  });

  it('każdy stan inny niż „potwierdzony” ma komunikat z działaniem dla klienta', () => {
    for (const w of [
      wynik({ isValid: false, vatStatus: 'inactive' }),
      wynik({ isValid: false, vatStatus: 'unknown', unavailable: true }),
    ]) {
      const o = ocenaViesDlaFormularza(w as never);
      expect(o.komunikat.length).toBeGreaterThan(20);
      expect(o.stan).not.toBe('potwierdzony');
    }
  });

  it('nieznany status bez flagi unavailable też nie jest potwierdzeniem', () => {
    const o = ocenaViesDlaFormularza(wynik({ isValid: true, vatStatus: 'unknown' }) as never);
    expect(o.stan).toBe('brak-odpowiedzi');
  });
});
