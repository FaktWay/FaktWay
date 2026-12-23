/**
 * F-093-UPO: błąd pobrania UPO nie niesie treści odpowiedzi KSeF.
 *
 * Komunikat błędu z `downloadUpoFromKsef` idzie dosłownie do
 * `upo_receipts.last_error` (krok `mark-failed`, panel `/admin/centrum/bledy`,
 * `scripts/ops/kontrola-faktur-ksef.sh`) i jako komunikat błędu joba do logu
 * workera, `inngest_run_log.error_message`, a po wyczerpaniu prób do Sentry.
 * Treść odpowiedzi KSeF może nieść dane kontrahenta, więc zostają tylko status
 * HTTP i kody KSeF (reguła z `lib/ksef/history-sync/errors.ts`).
 *
 * Prawdziwa ścieżka: `runDownloadUpo` → prawdziwe `downloadUpoFromKsef`
 * (i prawdziwy limiter). Atrapy tylko dla HTTP (`fetch`, sesja KSeF)
 * i bazy (klient admina, poświadczenia, historia wysyłek, dziennik audytu).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

type Row = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
  admin: vi.fn(),
  credentials: vi.fn(),
  invalidate: vi.fn(),
  audit: vi.fn(),
  xml: vi.fn(),
  pdf: vi.fn(),
}));

// Baza.
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.admin }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: mocks.admin }));
vi.mock('@/lib/supabase/admin-queries', () => ({ getTenantKsefCredentials: mocks.credentials }));
vi.mock('@/lib/ksef/submission-log', () => ({
  findSessionReferenceForKsefNumber: vi.fn(async () => SESSION_REF),
}));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: mocks.audit }));
// HTTP: sesja KSeF (uwierzytelnienie w MF) i magazyn plików.
vi.mock('@/lib/ksef/session-cache', () => ({
  ksefSessionCache: { getSession: async () => ({ accessToken: 'token-testowy' }), invalidate: mocks.invalidate },
}));
vi.mock('@/lib/ksef/upo-storage', () => ({ uploadUpoXml: mocks.xml, uploadUpoPdf: mocks.pdf }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));

import { NonRetriableError, RetryAfterError } from '@/lib/jobs/errors';
import { runDownloadUpo } from '@/lib/jobs/runners/download-upo';
import { resetKsefRateLimitPausesForTests } from '@/lib/ksef/rate-limit-pause';
import { downloadUpoFromKsef } from '@/lib/ksef/upo-client';
import { UPO_MAX_DOWNLOAD_ATTEMPTS, UPO_PERMANENT_ERROR } from '@/lib/ksef/upo-limits';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INVOICE = '11111111-1111-4111-8111-111111111111';
const RECEIPT = '33333333-3333-4333-8333-333333333333';
const KSEF_NUMBER = '1234567890-20261001-0100A0B0C0D0-1A';
const SESSION_REF = '20261001-SO-0000000000-0000000000-01';

/** Dane, których nie może być w żadnym komunikacie: NIP i nazwa kontrahenta z treści odpowiedzi. */
const PRIVATE = ['1234567890', 'Kowalski', 'PRYWATNE-DANE-KONTRAHENTA', 'ul. Prosta'];

/** Odpowiedź KSeF w obu kształtach z `open-api.json` MF, z danymi kontrahenta w opisach. */
const PROBLEM_BODY = JSON.stringify({
  title: 'Bad Request',
  status: 400,
  errors: [{ code: 21405, description: 'Błąd walidacji: nabywca NIP 1234567890, Jan Kowalski, ul. Prosta 1' }],
  exception: {
    exceptionDetailList: [
      { exceptionCode: 21406, exceptionDescription: 'PRYWATNE-DANE-KONTRAHENTA', details: ['NIP 1234567890'] },
    ],
  },
});

const event = {
  invoiceId: INVOICE,
  tenantId: TENANT,
  ksefNumber: KSEF_NUMBER,
  nip: '1234567890',
  sessionReferenceNumber: SESSION_REF,
  environment: 'test' as const,
};

