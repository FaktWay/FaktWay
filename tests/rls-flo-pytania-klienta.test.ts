import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Pytania z wyborem odpowiedzi na prawdziwej bazie (Z-020).
 * Atrapy: dziennik, wyłącznik, podpisy parametrów i dostęp biura do kwot (Z-018).
 */

const ORG = '02000200-0000-4000-8000-00000000000a';
const [BIURO, DRUGIE_BIURO] = ['02000200-0000-4000-8000-0000000000b1', '02000200-0000-4000-8000-0000000000b2'] as const;

const m = vi.hoisted(() => ({
  client: null as unknown,
  dziennik: [] as { action: string; metadata: Record<string, unknown> }[],
  /** Włączone flagi globalne. */
  flagi: [] as string[],
}));

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/audit/log-system', () => ({
  logAuditSystem: async (wpis: (typeof m.dziennik)[number]) => void m.dziennik.push(wpis),
}));
vi.mock('@/lib/feature-flags/global-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => m.flagi.includes(flaga),
}));
vi.mock('@/lib/ksiegowosc/parametry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ksiegowosc/parametry')>()),
  brakujace: () => [],
}));
vi.mock('@/lib/biuro/widok-kwot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/biuro/widok-kwot')>()),
  widziKwotyBiura: async () => true,
}));

import type { KlientAdmina } from '@/lib/admin/biura';
import { odepnijFirme, podepnijFirme } from '@/lib/admin/biuro-firmy';
import { przelaczPytania, zamknijPytaniaPrzyOdpieciu } from '@/lib/admin/biuro-pytania';
import { approveFloProposal } from '@/lib/flo/approve-proposal';
import { unlimitedCap } from '@/lib/flo/daily-cap';
import { runExpenseVehicleSweep } from '@/lib/flo/functions/expense-vehicle-producer';
import { zapytajKlienta, type Pytanie } from '@/lib/flo/functions/pytanie-klienta';
import { listOpen } from '@/lib/flo/proposals';
import { czytajTenMiesiac } from '@/lib/ksiegowosc/ten-miesiac-dane';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : (null as unknown as SupabaseClient);
m.client = admin;

const EMAIL = 'rls-flo-pytania@ksef-saas.test';
const LISTOPAD = new Date('2026-11-20T10:00:00.000Z');
const OPERACJA = '02000200-0000-4000-8000-0000000000f1';
const PRZELEW: Pytanie = {
  rodzaj: 'payment.unknown', operacjaId: OPERACJA, kwotaGr: 230_000, waluta: 'PLN', odbiorca: 'Jan Testowy', data: '2026-10-31',
};
let userId = '';

async function ok<T extends { error: { message: string } | null }>(zapytanie: PromiseLike<T>): Promise<T> {
  const wynik = await zapytanie;
  if (wynik.error) throw new Error(wynik.error.message);
  return wynik;
}

async function konto(): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === EMAIL);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email: EMAIL, password: 'RlsFloPytania2026Aa!', email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

async function koszt(pola: Record<string, unknown> = {}): Promise<string> {
  const { data } = await ok(
    admin.from('expenses').insert({
      tenant_id: ORG, created_by: userId, source: 'manual', seller_name: 'Stacja Testowa', issue_date: '2026-11-12',
      net_amount: 231.38, vat_amount: 53.22, gross_amount: 284.6, kpir_column: 'col_13', category_label: 'paliwo',
      is_reviewed: false, ...pola,
    }).select('id').single(),
  );
  return data!.id;
}

const wiersze = async (tabela: string) => (await ok(admin.from(tabela).select('*').eq('tenant_id', ORG).order('id'))).data;
const ksiegi = async () => ({
  koszty: await wiersze('expenses'),
  reguly: await wiersze('categorization_rules'),
  miesiac: await czytajTenMiesiac(admin, ORG, '2026-11', { odbiorca: { biuro: userId } }),
});
const odpowiedz = (karta: { id: string; approvalVersion?: string }, value?: string) =>
  approveFloProposal({ tenantId: ORG, userId, role: 'owner' }, karta.id, karta.approvalVersion!, { value });

