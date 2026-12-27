import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { potwierdzKwotyProgramu, type KwotaDoZatwierdzenia } from '@/lib/biuro/kwoty-zapis';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
import { totpCode } from './helpers/totp';

/**
 * Z-130 na prawdziwej bazie i prawdziwym PostgREST: konto pracownika biura z drugim krokiem
 * logowania dostaje dane firm dopiero w sesji, która ten krok podała (AAL2).
 *
 * Sesja AAL1 po haśle jest dla bazy tym samym co sesja po biometrii. Osoby spoza biura,
 * konto biura bez drugiego kroku i klucz serwisowy działają bez zmian.
 *
 * Chodzi o dane firm klientów i biura. Własne konto (profil, zaproszenie z e-maila, założenie nowej
 * firmy, odejście z firmy) działa w bazie jak dotąd; powody są na spisie niżej.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } })
  : (null as unknown as SupabaseClient);

const BIURO = '00130130-0000-4000-8000-00000000000a';
const FIRMA = '00130130-0000-4000-8000-000000000001';
/** Klient biura, do którego pracownik nie ma członkostwa (liczy go `biuro_klienci_bez_dostepu`). */
const FIRMA_BEZ_DOSTEPU = '00130130-0000-4000-8000-000000000002';
const FIRMY = [FIRMA, FIRMA_BEZ_DOSTEPU];
/** Miesiąc skończony w dniu pisania testu: zatwierdzić można tylko taki. */
const MIESIAC = '2026-11-01';
const PASS = 'RlsBiuroDrugiKrok2026Aa!';
const RUN = Date.now().toString(36);

const OSOBY = ['pracownik', 'pracownik-bez-kroku', 'klient'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const email = (o: Osoba) => `rls-biuro-krok-${o}-${RUN}@ksef-saas.test`;

async function zaloguj(osoba: Osoba): Promise<SupabaseClient> {
  const c = createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { 'x-active-org': FIRMA } },
  });
  const { error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error) throw error;
  return c;
}

/** Włącza kontu drugi krok; oddana sesja ma poziom AAL2. */
async function zDrugimKrokiem(osoba: Osoba): Promise<SupabaseClient> {
  const c = await zaloguj(osoba);
  const enroll = await c.auth.mfa.enroll({ factorType: 'totp' });
  if (enroll.error || !enroll.data) throw enroll.error ?? new Error('enroll');
  const { error } = await c.auth.mfa.challengeAndVerify({ factorId: enroll.data.id, code: totpCode(enroll.data.totp.secret) });
  if (error) throw error;
  return c;
}

async function zapisz(tabela: string, wiersze: Record<string, unknown>[]) {
  const { error } = await admin.from(tabela).insert(wiersze);
  if (error) throw new Error(`${tabela}: ${error.message}`);
}

const faktura = (numer: string) => ({
  tenant_id: FIRMA, direction: 'outgoing', internal_number: numer, invoice_type: 'VAT', invoice_kind: 'regular',
  issue_date: '2026-11-10', payment_due_date: '2026-11-24', seller_nip: '9480000050', buyer_nip: '1234567890',
  net_total: 100, vat_total: 23, gross_total: 123, ksef_status: 'draft',
  fa3_data: { internalNumber: numer, type: 'VAT' }, seller_data: {}, buyer_data: { nip: '1234567890' },
});
const koszt = (kto: string, sprzedawca: string) => ({
  tenant_id: FIRMA, created_by: kto, source: 'manual', seller_name: sprzedawca,
  issue_date: '2026-11-10', net_amount: 100, vat_amount: 23, gross_amount: 123,
});

