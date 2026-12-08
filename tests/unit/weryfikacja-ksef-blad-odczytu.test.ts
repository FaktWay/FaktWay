import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Invoice } from '@/types/invoice';

/**
 * WER-01 (nocny zespół, 02.12.2026): strażnik weryfikacji KSeF
 * (`lib/auth/ksef-verification-guard.ts`) zamieniał błąd odczytu `tenants`
 * (baza, PostgREST) na „firma niezweryfikowana” (`KsefNotVerifiedError`).
 * Skutki: worker wysyłki kończył fakturę na stałe (`NonRetriableError`
 * „Organizacja nie ma zweryfikowanego certyfikatu KSeF…”, kroki
 * `verify-ksef-claimed` i `submitInvoiceFullFlow`), a wysyłka ze strony,
 * telefonu i API odpowiadała „zweryfikuj certyfikat KSeF w Ustawieniach”,
 * choć firma jest zweryfikowana. Błąd odczytu ma być ponawiany przez job
 * albo dawać klientowi „spróbuj ponownie”; prawdziwy brak weryfikacji zostaje
 * odmową jak dotąd.
 *
 * Prawdziwy strażnik i prawdziwe kolejkowanie wysyłki; atrapa tylko bazy
 * (wzór kolejkowania: tests/unit/ksef-submit-enqueue-special-offline.test.ts).
 */

type Odczyt = { data: Record<string, unknown> | null; error: { code: string; message: string } | null };

const mocks = vi.hoisted(() => ({
  odczytWeryfikacji: vi.fn(),
  send: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/jobs/enqueue', () => ({ sendJobEvent: mocks.send }));
vi.mock('@/lib/audit/log', () => ({ logAudit: mocks.audit }));
// Globalny wyłącznik wysyłek: w tym teście zdjęty.
vi.mock('@/lib/ksef/submission-holds', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksef/submission-holds')>()),
  isKsefSubmissionPaused: async () => false,
}));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => baza, createClient: async () => baza }));
// Flagi globalne (m.in. 2FA przy wysyłce): wyłączone, bez odczytu z bazy
// (wzór: tests/unit/ksef-wysylka-sesja-tokenu.test.ts).
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: async () => false }));

import {
  KsefNotVerifiedError,
  requireKsefVerification,
  requireKsefVerificationForBackgroundJob,
} from '@/lib/auth/ksef-verification-guard';
import { enqueueKsefSubmitAfterDraft } from '@/lib/invoices/ksef-submit-enqueue';
import { classifySendError } from '@/lib/ksef/send-error-codes';

const invoiceId = '11111111-1111-4111-8111-111111111111';
const tenantId = '22222222-2222-4222-8222-222222222222';
const BLAD_BAZY = { code: '57014', message: 'canceling statement due to statement timeout' };

/** Atrapa PostgREST: odczyt znacznika weryfikacji z `tenants`, zapis odmowy w dzienniku prób. */
const baza = {
  from(table: string) {
    let kolumny = '';
    const query = {
      select: (cols = '') => { kolumny = cols; return query; },
      eq: () => query,
      maybeSingle: async (): Promise<Odczyt> => {
        if (table !== 'tenants' || !kolumny.includes('ksef_verified_at')) throw new Error(`Nieoczekiwany odczyt: ${table} ${kolumny}`);
        return mocks.odczytWeryfikacji();
      },
      single: async () => ({ data: { ksef_credentials_encrypted: 'ZmFrZQ==' }, error: null }),
      insert: () => ({ abortSignal: async () => ({ error: null }) }),
    };
    return query;
  },
} as unknown as SupabaseClient;

const wysylka = {
  supabase: baza, tenantId, userId: '33333333-3333-4333-8333-333333333333',
  invoiceId, nip: '1234567890', invoice: { internalNumber: 'TEST-1' } as Invoice, auditKind: 'regular' as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.odczytWeryfikacji.mockResolvedValue({ data: null, error: BLAD_BAZY });
});

