import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { etapDokumentow } from '@/lib/biuro/stan-miesiaca';
import type { BiuroMiesiacRow, BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { statusKsef } from '@/lib/dashboard/moi-klienci';
import type { KsefEnvironment } from '@/types/ksef';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00244 i 00254 na prawdziwej bazie (Z-017, Z-060): stan miesiąca klientów biura.
 *
 * Pracownik biura A ma membership w A1 i A3, w A2 nie ma, a w B1 (klient
 * biura B) ma. Funkcja ma oddać część wspólną: tylko A1 i A3.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey)
  : (null as unknown as SupabaseClient);

const uuid = (n: number) => `00244244-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BIURO_A = uuid(901);
const BIURO_B = uuid(902);
const A1 = uuid(1);
const A2 = uuid(2);
const A3 = uuid(3);
const B1 = uuid(4);
const FIRMY = [A1, A2, A3, B1];
const MIESIAC = '2026-11-01';
/** Zaszyfrowane dane dostępowe KSeF: tu wystarczy, że są (bytea, ponad 28 bajtów jak w 00117). */
const DANE_KSEF = `\\x${'ab'.repeat(40)}`;
const PASS = 'RlsBiuroMiesiacPass2026Aa!';

const OSOBY = ['pracownik-a', 'wlasciciel-b', 'klient-a1', 'bez-biura'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const email = (o: Osoba) => `rls-biuro-miesiac-${o}@ksef-saas.test`;

function klient(org?: string): SupabaseClient {
  return createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: org ? { 'x-active-org': org } : {} },
  });
}

async function zaloguj(osoba: Osoba, org?: string): Promise<SupabaseClient> {
  const c = klient(org);
  const { error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error) throw error;
  return c;
}

async function userId(adres: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === adres);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email: adres, password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

async function zapisz(tabela: string, wiersze: Record<string, unknown>[]) {
  const { error } = await admin.from(tabela).insert(wiersze);
  if (error) throw new Error(`${tabela}: ${error.message}`);
}

async function wyczysc(tabela: string) {
  const { error } = await admin.from(tabela).delete().in('tenant_id', FIRMY);
  if (error) throw new Error(`${tabela}: ${error.message}`);
}

async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]);
  for (const tabela of ['biuro_miesiace', 'flo_proposals', 'expenses', 'invoices']) await wyczysc(tabela);
  await admin.from('memberships').delete().in('organization_id', FIRMY);
  // Firma z danymi KSeF trafiałaby w innych testach do alarmów i zadań KSeF.
  await admin.from('tenants').update({ ksef_credentials_encrypted: null }).in('id', FIRMY);
  // Firmy zostają: dziennika nie da się kasować (00052), a wpis trzyma firmę. Zakłada je upsert.
}

let licznik = 100;
/** Dodaje koszt i zwraca jego id. */
async function koszt(tenant: string, pola: Record<string, unknown> = {}): Promise<string> {
  const nowy = uuid(++licznik);
  await zapisz('expenses', [
    {
      id: nowy, tenant_id: tenant, created_by: id['klient-a1'], source: 'manual', seller_name: 'Dostawca testowy',
      issue_date: '2026-11-10', net_amount: 100, vat_amount: 23, gross_amount: 123, is_reviewed: true, ...pola,
    },
  ]);
  return nowy;
}

async function faktura(tenant: string, pola: Record<string, unknown> = {}): Promise<string> {
  const nowy = uuid(++licznik);
  await zapisz('invoices', [
    {
      id: nowy, tenant_id: tenant, direction: 'outgoing', internal_number: `FV/00244/${licznik}`, invoice_type: 'VAT',
      invoice_kind: 'regular', issue_date: '2026-11-10', payment_due_date: '2026-11-24', seller_nip: '9480000050',
      buyer_nip: '1234567890', net_total: 100, vat_total: 23, gross_total: 123, ksef_status: 'draft',
      fa3_data: { internalNumber: `FV/00244/${licznik}`, type: 'VAT' }, seller_data: {}, buyer_data: { nip: '1234567890' },
      ...pola,
    },
  ]);
  return nowy;
}

/** Przyjęta w KSeF: numer i środowisko muszą być razem ze statusem. */
const przyjeta = () => ({
  ksef_status: 'accepted', ksef_environment: 'test', ksef_number: `9480000050-20261110-${String(++licznik).padStart(12, '0')}-AB`,
});

/**
 * Karta bez podanego `created_at` ma stałą chwilę utworzenia w grudniu 2026, nie chwilę uruchomienia testu,
 * więc jej miesiąc nie zależy od zegara. Terminy: rok 2099 (ważna) albo `PO_TERMINIE` (minęła na zawsze).
 */
const UTWORZENIE_KARTY = '2026-12-05T10:00:00Z';
const PO_TERMINIE = '2026-12-10T00:00:00Z';

async function karta(tenant: string, kind: string, payload: Record<string, unknown> = {}, pola: Record<string, unknown> = {}) {
  await zapisz('flo_proposals', [
    {
      tenant_id: tenant, kind, topic_key: `test:${++licznik}`, title: 'Karta', body: 'Treść', fingerprint: 'x',
      payload, expires_at: '2099-01-01T00:00:00Z', created_at: UTWORZENIE_KARTY, ...pola,
    },
  ]);
}

async function stan(
  c: SupabaseClient,
  miesiac = MIESIAC,
  srodowisko: KsefEnvironment = 'test',
): Promise<BiuroStanMiesiacaRow[]> {
  const { data, error } = await c.rpc('biuro_stan_miesiaca', { p_miesiac: miesiac, p_ksef_environment: srodowisko });
  expect(error).toBeNull();
  return data as BiuroStanMiesiacaRow[];
}

/** Etap „Dokumenty” z wiersza listy, tak jak na tablicy. */
const dokumentyFirmy = (w: BiuroStanMiesiacaRow) => etapDokumentow(w.rodzaj, w.ksef_podlaczony, w.dokumenty_komplet_o !== null);

async function stanA1(miesiac?: string, srodowisko?: KsefEnvironment): Promise<BiuroStanMiesiacaRow> {
  const wiersz = (await stan(await zaloguj('pracownik-a'), miesiac, srodowisko)).find((w) => w.tenant_id === A1);
  if (!wiersz) throw new Error('brak wiersza A1');
  return wiersz;
}

async function zapisane(tenant = A1): Promise<BiuroMiesiacRow[]> {
  const { data, error } = await admin.from('biuro_miesiace').select('*').eq('tenant_id', tenant).order('miesiac');
  if (error) throw error;
  return data as BiuroMiesiacRow[];
}

/** Wpisy od najnowszego. Dziennika nie da się kasować, więc testy liczą przyrost. */
async function wpisyDziennika(action: string) {
  const { data, error } = await admin
    .from('audit_logs')
    .select('tenant_id, entity_type, entity_id, metadata')
    .eq('action', action)
    .eq('user_id', id['pracownik-a'])
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}
const wpis = (metadata: Record<string, unknown>) => ({
  tenant_id: A1, entity_type: 'tenant', entity_id: A1, metadata: { miesiac: MIESIAC, ...metadata },
});

const oznacz = (c: SupabaseClient, tenant: string, komplet: boolean | null = true, miesiac: string | null = MIESIAC) =>
  c.rpc('biuro_oznacz_dokumenty', { p_tenant: tenant, p_miesiac: miesiac, p_komplet: komplet });
const sprawdz = (c: SupabaseClient, tenant: string, klucz: string | null, miesiac: string | null = MIESIAC) =>
  c.rpc('biuro_sprawdz_wyjatek', { p_tenant: tenant, p_miesiac: miesiac, p_klucz: klucz });
const cofnij = (c: SupabaseClient, tenant: string, klucze: unknown, miesiac: string | null = MIESIAC) =>
  c.rpc('biuro_cofnij_wyjatek', { p_tenant: tenant, p_miesiac: miesiac, p_klucze: klucze });

describe.skipIf(!hasDatabase)('00244: stan miesiąca klientów biura na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await userId(email(o));
    await sprzatnij();
    const { error } = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (error) throw error;
    const firmy = await admin.from('tenants').upsert([
      { id: A1, nip: '9480000050', name: 'Klient A1' },
      { id: A2, nip: '9480000067', name: 'Klient A2' },
      { id: A3, nip: '9480000073', name: 'Klient A3', ksef_verified_at: '2026-11-02T10:00:00Z', ksef_verified_environment: 'test', ksef_credentials_encrypted: DANE_KSEF },
      { id: B1, nip: '9480000080', name: 'Klient B1' },
    ]);
    if (firmy.error) throw firmy.error;
    await zapisz('memberships', [
      { organization_id: A1, user_id: id['klient-a1'], role: 'owner', status: 'active' },
      { organization_id: A1, user_id: id['pracownik-a'], role: 'accountant', status: 'active' },
      { organization_id: A3, user_id: id['pracownik-a'], role: 'accountant', status: 'active' },
      { organization_id: B1, user_id: id['pracownik-a'], role: 'accountant', status: 'active' },
      { organization_id: B1, user_id: id['wlasciciel-b'], role: 'accountant', status: 'active' },
      { organization_id: A3, user_id: id['bez-biura'], role: 'accountant', status: 'active' },
    ]);
    await zapisz('biura', [
      { id: BIURO_A, nazwa: 'Biuro testowe A' },
      { id: BIURO_B, nazwa: 'Biuro testowe B' },
    ]);
    await zapisz('biuro_pracownicy', [
      { biuro_id: BIURO_A, user_id: id['pracownik-a'], rola: 'pracownik' },
      { biuro_id: BIURO_B, user_id: id['wlasciciel-b'], rola: 'wlasciciel' },
    ]);
    await zapisz('biuro_klienci', [
      { biuro_id: BIURO_A, tenant_id: A1, rodzaj: 'dzialalnosc' },
      { biuro_id: BIURO_A, tenant_id: A2, rodzaj: 'spolka' },
      { biuro_id: BIURO_A, tenant_id: A3, rodzaj: 'spolka' },
      { biuro_id: BIURO_B, tenant_id: B1, rodzaj: 'spolka' },
    ]);
  }, 60_000);

  beforeEach(async () => {
    for (const tabela of ['biuro_miesiace', 'flo_proposals', 'expenses', 'invoices']) await wyczysc(tabela);
  });

  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it('pracownik biura dostaje tylko klientów swojego biura z aktywnym membership, bez względu na aktywną firmę', async () => {
    for (const org of [undefined, A1, B1]) {
      const wiersze = await stan(await zaloguj('pracownik-a', org));
      expect(wiersze.map((w) => w.tenant_id).sort()).toEqual([A1, A3]);
    }
    expect((await stan(await zaloguj('wlasciciel-b'))).map((w) => w.tenant_id)).toEqual([B1]);
  });

  it.each(['suspended', 'revoked'])('firma z membership w stanie %s znika z listy i odmawia zapisu', async (status) => {
    const ustaw = (s: string) =>
      admin.from('memberships').update({ status: s }).eq('organization_id', A3).eq('user_id', id['pracownik-a']);
    expect((await ustaw(status)).error).toBeNull();
    try {
      const c = await zaloguj('pracownik-a', A3);
      expect((await stan(c)).map((w) => w.tenant_id)).toEqual([A1]);
      expect((await oznacz(c, A3)).error?.code).toBe('42501');
    } finally {
      expect((await ustaw('active')).error).toBeNull();
    }
  });

  it('firma bez danych ma zera i puste pola, a nie brak wiersza', async () => {
    expect(await stanA1()).toEqual({
      tenant_id: A1, nazwa: 'Klient A1', nip: '9480000050', rodzaj: 'dzialalnosc',
      pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0, najstarszy_miesiac_pytan: null,
      koszty_do_opisania: 0, dokumenty: 0, ksef_podlaczony: false, ksef_certyfikat_wygasl_o: null,
      dokumenty_komplet_o: null, dokumenty_komplet_kto: null, sprawdzone_wyjatki: [],
      zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null,
    } satisfies BiuroStanMiesiacaRow);
  });

  it('liczy koszty do opisania i dokumenty z miesiąca, a koszt i faktura spoza miesiąca się nie liczą', async () => {
    await koszt(A1, { is_reviewed: false, issue_date: '2026-11-01' });
    await koszt(A1, { is_reviewed: false, issue_date: '2026-11-30' });
    await koszt(A1);
    await koszt(A1, { is_reviewed: false, issue_date: '2026-10-31' });
    await koszt(A1, { is_reviewed: false, issue_date: '2026-12-01' });
    await koszt(A3, { is_reviewed: false });
    await faktura(A1, przyjeta());
    await faktura(A1, { ...przyjeta(), issue_date: '2026-10-31' });
    await faktura(A1, { ksef_status: 'accepted', ksef_environment: 'test', origin: 'outside_ksef' });
    await faktura(A1); // szkic to jeszcze nie dokument
    await faktura(A1, { ksef_status: 'rejected' });

    expect(await stanA1()).toMatchObject({ koszty_do_opisania: 2, dokumenty: 5 });
    expect(await stanA1('2026-12-01')).toMatchObject({ koszty_do_opisania: 1, dokumenty: 1 });
  });

  it('kopia kosztu połączona z kosztem z KSeF to jeden dokument, niepołączona to dwa', async () => {
    const zakup = await faktura(A1, { ...przyjeta(), direction: 'incoming', origin: 'ksef_inbox' });
    const zKsef = await koszt(A1, { source: 'ksef_inbox', ksef_invoice_id: zakup });
    const kopia = await koszt(A1);
    await zapisz('expense_ksef_copies', [
      { tenant_id: A1, ksef_expense_id: zKsef, copy_expense_id: kopia, status: 'candidate' },
    ]);
    expect((await stanA1()).dokumenty).toBe(2);
    const { error } = await admin
      .from('expense_ksef_copies')
      .update({ status: 'linked', copy_was_deductible: true })
      .eq('copy_expense_id', kopia);
    expect(error).toBeNull();
    expect((await stanA1()).dokumenty).toBe(1);
  });

  it('liczy otwarte pytania pięciu rodzajów i oddaje datę najstarszego, a zamknięte, przeterminowane i inne rodzaje pomija', async () => {
    await karta(A1, 'expense.rule', {}, { created_at: '2026-12-03T10:00:00Z' });
    await karta(A1, 'expense.missing', {}, { created_at: '2026-12-02T10:00:00Z' });
    await karta(A1, 'payment.unknown');
    await karta(A1, 'expense.vehicle');
    await karta(A1, 'expense.review', { expenseId: await koszt(A1, { issue_date: '2026-12-04' }) });
    const starsze = { created_at: '2026-12-01T10:00:00Z' };
    for (const status of ['approved', 'executing', 'done', 'expired', 'dismissed', 'blocked']) {
      await karta(A1, 'expense.rule', {}, { ...starsze, status });
    }
    await karta(A1, 'expense.rule', {}, { ...starsze, expires_at: PO_TERMINIE });
    await karta(A1, 'payment.chase', {}, starsze);
    await karta(A3, 'expense.rule', {}, starsze);

    const wiersz = await stanA1('2026-12-01');
    expect(wiersz.pytania_otwarte).toBe(5);
    expect(new Date(wiersz.najstarsze_pytanie_o!).toISOString()).toBe('2026-12-02T10:00:00.000Z');
  });

  it.each([
    ['karta nieudanego zdjęcia', async () => ({ failed: 1, ocrJobId: uuid(777) })],
    ['zbiorcza karta skrzynki KSeF', async () => ({ count: 4 })],
    ['koszt ze źródłem ksef_inbox', async () => ({ expenseId: await koszt(A1, { source: 'ksef_inbox' }) })],
    [
      'koszt powiązany z fakturą z KSeF',
      async () => {
        const zakup = await faktura(A1, { ...przyjeta(), direction: 'incoming', origin: 'ksef_inbox' });
        return { expenseId: await koszt(A1, { ksef_invoice_id: zakup }) };
      },
    ],
    ['koszt, którego już nie ma', async () => ({ expenseId: uuid(778) })],
    ['koszt innej firmy', async () => ({ expenseId: await koszt(A3) })],
    ['expenseId, który nie jest identyfikatorem', async () => ({ expenseId: 'to-nie-uuid' })],
  ])('expense.review nie jest pytaniem do klienta: %s', async (_opis, ladunek) => {
    await karta(A1, 'expense.review', await ladunek());
    for (const miesiac of [MIESIAC, '2026-12-01']) {
      expect(await stanA1(miesiac)).toMatchObject({ pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0 });
    }
  });

  it.each([
    ['zwykła karta', {}],
    ['brak kursu waluty', { issues: ['missing_rate'], primaryIntent: 'open' }],
  ])('expense.review o koszcie spoza KSeF jest pytaniem: %s', async (_opis, dodatki) => {
    await karta(A1, 'expense.review', { expenseId: await koszt(A1, { source: 'ocr_photo' }), ...dodatki });
    expect((await stanA1()).pytania_otwarte).toBe(1);
  });

  it('nieopisany koszt z KSeF zwiększa koszty do opisania', async () => {
    await koszt(A1, { source: 'ksef_inbox', is_reviewed: false });
    expect((await stanA1()).koszty_do_opisania).toBe(1);
  });

  it('ksef_podlaczony mówi, czy firma ma potwierdzone połączenie z KSeF', async () => {
    const wiersze = await stan(await zaloguj('pracownik-a'));
    expect(Object.fromEntries(wiersze.map((w) => [w.tenant_id, w.ksef_podlaczony]))).toEqual({ [A1]: false, [A3]: true });
  });

  // ─── 00254 (Z-060) ──────────────────────────────────────────────

  /** Suma otwartych pytań A1 z podanych miesięcy. */
  async function pytaniaWMiesiacach(miesiace: string[]): Promise<Record<string, number>> {
    const wynik: Record<string, number> = {};
    for (const m of miesiace) wynik[m] = (await stanA1(m)).pytania_otwarte;
    return wynik;
  }

  it('sprzedaż liczy się tylko w swoim środowisku KSeF, a koszty w każdym', async () => {
    await faktura(A1, { ...przyjeta(), ksef_environment: 'production' });
    await faktura(A1, przyjeta());
    await faktura(A1, przyjeta());
    expect((await stanA1(MIESIAC, 'production')).dokumenty).toBe(1);
    expect((await stanA1(MIESIAC, 'test')).dokumenty).toBe(2);
    await koszt(A1, { is_reviewed: false });
    expect(await stanA1(MIESIAC, 'production')).toMatchObject({ dokumenty: 2, koszty_do_opisania: 1 });
    expect(await stanA1(MIESIAC, 'test')).toMatchObject({ dokumenty: 3, koszty_do_opisania: 1 });
    expect(await stanA1(MIESIAC, 'demo')).toMatchObject({ dokumenty: 1, koszty_do_opisania: 1 });
  });

  it('firma sprawdzona w KSeF tylko w środowisku testowym nie jest podłączona na produkcji', async () => {
    const a3 = async (srodowisko: KsefEnvironment) =>
      (await stan(await zaloguj('pracownik-a'), MIESIAC, srodowisko)).find((w) => w.tenant_id === A3)?.ksef_podlaczony;
    expect(await a3('test')).toBe(true);
    expect(await a3('production')).toBe(false);
    expect(await a3('demo')).toBe(false);
  });

  it('brak środowiska i wartość spoza listy to błąd 22023, a wersji z jednym argumentem nie ma', async () => {
    const c = await zaloguj('pracownik-a');
    for (const srodowisko of [null, '', 'prod', 'PRODUCTION', ' test']) {
      const wynik = await c.rpc('biuro_stan_miesiaca', { p_miesiac: MIESIAC, p_ksef_environment: srodowisko });
      expect(wynik.error?.code, JSON.stringify(srodowisko)).toBe('22023');
      expect(wynik.data).toBeNull();
    }
    expect((await c.rpc('biuro_stan_miesiaca', { p_miesiac: MIESIAC })).error?.code).toBe('PGRST202');
  });

  describe('certyfikat KSeF', () => {
    const GODZINA = 3_600_000;
    const ustaw = async (pola: Record<string, unknown>) =>
      expect((await admin.from('tenants').update(pola).eq('id', A3)).error).toBeNull();
    const a3 = async () => (await stan(await zaloguj('pracownik-a'))).find((w) => w.tenant_id === A3)!;

    /** Ten sam wiersz firmy z bazy przez regułę ekranu „Moi klienci”. */
    async function statusMoichKlientow() {
      const { data, error } = await admin
        .from('tenants')
        .select('has_ksef_credentials, ksef_verified_at, ksef_verified_environment, ksef_certificate_expiry')
        .eq('id', A3)
        .single();
      if (error) throw error;
      vi.stubEnv('KSEF_ENV', 'test');
      try {
        return statusKsef(data, new Date());
      } finally {
        vi.unstubAllEnvs();
      }
    }

    // Granicą jest chwila, nie dzień, więc pora uruchomienia testu nie zmienia wyniku.
    it.each([
      ['godzinę przed końcem, w dniu wygaśnięcia', GODZINA, true],
      ['godzinę po końcu', -GODZINA, false],
      ['następnego dnia', -24 * GODZINA, false],
    ])('%s', async (_opis, przesuniecie, podlaczony) => {
      const koniec = new Date(Date.now() + przesuniecie).toISOString();
      await ustaw({ ksef_certificate_expiry: koniec });
      try {
        const w = await a3();
        expect(w.ksef_podlaczony).toBe(podlaczony);
        expect(w.ksef_certyfikat_wygasl_o && new Date(w.ksef_certyfikat_wygasl_o).toISOString()).toBe(podlaczony ? null : koniec);
        expect(await statusMoichKlientow()).toBe(podlaczony ? 'polaczono' : 'certyfikat_wygasl');
      } finally {
        await ustaw({ ksef_certificate_expiry: null });
      }
    });

    it('bez daty certyfikatu firma jest podłączona', async () => {
      expect(await a3()).toMatchObject({ ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null });
      expect(await statusMoichKlientow()).toBe('polaczono');
    });

    it('potwierdzona firma bez danych dostępowych nie jest podłączona, chyba że to klient biura pokazowego (Z-026)', async () => {
      const biuroPokazowe = async (demo: boolean) =>
        expect((await admin.from('biura').update({ demo }).eq('id', BIURO_A)).error).toBeNull();
      await ustaw({ ksef_credentials_encrypted: null });
      try {
        expect(await a3()).toMatchObject({ ksef_podlaczony: false, ksef_certyfikat_wygasl_o: null });
        expect(await statusMoichKlientow()).toBe('brak');
        await biuroPokazowe(true);
        expect((await a3()).ksef_podlaczony).toBe(true);
      } finally {
        await biuroPokazowe(false);
        await ustaw({ ksef_credentials_encrypted: DANE_KSEF });
      }
    });

    it('firma nie może być klientem dwóch biur, więc wyjątek dla biura pokazowego nie przechodzi na inne biuro', async () => {
      const { error } = await admin.from('biuro_klienci').insert({ biuro_id: BIURO_B, tenant_id: A3, rodzaj: 'dzialalnosc' });
      expect(error?.code).toBe('23505');
    });

    it('wygasły certyfikat firmy niepotwierdzonej w tym środowisku to brak połączenia, bez daty', async () => {
      await ustaw({ ksef_certificate_expiry: '2026-11-10T10:00:00Z' });
      try {
        const produkcja = (await stan(await zaloguj('pracownik-a'), MIESIAC, 'production')).find((w) => w.tenant_id === A3);
        expect(produkcja).toMatchObject({ ksef_podlaczony: false, ksef_certyfikat_wygasl_o: null });
      } finally {
        await ustaw({ ksef_certificate_expiry: null });
      }
    });
  });

  describe('koszt liczony raz', () => {
    it('koszt z otwartym pytaniem czeka na klienta, a po zamknięciu karty i po jej terminie na biuro', async () => {
      const expenseId = await koszt(A1, { is_reviewed: false });
      await karta(A1, 'expense.review', { expenseId });
      const zmien = async (pola: Record<string, unknown>) =>
        expect((await admin.from('flo_proposals').update(pola).eq('tenant_id', A1)).error).toBeNull();
      expect(await stanA1()).toMatchObject({ pytania_otwarte: 1, koszty_do_opisania: 0, dokumenty: 1 });
      await zmien({ status: 'dismissed' });
      expect(await stanA1()).toMatchObject({ pytania_otwarte: 0, koszty_do_opisania: 1 });
      await zmien({ status: 'open', expires_at: PO_TERMINIE });
      expect(await stanA1()).toMatchObject({ pytania_otwarte: 0, koszty_do_opisania: 1 });
    });

    it('pytanie o jeden koszt nie zabiera innych, a pytanie o auto też odejmuje swój', async () => {
      await koszt(A1, { is_reviewed: false });
      await karta(A1, 'expense.vehicle', { expenseId: await koszt(A1, { is_reviewed: false }) });
      await karta(A1, 'expense.rule', {}, { created_at: '2026-11-20T10:00:00Z' });
      expect(await stanA1()).toMatchObject({ pytania_otwarte: 2, koszty_do_opisania: 1, dokumenty: 2 });
    });

    it('koszt z KSeF z otwartą kartą expense.review zostaje do opisania', async () => {
      const expenseId = await koszt(A1, { source: 'ksef_inbox', is_reviewed: false });
      await karta(A1, 'expense.review', { expenseId });
      expect(await stanA1()).toMatchObject({ pytania_otwarte: 0, koszty_do_opisania: 1 });
      expect((await admin.from('flo_proposals').update({ status: 'dismissed' }).eq('tenant_id', A1)).error).toBeNull();
      expect(await stanA1()).toMatchObject({ pytania_otwarte: 0, koszty_do_opisania: 1 });
    });

    /** Nieopisany koszt z KSeF i jego nieopisana kopia; zwraca id obu. */
    async function para(status: 'candidate' | 'linked' | 'dismissed') {
      const zakup = await faktura(A1, { ...przyjeta(), direction: 'incoming', origin: 'ksef_inbox' });
      const zKsef = await koszt(A1, { source: 'ksef_inbox', ksef_invoice_id: zakup, is_reviewed: false });
      const kopia = await koszt(A1, { is_reviewed: false });
      await zapisz('expense_ksef_copies', [
        { tenant_id: A1, ksef_expense_id: zKsef, copy_expense_id: kopia, status, copy_was_deductible: true },
      ]);
      return { zKsef, kopia };
    }

    it('połączona kopia nie jest drugim kosztem do opisania', async () => {
      const { zKsef } = await para('linked');
      expect(await stanA1()).toMatchObject({ koszty_do_opisania: 1, dokumenty: 1 });
      expect((await admin.from('expenses').update({ is_reviewed: true }).eq('id', zKsef)).error).toBeNull();
      expect(await stanA1()).toMatchObject({ koszty_do_opisania: 0, dokumenty: 1 });
    });

    it.each(['candidate', 'dismissed'] as const)('kopia w stanie %s to osobny koszt', async (status) => {
      await para(status);
      expect(await stanA1()).toMatchObject({ koszty_do_opisania: 2, dokumenty: 2 });
    });

    it('karta expense.review o połączonej kopii nie jest pytaniem w żadnym miesiącu, a po rozłączeniu znów nim jest', async () => {
      const { kopia } = await para('linked');
      await karta(A1, 'expense.review', { expenseId: kopia });
      const miesiace = ['2026-10-01', '2026-11-01', '2026-12-01'];
      expect(Object.values(await pytaniaWMiesiacach(miesiace))).toEqual([0, 0, 0]);
      expect(await stanA1()).toMatchObject({ koszty_do_opisania: 1 });
      expect((await stanA1('2026-12-01')).starsze_pytania).toBe(0);
      expect((await admin.from('expense_ksef_copies').update({ status: 'dismissed' }).eq('copy_expense_id', kopia)).error).toBeNull();
      expect(Object.values(await pytaniaWMiesiacach(miesiace))).toEqual([0, 1, 0]);
      expect(await stanA1()).toMatchObject({ koszty_do_opisania: 1 });
    });
  });

  describe('miesiąc pytania', () => {
    it('pytanie o koszt należy do miesiąca wystawienia, a nie utworzenia karty', async () => {
      // Kosztu bez daty nie ma, więc każde pytanie ma swój miesiąc.
      await expect(koszt(A1, { issue_date: null })).rejects.toThrow(/null value in column "issue_date"/);
      const daty = { '2026-10-01': '2026-12-03T10:00:00.000Z', '2026-11-01': '2026-12-04T10:00:00.000Z' };
      await karta(A1, 'expense.review', { expenseId: await koszt(A1, { issue_date: '2026-10-31' }) }, { created_at: daty['2026-10-01'] });
      await karta(A1, 'expense.vehicle', { expenseId: await koszt(A1, { issue_date: '2026-11-01' }) }, { created_at: daty['2026-11-01'] });
      for (const [miesiac, data] of Object.entries(daty)) {
        const w = await stanA1(miesiac);
        expect(w.pytania_otwarte, miesiac).toBe(1);
        expect(new Date(w.najstarsze_pytanie_o!).toISOString()).toBe(data);
      }
      for (const miesiac of ['2026-09-01', '2026-12-01']) {
        expect(await stanA1(miesiac), miesiac).toMatchObject({ pytania_otwarte: 0, najstarsze_pytanie_o: null });
      }
    });

    it('pole month daje miesiąc karcie bez kosztu', async () => {
      await karta(A1, 'expense.missing', { month: '2026-10' });
      await karta(A1, 'payment.unknown', { month: '2026-11' });
      expect(await pytaniaWMiesiacach(['2026-10-01', '2026-11-01', '2026-12-01'])).toEqual({
        '2026-10-01': 1, '2026-11-01': 1, '2026-12-01': 0,
      });
    });

    it('koszt ma pierwszeństwo przed polem month', async () => {
      await karta(A1, 'expense.vehicle', { expenseId: await koszt(A1, { issue_date: '2026-10-15' }), month: '2026-11' });
      expect(await pytaniaWMiesiacach(['2026-10-01', '2026-11-01'])).toEqual({ '2026-10-01': 1, '2026-11-01': 0 });
    });

    it.each<[string, string, Record<string, unknown>]>([
      ['expense.rule', 'expense.rule', {}],
      ['expense.vehicle po usuniętym koszcie', 'expense.vehicle', { expenseId: uuid(778) }],
      ['nieczytelny expenseId', 'expense.vehicle', { expenseId: 'to-nie-uuid' }],
      ...['2026-13', '0000-01', '2026-11-05', '2026-1', '', 'abc', '2026-11\n', 202611, null, { a: 1 }].map(
        (month): [string, string, Record<string, unknown>] => [`month ${JSON.stringify(month)}`, 'expense.missing', { month }],
      ),
    ])('miesiąc utworzenia według czasu polskiego: %s', async (_opis, kind, ladunek) => {
      await karta(A1, kind, ladunek, { created_at: '2026-11-30T23:30:00Z' });
      await karta(A1, kind, ladunek, { created_at: '2026-11-30T22:30:00Z' });
      expect(await pytaniaWMiesiacach(['2026-10-01', '2026-11-01', '2026-12-01'])).toEqual({
        '2026-10-01': 0, '2026-11-01': 1, '2026-12-01': 1,
      });
    });

    it('koszt innej firmy nie daje miesiąca ani nie znika z jej listy', async () => {
      const cudzy = await koszt(A3, { issue_date: '2026-10-10', is_reviewed: false });
      await karta(A1, 'expense.vehicle', { expenseId: cudzy });
      expect(await pytaniaWMiesiacach(['2026-10-01', '2026-12-01'])).toEqual({ '2026-10-01': 0, '2026-12-01': 1 });
      const a3 = (await stan(await zaloguj('pracownik-a'), '2026-10-01')).find((w) => w.tenant_id === A3);
      expect(a3).toMatchObject({ koszty_do_opisania: 1, pytania_otwarte: 0 });
    });

    it('każde otwarte pytanie jest w dokładnie jednym miesiącu, a zły ładunek nie zatrzymuje listy', async () => {
      await karta(A1, 'expense.review', { expenseId: await koszt(A1, { issue_date: '2026-10-31' }), month: 'abc' });
      await karta(A1, 'expense.vehicle', { expenseId: await koszt(A1) });
      await karta(A1, 'expense.vehicle', { expenseId: 'zły' });
      await karta(A1, 'expense.missing', { month: '2026-09' });
      await karta(A1, 'expense.missing', { month: ['2026-09'] });
      await karta(A1, 'expense.rule', { month: '2026-99' });
      const liczby = await pytaniaWMiesiacach(['2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01']);
      expect(liczby).toEqual({
        '2026-08-01': 0, '2026-09-01': 1, '2026-10-01': 1, '2026-11-01': 1, '2026-12-01': 3, '2027-01-01': 0,
      });
      expect((await stanA1('2027-01-01')).starsze_pytania).toBe(6);
    });
  });

  it('starsze pytania: liczba i najstarszy miesiąc, bez wpływu na stan klienta', async () => {
    const pytanie = (month: string, pola: Record<string, unknown> = {}) => karta(A1, 'expense.missing', { month }, pola);
    await pytanie('2026-09');
    await pytanie('2026-10');
    await pytanie('2026-10');
    await pytanie('2026-11');
    // Żadne z tych nie jest starszym pytaniem listopada.
    await pytanie('2026-08', { status: 'done' });
    await pytanie('2026-08', { expires_at: PO_TERMINIE });
    await pytanie('2026-12');

    expect(await stanA1()).toMatchObject({ pytania_otwarte: 1, starsze_pytania: 3, najstarszy_miesiac_pytan: '2026-09-01' });
    expect(await stanA1('2026-09-01')).toMatchObject({ pytania_otwarte: 1, starsze_pytania: 0, najstarszy_miesiac_pytan: null });

    expect((await oznacz(await zaloguj('pracownik-a'), A1, true, '2027-01-01')).error).toBeNull();
    const styczen = await stanA1('2027-01-01');
    expect(styczen).toMatchObject({ pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 5 });
    expect(dokumentyFirmy(styczen)).toBe('zrobione');
  });

  it('komplet dokumentów: zapis, ponowienie bez zmiany i cofnięcie', async () => {
    const c = await zaloguj('pracownik-a');
    const przed = (await wpisyDziennika('biuro.documents_marked')).length;
    // Cofnięcie bez zapisu nic nie zakłada.
    expect((await oznacz(c, A1, false)).error).toBeNull();
    expect(await zapisane()).toEqual([]);

    expect((await oznacz(c, A1)).error).toBeNull();
    const [pierwszy] = await zapisane();
    expect(pierwszy).toMatchObject({ biuro_id: BIURO_A, miesiac: MIESIAC, dokumenty_komplet_kto: id['pracownik-a'] });
    expect((await oznacz(c, A1)).error).toBeNull();
    expect(await zapisane()).toEqual([pierwszy]);
    expect(await stanA1()).toMatchObject({
      dokumenty_komplet_o: pierwszy!.dokumenty_komplet_o, dokumenty_komplet_kto: id['pracownik-a'],
    });
    expect((await stanA1('2026-12-01')).dokumenty_komplet_o).toBeNull();

    expect((await oznacz(c, A1, false)).error).toBeNull();
    expect(await stanA1()).toMatchObject({ dokumenty_komplet_o: null, dokumenty_komplet_kto: null });
    const po = await wpisyDziennika('biuro.documents_marked');
    expect(po).toHaveLength(przed + 2);
    expect(po.slice(0, 2)).toEqual([wpis({ komplet: false }), wpis({ komplet: true })]);
  });

  it('działalność bez KSeF: komplet zapisuje i cofa tylko jej biuro, a etap „Dokumenty” idzie z „otwarte” na „zrobione” i z powrotem', async () => {
    expect(await stanA1()).toMatchObject({ rodzaj: 'dzialalnosc', ksef_podlaczony: false });
    expect(dokumentyFirmy(await stanA1())).toBe('otwarte');
    for (const obcy of ['wlasciciel-b', 'klient-a1', 'bez-biura'] as const) {
      expect((await oznacz(await zaloguj(obcy, A1), A1)).error?.code, obcy).toBe('42501');
    }
    expect(await zapisane()).toEqual([]);

    const biuro = await zaloguj('pracownik-a');
    expect((await oznacz(biuro, A1)).error).toBeNull();
    expect(dokumentyFirmy(await stanA1())).toBe('zrobione');
    expect((await oznacz(await zaloguj('wlasciciel-b', A1), A1, false)).error?.code).toBe('42501');
    expect(dokumentyFirmy(await stanA1())).toBe('zrobione');
    expect((await oznacz(biuro, A1, false)).error).toBeNull();
    expect(dokumentyFirmy(await stanA1())).toBe('otwarte');
  });

  it('wyjątek sprawdzony dwa razy zostawia jeden wpis, także przy zapisie równoległym', async () => {
    const c = await zaloguj('pracownik-a');
    const przed = (await wpisyDziennika('biuro.exception_checked')).length;
    expect((await sprawdz(c, A1, 'koszt:1')).error).toBeNull();
    expect((await sprawdz(c, A1, 'koszt:1')).error).toBeNull();
    expect((await stanA1()).sprawdzone_wyjatki).toEqual(['koszt:1']);
    expect((await wpisyDziennika('biuro.exception_checked'))[0]).toEqual(wpis({ klucz: 'koszt:1' }));

    const wyniki = await Promise.all(['koszt:2', 'koszt:2', 'koszt:3', 'koszt:4'].map((k) => sprawdz(c, A1, k)));
    expect(wyniki.map((w) => w.error)).toEqual([null, null, null, null]);
    expect([...(await stanA1()).sprawdzone_wyjatki].sort()).toEqual(['koszt:1', 'koszt:2', 'koszt:3', 'koszt:4']);
    expect(await wpisyDziennika('biuro.exception_checked')).toHaveLength(przed + 4);
  });

  describe('cofnięcie sprawdzonego wyjątku (00292)', () => {
    const cofniecia = () => wpisyDziennika('biuro.exception_reopened');

    it('zdejmuje podane klucze, resztę zostawia, a ponowienie nic nie zmienia i nie dopisuje dziennika', async () => {
      const c = await zaloguj('pracownik-a');
      const przed = (await cofniecia()).length;
      expect((await cofnij(c, A1, ['koszt:1'])).error).toBeNull();
      expect(await zapisane()).toEqual([]);
      for (const k of ['koszt:1', 'koszt:2', 'koszt:1:odp']) expect((await sprawdz(c, A1, k)).error).toBeNull();
      const klucze = ['koszt:1:odp', 'koszt:1', 'tego nie zapisano'];
      for (let raz = 0; raz < 2; raz++) {
        expect((await cofnij(c, A1, klucze)).error).toBeNull();
        expect((await stanA1()).sprawdzone_wyjatki).toEqual(['koszt:2']);
      }
      const wpisy = await cofniecia();
      expect(wpisy).toHaveLength(przed + 1);
      // Cały wpis: bez nazwy dostawcy, NIP-u i kluczy, których nie było.
      expect(wpisy[0]).toEqual(wpis({ klucze: ['koszt:1', 'koszt:1:odp'] }));
      expect((await sprawdz(c, A1, 'koszt:1')).error).toBeNull();
      expect((await stanA1()).sprawdzone_wyjatki).toEqual(['koszt:2', 'koszt:1']);
    });

    it('po zatwierdzeniu miesiąca odmawia, także gdy klucza nie ma, a inny miesiąc działa', async () => {
      const c = await zaloguj('pracownik-a');
      await zapisz('biuro_miesiace', [
        { biuro_id: BIURO_A, tenant_id: A1, miesiac: MIESIAC, sprawdzone_wyjatki: ['k'], zatwierdzono_o: '2026-12-10T10:00:00Z' },
        { biuro_id: BIURO_A, tenant_id: A1, miesiac: '2026-10-01', sprawdzone_wyjatki: ['k'] },
      ]);
      for (const klucz of ['k', 'inny']) expect((await cofnij(c, A1, [klucz])).error).toMatchObject({ code: 'P0001', message: 'month_approved' });
      expect((await cofnij(c, A1, ['k'], '2026-10-01')).error).toBeNull();
      expect((await zapisane()).map((w) => w.sprawdzone_wyjatki)).toEqual([[], ['k']]);
    });

    it('przychód od stycznia działa w całym roku: odmowa, gdy zatwierdzony jest inny miesiąc tego roku, a inne klucze i inny rok bez zmian', async () => {
      const c = await zaloguj('pracownik-a');
      const przychod = `przychod-od-stycznia:2026:2026-10:${BIURO_A}`;
      const zatwierdzony = (miesiac: string) => ({ biuro_id: BIURO_A, tenant_id: A1, miesiac, sprawdzone_wyjatki: [], zatwierdzono_o: '2026-12-10T10:00:00Z' });
      await zapisz('biuro_miesiace', [{ biuro_id: BIURO_A, tenant_id: A1, miesiac: '2026-10-01', sprawdzone_wyjatki: ['k', przychod] }, zatwierdzony(MIESIAC), zatwierdzony('2025-12-01')]);
      expect((await cofnij(c, A1, [przychod, 'k'], '2026-10-01')).error).toMatchObject({ code: 'P0001', message: 'month_approved' });
      const pazdziernik = async () => (await zapisane()).find((w) => w.miesiac === '2026-10-01')!.sprawdzone_wyjatki;
      expect(await pazdziernik()).toEqual(['k', przychod]);
      expect((await cofnij(c, A1, ['k'], '2026-10-01')).error).toBeNull();
      expect(await pazdziernik()).toEqual([przychod]);
      expect((await admin.from('biuro_miesiace').delete().eq('tenant_id', A1).eq('miesiac', MIESIAC)).error).toBeNull();
      expect((await cofnij(c, A1, [przychod], '2026-10-01')).error).toBeNull();
      expect(await pazdziernik()).toEqual([]);
    });

    it('zaliczkę i koszt blokuje tylko zatwierdzenie ich miesiąca, a inny zatwierdzony miesiąc tego roku nie', async () => {
      const c = await zaloguj('pracownik-a');
      const klucze = [`zaliczka:${uuid(50)}:4000000:${BIURO_A}`, `koszt:${uuid(51)}:12300`];
      await zapisz('biuro_miesiace', [
        { biuro_id: BIURO_A, tenant_id: A1, miesiac: '2026-10-01', sprawdzone_wyjatki: klucze, zatwierdzono_o: '2026-11-10T10:00:00Z' },
        { biuro_id: BIURO_A, tenant_id: A1, miesiac: MIESIAC, sprawdzone_wyjatki: klucze },
      ]);
      for (const klucz of klucze) {
        expect((await cofnij(c, A1, [klucz], '2026-10-01')).error, klucz).toMatchObject({ code: 'P0001', message: 'month_approved' });
        expect((await cofnij(c, A1, [klucz])).error, klucz).toBeNull();
      }
      expect((await zapisane()).map((w) => w.sprawdzone_wyjatki)).toEqual([klucze, []]);
    });

    it('klient, osoba spoza biura, firma bez membership i firma innego biura: odmowa bez zmiany', async () => {
      await zapisz('biuro_miesiace', FIRMY.map((tenant_id) => ({ tenant_id, miesiac: MIESIAC, sprawdzone_wyjatki: ['k'] })));
      const proby: [Osoba, string][] = [['klient-a1', A1], ['bez-biura', A3], ['wlasciciel-b', A1], ['pracownik-a', A2], ['pracownik-a', B1], ['pracownik-a', uuid(999)]];
      for (const [osoba, firma] of proby) {
        expect((await cofnij(await zaloguj(osoba, firma), firma, ['k'])).error, `${osoba} ${firma}`).toMatchObject({ code: '42501', message: 'insufficient_role' });
      }
      expect((await klient().rpc('biuro_cofnij_wyjatek', { p_tenant: A1, p_miesiac: MIESIAC, p_klucze: ['k'] })).error?.code).toBe('42501');
      for (const firma of FIRMY) expect((await zapisane(firma))[0]!.sprawdzone_wyjatki, firma).toEqual(['k']);
    });

    it('zły miesiąc i zła lista to błąd 22023, a zapisane klucze zostają', async () => {
      const c = await zaloguj('pracownik-a');
      expect((await sprawdz(c, A1, 'k')).error).toBeNull();
      for (const miesiac of ['2026-11-02', 'infinity', null]) expect((await cofnij(c, A1, ['k'], miesiac)).error?.code).toBe('22023');
      for (const klucze of [null, [], ['k', null], [['k']], Array.from({ length: 51 }, (_, i) => `k${i}`)]) {
        expect((await cofnij(c, A1, klucze)).error?.code, JSON.stringify(klucze)).toBe('22023');
      }
      expect((await stanA1()).sprawdzone_wyjatki).toEqual(['k']);
    });

    it('„Sprawdzone” i „Cofnij” naraz zostawiają jeden stan, zgodny z dziennikiem, a inny klucz się nie gubi', async () => {
      const c = await zaloguj('pracownik-a');
      expect((await sprawdz(c, A1, 'zostaje')).error).toBeNull();
      const ile = async () => [(await wpisyDziennika('biuro.exception_checked')).length, (await cofniecia()).length] as const;
      const [sprawdzen, cofniec] = await ile();
      const wyniki = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? cofnij(c, A1, ['k']) : sprawdz(c, A1, 'k'))));
      expect(wyniki.map((w) => w.error)).toEqual(wyniki.map(() => null));
      const klucze = (await stanA1()).sprawdzone_wyjatki;
      expect(klucze.filter((k) => k !== 'k')).toEqual(['zostaje']);
      const [poSprawdzen, poCofniec] = await ile();
      // Każda zmiana ma jeden wpis, więc różnica wpisów mówi, czy klucz jest teraz zapisany.
      expect(poSprawdzen - sprawdzen - (poCofniec - cofniec)).toBe(klucze.filter((k) => k === 'k').length);
    });
  });

  it('zły miesiąc, klucz albo komplet to błąd 22023 i brak zapisu', async () => {
    const c = await zaloguj('pracownik-a');
    for (const miesiac of ['2026-11-02', 'infinity', null]) {
      expect((await c.rpc('biuro_stan_miesiaca', { p_miesiac: miesiac, p_ksef_environment: 'test' })).error?.code).toBe('22023');
      expect((await oznacz(c, A1, true, miesiac)).error?.code).toBe('22023');
      expect((await sprawdz(c, A1, 'k', miesiac)).error?.code).toBe('22023');
    }
    expect((await oznacz(c, A1, null)).error?.code).toBe('22023');
    for (const klucz of [null, '', '  ', 'a\nb', 'x'.repeat(201)]) {
      expect((await sprawdz(c, A1, klucz)).error?.code, JSON.stringify(klucz)).toBe('22023');
    }
    expect(await zapisane()).toEqual([]);
  });

  it.each([
    ['właściciel firmy klienta', 'klient-a1', A1],
    ['użytkownik bez biura, z membership', 'bez-biura', A3],
  ] as const)('%s dostaje pustą listę, a oba zapisy odmawiają', async (_opis, osoba, firma) => {
    const c = await zaloguj(osoba, firma);
    expect(await stan(c)).toEqual([]);
    for (const wynik of [await oznacz(c, firma), await oznacz(c, firma, false), await sprawdz(c, firma, 'k')]) {
      expect(wynik.error).toMatchObject({ code: '42501', message: 'insufficient_role' });
    }
    expect(await zapisane(firma)).toEqual([]);
  });

  it('pracownik biura nie zapisze firmie bez membership ani firmie innego biura', async () => {
    const c = await zaloguj('pracownik-a');
    for (const firma of [A2, B1, uuid(999)]) {
      expect((await oznacz(c, firma)).error?.code, firma).toBe('42501');
      expect((await sprawdz(c, firma, 'k')).error?.code, firma).toBe('42501');
      expect(await zapisane(firma)).toEqual([]);
    }
  });

  it('po zmianie biura miesiąc firmy widzi nowe biuro, a stare już nie', async () => {
    const stare = await zaloguj('pracownik-a');
    expect((await oznacz(stare, A1)).error).toBeNull();
    const przenies = (biuro: string) => admin.from('biuro_klienci').update({ biuro_id: biuro }).eq('tenant_id', A1);
    await zapisz('memberships', [{ organization_id: A1, user_id: id['wlasciciel-b'], role: 'accountant', status: 'active' }]);
    try {
      expect((await przenies(BIURO_B)).error).toBeNull();
      const nowe = await zaloguj('wlasciciel-b');
      expect((await sprawdz(nowe, A1, 'k')).error).toBeNull();
      expect((await nowe.from('biuro_miesiace').select('biuro_id, tenant_id')).data).toEqual([{ biuro_id: BIURO_B, tenant_id: A1 }]);
      expect((await stan(nowe)).find((w) => w.tenant_id === A1)?.dokumenty_komplet_o).not.toBeNull();
      expect((await stare.from('biuro_miesiace').select('id')).data).toEqual([]);
      expect((await stan(stare)).map((w) => w.tenant_id)).toEqual([A3]);
    } finally {
      expect((await przenies(BIURO_A)).error).toBeNull();
      await admin.from('memberships').delete().eq('organization_id', A1).eq('user_id', id['wlasciciel-b']);
    }
  });

  it('usunięcie biura zostawia miesiąc firmy', async () => {
    const dawne = uuid(903);
    await zapisz('biura', [{ id: dawne, nazwa: 'Dawne biuro' }]);
    await zapisz('biuro_miesiace', [
      { biuro_id: dawne, tenant_id: A1, miesiac: MIESIAC, zatwierdzono_o: '2026-12-10T10:00:00Z' },
    ]);
    expect((await admin.from('biura').delete().eq('id', dawne)).error).toBeNull();
    expect(await zapisane()).toMatchObject([{ biuro_id: null, miesiac: MIESIAC }]);
    expect((await stanA1()).zatwierdzono_o).not.toBeNull();
  });

  it('biuro_miesiace: odczyt tylko dla biura z membership, zapis wprost zawsze odrzucony', async () => {
    await zapisz('biuro_miesiace', [
      { biuro_id: BIURO_A, tenant_id: A1, miesiac: MIESIAC },
      { biuro_id: BIURO_A, tenant_id: A2, miesiac: MIESIAC },
      { biuro_id: BIURO_B, tenant_id: B1, miesiac: MIESIAC },
    ]);
    const c = await zaloguj('pracownik-a', A1);
    const odczyt = await c.from('biuro_miesiace').select('tenant_id');
    expect(odczyt.error).toBeNull();
    expect(odczyt.data).toEqual([{ tenant_id: A1 }]);
    expect((await (await zaloguj('klient-a1', A1)).from('biuro_miesiace').select('tenant_id')).data).toEqual([]);

    const przed = await zapisane();
    const proby = [
      c.from('biuro_miesiace').insert({ biuro_id: BIURO_A, tenant_id: A3, miesiac: MIESIAC }),
      c.from('biuro_miesiace').update({ zatwierdzono_o: '2026-12-10T10:00:00Z' }).eq('tenant_id', A1),
      c.from('biuro_miesiace').delete().eq('tenant_id', A1),
    ];
    expect((await Promise.all(proby)).map((w) => w.error?.code)).toEqual(['42501', '42501', '42501']);
    expect(await zapisane()).toEqual(przed);
    expect(await zapisane(A3)).toEqual([]);
  });

  it('niezalogowany nie woła funkcji i nie czyta tabeli', async () => {
    const anon = klient(A1);
    expect((await anon.rpc('biuro_stan_miesiaca', { p_miesiac: MIESIAC, p_ksef_environment: 'test' })).error?.code).toBe('42501');
    expect((await oznacz(anon, A1)).error?.code).toBe('42501');
    expect((await sprawdz(anon, A1, 'k')).error?.code).toBe('42501');
    expect((await anon.rpc('moi_klienci_biura')).error?.code).toBe('42501');
    expect((await anon.from('biuro_miesiace').select('id')).error?.code).toBe('42501');
  });
});