/** Koszt z sesji zapisuje się tylko tą funkcją: `INSERT` na `expenses` rola `authenticated` ma odebrany. */
const dodajKoszt = (c: SupabaseClient, sprzedawca: string) => c.rpc('expense_create_manual', {
  p_seller_name: sprzedawca, p_seller_nip: '1234567890', p_document_type: 'invoice', p_document_number: `K/${sprzedawca}`,
  p_issue_date: '2026-11-12', p_net_amount: 100, p_vat_amount: 23, p_gross_amount: 123, p_vat_deductible_amount: 23,
  p_kpir_column: 'col_13', p_category_label: 'Pozostałe', p_notes: null, p_is_deductible: true,
});

async function sprzatnij() {
  await admin.from('biura').delete().eq('id', BIURO);
  for (const t of ['invoices', 'expenses', 'biuro_kwoty', 'biuro_miesiace']) await admin.from(t).delete().in('tenant_id', FIRMY);
  await admin.from('memberships').delete().in('organization_id', FIRMY);
  await admin.from('tenants').delete().in('id', FIRMY);
}

/** Tabele z danymi klientów i biura; `users` osobno, bo własny profil zostaje. */
const TABELE = [
  'invoices', 'expenses', 'biuro_kwoty', 'biuro_miesiace', 'biura', 'biuro_klienci', 'biuro_pracownicy', 'tenants', 'memberships',
] as const;

async function liczby(c: SupabaseClient): Promise<Record<string, number>> {
  const wynik: Record<string, number> = {};
  for (const tabela of TABELE) {
    const { data, error } = await c.from(tabela).select('id');
    expect(error, tabela).toBeNull();
    wynik[tabela] = data!.length;
  }
  return wynik;
}

/** Odczyty wołane wprost przez RPC: nazwa, parametry, wynik „nic”. */
const ODCZYTY: [string, Record<string, unknown>, unknown][] = [
  ['moje_biura', {}, []],
  ['moi_klienci_biura', {}, []],
  ['biuro_stan_miesiaca', { p_miesiac: MIESIAC, p_ksef_environment: 'test' }, []],
  ['biuro_klienci_bez_dostepu', {}, 0],
  ['biuro_osoby', {}, []],
  ['biuro_mojej_firmy', {}, []],
  ['biuro_klienta', { p_tenant: FIRMA }, []],
  ['my_organizations_summary', { p_ksef_environment: 'test' }, []],
  ['get_current_tenant_id', {}, null],
  ['is_member_of', { p_org: FIRMA }, false],
  ['has_org_role', { p_org: FIRMA, p_role: 'owner' }, false],
];

/** Zapisy biura w kolejności, w której z drugim krokiem wszystkie się udają. */
const KWOTY: KwotaDoZatwierdzenia[] = [
  { rodzaj: 'zus_spoleczne', kwota_gr: 0, termin: '2026-12-21' },
  { rodzaj: 'zdrowotna', kwota_gr: 0, termin: '2026-12-21' },
];
const ZAPISY: [string, Record<string, unknown>][] = [
  ['biuro_oznacz_dokumenty', { p_tenant: FIRMA, p_miesiac: MIESIAC, p_komplet: true }],
  ['biuro_sprawdz_wyjatek', { p_tenant: FIRMA, p_miesiac: MIESIAC, p_klucz: 'test' }],
  ['biuro_cofnij_wyjatek', { p_tenant: FIRMA, p_miesiac: MIESIAC, p_klucze: ['test'] }],
  ['biuro_zapisz_auta', { p_tenant: FIRMA, p_auta: ['Bus', 'Auto osobowe'] }],
  ['biuro_wpisz_kwote', { p_tenant: FIRMA, p_miesiac: MIESIAC, p_rodzaj: 'zdrowotna', p_kwota_gr: 0 }],
  ['biuro_wycofaj_kwote', { p_tenant: FIRMA, p_miesiac: MIESIAC, p_rodzaj: 'zdrowotna' }],
  ['biuro_zatwierdz_miesiac', { p_tenant: FIRMA, p_miesiac: MIESIAC, p_kwoty: KWOTY }],
  ['biuro_zatwierdz_miesiac_z_dokumentami', { p_tenant: FIRMA, p_miesiac: MIESIAC, p_kwoty: KWOTY, p_dokumenty: { koszty: [], sprzedaz: [] } }],
  ['biuro_zatwierdz_miesiac_sprawdzony', { p_tenant: FIRMA, p_miesiac: MIESIAC, p_kwoty: KWOTY, p_dokumenty: { koszty: [], sprzedaz: [] }, p_sprawdzone: [] }],
  ['biuro_przypisz_osobe', { p_firmy: [FIRMA], p_zastane: [null], p_osoba: null }],
  ['biuro_zmien_dane', { p_biuro: BIURO, p_nazwa: 'Biuro po zmianie', p_logo_storage_key: null }],
];

