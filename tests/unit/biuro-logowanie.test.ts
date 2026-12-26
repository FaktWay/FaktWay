import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Pracownik biura po zalogowaniu trafia do `/biuro`, reszta jak dotąd na
 * `/dashboard`. Prawdziwe są akcje i trasy logowania oraz `celPoLogowaniu`;
 * atrapą jest GoTrue, baza (flaga i `moje_biura`) i nawigacja.
 */

const mocks = vi.hoisted(() => ({
  flaga: vi.fn(),
  rpc: vi.fn(),
  mfa: vi.fn(),
  aal: vi.fn(),
  czlonkostwa: vi.fn(),
  zapisane: [] as { name: string; value: string }[],
  ciasteczkoFirmy: undefined as string | undefined,
}));

vi.mock('next/navigation', () => ({
  redirect: (path: string) => { throw new Error('redirect:' + path); },
  notFound: () => { throw new Error('NOT_FOUND'); },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ origin: 'https://app.example.test' }),
  cookies: async () => ({
    get: (nazwa: string) => (nazwa === 'ksef.active_org' && mocks.ciasteczkoFirmy ? { value: mocks.ciasteczkoFirmy } : undefined),
    getAll: () => [],
    set: (c: { name: string; value: string } | string) => { if (typeof c !== 'string') mocks.zapisane.push(c); },
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: mocks.flaga }));
const FIRMA = '22222222-2222-4222-8222-222222222222';
const klient = {
  rpc: mocks.rpc,
  auth: {
    signInWithPassword: async () => ({ data: {}, error: null }),
    getUser: async () => ({ data: { user: { id: 'u-1' } }, error: null }),
    exchangeCodeForSession: async () => ({ data: {}, error: null }),
    mfa: {
      getAuthenticatorAssuranceLevel: mocks.aal,
      challenge: async () => ({ data: { id: 'c-1' }, error: null }),
      verify: async () => ({ data: {}, error: null }),
    },
  },
  from: () => {
    const q = {
      select: () => q, eq: () => q, order: () => q, limit: mocks.czlonkostwa,
      maybeSingle: async () => ({ data: { last_active_tenant_id: FIRMA }, error: null }),
    };
    return q;
  },
};
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient, createAdminClient: () => klient }));
vi.mock('@/lib/auth/get-client-ip', () => ({ getClientIp: async () => '192.0.2.1' }));
vi.mock('@/lib/rate-limit/auth', () => ({ checkLoginRateLimit: async () => ({ allowed: true }) }));
vi.mock('@/lib/rate-limit/mfa', () => ({ checkMfaRateLimit: async () => ({ allowed: true, unavailable: false }) }));
vi.mock('@/lib/rate-limit/passkey', () => ({ checkPasskeyLoginVerifyRateLimit: async () => ({ allowed: true }) }));
vi.mock('@/lib/security/bot-check', () => ({
  checkBotBeforeGoTrue: async () => ({ ok: true }),
  isGoTrueCaptchaRejection: () => false,
}));
vi.mock('@/lib/security/honeypot', () => ({ isHoneypotTripped: () => false }));
vi.mock('@/lib/auth/verified-mfa', () => ({ getVerifiedMfaState: mocks.mfa }));
vi.mock('@/lib/auth/passkey/config', () => ({ getPasskeyConfig: () => ({}), isRequestOriginAllowed: () => true }));
vi.mock('@/lib/auth/passkey/schemas', () => ({ loginVerifyBody: { safeParse: (data: unknown) => ({ success: true, data }) } }));
vi.mock('@/lib/auth/passkey/login', () => ({
  finishPasskeyLogin: async () => ({ ok: true, userId: 'u-1', passkeyId: 'p-1', sessionId: 's-1' }),
}));
vi.mock('@/lib/auth/trusted-origin', () => ({ getTrustedAppOrigin: () => 'https://app.example.test' }));
vi.mock('@/lib/auth/sessions/new-login-check', () => ({ requestNewLoginCheck: vi.fn() }));
vi.mock('@/lib/analytics/funnel', () => ({ recordGoogleSignupIfNew: vi.fn() }));
vi.mock('@/lib/analytics/server', () => ({ trackServer: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));

const { loginWithEmail } = await import('@/app/(auth)/login/actions');
const { verifyMfaChallengeAction } = await import('@/app/(auth)/login/two-factor/actions');
const { default: StronaKodu } = await import('@/app/(auth)/login/two-factor/page');
const { GET: callback } = await import('@/app/auth/callback/route');
const { POST: biometria } = await import('@/app/api/auth/passkey/login/verify/route');

function formularz(pola: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(pola)) f.set(k, v);
  return f;
}
/** Adres, pod który wysyła akcja serwera albo strona. */
async function przekierowanie(praca: Promise<unknown>): Promise<string> {
  const blad = await praca.then(() => null, (e: Error) => e);
  return blad?.message.replace('redirect:', '') ?? 'bez przekierowania';
}

