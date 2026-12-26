import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Z-172 na prawdziwej bazie: klient biura demo widzi w aplikacji „połączono” z KSeF, prawdziwa firma nie,
 * a faktura z firmy demo i tak nie wychodzi.
 * Atrapa: flagi globalne, wspólne w bazie testowej.
 */
const m = vi.hoisted(() => ({ admin: null as unknown }));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => m.admin }));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => ({
  ...(await oryginal<object>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled',
}));

import type { MobileCaller } from '@/lib/api/mobile/auth';
import { createMobileDbClient } from '@/lib/api/mobile/db';
import { sendDraftFromMobile } from '@/lib/api/mobile/faktury';
import type { UstawieniaOdpowiedz } from '@/lib/api/mobile/kontrakt';
import { doWartosciFormularza } from '@/lib/api/mobile/schematy';
import { settingsForMobile } from '@/lib/api/mobile/ustawienia';
import { BIURO_ID, FIRMY_DEMO, KLIENT_EMAIL, KLIENT_ID, KONTO_EMAIL, NR_KLIENTA } from '@/lib/demo/biuro/dane';
import { addDaysToIsoDate, todayInWarsaw } from '@/lib/format/warsaw-date';
import { readTenantSnapshot, saveRegularDraft, type RegularIssueContext } from '@/lib/invoices/issue-regular';
import { uruchom, usunBiuroDemo } from '@/scripts/demo/biuro-demo';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    process.env.RLS_TEST_DATABASE_URL?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const bezSesji = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey, bezSesji) : (null as unknown as SupabaseClient);
m.admin = admin;

const HASLA = { [KONTO_EMAIL]: 'RlsDemoKsefBiuro2026Aa!', [KLIENT_EMAIL]: 'RlsDemoKsefKlient2026Bb!' };
const ZA_LISTOPAD = ['--miesiac', '2026-11'];
const KLIENT = FIRMY_DEMO[NR_KLIENTA]!.id;
/** Prawdziwe firmy: bez biura i u zwykłego biura. Obie mają potwierdzenie w środowisku aplikacji, a certyfikatu nie. */
const BEZ_BIURA = '01721720-0000-4000-8000-000000000001';
const U_ZWYKLEGO_BIURA = '01721720-0000-4000-8000-000000000002';
const ZWYKLE_BIURO = '01721720-0000-4000-8000-0000000000b1';

async function zaloguj(email: keyof typeof HASLA): Promise<SupabaseClient> {
  const c = createClient(environment!.url, environment!.anonKey, bezSesji);
  const { error } = await c.auth.signInWithPassword({ email, password: HASLA[email]! });
  if (error) throw error;
  return c;
}

/** Konto klienta tak, jak widzi je trasa po bramce: token telefonu i firma z nagłówka (RLS). */
async function telefon(firma = KLIENT): Promise<MobileCaller> {
  const token = (await (await zaloguj(KLIENT_EMAIL)).auth.getSession()).data.session!.access_token;
  return {
    requestId: 'rls-z172', headers: {}, user: { id: KLIENT_ID, email: KLIENT_EMAIL, providers: ['email'] }, mfaEnabled: false, accessToken: token, totpFactorId: null,
    session: { sessionId: null, aal: 'aal1', metoda: 'password', potwierdzonoO: null }, org: { tenantId: firma, role: 'owner' },
    db: createMobileDbClient(token, { activeOrg: firma, target: { url: environment!.url, anonKey: environment!.anonKey } }),
  } as unknown as MobileCaller;
}
const ksef = async (firma?: string) => ((await (await settingsForMobile(await telefon(firma))).json()) as UstawieniaOdpowiedz).ksef;

const kartyKlienta = async () => (await admin.from('flo_proposals').select('id').eq('tenant_id', KLIENT).eq('status', 'open')).data?.length;

