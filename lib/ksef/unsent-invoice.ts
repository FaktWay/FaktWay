/**
 * B2b-2 (RP-TERM-05): faktura, która nie poszła do KSeF — termin, rodzaj
 * komunikatu i teksty dla klienta (mail i push z tego samego miejsca).
 * Bez efektów. Alarm i ślady: `lib/jobs/runners/ksef-unsent-alarm.ts`.
 */
import { sendableSpecialKinds } from '@/lib/ksef/kind-holds';
import { OPEN_DEADLINE_DAY, type KsefOutage } from '@/lib/ksef/offline-awarie';
import { SEND_ERROR_CODES, isAutoRequeueable, sendErrorClassOf } from '@/lib/ksef/send-error-classes';
import { regularSendDeadlineDay } from '@/lib/ksef/special-issue-date';
import { SUPPORT_EMAIL } from '@/lib/site';
import type { KsefEnvironment } from '@/types/ksef';

export type UnsentVariant = 'auto' | 'manual' | 'setup' | 'paused' | 'uncertain' | 'in-progress' | 'missed';

export interface UnsentFacts {
  invoice_kind: string | null;
  issue_date: string | null;
  ksef_status: string | null;
  last_error_code: string | null;
}

/**
 * Ostatni dzień (czas polski), w którym faktura może wyjść: zwykła do końca
 * następnego dnia roboczego (B2a, sobota wolna — RP-TERM-05, pytanie do
 * prawnika otwarte), dokument specjalny w dniu wystawienia (00147).
 * Awaria KSeF wydłuża termin zwykłej faktury (B2b-3); dopóki trwa, zwraca
 * `OPEN_DEADLINE_DAY`. `null` = brak poprawnej daty.
 */
export function unsentDeadlineDay(
  facts: Pick<UnsentFacts, 'invoice_kind' | 'issue_date'>,
  outages: readonly KsefOutage[] = [],
): string | null {
  const regular = regularSendDeadlineDay(facts.issue_date, outages);
  if (regular === null) return null;
  return facts.invoice_kind === 'regular' ? regular : facts.issue_date;
}

/**
 * Rodzaj komunikatu przed terminem; `null` = ten stan ma własne powiadomienie
 * (odrzucenie, powrót do szkicu, decyzja o duplikacie) albo nie wolno o nim
 * pisać do klienta (blokada ROZ: starszy worker mógł fakturę wysłać).
 */
export function unsentVariant(facts: UnsentFacts, env: KsefEnvironment): Exclude<UnsentVariant, 'missed'> | null {
  if (facts.ksef_status === 'queued') return 'in-progress';
  // `sending`: plik mógł już dotrzeć do KSeF.
  if (facts.ksef_status === 'sending') return 'uncertain';
  if (facts.ksef_status !== 'failed') return null;
  const code = facts.last_error_code;
  if (code === SEND_ERROR_CODES.ROZ_HOLD_RECONCILE || code === SEND_ERROR_CODES.KSEF_DUPLICATE_RECONCILE) return null;
  switch (sendErrorClassOf(code)) {
    case 'terminal':
      return null;
    case 'hold':
      return 'paused';
    case 'setup':
      return 'setup';
    case 'transient': {
      const held = facts.invoice_kind !== 'regular' &&
        !(sendableSpecialKinds(env) as readonly string[]).includes(facts.invoice_kind ?? '');
      if (held) return 'paused';
      return isAutoRequeueable(code) ? 'auto' : 'manual';
    }
    // `reconcile` oraz brak kodu albo kod spoza katalogu: nie wiadomo, co ma KSeF.
    default:
      return 'uncertain';
  }
}

export interface UnsentTexts {
  subject: string;
  pushTitle: string;
  what: string;
  todo: string;
  /** Termin i skutek; `null`, gdy termin już opisuje `what`. */
  deadlineNote: string | null;
}

const plDay = (day: string) => day.split('-').reverse().join('.');
const DO_NOT_REISSUE = 'Nie wystawiaj tej faktury drugi raz.';
const AFTER_DEADLINE =
  'Po terminie jej nie wyślemy: trzeba będzie wrócić do szkicu, usunąć go i wystawić fakturę od nowa.';

export function unsentTexts(variant: UnsentVariant, invoiceNumber: string, deadline: string): UnsentTexts {
  const pending = {
    subject: `Faktura ${invoiceNumber} jeszcze nie wyszła do KSeF`,
    pushTitle: 'Faktura jeszcze nie wyszła do KSeF',
    deadlineNote: deadline === OPEN_DEADLINE_DAY
      ? 'Trwa awaria KSeF: termin przesłania to 7 dni roboczych od jej zakończenia.'
      : `Termin przesłania: koniec dnia ${plDay(deadline)}.`,
  };
  const withConsequence = { ...pending, deadlineNote: `${pending.deadlineNote} ${AFTER_DEADLINE}` };
  switch (variant) {
    case 'auto':
      return {
        ...withConsequence,
        what: 'Wysyłka do KSeF się nie udała. Ponawiamy ją automatycznie.',
        todo: 'Na razie nie musisz nic robić. Nie wyślemy drugiej wiadomości o tym terminie, więc przed jego końcem sprawdź na karcie faktury, czy dostała numer KSeF.',
      };
    case 'manual':
      return {
        ...withConsequence,
        what: 'Wysyłka do KSeF się nie udała, a automat jej nie ponowi.',
        todo: 'Otwórz fakturę i wybierz „Wyślij ponownie” przed końcem terminu.',
      };
    case 'setup':
      return {
        ...withConsequence,
        what: 'Nie wysłaliśmy faktury, bo połączenie firmy z KSeF nie jest gotowe.',
        todo: 'Sprawdź certyfikat w ustawieniach KSeF, potem wyślij fakturę ponownie z jej karty.',
      };
    case 'paused':
      return {
        ...pending,
        what: 'Wysyłka tej faktury jest wstrzymana po stronie FaktWay.',
        todo: `${DO_NOT_REISSUE} Napisz na ${SUPPORT_EMAIL}, podając numer faktury.`,
      };
    case 'in-progress':
      return {
        ...pending,
        what: 'Faktura wciąż czeka na wysyłkę do KSeF.',
        todo: `${DO_NOT_REISSUE} Sprawdź kartę faktury przed końcem terminu. Jeśli stan się nie zmienia, napisz na ${SUPPORT_EMAIL}.`,
      };
    case 'uncertain':
      return {
        ...pending,
        subject: `Faktura ${invoiceNumber}: nie wiemy, czy dotarła do KSeF`,
        pushTitle: 'Nie wiemy, czy faktura dotarła do KSeF',
        what: 'Wysyłka się nie zakończyła i nie wiemy jeszcze, czy faktura dotarła do KSeF.',
        todo: `${DO_NOT_REISSUE} Napisz na ${SUPPORT_EMAIL}, sprawdzimy to.`,
      };
    case 'missed':
      return {
        subject: `Faktura ${invoiceNumber} nie wyszła do KSeF w terminie`,
        pushTitle: 'Faktura nie wyszła do KSeF w terminie',
        deadlineNote: null,
        what: /^\d{4}-/.test(deadline)
          ? `Termin przesłania do KSeF minął z końcem dnia ${plDay(deadline)}, a faktura nie ma potwierdzenia wysyłki.`
          : 'Nie możemy ustalić terminu przesłania do KSeF, a faktura nie ma potwierdzenia wysyłki.',
        todo: `Otwórz fakturę i sprawdź jej stan, zanim wystawisz nową. W razie wątpliwości napisz na ${SUPPORT_EMAIL}.`,
      };
  }
}
