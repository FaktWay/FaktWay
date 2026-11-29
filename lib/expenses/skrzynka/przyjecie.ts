/**
 * Przyjęcie wiadomości ze skrzynki na koszty (krok 3.8, część 2).
 *
 * Czysta logika z wstrzykniętymi zależnościami (baza, kolejka, limity), żeby
 * testować ją na prawdziwej ścieżce bez sieci. Kolejność bramek:
 *
 *   wyłącznik -> adres (token) -> limit na firmę -> potwierdzenie nadawcy
 *   -> lista dozwolonych nadawców -> limit na nadawcę -> załączniki
 *   -> zgłoszenie wiadomości (idempotencja) -> odczyt każdego załącznika
 *
 * DECYZJA AGENTA zamiast księgowej i prawnika (do potwierdzenia przed
 * włączeniem u klientów): obcy nadawca nie może wprowadzić dokumentu do
 * firmy (odmowa bez wyjątku), a „nadawca z listy” znaczy nadawca, którego
 * domenę most pocztowy potwierdził (SPF/DKIM zgodne z From, pole
 * `senderVerified`); sam nagłówek From da się podrobić. Najbezpieczniejsza z
 * rozważonych opcji (lista bez potwierdzenia, brak listy z samym tokenem w
 * adresie, lista z potwierdzeniem). Źródło: z pamięci (zasady DMARC, RFC 7489),
 * do potwierdzenia przez prawnika w sprawie danych osobowych w załącznikach.
 *
 * Powody odmowy (`reason`) mają komunikat dla klienta (`REFUSAL_MESSAGES`),
 * a ścieżka operatora to `expense_inbox_messages` (dziennik) i runbook.
 *
 * PONOWIENIE: most ponawia żądanie przy 5xx. Wiadomość jest zgłaszana kluczem
 * (firma, messageId); `done` mówi, ile załączników już przyjęto, więc ponowienie
 * po awarii w połowie wznawia od pierwszego nieprzyjętego i nigdy nie dubluje.
 */

import { inboxAddress, normalizeSender, parseInboxToken } from './adres';

export const MAX_ATTACHMENTS_PER_MAIL = 5;
/** Wiadomości na firmę na godzinę (wszyscy nadawcy razem, także odrzucani). */
export const TENANT_MAILS_PER_HOUR = 60;
/** Wiadomości na nadawcę w firmie na godzinę. */
export const SENDER_MAILS_PER_HOUR = 20;

export interface InboundAttachment {
  filename: string;
  contentType: string;
  contentBase64: string;
  /** Obraz wbudowany w treść (stopka, logo): nie jest dokumentem kosztu. */
  inline?: boolean;
}

export interface InboundMail {
  messageId: string;
  from: string;
  to: string[];
  subject: string;
  /** Most potwierdził, że domena z From przeszła SPF/DKIM zgodnie z DMARC. */
  senderVerified: boolean;
  attachments: InboundAttachment[];
}

export type RefusalReason =
  | 'disabled'
  | 'unknown_address'
  | 'mailbox_disabled'
  | 'rate_limited'
  | 'sender_not_verified'
  | 'sender_not_allowed'
  | 'no_attachment'
  | 'too_many_attachments';

export const REFUSAL_MESSAGES: Record<RefusalReason, string> = {
  disabled: 'Skrzynka na koszty jest wyłączona.',
  unknown_address: 'Nie ma takiej skrzynki.',
  mailbox_disabled: 'Skrzynka na koszty tej firmy jest wyłączona. Włącz ją w ustawieniach firmy.',
  rate_limited: 'Za dużo wiadomości w krótkim czasie. Spróbuj za godzinę albo wgraj dokument w Kosztach.',
  sender_not_verified:
    'Nie potwierdziliśmy nadawcy (jego domena nie przeszła kontroli SPF/DKIM). Wgraj dokument w Kosztach albo poproś nadawcę o wysłanie z poprawnie skonfigurowanej poczty.',
  sender_not_allowed:
    'Adresu nadawcy nie ma na liście dozwolonych. Dodaj go w ustawieniach skrzynki albo wgraj dokument w Kosztach.',
  no_attachment:
    'Wiadomość nie ma załącznika, który da się odczytać (PDF albo zdjęcie JPG, PNG, WEBP, GIF). Wgraj dokument w Kosztach.',
  too_many_attachments: `Wiadomość ma więcej niż ${MAX_ATTACHMENTS_PER_MAIL} załączników. Wyślij je w kilku wiadomościach albo wgraj w Kosztach.`,
};

export interface MailboxRow {
  tenantId: string;
  /** Osoba, na którą zapisujemy zadanie odczytu (właściciel, który włączył skrzynkę). */
  ownerId: string;
  enabled: boolean;
}

export type AcceptOutcome =
  | { success: true; ocrJobId: string }
  | { success: false; status: number; error: string };

export interface ClaimHandle {
  id: string;
  tenantId: string;
}

