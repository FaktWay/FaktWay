import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-007 na prawdziwej bazie: lista pytań w aplikacji klienta czytana tokenem telefonu
 * i licznik tych samych pytań, który widzi biuro (`biuro_stan_miesiaca`, 00254).
 * Atrapa: tylko flaga, żeby nie przestawiać jej we wspólnej bazie.
 */

vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: async () => true,
}));

const m = vi.hoisted(() => ({ admin: null as unknown, biuro: null as unknown as (org: string) => Promise<unknown> }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }));
// Sesja pracownika biura, którą „Miesiąc klienta” czyta firmę (Z-152).
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: (org: string) => m.biuro(org) }));

import type { KlientAdmina } from '@/lib/admin/biura';
import { odepnijFirme, podepnijFirme } from '@/lib/admin/biuro-firmy';
import { przelaczPytania } from '@/lib/admin/biuro-pytania';
import type { MobileCaller } from '@/lib/api/mobile/auth';
import { createMobileDbClient } from '@/lib/api/mobile/db';
import type { PytaniaOdpowiedz } from '@/lib/api/mobile/kontrakt-pytania';
import { czytajPytania, officeQuestionsForMobile } from '@/lib/api/mobile/pytania';
import { czytajDaneKlientow, czytajMiesiacKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { czytajOdpowiedziKlienta } from '@/lib/biuro/odpowiedzi';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { buildMissingDocsProposal } from '@/lib/flo/functions/expense-missing';
import { buildExpenseReviewProposal, buildOcrFailedProposal } from '@/lib/flo/functions/expense-review';
import { buildRuleProposal } from '@/lib/flo/functions/expense-rules';
import { NIE_WIEM, otwartePytania } from '@/lib/flo/functions/pytanie-klienta';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const BEZ_SESJI = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, BEZ_SESJI)
  : (null as unknown as SupabaseClient);
m.admin = admin;