describe('WER-01: błąd odczytu weryfikacji KSeF to nie „firma niezweryfikowana”', () => {
  it('worker: błąd bazy nie jest KsefNotVerifiedError, więc wysyłka idzie do ponowienia, a nie kończy się na stałe', async () => {
    const blad = await requireKsefVerificationForBackgroundJob(tenantId).then(() => null, (e: unknown) => e);
    expect(blad).toBeInstanceOf(Error);
    expect(blad).not.toBeInstanceOf(KsefNotVerifiedError);
    // Runner zamienia na NonRetriableError tylko KsefNotVerifiedError
    // (`submit-invoice.ts`, krok `verify-ksef-claimed`; `send.ts`), resztę ponawia.
    // Po wyczerpaniu prób klasyfikator daje awarię (INFRA, cron ponawia sam),
    // a nie brak weryfikacji (NOT_VERIFIED, bez automatu), i treść bez kodu technicznego.
    expect(blad).toMatchObject({ name: 'KsefVerificationReadError', code: '57014' });
    expect(classifySendError(blad).code).toBe('INFRA');
    expect((blad as Error).message).not.toMatch(/[A-Z_]{8,}/);
  });

  it('strona i telefon (sesja klienta): błąd bazy nie jest KsefNotVerifiedError', async () => {
    const blad = await requireKsefVerification(tenantId).then(() => null, (e: unknown) => e);
    expect(blad).toBeInstanceOf(Error);
    expect(blad).not.toBeInstanceOf(KsefNotVerifiedError);
  });

  it('wysyłka do KSeF: błąd bazy daje „spróbuj ponownie” z numerem faktury, bez kodu KSEF_NOT_VERIFIED i bez zlecenia', async () => {
    const wynik = await enqueueKsefSubmitAfterDraft(wysylka);
    expect(wynik.ok).toBe(false);
    expect(wynik).not.toHaveProperty('code', 'KSEF_NOT_VERIFIED');
    expect(wynik.ok ? '' : wynik.error).toMatch(/^Nie można sprawdzić ustawień KSeF firmy, więc faktura TEST-1 nie została wysłana do KSeF\./);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('„Sprawdź ponownie” (duplikat w KSeF): bez namawiania do wysyłki, z „Nie wystawiaj go ponownie”', async () => {
    const wynik = await enqueueKsefSubmitAfterDraft({
      ...wysylka, mode: { kind: 'requeue', actorUserId: wysylka.userId, reconcileOnly: true },
    });
    expect(wynik.ok).toBe(false);
    expect(wynik).not.toHaveProperty('code', 'KSEF_NOT_VERIFIED');
    const tekst = wynik.ok ? '' : wynik.error;
    expect(tekst).toContain('dokumentu TEST-1 nie sprawdziliśmy ponownie');
    expect(tekst).toMatch(/Nie wystawiaj go ponownie\.$/);
    expect(tekst).not.toMatch(/wysłana|wysłać|zweryfikować certyfikat/);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('ponowienie wysyłki: „tej wysyłki nie wykonaliśmy”, bez „zweryfikuj certyfikat”', async () => {
    const wynik = await enqueueKsefSubmitAfterDraft({
      ...wysylka, mode: { kind: 'requeue', actorUserId: wysylka.userId },
    });
    expect(wynik.ok).toBe(false);
    expect(wynik).not.toHaveProperty('code', 'KSEF_NOT_VERIFIED');
    expect(wynik.ok ? '' : wynik.error).toMatch(/^Nie można sprawdzić ustawień KSeF firmy, więc tej wysyłki dokumentu TEST-1 nie wykonaliśmy/);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe('WER-01: prawdziwy brak weryfikacji zostaje odmową jak dotąd', () => {
  it.each([
    ['bez znacznika weryfikacji', { ksef_verified_at: null, ksef_verified_environment: null }],
    ['weryfikacja w innym środowisku KSeF', { ksef_verified_at: '2026-01-02T00:00:00Z', ksef_verified_environment: 'production' }],
  ])('%s: KsefNotVerifiedError w workerze i przy sesji, „zweryfikuj certyfikat” przy wysyłce', async (_opis, wiersz) => {
    mocks.odczytWeryfikacji.mockResolvedValue({ data: wiersz, error: null });
    await expect(requireKsefVerificationForBackgroundJob(tenantId)).rejects.toBeInstanceOf(KsefNotVerifiedError);
    await expect(requireKsefVerification(tenantId)).rejects.toBeInstanceOf(KsefNotVerifiedError);
    await expect(enqueueKsefSubmitAfterDraft(wysylka)).resolves.toMatchObject({ ok: false, code: 'KSEF_NOT_VERIFIED' });
  });

  it('brak wiersza firmy (RLS albo usunięta firma): KsefNotVerifiedError', async () => {
    mocks.odczytWeryfikacji.mockResolvedValue({ data: null, error: null });
    await expect(requireKsefVerificationForBackgroundJob(tenantId)).rejects.toBeInstanceOf(KsefNotVerifiedError);
    await expect(requireKsefVerification(tenantId)).rejects.toBeInstanceOf(KsefNotVerifiedError);
  });

  it('zweryfikowana firma w tym środowisku przechodzi', async () => {
    mocks.odczytWeryfikacji.mockResolvedValue({ data: { ksef_verified_at: '2026-01-02T00:00:00Z', ksef_verified_environment: 'test' }, error: null });
    await expect(requireKsefVerificationForBackgroundJob(tenantId)).resolves.toBeUndefined();
    await expect(requireKsefVerification(tenantId)).resolves.toBeUndefined();
  });
});