export type ClaimResult =
  | { state: 'new'; done: number; handle?: ClaimHandle }
  | { state: 'resume'; done: number; handle?: ClaimHandle }
  | { state: 'duplicate' };

export interface InboxDeps {
  domain: string;
  isEnabled: () => Promise<boolean>;
  findMailbox: (token: string) => Promise<MailboxRow | null>;
  isSenderAllowed: (tenantId: string, email: string) => Promise<boolean>;
  /** Limit okna godzinnego; true = wolno. Klucz `tenant:<id>` albo `sender:<id>:<adres>`. */
  allow: (key: string, limit: number) => Promise<boolean>;
  claim: (tenantId: string, messageId: string, sender: string) => Promise<ClaimResult>;
  accept: (tenantId: string, ownerId: string, file: File) => Promise<AcceptOutcome>;
  /** Zapamiętuje, ile załączników przyjęto (wznowienie po awarii). */
  progress: (handle: ClaimHandle | undefined, done: number) => Promise<void>;
  finish: (handle: ClaimHandle | undefined, outcome: MailOutcome) => Promise<void>;
  /** Wpis o odmowie w dzienniku firmy (tylko gdy adres jest znany). */
  refuseLog: (tenantId: string, mail: InboundMail, reason: RefusalReason) => Promise<void>;
}

export type MailOutcome =
  | { result: 'accepted'; accepted: number; skipped: number; ocrJobIds: string[] }
  | { result: 'refused'; reason: RefusalReason }
  | { result: 'duplicate' };

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

function isReadable(att: InboundAttachment): boolean {
  if (att.inline) return false;
  const type = att.contentType.toLowerCase().split(';')[0]?.trim() ?? '';
  return type === 'application/pdf' || IMAGE_TYPES.has(type);
}

function toFile(att: InboundAttachment): File {
  const bytes = Buffer.from(att.contentBase64, 'base64');
  const type = att.contentType.toLowerCase().split(';')[0]?.trim() ?? 'application/octet-stream';
  return new File([new Uint8Array(bytes)], att.filename || 'zalacznik', { type });
}

export async function processInboundMail(
  mail: InboundMail,
  deps: InboxDeps,
): Promise<MailOutcome & { accepted?: number; skipped?: number; reason?: RefusalReason }> {
  const refused = (reason: RefusalReason): MailOutcome => ({ result: 'refused', reason });

  let enabled = false;
  try {
    enabled = await deps.isEnabled();
  } catch {
    enabled = false;
  }
  if (!enabled) return refused('disabled');

  const token = parseInboxToken(mail.to, deps.domain);
  const mailbox = token ? await deps.findMailbox(token) : null;
  if (!mailbox) return refused('unknown_address');
  if (!mailbox.enabled) return refused('mailbox_disabled');
  const { tenantId, ownerId } = mailbox;

  const deny = async (reason: RefusalReason): Promise<MailOutcome> => {
    await deps.refuseLog(tenantId, mail, reason);
    return refused(reason);
  };

  if (!(await deps.allow(`tenant:${tenantId}`, TENANT_MAILS_PER_HOUR))) return deny('rate_limited');

  const sender = normalizeSender(mail.from);
  // Brak potwierdzenia domeny przed listą: podrobione From dozwolonego nadawcy nie przejdzie.
  if (!sender || !mail.senderVerified) return deny('sender_not_verified');
  if (!(await deps.isSenderAllowed(tenantId, sender))) return deny('sender_not_allowed');
  if (!(await deps.allow(`sender:${tenantId}:${sender}`, SENDER_MAILS_PER_HOUR))) return deny('rate_limited');

  if (mail.attachments.length > MAX_ATTACHMENTS_PER_MAIL) return deny('too_many_attachments');
  const readable = mail.attachments.filter(isReadable);
  if (readable.length === 0) return deny('no_attachment');

  const claim = await deps.claim(tenantId, mail.messageId, sender);
  if (claim.state === 'duplicate') return { result: 'duplicate' };

  const ocrJobIds: string[] = [];
  let skipped = 0;
  let done = claim.done;
  for (let i = claim.done; i < readable.length; i++) {
    const outcome = await deps.accept(tenantId, ownerId, toFile(readable[i] as InboundAttachment));
    if (outcome.success) {
      ocrJobIds.push(outcome.ocrJobId);
    } else if (outcome.status >= 500) {
      // Most ponowi; postęp (`done`) zostaje, więc przyjęte już się nie powtórzą.
      throw new Error(`skrzynka koszty: zapis załącznika ${i + 1} nieudany (${outcome.status})`);
    } else {
      skipped += 1;
    }
    done = i + 1;
    await deps.progress(claim.handle, done);
  }

  const result: MailOutcome & { accepted: number; skipped: number } = {
    result: 'accepted',
    accepted: ocrJobIds.length,
    skipped,
    ocrJobIds,
  };
  await deps.finish(claim.handle, result);
  return result;
}

export { inboxAddress };
