import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Zdjęcie kosztu z karty firmy A przy aktywnej firmie B. Aktywna firma zmienia
 * się bez udziału tej karty: przełącznikiem w drugiej karcie albo samo, gdy
 * ktoś straci dostęp do A (Z-056). Trasa brała firmę tylko z ciasteczka, więc
 * paragon firmy A trafiał do kosztów firmy B.
 */
const m = vi.hoisted(() => ({ przyjete: [] as string[] }));
vi.mock('@/lib/expenses/accept-upload', () => ({
  acceptExpenseDocument: async (w: { tenantId: string }) => {
    m.przyjete.push(w.tenantId);
    return { success: true, ocrJobId: 'ocr-1' };
  },
}));
vi.mock('@/lib/feature-flags/maintenance', () => ({ MAINTENANCE_PATH: '/przerwa-techniczna', isMaintenanceMode: async () => false }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({
  ...(await orig<typeof import('@/lib/supabase/auth-context')>()),
  requireUserAndActiveOrg: async () => ({ user: { id: 'u-1' }, tenantId: 'firma-b', supabase: {}, role: 'accountant' }),
}));

import { POST } from '@/app/api/uploads/expense/route';
import { EXPENSE_TENANT_CHANGED_MESSAGE } from '@/lib/upload-limit';

const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);

/** Prawdziwa trasa z ciałem multipart, jak z przeglądarki. */
async function wyslij(firma: string | null): Promise<{ status: number; tresc: unknown }> {
  const form = new FormData();
  form.set('photo', new File([JPG], 'paragon.jpg', { type: 'image/jpeg' }));
  if (firma !== null) form.set('tenantId', firma);
  const zakodowane = new Request('https://faktway.test/api/uploads/expense', { method: 'POST', body: form });
  const body = await zakodowane.arrayBuffer();
  const odp = await POST(new Request('https://faktway.test/api/uploads/expense', {
    method: 'POST', body,
    headers: { 'content-type': zakodowane.headers.get('content-type')!, 'content-length': String(body.byteLength), origin: 'https://faktway.test', host: 'faktway.test' },
  }));
  return { status: odp.status, tresc: await odp.json() };
}

beforeEach(() => {
  m.przyjete = [];
});

describe('trasa zdjęcia kosztu', () => {
  it.each([['z karty firmy A', 'firma-a'], ['bez firmy karty (strona sprzed wdrożenia)', null], ['z pustą firmą', '']])(
    '%s przy aktywnej firmie B: 409, nic się nie zapisuje, komunikat mówi, co zrobić',
    async (_opis, firma) => {
      expect(await wyslij(firma)).toEqual({ status: 409, tresc: { success: false, error: EXPENSE_TENANT_CHANGED_MESSAGE } });
      expect(m.przyjete).toEqual([]);
      expect(EXPENSE_TENANT_CHANGED_MESSAGE).toMatch(/Nie dodaliśmy.*Odśwież stronę.*dodaj plik jeszcze raz/);
    },
  );

  it('z karty firmy B: koszt trafia do firmy B', async () => {
    expect(await wyslij('firma-b')).toEqual({ status: 200, tresc: { success: true, ocrJobId: 'ocr-1' } });
    expect(m.przyjete).toEqual(['firma-b']);
  });
});
