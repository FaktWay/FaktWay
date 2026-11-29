'use client';

import { useState, useTransition } from 'react';
import { RiLoader4Line } from '@remixicon/react';
import { toast } from 'sonner';

import {
  type ReminderSettingsPayload,
  updateReminderSettingsAction,
} from '@/app/actions/reminders';
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import {
  REMINDER_LIMITS,
  STAGE_4_MIN_PER_INVOICE,
  reminderSettingsFromRow,
  type ReminderSettings,
  type ReminderSettingsRow,
} from '@/lib/reminders/settings-model';

type SettingsRow = ReminderSettingsRow;
/** Model i wartości domyślne: `lib/reminders/settings-model.ts` (ten sam odczyt dla telefonu). */
export type Settings = ReminderSettings;

interface Props {
  initialSettings: SettingsRow;
  tenantName: string;
}

const rowToSettings = reminderSettingsFromRow;

function toPayload(s: Settings): ReminderSettingsPayload {
  const days = (n: number) => Math.min(REMINDER_LIMITS.days.max, Math.max(REMINDER_LIMITS.days.min, n));
  return {
    enabled: s.enabled,
    stage_1_enabled: s.stage_1_enabled,
    stage_1_days_after_due: days(s.stage_1_days_after_due),
    stage_2_enabled: s.stage_2_enabled,
    stage_2_days_after_due: days(s.stage_2_days_after_due),
    stage_3_enabled: s.stage_3_enabled,
    stage_3_days_after_due: days(s.stage_3_days_after_due),
    stage_4_enabled: s.stage_4_enabled,
    stage_4_days_after_due: days(s.stage_4_days_after_due),
    sender_name: s.sender_name?.trim() || null,
    sender_email: s.sender_email?.trim() || null,
    reply_to_email: s.reply_to_email?.trim() || null,
    pause_on_reply: s.pause_on_reply,
    pause_on_partial_payment: s.pause_on_partial_payment,
    send_on_weekdays_only: s.send_on_weekdays_only,
    send_hour: Math.min(REMINDER_LIMITS.hour.max, Math.max(REMINDER_LIMITS.hour.min, s.send_hour)),
    max_reminders_per_invoice: Math.min(
      REMINDER_LIMITS.perInvoice.max,
      Math.max(REMINDER_LIMITS.perInvoice.min, s.max_reminders_per_invoice),
    ),
  };
}

const STAGE_META = [
  {
    enabled: 'stage_1_enabled',
    days: 'stage_1_days_after_due',
    name: 'Etap 1: Uprzejme przypomnienie',
    desc: 'Wczesne, miłe pytanie',
  },
  {
    enabled: 'stage_2_enabled',
    days: 'stage_2_days_after_due',
    name: 'Etap 2: Stanowcze przypomnienie',
    desc: 'Bardziej formalne wezwanie',
  },
  {
    enabled: 'stage_3_enabled',
    days: 'stage_3_days_after_due',
    name: 'Etap 3: Przedsądowe wezwanie',
    desc: 'Z PDF, ostrzeżenie o sądzie',
  },
  {
    enabled: 'stage_4_enabled',
    days: 'stage_4_days_after_due',
    name: 'Etap 4: Ostateczne wezwanie',
    desc: 'Z PDF, termin 3 dni roboczych; wymaga limitu przypomnień co najmniej 4',
  },
] as const;