describe.skipIf(!hasDatabase)('KSeF w aplikacji klienta demo', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    for (const [k, v] of Object.entries({
      NEXT_PUBLIC_SUPABASE_URL: environment!.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: environment!.anonKey, SUPABASE_SERVICE_ROLE_KEY: environment!.serviceRoleKey,
      DATABASE_URL: getRlsTestDatabaseUrl(), KSEF_ENV: 'test', BIURO_DEMO_HASLO: HASLA[KONTO_EMAIL]!, BIURO_DEMO_HASLO_KLIENTA: HASLA[KLIENT_EMAIL]!,
    })) vi.stubEnv(k, v);
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    await uruchom(ZA_LISTOPAD);
  }, 60_000);

  afterEach(() => void vi.stubEnv('KSEF_ENV', 'test'));

  afterAll(async () => {
    if (!hasDatabase) return;
    await admin.from('biura').delete().eq('id', ZWYKLE_BIURO);
    await admin.from('tenants').delete().in('id', [BEZ_BIURA, U_ZWYKLEGO_BIURA]);
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    vi.unstubAllEnvs();
  }, 60_000);

  it('KSeF: „połączono” bez daty ma tylko firma biura demo, nigdy firma prawdziwa ani środowisko produkcyjne', async () => {
    const potwierdzenie = { ksef_verified_at: '2026-01-02T08:00:00Z', ksef_verified_environment: 'test' };
    const zapisy = [
      await admin.from('tenants').upsert([
        { id: BEZ_BIURA, nip: '9480260265', name: 'Bez biura', ...potwierdzenie },
        { id: U_ZWYKLEGO_BIURA, nip: '1234567890', name: 'U zwykłego biura', ...potwierdzenie },
      ]),
      await admin.from('biura').upsert({ id: ZWYKLE_BIURO, nazwa: 'Zwykłe biuro', demo: false }),
      await admin.from('biuro_klienci').upsert({ biuro_id: ZWYKLE_BIURO, tenant_id: U_ZWYKLEGO_BIURA, rodzaj: 'dzialalnosc' }, { onConflict: 'tenant_id' }),
      await admin.from('memberships').upsert(
        [BEZ_BIURA, U_ZWYKLEGO_BIURA].map((organization_id) => ({ organization_id, user_id: KLIENT_ID, role: 'owner', status: 'active' })),
        { onConflict: 'organization_id,user_id' },
      ),
    ];
    for (const { error } of zapisy) expect(error).toBeNull();

    expect(await ksef()).toEqual({ stan: 'polaczono', certyfikatDo: null });
    // Panel mówi o tej firmie to samo.
    const stan = await (await zaloguj(KONTO_EMAIL)).rpc('biuro_stan_miesiaca', { p_miesiac: '2026-11-01', p_ksef_environment: 'test' });
    expect((stan.data as { tenant_id: string; ksef_podlaczony: boolean }[]).find((w) => w.tenant_id === KLIENT)?.ksef_podlaczony).toBe(true);
    expect((await admin.from('biura').select('demo').eq('id', BIURO_ID).single()).data).toEqual({ demo: true });

    for (const firma of [BEZ_BIURA, U_ZWYKLEGO_BIURA]) expect(await ksef(firma)).toEqual({ stan: 'brak', certyfikatDo: null });
    vi.stubEnv('KSEF_ENV', 'production');
    expect(await ksef()).toEqual({ stan: 'brak', certyfikatDo: null });
  });

  it('mimo „połączono” faktura klienta demo nie wychodzi do KSeF: serwer odmawia, zostaje szkic i nie ma zadania', async () => {
    const osoba = await telefon();
    const db = osoba.db as unknown as RegularIssueContext['supabase'];
    expect((await admin.from('tenants').update({ address_json: { countryCode: 'PL', addressLine1: 'ul. Zmyślona 1', addressLine2: '00-000 Demowo' } }).eq('id', KLIENT)).error).toBeNull();
    const szkic = await saveRegularDraft({ supabase: db, userId: KLIENT_ID, tenant: await readTenantSnapshot(db, KLIENT) }, doWartosciFormularza({
      internalNumber: 'FV/Z172/1', issueDate: todayInWarsaw(), saleDate: '', buyerNip: '5252241585', buyerName: 'Klient', buyerAddressLine1: 'ul. C 3', buyerAddressLine2: '00-003 Warszawa',
      buyerEmail: '', buyerIsConsumer: false, lines: [{ name: 'Usługa', unit: 'szt', quantity: 1, unitPriceNet: 100, vatRate: '23' }], paymentMethod: 'transfer',
      paymentDueDate: addDaysToIsoDate(todayInWarsaw(), 14)!, bankAccount: 'PL61109010140000071219812874', notes: '', splitPayment: false, numberSeriesId: '', numberPreview: '',
    }));
    if (!szkic.success) throw new Error(szkic.error);

    const odpowiedz = await sendDraftFromMobile(osoba, szkic.invoiceId);
    expect(odpowiedz.status).toBe(422);
    expect(JSON.stringify(await odpowiedz.json())).toMatch(/certyfikat/i);
    const { data } = await admin.from('invoices').select('ksef_status, submitted_to_ksef_at, ksef_number').eq('id', szkic.invoiceId).single();
    expect(data).toEqual({ ksef_status: 'draft', submitted_to_ksef_at: null, ksef_number: null });
    // Odmowa niczego nie blokuje: następny pokaz zaczyna się od pełnego zestawu.
    await uruchom(ZA_LISTOPAD);
    expect(await kartyKlienta()).toBe(2);
  });
});