async function slad() {
  const { data: dziennik } = await admin.from('audit_logs').select('id').or(`tenant_id.eq.${FIRMA},entity_id.eq.${BIURO}`);
  const { data: biuro } = await admin.from('biura').select('nazwa').eq('id', BIURO).single();
  const { data: miesiace } = await admin.from('biuro_miesiace').select('*').eq('tenant_id', FIRMA);
  const { data: faktury } = await admin.from('invoices').select('internal_number, gross_total').eq('tenant_id', FIRMA).order('internal_number');
  const { data: koszty } = await admin.from('expenses').select('seller_name, gross_amount').eq('tenant_id', FIRMA).order('seller_name');
  const { data: kwoty } = await admin.from('biuro_kwoty').select('id, zaplacono_o').eq('tenant_id', FIRMA);
  return { dziennik: dziennik!.length, biuro, miesiace, faktury, koszty, kwoty };
}

describe.skipIf(!hasDatabase)('Z-130: konto biura z drugim krokiem w sesji bez niego', () => {
  let bezKroku: SupabaseClient;
  let poKroku: SupabaseClient;

  beforeAll(async () => {
    await sprzatnij();
    for (const o of OSOBY) {
      const { data, error } = await admin.auth.admin.createUser({ email: email(o), password: PASS, email_confirm: true });
      if (error || !data.user) throw error ?? new Error('createUser');
      id[o] = data.user.id;
    }
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    // Firma z wpisem w dzienniku zostaje w bazie na zawsze (audit_logs tylko dopisuje), stąd upsert.
    const firmy = await admin.from('tenants').upsert([
      { id: FIRMA, nip: '9480000050', name: 'Klient z dostępem' },
      { id: FIRMA_BEZ_DOSTEPU, nip: '9480000067', name: 'Klient bez dostępu' },
    ], { onConflict: 'id' });
    if (firmy.error) throw firmy.error;
    await zapisz('memberships', [
      { organization_id: FIRMA, user_id: id.klient, role: 'owner', status: 'active' },
      // Właściciel w firmie klienta: tak zostaje, gdy biuro samo zakłada klientowi firmę.
      { organization_id: FIRMA, user_id: id.pracownik, role: 'owner', status: 'active' },
      { organization_id: FIRMA, user_id: id['pracownik-bez-kroku'], role: 'accountant', status: 'active' },
    ]);
    await zapisz('biura', [{ id: BIURO, nazwa: 'Biuro testowe' }]);
    await zapisz('biuro_pracownicy', [
      { biuro_id: BIURO, user_id: id.pracownik, rola: 'wlasciciel' },
      { biuro_id: BIURO, user_id: id['pracownik-bez-kroku'], rola: 'pracownik' },
    ]);
    await zapisz('biuro_klienci', FIRMY.map((tenant_id) => ({ biuro_id: BIURO, tenant_id, rodzaj: 'dzialalnosc' })));
    await zapisz('invoices', [faktura('FV/Z130/1')]);
    await zapisz('expenses', [koszt(id.klient, 'Dostawca testowy')]);
    await zapisz('biuro_miesiace', [{ biuro_id: BIURO, tenant_id: FIRMA, miesiac: '2026-10-01' }]);
    await zapisz('biuro_kwoty', [
      { biuro_id: BIURO, tenant_id: FIRMA, miesiac: '2026-10-01', wersja: 1, rodzaj: 'zdrowotna', kwota_gr: 0, termin: '2026-11-20', wyslano_o: '2026-11-05T10:00:00Z' },
    ]);
    poKroku = await zDrugimKrokiem('pracownik');
    bezKroku = await zaloguj('pracownik');
  }, 60_000);

  afterAll(async () => {
    if (!hasDatabase) return;
    await sprzatnij();
    for (const o of Object.values(id)) await admin.auth.admin.deleteUser(o);
  });

  it('nie czyta faktur, kosztów, kwot ani listy klientów; z ludzi widzi tylko siebie', async () => {
    expect(await liczby(bezKroku)).toEqual(Object.fromEntries(TABELE.map((t) => [t, 0])));
    const { data: osoby } = await bezKroku.from('users').select('id');
    expect(osoby).toEqual([{ id: id.pracownik }]);
  });

  it.each(ODCZYTY)('funkcja %s nic nie oddaje', async (funkcja, parametry, nic) => {
    const { data, error } = await bezKroku.rpc(funkcja, parametry);
    expect(error).toBeNull();
    expect(data).toEqual(nic);
  });

  it('niczego nie zapisuje: tabele i funkcje biura wywołane wprost odmawiają, a w bazie nic się nie zmienia', async () => {
    const przed = await slad();
    expect((await bezKroku.from('invoices').insert(faktura('FV/Z130/obca'))).error?.code).toBe('42501');
    expect((await dodajKoszt(bezKroku, 'Obcy')).error?.code).toBe('42501');
    for (const [tabela, zmiana] of [['invoices', { gross_total: 1 }], ['expenses', { gross_amount: 1 }]] as const) {
      expect((await bezKroku.from(tabela).update(zmiana).eq('tenant_id', FIRMA).select('id')).data, tabela).toEqual([]);
      expect((await bezKroku.from(tabela).delete().eq('tenant_id', FIRMA).select('id')).data, tabela).toEqual([]);
    }
    for (const [funkcja, parametry] of ZAPISY) {
      expect((await bezKroku.rpc(funkcja, parametry)).error?.code, funkcja).toBe('42501');
    }
    // Kwoty zapisane przez serwer dla tej osoby (00296) nie zastępują drugiego kroku.
    const policzone = await potwierdzKwotyProgramu(admin, { userId: id.pracownik, tenantId: FIRMA, miesiac: MIESIAC.slice(0, 7) }, KWOTY);
    if (!policzone.ok) throw new Error(policzone.powod);
    const zPotwierdzeniem = { p_tenant: FIRMA, p_miesiac: MIESIAC, p_kwoty: policzone.kwoty };
    expect((await bezKroku.rpc('biuro_zatwierdz_miesiac', zPotwierdzeniem)).error?.code).toBe('42501');
    const wyslane = await bezKroku.rpc('biuro_wyslij_kwoty', { p_tenants: [FIRMA], p_miesiac: MIESIAC });
    expect(wyslane.data).toEqual([{ tenant_id: FIRMA, wynik: 'brak_dostepu' }]);
    // Ta funkcja odmawia, gdy firma JEST na liście klientów biura, więc sama pusta lista by ją otworzyła.
    // Zamyka ją has_org_role, które bez podanego kroku też mówi „nie”.
    const zaplata = { p_id: przed.kwoty![0]!.id, p_zaplacone: true };
    expect((await bezKroku.rpc('klient_oznacz_zaplacone', zaplata)).error?.code).toBe('42501');
    expect((await poKroku.rpc('klient_oznacz_zaplacone', zaplata)).error?.code).toBe('42501');
    expect(await slad()).toEqual(przed);
  });

  it('po podaniu kroku ma wszystko jak dotąd: odczyt, funkcje i zapisy', async () => {
    expect(await liczby(poKroku)).toEqual({
      invoices: 1, expenses: 1, biuro_kwoty: 1, biuro_miesiace: 1, biura: 1, biuro_klienci: 2, biuro_pracownicy: 2, tenants: 1, memberships: 3,
    });
    expect((await poKroku.from('users').select('id')).data).toHaveLength(OSOBY.length);
    for (const [funkcja, parametry, nic] of ODCZYTY) {
      const { data, error } = await poKroku.rpc(funkcja, parametry);
      expect(error, funkcja).toBeNull();
      expect(data, funkcja).not.toEqual(nic);
    }
    expect((await dodajKoszt(poKroku, 'Dopisany po kroku')).error).toBeNull();
    expect((await poKroku.from('invoices').update({ payment_due_date: '2026-11-25' }).eq('tenant_id', FIRMA).select('id')).data).toHaveLength(1);
    for (const [funkcja, parametry] of ZAPISY) {
      expect((await poKroku.rpc(funkcja, parametry)).error, funkcja).toBeNull();
    }
    const { data } = await poKroku.rpc('biuro_wyslij_kwoty', { p_tenants: [FIRMA], p_miesiac: MIESIAC });
    expect(data).toEqual([{ tenant_id: FIRMA, wynik: 'wyslano' }]);
  });

  it('pracownik biura bez drugiego kroku i właściciel firmy z drugim krokiem, ale bez kodu, działają bez zmian', async () => {
    const pracownik = await zaloguj('pracownik-bez-kroku');
    await zDrugimKrokiem('klient');
    const klient = await zaloguj('klient');
    const { data: poziom } = await klient.auth.mfa.getAuthenticatorAssuranceLevel();
    expect(poziom).toMatchObject({ currentLevel: 'aal1', nextLevel: 'aal2' });

    expect(await liczby(pracownik)).toMatchObject({ invoices: 1, biura: 1, biuro_klienci: 2, tenants: 1, memberships: 3 });
    expect((await pracownik.rpc('moi_klienci_biura', {})).data).toHaveLength(1);
    expect(await liczby(klient)).toMatchObject({ invoices: 1, biura: 0, biuro_klienci: 0, tenants: 1, memberships: 3 });
    expect((await dodajKoszt(klient, 'Dopisany przez klienta')).error).toBeNull();
    expect((await klient.rpc('my_organizations_summary', { p_ksef_environment: 'test' })).data).toHaveLength(1);
  });

  it('klucz serwisowy (zadania w tle) czyta i zapisuje bez zmian', async () => {
    expect((await admin.from('invoices').select('id').eq('tenant_id', FIRMA)).data).toHaveLength(1);
    expect((await admin.from('biuro_klienci').select('id').eq('biuro_id', BIURO)).data).toHaveLength(2);
    expect((await admin.from('expenses').insert(koszt(id.klient, 'Zadanie w tle'))).error).toBeNull();
  });

  it('biuro_czeka_na_kod mówi prawdę tylko o sesji biura bez podanego kroku; niezalogowany jej nie woła', async () => {
    const pytaj = async (c: SupabaseClient) => (await c.rpc('biuro_czeka_na_kod', {})).data;
    expect(await pytaj(bezKroku)).toBe(true);
    expect(await pytaj(poKroku)).toBe(false);
    expect(await pytaj(await zaloguj('pracownik-bez-kroku'))).toBe(false);
    expect(await pytaj(await zaloguj('klient'))).toBe(false);
    const anonim = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    expect((await anonim.rpc('biuro_czeka_na_kod', {})).error?.code).toBe('42501');
  });
});

