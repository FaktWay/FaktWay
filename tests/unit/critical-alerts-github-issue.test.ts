import { afterEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

// Plan usprawnień 3.5: monitor alarmów krytycznych zgłasza odpalone alarmy
// do GitHuba OBOK Slacka i Telegrama, nie zamiast nich.

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  alertCritical: vi.fn(),
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  captureException: vi.fn(),
  reportCriticalIssues: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({ captureException: mocks.captureException }));
vi.mock('@/lib/alerts/slack', () => ({ alertCritical: mocks.alertCritical }));
vi.mock('@/lib/cache', () => ({ cacheGet: mocks.cacheGet, cacheSet: mocks.cacheSet }));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: mocks.from, rpc: async () => ({ data: [], error: null }) }),
}));
vi.mock('@/lib/alerts/github-issue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/alerts/github-issue')>()),
  reportCriticalIssues: mocks.reportCriticalIssues,
}));

import { runCriticalAlertsMonitor } from '@/lib/jobs/runners/critical-alerts-monitor';

function queryWithStaleBackup() {
  const query = {
    select: vi.fn(), eq: vi.fn(), not: vi.fn(), is: vi.fn(),
    in: vi.fn(), gte: vi.fn(), lt: vi.fn(), lte: vi.fn(), order: vi.fn(),
    or: vi.fn(), limit: vi.fn(), maybeSingle: vi.fn(), then: vi.fn(),
  };
  for (const name of ['select', 'eq', 'not', 'is', 'in', 'gte', 'lt', 'lte', 'or', 'limit', 'order'] as const) {
    query[name].mockReturnValue(query);
  }
  // Ostatnia udana kopia sprzed 3 dni: alarm `stale_backup` musi odpalić.
  query.maybeSingle.mockResolvedValue({
    data: { started_at: new Date(Date.now() - 72 * 3600_000).toISOString() },
    error: null,
  });
  query.then.mockImplementation((resolve: (value: unknown) => void) =>
    Promise.resolve({ count: 0, error: null, data: [] }).then(resolve));
  return query;
}

/** Każdy odczyt bez `maybeSingle` pada; kopia bazy jest świeża, więc nic nie odpala. */
function failingReads(error: { code: string; message: string }) {
  const query = queryWithStaleBackup();
  query.maybeSingle.mockResolvedValue({ data: { started_at: new Date().toISOString() }, error: null });
  query.then.mockImplementation((resolve: (value: unknown) => void) =>
    Promise.resolve({ count: null, data: null, error }).then(resolve));
  return query;
}

/** Monitor z pustą pamięcią modułu, jak w świeżym procesie workera. */
async function freshMonitor() {
  vi.resetModules();
  return (await import('@/lib/jobs/runners/critical-alerts-monitor')).runCriticalAlertsMonitor;
}

