import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Numer KSeF zaczyna się od NIP-u sprzedawcy, a NIP osoby prowadzącej JDG to
 * dane osobowe (AUD-98). Ścieżka pliku z numerem KSeF trafiała wprost do
 * Sentry, `inngest_run_log` i logu workera, np. przez „R2: hash mismatch”
 * (PR #802, „Osobne ustalenia”, punkt 4).
 */

const state = vi.hoisted(() => ({
  inserts: [] as Record<string, unknown>[],
  captured: [] as unknown[],
  body: 'treść w magazynie',
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: (error: unknown) => { state.captured.push(error); },
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      insert: async (row: Record<string, unknown>) => {
        state.inserts.push(row);
        return { error: null };
      },
    }),
  }),
}));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Config: () => ({ bucketName: 'bucket-testowy' }),
  getR2Client: () => ({
    send: async () => ({
      Body: (async function* () { yield Buffer.from(state.body); })(),
    }),
  }),
}));

import { createJobLogger } from '@/lib/jobs/logger';
import { wrapHandler } from '@/lib/jobs/run-job';
import { recordJobRun } from '@/lib/jobs/run-log';
import { scrubTelemetryText, sentryPrivacyOptions } from '@/lib/observability/scrub';
import { downloadInvoiceXml } from '@/lib/storage/r2';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NIP = '1234567890'; // fikcyjny, bez poprawnej sumy kontrolnej
const NUMBER = `${NIP}-20260105-0A1B2C3D4E5F-7A`;
const PATH = `${TENANT}/ksef-import/${NUMBER}.xml`;
const MASKED_PATH = `${TENANT}/ksef-import/[NIP]-20260105-0A1B2C3D4E5F-7A.xml`;

let out: string[];

beforeEach(() => {
  state.inserts = [];
  state.captured = [];
  out = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((line: unknown) => { out.push(String(line)); });
  }
});
afterEach(() => vi.restoreAllMocks());

describe('hash mismatch pliku z numerem KSeF', () => {
  it('Sentry, inngest_run_log i log workera nie dostają NIP-u', async () => {
    const run = wrapHandler({
      queue: 'fixture.queue',
      handler: async () => { await downloadInvoiceXml(PATH, createHash('sha256').update('inna').digest('hex'), TENANT); },
    } as never);

    await run([{ id: 'job-00000001', data: {} } as never]);

    // Log workera
    const log = out.join('\n');
    expect(log).toContain('hash mismatch');
    expect(log).toContain(MASKED_PATH);
    expect(log).not.toContain(NIP);

    // inngest_run_log
    const message = String(state.inserts[0]!.error_message);
    expect(message).toContain(MASKED_PATH);
    expect(message).not.toContain(NIP);

    // Sentry: to samo zdarzenie po beforeSend
    const error = state.captured[0] as Error;
    expect(error.message).toContain(NIP); // sam wyjątek jest surowy
    const event = sentryPrivacyOptions.beforeSend({ exception: { values: [{ value: error.message }] } });
    expect(JSON.stringify(event)).toContain('[NIP]');
    expect(JSON.stringify(event)).not.toContain(NIP);
  });
});

describe('scrubTelemetryText: NIP i numer KSeF', () => {
  it.each([
    [`R2 object not found: ${PATH}`, `R2 object not found: ${MASKED_PATH}`],
    [`JPK_V7M_${NIP}_2026-01.xml`, 'JPK_V7M_[NIP]_2026-01.xml'],
    [`nabywca PL${NIP}`, 'nabywca PL[NIP]'],
    ['NIP 123-456-78-90 albo 123-45-67-890', 'NIP [NIP] albo [NIP]'],
    [`GET /invoice/${NIP}/05-01-2026/abc`, 'GET /invoice/[NIP]/05-01-2026/abc'],
    [`klucz test:${NIP}`, 'klucz test:[NIP]'],
    [`NIP sprzedawcy "${NIP}" i ${NIP}.`, 'NIP sprzedawcy "[NIP]" i [NIP].'],
    // Znany koszt: 10 cyfr to też czas w sekundach — wolimy zamaskować.
    ['exp=1764547200', 'exp=[NIP]'],
  ])('maskuje: %s', (input, expected) => {
    expect(scrubTelemetryText(input)).toBe(expected);
  });

  it.each([
    'job aaaaaaaa-aaaa-4aaa-8aaa-123456789012',
    'sha256 9f1234567890abcdef9f1234567890abcdef9f1234567890abcdef9f12345678',
    'epoka ms 1764547200123, rachunek 12345678901234567890123456',
    'PESEL-owy ciąg 12345678901 i 123456789',
    'faktura FV/2026/01/15, kwota 1 234 567,89',
    // Numer referencyjny sesji / faktury KSeF: segmenty po 10 znaków to nie NIP.
    'sesja 20261001-SO-0000000000-0000000000-01, UPO 20250626-EG-1234567890-C529F710D8-D2',
  ])('zostawia: %s', (input) => {
    expect(scrubTelemetryText(input)).toBe(input);
  });
});

describe('recordJobRun i logger workera', () => {
  it('recordJobRun zapisuje zamaskowany komunikat', async () => {
    await recordJobRun({ queue: 'q', runId: 'job-1', status: 'failed', durationMs: 1, error: new Error(`brak ${PATH}`) });
    expect(state.inserts[0]!.error_message).toBe(`brak ${MASKED_PATH}`);
  });

  it('logger maskuje tekst komunikatu, błąd i napisy w polach; liczby zostają', () => {
    const logger = createJobLogger('fixture');
    logger.info(`pobrano ${NUMBER}`);
    logger.error('padło', new Error(`brak ${PATH}`));
    logger.warn('ścieżka', { storagePath: PATH, lista: [NUMBER], zagniezdzone: { k: `test:${NIP}` }, exp: 1764547200, count: 3 });
    const all = out.join('\n');
    expect(all).not.toContain(NIP);
    expect(all).toContain('[NIP]-20260105-0A1B2C3D4E5F-7A');
    expect(all).toContain('"exp":1764547200');
    expect(all).toContain('"count":3');
  });
});
