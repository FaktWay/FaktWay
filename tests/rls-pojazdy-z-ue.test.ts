import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajPojazdyBiura } from '@/lib/biuro/pojazdy-z-ue';
import { sprawyZBazy } from '@/lib/biuro/pojazdy-z-ue-fakty';
import { bezPojazdowZUe, czytajPojazdyZUe, ODMOWA_POJAZDU_Z_UE } from '@/lib/expenses/pojazd-z-ue';
import { czytajFakty } from '@/lib/ksiegowosc/pojazd-z-ue-fakty';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/** Akcja strony na prawdziwej bazie: atrapą jest tylko sesja z ciasteczek (kto i w której firmie). */
const sesjaStrony = vi.hoisted(() => ({ supabase: null as unknown, tenantId: '' }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/supabase/auth-context', async (oryginal) => ({ ...(await oryginal<object>()), requireUserAndActiveOrg: async () => sesjaStrony }));

import { deleteExpenseAction } from '@/app/actions/expenses';

/**
 * 00258 na prawdziwej bazie (Z-093): kto zmienia i kto zamyka sprawę samochodu
 * z innego kraju UE. KLIENT ma biuro A, SAMA nie ma biura, OBCY jest klientem
 * biura B. „ksiegowa” jest w firmie KLIENT, ale nie w biurze A.
 */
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

const uuid = (n: number) => `00930093-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO_A, BIURO_B, KLIENT, SAMA, OBCY] = [uuid(901), uuid(902), uuid(1), uuid(2), uuid(3)] as const;
const FIRMY = [KLIENT, SAMA, OBCY];
const PASS = 'RlsPojazdy2027Aa!';
const OSOBY = ['wlasciciel', 'administrator', 'pracownik', 'biuro_a', 'biuro_b', 'ksiegowa'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const email = (o: string) => `rls-pojazdy-${o}@ksef-saas.test`;

const sesje = new Map<string, SupabaseClient>();
async function jako(osoba: Osoba, firma: string = KLIENT): Promise<SupabaseClient> {
  const klucz = `${osoba}|${firma}`;
  const gotowa = sesje.get(klucz);
  if (gotowa) return gotowa;
  const c = createClient(environment!.url, environment!.anonKey, { ...opcje, global: { headers: { 'x-active-org': firma } } });
  const { error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error) throw error;
  sesje.set(klucz, c);
  return c;
}

async function konto(adres: string): Promise<string> {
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

const koszt = (pola: Record<string, unknown> = {}, tenant: string = KLIENT) =>
  zapisz('expenses', {
    tenant_id: tenant, created_by: id.wlasciciel, source: 'manual', seller_name: 'Autohaus Muster GmbH', document_number: 'RE-18',
    issue_date: '2027-01-18', net_amount: 127_500, vat_amount: 0, gross_amount: 127_500, ...pola,
  });
const zeZdjecia = (tenant: string = KLIENT) => koszt({ source: 'ocr_photo', ocr_extracted_data: { pojazd_z_ue: true } }, tenant);

async function zmien(osoba: Osoba, expense: string, stan: string, firma: string = KLIENT): Promise<string> {
  const { data, error } = await (await jako(osoba, firma)).rpc('pojazd_z_ue_zapisz', { p_expense_id: expense, p_stan: stan });
  return error ? (error.code ?? error.message) : (data as string);
}
async function stan(expense: string): Promise<{ stan: string; zmienil: string | null } | null> {
  const { data, error } = await admin.from('pojazdy_z_ue').select('stan, zmienil').eq('expense_id', expense).maybeSingle();
  if (error) throw error;
  return data;
}
/** Wiersz dla formularza: [stan, zamyka biuro, może zmienić, może zamknąć]; pusty dla cudzego kosztu. */
async function widok(osoba: Osoba, expense: string, firma: string = KLIENT): Promise<unknown[]> {
  const { data, error } = await (await jako(osoba, firma)).rpc('pojazd_z_ue_stan', { p_expense_id: expense });
  if (error) throw error;
  return (data as Record<string, unknown>[]).flatMap((w) => [w.stan, w.ma_biuro, w.moze_zmienic, w.moze_zamknac]);
}
async function dziennik(expense: string): Promise<unknown[]> {
  const { data, error } = await admin
    .from('audit_logs').select('user_id, metadata').eq('entity_id', expense).eq('action', 'expense.eu_vehicle_changed').order('created_at');
  if (error) throw error;
  return data.map((w) => [w.user_id, w.metadata]);
}
/** Usunięcie kosztu tak, jak robi to strona: „usunięto” albo zdanie, które widzi klient. */
async function usun(osoba: Osoba, expense: string, firma: string = KLIENT): Promise<string> {
  Object.assign(sesjaStrony, { supabase: await jako(osoba, firma), tenantId: firma });
  const wynik = await deleteExpenseAction(expense);
  return wynik.success ? 'usunięto' : wynik.error;
}
const jestKoszt = async (expense: string) => (await admin.from('expenses').select('id').eq('id', expense)).data?.length === 1;
async function wpisyUsuniecia(expense: string): Promise<{ user_id: string | null; metadata: Record<string, unknown> }[]> {
  const { data, error } = await admin.from('audit_logs').select('user_id, metadata').eq('entity_id', expense).eq('action', 'expense.eu_vehicle_deleted');
  if (error) throw error;
  return data;
}
async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]);
  await admin.from('expenses').delete().in('tenant_id', FIRMY);
  await admin.from('memberships').delete().in('organization_id', FIRMY);
}

describe.skipIf(!hasDatabase)('samochód z innego kraju UE na prawdziwej bazie', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await konto(email(o));
    await sprzatnij();
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    const firmy = await admin.from('tenants').upsert([
      { id: KLIENT, nip: '9930000096', name: 'Klient biura A' },
      { id: SAMA, nip: '9930000104', name: 'Firma bez biura' },
      { id: OBCY, nip: '9930000110', name: 'Klient biura B' },
    ]);
    if (firmy.error) throw firmy.error;
    const czlonkowie: [string, Osoba, string][] = [
      [KLIENT, 'wlasciciel', 'owner'], [KLIENT, 'administrator', 'admin'], [KLIENT, 'pracownik', 'member'],
      [KLIENT, 'biuro_a', 'accountant'], [KLIENT, 'ksiegowa', 'accountant'],
      [SAMA, 'wlasciciel', 'owner'], [SAMA, 'administrator', 'admin'], [SAMA, 'ksiegowa', 'accountant'], [OBCY, 'biuro_b', 'accountant'],
    ];
    for (const [firma, osoba, role] of czlonkowie) {
      await zapisz('memberships', { organization_id: firma, user_id: id[osoba], role, status: 'active' });
    }
    await zapisz('biura', { id: BIURO_A, nazwa: 'Biuro testowe A' });
    await zapisz('biura', { id: BIURO_B, nazwa: 'Biuro testowe B' });
    await zapisz('biuro_pracownicy', { biuro_id: BIURO_A, user_id: id.biuro_a, rola: 'pracownik' });
    await zapisz('biuro_pracownicy', { biuro_id: BIURO_B, user_id: id.biuro_b, rola: 'pracownik' });
    await zapisz('biuro_klienci', { biuro_id: BIURO_A, tenant_id: KLIENT, rodzaj: 'dzialalnosc' });
    await zapisz('biuro_klienci', { biuro_id: BIURO_B, tenant_id: OBCY, rodzaj: 'spolka' });
  }, 60_000);

  beforeEach(async () => {
    await admin.from('expenses').delete().in('tenant_id', FIRMY);
  });
  afterAll(sprzatnij);

  it('koszt ze znakiem z odczytu ma sprawę od razu, a zwykły koszt jej nie ma', async () => {
    expect(await stan(await zeZdjecia())).toEqual({ stan: 'czeka', zmienil: null });
    expect(await stan(await koszt())).toBeNull();
    expect(await stan(await koszt({ source: 'ocr_photo', ocr_extracted_data: { pojazd_z_ue: 'true', currency: 'EUR' } }))).toBeNull();
  });

  it.each([
    ['właściciel', 'wlasciciel', SAMA], ['administrator', 'administrator', SAMA], ['księgowa', 'ksiegowa', SAMA], ['pracownik biura', 'biuro_a', KLIENT],
  ] as const)('%s włącza i wyłącza przełącznik (klient: tylko w firmie bez biura), a dziennik mówi kto', async (_nazwa, osoba, firma) => {
    const k = await koszt({}, firma);
    expect(await zmien(osoba, k, 'czeka', firma)).toBe('zapisano');
    expect(await stan(k)).toEqual({ stan: 'czeka', zmienil: id[osoba] });
    expect(await zmien(osoba, k, 'zwykly', firma)).toBe('zapisano');
    expect(await dziennik(k)).toEqual([
      [id[osoba], { z: 'zwykly', na: 'czeka' }],
      [id[osoba], { z: 'czeka', na: 'zwykly' }],
    ]);
  });

  it.each(['wlasciciel', 'administrator', 'ksiegowa'] as const)('w firmie z biurem %s włącza przełącznik, ale czekającej sprawy nie wyłączy', async (osoba) => {
    const k = await koszt();
    expect(await zmien(osoba, k, 'czeka')).toBe('zapisano');
    expect(await zmien(osoba, k, 'zwykly')).toBe('tylko_biuro');
    expect(await stan(k)).toEqual({ stan: 'czeka', zmienil: id[osoba] });
    expect((await czytajPojazdyBiura(await jako('biuro_a')))?.map((w) => w.expense_id)).toEqual([k]);
    expect(await dziennik(k)).toHaveLength(1);
  });

  it('w firmie z biurem zamyka tylko jego pracownik, a klient załatwionej sprawy nie rusza', async () => {
    const k = await zeZdjecia();
    for (const osoba of ['wlasciciel', 'administrator', 'ksiegowa'] as const) expect(await zmien(osoba, k, 'zalatwione')).toBe('tylko_biuro');
    expect(await stan(k)).toEqual({ stan: 'czeka', zmienil: null });
    expect(await zmien('biuro_a', k, 'zalatwione')).toBe('zapisano');
    expect(await zmien('wlasciciel', k, 'zwykly')).toBe('tylko_biuro');
    expect(await zmien('wlasciciel', k, 'czeka')).toBe('tylko_biuro');
    expect(await stan(k)).toEqual({ stan: 'zalatwione', zmienil: id.biuro_a });
    expect(await zmien('biuro_a', k, 'czeka')).toBe('zapisano');
  });

  it('biuro, którego nikt nie ma już w firmie dostępu, nie blokuje: zamyka właściciel', async () => {
    const k = await zeZdjecia();
    const czlonek = (status: string) => admin.from('memberships').update({ status }).eq('organization_id', KLIENT).eq('user_id', id.biuro_a);
    expect((await czlonek('suspended')).error).toBeNull();
    try {
      expect(await widok('wlasciciel', k)).toEqual(['czeka', false, true, true]);
      expect(await czytajPojazdyBiura(await jako('biuro_a'))).toEqual([]);
      expect(await zmien('wlasciciel', k, 'zalatwione')).toBe('zapisano');
    } finally {
      await czlonek('active');
    }
    const biuro = async (osoba: Osoba, firma: string) => (await (await jako(osoba, firma)).rpc('pojazd_z_ue_zamyka_biuro', { p_tenant: KLIENT })).data;
    expect([await biuro('wlasciciel', KLIENT), await biuro('biuro_b', OBCY)]).toEqual([true, null]);
  });

  it('w firmie bez biura zamyka właściciel, ale tylko sprawę, która czeka', async () => {
    const k = await koszt({}, SAMA);
    expect(await zmien('wlasciciel', k, 'zalatwione', SAMA)).toBe('nie_czeka');
    expect(await zmien('wlasciciel', k, 'czeka', SAMA)).toBe('zapisano');
    expect(await zmien('wlasciciel', k, 'zalatwione', SAMA)).toBe('zapisano');
    expect(await widok('wlasciciel', k, SAMA)).toEqual(['zalatwione', false, true, true]);
  });

  it('zwykły pracownik, inna firma i koszt z KSeF: odmowa bez zapisu', async () => {
    const k = await zeZdjecia();
    expect(await zmien('pracownik', k, 'zwykly')).toBe('42501');
    expect(await zmien('biuro_b', k, 'zalatwione', OBCY)).toBe('42501');
    expect(await zmien('wlasciciel', k, 'zwykly', SAMA)).toBe('42501');
    expect(await zmien('wlasciciel', await koszt({ source: 'ksef_inbox' }), 'czeka')).toBe('42501');
    expect(await stan(k)).toEqual({ stan: 'czeka', zmienil: null });
    expect(await widok('pracownik', k)).toEqual(['czeka', true, false, false]);
    expect(await widok('biuro_b', k, OBCY)).toEqual([]);
  });

  it('dwa kliknięcia naraz zostawiają jeden stan i jeden wpis w dzienniku', async () => {
    const k = await koszt();
    const wyniki = await Promise.all([zmien('wlasciciel', k, 'czeka'), zmien('administrator', k, 'czeka'), zmien('biuro_a', k, 'czeka')]);
    expect(wyniki.sort()).toEqual(['bez_zmian', 'bez_zmian', 'zapisano']);
    expect(await dziennik(k)).toHaveLength(1);
  });

  it('„Zgadza się”, opis kosztu i „Uwzględnij w KPiR” nie zamykają sprawy', async () => {
    const k = await zeZdjecia();
    const { error } = await (await jako('wlasciciel'))
      .from('expenses').update({ is_reviewed: true, is_deductible: false, category_label: 'Pozostałe wydatki' }).eq('id', k);
    expect(error).toBeNull();
    expect(await stan(k)).toEqual({ stan: 'czeka', zmienil: null });
  });

  it('odczyt do ksiąg: tylko własna firma i okres, a zapis wprost do tabeli odmawia', async () => {
    const k = await zeZdjecia();
    const u = await jako('wlasciciel');
    expect(await czytajPojazdyZUe(u, KLIENT, '2027-01-01', '2027-01-31')).toEqual([{ expenseId: k, stan: 'czeka', data: '2027-01-18', dokument: 'RE-18' }]);
    expect(await czytajPojazdyZUe(u, KLIENT, '2027-02-01', '2027-02-28')).toEqual([]);
    expect(await czytajPojazdyZUe(await jako('biuro_b', OBCY), KLIENT, '2027-01-01', '2027-01-31')).toEqual([]);
    expect((await u.from('pojazdy_z_ue').update({ stan: 'zalatwione' }).eq('expense_id', k)).error?.code).toBe('42501');
    expect((await u.from('pojazdy_z_ue').insert({ expense_id: await koszt(), tenant_id: KLIENT })).error?.code).toBe('42501');
  });

  it('„Dziś”: biuro widzi czekające sprawy swoich klientów, inne biuro i klient nie', async () => {
    const k = await zeZdjecia();
    const cudzy = await zeZdjecia(OBCY);
    const wiersz = { tenant_id: KLIENT, nazwa: 'Klient biura A', expense_id: k, dokument: 'RE-18', data: '2027-01-18' };
    expect(await czytajPojazdyBiura(await jako('biuro_a'))).toEqual([wiersz]);
    expect((await czytajPojazdyBiura(await jako('biuro_b', OBCY)))?.map((w) => w.expense_id)).toEqual([cudzy]);
    expect(await czytajPojazdyBiura(await jako('wlasciciel'))).toEqual([]);
    await zmien('biuro_a', k, 'zalatwione');
    expect(await czytajPojazdyBiura(await jako('biuro_a'))).toEqual([]);
  });

  describe('fakty od biura (00264, Z-095)', () => {
    const FAKTY = { ...czytajFakty({}), kraj: 'DE', vin: 'WVWZZZ1JZXW000001' };
    /** Zapis z sesji, w której aktywna jest `firma`; biuro zapisuje bez przełączania na klienta. */
    async function fakty(osoba: Osoba, expense: string, tresc: unknown, znane: string | null = null, firma: string = KLIENT, tenant: string = KLIENT) {
      const { data, error } = await (await jako(osoba, firma)).rpc('biuro_pojazd_z_ue_zapisz_fakty', {
        p_tenant: tenant, p_expense_id: expense, p_fakty: tresc, p_znane: znane,
      });
      return error ? { status: error.code } : (data as { status: string; zmieniono_o?: string });
    }
    const sprawy = async () => sprawyZBazy(await jako('biuro_a'), KLIENT, '2027-01');

    it('zapisuje pracownik biura, odczyt je oddaje, stan zostaje, a dziennik ma same nazwy pytań', async () => {
      const k = await zeZdjecia();
      const { status, zmieniono_o } = await fakty('biuro_a', k, FAKTY);
      expect(status).toBe('zapisano');
      const [sprawa] = await sprawy();
      expect(sprawa).toMatchObject({ expenseId: k, stan: 'czeka', fakty: FAKTY });
      expect(Date.parse(sprawa!.zmienionoO!)).toBe(Date.parse(zmieniono_o!));
      const { data } = await admin.from('audit_logs').select('user_id, metadata').eq('entity_id', k).eq('action', 'expense.eu_vehicle_facts_changed');
      expect(data).toEqual([{ user_id: id.biuro_a, metadata: { zmienione: ['kraj', 'vin'] } }]);
      // Znacznik z odczytu pasuje co do mikrosekundy, a załatwioną sprawę dalej można poprawić.
      await zmien('biuro_a', k, 'zalatwione');
      expect((await fakty('biuro_a', k, { ...FAKTY, kraj: 'FR' }, sprawa!.zmienionoO)).status).toBe('zapisano');
      expect((await sprawy())[0]).toMatchObject({ stan: 'zalatwione', fakty: { kraj: 'FR' } });
    });

    it('klient, księgowa spoza biura i inne biuro nie zapisują', async () => {
      const k = await zeZdjecia();
      for (const osoba of ['wlasciciel', 'administrator', 'pracownik', 'ksiegowa'] as const) expect((await fakty(osoba, k, FAKTY)).status).toBe('42501');
      expect((await fakty('biuro_b', k, FAKTY, null, OBCY)).status).toBe('42501');
      expect((await fakty('biuro_b', k, FAKTY, null, OBCY, OBCY)).status).toBe('nie_ma_sprawy');
      expect((await fakty('biuro_a', k, [])).status).toBe('22023');
      expect((await fakty('biuro_a', k, { vin: 'x'.repeat(5_000) })).status).toBe('22023');
      expect((await fakty('biuro_a', await koszt(), FAKTY)).status).toBe('nie_ma_sprawy');
      expect((await sprawy())[0]).toMatchObject({ fakty: czytajFakty({}), zmienionoO: null });
    });

    it('zapisane fakty nie zdejmują braku VAT: marża, osoba prywatna i „nie wiem”, także po załatwieniu', async () => {
      const k = await zeZdjecia();
      const okres = (od: string, doDnia: string) => ({ od, doDnia, koszty: [], vat: true });
      let znane: string | null = null;
      for (const stanSprawy of ['czeka', 'zalatwione']) {
        if (stanSprawy === 'zalatwione') expect(await zmien('biuro_a', k, 'zalatwione')).toBe('zapisano');
        for (const pola of [{ podatekNaFakturze: 'marza' }, { sprzedawca: 'osoba_prywatna' }, {}]) {
          const wynik = await fakty('biuro_a', k, { ...FAKTY, ...pola, odbior: '2027-01-18' }, znane);
          expect(wynik.status).toBe('zapisano');
          znane = wynik.zmieniono_o!;
          for (const m of [okres('2027-01-01', '2027-01-31'), okres('2026-12-01', '2026-12-31')]) {
            await expect(bezPojazdowZUe(await jako('wlasciciel'), KLIENT, m)).rejects.toThrow(ODMOWA_POJAZDU_Z_UE);
          }
        }
      }
      // Odbiór w listopadzie dokłada brak w listopadzie; październik liczy się jak zawsze.
      expect((await fakty('biuro_a', k, { ...FAKTY, odbior: '2026-11-20' }, znane)).status).toBe('zapisano');
      await expect(bezPojazdowZUe(await jako('wlasciciel'), KLIENT, okres('2026-11-01', '2026-11-30'))).rejects.toThrow(ODMOWA_POJAZDU_Z_UE);
      expect(await bezPojazdowZUe(await jako('wlasciciel'), KLIENT, okres('2026-10-01', '2026-10-31'))).toEqual([]);
    });

    it('zapis z pominięciem formularza: obce klucze i złe typy to przy odczycie „nie wiem”', async () => {
      const k = await zeZdjecia();
      expect((await fakty('biuro_a', k, { kraj: 'DE', moc: '110', odbior: 'wczoraj', aukcja: 'może', obcy: 1 })).status).toBe('zapisano');
      expect((await sprawy())[0]!.fakty).toEqual({ ...czytajFakty({}), kraj: 'DE' });
    });

    it('dwa różne zapisy naraz: jeden wchodzi, drugi dowiaduje się o zmianie; ponowienie nic nie zmienia', async () => {
      const k = await zeZdjecia();
      const wyniki = await Promise.all([fakty('biuro_a', k, FAKTY), fakty('biuro_a', k, { ...FAKTY, kraj: 'FR' })]);
      expect(wyniki.map((w) => w.status).sort()).toEqual(['zapisano', 'zmienione']);
      const [{ fakty: zapisane, zmienionoO }] = await sprawy() as [Awaited<ReturnType<typeof sprawy>>[number]];
      expect((await fakty('biuro_a', k, zapisane)).status).toBe('bez_zmian');
      expect((await sprawy())[0]!.zmienionoO).toBe(zmienionoO);
    });
  });

  describe('usunięcie kosztu ze sprawą (00282, Z-128)', () => {
    it.each(['wlasciciel', 'administrator', 'ksiegowa', 'pracownik'] as const)('w firmie z biurem %s nie usunie kosztu, gdy sprawa czeka', async (osoba) => {
      const k = await zeZdjecia();
      const wiersz = async () => (await admin.from('expenses').select('*').eq('id', k).single()).data;
      const przed = await wiersz();
      expect(await usun(osoba, k)).toBe(
        'Ten koszt to samochód z innego kraju UE, a jego sprawa czeka na biuro rachunkowe. Najpierw sprawę zamyka biuro, potem koszt da się usunąć.',
      );
      // Cały wiersz bez zmian, razem z odczytem i ścieżką zdjęcia.
      expect(przed).toMatchObject({ id: k, ocr_extracted_data: { pojazd_z_ue: true } });
      expect(await wiersz()).toEqual(przed);
      expect(await stan(k)).toEqual({ stan: 'czeka', zmienil: null });
      expect(await wpisyUsuniecia(k)).toEqual([]);
    });

    it.each(['zalatwione', 'zwykly'])('po „%s” od biura klient usuwa koszt, a dziennik ma jeden wpis: dokument, stan, kto i kiedy zamknął', async (na) => {
      const k = await zeZdjecia();
      expect(await zmien('biuro_a', k, na)).toBe('zapisano');
      const { data: sprawa } = await admin.from('pojazdy_z_ue').select('zmieniono_o').eq('expense_id', k).single();
      // Drugie kliknięcie nie dokłada drugiego wpisu.
      expect([await usun('wlasciciel', k), await usun('wlasciciel', k)]).toEqual(['usunięto', 'Wydatek nie istnieje']);
      expect(await stan(k)).toBeNull();
      expect(await wpisyUsuniecia(k)).toEqual([
        { user_id: id.wlasciciel, metadata: { dokument: 'RE-18', data: '2027-01-18', stan: na, zamknal: id.biuro_a, zamknieto_o: sprawa!.zmieniono_o } },
      ]);
    });

    it('dwa usunięcia naraz: jeden wpis', async () => {
      const k = await zeZdjecia(SAMA);
      const u = await jako('wlasciciel', SAMA);
      const wyniki = await Promise.all([1, 2].map(() => u.from('expenses').delete({ count: 'exact' }).eq('id', k)));
      expect(wyniki.map((w) => w.count).sort()).toEqual([0, 1]);
      expect(await wpisyUsuniecia(k)).toHaveLength(1);
    });

    it('koszt z KSeF ze sprawą (pojazd_z_ue_stan nie oddaje wiersza): odmowa, koszt i sprawa zostają', async () => {
      const k = await koszt({ source: 'ksef_inbox', ocr_extracted_data: { pojazd_z_ue: true } });
      expect(await widok('wlasciciel', k)).toEqual([]);
      expect(await usun('wlasciciel', k)).toBe('Koszt powiązany z KSeF pozostaje jako ślad faktury. Możesz wyłączyć go z KPiR.');
      // Z pominięciem akcji: pierwszy odmawia strażnik KSeF z 00127.
      const wprost = await (await jako('wlasciciel')).from('expenses').delete().eq('id', k);
      expect([wprost.error?.code, wprost.error?.message]).toEqual(['42501', 'KSeF expense evidence is server-managed']);
      expect(await jestKoszt(k)).toBe(true);
      expect(await stan(k)).toEqual({ stan: 'czeka', zmienil: null });
    });

    it('klient z inną aktywną firmą nie trafia w koszt: koszt i sprawa zostają', async () => {
      const k = await zeZdjecia();
      const { error, count } = await (await jako('wlasciciel', SAMA)).from('expenses').delete({ count: 'exact' }).eq('id', k);
      expect([error, count]).toEqual([null, 0]);
      expect(await stan(k)).toEqual({ stan: 'czeka', zmienil: null });
    });

    it('zamknięcie przez biuro i usunięcie przez klienta naraz: odmowa albo wpis z osobą, która zamknęła', async () => {
      for (let i = 0; i < 5; i++) {
        const k = await zeZdjecia();
        const [zamkniecie, usuniecie] = await Promise.all([zmien('biuro_a', k, 'zalatwione'), usun('wlasciciel', k)]);
        expect(zamkniecie).toBe('zapisano');
        const wpisy = (await wpisyUsuniecia(k)).map((w) => [w.metadata.stan, w.metadata.zamknal]);
        expect(wpisy).toEqual(usuniecie === 'usunięto' ? [['zalatwione', id.biuro_a]] : []);
        expect(await jestKoszt(k)).toBe(usuniecie !== 'usunięto');
      }
    });

    it('pracownik biura usuwa także czekającą sprawę: wpis mówi, że nikt jej nie zamknął', async () => {
      const k = await zeZdjecia();
      expect(await usun('biuro_a', k)).toBe('usunięto');
      expect(await wpisyUsuniecia(k)).toEqual([
        { user_id: id.biuro_a, metadata: { dokument: 'RE-18', data: '2027-01-18', stan: 'czeka', zamknal: null, zamknieto_o: null } },
      ]);
    });

    it('firma bez biura i biuro bez dostępu do firmy nie blokują, a zwykły koszt znika bez wpisu', async () => {
      expect(await usun('wlasciciel', await zeZdjecia(SAMA), SAMA)).toBe('usunięto');
      const czlonek = (status: string) => admin.from('memberships').update({ status }).eq('organization_id', KLIENT).eq('user_id', id.biuro_a);
      const k = await zeZdjecia();
      expect((await czlonek('suspended')).error).toBeNull();
      try {
        expect(await usun('wlasciciel', k)).toBe('usunięto');
      } finally {
        await czlonek('active');
      }
      expect(await wpisyUsuniecia(k)).toHaveLength(1);
      const zwykly = await koszt();
      expect(await usun('wlasciciel', zwykly)).toBe('usunięto');
      expect(await wpisyUsuniecia(zwykly)).toEqual([]);
    });

    it('usunięcie całej firmy z biurem i czekającą sprawą przechodzi', async () => {
      const firma = await zapisz('tenants', { nip: '9930000127', name: 'Firma do usunięcia' });
      await zapisz('memberships', { organization_id: firma, user_id: id.biuro_a, role: 'accountant', status: 'active' });
      await zapisz('biuro_klienci', { biuro_id: BIURO_A, tenant_id: firma, rodzaj: 'dzialalnosc' });
      const k = await zeZdjecia(firma);
      expect((await admin.from('tenants').delete().eq('id', firma)).error).toBeNull();
      expect([await jestKoszt(k), await stan(k)]).toEqual([false, null]);
    });

    it('po usunięciu konta osoby, która zamknęła sprawę, wpis nie ma jej identyfikatora, a dokument zostaje', async () => {
      const k = await zeZdjecia();
      await zmien('biuro_a', k, 'zalatwione');
      await usun('wlasciciel', k);
      expect(await dziennik(k)).toEqual([[id.biuro_a, { z: 'czeka', na: 'zalatwione' }]]);
      expect((await admin.rpc('anonymize_user_audit_logs', { p_user_id: id.biuro_a })).error).toBeNull();
      // Własne wpisy tej osoby czyści jak w 00052.
      expect(await dziennik(k)).toEqual([[null, { anonymized_at: expect.any(String), reason: 'gdpr_user_deletion' }]]);
      expect(await wpisyUsuniecia(k)).toEqual([
        { user_id: id.wlasciciel, metadata: expect.objectContaining({ dokument: 'RE-18', stan: 'zalatwione', zamknal: null }) },
      ]);
    });
  });
});
