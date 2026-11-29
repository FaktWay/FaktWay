import type { Database } from '@/types/database';

/**
 * Ustawienia przypomnień o zapłacie po odczycie z bazy: te same wartości
 * domyślne i granice dla formularza strony (`reminder-settings-form.tsx`) i
 * odczytu telefonu (`GET /api/mobile/v1/ustawienia`, M10b). Plik bez
 * `'use client'`, żeby serwer mógł go wołać.
 */

export type ReminderSettingsRow = Database['public']['Tables']['reminder_settings']['Row'] | null;

export interface ReminderSettings {
  enabled: boolean;
  stage_1_enabled: boolean;
  stage_1_days_after_due: number;
  stage_2_enabled: boolean;
  stage_2_days_after_due: number;
  stage_3_enabled: boolean;
  stage_3_days_after_due: number;
  /** Czwarty etap (ostateczne wezwanie, 2.9 PR3, 00235): domyślnie wyłączony. */
  stage_4_enabled: boolean;
  stage_4_days_after_due: number;
  sender_name: string | null;
  /**
   * Dawne „Adres From”. Nie trafia już do „Od:” (Resend wysyła tylko z domen
   * FaktWay) — służy jako Reply-To, gdy `reply_to_email` jest pusty. Pola nie
   * ma w formularzu; kolumna zostaje, bo część kont ma ją wypełnioną.
   */
  sender_email: string | null;
  reply_to_email: string | null;
  pause_on_reply: boolean;
  pause_on_partial_payment: boolean;
  send_on_weekdays_only: boolean;
  send_hour: number;
  max_reminders_per_invoice: number;
}

/**
 * Granice formularza strony (`reminder-settings-form.tsx`, `toPayload`) i zapisu
 * z telefonu (`lib/api/mobile/ustawienia-zapis.ts`, M10c); godzina jak CHECK w 00023.
 */
export const REMINDER_LIMITS = {
  days: { min: 1, max: 90 },
  hour: { min: 6, max: 18 },
  perInvoice: { min: 1, max: 20 },
} as const;

/** Wartości dla nowego zapisu; firma bez wiersza widzi je z `enabled: false` (`reminderSettingsFromRow`). */
export const DEFAULT_REMINDER_SETTINGS: ReminderSettings = {
  enabled: true,
  stage_1_enabled: true,
  stage_1_days_after_due: 3,
  stage_2_enabled: true,
  stage_2_days_after_due: 7,
  stage_3_enabled: true,
  stage_3_days_after_due: 14,
  stage_4_enabled: false,
  stage_4_days_after_due: 30,
  sender_name: null,
  sender_email: null,
  reply_to_email: null,
  pause_on_reply: true,
  pause_on_partial_payment: true,
  send_on_weekdays_only: true,
  send_hour: 9,
  max_reminders_per_invoice: 3,
};

export function reminderSettingsFromRow(row: ReminderSettingsRow, tenantName: string): ReminderSettings {
  const nameFallback = tenantName.trim() || null;
  if (!row) {
    // Bez wiersza scheduler niczego nie przygotowuje (`reminder-scheduler.ts` bierze `enabled = true`),
    // więc formularz pokazuje „wyłączone”; etapy i godzina zostają propozycją, którą zapis włącza (M10c).
    return { ...DEFAULT_REMINDER_SETTINGS, enabled: false, sender_name: nameFallback };
  }
  return {
    enabled: row.enabled,
    stage_1_enabled: row.stage_1_enabled,
    stage_1_days_after_due: row.stage_1_days_after_due,
    stage_2_enabled: row.stage_2_enabled,
    stage_2_days_after_due: row.stage_2_days_after_due,
    stage_3_enabled: row.stage_3_enabled,
    stage_3_days_after_due: row.stage_3_days_after_due,
    // Wiersz sprzed 00235 nie ma tych pól: czwarty etap zostaje wyłączony.
    stage_4_enabled: row.stage_4_enabled === true,
    stage_4_days_after_due: row.stage_4_days_after_due ?? 30,
    sender_name:
      typeof row.sender_name === 'string' && row.sender_name.trim()
        ? row.sender_name.trim()
        : nameFallback,
    sender_email: row.sender_email?.trim() || null,
    reply_to_email: row.reply_to_email?.trim() || null,
    pause_on_reply: row.pause_on_reply,
    pause_on_partial_payment: row.pause_on_partial_payment,
    send_on_weekdays_only: row.send_on_weekdays_only,
    send_hour: Math.min(REMINDER_LIMITS.hour.max, Math.max(REMINDER_LIMITS.hour.min, row.send_hour ?? 9)),
    max_reminders_per_invoice: Math.min(
      REMINDER_LIMITS.perInvoice.max,
      Math.max(REMINDER_LIMITS.perInvoice.min, row.max_reminders_per_invoice ?? 3),
    ),
  };
}

/** Limit przypomnień na fakturę, od którego czwarty etap może w ogóle pójść. */
export const STAGE_4_MIN_PER_INVOICE = 4;

/**
 * Walidacja zapisu ustawień po stronie serwera (przed bazą): liczby dni 1-90,
 * godzina 6-18, limit 1-20 (jak CHECK-i i `REMINDER_LIMITS`) oraz etap 4 tylko
 * z limitem co najmniej 4 (inaczej scheduler by go cicho nie zaplanował).
 * Zwraca komunikat dla klienta albo null.
 */
export function reminderSettingsRefusal(patch: Record<string, unknown>): string | null {
  const inRange = (v: unknown, min: number, max: number) =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  for (const key of ['stage_1_days_after_due', 'stage_2_days_after_due', 'stage_3_days_after_due', 'stage_4_days_after_due']) {
    if (patch[key] !== undefined && !inRange(patch[key], REMINDER_LIMITS.days.min, REMINDER_LIMITS.days.max)) {
      return 'Liczba dni po terminie musi być całkowita, od 1 do 90.';
    }
  }
  if (patch.send_hour !== undefined && !inRange(patch.send_hour, REMINDER_LIMITS.hour.min, REMINDER_LIMITS.hour.max)) {
    return 'Godzina wysyłki musi być od 6 do 18.';
  }
  if (patch.max_reminders_per_invoice !== undefined &&
      !inRange(patch.max_reminders_per_invoice, REMINDER_LIMITS.perInvoice.min, REMINDER_LIMITS.perInvoice.max)) {
    return 'Limit przypomnień na fakturę musi być od 1 do 20.';
  }
  if (patch.stage_4_enabled === true && typeof patch.max_reminders_per_invoice === 'number' &&
      patch.max_reminders_per_invoice < STAGE_4_MIN_PER_INVOICE) {
    return 'Etap 4 (ostateczne wezwanie) wymaga limitu przypomnień na fakturę co najmniej 4. Zwiększ limit albo wyłącz etap 4.';
  }
  return null;
}
