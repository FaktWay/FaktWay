import { beforeEach, expect, it, vi } from 'vitest';

/** PDF faktury spoza KSeF z karty firmy A przy aktywnej B: odczyt zużywał limit AI firmy B, a oryginał szedł w jej kontekście. */
const m = vi.hoisted(() => ({ odczyt: vi.fn(), oryginal: vi.fn() }));
vi.mock('@/lib/import/outside-ksef-pdf-odczyt', () => ({ odczytajPdfSpozaKsef: m.odczyt }));
vi.mock('@/lib/import/outside-ksef-oryginal', () => ({ dolaczOryginalSpozaKsef: m.oryginal }));
vi.mock('@/lib/feature-flags/maintenance', () => ({ MAINTENANCE_PATH: '/przerwa-techniczna', isMaintenanceMode: async () => false }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({
  ...(await orig<typeof import('@/lib/supabase/auth-context')>()),
  requireUserAndActiveOrg: async () => ({ user: { id: 'u-1' }, tenantId: 'firma-b', supabase: {}, role: 'owner' }),
}));

import { POST } from '@/app/api/uploads/faktura-pdf/route';

async function wyslij(tryb: string, firma: string | null) {
  const form = new FormData();
  form.set('tryb', tryb);
  form.set('invoiceId', 'faktura-a');
  form.set('plik', new File(['%PDF-1.7'], 'faktura.pdf', { type: 'application/pdf' }));
  if (firma !== null) form.set('tenantId', firma);
  const z = new Request('https://faktway.test/api/uploads/faktura-pdf', { method: 'POST', body: form });
  const body = await z.arrayBuffer();
  const odp = await POST(new Request(z.url, {
    method: 'POST', body,
    headers: { 'content-type': z.headers.get('content-type')!, 'content-length': String(body.byteLength), origin: 'https://faktway.test', host: 'faktway.test' },
  }));
  return { status: odp.status, blad: ((await odp.json()) as { error?: string }).error };
}

beforeEach(() => {
  m.odczyt.mockReset().mockResolvedValue({ success: true, wypelnienie: {} });
  m.oryginal.mockReset().mockResolvedValue({ success: true });
});

it.each([
  ['odczyt', 'firma-a', /odśwież tę stronę/],
  ['odczyt', null, /odśwież tę stronę/],
  ['oryginal', 'firma-a', /Faktura jest zapisana.*pliku PDF nie dołączyliśmy/],
  ['oryginal', null, /Faktura jest zapisana.*pliku PDF nie dołączyliśmy/],
])('%s z karty %s przy aktywnej firmie B: 409 bez odczytu i zapisu', async (tryb, firma, tekst) => {
  expect(await wyslij(tryb, firma)).toEqual({ status: 409, blad: expect.stringMatching(tekst) });
  expect([m.odczyt.mock.calls, m.oryginal.mock.calls]).toEqual([[], []]);
});

it.each(['odczyt', 'oryginal'])('%s z karty aktywnej firmy działa jak dotąd', async (tryb) => {
  expect(await wyslij(tryb, 'firma-b')).toEqual({ status: 200, blad: undefined });
  expect(m.odczyt.mock.calls.length + m.oryginal.mock.calls.length).toBe(1);
});
