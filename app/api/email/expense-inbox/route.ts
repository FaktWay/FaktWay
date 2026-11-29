import { createHmac, timingSafeEqual } from 'node:crypto';

import * as Sentry from '@sentry/nextjs';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { inboxDeps, skrzynkaDomain } from '@/lib/expenses/skrzynka/magazyn';
import { processInboundMail, REFUSAL_MESSAGES } from '@/lib/expenses/skrzynka/przyjecie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/email/expense-inbox: wejście skrzynki mailowej na koszty (krok 3.8,
 * część 2). Wołuje je most pocztowy (przyjmuje pocztę dla `koszty-<token>@domena`,
 * sprawdza SPF/DKIM/DMARC i przekazuje wiadomość jako JSON). Nagłówek
 * `x-faktway-signature: sha256=<hex>` to HMAC-SHA256 surowego ciała kluczem
 * `EXPENSE_INBOX_WEBHOOK_SECRET`; bez sekretu albo przy złym podpisie trasa
 * odmawia (401/503), niczego nie czytając z bazy.
 *
 * Odpowiedzi dla mostu: 200 przy przyjęciu, powtórce i odmowie (most nie
 * ponawia odmów), 413 przy za dużym ciele, 5xx przy awarii (most ponawia;
 * ponowienie nie dubluje przyjętych załączników).
 *
 * Ciało: proxy Next buforuje do 10 MiB, więc wiadomość większa niż 9 MiB jest
 * odmowa 413 (załączniki w base64 puchną o ok. 1/3).
 */

const MAX_BODY_BYTES = 9 * 1024 * 1024;

const mailSchema = z.object({
  messageId: z.string().min(1).max(998),
  from: z.string().min(1).max(998),
  to: z.array(z.string().max(998)).min(1).max(50),
  subject: z.string().max(1000).default(''),
  senderVerified: z.boolean(),
  attachments: z
    .array(
      z.object({
        filename: z.string().max(255).default('zalacznik'),
        contentType: z.string().max(255),
        contentBase64: z.string(),
        inline: z.boolean().optional(),
      }),
    )
    .max(50),
});

function validSignature(raw: string, header: string | null, secret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  let received: Buffer;
  try {
    received = Buffer.from(header.slice(7), 'hex');
  } catch {
    return false;
  }
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export async function POST(req: Request): Promise<Response> {
  const secret = process.env.EXPENSE_INBOX_WEBHOOK_SECRET?.trim();
  const domain = skrzynkaDomain();
  if (!secret || !domain) return NextResponse.json({ error: 'not_configured' }, { status: 503 });

  const length = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'too_large' }, { status: 413 });
  }
  const raw = await req.text();
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return NextResponse.json({ error: 'too_large' }, { status: 413 });
  if (!validSignature(raw, req.headers.get('x-faktway-signature'), secret)) {
    return NextResponse.json({ error: 'bad_signature' }, { status: 401 });
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'bad_json' }, { status: 400 });
  }
  const parsed = mailSchema.safeParse(json);
  if (!parsed.success) return NextResponse.json({ error: 'bad_payload' }, { status: 400 });

  try {
    const outcome = await processInboundMail(parsed.data, inboxDeps(domain));
    if (outcome.result === 'refused') {
      return NextResponse.json({ result: 'refused', reason: outcome.reason, message: REFUSAL_MESSAGES[outcome.reason] });
    }
    return NextResponse.json({ result: outcome.result });
  } catch (error) {
    Sentry.captureException(error, { tags: { route: '/api/email/expense-inbox' } });
    return NextResponse.json({ error: 'failed' }, { status: 500 });
  }
}
