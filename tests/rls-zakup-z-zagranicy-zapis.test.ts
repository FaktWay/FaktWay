import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { czytajZakupyZZagranicy, czytajZapisZakupu, odmowPrzyZakupieZZagranicy } from '@/lib/expenses/zakup-z-zagranicy';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00262 na prawdziwej bazie (Z-101): kto zapisuje, czy sprzedawca jest spoza Polski, i dzień usługi.
 * KLIENT ma biuro, SAMA nie ma. „ksiegowa” jest w firmie KLIENT, ale nie w jego biurze.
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

const uuid = (n: number) => `01010262-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO, KLIENT, SAMA] = [uuid(901), uuid(1), uuid(2)] as const;
const FIRMY = [KLIENT, SAMA];
const PASS = 'RlsZakupy2027Aa!';
const OSOBY = ['wlasciciel', 'administrator', 'pracownik', 'biuro', 'ksiegowa'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const email = (o: string) => `rls-zakupy-${o}@ksef-saas.test`;

const sesje = new Map<string, SupabaseClient>();
async function jako(osoba: Osoba, firma: string): Promise<SupabaseClient> {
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
async function wstaw(tabela: string, wiersz: Record<string, unknown>): Promise<string> {
  const nowy = { id: randomUUID(), ...wiersz };
  const { error } = await admin.from(tabela).insert(nowy);
  if (error) throw new Error(`${tabela}: ${error.message}`);
  return nowy.id;
}
const koszt = (firma: string, pola: Record<string, unknown> = {}) =>
  wstaw('expenses', {
    tenant_id: firma, created_by: id.wlasciciel, source: 'manual', seller_name: 'Ads Ireland Ltd', document_number: 'IE-77',
    issue_date: '2027-01-12', net_amount: 850, vat_amount: 0, gross_amount: 850, ...pola,
  });
async function zapisz(osoba: Osoba, expense: string, firma: string, odpowiedz: string | null = 'tak', dzien: string | null = null): Promise<string> {
  const { data, error } = await (await jako(osoba, firma)).rpc('zakup_z_zagranicy_zapisz', { p_expense_id: expense, p_odpowiedz: odpowiedz, p_dzien_uslugi: dzien });
  return error ? (error.code ?? error.message) : (data as string);
}
async function dziennik(expense: string): Promise<unknown[]> {
  const { data, error } = await admin
    .from('audit_logs').select('user_id, metadata').eq('entity_id', expense).eq('action', 'expense.foreign_purchase_changed').order('created_at');
  if (error) throw error;
  return data.map((w) => [w.user_id, w.metadata]);
}
async function sprzatnij() {
  await admin.from('biura').delete().eq('id', BIURO);
  await admin.from('expenses').delete().in('tenant_id', FIRMY);
  await admin.from('memberships').delete().in('organization_id', FIRMY);
}

describe.skipIf(!hasDatabase)('zakup z zagranicy: zapis odpowiedzi na prawdziwej bazie', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await konto(email(o));
    await sprzatnij();
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    const firmy = await admin.from('tenants').upsert([{ id: KLIENT, nip: '1010262010', name: 'Klient biura' }, { id: SAMA, nip: '1010262027', name: 'Firma bez biura' }]);
    if (firmy.error) throw firmy.error;
    for (const firma of FIRMY) {
      for (const [osoba, role] of [['wlasciciel', 'owner'], ['administrator', 'admin'], ['pracownik', 'member'], ['ksiegowa', 'accountant']] as const) {
        await wstaw('memberships', { organization_id: firma, user_id: id[osoba], role, status: 'active' });
      }
    }
    await wstaw('memberships', { organization_id: KLIENT, user_id: id.biuro, role: 'accountant', status: 'active' });
    await wstaw('biura', { id: BIURO, nazwa: 'Biuro testowe' });
    await wstaw('biuro_pracownicy', { biuro_id: BIURO, user_id: id.biuro, rola: 'pracownik' });
    await wstaw('biuro_klienci', { biuro_id: BIURO, tenant_id: KLIENT, rodzaj: 'dzialalnosc' });
  }, 60_000);
  beforeEach(async () => {
    await admin.from('expenses').delete().in('tenant_id', FIRMY);
  });
  afterAll(sprzatnij);

  it.each(['wlasciciel', 'administrator', 'ksiegowa'] as const)('firma bez biura, %s: zapis, zmiana i ślad w dzienniku; ponowienie nic nie zmienia', async (osoba) => {
    const k = await koszt(SAMA);
    expect(await zapisz(osoba, k, SAMA, 'tak', '2026-12-31')).toBe('zapisano');
    expect(await zapisz(osoba, k, SAMA, 'tak', '2026-12-31')).toBe('bez_zmian');
    expect(await zapisz(osoba, k, SAMA, 'nie', null)).toBe('zapisano');
    expect(await czytajZapisZakupu(await jako(osoba, SAMA), k)).toEqual({ odpowiedz: 'nie', dzienUslugi: null });
    const [pierwszy, drugi] = [{ odpowiedz: 'tak', dzien_uslugi: '2026-12-31' }, { odpowiedz: 'nie', dzien_uslugi: null }];
    expect(await dziennik(k)).toEqual([[id[osoba], { z: null, na: pierwszy }], [id[osoba], { z: pierwszy, na: drugi }]]);
  });

  it('firma z biurem: klient i księgowa spoza biura dostają odmowę, pracownik biura zapisuje', async () => {
    const k = await koszt(KLIENT);
    for (const osoba of ['wlasciciel', 'administrator', 'ksiegowa', 'pracownik'] as const) expect(await zapisz(osoba, k, KLIENT)).toBe('42501');
    expect(await dziennik(k)).toEqual([]);
    expect(await zapisz('biuro', k, KLIENT)).toBe('zapisano');
  });

  it('odczyt VAT widzi zapis: koszt z marca z dniem usługi w grudniu, a po odpowiedzi „nie” żaden', async () => {
    const k = await koszt(SAMA, { issue_date: '2027-03-20' });
    await zapisz('wlasciciel', k, SAMA, 'tak', '2026-12-15');
    for (const klient of [await jako('wlasciciel', SAMA), admin]) {
      const grudzien = await czytajZakupyZZagranicy(klient, SAMA, '2026-12-01', '2026-12-31');
      expect(grudzien).toEqual([{ id: k, data: '2027-03-20', dzienUslugi: '2026-12-15', dokument: 'IE-77', rozpoznanie: 'zakup' }]);
      expect(await czytajZakupyZZagranicy(klient, SAMA, '2027-02-01', '2027-02-28')).toEqual([]);
    }
    await zapisz('wlasciciel', k, SAMA, 'nie', '2026-12-15');
    expect(await czytajZakupyZZagranicy(admin, SAMA, '2026-12-01', '2027-03-31')).toEqual([]);
  });

  it.each([[SAMA, 'Rozlicza go księgowa'], [KLIENT, 'Rozlicza go biuro rachunkowe']])('odmowa VAT z sesji i z klucza serwisowego (kolejka eksportu): %s, %s', async (firma, kto) => {
    await koszt(firma, { source: 'ocr_photo', ocr_extracted_data: { currency: 'EUR', seller_country: 'IE' } });
    for (const klient of [await jako('wlasciciel', firma), admin]) {
      await expect(odmowPrzyZakupieZZagranicy(klient, firma, '2027-01-01', '2027-01-31')).rejects.toThrow(kto);
      expect((await odmowPrzyZakupieZZagranicy(klient, firma, '2027-02-01', '2027-02-28')).size).toBe(0);
    }
  });

  it.each(['wlasciciel', 'administrator', 'pracownik', 'ksiegowa', 'biuro'] as const)('kto widzi koszt, widzi też odpowiedź i dzień usługi, więc VAT jest taki sam: %s', async (osoba) => {
    const [zUsluga, zObcymVat] = [await koszt(KLIENT, { issue_date: '2027-03-20' }), await koszt(KLIENT, { vat_amount: 80, gross_amount: 930 })];
    await zapisz('biuro', zUsluga, KLIENT, 'tak', '2026-12-15');
    await zapisz('biuro', zObcymVat, KLIENT, 'obcy_vat');
    const sesja = await jako(osoba, KLIENT);
    // Dostawa w grudniu z fakturą z marca: grudzień, styczeń (15. dzień po miesiącu dostawy) i marzec, ale nie luty.
    for (const [od, doDnia] of [['2026-12-01', '2026-12-31'], ['2027-01-01', '2027-01-31'], ['2027-03-01', '2027-03-31']] as const) {
      await expect(odmowPrzyZakupieZZagranicy(sesja, KLIENT, od, doDnia)).rejects.toThrow('IE-77 z 20.03.2027');
    }
    expect([...(await odmowPrzyZakupieZZagranicy(sesja, KLIENT, '2027-02-01', '2027-02-28'))]).toEqual([zObcymVat]);
  });

  it('kto nie ma dostępu do firmy, nie widzi ani odpowiedzi, ani kosztu, więc VAT bez odpowiedzi nie policzy', async () => {
    const k = await koszt(KLIENT);
    await zapisz('biuro', k, KLIENT);
    const czlonek = (status: string) => admin.from('memberships').update({ status }).eq('organization_id', KLIENT).eq('user_id', id.administrator);
    const sesja = await jako('administrator', KLIENT);
    expect((await czlonek('suspended')).error).toBeNull();
    try {
      for (const tabela of ['expenses', 'zakupy_z_zagranicy']) expect((await sesja.from(tabela).select('id').eq('tenant_id', KLIENT)).data).toEqual([]);
    } finally {
      await czlonek('active');
    }
  });

  it('brak roli, cudza firma, koszt z KSeF i zła odpowiedź: odmowa', async () => {
    const k = await koszt(SAMA);
    expect(await zapisz('pracownik', k, SAMA)).toBe('42501');
    expect(await zapisz('wlasciciel', k, KLIENT)).toBe('42501');
    expect(await zapisz('biuro', k, KLIENT)).toBe('42501');
    expect(await zapisz('wlasciciel', await koszt(SAMA, { source: 'ksef_inbox' }), SAMA)).toBe('42501');
    expect(await zapisz('wlasciciel', k, SAMA, 'moze')).toBe('22023');
    expect(await czytajZapisZakupu(admin, k)).toBeNull();
  });

  it('samochód z UE ma swoją sprawę: odpowiedzi nie zapisuje', async () => {
    const k = await koszt(SAMA, { source: 'ocr_photo', ocr_extracted_data: { pojazd_z_ue: true } });
    expect(await zapisz('wlasciciel', k, SAMA)).toBe('samochod');
    expect(await czytajZapisZakupu(admin, k)).toBeNull();
  });

  it('wprost do tabeli nikt z firmy nie pisze, a inna firma nie widzi wiersza', async () => {
    const k = await koszt(SAMA);
    await zapisz('wlasciciel', k, SAMA);
    const u = await jako('wlasciciel', SAMA);
    expect((await u.from('zakupy_z_zagranicy').update({ odpowiedz: 'nie' }).eq('expense_id', k)).error?.code).toBe('42501');
    expect((await u.from('zakupy_z_zagranicy').insert({ expense_id: await koszt(SAMA), tenant_id: SAMA })).error?.code).toBe('42501');
    expect((await u.from('zakupy_z_zagranicy').delete().eq('expense_id', k)).error?.code).toBe('42501');
    expect(await czytajZapisZakupu(await jako('biuro', KLIENT), k)).toBeNull();
  });

  it('dwa kliknięcia naraz zostawiają jeden wpis w dzienniku', async () => {
    const k = await koszt(SAMA);
    const wyniki = await Promise.all([zapisz('wlasciciel', k, SAMA), zapisz('administrator', k, SAMA), zapisz('ksiegowa', k, SAMA)]);
    expect(wyniki.sort()).toEqual(['bez_zmian', 'bez_zmian', 'zapisano']);
    expect(await dziennik(k)).toHaveLength(1);
  });
});
