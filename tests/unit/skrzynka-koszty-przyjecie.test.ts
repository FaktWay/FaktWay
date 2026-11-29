import { describe, expect, it, vi } from 'vitest';

import {
  inboxAddress,
  newInboxToken,
  normalizeSender,
  parseInboxToken,
} from '@/lib/expenses/skrzynka/adres';
import {
  MAX_ATTACHMENTS_PER_MAIL,
  processInboundMail,
  type InboundMail,
  type InboxDeps,
} from '@/lib/expenses/skrzynka/przyjecie';

/**
 * Krok 3.8, część 2: skrzynka mailowa na koszty z ochroną przed obcymi nadawcami.
 * Czerwień przed zmianą: modułów `lib/expenses/skrzynka/*` nie ma.
 */

const TOKEN = 'abcdefghjkmnpqrstuvw';
const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const PDF = Buffer.from('%PDF-1.4 test').toString('base64');

function mail(extra: Partial<InboundMail> = {}): InboundMail {
  return {
    messageId: '<m1@dostawca.pl>',
    from: 'Dostawca <faktury@dostawca.pl>',
    to: [inboxAddress(TOKEN, 'faktway.pl')],
    subject: 'Faktura 1/2026',
    senderVerified: true,
    attachments: [{ filename: 'f.pdf', contentType: 'application/pdf', contentBase64: PDF }],
    ...extra,
  };
}

function deps(extra: Partial<InboxDeps> = {}): InboxDeps & { accepted: string[]; log: unknown[] } {
  const accepted: string[] = [];
  const log: unknown[] = [];
  const base: InboxDeps = {
    domain: 'faktway.pl',
    isEnabled: async () => true,
    findMailbox: async (t) => (t === TOKEN ? { tenantId: TENANT, ownerId: OWNER, enabled: true } : null),
    isSenderAllowed: async (_t, email) => email === 'faktury@dostawca.pl',
    allow: async () => true,
    claim: async () => ({ state: 'new', done: 0 }),
    accept: async (_t, _u, file) => {
      accepted.push(file.name);
      return { success: true, ocrJobId: `ocr-${accepted.length}` };
    },
    progress: async () => undefined,
    finish: async (_c, outcome) => {
      log.push(outcome);
    },
    refuseLog: async (_t, _m, reason) => {
      log.push({ refused: reason });
    },
  };
  return Object.assign({ ...base, ...extra }, { accepted, log });
}

describe('adres skrzynki', () => {
  it('token ma 20 znaków bez znaków mylących, adres i odczyt są odwrotne', () => {
    const t = newInboxToken();
    expect(t).toMatch(/^[a-hjkmnp-z2-9]{20}$/);
    expect(parseInboxToken([inboxAddress(t, 'faktway.pl')], 'faktway.pl')).toBe(t);
  });
  it('obcą domenę i zły token odrzuca', () => {
    expect(parseInboxToken(['koszty-' + TOKEN + '@inna.pl'], 'faktway.pl')).toBeNull();
    expect(parseInboxToken(['koszty-krotki@faktway.pl'], 'faktway.pl')).toBeNull();
    expect(parseInboxToken(['ktos@faktway.pl'], 'faktway.pl')).toBeNull();
  });
  it('nadawca: adres z nazwą i wielkie litery', () => {
    expect(normalizeSender('Jan K. <Jan@Firma.PL>')).toBe('jan@firma.pl');
    expect(normalizeSender('bez adresu')).toBeNull();
  });
});

