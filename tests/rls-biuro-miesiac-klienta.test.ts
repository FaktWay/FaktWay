import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajWyslaneKwoty, czytajZatwierdzoneKwoty, oznaczKwoteZaplacona, wyslijKwotyKlientom } from '@/lib/biuro/kwoty-zapis';
import { listaKontrolna, type IdWiersza } from '@/lib/biuro/lista-kontrolna';
import { czytajMiesiacKlienta, type DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { czytajStanyKlientow } from '@/lib/biuro/stany-klientow';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { powodPonowienia, przeszkody, skladkiMiesiaca, skladkiZBiurem, skrotMiesiaca } from '@/lib/biuro/zatwierdzenie';

import { getRlsTestEnvironment } from './helpers/rls-environment';
import { stanyBiura } from './helpers/stany-biura';
import { SKLADKI, wyliczenie } from './unit/helpers/miesiac-klienta';

/**
 * Z-029 na prawdziwej bazie: miesiąc jednego klienta czytany sesją pracownika
 * biura z firmą w nagłówku. A1 i A2 to klienci biura A (w A2 pracownik nie ma
 * membership), B1 to klient innego biura, w którym pracownik ma membership.
 */
const m = vi.hoisted(() => ({
  osoba: '', admin: null as unknown, klient: null as unknown as (org: string) => Promise<unknown>, sesja: null as unknown as () => Promise<unknown>,
  /** Kwoty składek z modułu; `null`: moduł liczy naprawdę (bez podpisanych parametrów daje „brak”). */
  wyliczenie: null as unknown,
}));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: (org: string) => m.klient(org), createAdminClient: () => m.admin }));
// Flaga jest w bazie wyłączona; o firmie decyduje i tak `moi_klienci_biura`.
vi.mock('@/lib/biuro/dostep', () => ({ maDostepDoBiura: async () => true }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: () => m.sesja() }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => {
  const modul = await orig<typeof import('@/lib/ksiegowosc/ten-miesiac-dane')>();
  return { ...modul, czytajTenMiesiac: (...a: Parameters<typeof modul.czytajTenMiesiac>) => (m.wyliczenie ? Promise.resolve(m.wyliczenie) : modul.czytajTenMiesiac(...a)) };
});
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }));

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const opcje = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, opcje)
  : (null as unknown as SupabaseClient);
m.admin = admin;

