import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-163: wpis UPO po limicie prób, którego nie da się pobrać bez certyfikatu klienta, zostaje
 * w raporcie i na /admin/ksef, ale nie budzi operatora. Każda inna przyczyna alarmuje jak dotąd.
 *
 * Prawdziwa cała droga: runner UPO, klient UPO, odczyt i szyfrowanie poświadczeń, logowanie do
 * KSeF (XAdES), licznik prób, alarm, raport i panel. Atrapy: HTTP, baza w pamięci, Slack, pliki.
 */
const m = vi.hoisted(() => ({
  db: null as null | import('./helpers/ponowienie-specjalne-baza').MemoryDb,
  tenantError: null as null | { message: string },
  submissionsError: false,
  alertCritical: vi.fn(),
}));
const createAdminClient = vi.hoisted(() => () => ({
  rpc: (fn: string) => m.db!.rpc(fn),
  from: (table: string) => (table === 'tenants' && m.tenantError
    ? { select: () => ({ eq: () => ({ single: async () => ({ data: null, error: m.tenantError }) }) }) }
    : m.db!.from(table)),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient }));
vi.mock('@/lib/auth/admin-guard', () => ({ requireAdmin: vi.fn() }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: vi.fn() }));
vi.mock('@/lib/alerts/slack', () => ({ sendSlackAlert: vi.fn(), alertCritical: m.alertCritical }));
vi.mock('@/lib/cache', () => ({ cacheGet: vi.fn(async () => null), cacheSet: vi.fn(async () => true) }));
vi.mock('@/lib/ksef/submission-log', () => ({ findSessionReferenceForKsefNumber: async () => {
  if (m.submissionsError) throw new Error('Nie można odczytać historii wysyłki KSeF');
  return '20261001-SO-0000000000-0000000000-01';
} }));
vi.mock('@/lib/ksef/upo-storage', () => ({ uploadUpoXml: vi.fn(async () => 'upo.xml'), uploadUpoPdf: vi.fn(async () => 'upo.pdf') }));
vi.mock('@/lib/ksef/upo-pdf-generator', () => ({ generateUpoPdf: vi.fn(async () => Buffer.from('pdf')) }));
vi.mock('@/lib/flo/ksef-status-card', () => ({ refreshKsefStatusCard: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));

import { listLifecycleViolations, UPO_AWAITS_CERTIFICATE_NOTE } from '@/lib/admin/ksef-lifecycle';
import type { JobContext } from '@/lib/jobs/registry';
import { checkKsefLifecycleViolations } from '@/lib/jobs/runners/critical-alerts-monitor';
import { runDownloadUpo } from '@/lib/jobs/runners/download-upo';
import { encryptCredentials } from '@/lib/ksef/credentials-crypto';
import { resetKsefRateLimitPausesForTests } from '@/lib/ksef/rate-limit-pause';
import { ksefSessionCache } from '@/lib/ksef/session-cache';
import { UPO_CREDENTIALS_REJECTED, UPO_MAX_DOWNLOAD_ATTEMPTS, UPO_NO_CREDENTIALS, UPO_RETRY_EXHAUSTED } from '@/lib/ksef/upo-limits';

import { makeSelfSignedCertificate } from '../helpers/self-signed-cert';
import { memoryDb, type Row } from './helpers/ponowienie-specjalne-baza';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INVOICE = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_NIP = '1111111111';
const OTHER_INVOICE = '22222222-2222-4222-8222-222222222222';
const NIP = '1234567890';
const KSEF_NUMBER = '1234567890-20261001-0100A0B0C0D0-1A';
const VALID_UNTIL = '2099-01-01T00:00:00Z';
const material = makeSelfSignedCertificate({ kind: 'ec', nip: NIP });
/** Klucz KSeF do szyfrowania tokena. */
const ksefKey = makeSelfSignedCertificate({ kind: 'rsa', nip: NIP });

const event = { invoiceId: INVOICE, tenantId: TENANT, ksefNumber: KSEF_NUMBER, nip: NIP, environment: 'test' as const };
const context: JobContext = { attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_name, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() } };