let tables: Record<string, Row[]>;

/** Minimalny klient PostgREST w pamięci: tylko to, czego używa runner UPO. */
function client() {
  return {
    from(table: string) {
      let operation: 'select' | 'insert' | 'update' = 'select';
      let patch: Row = {};
      let one = false;
      const predicates: Array<(r: Row) => boolean> = [];
      const execute = () => {
        let rows = (tables[table] ?? []).filter((r) => predicates.every((check) => check(r)));
        if (operation === 'insert') {
          const inserted = { id: RECEIPT, download_attempts: 0, last_error: null, ...patch };
          (tables[table] ??= []).push(inserted);
          rows = [inserted];
        }
        if (operation === 'update') rows.forEach((r) => Object.assign(r, patch));
        const result = rows.map((r) => ({ ...r }));
        return { data: one ? (result[0] ?? null) : result, error: null };
      };
      const builder = {
        select: () => builder,
        insert: (value: Row) => { operation = 'insert'; patch = value; return builder; },
        update: (value: Row) => { operation = 'update'; patch = value; return builder; },
        eq: (key: string, value: unknown) => { predicates.push((r) => r[key] === value); return builder; },
        in: (key: string, values: unknown[]) => { predicates.push((r) => values.includes(r[key])); return builder; },
        single: () => { one = true; return Promise.resolve(execute()); },
        maybeSingle: () => { one = true; return Promise.resolve(execute()); },
      };
      return builder;
    },
  };
}

const context: JobContext = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_name, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
};