describe('processInboundMail', () => {
  it('lista dozwolonych nadawców: dozwolony przechodzi, PDF trafia do odczytu', async () => {
    const d = deps();
    const r = await processInboundMail(mail(), d);
    expect(r).toMatchObject({ result: 'accepted', accepted: 1 });
    expect(d.accepted).toEqual(['f.pdf']);
  });

  it('obcy nadawca: odmowa, nic nie trafia do odczytu, wpis w dzienniku firmy', async () => {
    const d = deps();
    const r = await processInboundMail(mail({ from: 'ktos@obcy.pl' }), d);
    expect(r).toMatchObject({ result: 'refused', reason: 'sender_not_allowed' });
    expect(d.accepted).toEqual([]);
    expect(d.log).toContainEqual({ refused: 'sender_not_allowed' });
  });

  it('nadawca dozwolony, ale nadany bez potwierdzenia domeny (podszycie): odmowa', async () => {
    const d = deps();
    const r = await processInboundMail(mail({ senderVerified: false }), d);
    expect(r).toMatchObject({ result: 'refused', reason: 'sender_not_verified' });
    expect(d.accepted).toEqual([]);
  });

  it('nieznany adres: odmowa bez wpisu w dzienniku (bez zalewu)', async () => {
    const d = deps();
    const r = await processInboundMail(mail({ to: ['koszty-zzzzzzzzzzzzzzzzzzzz@faktway.pl'] }), d);
    expect(r).toMatchObject({ result: 'refused', reason: 'unknown_address' });
    expect(d.log).toEqual([]);
  });

  it('wyłącznik wyłączony: nic nie czytamy z bazy skrzynek', async () => {
    const findMailbox = vi.fn();
    const r = await processInboundMail(mail(), deps({ isEnabled: async () => false, findMailbox }));
    expect(r).toMatchObject({ result: 'refused', reason: 'disabled' });
    expect(findMailbox).not.toHaveBeenCalled();
  });

  it('błąd odczytu wyłącznika to nie „tak”', async () => {
    const r = await processInboundMail(
      mail(),
      deps({ isEnabled: async () => { throw new Error('baza'); } }),
    );
    expect(r).toMatchObject({ result: 'refused', reason: 'disabled' });
  });

  it('limit na firmę i na nadawcę', async () => {
    const d1 = deps({ allow: async (key) => !key.startsWith('tenant:') });
    expect(await processInboundMail(mail(), d1)).toMatchObject({ reason: 'rate_limited' });
    const d2 = deps({ allow: async (key) => !key.startsWith('sender:') });
    expect(await processInboundMail(mail(), d2)).toMatchObject({ reason: 'rate_limited' });
    expect(d2.accepted).toEqual([]);
  });

  it('bez załącznika, z załącznikiem niewspieranego typu i z samymi obrazami inline: odmowa z powodem', async () => {
    const none = await processInboundMail(mail({ attachments: [] }), deps());
    expect(none).toMatchObject({ reason: 'no_attachment' });
    const zip = await processInboundMail(
      mail({ attachments: [{ filename: 'a.zip', contentType: 'application/zip', contentBase64: PDF }] }),
      deps(),
    );
    expect(zip).toMatchObject({ reason: 'no_attachment' });
    const inline = await processInboundMail(
      mail({ attachments: [{ filename: 'logo.png', contentType: 'image/png', contentBase64: PDF, inline: true }] }),
      deps(),
    );
    expect(inline).toMatchObject({ reason: 'no_attachment' });
  });

  it('za dużo załączników: odmowa całej wiadomości', async () => {
    const att = Array.from({ length: MAX_ATTACHMENTS_PER_MAIL + 1 }, (_, i) => ({
      filename: `f${i}.pdf`,
      contentType: 'application/pdf',
      contentBase64: PDF,
    }));
    const d = deps();
    expect(await processInboundMail(mail({ attachments: att }), d)).toMatchObject({ reason: 'too_many_attachments' });
    expect(d.accepted).toEqual([]);
  });

  it('powtórka tej samej wiadomości (ponowienie mostu): nic nie przyjmujemy drugi raz', async () => {
    const d = deps({ claim: async () => ({ state: 'duplicate' }) });
    expect(await processInboundMail(mail(), d)).toMatchObject({ result: 'duplicate' });
    expect(d.accepted).toEqual([]);
  });

  it('ponowienie po awarii w połowie wznawia od pierwszego nieprzyjętego załącznika', async () => {
    const att = ['a', 'b', 'c'].map((n) => ({ filename: `${n}.pdf`, contentType: 'application/pdf', contentBase64: PDF }));
    const d = deps({ claim: async () => ({ state: 'resume', done: 2 }) });
    const r = await processInboundMail(mail({ attachments: att }), d);
    expect(d.accepted).toEqual(['c.pdf']);
    expect(r).toMatchObject({ result: 'accepted' });
  });

  it('błąd serwera przy zapisie załącznika przerywa (most ponowi), a postęp zostaje', async () => {
    const progress = vi.fn(async () => undefined);
    const att = ['a', 'b'].map((n) => ({ filename: `${n}.pdf`, contentType: 'application/pdf', contentBase64: PDF }));
    let n = 0;
    const d = deps({
      progress,
      accept: async () => (++n === 2 ? { success: false, status: 500, error: 'x' } : { success: true, ocrJobId: 'o' }),
    });
    await expect(processInboundMail(mail({ attachments: att }), d)).rejects.toThrow();
    expect(progress).toHaveBeenCalledWith(expect.anything(), 1);
  });

  it('odmowa 4xx jednego załącznika nie gubi pozostałych', async () => {
    const att = ['a', 'b'].map((n) => ({ filename: `${n}.pdf`, contentType: 'application/pdf', contentBase64: PDF }));
    let n = 0;
    const d = deps({
      accept: async () => (++n === 1 ? { success: false, status: 413, error: 'za duży' } : { success: true, ocrJobId: 'o' }),
    });
    expect(await processInboundMail(mail({ attachments: att }), d)).toMatchObject({
      result: 'accepted',
      accepted: 1,
      skipped: 1,
    });
  });
});
