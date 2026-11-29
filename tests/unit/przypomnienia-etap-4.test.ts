import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({ settings: null as Record<string, unknown> | null, reminders: [] as Row[] }));

function chain(result: () => unknown) {
  const q: Record<string, unknown> = {};
  Object.assign(q, {
    select: () => q, eq: () => q, in: () => q,
    maybeSingle: () => Promise.resolve({ data: result(), error: null }),
    then: (ok: (v: unknown) => unknown) => Promise.resolve(result()).then(ok),
  });
  return q;
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'reminder_settings') return chain(() => db.settings);
      if (table === 'contractors') return chain(() => null);
      // payment_reminders: raz zliczenie (head), raz lista etapów
      const q: Record<string, unknown> = {};
      let head = false;
      Object.assign(q, {
        select: (_c: string, o?: { head?: boolean }) => ((head = Boolean(o?.head)), q),
        eq: () => q, in: () => q,
        then: (ok: (v: unknown) => unknown) =>
          Promise.resolve(head
            ? { count: db.reminders.filter((r) => r.status === 'sent').length, error: null }
            : { data: db.reminders, error: null }).then(ok),
      });
      return q;
    },
  }),
}));

import { decideNextReminder, type InvoiceForScheduling } from '@/lib/reminders/scheduler';
import { DEFAULT_REMINDER_SETTINGS, reminderSettingsFromRow, reminderSettingsRefusal } from '@/lib/reminders/settings-model';

const NOW = new Date('2026-12-01T08:00:00Z');
const faktura = (dueDate: string): InvoiceForScheduling => ({
  id: 'inv-1', tenant_id: 'ten-1', internal_number: 'FV 1/2026', payment_due_date: dueDate, gross_total: 1230,
  paid_amount: 0, buyer_data: { name: 'Klient', email: 'k@example.com' }, reminders_paused: false,
});
const ustawienia = (o: Record<string, unknown> = {}) => ({
  enabled: true, stage_1_enabled: true, stage_1_days_after_due: 3, stage_2_enabled: true, stage_2_days_after_due: 7,
  stage_3_enabled: true, stage_3_days_after_due: 14, stage_4_enabled: true, stage_4_days_after_due: 30,
  send_hour: 9, send_on_weekdays_only: false, max_reminders_per_invoice: 4, ...o,
});
const wyslane = (...etapy: string[]) => etapy.map((stage) => ({ stage, status: 'sent' }));

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); db.reminders = []; });
afterEach(() => { vi.useRealTimers(); });

describe('czwarty etap przypomnień w harmonogramie (krok 2.9, PR3)', () => {
  it('po etapach 1-3 i 30 dniach po terminie planuje stage_4', async () => {
    db.settings = ustawienia();
    db.reminders = wyslane('stage_1', 'stage_2', 'stage_3');
    const d = await decideNextReminder(faktura('2026-10-31'));
    expect(d).toMatchObject({ shouldSend: true, stage: 'stage_4' });
  });

  it('przed 30 dniem nie planuje stage_4', async () => {
    db.settings = ustawienia();
    db.reminders = wyslane('stage_1', 'stage_2', 'stage_3');
    const d = await decideNextReminder(faktura('2026-11-10'));
    expect(d.shouldSend).toBe(false);
  });

  it('wyłączony stage_4 (domyślnie) nie jest planowany', async () => {
    db.settings = ustawienia({ stage_4_enabled: false });
    db.reminders = wyslane('stage_1', 'stage_2', 'stage_3');
    expect((await decideNextReminder(faktura('2026-10-01'))).shouldSend).toBe(false);
  });

  it('stage_4 nie wyprzedza etapu 3, który jeszcze nie poszedł', async () => {
    db.settings = ustawienia({ stage_4_days_after_due: 10 });
    db.reminders = wyslane('stage_1', 'stage_2');
    expect(await decideNextReminder(faktura('2026-10-01'))).toMatchObject({ stage: 'stage_3' });
  });

  it('limit przypomnień na fakturę nadal obowiązuje (3 wysłane, limit 3)', async () => {
    db.settings = ustawienia({ max_reminders_per_invoice: 3 });
    db.reminders = wyslane('stage_1', 'stage_2', 'stage_3');
    expect((await decideNextReminder(faktura('2026-10-01'))).shouldSend).toBe(false);
  });
});

