import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { czytajOznaczenia, czytajPozaZdrowotna } from '@/lib/ksiegowosc/sprzedaz-majatku';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00252 na prawdziwej bazie (Z-087): oznaczenie sprzedaży rzeczy używanej
 * w firmie. Oznacza i cofa właściciel, administrator i księgowa, w tym
 * pracownik biura; członek z inną rolą i inna firma nie. Każda zmiana ma ślad
 * w audycie, a dwa kliknięcia naraz zostawiają jeden zapis i jeden ślad.
 *
 * `audit_logs` jest tylko do dopisywania (00052): firmy przez upsert, a testy
 * liczą przyrost wpisów.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() && process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() && process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey) : (null as unknown as SupabaseClient);

const FIRMA = '00252252-0000-4000-8000-000000000001';
const INNA = '00252252-0000-4000-8000-000000000002';
const BIURO = '00252252-0000-4000-8000-000000000009';
const FAKTURA = '00252252-0000-4000-8000-0000000000a1';
const KOREKTA = '00252252-0000-4000-8000-0000000000a2';
const ZAKUP = '00252252-0000-4000-8000-0000000000a4';
const WPIS = '00252252-0000-4000-8000-0000000000b1';
const PASS = 'RlsMajatekPass2026Aa!';
const OSOBY = ['owner', 'admin', 'ksiegowa', 'biuro', 'czlonek', 'obcy'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const klienci = {} as Record<Osoba, SupabaseClient>;
const email = (o: Osoba) => `rls-majatek-${o}@ksef-saas.test`;

async function zapewnijOsobe(adres: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const jest = data.users.find((u) => u.email?.toLowerCase() === adres);
    if (jest) return jest.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email: adres, password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

async function zaloguj(osoba: Osoba, firma: string): Promise<SupabaseClient> {
  const client = createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { 'x-active-org': firma } },
  });
  const { error } = await client.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error) throw error;
  return client;
}

const bezBledu = ({ error }: { error: unknown }) => {
  if (error) throw error;
};

const oznacz = async (osoba: Osoba, z: { faktura?: string; wpis?: string; firma?: string; oznacz?: boolean }) => {
  const { data, error } = await klienci[osoba].rpc('sprzedaz_majatku_oznacz', {
    p_firma: z.firma ?? FIRMA, p_faktura: z.faktura ?? null, p_wpis: z.wpis ?? null, p_oznacz: z.oznacz ?? true,
  });
  if (error) throw error;
  return data as { status: string; code?: string };
};

async function wBazie() {
  const { data, error } = await admin.from('sprzedaz_majatku').select('tenant_id, invoice_id, ledger_entry_id, oznaczyl').eq('tenant_id', FIRMA).order('invoice_id');
  if (error) throw error;
  return data;
}

async function slady() {
  const { data, error } = await admin.from('audit_logs').select('id, user_id, action, entity_type, entity_id, metadata').eq('tenant_id', FIRMA).like('action', 'asset_sale.%').order('created_at');
  if (error) throw error;
  return data;
}
/** Ślady dopisane przez `co`. */
async function noweSlady(co: () => Promise<unknown>) {
  const przed = new Set((await slady()).map((s) => s.id));
  await co();
  return (await slady()).filter((s) => !przed.has(s.id)).map(({ id: _id, ...reszta }) => reszta);
}

async function sprzatnij() {
  bezBledu(await admin.from('sprzedaz_majatku').delete().in('tenant_id', [FIRMA, INNA]));
  bezBledu(await admin.from('ledger_manual_entries').delete().in('tenant_id', [FIRMA, INNA]));
  for (const f of [KOREKTA, FAKTURA, ZAKUP]) bezBledu(await admin.from('invoices').delete().eq('id', f));
  bezBledu(await admin.from('biura').delete().eq('id', BIURO));
  bezBledu(await admin.from('memberships').delete().in('organization_id', [FIRMA, INNA]));
}

const faktura = (nr: string, idFaktury: string, reszta: Record<string, unknown> = {}) => ({
  id: idFaktury, tenant_id: FIRMA, direction: 'outgoing', origin: 'app', internal_number: nr, invoice_type: 'VAT', invoice_kind: 'regular', issue_date: '2026-10-01',
  seller_nip: '9480000050', buyer_nip: '9480000050', gross_total: 1230, net_total: 1000, vat_total: 230, currency: 'PLN', ksef_status: 'draft',
  fa3_data: { internalNumber: nr, type: 'VAT' }, seller_data: { nip: '9480000050' }, buyer_data: { nip: '9480000050', name: 'Kontrahent testowy' }, ...reszta,
});

