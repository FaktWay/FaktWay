import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Zapis z otwartej karty trafia tylko do firmy tej karty (UX-01, druga część).
 *
 * Osoba z dwiema firmami ma otwarte Ustawienia firmy A. Druga karta przełącza
 * ją na B, albo traci dostęp do A i proxy samo wybiera B (Z-056). Akcje brały
 * firmę z ciasteczka, więc rachunek, adres albo certyfikat KSeF z karty A
 * zapisywały się w B. Teraz karta odsyła swoją firmę, a akcja odmawia, zanim
 * cokolwiek przeczyta albo zapisze.
 *
 * Prawdziwe: akcje, `requireOrgRole`, `requireUserAndActiveOrg`, 2FA. Atrapy:
 * klienty Supabase, ciasteczka, audyt.
 */
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const m = vi.hoisted(() => ({ sesja: [] as string[], serwis: [] as string[], audyt: vi.fn(), aktywna: '' }));

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (nazwa: string) => (nazwa === 'ksef.active_org' ? { value: m.aktywna } : undefined) }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: m.audyt }));
vi.mock('@/lib/billing/dostep-tylko-odczyt', async (orig) => ({
  ...(await orig<typeof import('@/lib/billing/dostep-tylko-odczyt')>()),
  wymagajDostepuDoZapisu: async () => undefined,
}));
vi.mock('@/lib/supabase/server', () => {
  const zapytanie = (dane: unknown) => {
    const q: Record<string, unknown> = {};
    for (const n of ['select', 'eq', 'is', 'in', 'order', 'limit', 'insert', 'update', 'upsert', 'delete']) q[n] = () => q;
    q.maybeSingle = q.single = async () => ({ data: dane, error: null });
    q.then = (ok: (w: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok);
    return q;
  };
  const user = { id: 'u-1', email: 'osoba@example.test', factors: [{ id: 'f', factor_type: 'totp', status: 'verified' }] };
  const createAdminClient = () => ({
    from: (tabela: string) => {
      m.serwis.push(tabela);
      return zapytanie(tabela === 'memberships' ? { role: 'owner', status: 'active' } : tabela === 'tenants' ? { name: 'Firma B' } : null);
    },
  });
  return {
    createAdminClient,
    createClient: async () => ({
      auth: {
        getSession: async () => ({ data: { session: { access_token: 'token-testowy' } }, error: null }),
        getUser: async () => ({ data: { user }, error: null }),
        getClaims: async () => ({ data: { claims: { sub: user.id, aal: 'aal2' } }, error: null }),
      },
      from: (tabela: string) => {
        m.sesja.push(tabela);
        return zapytanie(null);
      },
      rpc: async (nazwa: string) => {
        m.sesja.push(`rpc:${nazwa}`);
        return { data: null, error: null };
      },
    }),
  };
});
vi.mock('@/lib/supabase/admin', async () => ({ createAdminClient: (await import('@/lib/supabase/server')).createAdminClient }));

type Akcja = (firma: string) => Promise<{ success: boolean; error?: string }>;
/** Dane są poprawne na tyle, żeby bez sprawdzenia firmy akcja doszła do bazy. */
const AKCJE: Array<[string, Akcja]> = [
  ['rachunek firmy', async (f) => (await import('@/app/actions/company-bank-account')).updateCompanyBankAccountAction(null, f)],
  ['nazwa i adres firmy', async (f) => (await import('@/app/actions/company-profile')).updateCompanyProfileAction({ name: 'Firma A', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' }, f)],
  ['data rozpoczęcia działalności', async (f) => (await import('@/app/actions/business-start')).updateBusinessStartAction('2020-05-01', f)],
  ['metoda kasowa', async (f) => (await import('@/app/actions/cash-method')).updateCashMethodAction(true, f)],
  ['urząd skarbowy', async (f) => (await import('@/app/actions/tax-office')).updateTaxOfficeAction('1433', f)],
  ['zwolnienie z VAT', async (f) => (await import('@/app/actions/vat-exemption')).updateVatExemptionAction('art. 113 ust. 1 ustawy o VAT', f)],
  ['usunięcie logo', async (f) => (await import('@/app/actions/company-logo')).deleteCompanyLogoAction(f)],
  ['certyfikat KSeF', async (f) => (await import('@/components/settings/actions')).uploadCertificateAction({ certificate: 'YQ==', privateKey: 'YQ==' }, f)],
];

beforeEach(() => {
  m.sesja = [];
  m.serwis = [];
  m.audyt.mockReset();
  m.aktywna = B;
});

describe.each(AKCJE)('%s', (nazwa, akcja) => {
  it.each([
    ['z karty firmy A przy aktywnej firmie B', A],
    ['bez firmy karty (strona sprzed wdrożenia)', undefined as unknown as string],
    ['z pustą firmą', ''],
  ])('%s: odmowa z wyjściem, bez odczytu i zapisu', async (_opis, firma) => {
    const wynik = await akcja(firma);
    expect(wynik.success).toBe(false);
    expect(wynik.error).toContain('Aktywna firma zmieniła się od otwarcia formularza (teraz: Firma B).');
    expect(wynik.error).toContain('odśwież tę stronę');
    // Tylko członkostwo i nazwa aktywnej firmy do komunikatu.
    expect({ sesja: m.sesja, serwis: m.serwis, audyt: m.audyt.mock.calls }).toEqual({ sesja: [], serwis: ['memberships', 'tenants'], audyt: [] });
  });

  it('z karty aktywnej firmy: akcja idzie dalej', async () => {
    const wynik = await akcja(B);
    expect(wynik.error ?? '').not.toContain('Aktywna firma zmieniła się');
    // Certyfikat z tego testu odpada na sprawdzeniu pliku, reszta dochodzi do danych firmy.
    if (nazwa === 'certyfikat KSeF') expect(wynik.error).toMatch(/plik|certyfikat/i);
    else expect(m.serwis.length + m.sesja.length).toBeGreaterThan(1);
  });
});
