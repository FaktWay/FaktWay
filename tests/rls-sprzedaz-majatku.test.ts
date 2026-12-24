import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { widziKwotyBiura } from '@/lib/biuro/widok-kwot';
import { czytajOznaczenia, czytajPozaZdrowotna } from '@/lib/ksiegowosc/sprzedaz-majatku';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/** 00252 na prawdziwej bazie (Z-087). `audit_logs` jest tylko do dopisywania (00052): firmy przez upsert, a testy liczą przyrost śladów. */
const hasDatabase = ['URL', 'ANON_KEY', 'SERVICE_ROLE_KEY'].every((k) => process.env[`RLS_TEST_SUPABASE_${k}`]?.trim());
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey) : (null as unknown as SupabaseClient);

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled' }));

const uuid = (koniec: string) => `00252252-0000-4000-8000-0000000000${koniec}`;
const [FIRMA, INNA, BIURO, FAKTURA, KOREKTA, ZAKUP, WPIS, TOWAR] = ['01', '02', '09', 'a1', 'a2', 'a4', 'b1', 'b2'].map(uuid) as [string, string, string, string, string, string, string, string];
const PASS = 'RlsMajatekPass2026Aa!';
const OSOBY = ['owner', 'admin', 'ksiegowa', 'biuro', 'czlonek', 'obcy'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const klienci = {} as Record<Osoba, SupabaseClient>;
const email = (o: Osoba) => `rls-majatek-${o}@ksef-saas.test`;

async function zapewnijOsobe(adres: string): Promise<string> {
  const { data } = await admin.auth.admin.createUser({ email: adres, password: PASS, email_confirm: true });
  if (data.user) return data.user.id;
  for (let page = 1; page < 50; page++) {
    const jest = (await admin.auth.admin.listUsers({ page, perPage: 1000 })).data.users.find((u) => u.email?.toLowerCase() === adres);
    if (jest) return jest.id;
  }
  throw new Error(`nie ma konta ${adres}`);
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
  const { data, error } = await admin.from('sprzedaz_majatku').select('invoice_id, ledger_entry_id, oznaczyl').eq('tenant_id', FIRMA).order('invoice_id');
  if (error) throw error;
  return data.map((w) => ({ dokument: w.invoice_id ?? w.ledger_entry_id, oznaczyl: w.oznaczyl }));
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
  for (const t of ['sprzedaz_majatku', 'ledger_manual_entries']) bezBledu(await admin.from(t).delete().in('tenant_id', [FIRMA, INNA]));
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
    const korekta = { invoice_type: 'KOR', invoice_kind: 'correction', parent_invoice_id: FAKTURA, correction_reason: 'test', correction_type: 'before_after' };
    for (const [tabela, wiersze] of [
      ['memberships', [
        czlonek(FIRMA, 'owner', 'owner'), czlonek(FIRMA, 'admin', 'admin'), czlonek(FIRMA, 'ksiegowa', 'accountant'),
        czlonek(FIRMA, 'biuro', 'accountant'), czlonek(FIRMA, 'czlonek', 'member'), czlonek(INNA, 'obcy', 'owner'),
      ]],
      ['biura', [{ id: BIURO, nazwa: 'Biuro testowe 00252' }]],
      ['biuro_pracownicy', [{ biuro_id: BIURO, user_id: id.biuro, rola: 'wlasciciel' }]],
      ['biuro_klienci', [{ biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }]],
      ['invoices', [faktura('FV/1', FAKTURA, PRZYJETA)]],
      ['invoices', [faktura('KOR/1', KOREKTA, korekta)]],
      ['invoices', [faktura('Z/1', ZAKUP, { direction: 'incoming' })]],
      ['ledger_manual_entries', [{ id: WPIS, tenant_id: FIRMA, rodzaj: 'inny', data_przychodu: '2026-05-20', dokument: 'Umowa 1', kwota_gr: 4_000_000, stawka_pb: 300 }]],
      ['ledger_manual_entries', [{ id: TOWAR, tenant_id: FIRMA, rodzaj: 'inny', data_przychodu: '2026-05-20', dokument: 'Zakup 1', kwota_gr: 100, stawka_pb: null, kolumna: 'k10' }]],
    ] as [string, object[]][]) bezBledu(await admin.from(tabela).insert(wiersze));
    for (const o of OSOBY) klienci[o] = await zaloguj(o, o === 'obcy' ? INNA : FIRMA);
  }, 60_000);

  beforeEach(async () => bezBledu(await admin.from('sprzedaz_majatku').delete().eq('tenant_id', FIRMA)));
  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it.each([['owner', 'owner'], ['admin', 'admin'], ['ksiegowa', 'accountant'], ['biuro', 'accountant']] as const)('%s oznacza i cofa fakturę i wpis, ze śladem w audycie', async (osoba, role) => {
    const kroki = [
      [{ faktura: FAKTURA }, 'marked', [FAKTURA]],
      [{ wpis: WPIS }, 'marked', [FAKTURA, WPIS]],
      [{ faktura: FAKTURA, oznacz: false }, 'unmarked', [WPIS]],
      [{ wpis: WPIS, oznacz: false }, 'unmarked', []],
    ] as const;
    const dodane = await noweSlady(async () => {
      for (const [zmiana, status, zostaje] of kroki) {
        expect(await oznacz(osoba, zmiana)).toEqual({ status });
        expect(await wBazie()).toEqual(zostaje.map((dokument) => ({ dokument, oznaczyl: id[osoba] })));
      }
    });
    expect(dodane).toEqual(
      kroki.map(([z, status]) => ({
        user_id: id[osoba], action: `asset_sale.${status}`, metadata: { role },
        ...('faktura' in z ? { entity_type: 'invoice', entity_id: FAKTURA } : { entity_type: 'ledger_manual_entry', entity_id: WPIS }),
      })),
    );
  });

  it('odmowy niczego nie zmieniają i nie zostawiają śladu: inna rola, inna firma, zakup, korekta, brak dokumentu', async () => {
    await oznacz('owner', { faktura: FAKTURA });
    const cofniecie = { faktura: FAKTURA, oznacz: false };
    const dodane = await noweSlady(async () => {
      for (const [osoba, zmiana, code] of [
        ['czlonek', { wpis: WPIS }, 'role'], ['czlonek', cofniecie, 'role'],
        // Obcy z firmą karty A przy swojej aktywnej firmie i z dokumentem A w swojej firmie.
        ['obcy', { wpis: WPIS }, 'tenant'], ['obcy', cofniecie, 'tenant'],
        ['obcy', { wpis: WPIS, firma: INNA }, 'not_found'], ['obcy', { ...cofniecie, firma: INNA }, 'not_found'],
        ['owner', { faktura: ZAKUP }, 'not_found'], ['owner', { wpis: randomUUID() }, 'not_found'], ['owner', { faktura: KOREKTA }, 'correction'], ['owner', { wpis: TOWAR }, 'column'],
      ] as const) expect(await oznacz(osoba, zmiana), `${osoba} ${code}`).toEqual({ status: 'refused', code });
      for (const zle of [{}, { faktura: FAKTURA, wpis: WPIS }]) await expect(oznacz('owner', zle)).rejects.toMatchObject({ code: '22023' });
    });
    expect(dodane).toEqual([]);
    expect((await wBazie()).map((w) => w.dokument)).toEqual([FAKTURA]);
    expect((await klienci.czlonek.from('sprzedaz_majatku').select('invoice_id')).data).toEqual([{ invoice_id: FAKTURA }]);
    expect((await klienci.obcy.from('sprzedaz_majatku').select('invoice_id')).data).toEqual([]);
  });

  it('kluczem użytkownika nie da się pisać do tabeli obok funkcji, a bez logowania wołać funkcji', async () => {
    await oznacz('owner', { faktura: FAKTURA });
    const wprost = klienci.owner.from('sprzedaz_majatku');
    const anonim = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    const proby = [
      await wprost.insert({ tenant_id: FIRMA, ledger_entry_id: WPIS }),
      await wprost.delete().eq('tenant_id', FIRMA),
      await anonim.rpc('sprzedaz_majatku_oznacz', { p_firma: FIRMA, p_faktura: FAKTURA, p_wpis: null, p_oznacz: false }),
    ];
    expect(proby.map((p) => p.error?.code)).toEqual(['42501', '42501', '42501']);
    expect(await wBazie()).toHaveLength(1);
  });

  it('dwa kliknięcia naraz: jeden zapis i jeden ślad, także przy cofaniu', async () => {
    for (const [kierunek, status, wierszy] of [[true, 'marked', 1], [false, 'unmarked', 0]] as const) {
      const dodane = await noweSlady(async () => {
        const wyniki = await Promise.all((['owner', 'ksiegowa'] as const).map((o) => oznacz(o, { faktura: FAKTURA, oznacz: kierunek })));
        expect(wyniki.map((w) => w.status).sort()).toEqual([status, 'unchanged'].sort());
      });
      expect([dodane.length, (await wBazie()).length]).toEqual([1, wierszy]);
    }
  });

  it('odczyt pracownika biura dokłada korektę oznaczonej faktury', async () => {
    expect(await czytajPozaZdrowotna(klienci.biuro, FIRMA)).toBeNull();
    await oznacz('owner', { faktura: FAKTURA });
    await oznacz('owner', { wpis: WPIS });
    expect(await czytajOznaczenia(klienci.biuro, FIRMA)).toEqual({ faktury: new Set([FAKTURA]), wpisy: new Set([WPIS]) });
    expect(await czytajPozaZdrowotna(klienci.biuro, FIRMA)).toEqual({ faktury: new Set([FAKTURA, KOREKTA]), wpisy: new Set([WPIS]) });
  });

  it('pracownik biura bez członkostwa w firmie nie widzi kwot ani oznaczeń i nic nie oznaczy', async () => {
    await oznacz('owner', { faktura: FAKTURA });
    expect(await widziKwotyBiura(FIRMA, id.biuro)).toBe(true);
    const czlonkostwo = (status: string) => admin.from('memberships').update({ status }).eq('organization_id', FIRMA).eq('user_id', id.biuro);
    bezBledu(await czlonkostwo('suspended'));
    try {
      expect(await widziKwotyBiura(FIRMA, id.biuro)).toBe(false);
      expect((await klienci.biuro.from('sprzedaz_majatku').select('id')).data).toEqual([]);
      await expect(oznacz('biuro', { faktura: FAKTURA, oznacz: false })).rejects.toMatchObject({ code: '42501' });
    } finally {
      bezBledu(await czlonkostwo('active'));
    }
  });
});