describe('kolejność etapów i limit (poprawki po drugim czytelniku)', () => {
  it('etap 1 po 40 dniach, etap 4 po 30: etap 4 nie wyprzedza etapu 1', async () => {
    db.settings = ustawienia({ stage_1_days_after_due: 40, stage_4_days_after_due: 30, stage_2_enabled: false, stage_3_enabled: false });
    db.reminders = [];
    // 35 dni po terminie: etap 1 jeszcze nie nadszedł, etap 4 nie może pójść przed nim
    const d = await decideNextReminder(faktura('2026-10-27'));
    expect(d.shouldSend).toBe(false);
  });

  it('wyłączone etapy 1-3 nie blokują etapu 4', async () => {
    db.settings = ustawienia({ stage_1_enabled: false, stage_2_enabled: false, stage_3_enabled: false });
    db.reminders = [];
    expect(await decideNextReminder(faktura('2026-10-01'))).toMatchObject({ stage: 'stage_4' });
  });

  it('domyślny limit 3 przypomnień: po etapach 1-3 etap 4 nie idzie', async () => {
    db.settings = ustawienia({ max_reminders_per_invoice: DEFAULT_REMINDER_SETTINGS.max_reminders_per_invoice });
    db.reminders = wyslane('stage_1', 'stage_2', 'stage_3');
    expect(DEFAULT_REMINDER_SETTINGS.max_reminders_per_invoice).toBe(3);
    expect((await decideNextReminder(faktura('2026-10-01'))).shouldSend).toBe(false);
  });
});

describe('walidacja zapisu ustawień po stronie serwera', () => {
  it('odrzuca dni poza 1-90, ułamki, godzinę i limit spoza zakresu', () => {
    expect(reminderSettingsRefusal({ stage_4_days_after_due: 0 })).toMatch(/od 1 do 90/);
    expect(reminderSettingsRefusal({ stage_4_days_after_due: 91 })).toMatch(/od 1 do 90/);
    expect(reminderSettingsRefusal({ stage_1_days_after_due: 2.5 })).toMatch(/od 1 do 90/);
    expect(reminderSettingsRefusal({ send_hour: 20 })).toMatch(/6 do 18/);
    expect(reminderSettingsRefusal({ max_reminders_per_invoice: 21 })).toMatch(/1 do 20/);
  });
  it('etap 4 z limitem 3 jest odmową z wyjściem, z limitem 4 przechodzi', () => {
    expect(reminderSettingsRefusal({ stage_4_enabled: true, max_reminders_per_invoice: 3 })).toMatch(/co najmniej 4/);
    expect(reminderSettingsRefusal({ stage_4_enabled: true, max_reminders_per_invoice: 4 })).toBeNull();
    expect(reminderSettingsRefusal({ stage_4_enabled: false, max_reminders_per_invoice: 3 })).toBeNull();
  });
  it('akcja zapisu woła walidację przed zapisem do bazy', () => {
    const src = readFileSync(join(process.cwd(), 'app/actions/reminders.ts'), 'utf8');
    expect(src.indexOf('reminderSettingsRefusal(patch)')).toBeGreaterThan(0);
    expect(src.indexOf('reminderSettingsRefusal(patch)')).toBeLessThan(src.indexOf(".from('reminder_settings').upsert"));
  });
});

describe('ustawienia czwartego etapu', () => {
  it('domyślnie wyłączony, 30 dni; wiersz z włączonym etapem 4 go zachowuje', () => {
    expect(DEFAULT_REMINDER_SETTINGS).toMatchObject({ stage_4_enabled: false, stage_4_days_after_due: 30 });
    const wlaczony = reminderSettingsFromRow({ ...ustawienia(), tenant_id: 't', sender_name: null } as never, 'Firma');
    expect(wlaczony.stage_4_enabled).toBe(true);
  });

  it('wiersz bez kolumn etapu 4 (stara baza) daje wyłączony, 30 dni', () => {
    const bez = reminderSettingsFromRow({ ...ustawienia(), stage_4_enabled: undefined, stage_4_days_after_due: undefined } as never, 'Firma');
    expect(bez).toMatchObject({ stage_4_enabled: false, stage_4_days_after_due: 30 });
  });

  it('migracja 00235 jest addytywna: kolumna wyłączona domyślnie, bez DROP/UPDATE/DELETE', () => {
    const sql = readFileSync(join(process.cwd(), 'supabase/migrations/00235_reminder_stage4_settings.sql'), 'utf8');
    expect(sql).toMatch(/-- KIEDY WGRAĆ: PRZED wdrożeniem/);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS stage_4_enabled BOOLEAN NOT NULL DEFAULT FALSE/);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS stage_4_days_after_due INTEGER NOT NULL DEFAULT 30/);
    expect(sql.replace(/--[^\n]*/g, '')).not.toMatch(/\b(DROP|TRUNCATE|DELETE\s+FROM|UPDATE\s+public|RENAME)\b/i);
  });
});
