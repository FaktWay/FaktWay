import { createHmac } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ process: vi.fn(), captureException: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: mocks.captureException }));
vi.mock('@/lib/expenses/skrzynka/magazyn', () => ({
  inboxDeps: () => ({}),
  skrzynkaDomain: () => process.env.EXPENSE_INBOX_DOMAIN?.toLowerCase() ?? null,
}));
vi.mock('@/lib/expenses/skrzynka/przyjecie', async (orig) => ({
  ...(await orig<typeof import('@/lib/expenses/skrzynka/przyjecie')>()),
  processInboundMail: mocks.process,
}));

import { POST } from '@/app/api/email/expense-inbox/route';

const SECRET = 'lokalny-sekret-skrzynki';
const body = JSON.stringify({
  messageId: '<a@b>',
  from: 'x@y.pl',
  to: ['koszty-abcdefghjkmnpqrstuvw@faktway.pl'],
  subject: 's',
  senderVerified: true,
  attachments: [],
});
const sign = (raw: string, secret = SECRET) => 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
const req = (raw: string, signature?: string) =>
  new Request('https://app.example.test/api/email/expense-inbox', {
    method: 'POST',
    headers: signature ? { 'x-faktway-signature': signature } : {},
    body: raw,
  });

describe('POST /api/email/expense-inbox', () => {
  beforeEach(() => {
    process.env.EXPENSE_INBOX_WEBHOOK_SECRET = SECRET;
    process.env.EXPENSE_INBOX_DOMAIN = 'faktway.pl';
    mocks.process.mockReset();
  });
  afterEach(() => {
    delete process.env.EXPENSE_INBOX_WEBHOOK_SECRET;
    delete process.env.EXPENSE_INBOX_DOMAIN;
  });

  it('bez sekretu w środowisku: 503 i nic nie przetwarza', async () => {
    delete process.env.EXPENSE_INBOX_WEBHOOK_SECRET;
    expect((await POST(req(body, sign(body)))).status).toBe(503);
    expect(mocks.process).not.toHaveBeenCalled();
  });

  it('brak albo zły podpis: 401', async () => {
    expect((await POST(req(body))).status).toBe(401);
    expect((await POST(req(body, sign(body, 'inny')))).status).toBe(401);
    expect((await POST(req(body, 'sha256=zz'))).status).toBe(401);
    expect(mocks.process).not.toHaveBeenCalled();
  });

  it('zły kształt wiadomości: 400', async () => {
    const bad = JSON.stringify({ messageId: 'x' });
    expect((await POST(req(bad, sign(bad)))).status).toBe(400);
  });

  it('odmowa to 200 z powodem i komunikatem (most nie ponawia)', async () => {
    mocks.process.mockResolvedValue({ result: 'refused', reason: 'sender_not_allowed' });
    const res = await POST(req(body, sign(body)));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: 'refused', reason: 'sender_not_allowed' });
  });

  it('awaria to 500 (most ponowi)', async () => {
    mocks.process.mockRejectedValue(new Error('baza'));
    expect((await POST(req(body, sign(body)))).status).toBe(500);
    expect(mocks.captureException).toHaveBeenCalled();
  });
});