/** Każda droga dostaje cel z adresu; `undefined` to logowanie bez wskazanej strony. */
const DROGI: readonly (readonly [string, (cel?: string) => Promise<string>])[] = [
  ['Google i link z e-maila', async (cel) => {
    const adres = 'https://app.example.test/auth/callback?code=abc' + (cel ? `&next=${encodeURIComponent(cel)}` : '');
    return new URL((await callback(new Request(adres))).headers.get('location')!).pathname;
  }],
  ['2FA: kod z aplikacji', (cel) => {
    mocks.mfa
      .mockResolvedValueOnce({ status: 'challenge_required', user: { id: 'u-1', factors: [{ id: 'f', factor_type: 'totp', status: 'verified' }] } })
      .mockResolvedValueOnce({ status: 'verified', user: { id: 'u-1' } });
    return przekierowanie(verifyMfaChallengeAction(formularz({ code: '123456', ...(cel ? { redirect: cel } : {}) })));
  }],
  ['2FA: formularz wysłany po raz drugi', (cel) =>
    przekierowanie(verifyMfaChallengeAction(formularz({ code: '123456', ...(cel ? { redirect: cel } : {}) })))],
  ['2FA: strona kodu przy potwierdzonej sesji', (cel) =>
    przekierowanie(StronaKodu({ searchParams: Promise.resolve(cel ? { redirect: cel } : {}) }))],
  ['biometria', async (cel) => {
    const odpowiedz = await biometria(new Request('https://app.example.test/api/auth/passkey/login/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ response: {}, redirectTo: cel }),
    }));
    return (await odpowiedz.json()).redirectTo;
  }],
];
const haslo = (cel?: string) =>
  przekierowanie(loginWithEmail(formularz({ email: 'a@example.test', password: 'Fixture-1', ...(cel ? { redirect: cel } : {}) })));
const WSZYSTKIE = [['hasło', haslo] as const, ...DROGI];

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.flaga.mockReset().mockImplementation(async (flaga: string) => flaga === 'biuroEnabled');
  mocks.rpc.mockReset().mockResolvedValue({ data: ['biuro-1'], error: null });
  mocks.czlonkostwa.mockReset().mockResolvedValue({
    data: [{ organization_id: '11111111-1111-4111-8111-111111111111' }, { organization_id: FIRMA }], error: null,
  });
  mocks.zapisane.length = 0;
  mocks.ciasteczkoFirmy = undefined;
  mocks.mfa.mockReset().mockResolvedValue({ status: 'verified', user: { id: 'u-1' } });
  mocks.aal.mockReset().mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal1' } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(WSZYSTKIE)('%s', (_droga, zaloguj: (cel?: string) => Promise<string>) => {
  it('pracownik biura trafia do /biuro', async () => {
    expect(await zaloguj()).toBe('/biuro');
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('moje_biura', {});
  });

  it('osoba bez biura trafia na /dashboard', async () => {
    mocks.rpc.mockResolvedValue({ data: [], error: null });
    expect(await zaloguj()).toBe('/dashboard');
  });

  it('przy wyłączonej fladze /dashboard bez pytania bazy', async () => {
    mocks.flaga.mockResolvedValue(false);
    expect(await zaloguj()).toBe('/dashboard');
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['błąd funkcji', async () => ({ data: null, error: { message: 'baza nie odpowiada' } })],
    ['wyjątek', async () => { throw new Error('sieć'); }],
  ])('%s: logowanie kończy się na /dashboard', async (_opis, odpowiedz) => {
    mocks.rpc.mockImplementation(odpowiedz);
    expect(await zaloguj()).toBe('/dashboard');
  });

  it('brak odpowiedzi: po dwóch sekundach /dashboard', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.rpc.mockImplementation(() => new Promise(() => {}));
    const wynik = zaloguj();
    await vi.waitFor(() => expect(mocks.rpc).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await wynik).toBe('/dashboard');
  });
});

