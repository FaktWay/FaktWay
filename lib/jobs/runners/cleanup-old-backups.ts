// Cron job: cleanup starych snapshotów (Faza 29 Krok 6).
//
// Retention (z planowania Q2):
//   - daily snapshots: 30 dni
//   - weekly snapshots: 8 tygodni (~56 dni)
//   - manual snapshots: nie ruszamy (admin sam zarządza)
//
// Strategia: backup_log to source of truth. Iterujemy nad rows starszymi
// od retention thresholdu → deleteSnapshot z R2 → DELETE backup_log row.
//
// Trigger: 04:00 PL codziennie (po snapshot + verify). Concurrency 1.
//
// LIM-05, wyłącznik: pierwszy limit czasu magazynu plików
// (`StorageTimeoutError`, `lib/storage/s3-timeouts.ts`) kończy usuwanie kopii
// w tym przebiegu. Pozostałe kopie, także wiersze bez pliku, nie dotykają ani
// magazynu, ani bazy i czekają na następny przebieg. Bez wyłącznika zawieszony
// magazyn trzymał workera na każdej kopii osobno (do 3 prób po 60 s). Przebieg
// kończy się sukcesem z `storageTimeoutSkipped`: ponowienie trafiłoby w ten sam
// magazyn, a cron wraca następnego dnia. Na przebieg operator dostaje jeden
// wpis w logu workera i jedno zgłoszenie w Sentry, z liczbami i bez kluczy
// plików (`docs/runbooks/joby-pg-boss.md`, „Typowe sytuacje”). Każdy inny błąd,
// także zerwane połączenie, dotyczy tylko jednej kopii.

import * as Sentry from '@sentry/nextjs';

import { deleteSnapshot } from '@/lib/backup/r2-backup-client';
import { StorageTimeoutError } from '@/lib/storage/s3-timeouts';
import { createAdminClient } from '@/lib/supabase/server';

import type { JobContext } from '@/lib/jobs/registry';

const DAILY_RETENTION_DAYS = 30;
const WEEKLY_RETENTION_DAYS = 56;

/**
 * Tyle najnowszych UDANYCH kopii zostaje zawsze, niezależnie od wieku.
 * Retencja liczona samą datą kasowała ostatnie dobre kopie, gdy nowe od
 * miesiąca się nie udawały — a alerty z workera do 01.10.2026 nie wychodziły
 * (#114). Po 30 dniach cichej awarii nie zostałaby żadna kopia bazy.
 */
const KEEP_LATEST_SUCCESSFUL = 7;

interface BackupLogRow {
  id: string;
  kind: 'daily' | 'weekly' | 'manual';
  r2_key: string | null;
  started_at: string;
}

interface AdminBackupKeep {
  from: (n: 'backup_log') => {
    select: (c: 'id') => {
      eq: (k: 'status', v: 'success') => {
        order: (k: 'started_at', o: { ascending: false }) => {
          limit: (n: number) => Promise<{
            data: Array<{ id: string }> | null;
            error: { message: string } | null;
          }>;
        };
      };
    };
  };
}

interface AdminBackupCleanup {
  from: (n: 'backup_log') => {
    select: (c: string) => {
      eq: (
        k: string,
        v: string,
      ) => {
        lt: (
          k: string,
          v: string,
        ) => Promise<{
          data: BackupLogRow[] | null;
          error: { message: string } | null;
        }>;
      };
    };
    delete: () => {
      eq: (
        k: string,
        v: string,
      ) => Promise<{ error: { message: string } | null }>;
    };
  };
}

/**
 * Limit czasu magazynu plików albo `null`. Rozpoznany po typie albo po `name`
 * i `code`, nigdy po treści: błąd z innej instancji modułu nie przejdzie
 * `instanceof`. Zerwane połączenie (biblioteka też nazywa je 'TimeoutError',
 * ale z `code` ECONNRESET albo EPIPE) i limit Supabase (`code` ABORT_ERR) to
 * nie zawieszony magazyn.
 */
function limitMagazynu(e: unknown): { operation: string; attempts: number } | null {
  if (!(e instanceof StorageTimeoutError)) {
    const { name, code } = (typeof e === 'object' && e !== null ? e : {}) as { name?: unknown; code?: unknown };
    if (name !== 'TimeoutError' || code !== 'ETIMEDOUT') return null;
  }
  const { operation, attempts } = e as { operation?: unknown; attempts?: unknown };
  return {
    operation: typeof operation === 'string' ? operation : 'S3',
    attempts: typeof attempts === 'number' ? attempts : 1,
  };
}

