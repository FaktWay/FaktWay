import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { czytajDniWykonania, zaliczkiOkresowe } from '@/lib/ksiegowosc/zaliczki';
import { stanWykonania } from '@/lib/ksiegowosc/wykonanie-zamowienia';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/** 00279 na prawdziwej bazie (Z-107). `audit_logs` jest tylko do dopisywania (00052): firmy przez upsert, a testy liczą przyrost śladów. */
const hasDatabase = ['URL', 'ANON_KEY', 'SERVICE_ROLE_KEY'].every((k) => process.env[`RLS_TEST_SUPABASE_${k}`]?.trim());
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey) : (null as unknown as SupabaseClient);

const uuid = (koniec: string) => `00279279-0000-4000-8000-0000000000${koniec}`;
const [FIRMA, INNA] = [uuid('01'), uuid('02')];
/** CALA: cała cena; A1 i A2: razem cała cena; CZESC: część ceny; ROZLICZONA: ma fakturę rozliczającą; reszta: odmowy. */
const F = {
  CALA: uuid('a1'), A1: uuid('b1'), A2: uuid('b2'), CZESC: uuid('c1'), ROZLICZONA: uuid('d1'), ROZ: uuid('d2'),
  INNY_NABYWCA: uuid('e1'), SZKIC: uuid('e2'), PARAGON: uuid('e3'), ZWYKLA: uuid('e4'), BEZ_WARTOSCI: uuid('e5'), GROSZE: uuid('e6'), EURO: uuid('e7'),
};
const PASS = 'RlsWykonaniePass2026Aa!';
const OSOBY = ['owner', 'admin', 'ksiegowa', 'czlonek', 'obcy'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const klienci = {} as Record<Osoba, SupabaseClient>;
const email = (o: Osoba) => `rls-wykonanie-${o}@ksef-saas.test`;

const bezBledu = ({ error }: { error: unknown }) => {
  if (error) throw error;
};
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
  bezBledu(await client.auth.signInWithPassword({ email: email(osoba), password: PASS }));
  return client;
}

const zapisz = async (osoba: Osoba, zaliczki: string[], dzien: string | null, firma = FIRMA) => {
  const { data, error } = await klienci[osoba].rpc('zaliczki_wykonanie_zapisz', { p_firma: firma, p_zaliczki: zaliczki, p_dzien: dzien });
  if (error) throw error;
  return data as { status: string; code?: string };
};
async function wBazie() {
  const { data, error } = await admin.from('zaliczki_wykonanie').select('invoice_id, dzien_wykonania, zamowienie_id').eq('tenant_id', FIRMA).order('invoice_id');
  if (error) throw error;
  return data;
}
const dniWBazie = async () => Object.fromEntries((await wBazie()).map((w) => [w.invoice_id, w.dzien_wykonania]));
async function slady() {
  const { data, error } = await admin.from('audit_logs').select('id, user_id, action, entity_id, metadata').eq('tenant_id', FIRMA).like('action', 'advance_performance.%').order('created_at');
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
  bezBledu(await admin.from('zaliczki_wykonanie').delete().in('tenant_id', [FIRMA, INNA]));
  bezBledu(await admin.from('invoices').delete().in('id', Object.values(F)));
  bezBledu(await admin.from('memberships').delete().in('organization_id', [FIRMA, INNA]));
}

let licznik = 0;
/** Zaliczka przyjęta w KSeF: `wartosc` to wartość zamówienia brutto. */
function faktura(idFaktury: string, brutto: number, wartosc: number | null, z: Record<string, unknown> = {}, fa3: Record<string, unknown> = {}) {
  licznik += 1;
  const nr = String(licznik).padStart(12, '0');
  return {
    id: idFaktury, tenant_id: FIRMA, direction: 'outgoing', origin: 'app', internal_number: `ZAL/${licznik}`, invoice_type: 'ZAL', invoice_kind: 'advance',
    issue_date: '2026-11-10', sale_date: '2026-11-12', seller_nip: '9480000050', buyer_nip: '9480000050', gross_total: brutto, net_total: Math.round((brutto / 1.23) * 100) / 100, vat_total: 0, advance_amount: brutto,
    currency: 'PLN', ksef_status: 'accepted', ksef_environment: 'test', xml_storage_path: 'x.xml', ksef_number: `9480000050-20261110-${nr}-00`,
    seller_data: { nip: '9480000050' }, buyer_data: { nip: '9480000050', name: 'Kontrahent testowy' },
    fa3_data: { ...(wartosc === null ? {} : { advanceEnvelope: { totalContractAmount: wartosc } }), ...fa3 }, ...z,
  };
}