function stepRecorder() {
  return {
    run: vi.fn(async (_name: string, fn: () => Promise<unknown>) => fn()),
  } as unknown as JobContext['step'];
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe('monitor alarmów → issue na GitHubie', () => {
  it('odpalony alarm idzie najpierw do Slacka/Telegrama, potem do GitHuba z samym kodem i źródłem', async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    mocks.from.mockReturnValue(queryWithStaleBackup());
    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheSet.mockResolvedValue(true);
    mocks.alertCritical.mockResolvedValue(undefined);
    mocks.reportCriticalIssues.mockResolvedValue({ enabled: true });
    const step = stepRecorder();

    const result = await runCriticalAlertsMonitor({ step } as JobContext);

    expect(mocks.alertCritical).toHaveBeenCalledWith('Kopia bazy jest nieaktualna', expect.any(String), expect.anything());
    expect(step.run).toHaveBeenCalledWith('report-github-issues', expect.any(Function));
    expect(mocks.reportCriticalIssues).toHaveBeenCalledTimes(1);
    const [occurrences] = mocks.reportCriticalIssues.mock.calls[0]!;
    expect(occurrences).toContainEqual({ code: 'stale_backup', source: 'cron.critical-alerts-monitor' });
    for (const occurrence of occurrences as object[]) {
      expect(Object.keys(occurrence).sort()).toEqual(['code', 'source']);
    }
    expect(mocks.alertCritical.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.reportCriticalIssues.mock.invocationCallOrder[0]!,
    );
    // 21 → 22: seria nieudanych odczytów OCR (LIM-05, ustalenie z #800).
    expect(result).toMatchObject({ checked: 22 });
    // Kontrola OCR liczy do końca, a nie kończy się błędem na brakującej metodzie atrapy.
    expect(result.details).toContainEqual({ type: 'ocr_failures', fired: false });
  });

  it('awaria zgłoszenia do GitHuba nie psuje wyniku monitora', async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    mocks.from.mockReturnValue(queryWithStaleBackup());
    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheSet.mockResolvedValue(true);
    mocks.alertCritical.mockResolvedValue(undefined);
    mocks.reportCriticalIssues.mockRejectedValue(new Error('github down'));

    const result = await runCriticalAlertsMonitor({ step: stepRecorder() } as JobContext);

    // 21 → 22: seria nieudanych odczytów OCR (LIM-05, ustalenie z #800).
    expect(result).toMatchObject({ checked: 22 });
    expect(result.details).toContainEqual({ type: 'stale_backup', fired: true });
  });

  // Ustalenie z #802: kontrola bez wyniku to osobny alarm, więc i osobne issue.
  // Alarm idzie po drugim przebiegu z rzędu, a jego stan żyje w pamięci modułu,
  // więc każdy z tych testów ładuje monitor od nowa (jak świeży proces workera).
  it('kontrola bez wyniku w dwóch przebiegach z rzędu: alarm „kontrole bez wyniku”, potem issue z kodem monitor_check_error', async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    mocks.from.mockReturnValue(failingReads({ code: '57014', message: 'canceling statement due to statement timeout' }));
    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheSet.mockResolvedValue(true);
    mocks.alertCritical.mockResolvedValue(undefined);
    mocks.reportCriticalIssues.mockResolvedValue({ enabled: true });
    const run = await freshMonitor();

    // Pierwszy przebieg bez wyniku to jeszcze nie alarm.
    expect(await run({ step: stepRecorder() } as JobContext)).toMatchObject({ checked: 22, fired: 0 });
    expect(mocks.alertCritical).not.toHaveBeenCalled();
    expect(mocks.reportCriticalIssues).not.toHaveBeenCalled();

    const result = await run({ step: stepRecorder() } as JobContext);

    expect(result).toMatchObject({ checked: 22, fired: 0 });
    expect(mocks.alertCritical).toHaveBeenCalledTimes(1);
    expect(mocks.alertCritical).toHaveBeenCalledWith('Monitor alarmów: kontrole bez wyniku', expect.any(String), expect.anything());
    expect(mocks.reportCriticalIssues).toHaveBeenCalledTimes(1);
    expect(mocks.reportCriticalIssues.mock.calls[0]![0]).toEqual([
      { code: 'monitor_check_error', source: 'cron.critical-alerts-monitor' },
    ]);
    expect(mocks.alertCritical.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.reportCriticalIssues.mock.invocationCallOrder[0]!,
    );
  });

  it('alarm „kontrole bez wyniku” nie doszedł: bez issue, błąd w Sentry, następny przebieg wysyła znowu', async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    mocks.from.mockReturnValue(failingReads({ code: 'PGRST001', message: 'Database client error' }));
    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheSet.mockResolvedValue(true);
    mocks.alertCritical.mockRejectedValue(new Error('Critical Slack delivery was not confirmed'));
    mocks.reportCriticalIssues.mockResolvedValue({ enabled: true });
    const run = await freshMonitor();
    await run({ step: stepRecorder() } as JobContext);

    const result = await run({ step: stepRecorder() } as JobContext);

    expect(result).toMatchObject({ checked: 22, fired: 0 });
    expect(mocks.alertCritical).toHaveBeenCalledTimes(1);
    expect(mocks.reportCriticalIssues).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { area: 'observability.critical-alerts', alertType: 'monitor_check_error' },
    });

    // Niedostarczony alarm niczego nie wycisza: następny przebieg wysyła znowu.
    mocks.alertCritical.mockResolvedValue(undefined);
    await run({ step: stepRecorder() } as JobContext);
    expect(mocks.alertCritical).toHaveBeenCalledTimes(2);
    expect(mocks.reportCriticalIssues).toHaveBeenCalledTimes(1);
  });

  it('bez odpalonych alarmów nie zgłasza niczego', async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    const query = queryWithStaleBackup();
    query.maybeSingle.mockResolvedValue({ data: { started_at: new Date().toISOString() }, error: null });
    mocks.from.mockReturnValue(query);
    mocks.cacheGet.mockResolvedValue(null);
    mocks.reportCriticalIssues.mockResolvedValue({ enabled: true });

    await runCriticalAlertsMonitor({ step: stepRecorder() } as JobContext);

    expect(mocks.alertCritical).not.toHaveBeenCalled();
    expect(mocks.reportCriticalIssues).not.toHaveBeenCalled();
  });
});