function replyWith(status: number, body: string, contentType = 'application/problem+json') {
  const fetchMock = vi.fn(async () => new Response(body, { status, headers: { 'content-type': contentType } }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function runFailing(): Promise<Error> {
  const error = await runDownloadUpo(event, context).then(
    () => { throw new Error('runDownloadUpo powinno rzucić przy błędzie KSeF'); },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

function receipt(): Row {
  const row = tables.upo_receipts.find((r) => r.invoice_id === INVOICE);
  if (!row) throw new Error('brak rekordu UPO');
  return row;
}

function expectNoPrivateData(text: unknown) {
  expect(typeof text).toBe('string');
  for (const fragment of PRIVATE) expect(text, `„${fragment}” z treści odpowiedzi KSeF`).not.toContain(fragment);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('KSEF_ENV', 'test');
  tables = {
    invoices: [{
      id: INVOICE, tenant_id: TENANT, ksef_number: KSEF_NUMBER, ksef_status: 'accepted', ksef_environment: 'test',
      internal_number: 'FV 1/2026', issue_date: '2026-10-01', gross_total: 123, buyer_data: { name: 'Nabywca' },
      buyer_nip: '1234567890', seller_nip: '1234567890', tenants: { id: TENANT, name: 'Sprzedawca', nip: '1234567890' },
    }],
    upo_receipts: [],
  };
  mocks.admin.mockImplementation(client);
  mocks.credentials.mockResolvedValue({ type: 'token', nip: '1234567890', token: 'token-ksef' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('F-093-UPO: błąd pobrania UPO bez treści odpowiedzi KSeF', () => {
  it('400 z danymi kontrahenta: last_error i komunikat joba mają status i kody, bez treści; bez ponowień', async () => {
    const fetchMock = replyWith(400, PROBLEM_BODY);

    const error = await runFailing();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(NonRetriableError);
    expectNoPrivateData(error.message);
    // Cały napis: żaden fragment treści (tytuł, początek opisu) nie może się dokleić.
    expect(error.message).toBe('KSeF zwrócił HTTP 400 kody:21405,21406');

    const row = receipt();
    expect(row.status).toBe('failed');
    expect(row.download_attempts).toBe(1);
    expectNoPrivateData(row.last_error);
    expect(row.last_error).toBe(error.message);
  });

  it('500 z danymi w treści: ponowienie zostaje, treść nie przechodzi', async () => {
    replyWith(500, PROBLEM_BODY);

    const error = await runFailing();

    expect(error).not.toBeInstanceOf(NonRetriableError);
    expectNoPrivateData(error.message);
    expect(error.message).toBe('KSeF zwrócił HTTP 500 kody:21405,21406');
    expect(receipt().last_error).toBe(error.message);
  });

  it('kody bez powtórzeń i najwyżej 10: lista z odpowiedzi nie wydłuża last_error bez końca', async () => {
    const codes = [21405, 21405, ...Array.from({ length: 12 }, (_, i) => 30001 + i)];
    replyWith(400, JSON.stringify({ errors: codes.map((code) => ({ code, description: 'Jan Kowalski' })) }));

    const error = await runFailing();

    expect(error.message).toBe(
      'KSeF zwrócił HTTP 400 kody:21405,30001,30002,30003,30004,30005,30006,30007,30008,30009',
    );
    expect(receipt().last_error).toBe(error.message);
  });

  it('treść nie-JSON (strona HTML bramki) daje „kody:-”, bez fragmentu strony', async () => {
    replyWith(502, '<html><body>PRYWATNE-DANE-KONTRAHENTA NIP 1234567890</body></html>', 'text/html');

    const error = await runFailing();

    expect(error.message).toBe('KSeF zwrócił HTTP 502 kody:-');
    expect(receipt().last_error).toBe(error.message);
  });
});

describe('F-093-UPO: decyzja o ponowieniu bez zmian', () => {
  // Stan sprzed naprawy, przepisany z `lib/ksef/upo-client.ts`: 404 i 401 mają
  // własne gałęzie, reszta to `retryable: status >= 500`. Od Z-010 429 jest
  // pauzą firmy. Zmiana któregoś wiersza ma być świadoma.
  it.each([
    { status: 400, retryable: false, errorCode: 'HTTP_400' },
    { status: 403, retryable: false, errorCode: 'HTTP_403' },
    { status: 409, retryable: false, errorCode: 'HTTP_409' },
    { status: 422, retryable: false, errorCode: 'HTTP_422' },
    { status: 429, retryable: true, errorCode: 'KSEF_RATE_LIMIT_PAUSE' },
    { status: 500, retryable: true, errorCode: 'HTTP_500' },
    { status: 502, retryable: true, errorCode: 'HTTP_502' },
    { status: 503, retryable: true, errorCode: 'HTTP_503' },
    { status: 404, retryable: true, errorCode: 'UPO_NOT_READY' },
    { status: 401, retryable: true, errorCode: 'SESSION_EXPIRED' },
  ])('HTTP $status → retryable=$retryable ($errorCode)', async ({ status, retryable, errorCode }) => {
    replyWith(status, PROBLEM_BODY);

    const result = await downloadUpoFromKsef(TENANT, KSEF_NUMBER, { env: 'test', sessionReferenceNumber: SESSION_REF });
    expect(result).toMatchObject({ success: false, retryable, errorCode });
    if (result.success) throw new Error('KSeF odpowiedział błędem, wynik nie może być sukcesem');
    if (status === 401) expect(mocks.invalidate).toHaveBeenCalledWith('1234567890', 'test');
    mocks.invalidate.mockClear();
    // L1a (#561): 429 z UPO zapisuje pauzę firmy, więc drugie żądanie w tym
    // teście trafiłoby w pauzę zamiast w KSeF. Test porównuje wynik samego
    // żądania z runnerem, więc pauzę zdejmujemy.
    if (status === 429) resetKsefRateLimitPausesForTests();

    // Ten sam wynik w runnerze: ten sam komunikat w błędzie joba i w last_error,
    // a bez ponowień kończy się tylko `NonRetriableError`.
    const error = await runFailing();
    expect(error instanceof NonRetriableError).toBe(!retryable);
    if (status === 429) {
      // Z-010: czekanie na koniec pauzy, bez `failed`, komunikatu błędu i zużytej próby.
      expect(error).toBeInstanceOf(RetryAfterError);
      expect(error).toMatchObject({ pause: true, countsAsAttempt: false });
      expect(receipt()).toMatchObject({ status: 'pending', last_error: null, download_attempts: 0 });
      return;
    }
    expect(error.message).toBe(result.error);
    expect(receipt().last_error).toBe(result.error);
    if (status === 401) expect(mocks.invalidate).toHaveBeenCalledWith('1234567890', 'test');
  });
});

describe('Z-010: 400 z KSeF zamyka wpis tylko przy złym numerze KSeF faktury', () => {
  const problem = (...codes: number[]) => JSON.stringify({ status: 400, errors: codes.map((code) => ({ code, description: 'x' })) });

  it.each([
    { nazwa: '21178 (KSeF nie ma jeszcze UPO)', body: problem(21178), errorCode: 'UPO_NOT_READY', retryable: true },
    { nazwa: '21178 razem z 21405', body: problem(21405, 21178), errorCode: 'UPO_NOT_READY', retryable: true },
    { nazwa: 'starszy kształt odpowiedzi z 21178', errorCode: 'UPO_NOT_READY', retryable: true,
      body: JSON.stringify({ exception: { exceptionDetailList: [{ exceptionCode: 21178 }] } }) },
    { nazwa: '21405 przy poprawnym numerze (zły numer sesji albo żądanie)', body: problem(21405), errorCode: 'HTTP_400', retryable: false },
    { nazwa: 'nieznany kod', body: problem(29999), errorCode: 'HTTP_400', retryable: false },
    { nazwa: 'bez kodu', body: '<html></html>', errorCode: 'HTTP_400', retryable: false },
  ])('$nazwa: jedna próba, wpis do ponowienia', async ({ body, errorCode, retryable }) => {
    replyWith(400, body);
    await expect(downloadUpoFromKsef(TENANT, KSEF_NUMBER, { env: 'test', sessionReferenceNumber: SESSION_REF }))
      .resolves.toMatchObject({ success: false, errorCode, retryable });
    const error = await runFailing();
    expect(error instanceof NonRetriableError).toBe(!retryable);
    expect(receipt()).toMatchObject({ status: 'failed', download_attempts: 1, last_error: error.message });
  });

  it.each(['5265877635-20250826-0100001AF629-AF', '5265877635-20250826-010000-1AF629-AF', '9999999999-20270101-ABCDEF012345-00'])(
    'poprawny numer %s (35 znaków i starszy, 36 znaków) nie zamyka wpisu', async (numer) => {
      replyWith(400, problem(21405));
      await expect(downloadUpoFromKsef(TENANT, numer, { env: 'test', sessionReferenceNumber: SESSION_REF }))
        .resolves.toMatchObject({ errorCode: 'HTTP_400' });
    });

  it('21405 i numer KSeF spoza wzorca: wpis zamknięty z kodem, a przy innym statusie nie', async () => {
    const zly = 'NUMER-SPOZA-WZORCA';
    tables.invoices[0].ksef_number = zly;
    replyWith(403, problem(21405));
    await expect(runDownloadUpo({ ...event, ksefNumber: zly }, context)).rejects.toThrow('HTTP 403');
    expect(receipt()).toMatchObject({ status: 'failed', download_attempts: 1, last_error: 'KSeF zwrócił HTTP 403 kody:21405' });
    replyWith(400, problem(21405));
    await expect(runDownloadUpo({ ...event, ksefNumber: zly }, context)).rejects.toBeInstanceOf(NonRetriableError);
    expect(receipt()).toMatchObject({ status: 'failed', download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS,
      last_error: `${UPO_PERMANENT_ERROR} KSEF_NUMBER_INVALID: KSeF zwrócił HTTP 400 kody:21405` });
  });
});