async function cleanup() {
  m.flagi = [];
  await ok(admin.from('biura').delete().in('id', [BIURO, DRUGIE_BIURO]));
  for (const tabela of [
    'flo_approvals', 'flo_proposals', 'flo_decisions', 'flo_kind_flags', 'flo_shadow',
    'categorization_rules', 'expenses', 'tax_profiles',
  ]) {
    await ok(admin.from(tabela).delete().eq('tenant_id', ORG));
  }
}

describe.skipIf(!hasDatabase)('pytania biura z wyborem odpowiedzi na bazie (Z-020)', () => {
  beforeAll(async () => {
    userId = await konto();
    await ok(
      admin.from('tenants').upsert(
        { id: ORG, nip: '1234567890', name: 'Firma Pytania FLO' },
        { onConflict: 'id' },
      ),
    );
    await ok(admin.from('users').upsert({ id: userId, name: 'owner' }, { onConflict: 'id' }));
  });

  beforeEach(async () => {
    vi.useFakeTimers({ now: LISTOPAD, toFake: ['Date'] });
    await cleanup();
    await ok(
      admin.from('flo_kind_flags').insert(
        ['payment.unknown', 'expense.vehicle'].map((kind) => ({ tenant_id: ORG, kind, enabled: true, reason: 'test odbioru' })),
      ),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(async () => {
    if (hasDatabase) await cleanup();
  });

  it('pytanie zamknięte przy odpięciu firmy (`stale`, Z-152) można zadać od nowa: druga karta obok starej, a trzeciej nie ma', async () => {
    const pytania: Pytanie[] = [PRZELEW, { rodzaj: 'expense.vehicle', expenseId: await koszt(), pojazdy: ['Skoda WA 12345', 'Bus WB 54321'] }];
    expect((await zapytajKlienta(ORG, pytania)).map((w) => w.status)).toEqual(['created', 'created']);
    await ok(admin.from('flo_proposals').update({ status: 'expired', dismissed_reason: 'stale' }).eq('tenant_id', ORG));
    expect((await zapytajKlienta(ORG, pytania)).map((w) => w.status)).toEqual(['created', 'created']);
    expect((await zapytajKlienta(ORG, pytania)).map((w) => w.status)).toEqual(['updated', 'updated']);
    const karty = (await wiersze('flo_proposals'))!;
    expect(karty.filter((k) => k.dismissed_reason === 'stale')).toHaveLength(2);
    expect(new Set(karty.filter((k) => k.status === 'open').map((k) => k.topic_key))).toEqual(new Set(karty.map((k) => k.topic_key)));
    expect(karty).toHaveLength(4);
  });

  it('prawdziwe odpięcie i poranny przebieg po każdym jego kroku: nowe pytanie o auto dostaje dopiero następne biuro, raz', async () => {
    const operator = admin as unknown as KlientAdmina;
    m.flagi = ['biuroEnabled', 'pytaniaKlientaEnabled'];
    await koszt();
    await ok(admin.from('biura').insert([{ id: BIURO, nazwa: 'Biuro testowe' }, { id: DRUGIE_BIURO, nazwa: 'Drugie biuro testowe' }]));
    const rano = async () => (await runExpenseVehicleSweep([ORG], LISTOPAD, unlimitedCap())).asked;
    /** Auta wpisuje biuro; dzień podpięcia na sztywno, żeby listopad zawsze był jego miesiącem. */
    const zAutami = (biuro: string) =>
      ok(admin.from('biuro_klienci').update({ auta: ['Skoda WA 12345', 'Bus WB 54321'], created_at: '2026-10-15T10:00:00Z' }).eq('tenant_id', ORG).eq('biuro_id', biuro));
    const otwarte = async () => (await wiersze('flo_proposals'))!.filter((k) => k.status === 'open').length;

    expect(await podepnijFirme(operator, BIURO, ORG, 'dzialalnosc')).toMatchObject({ ok: true });
    await zAutami(BIURO);
    expect([await rano(), await rano()]).toEqual([1, 0]);

    // Przebieg w środku odpięcia: pytania zamknięte, a firma jest jeszcze podpięta.
    expect(await zamknijPytaniaPrzyOdpieciu(operator, ORG)).toMatchObject({ ok: true });
    expect([await rano(), await otwarte()]).toEqual([0, 0]);
    // Firma bez biura.
    expect(await odepnijFirme(operator, BIURO, ORG)).toMatchObject({ ok: true });
    expect([await rano(), await otwarte()]).toEqual([0, 0]);
    // Drugie biuro, zanim operator włączy pytania, i po włączeniu.
    expect(await podepnijFirme(operator, DRUGIE_BIURO, ORG, 'dzialalnosc')).toMatchObject({ ok: true });
    await zAutami(DRUGIE_BIURO);
    expect([await rano(), await otwarte()]).toEqual([0, 0]);
    expect(await przelaczPytania(operator, DRUGIE_BIURO, ORG, true, 'Klient ma aplikację')).toMatchObject({ ok: true });
    expect([await rano(), await rano(), await otwarte()]).toEqual([1, 0, 1]);
  });

  it('odpowiedzi zamykają karty i nie zmieniają kosztów, reguł ani „Ten miesiąc”; druga odpowiedź odrzucona', async () => {
    await ok(
      admin.from('tax_profiles').insert({
        tenant_id: ORG, valid_from: '2026-01-01', forma: 'liniowy', stawka_domyslna: null, zus_etap: 'pelny', najem: false,
      }),
    );
    const expenseId = await koszt();
    await ok(
      admin.from('categorization_rules').insert({
        tenant_id: ORG, match_type: 'name_exact', match_value: 'Stacja Testowa', kpir_column: 'col_13', category_label: 'paliwo',
      }),
    );
    const przed = await ksiegi();
    expect(przed.miesiac.ok, JSON.stringify(przed.miesiac)).toBe(true);
    // Wynik zależy od tego kosztu, więc równość niżej coś znaczy.
    await ok(admin.from('expenses').update({ net_amount: 5000, gross_amount: 5053.22 }).eq('id', expenseId));
    expect((await ksiegi()).miesiac).not.toEqual(przed.miesiac);
    await ok(admin.from('expenses').update({ net_amount: 231.38, gross_amount: 284.6 }).eq('id', expenseId));
    const start = await ksiegi();
    expect(start.miesiac).toEqual(przed.miesiac);

    const wyniki = await zapytajKlienta(ORG, [PRZELEW, { rodzaj: 'expense.vehicle', expenseId, pojazdy: ['Skoda', 'Bus'] }]);
    expect(wyniki.map((w) => w.status)).toEqual(['created', 'created']);
    const karty = await listOpen(ORG);
    expect(karty.map((k) => k.title).sort()).toEqual([
      'Przelew 2 300,00 zł. Co to było?',
      'Stacja Testowa, 284,60 zł. Do którego auta?',
    ]);

    for (const karta of karty) {
      const wybor = karta.odpowiedzi![0]!.id;
      for (const zla of ['spoza_listy', undefined]) {
        expect(await odpowiedz(karta, zla)).toMatchObject({ ok: false, reason: 'blocked' });
      }
      expect((await listOpen(ORG)).map((k) => k.id)).toContain(karta.id);
      const { data: bezZgody } = await ok(admin.from('flo_approvals').select('id').eq('proposal_id', karta.id));
      expect(bezZgody).toEqual([]);

      expect(await odpowiedz(karta, wybor)).toEqual({ ok: true });
      expect(await odpowiedz(karta, 'nie_wiem')).toMatchObject({ ok: false, reason: 'blocked' });

      const { data: zamknieta } = await ok(admin.from('flo_proposals').select('status, executed_at').eq('id', karta.id).single());
      const { data: zgody } = await ok(admin.from('flo_approvals').select('snapshot, consumed_at').eq('proposal_id', karta.id));
      expect(zamknieta!.status).toBe('done');
      expect(zgody).toMatchObject([{ snapshot: { input: { value: wybor } }, consumed_at: zamknieta!.executed_at }]);
    }

    expect(await listOpen(ORG)).toEqual([]);
    expect(await ksiegi()).toEqual(start);
  });

  it('dwa wywołania naraz i trzecie po nich zostawiają jedną kartę; po odpowiedzi pytanie nie wraca', async () => {
    const naraz = (await Promise.all([zapytajKlienta(ORG, [PRZELEW]), zapytajKlienta(ORG, [PRZELEW])])).flat();
    expect(new Set(naraz.map((w) => ('id' in w ? w.id : w.status))).size).toBe(1);
    expect(naraz[0]).toMatchObject({ id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(await zapytajKlienta(ORG, [PRZELEW])).toMatchObject([{ status: 'updated' }]);
    const { data } = await ok(admin.from('flo_proposals').select('topic_key, payload').eq('tenant_id', ORG));
    expect(data).toMatchObject([{ topic_key: `payment.unknown:${OPERACJA}`, payload: { month: '2026-10' } }]);

    const [karta] = await listOpen(ORG);
    expect(await odpowiedz(karta!, 'inne')).toEqual({ ok: true });
    expect(await zapytajKlienta(ORG, [PRZELEW])).toEqual([{ status: 'answered', id: karta!.id }]);
  });

  it.each([
    ['zapis wszedł, zginęła tylko odpowiedź bazy', true],
    ['zapis nie wszedł', false],
  ])('baza oddaje błąd przy zamknięciu karty: %s (Z-052)', async (_opis, wszedl) => {
    await zapytajKlienta(ORG, [PRZELEW]);
    const [karta] = await listOpen(ORG);
    const wiersz = async () => (await ok(admin.from('flo_proposals').select('*').eq('id', karta!.id).single())).data;
    const przed = await wiersz();
    m.dziennik.length = 0;
    m.client = {
      from: (tabela: string) => admin.from(tabela),
      rpc: async (fn: string, args: object) => {
        if (wszedl) expect((await ok(admin.rpc(fn, args))).data).toBe(true);
        return { data: null, error: { message: 'zerwane połączenie' } };
      },
    };
    try {
      expect(await odpowiedz(karta!, 'prywatne')).toMatchObject({ ok: wszedl });
    } finally {
      m.client = admin;
    }

    if (!wszedl) {
      // Cały wiersz jak przed odpowiedzią, więc druga próba nie ma czego sprzątać.
      expect(await wiersz()).toEqual(przed);
      expect(m.dziennik.map((w) => w.action)).toEqual(['flo.proposal.failed']);
      m.dziennik.length = 0;
      expect(await odpowiedz(karta!, 'prywatne')).toEqual({ ok: true });
    }
    expect((await wiersz())!.status).toBe('done');
    expect(m.dziennik).toMatchObject([{ action: 'flo.proposal.executed', metadata: { odpowiedz: 'prywatne' } }]);
  });

  it('12 przelewów przy jednym otwartym pytaniu o auto, dwa żądania naraz: te same 4 pytania i ani jednego więcej (Z-135)', async () => {
    const expenseId = await koszt();
    await zapytajKlienta(ORG, [{ rodzaj: 'expense.vehicle', expenseId, pojazdy: ['Skoda', 'Bus'] }]);
    const przelewy = Array.from({ length: 12 }, (_, i): Pytanie => ({ ...PRZELEW, operacjaId: `v1:${i}`, kwotaGr: 120_000 - i }) as Pytanie);
    const wyniki = await Promise.all([1, 2].map(() => zapytajKlienta(ORG, przelewy)));

    const { data } = await ok(admin.from('flo_proposals').select('topic_key').eq('tenant_id', ORG).eq('kind', 'payment.unknown').order('topic_key'));
    expect(data!.map((k) => k.topic_key)).toEqual([0, 1, 2, 3].map((i) => `payment.unknown:v1:${i}`));
    for (const wynik of wyniki) {
      expect(wynik.slice(0, 4).every((w) => w.status === 'created' || w.status === 'updated')).toBe(true);
      expect(wynik.slice(4).map((w) => w.status)).toEqual(Array(8).fill('limit'));
    }
  });

  it('dwie różne odpowiedzi naraz: „ok” słyszy najwyżej ta, która jest zapisana', async () => {
    await zapytajKlienta(ORG, [PRZELEW]);
    const [karta] = await listOpen(ORG);
    const wybory = ['prywatne', 'inne'];
    m.dziennik.length = 0;
    const wyniki = await Promise.all(wybory.map((w) => odpowiedz(karta!, w)));
    const { data: stan } = await ok(admin.from('flo_proposals').select('status').eq('id', karta!.id).single());
    const zapisane = m.dziennik.filter((w) => w.action === 'flo.proposal.executed').map((w) => w.metadata.odpowiedz);
    expect(zapisane).toHaveLength(stan!.status === 'done' ? 1 : 0);
    expect(wybory.filter((_, i) => wyniki[i]!.ok)).toEqual(zapisane);
  });
});
