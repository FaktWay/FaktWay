import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authenticateWithXades } from '@/lib/ksef/auth';
import { KsefAuthRejectedError, KsefTokenRejectedError } from '@/lib/ksef/auth-errors';
import { authenticateWithToken } from '@/lib/ksef/auth-token';
import { classifyKsefAuthFailure } from '@/lib/ksef/connect-messages';
import { classifyHistoryError } from '@/lib/ksef/history-sync/errors';
import { classifyInboxPollError } from '@/lib/ksef/inbox-poll-errors';
import { classifySendError } from '@/lib/ksef/send-error-codes';
import { makeSelfSignedCertificate } from '../helpers/self-signed-cert';

/**
 * Z-014: status logowania pod `GET /auth/rev2/{ref}`. Stary `GET /auth/{ref}` od
 * 15.06.2027 zwraca 410, więc atrapa HTTP odpowiada na niego tak już dziś.
 */
const NIP = '1234567890';
const REF = '20270616-AU-0123456789-ABCDEF0123-A1';
const VALID_UNTIL = '2027-06-16T12:00:00Z';
const material = makeSelfSignedCertificate({ kind: 'rsa', nip: NIP });

type Status = { code: number; description: string; details?: string[] };
const IN_PROGRESS: Status = { code: 100, description: 'Uwierzytelnianie w toku' };
const DONE: Status = { code: 200, description: 'Uwierzytelnianie zakończone sukcesem' };

let statuses: Status[] = [];
let polls: { path: string; authorization: string | null }[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubEnv('KSEF_ENV', 'test');
  vi.stubEnv('E2E_MOCK_KSEF', '');
  statuses = [DONE];
  polls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace('/v2', '');
    const started = { referenceNumber: REF, authenticationToken: { token: 'op', validUntil: VALID_UNTIL } };
    if (path === '/auth/challenge') {
      return Response.json({ challenge: 'c', timestamp: '', timestampMs: 1_813_104_000_000, clientIp: '127.0.0.1' });
    }
    if (path === '/security/public-key-certificates') {
      return Response.json([{ certificate: material.certDer.toString('base64'), usage: ['KsefTokenEncryption'] }]);
    }
    if (path === '/auth/xades-signature' || path === '/auth/ksef-token') return Response.json(started, { status: 202 });
    if (path === '/auth/token/redeem') {
      return Response.json({
        accessToken: { token: 'access', validUntil: VALID_UNTIL },
        refreshToken: { token: 'refresh', validUntil: VALID_UNTIL },
      });
    }
    if (path.startsWith('/auth/')) {
      polls.push({ path, authorization: new Headers(init?.headers).get('authorization') });
      if (path !== `/auth/rev2/${REF}`) return new Response('Gone', { status: 410 });
      // Ostatni status powtarza się bez końca, jak operacja, która utknęła.
      const status = statuses.length > 1 ? statuses.shift() : statuses[0];
      // Kształt z OpenAPI 2.11.0: w rev2 `category` to obiekt, a `authenticationMethod` nie ma.
      return Response.json({
        startDate: '2027-06-16T11:00:00Z',
        authenticationMethodInfo: {
          category: { code: 'XadesSignature', rawCode: 'XadesSignature', displayName: 'Podpis XAdES' },
          code: 'xades.qualified-seal',
          displayName: 'Pieczęć kwalifikowana',
        },
        status,
      });
    }
    return new Response('nieznana ścieżka', { status: 404 });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const byCertificate = () =>
  authenticateWithXades(
    { type: 'xades', nip: NIP, certificatePem: material.certPem, privateKeyPem: material.keyPem },
    'test',
  );
const byToken = () => authenticateWithToken({ type: 'token', nip: NIP, token: 'token-testowy' }, 'test');

/** Wynik logowania albo jego błąd; zegar atrapy przewija odstępy między próbami. */
async function settle(login: () => Promise<unknown>): Promise<unknown> {
  let finished = false;
  const result = login().catch((error: unknown) => error).finally(() => { finished = true; });
  while (!finished) {
    await vi.advanceTimersByTimeAsync(1000);
    // Podpis i szyfrowanie idą poza zegarem atrapy, więc oddajemy im pętlę zdarzeń.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return result;
}

describe.each([
  ['certyfikatem', byCertificate],
  ['tokenem', byToken],
])('status logowania do KSeF %s', (_name, login) => {
  it('pyta GET /auth/rev2/{ref} tokenem operacji, aż KSeF skończy', async () => {
    statuses = [IN_PROGRESS, DONE];

    expect(await settle(login)).toMatchObject({ accessToken: 'access', refreshToken: 'refresh' });
    const poll = { path: `/auth/rev2/${REF}`, authorization: 'Bearer op' };
    expect(polls).toEqual([poll, poll]);
  });

  it('po 20 próbach kończy z tym samym błędem przekroczenia czasu', async () => {
    statuses = [IN_PROGRESS];

    expect(await settle(login)).toMatchObject({ message: 'KSeF auth polling timed out after 20 attempts' });
    expect(polls).toHaveLength(20);
  });
});

describe('odmowa logowania w odpowiedzi rev2', () => {
  it('certyfikat: kod, opis i szczegóły dochodzą do komunikatu dla klienta', async () => {
    statuses = [{ code: 460, description: 'Uwierzytelnianie zakończone niepowodzeniem', details: ['Certyfikat odwołany'] }];

    const error = await settle(byCertificate);
    expect(error).toBeInstanceOf(KsefAuthRejectedError);
    expect(error).toEqual(
      new KsefAuthRejectedError(460, 'Uwierzytelnianie zakończone niepowodzeniem', ['Certyfikat odwołany']),
    );
  });

  it.each([
    [450, 'Token unieważniony'],
    [450, 'Nieprawidłowe wyzwanie autoryzacyjne'],
    [400, 'Nieprawidłowy podpis'],
  ])('token, status %i „%s”: dla wysyłki, historii i skrzynki ten sam błąd co dotąd', async (code, detail) => {
    statuses = [{ code, description: 'Błędny token', details: [detail] }];
    // Tak wyglądał błąd przed Z-163.
    const before = new Error('KSeF auth failed: Błędny token');

    const error = await settle(byToken);
    expect(error).toMatchObject({ message: before.message, name: 'Error' });
    expect(error).not.toBeInstanceOf(KsefAuthRejectedError);
    expect(classifyKsefAuthFailure(error)).toBe(classifyKsefAuthFailure(before));
    expect(classifySendError(error)).toEqual(classifySendError(before));
    expect(classifyInboxPollError(error)).toEqual(classifyInboxPollError(before));
    const history = { phase: 'session' as const, certificateExpiry: null, now: new Date('2027-06-16T12:00:00Z') };
    expect(classifyHistoryError(error, history)).toEqual(classifyHistoryError(before, history));
    // Tylko UPO czyta kod i szczegóły.
    expect(error).toBeInstanceOf(KsefTokenRejectedError);
    expect(error).toMatchObject({ authStatus: code, authDetails: [detail] });
  });
});