/** Korektę przyjmuje baza tylko do faktury przyjętej w KSeF (00118). */
const PRZYJETA = { ksef_status: 'accepted', ksef_environment: 'test', xml_storage_path: 'x.xml', ksef_number: '9480000050-20261001-000000000252-00' };

describe.skipIf(!hasDatabase)('00252: sprzedaż rzeczy używanej w firmie na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await zapewnijOsobe(email(o));
    await sprzatnij();
    bezBledu(await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }));
    bezBledu(await admin.from('tenants').upsert([{ id: FIRMA, nip: '9480000050', name: 'Firma 00252' }, { id: INNA, nip: '9480000067', name: 'Inna firma 00252' }]));
    const czlonek = (organization_id: string, o: Osoba, role: string) => ({ organization_id, user_id: id[o], role, status: 'active' });
    bezBledu(
      await admin.from('memberships').insert([
        czlonek(FIRMA, 'owner', 'owner'), czlonek(FIRMA, 'admin', 'admin'), czlonek(FIRMA, 'ksiegowa', 'accountant'),
        czlonek(FIRMA, 'biuro', 'accountant'), czlonek(FIRMA, 'czlonek', 'member'), czlonek(INNA, 'obcy', 'owner'),
      ]),
    );
    bezBledu(await admin.from('biura').insert([{ id: BIURO, nazwa: 'Biuro testowe 00252' }]));
    bezBledu(await admin.from('biuro_pracownicy').insert([{ biuro_id: BIURO, user_id: id.biuro, rola: 'wlasciciel' }]));
    bezBledu(await admin.from('biuro_klienci').insert([{ biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }]));
    bezBledu(await admin.from('invoices').insert(faktura('FV/1', FAKTURA, PRZYJETA)));
    bezBledu(await admin.from('invoices').insert(faktura('KOR/1', KOREKTA, { invoice_type: 'KOR', invoice_kind: 'correction', parent_invoice_id: FAKTURA, correction_reason: 'test', correction_type: 'before_after' })));
    bezBledu(await admin.from('invoices').insert(faktura('Z/1', ZAKUP, { direction: 'incoming' })));
    bezBledu(await admin.from('ledger_manual_entries').insert({ id: WPIS, tenant_id: FIRMA, rodzaj: 'inny', data_przychodu: '2026-05-20', dokument: 'Umowa 1', kwota_gr: 4_000_000, stawka_pb: 300 }));
    for (const o of OSOBY) klienci[o] = await zaloguj(o, o === 'obcy' ? INNA : FIRMA);
  }, 60_000);

  beforeEach(async () => bezBledu(await admin.from('sprzedaz_majatku').delete().eq('tenant_id', FIRMA)));
  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it.each([['owner', 'owner'], ['admin', 'admin'], ['ksiegowa', 'accountant'], ['biuro', 'accountant']] as const)('%s oznacza i cofa fakturę i wpis, ze śladem w audycie', async (osoba, role) => {
    const dodane = await noweSlady(async () => {
      expect(await oznacz(osoba, { faktura: FAKTURA })).toEqual({ status: 'marked' });
      expect(await oznacz(osoba, { wpis: WPIS })).toEqual({ status: 'marked' });
      expect(await wBazie()).toEqual([
        { tenant_id: FIRMA, invoice_id: FAKTURA, ledger_entry_id: null, oznaczyl: id[osoba] },
        { tenant_id: FIRMA, invoice_id: null, ledger_entry_id: WPIS, oznaczyl: id[osoba] },
      ]);
      expect(await oznacz(osoba, { faktura: FAKTURA, oznacz: false })).toEqual({ status: 'unmarked' });
      expect((await wBazie()).map((w) => w.ledger_entry_id)).toEqual([WPIS]);
      expect(await oznacz(osoba, { wpis: WPIS, oznacz: false })).toEqual({ status: 'unmarked' });
    });
    expect(await wBazie()).toEqual([]);
    const slad = (action: string, entity_type: string, entity_id: string) => ({ user_id: id[osoba], action: `asset_sale.${action}`, entity_type, entity_id, metadata: { role } });
    expect(dodane).toEqual([
      slad('marked', 'invoice', FAKTURA), slad('marked', 'ledger_manual_entry', WPIS), slad('unmarked', 'invoice', FAKTURA), slad('unmarked', 'ledger_manual_entry', WPIS),
    ]);
  });

  it('członek z inną rolą i inna firma nie oznaczą ani nie cofną', async () => {
    await oznacz('owner', { faktura: FAKTURA });
    const dodane = await noweSlady(async () => {
      for (const zmiana of [{ wpis: WPIS }, { faktura: FAKTURA, oznacz: false }]) {
        expect(await oznacz('czlonek', zmiana)).toEqual({ status: 'refused', code: 'role' });
        // Obcy z firmą karty A przy swojej aktywnej firmie i z dokumentem A w swojej firmie.
        expect(await oznacz('obcy', zmiana)).toEqual({ status: 'refused', code: 'tenant' });
        expect(await oznacz('obcy', { ...zmiana, firma: INNA })).toEqual({ status: 'refused', code: 'not_found' });
      }
    });
    expect(dodane).toEqual([]);
    expect((await wBazie()).map((w) => w.invoice_id)).toEqual([FAKTURA]);
    expect((await klienci.czlonek.from('sprzedaz_majatku').select('invoice_id')).data).toEqual([{ invoice_id: FAKTURA }]);
    expect((await klienci.obcy.from('sprzedaz_majatku').select('invoice_id')).data).toEqual([]);
  });

  it('kluczem użytkownika nie da się pisać do tabeli obok funkcji', async () => {
    await oznacz('owner', { faktura: FAKTURA });
    const wprost = klienci.owner.from('sprzedaz_majatku');
    expect((await wprost.insert({ tenant_id: FIRMA, ledger_entry_id: WPIS })).error?.code).toBe('42501');
    expect((await wprost.delete().eq('tenant_id', FIRMA)).error?.code).toBe('42501');
    const anonim = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    expect((await anonim.rpc('sprzedaz_majatku_oznacz', { p_firma: FIRMA, p_faktura: FAKTURA, p_wpis: null, p_oznacz: false })).error?.code).toBe('42501');
    expect(await wBazie()).toHaveLength(1);
  });

  it('dwa kliknięcia naraz: jeden zapis i jeden ślad, także przy cofaniu', async () => {
    for (const [kierunek, status] of [[true, 'marked'], [false, 'unmarked']] as const) {
      const dodane = await noweSlady(async () => {
        const wyniki = await Promise.all([oznacz('owner', { faktura: FAKTURA, oznacz: kierunek }), oznacz('ksiegowa', { faktura: FAKTURA, oznacz: kierunek })]);
        expect(wyniki.map((w) => w.status).sort()).toEqual([status, 'unchanged'].sort());
      });
      expect(dodane).toHaveLength(1);
      expect(await wBazie()).toHaveLength(kierunek ? 1 : 0);
    }
  });

  it('korekta idzie za fakturą: sama nie ma oznaczenia, a odczyt ją dokłada', async () => {
    expect(await oznacz('owner', { faktura: KOREKTA })).toEqual({ status: 'refused', code: 'correction' });
    expect(await czytajPozaZdrowotna(klienci.biuro, FIRMA)).toBeNull();
    await oznacz('owner', { faktura: FAKTURA });
    await oznacz('owner', { wpis: WPIS });
    expect(await czytajOznaczenia(klienci.biuro, FIRMA)).toEqual({ faktury: new Set([FAKTURA]), wpisy: new Set([WPIS]) });
    expect(await czytajPozaZdrowotna(klienci.biuro, FIRMA)).toEqual({ faktury: new Set([FAKTURA, KOREKTA]), wpisy: new Set([WPIS]) });
  });

  it('faktury zakupu i nieistniejącego dokumentu nie da się oznaczyć', async () => {
    expect(await oznacz('owner', { faktura: ZAKUP })).toEqual({ status: 'refused', code: 'not_found' });
    expect(await oznacz('owner', { wpis: randomUUID() })).toEqual({ status: 'refused', code: 'not_found' });
    await expect(oznacz('owner', { faktura: FAKTURA, wpis: WPIS })).rejects.toMatchObject({ code: '22023' });
    await expect(oznacz('owner', {})).rejects.toMatchObject({ code: '22023' });
  });
});