// ─── Spis: co pyta o osobę z sesji z pominięciem warunku ─────────────────────────────────

const WARUNEK = 'biuro_czeka_na_kod';
const WLASNE_KONTO = 'czyta albo zmienia tylko własne konto zalogowanego, bez danych firm';

/**
 * Funkcje z `auth.uid()` (albo z tokenem), które nie dochodzą do warunku. Nowa funkcja spoza
 * spisu daje czerwony test: ma wołać `is_member_of`, `has_org_role`, `get_current_tenant_id`,
 * `moi_klienci_biura`, `moje_biura` albo sam warunek; inaczej dopisz tu powód, dlaczego nie musi.
 */
const SPIS_FUNKCJI: Record<string, string> = {
  session_may_grant_access: 'składnik warunku (00163): jeden bit o własnym koncie',
  session_may_manage_passkeys: 'ten sam warunek kroku dla własnych urządzeń (00159)',
  account_security_session: WLASNE_KONTO,
  list_account_logins: WLASNE_KONTO,
  list_account_sessions: WLASNE_KONTO,
  revoke_account_session: WLASNE_KONTO,
  revoke_other_account_sessions: WLASNE_KONTO,
  sync_analytics_consent: WLASNE_KONTO,
  create_organization_with_owner: 'zakłada nową, pustą firmę; danych istniejących firm nie czyta',
  accept_organization_invitation: 'wymaga tokenu z zaproszenia na e-mail tego konta, a dopisane członkostwo bez podanego kroku niczego nie otwiera',
  api_key_request_hash: 'klucz API z nagłówka żądania, nie sesja osoby',
  audit_api_key_change: 'wyzwalacz: osobę wpisuje tylko do dziennika, dostęp sprawdziła polityka tabeli',
  audit_webhook_endpoint_change: 'wyzwalacz: osobę wpisuje tylko do dziennika, dostęp sprawdziła polityka tabeli',
  guard_api_key: 'wyzwalacz: pilnuje pól wiersza, dostęp sprawdziła polityka tabeli',
  guard_webhook_endpoint: 'wyzwalacz: pilnuje pól wiersza, dostęp sprawdziła polityka tabeli',
  guard_invoice_share_link: 'wyzwalacz: pilnuje pól wiersza, dostęp sprawdziła polityka tabeli',
  odpowiedzi_ksiegowe_z_szablonu: 'wyzwalacz: osobę wpisuje tylko do dziennika, dostęp sprawdziła polityka tabeli',
};

