import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

/**
 * Z-140: paczka dla księgowej wychodzi z plikami, które powstały, i mówi,
 * czego brakuje. Do 25.12.2026 jeden nieudany eksport (np. KPiR przy samochodzie
 * z innego kraju UE) kończył całe zadanie błędem i księgowa nie dostawała nic.
 */

type Row = Record<string, unknown>;
/** Stan eksportu przy kolejnych odczytach; `null` to brak wiersza w odpowiedzi bazy. */
type Stan = { status: string; error_message?: string | null } | null;
type Mail = { to: string; html: string; attachments?: Array<{ filename: string }> };

const MB = 1024 * 1024;

const db = vi.hoisted(() => ({
  exportJobs: [] as Record<string, unknown>[],
  /** Format → stany przy kolejnych odczytach (ostatni zostaje). */
  stany: {} as Record<string, unknown[]>,
  /** Format → plik zapisany w `export_files` (brak wpisu: eksport nie ma pliku). */
  pliki: {} as Record<string, { filename: string; size_bytes: number }>,
  odczyty: 0,
  maile: [] as unknown[],
  poczta: true,
}));

vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async (mail: unknown) => {
        if (!db.poczta) return { data: null, error: { message: 'poczta niedostępna' } };
        db.maile.push(mail);
        return { data: { id: 'mail' }, error: null };
      },
    };
  },
}));
vi.mock('@/lib/storage/r2', () => ({
  downloadFromR2: async (path: string) => Buffer.from(path),
  getSignedInvoiceUrl: async (path: string) => `https://pliki.example.test/${path}`,
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async () => ({ error: null }),
    from: (table: string) => {
      const eqs: Array<[string, unknown]> = [];
      const ins: Array<[string, unknown[]]> = [];
      const notNull: string[] = [];
      let insertRow: Row | null = null;
      let patch: Row | null = null;
      const q: Record<string, unknown> = {};
      const matches = (r: Row) =>
        eqs.every(([k, v]) => r[k] === v) && ins.every(([k, vs]) => vs.includes(r[k])) && notNull.every((k) => r[k] != null);
      const run = () => {
        if (table === 'export_jobs' && patch) {
          for (const r of db.exportJobs.filter(matches)) Object.assign(r, patch);
          return { data: null, error: null };
        }
        if (table === 'export_jobs' && ins.length > 0) {
          const odczyt = db.odczyty++;
          const wiersze = db.exportJobs.filter(matches).flatMap((r) => {
            const plan = db.stany[r.format as string] as Stan[];
            const stan = plan[Math.min(odczyt, plan.length - 1)];
            return stan ? [{ ...r, error_message: null, ...stan }] : [];
          });
          return { data: wiersze, error: null };
        }
        if (table === 'export_jobs') return { data: db.exportJobs.filter(matches).map((r) => ({ ...r })), error: null };
        if (table === 'export_files') {
          const wiersze = db.exportJobs.flatMap((job) => {
            const plik = db.pliki[job.format as string];
            return plik ? [{ ...plik, export_job_id: job.id, tenant_id: job.tenant_id, r2_path: `exports/${String(job.id)}` }] : [];
          });
          return { data: wiersze.filter(matches), error: null };
        }
        return { data: null, error: null };
      };
      Object.assign(q, {
        select: () => q,
        insert: (r: Row) => { insertRow = r; return q; },
        update: (r: Row) => { patch = r; return q; },
        eq: (k: string, v: unknown) => { eqs.push([k, v]); return q; },
        in: (k: string, vs: unknown[]) => { ins.push([k, vs]); return q; },
        not: (k: string) => { notNull.push(k); return q; },
        limit: () => q,
        single: async () => {
          if (table === 'export_jobs' && insertRow) {
            const row = { id: `job-${db.exportJobs.length + 1}`, emailed_at: null, ...insertRow };
            db.exportJobs.push(row);
            return { data: { id: row.id }, error: null };
          }
          return { data: table === 'tenants' ? { name: 'Moja Firma', nip: '1234567890' } : null, error: null };
        },
        maybeSingle: async () => ({ data: table === 'accountant_settings' ? { tenant_id: 'ten-1', cc_emails: [] } : null, error: null }),
        then: (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, err),
      });
      return q;
    },
  }),
}));