const uuid = (n: number) => `00290029-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO_A, BIURO_B, A1, A2, B1] = [uuid(901), uuid(902), uuid(1), uuid(2), uuid(3)] as const;
const FIRMY = [A1, A2, B1];
const PASS = 'RlsBiuroKlient2026Aa!';
const OSOBY = ['pracownik', 'wlasciciel', 'pracownik-b'] as const;
const id = {} as Record<(typeof OSOBY)[number], string>;
const email = (o: string) => `rls-biuro-klient-${o}@ksef-saas.test`;
const TERAZ = new Date();
/** Przed rokiem miesięcy z testu, więc przychód od stycznia jest znany (Z-121). */
const POWIAZANA_O = '2025-06-01T10:00:00Z';

m.klient = async (org) => {
  const c = createClient(environment!.url, environment!.anonKey, { ...opcje, global: { headers: { 'x-active-org': org } } });
  const { error } = await c.auth.signInWithPassword({ email: email(m.osoba), password: PASS });
  if (error) throw error;
  return c;
};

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

async function zapisz(tabela: string, wiersz: Record<string, unknown>): Promise<string> {
  const nowy = { id: randomUUID(), ...wiersz };
  const { error } = await admin.from(tabela).insert(nowy);
  if (error) throw new Error(`${tabela}: ${error.message}`);
  return nowy.id;
}

/** Jak na produkcji: sesja akcji ma w nagłówku aktywną firmę z ciasteczka, zwykle inną (B1) niż zatwierdzana (A1). */
m.sesja = async () => ({ supabase: await m.klient(B1), user: { id: id[m.osoba as (typeof OSOBY)[number]], email: null } });

const TABELE = ['zaliczki_wykonanie', 'biuro_kwoty', 'biuro_kwoty_wpisane', 'biuro_miesiace', 'expense_ksef_copies', 'flo_proposals', 'payment_imports', 'expenses', 'invoices'];
async function wyczysc() {
  for (const tabela of TABELE) {
    const { error } = await admin.from(tabela).delete().in('tenant_id', FIRMY);
    if (error) throw new Error(`${tabela}: ${error.message}`);
  }
}
async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]);
  await wyczysc();
  await admin.from('memberships').delete().in('organization_id', FIRMY);
}

const koszt = (pola: Record<string, unknown> = {}, tenant: string = A1) =>
  zapisz('expenses', {
    tenant_id: tenant, created_by: id.wlasciciel, source: 'manual', seller_name: 'Dostawca testowy', seller_nip: '5252241585',
    issue_date: '2026-11-10', net_amount: 100, vat_amount: 23, gross_amount: 123, is_reviewed: false, ...pola,
  });
let numer = 100;
const faktura = (pola: Record<string, unknown> = {}, tenant: string = A1) =>
  zapisz('invoices', {
    tenant_id: tenant, direction: 'outgoing', internal_number: `FV/0029/${++numer}`, invoice_type: 'VAT', invoice_kind: 'regular',
    issue_date: '2026-11-10', payment_due_date: '2026-11-24', seller_nip: '9480000096', buyer_nip: '1234567890', net_total: 100, vat_total: 23,
    gross_total: 123, fa3_data: {}, seller_data: {}, buyer_data: {}, ksef_status: 'accepted', ksef_environment: 'test',
    ksef_number: `9480000096-20261110-${String(numer).padStart(12, '0')}-AB`, ...pola,
  });
const karta = (kind: string, payload: Record<string, unknown>, pola: Record<string, unknown> = {}) =>
  zapisz('flo_proposals', {
    tenant_id: A1, kind, topic_key: `test:${randomUUID()}`, title: 'Co to było?', body: 'Treść', fingerprint: 'x', payload, expires_at: '2099-01-01T00:00:00Z', ...pola,
  });
/** `executeProposal` zużywa zgodę i zamyka kartę z tym samym czasem. */
const ODPOWIEDZ = '2026-12-02T10:00:00.000Z';
const zgoda = (proposal_id: string, value: string, consumed_at: string) =>
  zapisz('flo_approvals', {
    tenant_id: A1, proposal_id, user_id: id.wlasciciel, consumed_at,
    snapshot: { input: { value }, payload: { odpowiedzi: ['podwykonawca', 'prywatne', 'nie_wiem'].map((o) => ({ id: o, label: o })) } },
  });

const wplyw = (tenant: string) =>
  zapisz('payment_imports', {
    tenant_id: tenant, provider: 'bank_file', account_iban: 'PL61109010140000071219812874', transaction_id: `v1:${randomUUID()}`, transaction_date: '2026-11-12',
    amount: 50, file_format: 'mt940', import_batch_id: randomUUID(),
  });

async function czytaj(miesiac = '2026-11'): Promise<DaneKlienta> {
  const wynik = await czytajMiesiacKlienta(A1, miesiac, TERAZ);
  if (!wynik.ok) throw new Error(wynik.powod);
  return wynik.dane;
}
const wiersz = (d: DaneKlienta, szukany: IdWiersza) => listaKontrolna(d).find((w) => w.id === szukany)!;

describe.skipIf(!hasDatabase)('miesiąc klienta na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    for (const o of OSOBY) id[o] = await userId(email(o));
    await sprzatnij();
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    const firmy = await admin.from('tenants').upsert([
      { id: A1, nip: '9480000096', name: 'Klient A1', ksef_verified_at: '2026-01-02T10:00:00Z', ksef_verified_environment: 'test' },
      { id: A2, nip: '9480000104', name: 'Klient A2', ksef_verified_at: null, ksef_verified_environment: null },
      { id: B1, nip: '9480000110', name: 'Klient B1', ksef_verified_at: null, ksef_verified_environment: null },
    ]);
    if (firmy.error) throw firmy.error;
    const flaga = await admin.from('tenant_feature_flags').upsert({ tenant_id: A1, ksiegowosc_enabled: true }, { onConflict: 'tenant_id' });
    if (flaga.error) throw flaga.error;
    for (const [firma, osoba, role] of [[A1, 'wlasciciel', 'owner'], [A1, 'pracownik', 'accountant'], [A1, 'pracownik-b', 'accountant'], [B1, 'pracownik', 'accountant']] as const) {
      await zapisz('memberships', { organization_id: firma, user_id: id[osoba], role, status: 'active' });
    }
    await zapisz('biura', { id: BIURO_A, nazwa: 'Biuro testowe A' });
    await zapisz('biura', { id: BIURO_B, nazwa: 'Biuro testowe B' });
    await zapisz('biuro_pracownicy', { biuro_id: BIURO_A, user_id: id.pracownik, rola: 'pracownik' });
    await zapisz('biuro_pracownicy', { biuro_id: BIURO_B, user_id: id['pracownik-b'], rola: 'pracownik' });
    await zapisz('biuro_klienci', { biuro_id: BIURO_A, tenant_id: A1, rodzaj: 'dzialalnosc', created_at: POWIAZANA_O });
    await zapisz('biuro_klienci', { biuro_id: BIURO_A, tenant_id: A2, rodzaj: 'dzialalnosc' });
    await zapisz('biuro_klienci', { biuro_id: BIURO_B, tenant_id: B1, rodzaj: 'spolka' });
  }, 60_000);

  beforeEach(async () => {
    m.osoba = 'pracownik';
    m.wyliczenie = null;
    await wyczysc();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (hasDatabase) await sprzatnij();
  });

  it('każda część czyta się z bazy bez błędu, także w firmie bez danych', async () => {
    const d = await czytaj();
    const czesci = [d.firma, d.koszty, d.sprzedaz, d.pytania, d.nieWiem, d.bezKosztu, d.bank, d.wyliczenie, d.zapis, d.zatwierdzone];
    expect(czesci.map((c) => c.ok)).toEqual(czesci.map(() => true));
    expect(wyjatki(d)).toEqual({ otwarte: [], bledy: [] });
    // Dawne potwierdzenie bez zapisanego certyfikatu to nie połączenie.
    expect(d.firma.ok && d.firma.dane.ksefPodlaczony).toBe(false);
  });

  it('nazwa, data wygaśnięcia certyfikatu i forma opodatkowania na wybrany miesiąc (Z-031)', async () => {
    expect((await czytaj()).firma).toEqual({ ok: true, dane: { nazwa: 'Klient A1', ksefPodlaczony: false, certyfikatWygaslO: null } });
    expect((await czytaj()).forma).toEqual({ ok: true, dane: null });
    const certyfikat = async (pola: Record<string, unknown>) => {
      const { error } = await admin.from('tenants').update(pola).eq('id', A1);
      if (error) throw new Error(error.message);
    };
    await zapisz('tax_profiles', { tenant_id: A1, valid_from: '2026-01-01', forma: 'liniowy', zus_etap: 'pelny' });
    try {
      await certyfikat({ ksef_credentials_encrypted: `\\x${'ab'.repeat(40)}`, ksef_certificate_expiry: '2026-11-09T23:30:00Z' });
      const d = await czytaj();
      expect(d.forma).toEqual({ ok: true, dane: 'liniowy' });
      expect(d.firma.ok && Date.parse(d.firma.dane.certyfikatWygaslO!)).toBe(Date.parse('2026-11-09T23:30:00Z'));
      expect(d.firma.ok && d.firma.dane.ksefPodlaczony).toBe(false);
      await certyfikat({ ksef_certificate_expiry: '2099-01-01T00:00:00Z' });
      expect((await czytaj()).firma).toEqual({ ok: true, dane: { nazwa: 'Klient A1', ksefPodlaczony: true, certyfikatWygaslO: null } });
    } finally {
      await certyfikat({ ksef_credentials_encrypted: null, ksef_certificate_expiry: null });
      await admin.from('tax_profiles').delete().eq('tenant_id', A1);
    }
  });

  it.each([
    ['bez membership w firmie klienta', 'pracownik', A2],
    ['z membership w firmie innego biura', 'pracownik', B1],
    ['właściciel firmy, który nie pracuje w biurze', 'wlasciciel', A1],
  ])('%s: żadnych danych', async (_opis, osoba, firma) => {
    m.osoba = osoba;
    await koszt({}, firma);
    await faktura({}, firma);
    expect(await czytajMiesiacKlienta(firma, '2026-11', TERAZ)).toEqual({ ok: false, powod: 'brak_dostepu' });
  });

  it('koszty, kopia, pytania, sprzedaż i wpływy składają się w listę i wyjątki', async () => {
    const zakup = await faktura({ direction: 'incoming', origin: 'ksef_inbox' });
    const zKsef = await koszt({ source: 'ksef_inbox', ksef_invoice_id: zakup });
    const kopia = await koszt();
    await zapisz('expense_ksef_copies', { tenant_id: A1, ksef_expense_id: zKsef, copy_expense_id: kopia, status: 'linked', copy_was_deductible: true });
    const pytany = await koszt();
    for (const expenseId of [zKsef, kopia, pytany]) await karta('expense.review', { expenseId });
    await koszt({ issue_date: '2026-10-10' });
    await faktura();
    await faktura({ ksef_environment: 'production' });
    await wplyw(A1);

    const d = await czytaj();
    expect(wiersz(d, 'koszty').zdanie).toBe('2 koszty na 246,00 zł brutto, 1 do opisania, 1 czeka na odpowiedź klienta.');
    expect(d.pytania.ok && d.pytania.dane.map((p) => p.kosztId)).toEqual([pytany]);
    expect(wiersz(d, 'sprzedaz').zdanie).toBe('1 faktura na 100,00 zł netto, po dacie wystawienia.');
    expect(wiersz(d, 'bank').zdanie).toBe('1 wpływ z wyciągu czeka na dopasowanie do faktury.');
    expect(wyjatki(d).otwarte.map((w) => w.link)).toEqual([`/expenses/${zKsef}`]);
  });

  it('wpływy: tylko firma z nagłówka, także gdy pracownik ma dostęp do drugiej, a bez membership odmowa', async () => {
    for (const firma of [A1, A2, A2, B1, B1, B1]) await wplyw(firma);
    expect((await czytaj()).bank).toEqual({ ok: true, dane: { czekaja: 1, rozliczone: 0, czekajaKomplet: true, rozliczoneKomplet: true } });
    const ile = async (firma: string) => {
      const { data, error } = await ((await m.klient(firma)) as SupabaseClient).rpc('bank_operations');
      return error ? error.code : (data as { pending_total: number }).pending_total;
    };
    expect([await ile(B1), await ile(A2)]).toEqual([3, '42501']);
  });

  it('wyjątek sprawdzony funkcją bazy znika i wraca dopiero po zmianie kwoty', async () => {
    const expense = await koszt();
    await koszt({ issue_date: '2026-10-10', is_reviewed: true });
    const { klucz } = wyjatki(await czytaj()).otwarte[0]!;
    const sesja = (await m.klient(A1)) as SupabaseClient;
    expect((await sesja.rpc('biuro_sprawdz_wyjatek', { p_tenant: A1, p_miesiac: '2026-11-01', p_klucz: klucz })).error).toBeNull();
    for (let i = 0; i < 2; i++) expect(wyjatki(await czytaj()).otwarte).toEqual([]);
    expect((await admin.from('expenses').update({ gross_amount: 124 }).eq('id', expense)).error).toBeNull();
    expect(wyjatki(await czytaj()).otwarte).toHaveLength(1);
  });

  it('odpowiedź „nie wiem” jest wyjątkiem bez wpisu w dzienniku, późniejsza inna go zdejmuje, a baza przyjmuje oba klucze i sprawdzone znikają', async () => {
    const expense = await koszt({ is_reviewed: true });
    const oKoszcie = await karta('expense.vehicle', { expenseId: expense }, { status: 'done', executed_at: ODPOWIEDZ });
    const przelew = () => karta('payment.unknown', { month: '2026-11', data: '2026-11-03', kwotaGr: 230_000, waluta: 'PLN', kontrahent: 'Jan Testowy' }, { status: 'done', executed_at: ODPOWIEDZ });
    const [oPrzelewie, poprawiona] = [await przelew(), await przelew()];
    for (const proposal_id of [oKoszcie, oPrzelewie]) await zgoda(proposal_id, 'nie_wiem', ODPOWIEDZ);
    await zgoda(poprawiona, 'nie_wiem', '2026-12-01T09:00:00.000Z');
    // „Inne” bez kosztu daje od Z-165 własną pozycję, więc wyjątek zdejmuje tu „Prywatne”.
    await zgoda(poprawiona, 'prywatne', ODPOWIEDZ);
    const dziennik = await admin.from('audit_logs').select('id').in('entity_id', [oKoszcie, oPrzelewie, poprawiona]);
    expect([dziennik.error, dziennik.data]).toEqual([null, []]);
    const otwarty = await czytaj();
    const klucze = wyjatki(otwarty).otwarte.map((w) => w.klucz);
    expect(klucze).toEqual([expect.stringMatching(`^koszt:${expense}:12300:[0-9a-f]{8}$`), `pytanie:${oPrzelewie}`]);
    const sesja = (await m.klient(A1)) as SupabaseClient;
    for (const p_klucz of klucze) {
      expect((await sesja.rpc('biuro_sprawdz_wyjatek', { p_tenant: A1, p_miesiac: '2026-11-01', p_klucz })).error).toBeNull();
    }
    expect(wyjatki(otwarty).otwarte.map((w) => w.powod).join(' ')).toContain('odbiorca: Jan Testowy, 03.11.2026');
    // Z-136: odbiorca jest na ekranie, a do dziennika idzie sam klucz.
    const wpisy = await admin.from('audit_logs').select('metadata').eq('tenant_id', A1).eq('action', 'biuro.exception_checked').in('metadata->>klucz', klucze);
    expect(wpisy.data?.map((w) => w.metadata)).toEqual(expect.arrayContaining(klucze.map((klucz) => ({ miesiac: '2026-11-01', klucz }))));
    expect(wpisy.data).toHaveLength(klucze.length);
    expect(wyjatki(await czytaj())).toEqual({ otwarte: [], bledy: [] });
  });

  it('„mam rachunek” bez kosztu: pozycję zamyka koszt w złotych na tę kwotę z okresu przelewu, jeden na przelew (Z-165)', async () => {
    const przelew = async () => {
      const nowa = await karta('payment.unknown', { month: '2026-11', data: '2026-11-14', kwotaGr: 185_001, waluta: 'PLN', kontrahent: 'Jan Testowy' }, { status: 'done', executed_at: ODPOWIEDZ });
      await zgoda(nowa, 'podwykonawca', ODPOWIEDZ);
      return `pytanie:${nowa}:dokument`;
    };
    const klucze = [await przelew(), await przelew()].sort();
    const otwarte = async () => wyjatki(await czytaj()).otwarte.map((w) => w.klucz).filter((k) => k.startsWith('pytanie:')).sort();
    const rachunek = (issue_date: string, pola: Record<string, unknown> = {}) => koszt({ issue_date, gross_amount: 1850.01, is_reviewed: true, ...pola });
    const wEuro = await faktura({ direction: 'incoming', origin: 'ksef_inbox', currency: 'EUR' });
    await rachunek('2026-09-14');
    await rachunek('2026-12-16');
    await rachunek('2026-11-14', { gross_amount: 1850 });
    await rachunek('2026-11-14', { source: 'ksef_inbox', ksef_invoice_id: wEuro });
    expect(await otwarte()).toEqual(klucze);
    await rachunek('2026-09-15');
    expect(await otwarte()).toHaveLength(1);
    const paragon = await rachunek('2026-12-15');
    expect(await otwarte()).toEqual([]);
    // Paragon i faktura do niego to jeden zakup.
    const fakturaDoParagonu = await rachunek('2026-12-15');
    await admin.from('expenses').delete().eq('tenant_id', A1).eq('issue_date', '2026-09-15');
    expect(await otwarte()).toEqual([]);
    await zapisz('expense_receipt_matches', { tenant_id: A1, invoice_expense_id: fakturaDoParagonu, receipt_expense_id: paragon, status: 'linked', receipt_was_deductible: true });
    expect(await otwarte()).toHaveLength(1);
    // Baza przyjmuje klucz tej pozycji, a sprawdzona znika.
    const [klucz] = await otwarte();
    const sesja = (await m.klient(A1)) as SupabaseClient;
    expect((await sesja.rpc('biuro_sprawdz_wyjatek', { p_tenant: A1, p_miesiac: '2026-11-01', p_klucz: klucz })).error).toBeNull();
    expect(await otwarte()).toEqual([]);
  });

  it('korekta bez przyczyny z bazy nie jest wyjątkiem (Z-076), a odrzucona faktura jest i baza przyjmuje jej klucz (Z-035)', async () => {
    // Ryczałt z kwotą zdrowotnej z programu: tylko wtedy sprzedaż jest do obejrzenia (Z-136).
    m.wyliczenie = wyliczenie();
    // Korekta pobrana z KSeF: bez faktury pierwotnej, więc `invoice_kind` zostaje `regular` (00118), a o korekcie mówi `invoice_type`.
    const korekta = { origin: 'ksef_import', invoice_kind: 'regular', invoice_type: 'KOR', net_total: -50.05, vat_total: -11.51, gross_total: -61.56 };
    await faktura({ ...korekta, internal_number: 'KOR/0035/1' });
    await faktura({ ...korekta, correction_cause: 'nowa_okolicznosc' });
    await faktura({ ...korekta, ksef_environment: 'production' });
    const odrzucona = await faktura({ ksef_status: 'rejected', ksef_environment: null, ksef_number: null, issue_date: '2026-12-03', sale_date: '2026-11-30' });
    const { otwarte } = wyjatki(await czytaj());
    expect(otwarte.map((w) => w.klucz)).toEqual([`nieprzyjeta:${odrzucona}:10000`]);
    const sesja = (await m.klient(A1)) as SupabaseClient;
    expect((await sesja.rpc('biuro_sprawdz_wyjatek', { p_tenant: A1, p_miesiac: '2026-11-01', p_klucz: otwarte[0]!.klucz })).error).toBeNull();
    expect(wyjatki(await czytaj())).toEqual({ otwarte: [], bledy: [] });
  });

  it('faktura odrzucona i cofnięta do szkicu zostaje na liście, dopóki nikt jej nie usunie albo KSeF jej nie przyjmie (Z-121)', async () => {
    // Ryczałt z kwotą zdrowotnej z programu: tylko wtedy sprzedaż jest do obejrzenia (Z-136).
    m.wyliczenie = wyliczenie();
    const naLiscie = async (miesiac: string) => wyjatki(await czytaj(miesiac)).otwarte.map((w) => w.klucz);
    const pola = { issue_date: '2026-10-12', net_total: 15_000, vat_total: 3_450, gross_total: 18_450, ksef_number: null, ksef_environment: null };
    const nigdyNiewyslany = await faktura({ ...pola, ksef_status: 'draft' });
    const odrzucona = await faktura({ ...pola, ksef_status: 'rejected' });
    const klucz = `nieprzyjeta:${odrzucona}:1500000`;
    expect(await naLiscie('2026-10')).toEqual([klucz]);

    // Prawdziwe „Wróć do szkicu”: status zmienia baza, a ślad po wysyłce zostaje tylko w dzienniku.
    const cofnij = async (id_: string) => {
      const { error } = await admin.rpc('reset_ksef_send', { p_invoice_id: id_, p_tenant_id: A1, p_actor_user_id: id.wlasciciel });
      if (error) throw new Error(error.message);
    };
    await cofnij(odrzucona);
    expect((await admin.from('invoices').select('ksef_status').eq('id', odrzucona).single()).data).toEqual({ ksef_status: 'draft' });
    // Wpis dziennika czyta sesja pracownika biura, który nie jest właścicielem firmy, przez RLS, a nie klient serwisowy.
    const pracownik = (await m.klient(A1)) as SupabaseClient;
    const wpisy = await pracownik.from('audit_logs').select('entity_id').eq('action', 'invoice.send_reset').eq('entity_id', odrzucona);
    expect(wpisy).toMatchObject({ error: null, data: [{ entity_id: odrzucona }] });
    for (const miesiac of ['2026-10', '2026-11']) {
      const d = await czytaj(miesiac);
      expect(wyjatki(d).otwarte).toEqual([expect.objectContaining({ klucz, tytul: expect.stringContaining('Faktura cofnięta do szkicu') })]);
      expect(przeszkody(d, TERAZ)).toContain('1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.');
    }
    expect(await naLiscie('2026-09')).toEqual([]);

    const usunieta = await admin.from('invoices').delete().eq('id', odrzucona);
    expect(usunieta.error).toBeNull();
    expect(await naLiscie('2026-10')).toEqual([]);

    const wyslanaPonownie = await faktura({ ...pola, ksef_status: 'rejected' });
    await cofnij(wyslanaPonownie);
    expect(await naLiscie('2026-10')).toEqual([`nieprzyjeta:${wyslanaPonownie}:1500000`]);
    const przyjeta = await admin.from('invoices').update({ ksef_status: 'accepted', ksef_environment: 'test', ksef_number: '9480000096-20261012-000000000121-AB' }).eq('id', wyslanaPonownie);
    expect(przyjeta.error).toBeNull();
    expect(await naLiscie('2026-10')).toEqual([]);
    expect((await admin.from('invoices').select('ksef_status').eq('id', nigdyNiewyslany).single()).data).toEqual({ ksef_status: 'draft' });
  });

  it('przychód od stycznia: „brak” zdrowotnej do potwierdzenia, które działa w całym roku, ale nie u następnego biura (Z-121)', async () => {
    m.wyliczenie = wyliczenie();
    const powiaz = async (pola: Record<string, unknown>) => {
      const { error } = await admin.from('biuro_klienci').update(pola).eq('tenant_id', A1);
      if (error) throw new Error(error.message);
    };
    const zdrowotna = async (miesiac: string) => skladkiMiesiaca(await czytaj(miesiac)).find((p) => p.rodzaj === 'zdrowotna');
    const wyjatek = async (miesiac: string) => wyjatki(await czytaj(miesiac)).otwarte.find((w) => w.tytul === 'Przychód od stycznia');
    await powiaz({ created_at: '2027-01-04T10:00:00Z' });
    try {
      expect(await zdrowotna('2026-12')).toMatchObject({ stan: 'brak' });
      const { klucz } = (await wyjatek('2026-12'))!;
      const sesja = (await m.klient(A1)) as SupabaseClient;
      expect((await sesja.rpc('biuro_sprawdz_wyjatek', { p_tenant: A1, p_miesiac: '2026-12-01', p_klucz: klucz })).error).toBeNull();
      for (const miesiac of ['2026-12', '2026-11']) {
        expect(await zdrowotna(miesiac)).toMatchObject({ stan: 'kwota', kwotaGr: 49_835 });
        expect(await wyjatek(miesiac)).toBeUndefined();
      }

      await powiaz({ biuro_id: BIURO_B });
      m.osoba = 'pracownik-b';
      expect(await zdrowotna('2026-12')).toMatchObject({ stan: 'brak' });
      // Nowe biuro zapisuje w tym samym wierszu, więc od teraz stoi w nim jego identyfikator.
      const sesjaB = (await m.klient(A1)) as SupabaseClient;
      expect((await sesjaB.rpc('biuro_oznacz_dokumenty', { p_tenant: A1, p_miesiac: '2026-12-01', p_komplet: true })).error).toBeNull();
      const { data: wiersz } = await admin.from('biuro_miesiace').select('biuro_id, sprawdzone_wyjatki').eq('tenant_id', A1).eq('miesiac', '2026-12-01').single();
      expect(wiersz).toEqual({ biuro_id: BIURO_B, sprawdzone_wyjatki: [klucz] });
      expect(await zdrowotna('2026-12')).toMatchObject({ stan: 'brak' });
    } finally {
      await powiaz({ biuro_id: BIURO_A, created_at: POWIAZANA_O });
    }
  });

  it('zaliczka bez dnia wykonania: „brak” zdrowotnej, dopóki pracownik biura jej nie sprawdzi albo nie wpisze dnia przy fakturze (Z-125)', async () => {
    m.wyliczenie = wyliczenie();
    const stan = async (miesiac: string) => {
      const d = await czytaj(miesiac);
      return { zdrowotna: skladkiMiesiaca(d).find((p) => p.rodzaj === 'zdrowotna')?.stan, zaliczki: wyjatki(d).otwarte.filter((w) => w.klucz.startsWith('zaliczka:')) };
    };
    // Atrapa modułu ma 30 000 zł przychodu, więc z zamówieniem za 40 000 zł próg 60 000 zł byłby przekroczony.
    const zaliczka = (pola: Record<string, unknown> = {}) =>
      faktura({
        invoice_type: 'ZAL', invoice_kind: 'advance', issue_date: '2026-05-10', sale_date: '2026-05-10', net_total: 40_000, vat_total: 9_200, gross_total: 49_200, advance_amount: 49_200,
        seller_data: { nip: '9480000096' }, buyer_data: { nip: '1234567890', name: 'Kontrahent testowy' }, xml_storage_path: 'x.xml', fa3_data: { advanceEnvelope: { totalContractAmount: 49_200 } }, ...pola,
      });
    const nr = await zaliczka();
    await zaliczka({ ksef_environment: 'production' });
    const pazdziernik = await stan('2026-10');
    expect(pazdziernik).toMatchObject({ zdrowotna: 'brak', zaliczki: [{ link: `/invoices/${nr}` }] });

    const sesja = (await m.klient(A1)) as SupabaseClient;
    expect((await sesja.rpc('biuro_sprawdz_wyjatek', { p_tenant: A1, p_miesiac: '2026-10-01', p_klucz: pazdziernik.zaliczki[0]!.klucz })).error).toBeNull();
    expect(await stan('2026-10')).toEqual({ zdrowotna: 'kwota', zaliczki: [] });
    expect(await stan('2026-11')).toMatchObject({ zdrowotna: 'brak', zaliczki: [{ link: `/invoices/${nr}` }] });

    // Dzień z 00279 zapisuje i czyta pracownik biura jako księgowa firmy, nie klient serwisowy.
    expect(await sesja.rpc('zaliczki_wykonanie_zapisz', { p_firma: A1, p_zaliczki: [nr], p_dzien: '2026-05-20' })).toMatchObject({ error: null, data: { status: 'saved' } });
    expect(await stan('2026-11')).toEqual({ zdrowotna: 'kwota', zaliczki: [] });

    // Import zapisuje zaliczkę jako zwykłą fakturę z typem ZAL.
    const zImportu = await zaliczka({ origin: 'ksef_import', invoice_kind: 'regular', issue_date: '2025-12-15', sale_date: '2025-12-15', advance_amount: null, fa3_data: {} });
    expect(await stan('2026-11')).toMatchObject({ zdrowotna: 'brak', zaliczki: [{ link: `/invoices/${zImportu}` }] });
  });

  it('bez danych dostępowych do KSeF: u klienta biura pokazowego dokumenty są w porządku, u zwykłego nie, na tablicy i na stronie tak samo', async () => {
    await koszt({ is_reviewed: true });
    m.wyliczenie = wyliczenie();
    const dokumenty = async () => {
      const s = (await stanyBiura((await m.klient(A1)) as SupabaseClient, '2026-11', TERAZ)).stany[A1]!;
      return { tablica: s.etapy!.dokumenty, stan: s.stan, strona: wiersz(await czytaj(), 'dokumenty').stan };
    };
    const pokazowe = async (demo: boolean) => expect((await admin.from('biura').update({ demo }).eq('id', BIURO_A)).error).toBeNull();
    expect(await dokumenty()).toEqual({ tablica: 'otwarte', stan: 'do_decyzji', strona: 'uwaga' });
    await pokazowe(true);
    try {
      expect(await dokumenty()).toEqual({ tablica: 'zrobione', stan: 'gotowy', strona: 'ok' });
    } finally {
      await pokazowe(false);
    }
    // Klient ma już aktualne kwoty, więc brak KSeF niczego w tym miesiącu nie wstrzymuje (Z-177).
    await zapisz('biuro_miesiace', { biuro_id: BIURO_A, tenant_id: A1, miesiac: '2026-11-01', zatwierdzono_o: ODPOWIEDZ, kwoty_wyslano_o: ODPOWIEDZ });
    for (const [rodzaj, kwota_gr] of [['zus_spoleczne', 42_086], ['zdrowotna', 49_835]] as const) {
      await zapisz('biuro_kwoty', { biuro_id: BIURO_A, tenant_id: A1, miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr, termin: '2026-12-21', zatwierdzono_o: ODPOWIEDZ, wyslano_o: ODPOWIEDZ });
    }
    expect(await dokumenty()).toEqual({ tablica: 'zrobione', stan: 'zatwierdzony', strona: 'uwaga' });
    // Biuro samo cofa komplet: czyta to z dziennika firmy własną sesją, więc miesiąc znowu czeka na decyzję.
    const sesja = (await m.klient(A1)) as SupabaseClient;
    for (const p_komplet of [true, false]) expect((await sesja.rpc('biuro_oznacz_dokumenty', { p_tenant: A1, p_miesiac: '2026-11-01', p_komplet })).error).toBeNull();
    expect(await dokumenty()).toEqual({ tablica: 'otwarte', stan: 'do_decyzji', strona: 'uwaga' });
  });

  describe('odmowa na liście wielu firm (Z-117)', () => {
    /** Wiersz listy przeczytany, zanim pracownik stracił dostęp, albo podstawiony. */
    const wierszListy = (tenant_id: string): BiuroStanMiesiacaRow => ({
      tenant_id, nazwa: 'Klient', nip: '1234567890', rodzaj: 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0, najstarszy_miesiac_pytan: null,
      koszty_do_opisania: 0, dokumenty: 1, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: null, dokumenty_komplet_kto: null, sprawdzone_wyjatki: [],
      zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null,
    });
    /** Stany trzech firm i te, dla których w ogóle powstał klient bazy. */
    const odczyt = async (naglowek: string) => {
      const sesja = (await m.klient(naglowek)) as SupabaseClient;
      const [klient, otwarte] = [m.klient, [] as string[]];
      m.klient = (org) => (otwarte.push(org), klient(org));
      try {
        const stany = await czytajStanyKlientow(sesja, [A1, A2, B1].map(wierszListy), '2026-11', TERAZ);
        return { stany: [A1, A2, B1].map((f) => stany[f]!.stan), otwarte };
      } finally {
        m.klient = klient;
      }
    };

    beforeEach(async () => {
      m.wyliczenie = wyliczenie();
      await koszt({ is_reviewed: true });
    });

    it.each([['tej firmy', A1], ['firmy bez dostępu', A2], ['firmy innego biura', B1]])('bez membership i u klienta innego biura nic nie czyta, także z nagłówkiem %s', async (_opis, naglowek) => {
      expect(await odczyt(naglowek)).toEqual({ stany: ['gotowy', 'nieznany', 'nieznany'], otwarte: [A1] });
    });

    it('membership cofnięte po odczytaniu listy zamyka też tę firmę', async () => {
      const zmien = async (status: string) => expect((await admin.from('memberships').update({ status }).eq('organization_id', A1).eq('user_id', id.pracownik)).error).toBeNull();
      await zmien('suspended');
      try {
        expect(await odczyt(B1)).toEqual({ stany: ['nieznany', 'nieznany', 'nieznany'], otwarte: [] });
      } finally {
        await zmien('active');
      }
      // `beforeEach` pliku przed każdym testem przywraca osobę i czyści wszystkie wiersze firm (`wyczysc`).
      m.osoba = 'wlasciciel';
      expect((await odczyt(A1)).otwarte).toEqual([]);
    });
  });

  describe('zatwierdzenie miesiąca (Z-035)', () => {
    const NIE = { sprzedaz_albo_zawieszenie: 'nie', wyzsze_skladki: 'nie', wakacje_albo_zasilek: 'nie' } as const;
    const zatwierdz = async (skrot: string) => {
      const { zatwierdzMiesiacAction } = await import('@/app/actions/biuro-miesiac');
      return zatwierdzMiesiacAction({ tenantId: A1, miesiac: '2026-11', skrot, odpowiedzi: NIE });
    };
    const zmien = async (tabela: string, pola: Record<string, unknown>, kolumna: string, wartosc: string) => {
      const { error } = await admin.from(tabela).update(pola).eq(kolumna, wartosc);
      if (error) throw new Error(`${tabela}: ${error.message}`);
    };
    const kwotyWBazie = async () => {
      const { data, error } = await admin.from('biuro_kwoty').select('biuro_id, wersja, rodzaj, kwota_gr').eq('tenant_id', A1).order('wersja').order('rodzaj');
      if (error) throw new Error(error.message);
      return data;
    };
    const DWIE = [{ rodzaj: 'zdrowotna', kwota_gr: 49_835 }, { rodzaj: 'zus_spoleczne', kwota_gr: 42_086 }];
    const wersja = (numerWersji: number, biuro_id: string) => DWIE.map((k) => ({ biuro_id, wersja: numerWersji, ...k }));

    beforeEach(async () => {
      m.wyliczenie = wyliczenie();
      await koszt({ is_reviewed: true });
      await zapisz('biuro_miesiace', { biuro_id: BIURO_A, tenant_id: A1, miesiac: '2026-11-01', dokumenty_komplet_o: '2026-12-01T10:00:00Z' });
    });

    it('dwa kliknięcia naraz zapisują jedną wersję z dwiema kwotami, klient ich nie widzi, a dziennik wie, kto odpowiedział', async () => {
      const skrot = skrotMiesiaca(await czytaj())!;
      const od = new Date(Date.now() - 60_000).toISOString();
      expect(await Promise.all([zatwierdz(skrot), zatwierdz(skrot)])).toEqual([{ success: true }, { success: true }]);
      expect(await kwotyWBazie()).toEqual(wersja(1, BIURO_A));
      const { zatwierdzone } = await czytaj();
      expect(zatwierdzone.ok && zatwierdzone.dane).toMatchObject({ kto: 'pracownik', kwoty: [{ rodzaj: 'zus_spoleczne' }, { rodzaj: 'zdrowotna' }] });

      const wpisy = await admin.from('audit_logs').select('user_id, metadata').eq('tenant_id', A1).eq('action', 'biuro.approval_questions_answered').gte('created_at', od);
      // Dwa kliknięcia to dwie odpowiedzi w dzienniku, choć wersja kwot jest jedna.
      const odpowiedz = { user_id: id.pracownik, metadata: { miesiac: '2026-11-01', odpowiedzi: NIE } };
      expect(wpisy.data).toEqual([odpowiedz, odpowiedz]);

      m.osoba = 'wlasciciel';
      const klient = (await m.klient(A1)) as SupabaseClient;
      expect(await czytajZatwierdzoneKwoty(klient, A1, '2026-11')).toEqual({ ok: true, kwoty: [] });
      expect(await czytajWyslaneKwoty(klient, A1, '2026-11')).toEqual({ ok: true, kwoty: [] });
    });

    it.each(['wlasciciel', 'pracownik-b'])('%s (klient albo inne biuro z membership w firmie) dostaje odmowę', async (osoba) => {
      const skrot = skrotMiesiaca(await czytaj())!;
      m.osoba = osoba;
      expect(await zatwierdz(skrot)).toEqual({ success: false, error: 'Nie masz już dostępu do tej firmy. Odśwież stronę.' });
      // Wprost, z pominięciem akcji: granicę dostępu trzyma baza.
      const kwoty = DWIE.map((k) => ({ ...k, termin: '2026-12-21' }));
      const wprost = await ((await m.klient(A1)) as SupabaseClient).rpc('biuro_zatwierdz_miesiac', { p_tenant: A1, p_miesiac: '2026-11-01', p_kwoty: kwoty });
      expect(wprost.error?.code).toBe('42501');
      expect(await kwotyWBazie()).toEqual([]);
    });

    it('miesiąc zatwierdzony przez poprzednie biuro obecne zatwierdza jeszcze raz bez zmiany danych', async () => {
      const skrot = skrotMiesiaca(await czytaj())!;
      expect(await zatwierdz(skrot)).toEqual({ success: true });
      expect(powodPonowienia(await czytaj())).toBeNull();
      // Komplet dokumentów należy do firmy i miesiąca (00244), więc oznaczenie poprzedniego biura zostaje ważne.
      await zmien('biuro_klienci', { biuro_id: BIURO_B }, 'tenant_id', A1);
      try {
        m.osoba = 'pracownik-b';
        const d = await czytaj();
        expect(powodPonowienia(d)).toContain('poprzednie biuro');
        expect(skrotMiesiaca(d)).toBe(skrot);
        expect(await zatwierdz(skrot)).toEqual({ success: true });
        expect(await kwotyWBazie()).toEqual([...wersja(1, BIURO_A), ...wersja(2, BIURO_B)]);
        expect(powodPonowienia(await czytaj())).toBeNull();
      } finally {
        await zmien('biuro_klienci', { biuro_id: BIURO_A }, 'tenant_id', A1);
      }
    });

    it('skala z „brakiem” zdrowotnej: kwota z programu biura przechodzi od pola do klienta, a poprawka czeka na ponowne zatwierdzenie (Z-103)', async () => {
      m.wyliczenie = wyliczenie(SKLADKI, { miesiac: '2026-11', profil: { forma: 'skala' }, zdrowotna: null });
      const { wpiszKwoteBiuraAction, wycofajKwoteBiuraAction } = await import('@/app/actions/biuro-miesiac');
      const pole = { tenantId: A1, miesiac: '2026-11', rodzaj: 'zdrowotna' as const };
      const zatwierdzEkran = async () => zatwierdz(skrotMiesiaca(await czytaj())!);
      const brak = { success: false, error: 'Wpisz kwotę: składka zdrowotna.' };
      expect(await zatwierdzEkran()).toEqual(brak);
      expect(await wpiszKwoteBiuraAction({ ...pole, kwota: '1,00' })).toEqual({ success: true });
      expect(await wycofajKwoteBiuraAction(pole)).toEqual({ success: true });
      expect(await zatwierdzEkran()).toEqual(brak);

      expect(await wpiszKwoteBiuraAction({ ...pole, kwota: '858,94' })).toEqual({ success: true });
      const { kwotyBiura } = await czytaj();
      expect(kwotyBiura).toMatchObject({ ok: true, dane: [{ rodzaj: 'zdrowotna', kwotaGr: 85_894, kto: 'pracownik' }] });
      expect(await zatwierdzEkran()).toEqual({ success: true });
      const pracownik = (await m.klient(A1)) as SupabaseClient;
      const wyslij = () => wyslijKwotyKlientom(pracownik, [A1], '2026-11');
      const klientWidzi = async () => {
        m.osoba = 'wlasciciel';
        const wynik = await czytajWyslaneKwoty((await m.klient(A1)) as SupabaseClient, A1, '2026-11');
        m.osoba = 'pracownik';
        return wynik.ok && wynik.kwoty.map((k) => [k.rodzaj, k.kwota_gr, k.termin]);
      };
      expect(await klientWidzi()).toEqual([]);
      // Strona biura mówi to samo, co ma klient (Z-126).
      const stronaBiura = async () => {
        const { wyslane: w } = await czytaj();
        return w.ok && w.dane.map((k) => [k.rodzaj, k.kwota_gr, k.termin]);
      };
      expect(await stronaBiura()).toEqual([]);
      await wyslij();
      const wyslane = [['zus_spoleczne', 42_086, '2026-12-21'], ['zdrowotna', 85_894, '2026-12-21']];
      expect(await klientWidzi()).toEqual(wyslane);
      expect(await stronaBiura()).toEqual(wyslane);

      expect(await wpiszKwoteBiuraAction({ ...pole, kwota: '900' })).toEqual({ success: true });
      expect(powodPonowienia(await czytaj())).toContain('Dane się zmieniły');
      expect(await zatwierdzEkran()).toEqual({ success: true });
      expect(await klientWidzi()).toEqual(wyslane);
      expect(await stronaBiura()).toEqual(wyslane);
      await wyslij();
      expect(await klientWidzi()).toEqual([wyslane[0], ['zdrowotna', 90_000, '2026-12-21']]);
    });

    it('zapłata sprzed poprawki: biuro czyta tę samą kwotę i dzień co klient, a po cofnięciu zapłaty żadnej (Z-144)', async () => {
      const zdrowotnaMa = async (osoba: string) => {
        m.osoba = osoba;
        const wynik = await czytajWyslaneKwoty((await m.klient(A1)) as SupabaseClient, A1, '2026-11');
        m.osoba = 'pracownik';
        if (!wynik.ok) throw new Error(wynik.powod);
        return wynik.kwoty.find((k) => k.rodzaj === 'zdrowotna')!;
      };
      const oznacz = async (zaplacone: boolean) => {
        const { id: kwota } = await zdrowotnaMa('wlasciciel');
        m.osoba = 'wlasciciel';
        const wynik = await oznaczKwoteZaplacona((await m.klient(A1)) as SupabaseClient, kwota, zaplacone);
        m.osoba = 'pracownik';
        expect(wynik).toEqual({ ok: true });
      };
      /** Zatwierdza i wysyła miesiąc ze zdrowotną w podanej kwocie. */
      const wyslijZdrowotna = async (kwotaGr: number) => {
        m.wyliczenie = wyliczenie([SKLADKI[0], { ...SKLADKI[1], kwotaGr }]);
        expect(await zatwierdz(skrotMiesiaca(await czytaj())!)).toEqual({ success: true });
        await wyslijKwotyKlientom((await m.klient(A1)) as SupabaseClient, [A1], '2026-11');
      };
      const wczesniej = async () => (await czytaj()).wczesniejZaplacone;

      await wyslijZdrowotna(177_396);
      expect(await wczesniej()).toEqual({ ok: true, dane: [] });
      await oznacz(true);
      const { zaplacono_o } = await zdrowotnaMa('pracownik');
      await wyslijZdrowotna(192_676);
      expect(await wczesniej()).toEqual({ ok: true, dane: [{ rodzaj: 'zdrowotna', kwota_gr: 177_396, zaplacono_o }] });
      // Ta sama kwota wraca do klienta z oznaczeniem, klient je cofa, a potem dostaje znów inną.
      await wyslijZdrowotna(177_396);
      await oznacz(false);
      await wyslijZdrowotna(192_676);
      expect(await wczesniej()).toEqual({ ok: true, dane: [] });
    });

    it('wyłączony moduł: obie kwoty z programu biura przechodzą od pola do klienta, a włączenie i wyłączenie modułu ich nie rusza (Z-133)', async () => {
      const { wpiszKwoteBiuraAction, zatwierdzMiesiacAction } = await import('@/app/actions/biuro-miesiac');
      const wpisz = (rodzaj: 'zus_spoleczne' | 'zdrowotna', kwota: string) => wpiszKwoteBiuraAction({ tenantId: A1, miesiac: '2026-11', rodzaj, kwota });
      // Bez pytań o kwotę programu, więc i bez odpowiedzi.
      const zatwierdzEkran = async () => zatwierdzMiesiacAction({ tenantId: A1, miesiac: '2026-11', skrot: skrotMiesiaca(await czytaj())!, odpowiedzi: {} });
      const modul = (wlaczony: boolean) => zmien('tenant_feature_flags', { ksiegowosc_enabled: wlaczony }, 'tenant_id', A1);
      const wDzienniku = async (action: string) => {
        const { data, error } = await admin.from('audit_logs').select('user_id').eq('tenant_id', A1).eq('action', action).contains('metadata', { miesiac: '2026-11-01' });
        if (error) throw new Error(error.message);
        return data.filter((w) => w.user_id === id.pracownik).length;
      };
      const przed = [await wDzienniku('biuro.month_approved'), await wDzienniku('biuro.approval_questions_answered')] as const;
      await modul(false);
      try {
        expect(await wpisz('zus_spoleczne', '1 200,00')).toEqual({ success: true });
        expect(await zatwierdzEkran()).toEqual({ success: false, error: 'Wpisz kwotę: składka zdrowotna.' });
        expect(await wpisz('zdrowotna', '498,35')).toEqual({ success: true });
        expect(await zatwierdzEkran()).toEqual({ success: true });
        // Bez pytań nie ma wpisu o odpowiedziach, a kto zatwierdził, zapisuje sama baza.
        expect(await wDzienniku('biuro.month_approved')).toBe(przed[0] + 1);
        expect(await wDzienniku('biuro.approval_questions_answered')).toBe(przed[1]);

        await modul(true);
        const poWlaczeniu = await czytaj();
        expect(skladkiZBiurem(poWlaczeniu).map((s) => [s.program, s.doZatwierdzenia])).toMatchObject([
          [{ kwotaGr: 42_086 }, { kwotaGr: 120_000 }], [{ kwotaGr: 49_835 }, { kwotaGr: 49_835 }],
        ]);
        expect(powodPonowienia(poWlaczeniu)).toBeNull();
        // Przy włączonym module i obu kwotach biura też nie ma pytań, a zatwierdzenie zostawia wpis; wersja kwot zostaje jedna.
        expect(await zatwierdzEkran()).toEqual({ success: true });
        expect(await wDzienniku('biuro.month_approved')).toBe(przed[0] + 2);
        expect(await wDzienniku('biuro.approval_questions_answered')).toBe(przed[1]);
        expect((await kwotyWBazie()).map((k) => k.wersja)).toEqual([1, 1]);
        await modul(false);
        expect(powodPonowienia(await czytaj())).toBeNull();

        expect(await wyslijKwotyKlientom((await m.klient(A1)) as SupabaseClient, [A1], '2026-11')).toMatchObject({ ok: true });
        m.osoba = 'wlasciciel';
        const wynik = await czytajWyslaneKwoty((await m.klient(A1)) as SupabaseClient, A1, '2026-11');
        expect(wynik.ok && wynik.kwoty.map((k) => [k.rodzaj, k.kwota_gr, k.termin])).toEqual([['zus_spoleczne', 120_000, '2026-12-21'], ['zdrowotna', 49_835, '2026-12-21']]);
      } finally {
        await modul(true);
      }
    });

    describe('dokumenty z chwili zatwierdzenia (Z-149)', () => {
      const KWOTY = [{ rodzaj: 'zus_spoleczne', kwota_gr: 120_000, termin: '2026-12-21' }, { rodzaj: 'zdrowotna', kwota_gr: 49_835, termin: '2026-12-21' }];
      const wejscie = (p_dokumenty: unknown) => ({ p_tenant: A1, p_miesiac: '2026-11-01', p_kwoty: KWOTY, p_dokumenty });
      const jako = async (osoba: (typeof OSOBY)[number]) => {
        m.osoba = osoba;
        const klient = (await m.klient(A1)) as SupabaseClient;
        m.osoba = 'pracownik';
        return klient;
      };
      const miesiacWBazie = async () => {
        const { data, error } = await admin.from('biuro_miesiace').select('zatwierdzono_o, zatwierdzone_dokumenty').eq('tenant_id', A1).single();
        if (error) throw new Error(error.message);
        return data;
      };
      const zatwierdzEkran = async () => zatwierdz(skrotMiesiaca(await czytaj())!);
      const POWOD = 'Po zatwierdzeniu doszedł 1 koszt (599,92 zł). Sprawdź kwoty w swoim programie.';

      beforeEach(async () => {
        const { wpiszKwoteBiuraAction } = await import('@/app/actions/biuro-miesiac');
        for (const [rodzaj, kwota] of [['zus_spoleczne', '1200'], ['zdrowotna', '498,35']] as const) {
          expect(await wpiszKwoteBiuraAction({ tenantId: A1, miesiac: '2026-11', rodzaj, kwota })).toEqual({ success: true });
        }
      });

      it('koszt po zatwierdzeniu daje powód, a ponowne zatwierdzenie tych samych kwot go zamyka bez nowej wersji i zostawia wysłanie', async () => {
        await faktura();
        expect(await zatwierdzEkran()).toEqual({ success: true });
        const { zatwierdzone_dokumenty: lista } = await miesiacWBazie();
        expect(lista).toMatchObject({ koszty: [{ kwota_gr: 12_300, waluta: 'PLN' }], sprzedaz: [{ kwota_gr: 10_000 }] });
        expect(powodPonowienia(await czytaj())).toBeNull();
        const pracownik = await jako('pracownik');
        await wyslijKwotyKlientom(pracownik, [A1], '2026-11');
        const wyslano = async () => (await admin.from('biuro_kwoty').select('wersja, wyslano_o').eq('tenant_id', A1).order('rodzaj')).data;
        const przed = await wyslano();

        await koszt({ is_reviewed: true, gross_amount: 599.92 });
        expect(powodPonowienia(await czytaj())).toBe(POWOD);
        expect(await zatwierdzEkran()).toEqual({ success: true });
        expect(powodPonowienia(await czytaj())).toBeNull();
        expect(await wyslano()).toEqual(przed);
        expect(przed!.every((k) => k.wersja === 1 && k.wyslano_o !== null)).toBe(true);
      });

      it('lista z ekranu zapisuje się razem z kwotami, z czasem tego zatwierdzenia', async () => {
        const kosztId = await koszt({ is_reviewed: true, gross_amount: 599.92 });
        const fakturaId = await faktura();
        expect(await zatwierdzEkran()).toEqual({ success: true });
        const { zatwierdzone_dokumenty: lista, zatwierdzono_o } = await miesiacWBazie();
        expect(lista.koszty).toHaveLength(2);
        expect(lista.koszty).toContainEqual({ id: kosztId, kwota_gr: 59_992, waluta: 'PLN' });
        expect(lista.sprzedaz).toEqual([{ id: fakturaId, kwota_gr: 10_000 }]);
        expect(Date.parse(lista.zatwierdzono_o)).toBe(Date.parse(zatwierdzono_o));
      });

      it('zła lista cofa całe zatwierdzenie', async () => {
        const pracownik = await jako('pracownik');
        const zKosztem = (o: Record<string, unknown>) => ({ koszty: [{ id: randomUUID(), kwota_gr: 1, waluta: 'PLN', ...o }], sprzedaz: [] });
        const zle = [
          null, {}, [], { koszty: [] }, { koszty: {}, sprzedaz: [] }, { koszty: ['x'], sprzedaz: [] }, { koszty: [], sprzedaz: [{ id: randomUUID() }] },
          ...[{ id: 'x' }, { id: null }, { kwota_gr: '1' }, { kwota_gr: 12.5 }, { waluta: undefined }, { waluta: 1 }].map(zKosztem),
        ];
        for (const lista of zle) {
          expect((await pracownik.rpc('biuro_zatwierdz_miesiac_z_dokumentami', wejscie(lista))).error?.code, JSON.stringify(lista)).toBe('22023');
        }
        expect(await miesiacWBazie()).toEqual({ zatwierdzono_o: null, zatwierdzone_dokumenty: null });
        expect(await kwotyWBazie()).toEqual([]);
      });

      it('klient nie widzi listy w tabeli ani w dzienniku, a klient i obce biuro dostają odmowę zapisu', async () => {
        const od = new Date(Date.now() - 60_000).toISOString();
        const kosztId = await koszt({ is_reviewed: true, gross_amount: 599.92 });
        expect(await zatwierdzEkran()).toEqual({ success: true });
        expect(JSON.stringify((await miesiacWBazie()).zatwierdzone_dokumenty)).toContain(kosztId);
        for (const osoba of ['wlasciciel', 'pracownik-b'] as const) {
          const klient = await jako(osoba);
          expect(await klient.from('biuro_miesiace').select('zatwierdzone_dokumenty').eq('tenant_id', A1)).toMatchObject({ data: [], error: null });
          expect((await klient.rpc('biuro_zatwierdz_miesiac_z_dokumentami', wejscie({ koszty: [], sprzedaz: [] }))).error?.code).toBe('42501');
        }
        const dziennik = await (await jako('wlasciciel')).from('audit_logs').select('*').eq('tenant_id', A1).gte('created_at', od);
        expect(dziennik.data!.map((w) => w.action)).toContain('biuro.month_approved');
        expect(JSON.stringify(dziennik.data)).not.toMatch(new RegExp(`${kosztId}|59992|koszty`));
      });

      it('dotychczasowa funkcja dalej zatwierdza, a miesiąc bez listy albo ze starą listą pokazuje dokumenty utworzone po zatwierdzeniu', async () => {
        const dawna = async () => (await jako('pracownik')).rpc('biuro_zatwierdz_miesiac', { p_tenant: A1, p_miesiac: '2026-11-01', p_kwoty: KWOTY });
        expect((await dawna()).error).toBeNull();
        expect((await miesiacWBazie()).zatwierdzone_dokumenty).toBeNull();
        expect(powodPonowienia(await czytaj())).toBeNull();
        await koszt({ is_reviewed: true, gross_amount: 599.92 });
        expect(powodPonowienia(await czytaj())).toBe(POWOD);

        expect(await zatwierdzEkran()).toEqual({ success: true });
        await koszt({ is_reviewed: true, gross_amount: 20 });
        expect((await dawna()).error).toBeNull();
        expect((await miesiacWBazie()).zatwierdzone_dokumenty).not.toBeNull();
        expect(powodPonowienia(await czytaj())).toBeNull();
      });

      it('po zmianie biura w jedynym wierszu miesiąca jest lista nowego biura, a poprzednie go już nie widzi', async () => {
        const dawny = await koszt({ is_reviewed: true, gross_amount: 599.92 });
        expect(await zatwierdzEkran()).toEqual({ success: true });
        await zmien('biuro_klienci', { biuro_id: BIURO_B }, 'tenant_id', A1);
        try {
          const nowa = { koszty: [{ id: randomUUID(), kwota_gr: 1, waluta: 'PLN' }], sprzedaz: [] };
          expect((await (await jako('pracownik-b')).rpc('biuro_zatwierdz_miesiac_z_dokumentami', wejscie(nowa))).error).toBeNull();
          const wiersze = await admin.from('biuro_miesiace').select('biuro_id, zatwierdzone_dokumenty').eq('tenant_id', A1);
          expect(wiersze.data).toEqual([{ biuro_id: BIURO_B, zatwierdzone_dokumenty: { ...nowa, zatwierdzono_o: expect.any(String) } }]);
          expect(JSON.stringify(wiersze.data)).not.toContain(dawny);
          expect((await (await jako('pracownik')).from('biuro_miesiace').select('id').eq('tenant_id', A1)).data).toEqual([]);
        } finally {
          await zmien('biuro_klienci', { biuro_id: BIURO_A }, 'tenant_id', A1);
        }
      });

      it('dotychczasowa funkcja dalej zatwierdza i nie rusza listy, więc czas w liście jest wtedy inny niż w wierszu', async () => {
        const dawna = async () => (await jako('pracownik')).rpc('biuro_zatwierdz_miesiac', { p_tenant: A1, p_miesiac: '2026-11-01', p_kwoty: KWOTY });
        expect((await dawna()).error).toBeNull();
        expect((await miesiacWBazie()).zatwierdzone_dokumenty).toBeNull();
        expect(await zatwierdzEkran()).toEqual({ success: true });
        const { zatwierdzone_dokumenty: lista } = await miesiacWBazie();
        expect((await dawna()).error).toBeNull();
        const po = await miesiacWBazie();
        expect(po.zatwierdzone_dokumenty).toEqual(lista);
        expect(Date.parse(po.zatwierdzono_o)).toBeGreaterThan(Date.parse(lista.zatwierdzono_o));
      });
    });

    it('bez danych dostępowych do KSeF i bez kompletu: klient biura pokazowego zatwierdza się, zwykły czeka', async () => {
      await zmien('biuro_miesiace', { dokumenty_komplet_o: null }, 'tenant_id', A1);
      const skrot = skrotMiesiaca(await czytaj())!;
      expect(await zatwierdz(skrot)).toEqual({ success: false, error: expect.stringContaining('Firma nie jest połączona z KSeF') });
      await zmien('biura', { demo: true }, 'id', BIURO_A);
      try {
        expect(await zatwierdz(skrot)).toEqual({ success: true });
      } finally {
        await zmien('biura', { demo: false }, 'id', BIURO_A);
      }
    });
  });
});