/**
 * Funkcje, które wołają warunek (same albo przez wspólną funkcję), ale czytają też wprost członkostwa
 * albo pracowników biura, więc samo wywołanie jeszcze niczego nie dowodzi. Przeczytane ręcznie: odmowa
 * wspólnej funkcji zatrzymuje w nich dostęp do danych firmy. Nową funkcję dopisz po takim samym sprawdzeniu.
 */
const PRZECZYTANE_RECZNIE = [
  'approve_join_request', 'biuro_klienci_bez_dostepu',
  // Z-180: osoby tylko z biur z moje_biura(), a firmy tylko z moi_klienci_biura(), więc bez kodu nie ma ani jednych, ani drugich.
  'biuro_osoby',
  'biuro_pojazd_z_ue_zapisz_fakty',
  // Z-180: każda firma musi być w moi_klienci_biura(), zanim funkcja przeczyta role i członkostwo wskazanej osoby.
  'biuro_przypisz_osobe',
  'biuro_zmien_dane',
  'change_membership_role',
  // Bez kodu get_current_tenant_id() oddaje NULL i funkcja przerywa, zanim przeczyta członkostwo (Z-077).
  'dubel_kosztu_zapisz',
  'expense_acceptance_decide', 'expense_comment_add', 'expense_create_manual',
  'expense_document_request_resolve', 'has_org_role', 'is_member_of', 'moi_klienci_biura', 'moje_biura',
  'my_organizations_summary', 'odpowiedz_ksiegowa_zapisz', 'pojazd_z_ue_stan', 'pojazd_z_ue_zamyka_biuro',
  // Własne odejście z firmy działa w niej bez kodu, jak każde cofnięcie dostępu (00163); cudze idzie przez has_org_role.
  'revoke_membership',
  'shares_active_org_with', 'sprzedaz_majatku_oznacz',
  // Z-106: firma tylko z get_current_tenant_id(), więc bez kodu pracownik biura nie dostaje wiersza ani prawa do decyzji.
  'srodek_trwaly_prawo',
  'zaliczki_wykonanie_zapisz',
];

