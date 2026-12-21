import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobContext } from '@/lib/jobs/registry';

/**
 * E15 (reszta): odczyt OCR, którego zadanie pg-boss padło bez `onExhausted`
 * (worker zabity trzy razy, wygaśnięcie), zostawał w `ocr_jobs` jako
 * „processing” na zawsze. Watchdog (cron co 15 min) oddaje taki odczyt
 * do `onProcessOcrExhausted`: wydatek zapisany → „completed”, inaczej
 * „failed” z kartą z drogą wyjścia. Żyjącego zadania w pg-boss nie rusza.
 */
type Row = Record<string, unknown>;
const mocks = vi.hoisted(() => ({
  db: vi.fn(),
  capture: vi.fn(),
  waiting: vi.fn(),
  exhausted: vi.fn(),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.db }));
vi.mock('@/lib/flo/db-types', () => ({ floDb: mocks.db }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: mocks.capture }));
vi.mock('@/lib/jobs/pending-jobs', () => ({ findWaitingJobsByDataField: mocks.waiting }));
vi.mock('@/lib/jobs/runners/process-ocr', () => ({ onProcessOcrExhausted: mocks.exhausted }));
import { runJobsWatchdog } from '@/lib/jobs/runners/jobs-watchdog';

const NOW = new Date('2026-12-02T12:00:00.000Z');
let ocrRows: Row[];
let filters: Array<[string, string, unknown]>;

function db() {
  return {
    from(table: string) {
      const tests: Array<(row: Row) => boolean> = [];
      const builder = {
        select: () => builder,
        eq: (k: string, v: unknown) => { filters.push([table, k, v]); tests.push((r) => r[k] === v); return builder; },
        neq: (k: string, v: unknown) => { filters.push([table, k, v]); tests.push((r) => r[k] !== v); return builder; },
        in: (k: string, v: unknown[]) => { filters.push([table, k, v]); tests.push((r) => v.includes(r[k])); return builder; },
        lt: (k: string, v: string) => { filters.push([table, k, v]); tests.push((r) => String(r[k]) < v); return builder; },
        is: () => builder,
        order: () => builder,
        limit: () => builder,
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
          const source = table === 'ocr_jobs' ? ocrRows : [];
          const data = source.filter((r) => tests.every((t) => t(r)));
          return Promise.resolve({ data, error: null, count: data.length }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const context: JobContext = {
  attempt: 0,
  logger,
  step: {
    run: async <T>(_n: string, fn: () => Promise<T> | T): Promise<T> => JSON.parse(JSON.stringify(await fn())) as T,
    sleep: vi.fn(),
    sendEvent: vi.fn(),
    scheduleAfter: vi.fn(),
  },
};

function ocr(id: string, over: Row = {}): Row {
  return { id, tenant_id: `t-${id}`, status: 'processing', source_file_path: `t/${id}.jpg`, created_at: '2026-12-02T11:00:00.000Z', ...over };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  filters = [];
  ocrRows = [];
  mocks.db.mockImplementation(db);
  mocks.waiting.mockResolvedValue(new Set<string>());
  mocks.exhausted.mockResolvedValue(undefined);
});

describe('porzucony odczyt OCR', () => {
  it('oddaje do onProcessOcrExhausted odczyt bez żyjącego zadania w pg-boss, a żyjące i świeże zostawia', async () => {
    ocrRows = [
      ocr('porzucony'),
      ocr('zyje'),
      ocr('swiezy', { created_at: '2026-12-02T11:50:00.000Z' }),
      ocr('bez-pliku', { source_file_path: 'pending' }),
      ocr('gotowy', { status: 'completed' }),
    ];
    mocks.waiting.mockResolvedValue(new Set(['zyje']));

    const result = await runJobsWatchdog(context);

    expect(mocks.waiting).toHaveBeenCalledWith('ocr.process-photo', 'ocrJobId', ['porzucony', 'zyje']);
    expect(mocks.exhausted).toHaveBeenCalledTimes(1);
    const [error, data] = mocks.exhausted.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect(data).toEqual({ ocrJobId: 'porzucony', tenantId: 't-porzucony' });
    expect(result).toMatchObject({ abandonedOcr: 1 });
    expect(mocks.capture).toHaveBeenCalledWith('jobs-watchdog: abandoned ocr_jobs', expect.objectContaining({ level: 'error' }));
  });

  it('bez kandydatów nie pyta pg-boss i nie alarmuje', async () => {
    const result = await runJobsWatchdog(context);
    expect(mocks.waiting).not.toHaveBeenCalled();
    expect(mocks.exhausted).not.toHaveBeenCalled();
    expect(result).toMatchObject({ abandonedOcr: 0 });
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it('błąd jednego zadania nie zatrzymuje reszty i idzie do alarmu', async () => {
    ocrRows = [ocr('a'), ocr('b')];
    mocks.exhausted.mockRejectedValueOnce(new Error('baza'));
    const result = await runJobsWatchdog(context);
    expect(mocks.exhausted).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ abandonedOcr: 2 });
  });
});
