import { randomInt } from 'node:crypto';

/**
 * Adres skrzynki na koszty (krok 3.8, część 2): `koszty-<token>@<domena>`.
 * Token ma 20 znaków z alfabetu bez znaków mylących (bez i, l, o, 0, 1), więc
 * ok. 100 bitów: adresu nie da się zgadnąć, a jego wyciek unieważnia się
 * wymianą tokenu. Sam adres NIE jest ochroną przed obcymi nadawcami (trafia do
 * faktur, stopek, kontrahentów); ochroną jest lista dozwolonych nadawców
 * (`przyjecie.ts`).
 */

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const INBOX_TOKEN_LENGTH = 20;
const PREFIX = 'koszty-';

export function newInboxToken(): string {
  let out = '';
  for (let i = 0; i < INBOX_TOKEN_LENGTH; i++) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
}

export function inboxAddress(token: string, domain: string): string {
  return `${PREFIX}${token}@${domain}`;
}

const TOKEN_RE = new RegExp(`^${PREFIX}([${ALPHABET}]{${INBOX_TOKEN_LENGTH}})$`);

/** Pierwszy odbiorca w naszej domenie ze zgodnym tokenem; inaczej null. */
export function parseInboxToken(recipients: readonly string[], domain: string): string | null {
  const wanted = domain.toLowerCase();
  for (const raw of recipients) {
    const email = normalizeSender(raw);
    if (!email) continue;
    const at = email.lastIndexOf('@');
    if (email.slice(at + 1) !== wanted) continue;
    const m = TOKEN_RE.exec(email.slice(0, at));
    if (m) return m[1] ?? null;
  }
  return null;
}

const MAX_ADDRESS_LENGTH = 320;
const FORBIDDEN_CHAR = /[\s@<>]/;

/** Gołe local@domena.tld bez białych znaków i nawiasów; liniowo, bez regexu z nawrotami. */
function isPlainAddress(email: string): boolean {
  if (email.length > MAX_ADDRESS_LENGTH) return false;
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  if (!local || FORBIDDEN_CHAR.test(local) || /[\s<>]/.test(domain)) return false;
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1;
}

/** Zawartość pierwszych nawiasów „<…>” bez zagnieżdżeń i spacji; inaczej null. */
function angleContent(value: string): string | null {
  let from = 0;
  for (;;) {
    const open = value.indexOf('<', from);
    if (open === -1) return null;
    const close = value.indexOf('>', open + 1);
    if (close === -1) return null;
    const inner = value.slice(open + 1, close);
    if (!inner.includes('<') && !/\s/.test(inner) && isPlainAddress(inner)) return inner;
    from = open + 1;
  }
}

/** Sam adres małymi literami z „Nazwa <adres>” albo z gołego adresu; inaczej null. */
export function normalizeSender(value: string): string | null {
  if (value.length > 2 * MAX_ADDRESS_LENGTH) return null;
  const candidate = angleContent(value) ?? value.trim();
  const email = candidate.toLowerCase();
  return isPlainAddress(email) ? email : null;
}