import { powodPojazduZUe } from '@/lib/expenses/pojazd-z-ue';
import { runCoPilotSendPackage } from '@/lib/jobs/runners/co-pilot-monthly';

const sleep = vi.fn();
const ctx: JobContext = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_n, fn) => fn(), sleep, sendEvent: vi.fn(), scheduleAfter: vi.fn() },
};
const paczka = (formats: string[] = ['csv_universal', 'kpir_excel']) =>
  ({
    tenantId: 'ten-1',
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
    formats,
    accountantEmail: 'ksiegowa@example.test',
    accountantName: 'Księgowa',
    manual: false,
  }) as Parameters<typeof runCoPilotSendPackage>[0];

const POWOD = powodPojazduZUe({ data: '2026-12-10', dokument: 'RE-2026/77' }, false);
const GOTOWY: Stan = { status: 'completed' };
const TRWA: Stan = { status: 'generating' };
const NIEUDANY: Stan = { status: 'failed', error_message: POWOD };
const CSV = { filename: 'Eksport_grudzien.csv', size_bytes: 10 };
const KPIR = { filename: 'KPiR_grudzien.xlsx', size_bytes: 10 };

const maile = () => db.maile as Mail[];
const wyslane = () => db.exportJobs.filter((j) => j.emailed_at != null).map((j) => j.format);