type Reply = () => Response;
let login: Reply;
let loginStatus: { code: number; description: string; details?: string[] };
let upo: Reply;

/** Lustro bloku I3X z 00286. */
const guardRows = () => m.db!.tables.upo_receipts!
  .filter((r) => ['pending', 'failed'].includes(String(r.status)) && Number(r.download_attempts) >= UPO_MAX_DOWNLOAD_ATTEMPTS)
  .map((r) => ({ invariant: 'I3X', invoice_id: r.invoice_id, tenant_id: r.tenant_id,
    detail: { upo_status: r.status, download_attempts: r.download_attempts, last_error: r.last_error, ksef_environment: 'test', no_session: false } }));

const receipt = () => m.db!.tables.upo_receipts![0]!;
const tenant = () => m.db!.tables.tenants![0]!;
const uploadCertificate = () => {
  const blob = encryptCredentials({ type: 'xades', nip: NIP, certificatePem: material.certPem, privateKeyPem: material.keyPem }, TENANT);
  Object.assign(tenant(), { ksef_credentials_encrypted: `\\x${blob.toString('hex')}` });
};
const uploadToken = () => {
  const blob = encryptCredentials({ type: 'token', nip: NIP, token: 'token-testowy' }, TENANT);
  Object.assign(tenant(), { ksef_credentials_encrypted: `\\x${blob.toString('hex')}` });
};
const removeCertificate = () => { tenant().ksef_credentials_encrypted = null; };
/** Kolejne zlecenia: każde niesie licznik z chwili zlecenia. */
async function attempts(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await runDownloadUpo({ ...event, attemptsBefore: Number(receipt().download_attempts) } as typeof event, context).catch(() => undefined);
  }
}
const alarmFires = async () => (await checkKsefLifecycleViolations()).fired;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('KSEF_ENV', 'test');
  vi.stubEnv('E2E_MOCK_KSEF', '');
  vi.stubEnv('KSEF_CREDENTIALS_ENCRYPTION_KEY', 'k'.repeat(32));
  resetKsefRateLimitPausesForTests();
  ksefSessionCache.invalidate(NIP, 'test');
  m.tenantError = null;
  m.submissionsError = false;
  const invoice: Row = { id: INVOICE, tenant_id: TENANT, ksef_number: KSEF_NUMBER, ksef_status: 'accepted', ksef_environment: 'test',
    internal_number: 'FV 1/2026', issue_date: '2026-10-01', gross_total: 123, buyer_data: { name: 'Nabywca' }, buyer_nip: NIP, seller_nip: NIP,
    tenants: { id: TENANT, name: 'Sprzedawca', nip: NIP } };
  m.db = memoryDb({
    invoices: [invoice, { ...invoice, id: OTHER_INVOICE, internal_number: 'FV 2/2026' }],
    tenants: [{ id: TENANT, nip: NIP, ksef_verified_at: '2026-10-01T00:00:00Z', ksef_verified_environment: 'test', ksef_credentials_encrypted: null }],
    upo_receipts: [{ id: '33333333-3333-4333-8333-333333333333', tenant_id: TENANT, invoice_id: INVOICE, ksef_number: KSEF_NUMBER,
      ksef_environment: 'test', status: 'pending', download_attempts: 0, last_attempt_at: null, last_error: null }],
  }, (fn) => (fn === 'ksef_lifecycle_violations' ? { data: guardRows(), error: null } : { data: null, error: { message: fn } }));
  uploadCertificate();
  loginStatus = { code: 200, description: 'OK' };
  login = () => Response.json({ referenceNumber: 'REF', authenticationToken: { token: 'op', validUntil: VALID_UNTIL } }, { status: 202 });
  upo = () => new Response('<Upo/>', { status: 200 });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = new URL(url).pathname.replace('/v2', '');
    if (path === '/auth/challenge') return Response.json({ challenge: 'c', timestamp: '', timestampMs: 1, clientIp: '127.0.0.1' });
    if (path === '/auth/xades-signature' || path === '/auth/ksef-token') return login();
    if (path === '/security/public-key-certificates') {
      return Response.json([{ certificate: ksefKey.certDer.toString('base64'), usage: ['KsefTokenEncryption'] }]);
    }
    if (path.startsWith('/auth/rev2/')) return Response.json({ status: loginStatus });
    if (path === '/auth/token/redeem') {
      return Response.json({ accessToken: { token: 'access', validUntil: VALID_UNTIL }, refreshToken: { token: 'refresh', validUntil: VALID_UNTIL } });
    }
    if (path.endsWith('/upo')) return upo();
    throw new Error(`nieznany adres ${path}`);
  }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