it.each(WSZYSTKIE)('%s: strona wskazana w adresie wygrywa, bez pytania o biuro', async (_droga, zaloguj) => {
  expect(await zaloguj('/invoices')).toBe('/invoices');
  expect(mocks.rpc).not.toHaveBeenCalled();
});

it('hasło przy koncie z 2FA prowadzi najpierw do kodu', async () => {
  mocks.aal.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal2' } });
  expect(await haslo()).toBe('/login/two-factor');
  expect(mocks.rpc).not.toHaveBeenCalled();
});

describe.each(WSZYSTKIE.filter(([droga]) => ['hasło', '2FA: kod z aplikacji', '2FA: formularz wysłany po raz drugi'].includes(droga)))(
  'firma po logowaniu: %s', (_droga, zaloguj) => {
    it('akcja sama zapisuje ostatnio używaną firmę, bo odpowiedzi strony przeglądarka nie dostaje', async () => {
      await zaloguj();
      expect(mocks.zapisane).toEqual([expect.objectContaining({ name: 'ksef.active_org', value: FIRMA, httpOnly: true, sameSite: 'lax', path: '/' })]);
    });

    it('wybrana wcześniej firma zostaje', async () => {
      mocks.ciasteczkoFirmy = '11111111-1111-4111-8111-111111111111';
      await zaloguj();
      expect(mocks.zapisane).toEqual([]);
      expect(mocks.czlonkostwa).not.toHaveBeenCalled();
    });

    it.each([
      ['brak firm', async () => ({ data: [], error: null })],
      ['błąd bazy', async () => ({ data: null, error: { code: '57014' } })],
      ['wyjątek', async () => { throw new Error('sieć'); }],
    ])('%s: logowanie się udaje, ciasteczka nie ma', async (_opis, odpowiedz) => {
      mocks.czlonkostwa.mockImplementation(odpowiedz);
      expect(await zaloguj()).toBe('/biuro');
      expect(mocks.zapisane).toEqual([]);
    });

    it('brak odpowiedzi: logowanie rusza dalej po dwóch sekundach', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      mocks.czlonkostwa.mockImplementation(() => new Promise(() => {}));
      const wynik = zaloguj();
      await vi.waitFor(() => expect(mocks.czlonkostwa).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await wynik).toBe('/biuro');
      expect(mocks.zapisane).toEqual([]);
    });
  });

// Z-154: adres z powiadomienia ma w parametrach firmę i cel, więc logowanie hasłem nie może go zgubić.
describe('hasło: cel z powiadomienia', () => {
  const CEL = `/otworz-firme?firma=${FIRMA}&cel=%2Freports%2Ften-miesiac%3Fmonth%3D11%26year%3D2026`;

  it('po zalogowaniu dokładnie ten adres, a adres spoza aplikacji to pulpit', async () => {
    mocks.rpc.mockResolvedValue({ data: [], error: null });
    expect(await haslo(CEL)).toBe(CEL);
    expect(await haslo('//inny.adres')).toBe('/dashboard');
  });

  it('konto z 2FA: ekran kodu dostaje ten sam cel, a bez celu adres jak dotąd', async () => {
    mocks.aal.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal2' } });
    expect(await haslo(CEL)).toBe(`/login/two-factor?${new URLSearchParams({ redirect: CEL })}`);
    expect(await haslo()).toBe('/login/two-factor');
  });

  it('nieudana próba zostawia cel w adresie logowania', async () => {
    expect(await przekierowanie(loginWithEmail(formularz({ email: '', password: '', redirect: CEL })))).toBe(
      `/login?${new URLSearchParams({ error: 'missing_fields', redirect: CEL })}`,
    );
    expect(await przekierowanie(loginWithEmail(formularz({ email: '', password: '' })))).toBe('/login?error=missing_fields');
  });
});