beforeEach(() => {
  db.exportJobs = [];
  db.stany = { csv_universal: [GOTOWY], kpir_excel: [NIEUDANY] };
  db.pliki = { csv_universal: CSV };
  db.odczyty = 0;
  db.maile = [];
  db.poczta = true;
  sleep.mockReset();
  vi.stubEnv('RESEND_API_KEY', 're_test_klucz');
  vi.stubEnv('RESEND_FROM_EMAIL', 'paczki@example.test');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Co-Pilot: paczka z brakującym plikiem (Z-140)', () => {
  it('KPiR nieudany: jeden mail z CSV, nazwą brakującego pliku i powodem; emailed_at ma tylko CSV', async () => {
    await runCoPilotSendPackage(paczka(), ctx);
    expect(maile()).toHaveLength(1);
    expect(maile()[0]).toMatchObject({ to: 'ksiegowa@example.test' });
    expect(maile()[0]!.attachments?.map((a) => a.filename)).toEqual(['Eksport_grudzien.csv']);
    expect(maile()[0]!.html).toContain('W tej paczce brakuje');
    expect(maile()[0]!.html).toContain(`<strong>KPiR Excel</strong>: plik nie powstał. Powód: ${POWOD}`);
    expect(wyslane()).toEqual(['csv_universal']);
  });

  it('wszystkie pliki są: mail nic nie mówi o brakach', async () => {
    db.stany.kpir_excel = [GOTOWY];
    db.pliki.kpir_excel = KPIR;
    await runCoPilotSendPackage(paczka(), ctx);
    expect(maile()[0]!.attachments).toHaveLength(2);
    expect(maile()[0]!.html).not.toContain('brakuje');
    expect(wyslane()).toEqual(['csv_universal', 'kpir_excel']);
  });

  it('eksport gotowy bez pliku jest w mailu nazwany pustym i nie ma emailed_at', async () => {
    db.stany = { csv_universal: [GOTOWY], kpir_excel: [GOTOWY] };
    db.pliki = { kpir_excel: KPIR };
    await runCoPilotSendPackage(paczka(), ctx);
    expect(maile()[0]!.html).toContain('<strong>CSV uniwersalny</strong>: pusty, w tym okresie nie ma dokumentów do tego pliku.');
    expect(maile()[0]!.html).not.toContain('nie powstał');
    expect(wyslane()).toEqual(['kpir_excel']);
  });

  it('nieudany bez zapisanego powodu: mail mówi, że powodu nie ma, zamiast „null”', async () => {
    db.stany.kpir_excel = [{ status: 'failed', error_message: null }];
    await runCoPilotSendPackage(paczka(), ctx);
    expect(maile()[0]!.html).toContain('<strong>KPiR Excel</strong>: plik nie powstał, a program nie zapisał powodu.');
  });

  it('eksport nieudany po zapisaniu pliku: plik nie idzie, mail mówi, że go brakuje', async () => {
    db.pliki.kpir_excel = KPIR;
    await runCoPilotSendPackage(paczka(), ctx);
    expect(maile()[0]!.attachments?.map((a) => a.filename)).toEqual(['Eksport_grudzien.csv']);
    expect(maile()[0]!.html).toContain('<strong>KPiR Excel</strong>: plik nie powstał.');
    expect(wyslane()).toEqual(['csv_universal']);
  });

  it.each([
    ['oba nieudane', NIEUDANY, NIEUDANY],
    ['oba puste', GOTOWY, GOTOWY],
    ['jeden nieudany, drugi pusty', GOTOWY, NIEUDANY],
  ])('%s: maila nie ma, zadanie kończy się błędem bez ponawiania', async (_opis, csv, kpir) => {
    db.stany = { csv_universal: [csv], kpir_excel: [kpir] };
    db.pliki = {};
    await expect(runCoPilotSendPackage(paczka(), ctx)).rejects.toMatchObject({ name: 'NonRetriableError' });
    expect(maile()).toHaveLength(0);
    expect(wyslane()).toEqual([]);
  });

  it('KPiR już się nie udał, a CSV trwa: mail czeka na CSV i wychodzi raz', async () => {
    db.stany.csv_universal = [TRWA, TRWA, GOTOWY];
    sleep.mockImplementation(async () => { expect(maile()).toHaveLength(0); });
    await runCoPilotSendPackage(paczka(), ctx);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(maile()).toHaveLength(1);
    expect(maile()[0]!.attachments).toHaveLength(1);
  });

  it.each([
    ['CSV wciąż trwa', TRWA],
    ['baza nie oddaje wiersza CSV', null],
  ])('czas się wyczerpał (%s): błąd z ponowieniem, bez maila', async (_opis, csv) => {
    db.stany.csv_universal = [csv];
    const run = runCoPilotSendPackage(paczka(), ctx);
    await expect(run).rejects.toThrow('Timeout oczekiwania na eksport');
    await expect(run).rejects.not.toMatchObject({ name: 'NonRetriableError' });
    expect(maile()).toHaveLength(0);
  });

  it('ponowienie po wysłanej niepełnej paczce nie daje drugiego maila', async () => {
    await runCoPilotSendPackage(paczka(), ctx);
    expect(await runCoPilotSendPackage(paczka(), ctx)).toEqual({ success: true, skipped: 'already-emailed' });
    expect(maile()).toHaveLength(1);
    expect(db.exportJobs).toHaveLength(2);
  });

  it('poczta odmówiła: nic nie ma emailed_at, a ponowienie wysyła jeden mail', async () => {
    db.poczta = false;
    await expect(runCoPilotSendPackage(paczka(), ctx)).rejects.toThrow('poczta niedostępna');
    expect(wyslane()).toEqual([]);

    db.poczta = true;
    await runCoPilotSendPackage(paczka(), ctx);
    expect(maile()).toHaveLength(1);
    expect(wyslane()).toEqual(['csv_universal']);
  });

  it('paczka ponad limit załączników: linki do gotowych plików i to samo zdanie o brakującym', async () => {
    db.pliki.csv_universal = { ...CSV, size_bytes: 26 * MB };
    await runCoPilotSendPackage(paczka(), ctx);
    expect(maile()[0]!.attachments).toBeUndefined();
    expect(maile()[0]!.html).toContain('<a href="https://pliki.example.test/exports/job-1">Eksport_grudzien.csv</a>');
    expect(maile()[0]!.html).toContain(`<strong>KPiR Excel</strong>: plik nie powstał. Powód: ${POWOD}`);
    expect(wyslane()).toEqual(['csv_universal']);
  });

  it('powód z numerem dokumentu nie wstawia HTML-a do maila', async () => {
    db.stany.kpir_excel = [{ status: 'failed', error_message: powodPojazduZUe({ data: '2026-12-10', dokument: '<img src="x">&1' }, false) }];
    await runCoPilotSendPackage(paczka(), ctx);
    expect(maile()[0]!.html).toContain('koszt &lt;img src=&quot;x&quot;&gt;&amp;1 z ');
    expect(maile()[0]!.html).not.toContain('<img');
  });
});
