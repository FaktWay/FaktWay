import { constants, privateDecrypt } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authenticateWithToken } from '@/lib/ksef/auth-token';
import { classifyInboxPollError } from '@/lib/ksef/inbox-poll-errors';
import { makeSelfSignedCertificate } from '../helpers/self-signed-cert';

/**
 * Z-012: token z `POST /tokens/rev2` (API KSeF 2.10.0, na produkcji od 1 stycznia
 * 2027) loguje się tym samym `POST /auth/ksef-token`. Atrapa tylko dla HTTP.
 */
const NIP = '1234567890';
/** Wzorzec `GenerateTokenResponseRev2.token` z OpenAPI KSeF 2.11.0. */
const TOKEN_REV2_PATTERN =
  /^((?:20[2-9][0-9]|2[1-9][0-9]{2}|[3-9][0-9]{3})(?:0[1-9]|1[0-2])(?:0[1-9]|[1-2][0-9]|3[0-1])-EC-[0-9A-F]{10}-[0-9A-F]{10}-[0-9A-F]{2})\|(nip-[0-9]{10}|internalid-[0-9]{10}-[0-9]{5})(?:\|exp-([0-9]{8}))?((?:\|[a-z][a-z0-9]*-[!-\{\}~]+)*)\|[0-9a-f]{64}$/;
const BASE = `20270101-EC-0123456789-ABCDEF0123-A1|nip-${NIP}|exp-20271231|x-`;
const TAIL = `|${'0'.repeat(64)}`;
/** Najdłuższy dozwolony token (`maxLength` 160): razem ze znacznikiem czasu musi się zmieścić w RSA-OAEP. */
const TOKEN = BASE + 'a'.repeat(160 - BASE.length - TAIL.length) + TAIL;
const TIMESTAMP = 1_798_761_600_000;
const mf = makeSelfSignedCertificate({ kind: 'rsa', nip: NIP });

let encryptedToken = '';
let status: { code: number; description: string; details?: string[] };

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  vi.stubEnv('E2E_MOCK_KSEF', '');
  encryptedToken = '';
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace('/v2', '');
    const reply = (body: unknown) => Response.json(body);
    if (path === '/auth/challenge') return reply({ challenge: 'c', timestamp: '', timestampMs: TIMESTAMP, clientIp: '127.0.0.1' });
    if (path === '/security/public-key-certificates') {
      return reply([{ certificate: mf.certDer.toString('base64'), usage: ['KsefTokenEncryption'] }]);
    }
    if (path === '/auth/ksef-token') {
      encryptedToken = JSON.parse(String(init?.body)).encryptedToken;
      return reply({ referenceNumber: 'REF', authenticationToken: { token: 'op', validUntil: '2027-01-01T01:00:00Z' } });
    }
    if (path === '/auth/rev2/REF') return reply({ status });
    if (path === '/auth/token/redeem') {
      return reply({
        accessToken: { token: 'access', validUntil: '2027-01-01T01:00:00Z' },
        refreshToken: { token: 'refresh', validUntil: '2027-01-08T00:00:00Z' },
      });
    }
    return new Response('nieznana ścieżka', { status: 404 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('logowanie do KSeF tokenem rev2', () => {
  it('najdłuższy token rev2 dochodzi do KSeF w całości jako token|timestamp', async () => {
    expect(TOKEN).toHaveLength(160);
    expect(TOKEN).toMatch(TOKEN_REV2_PATTERN);
    status = { code: 200, description: 'Uwierzytelnianie zakończone sukcesem' };

    await expect(authenticateWithToken({ type: 'token', nip: NIP, token: TOKEN }, 'test')).resolves.toMatchObject({
      accessToken: 'access', refreshToken: 'refresh', nip: NIP,
    });
    const plain = privateDecrypt(
      { key: mf.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(encryptedToken, 'base64'),
    ).toString('utf8');
    expect(plain).toBe(`${TOKEN}|${TIMESTAMP}`);
  });

  it('nowy status 450 „Token poza okresem ważności” to zły dostęp, nie awaria KSeF do ponawiania', async () => {
    status = {
      code: 450,
      description: 'Uwierzytelnianie zakończone niepowodzeniem z powodu błędnego tokenu',
      details: ['Token poza okresem ważności'],
    };
    const error = await authenticateWithToken({ type: 'token', nip: NIP, token: TOKEN }, 'test').catch((e: unknown) => e);
    expect(classifyInboxPollError(error)).toMatchObject({ errorClass: 'credentials' });
  });
});
