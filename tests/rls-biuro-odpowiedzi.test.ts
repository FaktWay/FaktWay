import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-034 na prawdziwej bazie: pytania i odpowiedzi klienta czytane sesją pracownika biura.
 * A1 i A2 to klienci biura; w A2 pracownik nie ma membership. Odpowiedź zapisuje
 * prawdziwa zgoda klienta (`approveFloProposal`), nie wiersze wpisane ręcznie.
 */
const m = vi.hoisted(() => ({ admin: null as unknown, flagi: [] as string[], klient: null as unknown as (org: string) => Promise<unknown> }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: (org: string) => m.klient(org) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: async () => {} }));
vi.mock('@/lib/feature-flags/global-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (nazwa: string) => m.flagi.includes(nazwa),
}));

import type { MobileCaller } from '@/lib/api/mobile/auth';
import { createMobileDbClient } from '@/lib/api/mobile/db';
import { ID_ODPOWIEDZI } from '@/lib/api/mobile/kontrakt-pytania';
import { answerQuestionFromMobile } from '@/lib/api/mobile/pytania-odpowiedz';
import { czytajMiesiacKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { czytajOdpowiedziKlienta } from '@/lib/biuro/odpowiedzi';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { approveFloProposal } from '@/lib/flo/approve-proposal';
import { closeProposal } from '@/lib/flo/decisions';
import { zapytajKlienta, type Pytanie } from '@/lib/flo/functions/pytanie-klienta';
import { expireStale, listOpen } from '@/lib/flo/proposals';
import { czytajPrzelewyBezDokumentu } from '@/lib/import/bank/bez-dokumentu-dane';
import { operationKeys } from '@/lib/import/bank/klucz';
import type { BankOperation } from '@/lib/import/bank/typy';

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

const uuid = (n: number) => `00340034-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO, A1, A2] = [uuid(901), uuid(1), uuid(2)] as const;
const FIRMY = [A1, A2];
const PASS = 'RlsBiuroOdpowiedzi2026Aa!';
const OSOBY = ['pracownik', 'wlasciciel', 'kolega'] as const;
const id = {} as Record<(typeof OSOBY)[number], string>;
const email = (o: string) => `rls-biuro-odpowiedzi-${o}@ksef-saas.test`;
const POJAZDY = ['Skoda WA 12345', 'Bus WB 54321'];

/** Sesja pracownika biura z firmą w nagłówku. */
m.klient = async (org) => {
  const c = createClient(environment!.url, environment!.anonKey, { ...opcje, global: { headers: { 'x-active-org': org } } });
  const { error } = await c.auth.signInWithPassword({ email: email('pracownik'), password: PASS });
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

async function wyczysc() {
  for (const tabela of ['flo_approvals', 'flo_proposals', 'flo_decisions', 'app_notifications', 'expenses']) {
    const { error } = await admin.from(tabela).delete().in('tenant_id', FIRMY);
    if (error) throw new Error(`${tabela}: ${error.message}`);
  }
}
async function sprzatnij() {
  await admin.from('biura').delete().eq('id', BIURO);
  await wyczysc();
  await admin.from('flo_kind_flags').delete().in('tenant_id', FIRMY);
  await admin.from('memberships').delete().in('organization_id', FIRMY);
}

/** Pytanie o auto do nowego kosztu firmy, w widoku klienta. */
async function zapytaj(tenant: string, issue_date: string) {
  const expenseId = await zapisz('expenses', {
    tenant_id: tenant, created_by: id.wlasciciel, source: 'manual', seller_name: 'Stacja Testowa', seller_nip: '5252241585', issue_date,
    net_amount: 100, vat_amount: 23, gross_amount: 123, is_reviewed: false,
  });
  const [wynik] = await zapytajKlienta(tenant, [{ rodzaj: 'expense.vehicle', expenseId, pojazdy: POJAZDY }], { powiadom: false });
  if (wynik?.status !== 'created') throw new Error(wynik?.status);
  return (await listOpen(tenant)).find((k) => k.id === wynik.id)!;
}
const odpowiedz = (tenantId: string, karta: { id: string; approvalVersion?: string }, value: string) =>
  approveFloProposal({ tenantId, userId: id.wlasciciel, role: 'owner' }, karta.id, karta.approvalVersion!, { value });

describe.skipIf(!hasDatabase)('odpowiedzi klienta na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await userId(email(o));
    await sprzatnij();
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: `Osoba ${o}` })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    const firmy = await admin.from('tenants').upsert([
      { id: A1, nip: '9480000126', name: 'Klient A1' },
      { id: A2, nip: '9480000132', name: 'Klient A2' },
    ]);
    if (firmy.error) throw firmy.error;
    for (const [firma, osoba, role] of [[A1, 'wlasciciel', 'owner'], [A2, 'wlasciciel', 'owner'], [A1, 'pracownik', 'accountant'], [A1, 'kolega', 'accountant']] as const) {
      await zapisz('memberships', { organization_id: firma, user_id: id[osoba], role, status: 'active' });
    }
    await zapisz('biura', { id: BIURO, nazwa: 'Biuro testowe' });
    for (const user_id of [id.pracownik, id.kolega]) await zapisz('biuro_pracownicy', { biuro_id: BIURO, user_id, rola: 'pracownik' });
    for (const tenant_id of FIRMY) await zapisz('biuro_klienci', { biuro_id: BIURO, tenant_id, rodzaj: 'dzialalnosc', created_at: '2026-10-01T10:00:00Z' });
    const flagi = await admin.from('flo_kind_flags').upsert(FIRMY.flatMap((tenant_id) => ['expense.vehicle', 'payment.unknown'].map((kind) => ({ tenant_id, kind, enabled: true, reason: 'test' }))));
    if (flagi.error) throw flagi.error;
  }, 60_000);

  beforeEach(async () => {
    m.flagi = ['biuroEnabled'];
    await wyczysc();
  });
  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it('odpowiedź, odłożone i czekające pytanie: słowa przycisku, osoba, chwila i miesiąc', async () => {
    const odpowiedziane = await zapytaj(A1, '2026-10-14');
    const odlozone = await zapytaj(A1, '2026-11-12');
    const czeka = await zapytaj(A1, '2026-10-15');
    expect(await odpowiedz(A1, odpowiedziane, 'pojazd_2')).toEqual({ ok: true });
    expect(await closeProposal({ proposalId: odlozone.id, tenantId: A1, userId: id.wlasciciel, decision: 'not_now' })).toBe(true);

    const wynik = await czytajOdpowiedziKlienta(A1, '2026-11');
    if (!wynik.ok) throw new Error(wynik.powod);
    expect(wynik.dane.czekaja).toMatchObject([{ id: czeka.id, miesiac: '2026-10', pytanie: 'Którego auta dotyczy ten wydatek?', szczegoly: expect.stringContaining('15.10.2026') }]);
    const { odpowiedzi } = wynik.dane;
    expect(odpowiedzi).toHaveLength(2);
    expect(odpowiedzi.find((o) => o.id === odpowiedziane.id)).toMatchObject({ odpowiedz: 'Bus WB 54321', kto: 'Osoba wlasciciel', miesiac: '2026-10' });
    expect(odpowiedzi.find((o) => o.id === odlozone.id)).toMatchObject({ odpowiedz: 'Nie teraz', kto: 'Osoba wlasciciel', miesiac: '2026-11' });
    for (const { kiedy } of odpowiedzi) expect(Math.abs(Date.now() - Date.parse(kiedy))).toBeLessThan(60_000);
  }, 30_000);

  it('pytanie bez odpowiedzi zostaje biuru, a zgoda bez skutku dalej czeka na klienta (Z-124)', async () => {
    const zmien = async (karta: { id: string }, pola: Record<string, unknown>) => {
      const { error } = await admin.from('flo_proposals').update(pola).eq('id', karta.id);
      if (error) throw error;
    };
    const wczoraj = new Date(Date.now() - 86_400_000).toISOString();
    const odlozone = await zapytaj(A1, '2026-11-12');
    expect(await closeProposal({ proposalId: odlozone.id, tenantId: A1, userId: id.wlasciciel, decision: 'not_now' })).toBe(true);
    const wygasle = await zapytaj(A1, '2026-11-13');
    await zmien(wygasle, { expires_at: wczoraj });
    await expireStale();
    // Po terminie, ale przed następnym porannym przebiegiem.
    const poTerminie = await zapytaj(A1, '2026-11-14');
    await zmien(poTerminie, { expires_at: wczoraj });
    await zmien(await zapytaj(A1, '2026-11-15'), { status: 'expired', dismissed_reason: 'stale' });
    // Stały opis, po którym wykonanie się nie udało: karta i zużyta zgoda mają tę samą chwilę.
    const zatwierdzone = {
      id: await zapisz('flo_proposals', {
        tenant_id: A1, kind: 'expense.rule', topic_key: 'expense.rule:z-124', title: 'Stały opis?', body: 'Treść', fingerprint: 'x', payload: { month: '2026-11' },
        status: 'approved', approved_at: wczoraj, expires_at: '2099-01-01T00:00:00Z',
      }),
    };
    await zapisz('flo_approvals', { proposal_id: zatwierdzone.id, tenant_id: A1, user_id: id.wlasciciel, snapshot: { input: { value: 'zawsze_tak' } }, consumed_at: wczoraj, expires_at: wczoraj });

    const miesiac = await czytajMiesiacKlienta(A1, '2026-11');
    if (!miesiac.ok || !miesiac.dane.nieWiem.ok || !miesiac.dane.pytania.ok) throw new Error('odczyt miesiąca');
    expect(new Map(miesiac.dane.nieWiem.dane.map((n) => [n.kartaId, n.brak]))).toEqual(
      new Map([[odlozone.id, 'odlozone'], [wygasle.id, 'termin'], [poTerminie.id, 'termin']]),
    );
    expect(miesiac.dane.pytania.dane.map((p) => p.id)).toEqual([zatwierdzone.id]);
    expect(await czytajOdpowiedziKlienta(A1, '2026-11')).toMatchObject({ ok: true, dane: { czekaja: [{ id: zatwierdzone.id }] } });
  }, 30_000);

  it('„mam rachunek” z telefonu daje pozycję w panelu, dodany koszt ją zamyka, a o ten sam przelew nikt nie pyta drugi raz (Z-165)', async () => {
    m.flagi = ['pytaniaKlientaEnabled', 'biuroEnabled'];
    const sesja = await createClient(environment!.url, environment!.anonKey, opcje).auth.signInWithPassword({ email: email('wlasciciel'), password: PASS });
    if (sesja.error || !sesja.data.session) throw sesja.error ?? new Error('signIn');
    const telefon = createMobileDbClient(sesja.data.session.access_token, { activeOrg: A1, target: { url: environment!.url, anonKey: environment!.anonKey } });
    const operacja: BankOperation = {
      account: 'PL61109010140000071219812874', bookingDate: '2026-11-14', valueDate: null, amountGrosze: -185_000, currency: 'PLN',
      counterpartyName: 'Jan Testowy', counterpartyAccount: 'PL27114020040000300201355387', title: null, bankReference: null,
    };
    const wyciag = async () => (await czytajPrzelewyBezDokumentu(telefon, A1, 'test', [operacja]))!.czesc;
    const pytanie: Pytanie = { rodzaj: 'payment.unknown', operacjaId: operationKeys([operacja])[0]!, kwotaGr: 185_000, waluta: 'PLN', odbiorca: 'Jan Testowy', data: '2026-11-14' };
    const wpisy = async () => {
      const { data, error } = await admin.from('app_notifications').select('id').eq('tenant_id', A1).order('id');
      if (error) throw error;
      return data;
    };
    const doObejrzenia = async () => {
      const miesiac = await czytajMiesiacKlienta(A1, '2026-11');
      if (!miesiac.ok) throw new Error(miesiac.powod);
      expect(miesiac.dane.bezKosztu.ok).toBe(true);
      return wyjatki(miesiac.dane).otwarte.filter((w) => w.klucz.startsWith('pytanie:'));
    };

    expect((await wyciag()).przelewy).toMatchObject([{ kwotaGr: 185_000, odbiorca: 'Jan Testowy' }]);
    const [zadane] = await zapytajKlienta(A1, [pytanie]);
    if (zadane?.status !== 'created') throw new Error(zadane?.status);
    expect(await doObejrzenia()).toEqual([]);
    const [karta] = await listOpen(A1);
    const przed = await wpisy();
    expect(przed.length).toBeGreaterThan(0);

    const caller = { db: telefon, headers: {}, user: { id: id.wlasciciel }, org: { tenantId: A1, role: 'owner' } } as unknown as MobileCaller;
    const zadanie = new Request('https://app.example.test/', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wersja: karta!.approvalVersion, odpowiedz: ID_ODPOWIEDZI.mamRachunek }),
    });
    expect((await answerQuestionFromMobile(caller, zadane.id, zadanie)).status).toBe(200);
    expect(await doObejrzenia()).toMatchObject([{ klucz: `pytanie:${zadane.id}:dokument`, tytul: 'Klient ma rachunek na 1 850,00 zł, jeszcze go nie dodał' }]);

    // Rachunek z grudnia: strona listopada nie ma go w kosztach.
    const rachunek = await zapisz('expenses', {
      tenant_id: A1, created_by: id.wlasciciel, source: 'ocr_photo', seller_name: 'Jan Testowy', issue_date: '2026-12-03',
      net_amount: 1504.07, vat_amount: 345.93, gross_amount: 1850, is_reviewed: true,
    });
    expect(await doObejrzenia()).toEqual([]);
    expect((await wyciag()).przelewy).toEqual([]);
    expect((await admin.from('expenses').delete().eq('id', rachunek)).error).toBeNull();
    expect(await doObejrzenia()).toHaveLength(1);

    // Bez kosztu ten sam plik dalej pomija przelew, a drugie przekazanie nie otwiera pytania ani nie dodaje wpisu.
    const drugi = await wyciag();
    expect([drugi.przelewy, drugi.pominiete.wczesniej]).toEqual([[], 1]);
    expect(await zapytajKlienta(A1, [pytanie])).toEqual([{ status: 'answered', id: zadane.id }]);
    expect(await listOpen(A1)).toEqual([]);
    expect(await wpisy()).toEqual(przed);
  }, 30_000);

  it('odpowiedź osoby z biura ma o tym znak, także gdy listę czyta inny pracownik, a klienta nie (Z-161)', async () => {
    const klienta = await zapytaj(A1, '2026-11-12');
    const zBiura = await zapytaj(A1, '2026-11-13');
    const kolegi = await zapytaj(A1, '2026-11-14');
    expect(await odpowiedz(A1, klienta, 'pojazd_1')).toEqual({ ok: true });
    expect(await approveFloProposal({ tenantId: A1, userId: id.pracownik, role: 'owner' }, zBiura.id, zBiura.approvalVersion!, { value: 'pojazd_2' })).toEqual({ ok: true });
    expect(await approveFloProposal({ tenantId: A1, userId: id.kolega, role: 'owner' }, kolegi.id, kolegi.approvalVersion!, { value: 'pojazd_1' })).toEqual({ ok: true });
    // Listę czyta sesja `pracownik`: RLS musi jej pokazać także wiersz kolegi w `biuro_pracownicy`.
    const wynik = await czytajOdpowiedziKlienta(A1, '2026-11');
    if (!wynik.ok) throw new Error(wynik.powod);
    const znak = new Map(wynik.dane.odpowiedzi.map((o) => [o.id, [o.kto, o.zBiura]]));
    expect(znak).toEqual(new Map([[klienta.id, ['Osoba wlasciciel', undefined]], [zBiura.id, ['Osoba pracownik', true]], [kolegi.id, ['Osoba kolega', true]]]));

    // Po odejściu kolegi z biura jego odpowiedź dalej ma znak: jest zapisany przy zgodzie.
    const { error } = await admin.from('biuro_pracownicy').delete().eq('user_id', id.kolega);
    if (error) throw error;
    try {
      const potem = await czytajOdpowiedziKlienta(A1, '2026-11');
      expect(potem.ok && potem.dane.odpowiedzi.find((o) => o.id === kolegi.id)?.zBiura).toBe(true);
    } finally {
      await zapisz('biuro_pracownicy', { biuro_id: BIURO, user_id: id.kolega, rola: 'pracownik' });
    }
  }, 30_000);

  it('pracownik biura bez membership w firmie nie odczyta pytań ani odpowiedzi', async () => {
    const odpowiedziane = await zapytaj(A2, '2026-11-12');
    await zapytaj(A2, '2026-11-13');
    expect(await odpowiedz(A2, odpowiedziane, 'pojazd_1')).toEqual({ ok: true });
    expect(await czytajOdpowiedziKlienta(A2, '2026-11')).toEqual({ ok: false, powod: 'brak_dostepu' });

    // Same polityki, bez kontroli w kodzie: z nagłówkiem tej firmy i z nagłówkiem firmy, do której ma dostęp.
    for (const naglowek of FIRMY) {
      const sesja = (await m.klient(naglowek)) as SupabaseClient;
      for (const tabela of ['flo_proposals', 'flo_approvals', 'flo_decisions']) {
        const { data, error } = await sesja.from(tabela).select('tenant_id').eq('tenant_id', A2);
        expect([tabela, error, data]).toEqual([tabela, null, []]);
      }
    }
    for (const tabela of ['flo_proposals', 'flo_approvals', 'flo_decisions']) {
      const { count } = await admin.from(tabela).select('*', { count: 'exact', head: true }).eq('tenant_id', A2);
      expect(count, tabela).toBeGreaterThan(0);
    }
  }, 30_000);
});