/** Odmowa KSeF ze statusem logowania (`GET /auth/rev2/{ref}`). */
const refused = (code: number, detail = '') => () => { loginStatus = { code, description: 'Uwierzytelnianie zakończone niepowodzeniem', details: [detail] }; };

describe('Z-163: UPO czeka na certyfikat klienta', () => {
  it.each([
    ['firma bez certyfikatu', removeCertificate, UPO_NO_CREDENTIALS],
    ['firma odłączona od KSeF', () => { Object.assign(tenant(), { ksef_credentials_encrypted: null, ksef_verified_at: null }); }, UPO_NO_CREDENTIALS],
    ['certyfikat cofnięty', refused(460, 'Certyfikat odwołany'), UPO_CREDENTIALS_REJECTED],
    ['certyfikat wygasł', refused(460, 'Nieważny certyfikat'), UPO_CREDENTIALS_REJECTED],
    ['brak uprawnień', refused(415), UPO_CREDENTIALS_REJECTED],
    ['blokada podmiotu', refused(480), UPO_CREDENTIALS_REJECTED],
    ['logowanie unieważnione przez użytkownika', refused(425), UPO_CREDENTIALS_REJECTED],
    ['token unieważniony', () => { uploadToken(); refused(450, 'Token unieważniony')(); }, UPO_CREDENTIALS_REJECTED],
    ['token po terminie', refused(450, 'Token poza okresem ważności'), UPO_CREDENTIALS_REJECTED],
    ['token innej firmy', refused(450, 'Token nie może być użyty w kontekście 1234567890'), UPO_CREDENTIALS_REJECTED],
    ['certyfikat osoby zmarłej', refused(470, 'Próba wykorzystania metod autoryzacyjnych osoby zmarłej'), UPO_CREDENTIALS_REJECTED],
  ])('%s: po 10 próbach stały kod, zdanie w panelu i cisza', async (_name, arrange, code) => {
    arrange();
    await attempts(UPO_MAX_DOWNLOAD_ATTEMPTS - 1);
    expect(guardRows()).toEqual([]);
    await attempts(1);

    expect(receipt()).toMatchObject({ status: 'failed', download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS });
    expect(String(receipt().last_error).startsWith(`${UPO_RETRY_EXHAUSTED} ${code}: `)).toBe(true);
    expect(await listLifecycleViolations()).toEqual([expect.objectContaining({ invariant: 'I3X', note: UPO_AWAITS_CERTIFICATE_NOTE })]);
    expect(await alarmFires()).toBe(false);
    expect(m.alertCritical).not.toHaveBeenCalled();
  });

  it.each([
    ['KSeF odmawia wydania UPO', () => { upo = () => new Response('{}', { status: 403 }); }],
    ['KSeF nie ma UPO', () => { upo = () => new Response('', { status: 404 }); }],
    ['503 przy logowaniu', () => { login = () => new Response('', { status: 503 }); }],
    ['status 500 w odpowiedzi o logowaniu', refused(500)],
    // Odmowy, które może wywołać nasze żądanie: cisza objęłaby wszystkie firmy naraz.
    ['status 400: nieprawidłowy podpis', refused(400, 'Nieprawidłowy podpis')],
    ['status 470: nieprawidłowe wyzwanie', refused(470, 'Nieprawidłowe wyzwanie autoryzacyjne')],
    ['status 450: nieprawidłowe wyzwanie', refused(450, 'Nieprawidłowe wyzwanie autoryzacyjne')],
    ['status 450: nieprawidłowe szyfrowanie tokena', () => { uploadToken(); refused(450, 'Nieprawidłowe szyfrowanie tokena')(); }],
    ['status 450: nieprawidłowe kodowanie tokena', refused(450, 'Nieprawidłowe kodowanie tokena')],
    ['status 450: nieprawidłowy czas tokena', refused(450, 'Nieprawidłowy czas tokena')],
    ['status 450 bez szczegółów', refused(450)],
    ['status spoza tabeli KSeF', refused(499, 'Certyfikat odwołany')],
    ['400 przy logowaniu: może być zły nasz podpis', () => { login = () => new Response('{}', { status: 400 }); }],
    ['brak sieci przy logowaniu', () => { login = () => { throw new TypeError('fetch failed'); }; }],
    ['baza nie oddaje poświadczeń', () => { m.tenantError = { message: 'permission denied for column ksef_credentials_encrypted' }; }],
    ['poświadczeń nie da się odszyfrować', () => { tenant().ksef_credentials_encrypted = '\\xdeadbeef'; }],
    ['poświadczenia innego typu niż oczekiwany', () => { tenant().ksef_credentials_encrypted = 5; }],
  ])('%s: po 10 próbach alarm jak dotąd', async (_name, arrange) => {
    arrange();
    await attempts(UPO_MAX_DOWNLOAD_ATTEMPTS);
    expect(String(receipt().last_error).startsWith(`${UPO_RETRY_EXHAUSTED}: `)).toBe(true);
    expect(await listLifecycleViolations()).toEqual([expect.objectContaining({ invariant: 'I3X', note: null })]);
    expect(await alarmFires()).toBe(true);
  });

  it('stary wpis bez kodu obok wpisu z kodem: alarm jest i liczy jeden', async () => {
    removeCertificate();
    await attempts(UPO_MAX_DOWNLOAD_ATTEMPTS);
    // Wpis sprzed Z-163: limit bez kodu przyczyny.
    m.db!.tables.upo_receipts!.push({ ...receipt(), id: 'r-2', invoice_id: OTHER_INVOICE, last_error: `${UPO_RETRY_EXHAUSTED}: Brak aktywnej sesji KSeF — sprawdź certyfikat` });
    expect(await alarmFires()).toBe(true);
    expect(m.alertCritical).toHaveBeenCalledWith(expect.anything(), expect.anything(),
      expect.objectContaining({ fields: [{ label: 'I3X', value: '1' }] }));
  });

  it('dwie firmy, jedna bez certyfikatu: cisza jednej nie obejmuje drugiej', async () => {
    const { invoices, tenants, upo_receipts: receipts } = m.db!.tables;
    const number = KSEF_NUMBER.replace(NIP, OTHER_NIP);
    tenants!.push({ ...tenant(), id: OTHER_TENANT, nip: OTHER_NIP, ksef_credentials_encrypted: null });
    Object.assign(invoices![1]!, { tenant_id: OTHER_TENANT, ksef_number: number, seller_nip: OTHER_NIP,
      tenants: { id: OTHER_TENANT, name: 'Druga firma', nip: OTHER_NIP } });
    receipts!.push({ ...receipt(), id: '44444444-4444-4444-8444-444444444444', tenant_id: OTHER_TENANT, invoice_id: OTHER_INVOICE, ksef_number: number });
    // Druga firma nie ma certyfikatu, a pierwszej (z certyfikatem) KSeF nie oddaje UPO.
    upo = () => new Response('{}', { status: 503 });
    const other = receipts![1]!;
    for (let i = 0; i < UPO_MAX_DOWNLOAD_ATTEMPTS; i++) {
      await attempts(1);
      await runDownloadUpo({ ...event, invoiceId: OTHER_INVOICE, tenantId: OTHER_TENANT, ksefNumber: number, nip: OTHER_NIP,
        attemptsBefore: Number(other.download_attempts) } as typeof event, context).catch(() => undefined);
    }
    expect(receipt().last_error).toBe(`${UPO_RETRY_EXHAUSTED}: KSeF zwrócił HTTP 503 kody:-`);
    expect(String(other.last_error).startsWith(`${UPO_RETRY_EXHAUSTED} ${UPO_NO_CREDENTIALS}: `)).toBe(true);
    expect((await listLifecycleViolations()).map((v) => [v.tenantId, v.note])).toEqual([[TENANT, null], [OTHER_TENANT, UPO_AWAITS_CERTIFICATE_NOTE]]);
    expect(await alarmFires()).toBe(true);
    expect(m.alertCritical).toHaveBeenCalledWith(expect.anything(), expect.anything(),
      expect.objectContaining({ fields: [{ label: 'I3X', value: '1' }] }));
  });

  it('liczy się przyczyna ostatniej próby, w obie strony', async () => {
    removeCertificate();
    await attempts(UPO_MAX_DOWNLOAD_ATTEMPTS);
    expect(await alarmFires()).toBe(false);
    uploadCertificate();
    upo = () => new Response('{}', { status: 503 });
    await attempts(1);
    expect(receipt().last_error).toBe(`${UPO_RETRY_EXHAUSTED}: KSeF zwrócił HTTP 503 kody:-`);
    expect(await alarmFires()).toBe(true);
    removeCertificate();
    await attempts(1);
    expect(await alarmFires()).toBe(false);
  });

  it('strażnik w środku ponowienia nie alarmuje', async () => {
    refused(460, 'Certyfikat odwołany')();
    await attempts(UPO_MAX_DOWNLOAD_ATTEMPTS);
    const accepted = login;
    let during: string | null = null;
    login = () => { during = `${receipt().status} ${receipt().last_error}`; return accepted(); };
    await attempts(1);
    expect(during).toMatch(new RegExp(`^pending ${UPO_RETRY_EXHAUSTED} ${UPO_CREDENTIALS_REJECTED}: `));
    expect(await alarmFires()).toBe(false);
  });

  it('kod po próbie przerwanej w środku (padł worker) znika na starcie następnej', async () => {
    removeCertificate();
    await attempts(UPO_MAX_DOWNLOAD_ATTEMPTS);
    // Wynik próby zawsze daje `failed`, więc `pending` z kodem to próba bez zapisanego końca.
    receipt().status = 'pending';
    uploadCertificate();
    const accepted = login;
    let during: unknown = 'nie było logowania';
    login = () => { during = receipt().last_error; return accepted(); };
    await attempts(1);
    expect(during).toBeNull();
  });

  it.each([
    ['nasz błąd odczytu przed pytaniem do KSeF', () => { m.submissionsError = true; }],
    ['pauza po 429', () => { login = () => new Response('', { status: 429, headers: { 'retry-after': '60' } }); }],
  ])('próba bez wyniku (%s): stary kod nie ucisza alarmu, a licznik stoi', async (_name, arrange) => {
    removeCertificate();
    await attempts(UPO_MAX_DOWNLOAD_ATTEMPTS);
    uploadCertificate();
    arrange();
    await attempts(1);
    expect(receipt()).toMatchObject({ status: 'pending', download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: null });
    expect(await alarmFires()).toBe(true);
  });

  it('po wgraniu certyfikatu następna próba pobiera UPO, a wpis znika ze strażnika', async () => {
    removeCertificate();
    await attempts(UPO_MAX_DOWNLOAD_ATTEMPTS);
    uploadCertificate();
    await attempts(1);
    expect(receipt()).toMatchObject({ status: 'downloaded', last_error: null });
    expect(await listLifecycleViolations()).toEqual([]);
  });
});
