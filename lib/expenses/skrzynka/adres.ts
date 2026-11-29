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

/** Sam adres małymi literami z „Nazwa <adres>” albo z gołego adresu; inaczej null. */
export function normalizeSender(value: string): string | null {
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(value);
  const candidate = (angle ? angle[1] : value.trim()) ?? '';
  const email = candidate.toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ? email : null;
}
