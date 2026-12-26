import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajPojazdyZUe } from '@/lib/expenses/pojazd-z-ue';
import { kosztyBezSrodkow, type KosztDoProgu } from '@/lib/expenses/srodek-trwaly-dane';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00268 na prawdziwej bazie (Z-106): kto decyduje, czy zakup powyżej 10 000 zł to środek trwały.
 * KLIENT ma biuro A, SAMA nie ma biura, OBCY jest klientem biura B. „ksiegowa” nie pracuje w żadnym biurze.
 */
const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() && process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() && process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const opcje = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey, opcje) : (null as unknown as SupabaseClient);

const uuid = (n: number) => `01060106-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO_A, BIURO_B, KLIENT, SAMA, OBCY] = [uuid(901), uuid(902), uuid(1), uuid(2), uuid(3)] as const;
const FIRMY = [KLIENT, SAMA, OBCY];
const PASS = 'RlsSrodek2027Aa!';
const OSOBY = ['wlasciciel', 'administrator', 'pracownik', 'biuro_a', 'biuro_b', 'ksiegowa'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const SKALA: WersjaProfilu = { id: 'p', validFrom: '2026-01-01', forma: 'skala', stawkaDomyslna: null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false };

const sesje = new Map<string, SupabaseClient>();
async function jako(osoba: Osoba, firma: string): Promise<SupabaseClient> {
  const klucz = `${osoba}|${firma}`;
  const gotowa = sesje.get(klucz);
  if (gotowa) return gotowa;
  const c = createClient(environment!.url, environment!.anonKey, { ...opcje, global: { headers: { 'x-active-org': firma } } });
  const { error } = await c.auth.signInWithPassword({ email: `rls-srodek-${osoba}@ksef-saas.test`, password: PASS });
  if (error) throw error;
  sesje.set(klucz, c);
  return c;
}
async function konto(osoba: Osoba): Promise<string> {
  const email = `rls-srodek-${osoba}@ksef-saas.test`;
  const nowe = await admin.auth.admin.createUser({ email, password: PASS, email_confirm: true });
  if (nowe.data.user) return nowe.data.user.id;
  const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  const jest = data?.users.find((u) => u.email === email);
  if (error || !jest) throw error ?? nowe.error;
  return jest.id;
}
async function zapisz(tabela: string, wiersz: Record<string, unknown>): Promise<string> {
  const nowy = { id: randomUUID(), ...wiersz };
  const { error } = await admin.from(tabela).insert(nowy);
  if (error) throw new Error(`${tabela}: ${error.message}`);
  return nowy.id;
}
const koszt = (tenant: string, pola: Record<string, unknown> = {}) =>
  zapisz('expenses', {
    tenant_id: tenant, created_by: id.wlasciciel, source: 'ksef_inbox', seller_name: 'Serwery sp. z o.o.', document_number: 'FV/12',
    issue_date: '2027-01-12', net_amount: 12_000, vat_amount: 2_760, gross_amount: 14_760, vat_deductible_amount: 2_760, ...pola,
  });
async function decyduj(osoba: Osoba, firma: string, expense: string, decyzja: string, brutto = 14_760): Promise<string> {
  const { data, error } = await (await jako(osoba, firma)).rpc('srodek_trwaly_zapisz', { p_expense_id: expense, p_decyzja: decyzja, p_brutto: brutto });
  return error ? (error.code ?? error.message) : (data as string);
}
async function prawo(osoba: Osoba, firma: string, expense: string): Promise<unknown[]> {
  const { data, error } = await (await jako(osoba, firma)).rpc('srodek_trwaly_prawo', { p_expense_id: expense });
  if (error) throw error;
  return (data as Record<string, unknown>[]).flatMap((w) => [w.ma_biuro, w.moze]);
}
async function zapisane(expense: string) {
  const { data, error } = await admin.from('pojazdy_z_ue').select('stan, srodek_trwaly, srodek_trwaly_zmienil').eq('expense_id', expense).maybeSingle();
  if (error) throw error;
  return data;
}
async function dziennik(expense: string): Promise<unknown[]> {
  const { data, error } = await admin.from('audit_logs').select('user_id, metadata').eq('entity_id', expense).eq('action', 'expense.fixed_asset_decided').order('created_at');
  if (error) throw error;
  return data.map((w) => [w.user_id, w.metadata]);
}
async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]);
  await admin.from('expenses').delete().in('tenant_id', FIRMY);
  await admin.from('invoices').delete().in('tenant_id', FIRMY);
  await admin.from('memberships').delete().in('organization_id', FIRMY);
}

describe.skipIf(!hasDatabase)('decyzja o środku trwałym na prawdziwej bazie', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await konto(o);
    await sprzatnij();
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    const firmy = await admin.from('tenants').upsert([
      { id: KLIENT, nip: '1060000014', name: 'Klient biura A' }, { id: SAMA, nip: '1060000020', name: 'Firma bez biura' }, { id: OBCY, nip: '1060000037', name: 'Klient biura B' },
    ]);
    if (firmy.error) throw firmy.error;
    const czlonkowie: [string, Osoba, string][] = [
      [KLIENT, 'wlasciciel', 'owner'], [KLIENT, 'administrator', 'admin'], [KLIENT, 'pracownik', 'member'], [KLIENT, 'biuro_a', 'accountant'], [KLIENT, 'ksiegowa', 'accountant'],
      [SAMA, 'wlasciciel', 'owner'], [SAMA, 'administrator', 'admin'], [SAMA, 'pracownik', 'member'], [SAMA, 'ksiegowa', 'accountant'], [OBCY, 'biuro_b', 'accountant'],
    ];
    for (const [firma, osoba, role] of czlonkowie) await zapisz('memberships', { organization_id: firma, user_id: id[osoba], role, status: 'active' });
    for (const [biuro, osoba, firma] of [[BIURO_A, 'biuro_a', KLIENT], [BIURO_B, 'biuro_b', OBCY]] as const) {
      await zapisz('biura', { id: biuro, nazwa: `Biuro testowe ${osoba}` });
      await zapisz('biuro_pracownicy', { biuro_id: biuro, user_id: id[osoba], rola: 'pracownik' });
      await zapisz('biuro_klienci', { biuro_id: biuro, tenant_id: firma, rodzaj: 'dzialalnosc' });
    }
  }, 60_000);
  beforeEach(async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    await admin.from('expenses').delete().in('tenant_id', FIRMY);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await sprzatnij();
  });

  it('w firmie z biurem decyduje tylko jego pracownik, także przy koszcie z KSeF', async () => {
    const k = await koszt(KLIENT);
    for (const osoba of ['wlasciciel', 'administrator', 'ksiegowa', 'pracownik'] as const) {
      expect(await prawo(osoba, KLIENT, k)).toEqual([true, false]);
      expect(await decyduj(osoba, KLIENT, k, 'zwykly_koszt')).toBe('42501');
    }
    expect(await zapisane(k)).toBeNull();
    expect(await prawo('biuro_a', KLIENT, k)).toEqual([true, true]);
    expect(await decyduj('biuro_a', KLIENT, k, 'zwykly_koszt')).toBe('zapisano');
    expect(await zapisane(k)).toEqual({ stan: 'zwykly', srodek_trwaly: 'zwykly_koszt', srodek_trwaly_zmienil: id.biuro_a });
  });

  it('w firmie bez biura decyduje właściciel i administrator, a zmiana decyzji zostawia ślad', async () => {
    const k = await koszt(SAMA);
    for (const osoba of ['ksiegowa', 'pracownik'] as const) expect(await decyduj(osoba, SAMA, k, 'srodek_trwaly')).toBe('42501');
    expect(await decyduj('wlasciciel', SAMA, k, 'zwykly_koszt')).toBe('zapisano');
    expect(await decyduj('administrator', SAMA, k, 'srodek_trwaly')).toBe('zapisano');
    expect(await dziennik(k)).toEqual([[id.wlasciciel, { z: null, na: 'zwykly_koszt', brutto: 14_760 }], [id.administrator, { z: 'zwykly_koszt', na: 'srodek_trwaly', brutto: 14_760 }]]);
  });

  it('inna firma, inne biuro, zła wartość i zapis wprost do tabeli: odmowa bez zapisu', async () => {
    const k = await koszt(KLIENT);
    expect(await decyduj('biuro_b', OBCY, k, 'zwykly_koszt')).toBe('42501');
    expect(await decyduj('wlasciciel', SAMA, k, 'zwykly_koszt')).toBe('42501');
    expect(await prawo('biuro_b', OBCY, k)).toEqual([]);
    expect(await decyduj('biuro_a', KLIENT, k, 'czeka')).toBe('22023');
    expect((await (await jako('wlasciciel', KLIENT)).from('pojazdy_z_ue').insert({ expense_id: k, tenant_id: KLIENT, srodek_trwaly: 'zwykly_koszt' })).error?.code).toBe('42501');
    expect(await zapisane(k)).toBeNull();
    // Wiersz już jest: wprost nie zmieni go nikt, także pracownik biura.
    await decyduj('biuro_a', KLIENT, k, 'zwykly_koszt');
    for (const osoba of ['wlasciciel', 'pracownik', 'biuro_a'] as const) {
      expect((await (await jako(osoba, KLIENT)).from('pojazdy_z_ue').update({ srodek_trwaly: 'srodek_trwaly' }).eq('expense_id', k)).error?.code).toBe('42501');
    }
    expect(await zapisane(k)).toMatchObject({ srodek_trwaly: 'zwykly_koszt', srodek_trwaly_zmienil: id.biuro_a });
  });

  it('dwa kliknięcia naraz zostawiają jeden stan i jeden wpis, a kwota zmieniona po otwarciu strony to odmowa', async () => {
    const k = await koszt(SAMA);
    const wyniki = await Promise.all((['wlasciciel', 'administrator', 'wlasciciel'] as const).map((o) => decyduj(o, SAMA, k, 'zwykly_koszt')));
    expect(wyniki.sort()).toEqual(['bez_zmian', 'bez_zmian', 'zapisano']);
    expect(await dziennik(k)).toHaveLength(1);
    await admin.from('expenses').update({ gross_amount: 20_000 }).eq('id', k);
    expect(await decyduj('wlasciciel', SAMA, k, 'zwykly_koszt')).toBe('zmienione');
    expect(await dziennik(k)).toHaveLength(1);
    expect(await decyduj('wlasciciel', SAMA, k, 'zwykly_koszt', 20_000)).toBe('zapisano');
  });

  it('sprawa samochodu z innego kraju UE: decyzja jej nie zamyka, a sama sprawa nie jest decyzją', async () => {
    const k = await koszt(SAMA, { source: 'ocr_photo', ocr_extracted_data: { pojazd_z_ue: true } });
    expect(await zapisane(k)).toMatchObject({ stan: 'czeka', srodek_trwaly: null });
    expect(await decyduj('wlasciciel', SAMA, k, 'zwykly_koszt')).toBe('zapisano');
    expect(await zapisane(k)).toMatchObject({ stan: 'czeka', srodek_trwaly: 'zwykly_koszt' });
    expect(await czytajPojazdyZUe(await jako('wlasciciel', SAMA), SAMA, '2027-01-01', '2027-01-31')).toHaveLength(1);
  });

  it('odwrotna kolejność: po decyzji sprawa samochodu z innego kraju UE dalej powstaje, a decyzja zostaje', async () => {
    const k = await koszt(SAMA, { source: 'ocr_photo' });
    const u = await jako('wlasciciel', SAMA);
    const naEkranie = async () => (await u.rpc('pojazd_z_ue_stan', { p_expense_id: k })).data;
    const przed = await naEkranie();
    expect(await decyduj('wlasciciel', SAMA, k, 'zwykly_koszt')).toBe('zapisano');
    expect(przed).toMatchObject([{ stan: 'zwykly' }]);
    expect(await naEkranie()).toEqual(przed);
    const oznacz = async (stan: string) => (await u.rpc('pojazd_z_ue_zapisz', { p_expense_id: k, p_stan: stan })).data;
    expect(await oznacz('czeka')).toBe('zapisano');
    expect(await zapisane(k)).toMatchObject({ stan: 'czeka', srodek_trwaly: 'zwykly_koszt' });
    expect(await czytajPojazdyZUe(u, SAMA, '2027-01-01', '2027-01-31')).toMatchObject([{ expenseId: k, stan: 'czeka' }]);
    expect(await oznacz('zalatwione')).toBe('zapisano');
    expect(await decyduj('wlasciciel', SAMA, k, 'srodek_trwaly')).toBe('zapisano');
    expect(await zapisane(k)).toMatchObject({ stan: 'zalatwione', srodek_trwaly: 'srodek_trwaly' });
  });

  it('ta sama decyzja po nowszej, innej decyzji przy innym koszcie firmy to nowa decyzja, z osobą i dziennikiem', async () => {
    const [serwer, korekta] = [await koszt(SAMA), await koszt(SAMA, { document_number: 'KOR/1', net_amount: -1_000, vat_amount: -230, gross_amount: -1_230, vat_deductible_amount: -230 })];
    expect(await decyduj('wlasciciel', SAMA, korekta, 'zwykly_koszt', -1_230)).toBe('zapisano');
    expect(await decyduj('wlasciciel', SAMA, serwer, 'srodek_trwaly')).toBe('zapisano');
    expect(await decyduj('administrator', SAMA, korekta, 'zwykly_koszt', -1_230)).toBe('zapisano');
    expect((await dziennik(korekta)).slice(1)).toEqual([[id.administrator, { z: 'zwykly_koszt', na: 'zwykly_koszt', brutto: -1_230 }]]);
    expect(await zapisane(korekta)).toMatchObject({ srodek_trwaly_zmienil: id.administrator });
    expect(await decyduj('administrator', SAMA, korekta, 'zwykly_koszt', -1_230)).toBe('bez_zmian');
  });

  it('usunięcie kosztu z samą decyzją zostawia własny wpis, a po sprawie samochodu wpis o samochodzie (00289)', async () => {
    const u = await jako('wlasciciel', SAMA);
    const wpisyPoUsunieciu = async (sprawa: readonly string[]) => {
      const k = await koszt(SAMA, { source: 'ocr_photo' });
      // Druga decyzja nie rusza czasu sprawy samochodu, po którym rozpoznaje ją 00289.
      for (const d of ['srodek_trwaly', 'zwykly_koszt']) expect(await decyduj('wlasciciel', SAMA, k, d)).toBe('zapisano');
      for (const p_stan of sprawa) expect((await u.rpc('pojazd_z_ue_zapisz', { p_expense_id: k, p_stan })).data).toBe('zapisano');
      const { error, count } = await u.from('expenses').delete({ count: 'exact' }).eq('id', k);
      expect([error, count]).toEqual([null, 1]);
      const wpisy = await admin.from('audit_logs').select('user_id, action, metadata').eq('entity_id', k).like('action', '%_deleted');
      return wpisy.data?.map((w) => [w.user_id === id.wlasciciel, w.action, w.metadata.stan ?? w.metadata.decyzja]);
    };
    expect(await wpisyPoUsunieciu([])).toEqual([[true, 'expense.fixed_asset_deleted', 'zwykly_koszt']]);
    expect(await wpisyPoUsunieciu(['czeka'])).toEqual([[true, 'expense.eu_vehicle_deleted', 'czeka']]);
    expect(await wpisyPoUsunieciu(['czeka', 'zwykly'])).toEqual([[true, 'expense.eu_vehicle_deleted', 'zwykly']]);
    // Sprawa samochodu nie powstaje od razu jako „zwykly”: bez wiersza to już ten stan, więc nic się nie zapisuje.
    const bezSprawy = await koszt(SAMA, { source: 'ocr_photo' });
    expect((await u.rpc('pojazd_z_ue_zapisz', { p_expense_id: bezSprawy, p_stan: 'zwykly' })).data).toBe('bez_zmian');
    expect(await zapisane(bezSprawy)).toBeNull();
  });

  it('kategorię i kwoty kosztu powyżej 10 000 zł zmienia tylko osoba, która decyduje, także wprost w tabeli (00289)', async () => {
    const wprost = async (osoba: Osoba, firma: string, pola: Record<string, unknown>, zmiana: Record<string, unknown>) => {
      const k = await koszt(firma, { source: 'ocr_photo', category_label: 'Energia', kpir_column: 'col_13', categorization_method: 'ai_claude', ...pola });
      const { error } = await (await jako(osoba, firma)).from('expenses').update(zmiana).eq('id', k);
      // Po HINT program poznaje tę odmowę (`reviewExpense`).
      if (error) expect(error).toMatchObject({ code: '42501', hint: 'koszt_powyzej_progu' });
      return error?.message ?? 'zapisano';
    };
    const uslugi = { category_label: 'Usługi obce', categorization_method: 'manual' };
    const maly = { net_amount: 5_000, vat_amount: 1_150, gross_amount: 6_150 };
    const klienta = async (pola: Record<string, unknown>, zmiana: Record<string, unknown>) => wprost('wlasciciel', KLIENT, pola, zmiana);
    // Bez modułu i formy opodatkowania reguły nie ma.
    expect(await klienta({}, uslugi)).toBe('zapisano');
    for (const firma of [KLIENT, SAMA]) {
      await admin.from('tenant_feature_flags').upsert({ tenant_id: firma, ksiegowosc_enabled: true });
      await zapisz('tax_profiles', { tenant_id: firma, valid_from: '2026-01-01', forma: 'skala', zus_etap: 'pelny' });
    }
    try {
      for (const osoba of ['wlasciciel', 'pracownik', 'ksiegowa'] as const) expect(await wprost(osoba, KLIENT, {}, uslugi)).toContain('zmienia biuro rachunkowe,');
      for (const osoba of ['pracownik', 'ksiegowa'] as const) expect(await wprost(osoba, SAMA, {}, uslugi)).toContain('zmienia właściciel albo administrator firmy,');
      expect([await wprost('biuro_a', KLIENT, {}, uslugi), await wprost('wlasciciel', SAMA, {}, uslugi)]).toEqual(['zapisano', 'zapisano']);
      for (const [pola, zmiana] of [
        [{ ...uslugi, ...maly }, { net_amount: 12_000, vat_amount: 2_760, gross_amount: 14_760 }],
        [{ ...uslugi, issue_date: '2026-12-31' }, { issue_date: '2027-01-02' }],
        [{ ...uslugi, is_deductible: false }, { is_deductible: true }],
        [{ gross_amount: 9_999 }, uslugi],
        [{}, { ...uslugi, categorization_method: null }],
        [{ is_deductible: false }, uslugi],
        [{ kpir_column: 'col_10', categorization_method: 'learned' }, { seller_name: 'Hurtownia X' }],
        [{}, { issue_date: '2026-12-31' }],
        [{ is_deductible: false }, { issue_date: '2026-12-31' }],
        [{}, maly],
        [{}, { net_amount: 9_900 }],
        [{ ocr_extracted_data: { currency: 'AED', fx: { mid: 1 } } }, maly],
        [{}, { kpir_column: 'col_10', categorization_method: 'learned' }],
      ]) expect(await klienta(pola!, zmiana!)).toContain('zmienia biuro rachunkowe,');
      for (const [pola, zmiana] of [
        [{}, { notes: 'x', is_reviewed: true }], [uslugi, { notes: 'x' }], [uslugi, { is_deductible: false }], [maly, uslugi], [{ issue_date: '2026-12-31' }, uslugi],
        [{}, { is_deductible: false }], [{}, { seller_name: 'Serwery S.A.' }], [{ is_deductible: false, ocr_extracted_data: { currency: 'AED', fx: null } }, { ...maly, is_deductible: true, ocr_extracted_data: { currency: 'AED', fx: null, pln_confirmation: { confirmed_by: 'x' } } }],
      ]) expect(await klienta(pola!, zmiana!)).toBe('zapisano');
      // Usunięcie: ten sam zakup wpisany od nowa ręcznie z inną kategorią też ominąłby decyzję.
      const usun = async (osoba: Osoba, firma: string, pola: Record<string, unknown> = {}) => {
        const { error, count } = await (await jako(osoba, firma)).from('expenses').delete({ count: 'exact' }).eq('id', await koszt(firma, { source: 'ocr_photo', ...pola }));
        return error ? [error.code, error.hint, error.message] : count;
      };
      expect(await usun('wlasciciel', KLIENT)).toEqual(['P0001', 'koszt_powyzej_progu', 'Koszt powyżej 10 000 zł usuwa biuro rachunkowe, bo od tego może zależeć, czy to środek trwały.']);
      expect(await usun('pracownik', SAMA)).toContain('koszt_powyzej_progu');
      expect([await usun('biuro_a', KLIENT), await usun('wlasciciel', SAMA), await usun('wlasciciel', KLIENT, maly), await usun('wlasciciel', KLIENT, { issue_date: '2026-12-31' })]).toEqual([1, 1, 1, 1]);
      await admin.from('tax_profiles').update({ forma: 'ryczalt', stawka_domyslna: 1200 }).eq('tenant_id', KLIENT);
      expect(await klienta({}, uslugi)).toBe('zapisano');
    } finally {
      await admin.from('tax_profiles').delete().in('tenant_id', FIRMY);
      await admin.from('tenant_feature_flags').delete().in('tenant_id', FIRMY);
    }
  }, 30_000);

  it('koszt wpisany od razu ręcznie jako „Usługi obce” wchodzi do KPiR bez pytania, także w firmie z biurem, a rzecz czeka na biuro', async () => {
    const klient = await jako('wlasciciel', KLIENT);
    const wpisz = async (p_document_number: string, p_category_label: string) => {
      const { error } = await klient.rpc('expense_create_manual', {
        p_seller_name: 'Serwery sp. z o.o.', p_seller_nip: null, p_document_type: 'invoice', p_document_number, p_issue_date: '2026-12-01', p_net_amount: 12_000, p_vat_amount: 2_760,
        p_gross_amount: 14_760, p_vat_deductible_amount: 2_760, p_kpir_column: 'col_13', p_category_label, p_notes: null, p_is_deductible: true,
      });
      if (error) throw error;
    };
    await wpisz('FV/usluga', 'Usługi obce');
    await wpisz('FV/serwer', 'Pozostałe wydatki');
    // Baza nie przyjmuje ręcznego kosztu z datą z przyszłości, a próg działa od 2027 r., więc datę przestawia klucz serwera.
    expect((await admin.from('expenses').update({ issue_date: '2027-01-12' }).eq('tenant_id', KLIENT)).error).toBeNull();
    const { data, error } = await klient.from('expenses').select('*').eq('tenant_id', KLIENT);
    if (error) throw error;
    const w = await kosztyBezSrodkow(klient, KLIENT, data as (KosztDoProgu & { document_number: string | null })[], [SKALA]);
    expect(w.koszty.map((k) => k.document_number)).toEqual(['FV/usluga']);
    expect(w.braki.map((b) => [b.dokument, b.komunikat.includes('Decyduje biuro rachunkowe.')])).toEqual([['FV/serwer', true]]);
  });

  it('korekta z KSeF po „środek trwały”: czeka na własną decyzję, także ujemna i podnosząca cenę', async () => {
    const serwer = await koszt(SAMA, { source: 'ocr_photo' });
    await decyduj('wlasciciel', SAMA, serwer, 'srodek_trwaly');
    const u = await jako('wlasciciel', SAMA);
    const faktura = await zapisz('invoices', {
      tenant_id: SAMA, direction: 'incoming', origin: 'ksef_inbox', internal_number: 'KOR/2', invoice_type: 'VAT', issue_date: '2027-03-02', currency: 'PLN',
      net_total: 500, vat_total: 115, gross_total: 615, fa3_data: { invoiceType: 'Kor' }, ksef_status: 'accepted', ksef_environment: 'test',
    });
    const minus = await koszt(SAMA, { document_number: 'KOR/1', issue_date: '2027-03-01', net_amount: -1_000, vat_amount: -230, gross_amount: -1_230, vat_deductible_amount: -230 });
    await koszt(SAMA, { document_number: 'KOR/2', issue_date: '2027-03-02', net_amount: 500, vat_amount: 115, gross_amount: 615, vat_deductible_amount: 115, ksef_invoice_id: faktura });
    const odczyt = async () => {
      const { data, error } = await u.from('expenses').select('*').eq('tenant_id', SAMA).gte('issue_date', '2027-03-01').order('issue_date');
      if (error) throw error;
      const w = await kosztyBezSrodkow(u, SAMA, data as (KosztDoProgu & { document_number: string | null })[], [SKALA]);
      return [w.koszty.length, w.braki.map((b) => b.dokument)];
    };
    expect(await odczyt()).toEqual([0, ['KOR/1', 'KOR/2']]);
    expect(await decyduj('wlasciciel', SAMA, minus, 'srodek_trwaly', -1_230)).toBe('zapisano');
    expect(await odczyt()).toEqual([0, ['KOR/2']]);
    // Zakup zmienia decyzję po korekcie: korekta czeka od nowa, a ta sama odpowiedź drugi raz ją zamyka.
    expect(await decyduj('wlasciciel', SAMA, minus, 'zwykly_koszt', -1_230)).toBe('zapisano');
    await decyduj('wlasciciel', SAMA, serwer, 'zwykly_koszt');
    await decyduj('wlasciciel', SAMA, serwer, 'srodek_trwaly');
    expect(await odczyt()).toEqual([0, ['KOR/1', 'KOR/2']]);
    expect(await decyduj('administrator', SAMA, minus, 'zwykly_koszt', -1_230)).toBe('zapisano');
    expect(await odczyt()).toEqual([1, ['KOR/2']]);
  }, 30_000);
});