const uuid = (n: number) => `00700700-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BIURO = uuid(901);
const DRUGIE_BIURO = uuid(902);
/** Obie firmy należą do tego samego klienta i tego samego biura. */
const FIRMA = uuid(1);
const DRUGA = uuid(2);
const FIRMY = [FIRMA, DRUGA];
const MIESIAC = '2026-11';
const PASS = 'RlsMobilePytania2026Aa!';
const OSOBY = ['klient', 'pracownik', 'obcy'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const email = (o: Osoba) => `rls-mobile-pytania-${o}@ksef-saas.test`;

async function userId(osoba: Osoba): Promise<string> {
  const { data, error } = await admin.auth.admin.createUser({ email: email(osoba), password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

/** Zostawione przez przerwany przebieg konta przeszkodziłyby w założeniu nowych. */
async function usunKonta() {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    for (const u of data.users) if (OSOBY.some((o) => email(o) === u.email)) await admin.auth.admin.deleteUser(u.id);
    if (data.users.length < 1000) return;
  }
}

async function zapisz(tabela: string, wiersze: Record<string, unknown>[]) {
  const { error } = await admin.from(tabela).insert(wiersze);
  if (error) throw new Error(`${tabela}: ${error.message}`);
}

async function wyczysc() {
  for (const tabela of ['flo_proposals', 'flo_kind_flags', 'expenses']) {
    const { error } = await admin.from(tabela).delete().in('tenant_id', FIRMY);
    if (error) throw new Error(`${tabela}: ${error.message}`);
  }
}

async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO, DRUGIE_BIURO]);
  await wyczysc();
  await admin.from('memberships').delete().in('organization_id', FIRMY);
  await usunKonta();
}

async function baza(osoba: Osoba, org: string): Promise<SupabaseClient> {
  const c = createClient(environment!.url, environment!.anonKey, BEZ_SESJI);
  const { data, error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error || !data.session) throw error ?? new Error('signIn');
  return createMobileDbClient(data.session.access_token, { activeOrg: org, target: { url: environment!.url, anonKey: environment!.anonKey } });
}

async function lista(osoba: Osoba, org: string, role = 'owner'): Promise<PytaniaOdpowiedz> {
  const caller = { db: await baza(osoba, org), headers: {}, user: { id: id[osoba] }, org: { tenantId: org, role } } as unknown as MobileCaller;
  return (await (await officeQuestionsForMobile(caller)).json()) as PytaniaOdpowiedz;
}

let licznik = 100;
async function koszt(tenant: string, pola: Record<string, unknown> = {}): Promise<string> {
  const nowy = uuid(++licznik);
  await zapisz('expenses', [{
    id: nowy, tenant_id: tenant, created_by: id.klient, source: 'ocr_photo', seller_name: 'Stacja Testowa', issue_date: `${MIESIAC}-10`,
    net_amount: 100, vat_amount: 23, gross_amount: 123, is_reviewed: false, ...pola,
  }]);
  return nowy;
}

/** Terminy na sztywno: rok 2099 albo 2020, więc wynik nie zależy od zegara. */
async function karta(tenant: string, k: { kind: string; payload?: Record<string, unknown> }, pola: Record<string, unknown> = {}): Promise<string> {
  const nowy = uuid(++licznik);
  await zapisz('flo_proposals', [{
    id: nowy, tenant_id: tenant, kind: k.kind, topic_key: `test:${nowy}`, title: 'Karta', body: 'Treść', fingerprint: 'x', payload: k.payload ?? {},
    expires_at: '2099-01-01T00:00:00Z', created_at: `${MIESIAC}-20T10:00:00Z`, ...pola,
  }]);
  return nowy;
}

const przeglad = (tenantId: string, expenseId: string) =>
  buildExpenseReviewProposal({
    tenantId, expenseId, history: { count: 0, medianGross: 0 }, applied: { kpirColumn: 'other_expenses', categoryLabel: 'Paliwo' },
    facts: { sellerName: 'Stacja Testowa', sellerNip: null, netAmount: 100, vatAmount: 23, grossAmount: 123, issueDate: `${MIESIAC}-10`, confidence: 0.5, categoryLabel: 'Paliwo' },
  });
const wybor = { kwotaGr: 230_000, waluta: 'PLN', kontrahent: null, data: `${MIESIAC}-28`, odpowiedzi: [{ id: 'a', label: 'Tak' }, NIE_WIEM] };
const przelew = { kind: 'payment.unknown', payload: { ...wybor, month: MIESIAC } };

/** Po jednej karcie każdego rodzaju pytania w miesiącu `MIESIAC`. */
async function piecPytan(tenant: string): Promise<string[]> {
  return [
    await karta(tenant, przeglad(tenant, await koszt(tenant))),
    await karta(tenant, buildRuleProposal({ tenantId: tenant, sellerName: 'Hosting', sellerNip: null, categoryLabel: 'Oprogramowanie', kpirColumn: 'other_expenses', amounts: [100, 120] })!),
    await karta(tenant, buildMissingDocsProposal({ tenantId: tenant, month: MIESIAC, missing: [{ sellerName: 'Prąd', month: MIESIAC, typical: { amount: 180.5, currency: 'PLN' } }] })!),
    await karta(tenant, przelew),
    await karta(tenant, { kind: 'expense.vehicle', payload: { ...wybor, expenseId: await koszt(tenant) } }),
  ];
}

/** Karty, które wyglądają podobnie, a pytaniem do klienta nie są. */
async function niePytania(tenant: string) {
  const zKsef = await koszt(tenant, { source: 'ksef_inbox' });
  const kopia = await koszt(tenant);
  await zapisz('expense_ksef_copies', [{ tenant_id: tenant, ksef_expense_id: zKsef, copy_expense_id: kopia, status: 'linked', copy_was_deductible: true }]);
  await karta(tenant, przeglad(tenant, zKsef));
  await karta(tenant, przeglad(tenant, kopia));
  await karta(tenant, przeglad(tenant, uuid(999)));
  await karta(tenant, buildOcrFailedProposal(tenant, uuid(998)));
  await karta(tenant, { kind: 'payment.chase' });
  await karta(tenant, przelew, { status: 'done' });
  await karta(tenant, przelew, { expires_at: '2020-01-01T00:00:00Z' });
}

async function licznikBiura(tenant: string): Promise<number> {
  const { data, error } = await (await baza('pracownik', tenant)).rpc('biuro_stan_miesiaca', { p_miesiac: `${MIESIAC}-01`, p_ksef_environment: 'test' });
  if (error) throw error;
  return (data as { tenant_id: string; pytania_otwarte: number }[]).find((w) => w.tenant_id === tenant)!.pytania_otwarte;
}

describe.skipIf(!hasDatabase)('Z-007: pytania od biura w aplikacji na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    await sprzatnij();
    for (const o of OSOBY) id[o] = await userId(o);
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    const firmy = await admin.from('tenants').upsert(FIRMY.map((f, i) => ({ id: f, nip: '1234567890', name: `Pytania ${i + 1}` })));
    if (firmy.error) throw firmy.error;
    await zapisz('memberships', FIRMY.flatMap((f) => [
      { organization_id: f, user_id: id.klient, role: 'owner', status: 'active' },
      { organization_id: f, user_id: id.pracownik, role: 'accountant', status: 'active' },
    ]));
    await zapisz('biura', [{ id: BIURO, nazwa: 'Biuro testowe pytań' }]);
    await zapisz('biuro_pracownicy', [{ biuro_id: BIURO, user_id: id.pracownik, rola: 'pracownik' }]);
    await zapisz('biuro_klienci', FIRMY.map((f) => ({ biuro_id: BIURO, tenant_id: f, rodzaj: 'dzialalnosc' })));
  }, 60_000);

  beforeEach(wyczysc);
  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  }, 60_000);

  it('klient widzi tyle samo pytań, ile liczy jego biuro w tym miesiącu', async () => {
    const pytania = await piecPytan(FIRMA);
    // Auto bez kosztu (usunięty): biuro i klient liczą je tak samo.
    pytania.push(await karta(FIRMA, { kind: 'expense.vehicle', payload: { ...wybor, expenseId: uuid(997) } }));
    await niePytania(FIRMA);
    await karta(DRUGA, przelew);

    const o = await lista('klient', FIRMA);
    expect(o.pytania.map((p) => p.id).sort()).toEqual([...pytania].sort());
    expect(o.pytania).toHaveLength(await licznikBiura(FIRMA));
  });

  it('czytelne zdjęcie nie jest pytaniem: aplikacja, powiadomienie, strona klienta i „Dziś” liczą to samo (Z-162)', async () => {
    m.biuro = (org) => baza('pracownik', org);
    const zdjecie = async (uwagi: string[] | null, pola: Record<string, unknown> = {}) => {
      const kosztId = await koszt(FIRMA, {
        kpir_column: 'col_13', category_label: 'Paliwo', categorization_method: 'ml_heuristic', categorization_confidence: 0.6,
        ocr_extracted_data: { currency: 'PLN', ...(uwagi ? { uwagi_odczytu: uwagi } : {}) }, ...pola,
      });
      return { kosztId, kartaId: await karta(FIRMA, { kind: 'expense.review', payload: { expenseId: kosztId, ...(uwagi ? { issues: uwagi } : {}) } }) };
    };
    const pytania: string[] = [];
    for (const uwaga of ['eu_vehicle', 'missing_rate', 'low_confidence', 'missing_field', 'unusual_date', 'arithmetic', 'magnitude', 'unknown_seller', 'sensitive_category']) {
      pytania.push((await zdjecie([uwaga])).kartaId);
    }
    pytania.push((await zdjecie(null)).kartaId);
    const bezUwag = await zdjecie([]);
    const bezKategorii = await zdjecie([], { category_label: null });
    // Pewność z NUMERIC wraca z PostgREST jako liczba albo napis: podpis kategorii domyślnej ma działać z obiema.
    const domyslna = await zdjecie([], { category_label: 'Pozostałe wydatki', categorization_method: 'manual', categorization_confidence: 0.3 });

    const klient = (await lista('klient', FIRMA)).pytania.map((p) => p.id).sort();
    expect(klient).toEqual([...pytania].sort());
    expect((await otwartePytania(FIRMA, new Date())).map((k) => k.id).sort()).toEqual(klient);
    const odpowiedzi = await czytajOdpowiedziKlienta(FIRMA, MIESIAC);
    expect(odpowiedzi.ok && odpowiedzi.dane.czekaja.map((p) => p.id).sort()).toEqual(klient);
    const miesiac = await czytajMiesiacKlienta(FIRMA, MIESIAC);
    if (!miesiac.ok || !miesiac.dane.pytania.ok || !miesiac.dane.koszty.ok) throw new Error('odczyt miesiąca');
    expect(miesiac.dane.pytania.dane.map((p) => p.id).sort()).toEqual(klient);
    expect(miesiac.dane.koszty.dane.miesiac.flatMap((k) => (k.bezUwag ? [k.id] : []))).toEqual([bezUwag.kosztId]);
    expect(wyjatki(miesiac.dane).otwarte.flatMap((w) => (w.klucz.startsWith('koszt:') ? [w.link] : [])).sort()).toEqual([bezKategorii, domyslna].map((z) => `/expenses/${z.kosztId}`).sort());

    // „Dziś” za grudzień: te same pytania, a z kart bez uwag tylko koszty bez kategorii, z kluczem pozycji z listopada.
    const pracownik = await baza('pracownik', FIRMA);
    const wiersz = { tenant_id: FIRMA, nazwa: 'Pytania 1', ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null } as BiuroStanMiesiacaRow;
    const [grudzien] = await czytajDaneKlientow(pracownik, [wiersz], '2026-12', new Date());
    const klucze = wyjatki(miesiac.dane).otwarte.flatMap((w) => (w.klucz.startsWith('koszt:') ? [w.klucz] : [])).sort();
    expect(klucze).toHaveLength(2);
    expect(grudzien!.starsze.niepelne).toBe(false);
    expect(grudzien!.starsze.sprawy.every((s) => s.miesiac === MIESIAC)).toBe(true);
    expect(grudzien!.starsze.sprawy.filter((s) => s.klucz === null)).toHaveLength(pytania.length);
    expect(grudzien!.starsze.sprawy.flatMap((s) => s.klucz ?? []).sort()).toEqual(klucze);
  });

  it('zgoda, której wykonanie się nie udało (Z-124): token telefonu czyta ją z bazy i oddaje tylko odpowiedź, którą domknie', async () => {
    const chwila = `${MIESIAC}-21T10:00:00Z`;
    const regula = buildRuleProposal({ tenantId: FIRMA, sellerName: 'Hosting', sellerNip: null, categoryLabel: 'Oprogramowanie', kpirColumn: 'other_expenses', amounts: [100, 120] })!;
    const przerwana = async (value: string | null) => {
      const proposal_id = await karta(FIRMA, regula, { status: 'approved', approved_at: chwila });
      await zapisz('flo_approvals', [{ proposal_id, tenant_id: FIRMA, user_id: id.klient, snapshot: { input: value && { value } }, consumed_at: chwila, expires_at: chwila }]);
      return proposal_id;
    };
    const zTelefonu = await przerwana('zawsze_tak');
    // Dawna zgoda ze strony, bez wartości: telefon jej nie domyka, więc wiersz zgody naprawdę został odczytany.
    await przerwana(null);
    // Niezużyta zgoda innej osoby z tej firmy: polityka z 00061 pokazuje ją telefonowi, więc karta też nie wraca.
    await zapisz('flo_approvals', [{ proposal_id: await przerwana('zawsze_tak'), tenant_id: FIRMA, user_id: id.pracownik, snapshot: { input: null }, consumed_at: null, expires_at: chwila }]);
    const { pytania } = await lista('klient', FIRMA);
    expect(pytania.map((p) => [p.id, p.odpowiedzi.map((o) => o.id)])).toEqual([[zTelefonu, ['zawsze_tak']]]);
    // Powiadomienie liczy te same karty. Licznik biura w bazie (`pytania_otwarte`, 00254) zna tylko `open`, ale od Z-117 nie czyta go żaden ekran.
    expect((await otwartePytania(FIRMA, new Date())).map((k) => k.id)).toEqual([zTelefonu]);
  });

  it('firma, której biuro nie prowadzi (Z-134): lista wyłączona i pusta, choć karty są', async () => {
    await karta(FIRMA, przeglad(FIRMA, await koszt(FIRMA)));
    await karta(DRUGA, przelew);
    const { error } = await admin.from('biuro_klienci').delete().eq('tenant_id', FIRMA);
    if (error) throw error;
    try {
      expect(await lista('klient', FIRMA)).toEqual({ wlaczone: false, mozeOdpowiadac: false, pytania: [] });
      expect(await lista('klient', DRUGA)).toMatchObject({ wlaczone: true, pytania: [{ rodzaj: 'payment.unknown' }] });
    } finally {
      await zapisz('biuro_klienci', [{ biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }]);
    }
    expect((await lista('klient', FIRMA)).pytania).toHaveLength(1);
  });

  it('lista jest tylko o firmie z nagłówka, a konto spoza firmy nie dostaje niczego', async () => {
    const wPierwszej = await karta(FIRMA, przelew);
    const wDrugiej = await karta(DRUGA, przelew);
    expect((await lista('klient', FIRMA)).pytania.map((p) => p.id)).toEqual([wPierwszej]);
    expect((await lista('klient', DRUGA)).pytania.map((p) => p.id)).toEqual([wDrugiej]);
    expect((await lista('obcy', FIRMA)).pytania).toEqual([]);
    // Trasa odmawia obcemu już przy odczycie biura, więc RLS samych kart sprawdza odczyt wprost.
    const wprost = async (osoba: Osoba) => czytajPytania({ db: await baza(osoba, FIRMA) } as unknown as MobileCaller, FIRMA, new Date());
    expect(await wprost('obcy')).toEqual([]);
    expect(await wprost('klient')).toHaveLength(1);
  });

  it('pracownik biura jest właścicielem firmy, a klient administratorem: pracownik tylko widzi pytania; bez klienta odpowiada on (Z-161)', async () => {
    await karta(FIRMA, przelew);
    const ustaw = async (osoba: Osoba, pola: { role?: string; status?: string }) => {
      const { error } = await admin.from('memberships').update(pola).eq('organization_id', FIRMA).eq('user_id', id[osoba]);
      if (error) throw error;
    };
    try {
      await ustaw('pracownik', { role: 'owner' });
      await ustaw('klient', { role: 'admin' });
      expect(await lista('pracownik', FIRMA)).toMatchObject({ mozeOdpowiadac: false, pytania: [{ rodzaj: 'payment.unknown' }] });
      expect(await lista('klient', FIRMA, 'admin')).toMatchObject({ mozeOdpowiadac: true, pytania: [{ rodzaj: 'payment.unknown' }] });
      await ustaw('klient', { status: 'suspended' });
      expect((await lista('pracownik', FIRMA)).mozeOdpowiadac).toBe(true);
      await ustaw('klient', { status: 'active', role: 'member' });
      expect((await lista('pracownik', FIRMA)).mozeOdpowiadac).toBe(true);
    } finally {
      await ustaw('klient', { status: 'active', role: 'owner' });
      await ustaw('pracownik', { role: 'accountant' });
    }
  }, 30_000);

  describe('Z-152: wyłączenie pytań i odpięcie firmy zamykają pytania, które już czekają', () => {
    const operator = admin as unknown as KlientAdmina;
    const POWOD = 'Klient prosił o przerwę';

    beforeAll(async () => {
      // Pracownik drugiego biura, którego klient zaprosił do obu firm.
      await zapisz('memberships', FIRMY.map((f) => ({ organization_id: f, user_id: id.obcy, role: 'accountant', status: 'active' })));
      await zapisz('biura', [{ id: DRUGIE_BIURO, nazwa: 'Drugie biuro testowe' }]);
      await zapisz('biuro_pracownicy', [{ biuro_id: DRUGIE_BIURO, user_id: id.obcy, rola: 'pracownik' }]);
    }, 60_000);

    beforeEach(async () => {
      const { error } = await admin.from('biuro_klienci').delete().in('tenant_id', FIRMY);
      if (error) throw error;
      await zapisz('biuro_klienci', FIRMY.map((f) => ({ biuro_id: BIURO, tenant_id: f, rodzaj: 'dzialalnosc' })));
      for (const f of FIRMY) expect(await przelaczPytania(operator, BIURO, f, true, 'Klient ma aplikację')).toMatchObject({ ok: true });
    });

    async function miesiacKlienta(osoba: Osoba, tenant: string) {
      m.biuro = (org) => baza(osoba, org);
      const wynik = await czytajMiesiacKlienta(tenant, MIESIAC);
      if (!wynik.ok || !wynik.dane.pytania.ok || !wynik.dane.nieWiem.ok) throw new Error('Miesiąc klienta się nie odczytał');
      return {
        czekaja: wynik.dane.pytania.dane.map((p) => p.id),
        bezOdpowiedzi: wynik.dane.nieWiem.dane.map((n) => n.kartaId),
        doObejrzenia: wyjatki(wynik.dane).otwarte.map((w) => `${w.klucz} ${w.powod}`).join(' '),
      };
    }
    async function karty(tenant: string): Promise<Map<string, Record<string, unknown>>> {
      const { data, error } = await admin.from('flo_proposals').select('*').eq('tenant_id', tenant);
      if (error) throw error;
      return new Map(data.map((k) => [k.id as string, k]));
    }
    const rodzaje = async (tenant: string) => {
      const { data, error } = await admin.from('flo_kind_flags').select('kind, enabled').eq('tenant_id', tenant);
      if (error) throw error;
      return data.map((w) => w.enabled as boolean);
    };

    /** Karty, których zamknięcie pytań nie może ruszyć: udzielone odpowiedzi, odpowiedź w trakcie zapisu, inny rodzaj, wygasłe wcześniej. */
    async function nietykalne(tenant: string) {
      const chwila = `${MIESIAC}-21T10:00:00Z`;
      await karta(tenant, przelew, { status: 'done', approved_at: chwila, approved_by: id.klient, executed_at: chwila });
      await karta(tenant, przelew, { status: 'dismissed', dismissed_reason: 'not_now' });
      await karta(tenant, przelew, { status: 'executing', approved_at: chwila });
      await karta(tenant, { kind: 'payment.chase' });
      return karty(tenant);
    }

    it('wyłączenie: klient nie ma pytań, biuro nie czeka, a koszt stoi na „Do obejrzenia”', async () => {
      const idKosztu = await koszt(FIRMA);
      const oPrzelew = await karta(FIRMA, przelew);
      const oKoszt = await karta(FIRMA, przeglad(FIRMA, idKosztu));
      expect((await lista('klient', FIRMA)).pytania).toHaveLength(2);
      const przed = await miesiacKlienta('pracownik', FIRMA);
      expect([...przed.czekaja].sort()).toEqual([oPrzelew, oKoszt].sort());
      expect(przed.doObejrzenia).not.toContain(idKosztu);

      const wynik = await przelaczPytania(operator, BIURO, FIRMA, false, POWOD);

      expect(await lista('klient', FIRMA)).toMatchObject({ wlaczone: true, pytania: [] });
      const po = await miesiacKlienta('pracownik', FIRMA);
      expect(po.czekaja).toEqual([]);
      expect(po.doObejrzenia).toContain(idKosztu);
      // Przelew nie znika biuru z oczu: powód nie jest `stale`.
      expect(po.bezOdpowiedzi).toEqual([oPrzelew]);
      expect(po.doObejrzenia).toContain('bo pytania do klienta zostały wyłączone');
      expect(po.doObejrzenia).not.toContain('w terminie');
      expect(wynik).toMatchObject({ ok: true, slad: { dane: { zamkniete_pytania: 2 } } });
    });

    it('wyłączenie gasi też zgodę, której wykonanie się nie udało, a cudzych pytań, udzielonych odpowiedzi i innych kart nie rusza', async () => {
      const reszta = await nietykalne(FIRMA);
      const otwarta = await karta(FIRMA, przelew);
      const zatwierdzona = await karta(FIRMA, { kind: 'expense.rule' }, { status: 'approved', approved_at: `${MIESIAC}-21T10:00:00Z` });
      await karta(DRUGA, przelew);
      const wDrugiej = await karty(DRUGA);

      expect(await przelaczPytania(operator, BIURO, FIRMA, false, POWOD)).toMatchObject({ ok: true, slad: { dane: { zamkniete_pytania: 2 } } });

      const zgaszone = await karty(FIRMA);
      for (const k of [otwarta, zatwierdzona]) expect(zgaszone.get(k)).toMatchObject({ status: 'expired', dismissed_reason: 'questions_off' });
      for (const [k, wiersz] of reszta) expect(zgaszone.get(k)).toEqual(wiersz);
      expect(await karty(DRUGA)).toEqual(wDrugiej);
      expect((await lista('klient', DRUGA)).pytania).toHaveLength(1);
      expect(await rodzaje(DRUGA)).toEqual([true, true, true, true, true]);

      // Ponowne włączenie niczego nie otwiera.
      expect(await przelaczPytania(operator, BIURO, FIRMA, true, 'Klient wrócił')).toMatchObject({ ok: true });
      expect(await karty(FIRMA)).toEqual(zgaszone);
      expect((await lista('klient', FIRMA)).pytania).toEqual([]);
    });

    it('odpięcie: następne biuro nie widzi pytań poprzedniego, a cudze pytania i udzielone odpowiedzi zostają', async () => {
      const reszta = await nietykalne(FIRMA);
      const odlozona = [...reszta.values()].find((k) => k.status === 'dismissed')!.id;
      // Zapis przerwany w listopadzie: bez zamknięcia `flo.tick` oddałby kartę klientowi już u następnego biura.
      const przerwana = [...reszta.values()].find((k) => k.status === 'executing')!.id as string;
      reszta.delete(przerwana);
      const otwarte = [przerwana, await karta(FIRMA, przelew), await karta(FIRMA, przeglad(FIRMA, await koszt(FIRMA)))];
      await karta(DRUGA, przelew);
      const wDrugiej = await karty(DRUGA);

      expect(await odepnijFirme(operator, BIURO, FIRMA)).toMatchObject({ ok: true, slad: { dane: { zamkniete_pytania: otwarte.length } } });

      const po = await karty(FIRMA);
      for (const k of otwarte) expect(po.get(k)).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
      for (const [k, wiersz] of reszta) expect(po.get(k)).toEqual(wiersz);
      expect(await karty(DRUGA)).toEqual(wDrugiej);
      expect(await rodzaje(FIRMA)).toEqual([false, false, false, false, false]);
      expect(await rodzaje(DRUGA)).toEqual([true, true, true, true, true]);

      expect(await podepnijFirme(operator, DRUGIE_BIURO, FIRMA, 'dzialalnosc')).toMatchObject({ ok: true });
      expect(await lista('klient', FIRMA)).toMatchObject({ wlaczone: true, pytania: [] });
      const drugie = await miesiacKlienta('obcy', FIRMA);
      expect(drugie.czekaja).toEqual([]);
      // Cała lista: zostaje tylko „Nie teraz”, bo to decyzja klienta, a nie pytanie bez odpowiedzi.
      expect(drugie.bezOdpowiedzi).toEqual([odlozona]);
    });

    it('odpięcie firmy bez wpisów o rodzajach czeka na zapis odpowiedzi klienta, a potem jej nie rusza i wpisów nie dodaje', async () => {
      await admin.from('flo_kind_flags').delete().eq('tenant_id', FIRMA);
      const chwila = new Date().toISOString();
      const zapisywana = await karta(FIRMA, przelew, { status: 'executing', approved_at: chwila });
      expect(await odepnijFirme(operator, BIURO, FIRMA)).toMatchObject({ ok: false, error: expect.stringContaining('dalej podpięta') });
      expect((await karty(FIRMA)).get(zapisywana)).toMatchObject({ status: 'executing' });
      await admin.from('flo_proposals').update({ status: 'done', executed_at: chwila }).eq('id', zapisywana);
      expect(await odepnijFirme(operator, BIURO, FIRMA)).toMatchObject({ ok: true });
      expect((await karty(FIRMA)).get(zapisywana)).toMatchObject({ status: 'done', dismissed_reason: null });
      expect(await rodzaje(FIRMA)).toEqual([]);
    });
  });
});
