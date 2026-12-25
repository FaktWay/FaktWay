import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { sprawdzDubleKosztow, kluczPary, PodejrzanyDubelError, type KosztZId } from '@/lib/expenses/jeden-koszt-dokumentu';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/** 00269 na prawdziwej bazie (Z-077): odpowiedź o dwóch podobnych kosztach i wyłączenie jednego w tej samej transakcji. */
const hasDatabase = ['URL', 'ANON_KEY', 'SERVICE_ROLE_KEY'].every((k) => process.env[`RLS_TEST_SUPABASE_${k}`]?.trim());
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey) : (null as unknown as SupabaseClient);

const uuid = (koniec: string) => `00265265-0000-4000-8000-0000000000${koniec}`;
const [FIRMA, INNA, ZDJECIE, RECZNY, ZKSEF, CUDZY, FAKTURA] = ['01', '02', 'a1', 'a2', 'a3', 'a4', 'f1'].map(uuid) as [string, string, string, string, string, string, string];
const [BIURO, EKSPORT] = [uuid('b1'), uuid('e1')];
const PASS = 'RlsDubelKosztuPass2027Aa!';
const OSOBY = ['owner', 'admin', 'ksiegowa', 'czlonek', 'obcy'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const klienci = {} as Record<Osoba, SupabaseClient>;
const email = (o: Osoba) => `rls-dubel-${o}@ksef-saas.test`;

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

/** Kwoty brutto w groszach, które klient widzi w pytaniu o koszty z `beforeEach`. */
const BRUTTO: Record<string, number> = { [ZDJECIE]: 123_000, [RECZNY]: 147_600, [ZKSEF]: 123_000, [CUDZY]: 123_000 };
type Zapis = { a?: string; b?: string; firma?: string; dokument?: string | null; wylacz?: string | null; kwoty?: { zostaje: number | null; wylaczany: number | null } };
const zapisz = async (osoba: Osoba, z: Zapis = {}) => {
  const [a, b, wylacz] = [z.a ?? ZDJECIE, z.b ?? RECZNY, z.wylacz ?? null];
  const kwoty = z.kwoty ?? (wylacz ? { zostaje: BRUTTO[wylacz === a ? b : a] ?? 0, wylaczany: BRUTTO[wylacz] ?? 0 } : { zostaje: null, wylaczany: null });
  const { data, error } = await klienci[osoba].rpc('dubel_kosztu_zapisz', {
    p_firma: z.firma ?? FIRMA, p_koszt_a: a, p_koszt_b: b, p_dokument: z.dokument === undefined ? 'rozne' : z.dokument, p_wylacz: wylacz,
    p_brutto_zostaje: kwoty.zostaje, p_brutto_wylaczany: kwoty.wylaczany,
  });
  if (error) throw error;
  return data as { status: string; code?: string };
};

const koszt = (idKosztu: string, tenant_id: string, o: object = {}) => ({
  id: idKosztu, tenant_id, source: 'ocr_photo', document_type: 'invoice', document_number: 'FV 12/2027', seller_name: 'Sprzedawca testowy', seller_nip: '5260001246',
  issue_date: '2027-02-05', net_amount: 1000, vat_amount: 230, gross_amount: 1230, vat_deductible_amount: 230, is_deductible: true, ...o,
});
async function wKpir(): Promise<string[]> {
  const { data, error } = await admin.from('expenses').select('id').eq('tenant_id', FIRMA).eq('is_deductible', true).order('id');
  if (error) throw error;
  return data.map((w) => w.id as string);
}
async function wBazie() {
  const { data, error } = await admin.from('odpowiedzi_ksiegowe').select('rodzaj, dotyczy, dotyczy_id, odpowiedz, odpowiedzial').eq('tenant_id', FIRMA);
  if (error) throw error;
  return data;
}
/** `audit_logs` jest tylko do dopisywania (00052), więc liczymy przyrost. */
async function slady() {
  const { data, error } = await admin.from('audit_logs').select('id, user_id, metadata').eq('tenant_id', FIRMA).eq('action', 'ledger_answer.saved').order('created_at');
  if (error) throw error;
  return data;
}

async function sprzatnij() {
  bezBledu(await admin.from('odpowiedzi_ksiegowe').delete().in('tenant_id', [FIRMA, INNA]));
  bezBledu(await admin.from('expenses').delete().in('id', [ZDJECIE, RECZNY, ZKSEF, CUDZY]));
}

describe.skipIf(!hasDatabase)('00269: dwa podobne koszty na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await zapewnijOsobe(email(o));
    await sprzatnij();
    bezBledu(await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }));
    bezBledu(await admin.from('tenants').upsert([{ id: FIRMA, nip: '9480000050', name: 'Firma 00269' }, { id: INNA, nip: '9480000067', name: 'Inna firma 00269' }]));
    bezBledu(await admin.from('memberships').delete().in('organization_id', [FIRMA, INNA]));
    const czlonek = (organization_id: string, o: Osoba, role: string) => ({ organization_id, user_id: id[o], role, status: 'active' });
    bezBledu(await admin.from('memberships').insert([
      czlonek(FIRMA, 'owner', 'owner'), czlonek(FIRMA, 'admin', 'admin'), czlonek(FIRMA, 'ksiegowa', 'accountant'), czlonek(FIRMA, 'czlonek', 'member'), czlonek(INNA, 'obcy', 'owner'),
    ]));
    bezBledu(await admin.from('invoices').upsert({
      id: FAKTURA, tenant_id: FIRMA, direction: 'incoming', origin: 'ksef_inbox', internal_number: 'FV/12/2027', invoice_type: 'VAT', invoice_kind: 'regular', issue_date: '2027-02-05',
      seller_nip: '5260001246', buyer_nip: '9480000050', gross_total: 1230, net_total: 1000, vat_total: 230, currency: 'PLN', ksef_status: 'accepted', ksef_environment: 'test',
      ksef_number: '5260001246-20270205-0002690002AA-01', fa3_data: {}, seller_data: { nip: '5260001246' }, buyer_data: { nip: '9480000050' },
    }));
    for (const o of OSOBY) klienci[o] = await zaloguj(o, o === 'obcy' ? INNA : FIRMA);
  }, 60_000);

  beforeEach(async () => {
    await sprzatnij();
    bezBledu(await admin.from('expenses').insert([
      koszt(ZDJECIE, FIRMA), koszt(RECZNY, FIRMA, { source: 'manual', document_number: 'FV-12-2027', gross_amount: 1476, net_amount: 1200, vat_amount: 276, vat_deductible_amount: 276 }),
      koszt(CUDZY, INNA),
    ]));
    bezBledu(await admin.from('expenses').insert(koszt(ZKSEF, FIRMA, { source: 'ksef_inbox', ksef_invoice_id: FAKTURA, document_number: 'FV/12/2027' })));
  });
  afterAll(async () => {
    if (!hasDatabase) return;
    await sprzatnij();
    bezBledu(await admin.from('export_jobs').delete().eq('tenant_id', FIRMA));
    bezBledu(await admin.from('biura').delete().eq('id', BIURO));
    bezBledu(await admin.from('memberships').delete().in('organization_id', [FIRMA, INNA]));
  });

  it('„ten sam dokument”: koszt wypada z KPiR razem z zapisem i śladem, a po ponownym włączeniu da się odpowiedzieć jeszcze raz', async () => {
    const przed = (await slady()).length;
    const odpowiedz = { a: ZKSEF, b: ZDJECIE, dokument: 'ten_sam', wylacz: ZDJECIE };
    expect(await zapisz('owner', odpowiedz)).toEqual({ status: 'saved' });
    expect(await wKpir()).toEqual([RECZNY, ZKSEF]);
    const po = { dokument: 'ten_sam', wylacz: ZDJECIE };
    expect(await wBazie()).toEqual([{ rodzaj: 'dubel_kosztu', dotyczy: 'koszt', dotyczy_id: kluczPary(ZDJECIE, ZKSEF), odpowiedz: po, odpowiedzial: id.owner }]);
    expect(await zapisz('owner', odpowiedz)).toEqual({ status: 'refused', code: 'changed' });
    bezBledu(await admin.from('expenses').update({ is_deductible: true }).eq('id', ZDJECIE));
    expect(await zapisz('admin', odpowiedz)).toEqual({ status: 'saved' });
    expect(await wKpir()).toEqual([RECZNY, ZKSEF]);
    expect((await slady()).slice(przed)).toMatchObject([
      { user_id: id.owner, metadata: { role: 'owner', rodzaj: 'dubel_kosztu', przed: null, po } },
      { user_id: id.admin, metadata: { role: 'admin', przed: po, po } },
    ]);
  });

  it('„dwa różne dokumenty”: oba koszty zostają, powtórka nie zostawia śladu, a odczyt aplikacji zdejmuje podejrzenie', async () => {
    const wiersze = async () => {
      const { data, error } = await klienci.czlonek.from('expenses').select('*').in('id', [ZDJECIE, ZKSEF]);
      if (error) throw error;
      return data as KosztZId[];
    };
    await expect(sprawdzDubleKosztow(klienci.czlonek, FIRMA, await wiersze())).rejects.toBeInstanceOf(PodejrzanyDubelError);
    const przed = (await slady()).length;
    expect(await zapisz('owner', { a: ZDJECIE, b: ZKSEF })).toEqual({ status: 'saved' });
    expect(await zapisz('admin', { a: ZKSEF, b: ZDJECIE })).toEqual({ status: 'unchanged' });
    expect(await wKpir()).toEqual([ZDJECIE, RECZNY, ZKSEF]);
    expect(await slady()).toHaveLength(przed + 1);
    // Odczyt klientem z sesji (RLS) i kluczem serwisowym (eksport).
    for (const klient of [klienci.czlonek, admin]) expect(await sprawdzDubleKosztow(klient, FIRMA, await wiersze())).toMatchObject([{ rozne: true }]);
  });

  it('bez kosztu z KSeF „ten sam” wyłącza wyższą kwotę, a niższą tylko po potwierdzeniu wyższej', async () => {
    expect(await zapisz('owner', { dokument: 'ten_sam', wylacz: ZDJECIE })).toEqual({ status: 'refused', code: 'changed' });
    expect(await zapisz('owner', { dokument: 'ten_sam_wyzsza', wylacz: RECZNY })).toEqual({ status: 'refused', code: 'changed' });
    expect(await wKpir()).toEqual([ZDJECIE, RECZNY, ZKSEF]);
    expect(await zapisz('owner', { dokument: 'ten_sam_wyzsza', wylacz: ZDJECIE })).toEqual({ status: 'saved' });
    expect(await wKpir()).toEqual([RECZNY, ZKSEF]);
  });

  it('kwota zmieniona między pytaniem a zapisem: odmowa i oba koszty zostają, także gdy kolejność kwot jest ta sama', async () => {
    const przed = (await slady()).length;
    const zmien = async (idKosztu: string, gross_amount: number) => bezBledu(await admin.from('expenses').update({ gross_amount }).eq('id', idKosztu));
    const zmieniona = { status: 'refused', code: 'changed' };
    const wyzsza = { dokument: 'ten_sam_wyzsza', wylacz: ZDJECIE };
    const nizsza = { dokument: 'ten_sam', wylacz: RECZNY };
    // Klient potwierdził 1476,00 zł, a koszt ma już 2000,00 zł: wyższy dalej jest wyższy.
    await zmien(RECZNY, 2000);
    for (const z of [wyzsza, nizsza]) expect(await zapisz('owner', z)).toEqual(zmieniona);
    await zmien(RECZNY, 1476);
    // „Liczy się 1230,00 zł”, a koszt, który zostaje, ma już 1230,01 zł.
    await zmien(ZDJECIE, 1230.01);
    for (const z of [wyzsza, nizsza]) expect(await zapisz('owner', z)).toEqual(zmieniona);
    await zmien(ZDJECIE, 1230);
    // Koszt z KSeF zostaje zawsze, ale kwoty też muszą się zgadzać.
    expect(await zapisz('owner', { a: ZKSEF, b: ZDJECIE, dokument: 'ten_sam', wylacz: ZDJECIE, kwoty: { zostaje: 123_000, wylaczany: 99_900 } })).toEqual(zmieniona);
    expect(await wKpir()).toEqual([ZDJECIE, RECZNY, ZKSEF]);
    expect(await wBazie()).toEqual([]);
    expect(await slady()).toHaveLength(przed);
    expect(await zapisz('owner', wyzsza)).toEqual({ status: 'saved' });
    expect(await wKpir()).toEqual([RECZNY, ZKSEF]);
  });

  it('równe brutto bez kosztu z KSeF: zostaje niższy VAT do odliczenia', async () => {
    bezBledu(await admin.from('expenses').update({ gross_amount: 1230, vat_deductible_amount: 100 }).eq('id', RECZNY));
    const kwoty = { zostaje: 123_000, wylaczany: 123_000 };
    expect(await zapisz('owner', { dokument: 'ten_sam', wylacz: RECZNY, kwoty })).toEqual({ status: 'refused', code: 'changed' });
    expect(await zapisz('owner', { dokument: 'ten_sam', wylacz: ZDJECIE, kwoty })).toEqual({ status: 'saved' });
    expect(await wKpir()).toEqual([RECZNY, ZKSEF]);
  });

  it('złożony okres w firmie z biurem: odpowiedź robi to samo co zwykły przełącznik „Uwzględnij w KPiR”, a koszt ma swój ślad', async () => {
    bezBledu(await admin.from('biura').upsert({ id: BIURO, nazwa: 'Biuro 00269' }));
    bezBledu(await admin.from('biuro_klienci').upsert({ biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }, { onConflict: 'tenant_id' }));
    bezBledu(await admin.from('export_jobs').upsert({ id: EKSPORT, tenant_id: FIRMA, format: 'jpk_v7m', period_start: '2027-02-01', period_end: '2027-02-28', status: 'completed', completed_at: '2027-03-02T10:00:00Z', include_issued: true, include_received: true }));
    expect((await admin.rpc('expense_period_filed', { p_tenant_id: FIRMA, p_okres: '2027-02-01' })).data).toBe(true);
    // Zwykła droga: każda osoba z firmy, wprost przez RLS, także w złożonym okresie.
    for (const is_deductible of [false, true]) {
      const { data, error } = await klienci.czlonek.from('expenses').update({ is_deductible }).eq('id', RECZNY).select('is_deductible');
      expect({ data, error }).toEqual({ data: [{ is_deductible }], error: null });
    }
    expect(await zapisz('czlonek', { dokument: 'ten_sam', wylacz: RECZNY })).toEqual({ status: 'refused', code: 'role' });
    expect(await zapisz('owner', { dokument: 'ten_sam', wylacz: RECZNY })).toEqual({ status: 'saved' });
    expect(await wKpir()).toEqual([ZDJECIE, ZKSEF]);
    const { data } = await admin.from('audit_logs').select('user_id, entity_type, metadata').eq('tenant_id', FIRMA).eq('action', 'expense.excluded_as_duplicate').eq('entity_id', RECZNY).order('created_at', { ascending: false }).limit(1);
    expect(data).toEqual([{ user_id: id.owner, entity_type: 'expense', metadata: { role: 'owner', zostaje: ZDJECIE, dokument: 'ten_sam', przed: { is_deductible: true }, po: { is_deductible: false } } }]);
  });

  it('odmowy niczego nie zmieniają: rola, inna firma, cudzy koszt, koszt z KSeF i zła odpowiedź', async () => {
    const przed = (await slady()).length;
    for (const [osoba, z, code] of [
      ['ksiegowa', {}, 'role'], ['czlonek', {}, 'role'], ['obcy', {}, 'tenant'], ['owner', { firma: INNA }, 'tenant'],
      ['obcy', { firma: INNA }, 'changed'], ['owner', { b: CUDZY }, 'changed'], ['owner', { b: uuid('99') }, 'changed'],
      ['owner', { b: ZDJECIE }, 'answer'], ['owner', { dokument: 'nie_wiem' }, 'answer'], ['owner', { dokument: null }, 'answer'], ['owner', { dokument: 'ten_sam' }, 'answer'],
      ['owner', { wylacz: ZDJECIE }, 'answer'], ['owner', { dokument: 'ten_sam', wylacz: CUDZY }, 'answer'], ['owner', { b: ZKSEF, dokument: 'ten_sam', wylacz: ZKSEF }, 'answer'],
      ['owner', { dokument: 'ten_sam', wylacz: RECZNY, kwoty: { zostaje: null, wylaczany: null } }, 'answer'], ['owner', { dokument: 'ten_sam', wylacz: RECZNY, kwoty: { zostaje: 123_000, wylaczany: null } }, 'answer'],
    ] as [Osoba, Zapis, string][]) expect(await zapisz(osoba, z), JSON.stringify([osoba, z])).toEqual({ status: 'refused', code });
    expect(await wKpir()).toEqual([ZDJECIE, RECZNY, ZKSEF]);
    expect(await wBazie()).toEqual([]);
    expect(await slady()).toHaveLength(przed);
    const gosc = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    expect((await gosc.rpc('dubel_kosztu_zapisz', { p_firma: FIRMA, p_koszt_a: ZDJECIE, p_koszt_b: RECZNY, p_dokument: 'rozne', p_wylacz: null })).error?.code).toBe('42501');
  });

  it('skrypt operatora: zapisuje „dwa różne dokumenty” raz, ze śladem, także dla faktury bez kosztu, a złe dane odrzuca', async () => {
    // Jak w scripts/ops/koszt-dwa-dokumenty.sh; `RLS_TEST_PSQL` jak w rls-koszt-dwa-razy-skrypt.test.ts.
    const [cmd, ...prefix] = (process.env.RLS_TEST_PSQL?.trim() || 'psql').split(/\s+/);
    const uruchom = (osoba: string, a: string, b: string) => {
      const r = spawnSync(cmd!, [...prefix, '-X', '-q', '-At', '-v', `firma=${FIRMA}`, '-v', `osoba=${osoba}`, '-v', `a=${a}`, '-v', `b=${b}`, '-v', 'zgloszenie=POMOC-12', '-f', '-', process.env.RLS_TEST_DATABASE_URL!], {
        input: readFileSync('scripts/ops/koszt-dwa-dokumenty.sql', 'utf8'), encoding: 'utf8',
      });
      if (r.error) throw r.error;
      return `${r.stdout}${r.stderr}`.trim();
    };
    const przed = (await slady()).length;
    expect(uruchom(id.owner, ZKSEF, ZDJECIE)).toBe('Zapisane: dwa różne dokumenty.');
    expect(uruchom(id.owner, ZDJECIE, ZKSEF)).toBe('Bez zmian: ta odpowiedź już jest zapisana.');
    expect(uruchom(id.owner, ZDJECIE, CUDZY)).toContain('ODMOWA: to nie są dwa różne dokumenty');
    expect(uruchom(id.owner, ZDJECIE, ZDJECIE)).toContain('ODMOWA: to nie są dwa różne dokumenty');
    expect(uruchom(id.ksiegowa, ZDJECIE, RECZNY)).toContain('ODMOWA: ta osoba');
    expect(await wBazie()).toEqual([{ rodzaj: 'dubel_kosztu', dotyczy: 'koszt', dotyczy_id: kluczPary(ZDJECIE, ZKSEF), odpowiedz: { dokument: 'rozne' }, odpowiedzial: id.owner }]);
    expect((await slady()).slice(przed)).toMatchObject([{ user_id: id.owner, metadata: { zrodlo: 'operator', zgloszenie: 'POMOC-12', po: { dokument: 'rozne' } } }]);
    expect(uruchom(id.admin, FAKTURA, ZDJECIE)).toBe('Zapisane: dwa różne dokumenty.');
    expect(await wKpir()).toEqual([ZDJECIE, RECZNY, ZKSEF]);

    // Po „ten sam dokument” jeden koszt jest poza KPiR: „liczą się oba” byłoby nieprawdą, więc odmowa i nic się nie zmienia.
    const para = { a: ZDJECIE, b: RECZNY, dokument: 'ten_sam', wylacz: RECZNY };
    expect(await zapisz('owner', para)).toEqual({ status: 'saved' });
    const [stan, sladow] = [await wBazie(), (await slady()).length];
    for (const [a, b] of [[ZDJECIE, RECZNY], [RECZNY, ZKSEF]] as const) expect(uruchom(id.owner, a, b)).toContain('ODMOWA: przy jednym z tych kosztów „Uwzględnij w KPiR” jest wyłączone');
    expect(await wBazie()).toEqual(stan);
    expect(await slady()).toHaveLength(sladow);
    // Klient włączył koszt z powrotem: zapis przechodzi, a ślad ma poprzednią odpowiedź.
    bezBledu(await admin.from('expenses').update({ is_deductible: true }).eq('id', RECZNY));
    expect(uruchom(id.owner, ZDJECIE, RECZNY)).toBe('Zapisane: dwa różne dokumenty.');
    expect((await slady()).at(-1)).toMatchObject({ metadata: { zrodlo: 'operator', przed: { dokument: 'ten_sam', wylacz: RECZNY }, po: { dokument: 'rozne' } } });
  });

  it('tabela nie przyjmie odpowiedzi w innym kształcie', async () => {
    const wiersz = { tenant_id: FIRMA, rodzaj: 'dubel_kosztu', dotyczy: 'koszt', dotyczy_id: kluczPary(ZDJECIE, RECZNY), odpowiedz: { dokument: 'rozne' } };
    for (const zle of [{ dotyczy: 'faktura' }, { dotyczy_id: ZDJECIE }, { odpowiedz: {} }, { odpowiedz: { dokument: 'ten_sam' } }, { odpowiedz: { dokument: 'ten_sam', wylacz: 'x' } }, { odpowiedz: { dokument: 'ten_sam', wylacz: null } }, { odpowiedz: { dokument: 'ten_sam', wylacz: ZKSEF } }, { odpowiedz: { dokument: 'rozne', x: 1 } }, { rodzaj: 'inne' }]) {
      expect((await admin.from('odpowiedzi_ksiegowe').insert({ ...wiersz, ...zle })).error?.code, JSON.stringify(zle)).toBe('23514');
    }
  });

  it('odpowiedź o parze zapisuje tylko jej własna funkcja: ogólny zapis z 00260 i zapis wprost do tabeli odpadają', async () => {
    const zatrzymane = ({ error }: { error: { code: string; message: string } | null }) => {
      expect(error?.code).toBe('42501');
      expect(error?.message).toBe('dubel_kosztu is written only by dubel_kosztu_zapisz');
    };
    const przed = (await slady()).length;
    const klucz = kluczPary(ZDJECIE, RECZNY);
    const wiersz = { tenant_id: FIRMA, rodzaj: 'dubel_kosztu', dotyczy: 'koszt', dotyczy_id: klucz, odpowiedz: { dokument: 'rozne' } };
    for (const osoba of ['owner', 'admin', 'czlonek'] as const) {
      const ogolny = await klienci[osoba].rpc('odpowiedz_ksiegowa_zapisz', { p_firma: FIRMA, p_rodzaj: 'dubel_kosztu', p_dotyczy: 'koszt', p_dotyczy_id: klucz, p_odpowiedz: { dokument: 'rozne' } });
      expect((ogolny.data as { status?: string } | null)?.status, osoba).not.toBe('saved');
      expect((await klienci[osoba].from('odpowiedzi_ksiegowe').insert(wiersz)).error?.code, osoba).toBe('42501');
    }
    for (const odpowiedz of [{ dokument: 'rozne' }, { dokument: 'ten_sam', wylacz: RECZNY }]) zatrzymane(await admin.from('odpowiedzi_ksiegowe').insert({ ...wiersz, odpowiedz }));
    expect(await wBazie()).toEqual([]);
    expect(await slady()).toHaveLength(przed);
    // Zapisanej odpowiedzi też nie da się podmienić obok funkcji, a usunięcie osoby, która odpowiedziała, przechodzi.
    expect(await zapisz('owner', { dokument: 'ten_sam', wylacz: RECZNY })).toEqual({ status: 'saved' });
    zatrzymane(await admin.from('odpowiedzi_ksiegowe').update({ odpowiedz: { dokument: 'rozne' } }).eq('tenant_id', FIRMA));
    bezBledu(await admin.from('odpowiedzi_ksiegowe').update({ odpowiedzial: null }).eq('tenant_id', FIRMA));
    expect(await wBazie()).toMatchObject([{ odpowiedz: { dokument: 'ten_sam', wylacz: RECZNY }, odpowiedzial: null }]);
  });
});