describe.skipIf(!hasDatabase)('00279: dzień wykonania zamówienia na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await zapewnijOsobe(email(o));
    await sprzatnij();
    bezBledu(await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }));
    bezBledu(await admin.from('tenants').upsert([{ id: FIRMA, nip: '9480000050', name: 'Firma 00279' }, { id: INNA, nip: '9480000067', name: 'Inna firma 00279' }]));
    const czlonek = (organization_id: string, o: Osoba, role: string) => ({ organization_id, user_id: id[o], role, status: 'active' });
    bezBledu(await admin.from('memberships').insert([
      czlonek(FIRMA, 'owner', 'owner'), czlonek(FIRMA, 'admin', 'admin'), czlonek(FIRMA, 'ksiegowa', 'accountant'), czlonek(FIRMA, 'czlonek', 'member'), czlonek(INNA, 'obcy', 'owner'),
    ]));
    for (const f of [
      faktura(F.CALA, 9_840, 9_840), faktura(F.A1, 3_690, 12_300), faktura(F.A2, 8_610, 12_300, { sale_date: '2026-11-20' }), faktura(F.CZESC, 1_230, 12_300),
      faktura(F.ROZLICZONA, 2_460, 2_460),
      faktura(F.ROZ, 2_460, null, { invoice_type: 'ROZ', invoice_kind: 'final', advance_invoice_ids: [F.ROZLICZONA] }),
      faktura(F.INNY_NABYWCA, 8_610, 12_300, { buyer_nip: '9480000067' }),
      faktura(F.SZKIC, 9_840, 9_840, { ksef_status: 'draft', ksef_environment: null, ksef_number: null, xml_storage_path: null }),
      faktura(F.PARAGON, 9_840, 9_840, {}, { receipt: { receiptNumber: '1' } }),
      faktura(F.ZWYKLA, 9_840, 9_840, { invoice_type: 'VAT', invoice_kind: 'regular' }), faktura(F.BEZ_WARTOSCI, 9_840, null),
      faktura(F.EURO, 8_610, 12_300, { currency: 'EUR' }),
    ]) bezBledu(await admin.from('invoices').insert(f));
    for (const o of OSOBY) klienci[o] = await zaloguj(o, o === 'obcy' ? INNA : FIRMA);
  }, 60_000);
  beforeEach(async () => bezBledu(await admin.from('zaliczki_wykonanie').delete().eq('tenant_id', FIRMA)));
  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it.each([['owner', 'owner'], ['admin', 'admin'], ['ksiegowa', 'accountant']] as const)('%s zapisuje, poprawia i usuwa dzień, ze śladem w audycie', async (osoba, role) => {
    const dodane = await noweSlady(async () => {
      expect(await zapisz(osoba, [F.CALA], '2026-12-01')).toEqual({ status: 'saved' });
      expect(await dniWBazie()).toEqual({ [F.CALA]: '2026-12-01' });
      expect(await zapisz(osoba, [F.CALA], '2026-12-01')).toEqual({ status: 'unchanged' });
      expect(await zapisz(osoba, [F.CALA], '2026-12-05')).toEqual({ status: 'saved' });
      expect(await dniWBazie()).toEqual({ [F.CALA]: '2026-12-05' });
      expect(await zapisz(osoba, [F.CALA], null)).toEqual({ status: 'cleared' });
      expect(await zapisz(osoba, [F.CALA], null)).toEqual({ status: 'unchanged' });
      expect(await dniWBazie()).toEqual({});
    });
    const slad = (action: string, metadata: object) => ({ user_id: id[osoba], action: `advance_performance.${action}`, entity_id: F.CALA, metadata: { role, zaliczki: [F.CALA], ...metadata } });
    expect(dodane).toEqual([
      slad('saved', { dzien: '2026-12-01', poprzedni: null }), slad('saved', { dzien: '2026-12-05', poprzedni: '2026-12-01' }), slad('cleared', { poprzedni: '2026-12-05' }),
    ]);
  });

  it('dwie zaliczki na całą cenę mają jeden dzień i jedno zamówienie; usunięcie przy jednej usuwa go obu', async () => {
    expect(await zapisz('owner', [F.A2, F.A1], '2026-12-01')).toEqual({ status: 'saved' });
    const wiersze = await wBazie();
    expect(wiersze.map((w) => [w.invoice_id, w.dzien_wykonania])).toEqual([[F.A1, '2026-12-01'], [F.A2, '2026-12-01']]);
    expect(new Set(wiersze.map((w) => w.zamowienie_id)).size).toBe(1);
    expect((await czytajDniWykonania(klienci.czlonek, FIRMA)).get(F.A1)?.dzien).toBe('2026-12-01');
    expect(await stanWykonania(klienci.owner, FIRMA, F.A2)).toMatchObject({ rodzaj: 'zapisany', dzien: '2026-12-01', zaliczki: [{ id: F.A1 }, { id: F.A2 }] });
    expect(await zapisz('owner', [F.A2], null)).toEqual({ status: 'cleared' });
    expect(await wBazie()).toEqual([]);
  });

  it('odmowy niczego nie zmieniają i nie zostawiają śladu', async () => {
    await zapisz('owner', [F.A1, F.A2], '2026-12-01');
    const jutro = new Date(Date.now() + 36 * 3_600_000).toISOString().slice(0, 10);
    const przed = await wBazie();
    const dodane = await noweSlady(async () => {
      for (const [osoba, zaliczki, dzien, code, firma] of [
        ['czlonek', [F.CALA], '2026-12-01', 'role'], ['czlonek', [F.A1], null, 'role'],
        // Obcy z firmą karty A przy swojej aktywnej firmie i z dokumentem A w swojej firmie.
        ['obcy', [F.CALA], '2026-12-01', 'tenant'], ['obcy', [F.CALA], '2026-12-01', 'not_found', INNA],
        ['owner', [F.CZESC], '2026-12-01', 'partial'], ['owner', [F.BEZ_WARTOSCI], '2026-12-01', 'partial'], ['owner', [F.A1], '2026-12-01', 'partial'],
        ['owner', [F.A1, F.INNY_NABYWCA], '2026-12-01', 'other_order'], ['owner', [F.CALA, F.CZESC], '2026-12-01', 'other_order'],
        ['owner', [F.SZKIC], '2026-12-01', 'not_advance'], ['owner', [F.PARAGON], '2026-12-01', 'not_advance'], ['owner', [F.ZWYKLA], '2026-12-01', 'not_advance'],
        ['owner', [F.EURO], '2026-12-01', 'currency'], ['owner', [F.A1, F.EURO], '2026-12-01', 'currency'],
        ['owner', [randomUUID()], '2026-12-01', 'not_found'], ['owner', [F.ROZLICZONA], '2026-12-01', 'settled'],
        // Zaliczka otrzymana 12.11.2026, wystawiona 10.11: liczy się dzień otrzymania.
        ['owner', [F.CALA], '2026-11-11', 'before_payment'], ['owner', [F.A1, F.A2], '2026-11-19', 'before_payment'], ['owner', [F.CALA], jutro, 'future'],
      ] as [Osoba, string[], string | null, string, string?][]) expect(await zapisz(osoba, zaliczki, dzien, firma), `${osoba} ${code}`).toEqual({ status: 'refused', code });
      // Usunięcie z innej firmy nie sięga do cudzego zamówienia.
      expect(await zapisz('obcy', [F.A1], null, INNA)).toEqual({ status: 'unchanged' });
      await expect(zapisz('owner', [], '2026-12-01')).rejects.toMatchObject({ code: '22023' });
    });
    expect(dodane).toEqual([]);
    expect(await wBazie()).toEqual(przed);
    expect((await klienci.obcy.from('zaliczki_wykonanie').select('invoice_id')).data).toEqual([]);
  });

  it('wartość zamówienia z połówką grosza: strona, zapis i księga liczą ten sam grosz', async () => {
    bezBledu(await admin.from('invoices').insert(faktura(F.GROSZE, 9_840.01, 9_840.005)));
    expect(await stanWykonania(klienci.owner, FIRMA, F.GROSZE)).toMatchObject({ rodzaj: 'bez_dnia', wartoscGr: 984_001, ta: { bruttoGr: 984_001 } });
    expect(await zapisz('owner', [F.GROSZE], '2026-12-01')).toEqual({ status: 'saved' });
    const okres = await zaliczkiOkresowe(klienci.owner, FIRMA, 'test', [], await czytajDniWykonania(klienci.owner, FIRMA));
    expect([[...okres.wykonanaDnia], [...okres.nieCalaCena]]).toEqual([[[F.GROSZE, '2026-12-01']], []]);
  });

  it('dzień otrzymania zaliczki i dzisiejszy są przyjęte', async () => {
    const dzis = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Warsaw' }).format(new Date());
    expect(await zapisz('owner', [F.CALA], '2026-11-12')).toEqual({ status: 'saved' });
    expect(await zapisz('owner', [F.CALA], dzis)).toEqual({ status: 'saved' });
  });

  it('strona: część ceny proponuje zaliczki tego nabywcy na to samo zamówienie, a rozliczona odsyła do faktury', async () => {
    expect(await stanWykonania(klienci.owner, FIRMA, F.CALA)).toMatchObject({ rodzaj: 'bez_dnia', wartoscGr: 984_000, ta: { bruttoGr: 984_000, otrzymana: '2026-11-12' }, inne: [] });
    const czesc = await stanWykonania(klienci.owner, FIRMA, F.CZESC);
    expect(czesc?.rodzaj === 'bez_dnia' && czesc.inne.map((z) => z.id)).toEqual([F.A1, F.A2]);
    expect(await stanWykonania(klienci.owner, FIRMA, F.ROZLICZONA)).toMatchObject({ rodzaj: 'rozliczona' });
    expect(await stanWykonania(klienci.owner, FIRMA, F.BEZ_WARTOSCI)).toEqual({ rodzaj: 'bez_wartosci' });
    expect(await stanWykonania(klienci.owner, FIRMA, F.EURO)).toEqual({ rodzaj: 'waluta', waluta: 'EUR' });
    expect(await stanWykonania(klienci.owner, FIRMA, F.PARAGON)).toBeNull();
  });

  it('kluczem użytkownika nie da się pisać do tabeli obok funkcji, a bez logowania wołać funkcji', async () => {
    await zapisz('owner', [F.CALA], '2026-12-01');
    const wprost = () => klienci.owner.from('zaliczki_wykonanie');
    const anonim = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    const proby = [
      await wprost().insert({ tenant_id: FIRMA, invoice_id: F.CZESC, zamowienie_id: randomUUID(), dzien_wykonania: '2026-12-01' }),
      await wprost().update({ dzien_wykonania: '2026-12-02' }).eq('tenant_id', FIRMA),
      await wprost().delete().eq('tenant_id', FIRMA),
      await anonim.rpc('zaliczki_wykonanie_zapisz', { p_firma: FIRMA, p_zaliczki: [F.CALA], p_dzien: null }),
    ];
    expect(proby.map((p) => p.error?.code)).toEqual(['42501', '42501', '42501', '42501']);
    expect(await dniWBazie()).toEqual({ [F.CALA]: '2026-12-01' });
  });

  it('dwa zapisy naraz: jeden dzień i jeden ślad', async () => {
    const dodane = await noweSlady(async () => {
      const wyniki = await Promise.all((['owner', 'ksiegowa'] as const).map((o) => zapisz(o, [F.A1, F.A2], '2026-12-01')));
      expect(wyniki.map((w) => w.status).sort()).toEqual(['saved', 'unchanged']);
    });
    // Jeden zapis: po śladzie na każdą zaliczkę zamówienia.
    expect(dodane.map((s) => s.entity_id).sort()).toEqual([F.A1, F.A2]);
  });
});