/**
 * Runner joba (worker pg-boss).
 * Rejestracja pg-boss: lib/jobs/handlers/package-a.ts (kolejka cron.cleanup-old-backups).
 */
export async function runCleanupOldBackups({ step, logger, attempt }: JobContext) {
    const now = new Date();
    const dailyCutoff = new Date(
      now.getTime() - DAILY_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );
    const weeklyCutoff = new Date(
      now.getTime() - WEEKLY_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );

    const toRemove = await step.run('list-expired', async () => {
      const admin = createAdminClient() as unknown as AdminBackupCleanup;

      const dailyRes = await admin
        .from('backup_log')
        .select('id, kind, r2_key, started_at')
        .eq('kind', 'daily')
        .lt('started_at', dailyCutoff.toISOString());

      const weeklyRes = await admin
        .from('backup_log')
        .select('id, kind, r2_key, started_at')
        .eq('kind', 'weekly')
        .lt('started_at', weeklyCutoff.toISOString());

      // Bez pewności, które kopie są ostatnimi dobrymi, nic nie kasujemy.
      const keepRes = await (admin as unknown as AdminBackupKeep)
        .from('backup_log')
        .select('id')
        .eq('status', 'success')
        .order('started_at', { ascending: false })
        .limit(KEEP_LATEST_SUCCESSFUL);
      if (keepRes.error) {
        throw new Error(`backup_keep_lookup_failed: ${keepRes.error.message}`);
      }
      const keep = new Set((keepRes.data ?? []).map((r) => r.id));

      return [
        ...(dailyRes.data ?? []),
        ...(weeklyRes.data ?? []),
      ].filter((r) => !keep.has(r.id));
    });

    if (toRemove.length === 0) {
      return { removed: 0 };
    }

    let removed = 0;
    let failed = 0;
    // Wyłącznik (LIM-05): kopia, przy której magazyn nie odpowiedział w limicie
    // czasu. Po niej reszta przebiegu nie dotyka magazynu ani bazy.
    let wylacznik: { backupId: string; operation: string; attempts: number } | null = null;
    let skipped = 0;
    for (const row of toRemove) {
      if (wylacznik) {
        skipped++;
        continue;
      }
      const result = await step.run(`delete-${row.id}`, async () => {
        try {
          // r2_key w bazie jest "relative" (bez prefixu). Rebuild full key.
          if (row.r2_key) {
            const ctxPrefix =
              process.env.R2_BACKUPS_BUCKET?.trim() &&
              !process.env.R2_BACKUPS_BUCKET.startsWith('x')
                ? ''
                : 'backups/';
            await deleteSnapshot(`${ctxPrefix}${row.r2_key}`);
          }
          const admin = createAdminClient() as unknown as AdminBackupCleanup;
          const del = await admin.from('backup_log').delete().eq('id', row.id);
          if (del.error) {
            throw new Error(`backup_log_delete_failed: ${del.error.message}`);
          }
          return true;
        } catch (err) {
          // Limit czasu: jedno zgłoszenie wyłącznika po pętli zamiast tego tutaj.
          const limit = limitMagazynu(err);
          if (limit) return { limit };
          Sentry.captureException(err, {
            tags: { job: 'cleanup-old-backups', backup_id: row.id },
          });
          return false;
        }
      });
      if (result === true) removed++;
      else failed++;
      if (typeof result === 'object') wylacznik = { backupId: row.id, ...result.limit };
    }

    if (wylacznik) {
      const { backupId, operation, attempts } = wylacznik;
      const pending = toRemove.length - removed;
      const liczby = { skipped, pending, removed, failed, operation, attempts, attempt };
      logger.error(
        `Sprzątanie kopii bazy: magazyn plików nie odpowiedział w limicie czasu (${operation}, prób: ${attempts}). ` +
          `Wyłącznik: pominięte kopie: ${skipped}, czeka razem: ${pending}; wiersze zostają, następny przebieg ponowi`,
        { backupId, ...liczby },
      );
      // Same liczby i nazwa operacji; kopia, przy której stanął magazyn, jest w logu workera.
      Sentry.captureMessage('Sprzątanie kopii bazy: magazyn plików nie odpowiedział w limicie czasu, kopie czekają na następny przebieg', {
        level: 'error',
        tags: { job: 'cleanup-old-backups' },
        extra: liczby,
      });
    }

    return { removed, failed, total: toRemove.length, storageTimeoutSkipped: skipped };
}