const SPIS_POLITYK: Record<string, string> = {
  'memberships.memberships_select_self_or_org': 'przy własnych wierszach warunek stawia memberships_select_biuro_po_kodzie (RESTRICTIVE)',
  'users.users_select_self_or_org_member': 'własny profil; cudze profile idą przez shares_active_org_with, które ma warunek',
  'users.users_update_self': WLASNE_KONTO,
  'organization_join_requests.join_requests_insert_self': 'własna prośba o dostęp; decyduje o niej firma',
  'organization_join_requests.join_requests_select_self_or_org': 'własna prośba o dostęp; cudze idą przez is_member_of',
  'email_preferences.email_preferences_delete_own': WLASNE_KONTO,
  'email_preferences.email_preferences_insert_own': WLASNE_KONTO,
  'email_preferences.email_preferences_select_own': WLASNE_KONTO,
  'gdpr_deletion_requests.gdpr_deletion_own_select': WLASNE_KONTO,
  'mfa_recovery_codes.mfa_recovery_codes_own_select': WLASNE_KONTO,
  'support_conversations.support_conv_own_select': 'własna rozmowa z pomocą FaktWay',
  'support_messages.support_msg_own_select': 'własna rozmowa z pomocą FaktWay',
  'user_passkeys.user_passkeys_delete_own': WLASNE_KONTO,
  'user_passkeys.user_passkeys_select_own': WLASNE_KONTO,
};