export function ReminderSettingsForm({
  initialSettings,
  tenantName,
}: Props) {
  const [settings, setSettings] = useState<Settings>(() =>
    rowToSettings(initialSettings, tenantName),
  );
  const [isSaving, startSave] = useTransition();

  const update = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
  };

  const handleSave = () => {
    startSave(async () => {
      const result = await updateReminderSettingsAction(toPayload(settings));
      if (result.success) {
        toast.success('Ustawienia zapisane');
      } else {
        toast.error(result.error ?? 'Błąd zapisu');
      }
    });
  };

  const parseBoundedInt = (raw: string, fallback: number, min: number, max: number) => {
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };

  // Wygląd z Finory: przełączniki jak `notifications/quiet-hours-card.tsx`
  // i `security-preferences-card.tsx`, pola liczbowe jak wiersze
  // `general/index.tsx` (etykieta i opis po lewej, pole po prawej), sekcje
  // rozdzielone `Separator`, zapis pod spodem jak w `change-password-card.tsx`.
  return (
    <FieldGroup>
      <Field orientation="horizontal" className="items-center!">
        <FieldContent>
          <FieldLabel htmlFor="reminders-enabled">
            {settings.enabled ? 'Flo pilnuje terminów' : 'Flo nie pilnuje terminów'}
          </FieldLabel>
          <FieldDescription>
            {settings.enabled
              ? 'Po terminie przygotuję ponaglenie i pokażę Ci je do zatwierdzenia'
              : 'Nie odezwę się w sprawie przeterminowanych faktur'}
          </FieldDescription>
          <FieldDescription>
            Flo przygotowuje ponaglenia do przeterminowanych faktur. Wysyłasz je
            Ty, jednym kliknięciem — nic nie wychodzi automatycznie.
          </FieldDescription>
        </FieldContent>
        <Switch
          id="reminders-enabled"
          checked={settings.enabled}
          onCheckedChange={(v) => update('enabled', v)}
        />
      </Field>

      <Separator />

      <div>
        <FieldLabel>Etapy przypomnień</FieldLabel>
        <FieldDescription>Skonfiguruj kiedy i jakie przypomnienia wysyłać</FieldDescription>
      </div>

      {STAGE_META.map((meta, idx) => (
        <div
          key={meta.enabled}
          className="flex flex-col gap-3 border p-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <Field orientation="horizontal" className="items-center! sm:w-auto sm:flex-1">
            <Switch
              id={`stage-${idx}`}
              checked={settings[meta.enabled]}
              onCheckedChange={(v) => update(meta.enabled, v)}
            />
            <FieldContent>
              <FieldLabel htmlFor={`stage-${idx}`}>{meta.name}</FieldLabel>
              <FieldDescription>{meta.desc}</FieldDescription>
            </FieldContent>
          </Field>
          <div className="flex shrink-0 items-center gap-2">
            <FieldLabel htmlFor={`days-${idx}`} className="text-muted-foreground text-xs font-normal whitespace-nowrap">
              Dni po terminie:
            </FieldLabel>
            <Input
              id={`days-${idx}`}
              type="number"
              min={1}
              max={90}
              value={settings[meta.days]}
              onChange={(e) =>
                update(
                  meta.days,
                  parseBoundedInt(e.target.value, settings[meta.days], 1, 90),
                )
              }
              className="w-20"
              disabled={!settings[meta.enabled]}
            />
          </div>
        </div>
      ))}

      {settings.stage_4_enabled && settings.max_reminders_per_invoice < STAGE_4_MIN_PER_INVOICE && (
        <p role="alert" className="text-destructive text-sm">
          Etap 4 wymaga limitu przypomnień na fakturę co najmniej {STAGE_4_MIN_PER_INVOICE}. Zwiększ limit poniżej albo
          wyłącz etap 4, bo przy obecnym limicie ostateczne wezwanie nie zostanie wysłane.
        </p>
      )}

      <Separator />

      <div>
        <FieldLabel>Inteligentne reguły</FieldLabel>
        <FieldDescription>Anti-spam i smart pauzy</FieldDescription>
      </div>

      <SmartToggle
        id="pause-on-reply"
        label="Pauza po odpowiedzi klienta"
        desc="Wstrzymaj przypomnienia jeśli klient odpisał na email"
        checked={settings.pause_on_reply}
        onChange={(v) => update('pause_on_reply', v)}
      />

      <SmartToggle
        id="pause-on-partial-payment"
        label="Pauza po częściowej płatności"
        desc="Wstrzymaj jeśli klient zapłacił choć część (negocjacja w toku)"
        checked={settings.pause_on_partial_payment}
        onChange={(v) => update('pause_on_partial_payment', v)}
      />

      <SmartToggle
        id="send-on-weekdays-only"
        label="Wysyłaj tylko w dni robocze"
        desc="Pomijaj soboty i niedziele"
        checked={settings.send_on_weekdays_only}
        onChange={(v) => update('send_on_weekdays_only', v)}
      />

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="send-hour">Godzina wysyłki</FieldLabel>
          <FieldDescription>Najlepiej rano przed godzinami pracy (6–18)</FieldDescription>
        </FieldContent>
        <Input
          id="send-hour"
          type="number"
          min={6}
          max={18}
          value={settings.send_hour}
          onChange={(e) =>
            update(
              'send_hour',
              parseBoundedInt(e.target.value, settings.send_hour, 6, 18),
            )
          }
          className="w-full sm:w-64"
        />
      </Field>

      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor="max-reminders">Maks. przypomnień na fakturę</FieldLabel>
          <FieldDescription>Limit etapów w kolejce (scheduler)</FieldDescription>
        </FieldContent>
        <Input
          id="max-reminders"
          type="number"
          min={1}
          max={20}
          value={settings.max_reminders_per_invoice}
          onChange={(e) =>
            update(
              'max_reminders_per_invoice',
              parseBoundedInt(
                e.target.value,
                settings.max_reminders_per_invoice,
                1,
                20,
              ),
            )
          }
          className="w-full sm:w-64"
        />
      </Field>

      <Separator />

      <div>
        <FieldLabel>Dane nadawcy</FieldLabel>
        <FieldDescription>
          Nazwa pojawi się w stopce emaila i jako „Od:”. Wysyłamy z adresu
          FaktWay w imieniu Twojej firmy — odpowiedzi klientów trafią na
          adres poniżej.
        </FieldDescription>
      </div>

      <Field orientation="responsive" className="flex-col!">
        <FieldContent>
          <FieldLabel htmlFor="sender-name">Imię i nazwisko / nazwa nadawcy</FieldLabel>
        </FieldContent>
        <div className="w-full!">
          <Input
            id="sender-name"
            value={settings.sender_name ?? ''}
            onChange={(e) =>
              update(
                'sender_name',
                e.target.value === '' ? null : e.target.value,
              )
            }
            placeholder={tenantName}
          />
        </div>
      </Field>

      <Field orientation="responsive" className="flex-col!">
        <FieldContent>
          <FieldLabel htmlFor="reply-to">Email do odpowiedzi (Reply-To)</FieldLabel>
          <FieldDescription>Klient odpisuje tu, nie na nasz email systemowy</FieldDescription>
        </FieldContent>
        <div className="w-full!">
          <Input
            id="reply-to"
            type="email"
            autoComplete="off"
            value={settings.reply_to_email ?? ''}
            onChange={(e) =>
              update(
                'reply_to_email',
                e.target.value === '' ? null : e.target.value,
              )
            }
            placeholder="kontakt@twoja-firma.pl"
          />
        </div>
      </Field>

      <Separator />

      <div>
        <Button type="button" onClick={handleSave} disabled={isSaving}>
          {isSaving ? <RiLoader4Line className="animate-spin" aria-hidden /> : null}
          Zapisz ustawienia
        </Button>
      </div>
    </FieldGroup>
  );
}

function SmartToggle({
  id,
  label,
  desc,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  desc: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Field orientation="horizontal" className="items-center!">
      <FieldContent>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <FieldDescription>{desc}</FieldDescription>
      </FieldContent>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </Field>
  );
}