interface Kod { nazwa: string; tresc: string }
const OSOBA_Z_SESJI = /auth\.(uid|jwt|email|role)\s*\(|request\.jwt|request\.header/i;
/** Nazwa funkcji w komentarzu to nie wywołanie. */
const bezKomentarzy = (sql: string) => sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
const wola = (sql: string, funkcja: string) => new RegExp(`\\b${funkcja}\\s*\\(`).test(sql);

/** Funkcje, które dochodzą do warunku same albo przez inne funkcje. */
function zWarunkiem(funkcje: Kod[]): Set<string> {
  const ciala = funkcje.map((f) => ({ nazwa: f.nazwa, sql: bezKomentarzy(f.tresc) }));
  const maja = new Set([WARUNEK]);
  for (let ile = 0; ile !== maja.size;) {
    ile = maja.size;
    for (const f of ciala) if ([...maja].some((m) => wola(f.sql, m))) maja.add(f.nazwa);
  }
  return maja;
}

function funkcjePozaWarunkiem(funkcje: Kod[]): string[] {
  const maja = zWarunkiem(funkcje);
  return [...new Set(funkcje.filter((f) => !maja.has(f.nazwa) && OSOBA_Z_SESJI.test(bezKomentarzy(f.tresc))).map((f) => f.nazwa))].sort();
}

/** Wspólna funkcja za `OR` nie chroni drugiej strony, więc taka polityka też idzie na spis. */
function politykiPozaWarunkiem(polityki: Kod[], funkcje: Kod[]): string[] {
  const maja = [...zWarunkiem(funkcje)];
  return polityki
    .filter((p) => /\buid\(\)|auth\.jwt|request\.jwt/i.test(p.tresc))
    .filter((p) => /\bOR\b/.test(p.tresc) || !maja.some((m) => wola(p.tresc, m)))
    .map((p) => p.nazwa).sort();
}

const hasSql = Boolean(process.env.RLS_TEST_DATABASE_URL?.trim());

describe.skipIf(!hasSql)('Z-130: spis miejsc, które pytają o osobę z pominięciem warunku, zgadza się z katalogiem bazy', () => {
  let boss: PgBoss;
  let funkcje: Kod[];
  let polityki: Kod[];

  beforeAll(async () => {
    boss = new PgBoss({ connectionString: getRlsTestDatabaseUrl(), schema: 'pgboss', schedule: false, supervise: false });
    await boss.start();
    const db = boss.getDb() as unknown as { executeSql(sql: string): Promise<{ rows: Kod[] }> };
    funkcje = (await db.executeSql(`
      SELECT p.proname AS nazwa, p.prosrc AS tresc
        FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public', 'ops')`)).rows;
    polityki = (await db.executeSql(`
      SELECT tablename || '.' || policyname AS nazwa, coalesce(qual, '') || ' ; ' || coalesce(with_check, '') AS tresc
        FROM pg_catalog.pg_policies WHERE schemaname IN ('public', 'storage')`)).rows;
  }, 60_000);

  afterAll(async () => {
    await boss?.stop({ graceful: false, close: true });
  });

  it('funkcje spoza warunku to dokładnie te ze spisu', () => {
    expect(funkcjePozaWarunkiem(funkcje)).toEqual(Object.keys(SPIS_FUNKCJI).sort());
  });

  it('funkcje z warunkiem, które czytają też wprost członkostwa albo pracowników biura, są przeczytane ręcznie', () => {
    const maja = zWarunkiem(funkcje);
    const wprost = funkcje.filter((f) => {
      const sql = bezKomentarzy(f.tresc);
      return f.nazwa !== WARUNEK && maja.has(f.nazwa) && OSOBA_Z_SESJI.test(sql) && /\b(memberships|biuro_pracownicy)\b/.test(sql);
    });
    expect([...new Set(wprost.map((f) => f.nazwa))].sort()).toEqual(PRZECZYTANE_RECZNIE);
  });

  it('polityki spoza warunku to dokładnie te ze spisu', () => {
    expect(politykiPozaWarunkiem(polityki, funkcje)).toEqual(Object.keys(SPIS_POLITYK).sort());
  });

  it('warunek stoi we wszystkich wspólnych funkcjach', () => {
    for (const nazwa of ['is_member_of', 'has_org_role', 'moi_klienci_biura', 'moje_biura']) {
      const wersje = funkcje.filter((f) => f.nazwa === nazwa);
      expect(wersje, nazwa).toHaveLength(1);
      expect(wola(bezKomentarzy(wersje[0]!.tresc), WARUNEK), nazwa).toBe(true);
    }
  });

  it('nową funkcję i nową politykę z auth.uid() kontrola wyłapuje, także z nazwą wspólnej funkcji w komentarzu albo za OR', () => {
    const nowe = [
      { nazwa: 'nowa_naga', tresc: 'SELECT id FROM invoices WHERE created_by = auth.uid()' },
      { nazwa: 'nowa_z_komentarzem', tresc: '-- jak is_member_of(p)\nSELECT auth.uid()' },
      { nazwa: 'nowa_dobra', tresc: 'SELECT auth.uid() WHERE public.get_current_tenant_id() IS NOT NULL' },
    ];
    const dodane = funkcjePozaWarunkiem([...funkcje, ...nowe]).filter((n) => !(n in SPIS_FUNKCJI));
    expect(dodane).toEqual(['nowa_naga', 'nowa_z_komentarzem']);
    const nowePolityki = [
      { nazwa: 'invoices.naga', tresc: '(created_by = auth.uid())' },
      { nazwa: 'invoices.za_or', tresc: '((created_by = auth.uid()) OR is_member_of(tenant_id))' },
      { nazwa: 'invoices.dobra', tresc: '((created_by = auth.uid()) AND (tenant_id = get_current_tenant_id()))' },
    ];
    expect(politykiPozaWarunkiem([...polityki, ...nowePolityki], funkcje).filter((n) => !(n in SPIS_POLITYK)))
      .toEqual(['invoices.naga', 'invoices.za_or']);
  });
});
