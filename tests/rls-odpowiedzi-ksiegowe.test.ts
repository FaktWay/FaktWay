import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajOdpowiedziKorekt } from '@/lib/ksiegowosc/korekty-dane';
import { kluczNajmu, opcjeNajmu, RODZAJE_PYTAN_NAJMU } from '@/lib/ksiegowosc/najem-powiazani';
import { czytajDaneNajmu } from '@/lib/ksiegowosc/najem-powiazani-dane';
import { odczytajOdpowiedzOkres } from '@/lib/ksiegowosc/pytania';
import { czytajPodstawyOkresu, firmaMaUslugiZaOkres } from '@/lib/ksiegowosc/pytania-dane';
import { CORRECTION_CAUSES } from '@/lib/validators/invoice-validators';

import { getRlsTestEnvironment } from './helpers/rls-environment';

// Biuro firmy czyta klient serwisowy aplikacji, którego ten test nie ustawia; tu sprawdzamy same odpowiedzi.
vi.mock('@/lib/biuro/widok-kwot', () => ({ firmaMaBiuro: async () => false }));

/** 00260 na prawdziwej bazie (Z-074). `audit_logs` jest tylko do dopisywania (00052): firmy przez upsert, a testy liczą przyrost śladów. */
const hasDatabase = ['URL', 'ANON_KEY', 'SERVICE_ROLE_KEY'].every((k) => process.env[`RLS_TEST_SUPABASE_${k}`]?.trim());
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey) : (null as unknown as SupabaseClient);

const uuid = (koniec: string) => `00260260-0000-4000-8000-0000000000${koniec}`;
const [FIRMA, INNA, FAKTURA, CUDZA, SZABLON, ZAKUP] = ['01', '02', 'a1', 'a2', 'b1', 'a3'].map(uuid) as [string, string, string, string, string, string];
const PASS = 'RlsOdpowiedziPass2026Aa!';
const OSOBY = ['owner', 'admin', 'ksiegowa', 'czlonek', 'obcy'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const klienci = {} as Record<Osoba, SupabaseClient>;
const email = (o: Osoba) => `rls-odpowiedzi-${o}@ksef-saas.test`;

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

const zapisz = async (osoba: Osoba, z: { id?: string; rodzaj?: string; dotyczy?: string; firma?: string; odpowiedz?: object } = {}) => {
  const { data, error } = await klienci[osoba].rpc('odpowiedz_ksiegowa_zapisz', {
    p_firma: z.firma ?? FIRMA, p_rodzaj: z.rodzaj ?? 'okres_uslugi', p_dotyczy: z.dotyczy ?? 'faktura', p_dotyczy_id: z.id ?? FAKTURA, p_odpowiedz: z.odpowiedz ?? { okres: 'nastepny' },
  });
  if (error) throw error;
  return data as { status: string; code?: string };
};

async function wBazie() {
  const { data, error } = await admin.from('odpowiedzi_ksiegowe').select('dotyczy, dotyczy_id, odpowiedz, odpowiedzial').eq('tenant_id', FIRMA).order('dotyczy');
  if (error) throw error;
  return data;
}
async function slady() {
  const { data, error } = await admin.from('audit_logs').select('id, user_id, metadata').eq('tenant_id', FIRMA).eq('action', 'ledger_answer.saved').order('created_at');
  if (error) throw error;
  return data;
}
async function noweSlady(co: () => Promise<unknown>) {
  const przed = new Set((await slady()).map((s) => s.id));
  await co();
  return (await slady()).filter((s) => !przed.has(s.id)).map((s) => ({ user_id: s.user_id, ...(s.metadata as object) }));
}

async function sprzatnij() {
  for (const t of ['odpowiedzi_ksiegowe', 'recurring_invoices']) bezBledu(await admin.from(t).delete().in('tenant_id', [FIRMA, INNA]));
  for (const f of [FAKTURA, CUDZA, ZAKUP]) bezBledu(await admin.from('invoices').delete().eq('id', f));
  bezBledu(await admin.from('memberships').delete().in('organization_id', [FIRMA, INNA]));
}

const faktura = (nr: string, idFaktury: string, firma: string, direction = 'outgoing') => ({
  id: idFaktury, tenant_id: firma, direction, origin: 'app', internal_number: nr, invoice_type: 'VAT', invoice_kind: 'regular', issue_date: '2026-10-28',
  seller_nip: '9480000050', buyer_nip: '9480000050', gross_total: 1230, net_total: 1000, vat_total: 230, currency: 'PLN', ksef_status: 'draft',
  fa3_data: { internalNumber: nr, type: 'VAT' }, seller_data: { nip: '9480000050' }, buyer_data: { nip: '9480000050', name: 'Kontrahent testowy' },
});

describe.skipIf(!hasDatabase)('00260: odpowiedzi na pytania programu na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await zapewnijOsobe(email(o));
    await sprzatnij();
    bezBledu(await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }));
    bezBledu(await admin.from('tenants').upsert([{ id: FIRMA, nip: '9480000050', name: 'Firma 00260' }, { id: INNA, nip: '9480000067', name: 'Inna firma 00260' }]));
    const czlonek = (organization_id: string, o: Osoba, role: string) => ({ organization_id, user_id: id[o], role, status: 'active' });
    bezBledu(await admin.from('memberships').insert([
      czlonek(FIRMA, 'owner', 'owner'), czlonek(FIRMA, 'admin', 'admin'), czlonek(FIRMA, 'ksiegowa', 'accountant'), czlonek(FIRMA, 'czlonek', 'member'), czlonek(INNA, 'obcy', 'owner'),
    ]));
    bezBledu(await admin.from('invoices').insert([faktura('FV/1', FAKTURA, FIRMA), faktura('Z/1', ZAKUP, FIRMA, 'incoming')]));
    bezBledu(await admin.from('invoices').insert(faktura('FV/2', CUDZA, INNA)));
    bezBledu(await admin.from('recurring_invoices').insert({ id: SZABLON, tenant_id: FIRMA, template_invoice_id: FAKTURA, name: 'Czynsz', frequency: 'monthly', day_of_month: 28, next_run_date: '2026-11-28' }));
    for (const o of OSOBY) klienci[o] = await zaloguj(o, o === 'obcy' ? INNA : FIRMA);
  }, 60_000);

  beforeEach(async () => bezBledu(await admin.from('odpowiedzi_ksiegowe').delete().eq('tenant_id', FIRMA)));
  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it.each(['owner', 'admin'] as const)('%s zapisuje i zmienia odpowiedź, a każda zmiana ma ślad z tym, co było i co jest', async (osoba) => {
    const dodane = await noweSlady(async () => {
      expect(await zapisz(osoba)).toEqual({ status: 'saved' });
      expect(await zapisz(osoba)).toEqual({ status: 'unchanged' });
      expect(await zapisz(osoba, { odpowiedz: { okres: 'inny', od: '2026-11-01', do: '2026-11-30' } })).toEqual({ status: 'saved' });
    });
    expect(await wBazie()).toEqual([{ dotyczy: 'faktura', dotyczy_id: FAKTURA, odpowiedz: { okres: 'inny', od: '2026-11-01', do: '2026-11-30' }, odpowiedzial: id[osoba] }]);
    const wspolne = { user_id: id[osoba], role: osoba, rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczyId: FAKTURA };
    expect(dodane).toEqual([
      { ...wspolne, przed: null, po: { okres: 'nastepny' } },
      { ...wspolne, przed: { okres: 'nastepny' }, po: { okres: 'inny', od: '2026-11-01', do: '2026-11-30' } },
    ]);
  });

  it('odmowy niczego nie zapisują i nie zostawiają śladu: rola, inna firma, cudza faktura, zakup, zły identyfikator', async () => {
    const dodane = await noweSlady(async () => {
      for (const [osoba, z, code] of [
        ['ksiegowa', {}, 'role'], ['czlonek', {}, 'role'], ['obcy', {}, 'tenant'], ['obcy', { firma: INNA }, 'not_found'], ['owner', { firma: INNA }, 'tenant'],
        ['owner', { id: CUDZA }, 'not_found'], ['owner', { id: ZAKUP }, 'not_found'], ['owner', { id: 'nie-uuid' }, 'not_found'],
        ['owner', { dotyczy: 'szablon' }, 'not_found'], ['owner', { dotyczy: 'nabywca', id: '1234567890' }, 'not_found'],
      ] as const) expect(await zapisz(osoba, z), JSON.stringify([osoba, z])).toEqual({ status: 'refused', code });
      for (const odpowiedz of [['tablica'], {}, { okres: 'kiedys' }, { okres: 'inny', od: '2026-11-01' }, { okres: 'nie', x: 1 }]) {
        await expect(zapisz('owner', { odpowiedz }), JSON.stringify(odpowiedz)).rejects.toMatchObject({ code: '23514' });
      }
      for (const odpowiedz of [{ okres: 'czeka' }, { okres: 'inny', od: '2026-11-30', do: '2026-11-01' }, { okres: 'inny', od: '2026-01-01', do: '2027-01-01' }]) {
        expect(await zapisz('owner', { odpowiedz }), JSON.stringify(odpowiedz)).toEqual({ status: 'refused', code: 'answer' });
      }
      await expect(zapisz('owner', { odpowiedz: { okres: 'inny', od: 'jutro', do: '2026-11-30' } })).rejects.toMatchObject({ code: '22007' });
      await expect(zapisz('owner', { dotyczy: 'szablon', id: SZABLON, odpowiedz: { okres: 'inny', od: '2026-11-01', do: '2026-11-30' } })).rejects.toMatchObject({ code: '23514' });
    });
    expect([await wBazie(), dodane]).toEqual([[], []]);
  });

  it('pytanie o korektę (Z-076, 00285): odpowiada właściciel, administrator i księgowa firmy, inna firma i członek nie, a zmiana zostawia ślad', async () => {
    const KOREKTA = uuid('a8');
    const kor = (z: { odpowiedz?: object; firma?: string; id?: string; dotyczy?: string } = {}) => ({ rodzaj: 'korekta', id: KOREKTA, odpowiedz: { przyczyna: 'nowa_okolicznosc', okolicznosci: 'nie' }, ...z });
    bezBledu(await admin.from('invoices').delete().eq('id', KOREKTA));
    bezBledu(await admin.from('invoices').insert({ ...faktura('KOR/1', KOREKTA, FIRMA), invoice_type: 'KOR', correction_cause: 'nowa_okolicznosc' }));
    try {
      for (const osoba of ['owner', 'admin', 'ksiegowa'] as const) {
        const dodane = await noweSlady(async () => {
          expect(await zapisz(osoba, kor())).toEqual({ status: 'saved' });
          expect(await zapisz(osoba, kor())).toEqual({ status: 'unchanged' });
          expect(await zapisz(osoba, kor({ odpowiedz: { przyczyna: 'cofniecie_korekty', okolicznosci: 'nie', omylka: 'tak' } }))).toEqual({ status: 'saved' });
        });
        expect(dodane).toMatchObject([
          { user_id: id[osoba], rodzaj: 'korekta', dotyczyId: KOREKTA, przed: null, po: { przyczyna: 'nowa_okolicznosc' } },
          { user_id: id[osoba], przed: { przyczyna: 'nowa_okolicznosc' }, po: { przyczyna: 'cofniecie_korekty', omylka: 'tak' } },
        ]);
        expect([...(await czytajOdpowiedziKorekt(klienci.czlonek, FIRMA))]).toEqual([[KOREKTA, { przyczyna: 'cofniecie_korekty', okolicznosci: 'nie', omylka: 'tak' }]]);
        expect((await czytajOdpowiedziKorekt(klienci.obcy, FIRMA)).size).toBe(0);
        bezBledu(await admin.from('odpowiedzi_ksiegowe').delete().eq('tenant_id', FIRMA));
      }
      for (const [osoba, z, code] of [
        // Prawo księgowej kończy się na korekcie: pytania o okres tej samej firmy nadal nie zapisze.
        ['ksiegowa', {}, 'role'], ['czlonek', kor(), 'role'], ['obcy', kor(), 'tenant'], ['obcy', kor({ firma: INNA }), 'not_found'], ['owner', kor({ id: FAKTURA }), 'not_found'], ['owner', kor({ dotyczy: 'szablon', id: SZABLON }), 'not_found'],
      ] as const) expect(await zapisz(osoba, z), JSON.stringify([osoba, z])).toEqual({ status: 'refused', code });
      const p = { przyczyna: 'bledny_nip' };
      for (const odpowiedz of [{}, { okolicznosci: 'nie' }, { ...p, okolicznosci: 'moze' }, { okolicznosci: 'nie', przyczyna: 'inna' }, { ...p, okolicznosci: 'nie', omylka: null }, { ...p, okolicznosci: 'nie', nowa: 'moze' }, { ...p, okolicznosci: 'nie', x: 1 }]) {
        await expect(zapisz('owner', kor({ odpowiedz })), JSON.stringify(odpowiedz)).rejects.toMatchObject({ code: '23514' });
      }
      // Rodzaj bez własnego CHECK kształtu: śmieciowy wpis zatrzymałby migrację zadania, które ten CHECK dodaje.
      expect(await zapisz('owner', { rodzaj: 'nieznany', id: KOREKTA, odpowiedz: { a: 1 } })).toEqual({ status: 'refused', code: 'kind' });
      // 00293: kolumna faktury przyjmuje te same pięć przyczyn co odpowiedź i nic poza nimi, także od klucza serwisowego.
      const zapisana = async (przyczyna: string | null) => {
        const { data, error } = await admin.from('invoices').update({ correction_cause: przyczyna }).eq('id', KOREKTA).select('correction_cause');
        return error?.code ?? data?.[0]?.correction_cause;
      };
      for (const przyczyna of [...CORRECTION_CAUSES, null]) expect(await zapisana(przyczyna), String(przyczyna)).toBe(przyczyna);
      expect(await zapisana('inna')).toBe('23514');
      expect(await wBazie()).toEqual([]);
    } finally {
      await admin.from('invoices').delete().eq('id', KOREKTA);
    }
  });

  it('00265 (Z-016): każda odpowiedź o najmie z listy w kodzie zapisuje się ze śladem, a spoza listy nie', async () => {
    const cele = { firma: '2027', nabywca: '2027:PL1234567890' } as const;
    for (const rodzaj of RODZAJE_PYTAN_NAJMU) {
      for (const dotyczy of ['firma', 'nabywca'] as const) {
        const opcje = Object.keys(opcjeNajmu(rodzaj, dotyczy) ?? {});
        for (const wybor of opcje) expect(await zapisz('owner', { rodzaj, dotyczy, id: cele[dotyczy], odpowiedz: { wybor } }), `${rodzaj} ${dotyczy} ${wybor}`).toEqual({ status: 'saved' });
        for (const odpowiedz of [{ wybor: 'moze' }, {}, { wybor: 'nie_wiem', x: 1 }, ...(opcje.length === 0 ? [{ wybor: 'nie_wiem' }] : [])]) {
          await expect(zapisz('owner', { rodzaj, dotyczy, id: cele[dotyczy], odpowiedz }), `${rodzaj} ${dotyczy}`).rejects.toMatchObject({ code: '23514' });
        }
      }
    }
    for (const id of ['2027:PL1', 'rok']) await expect(zapisz('owner', { rodzaj: 'najem_warunki', dotyczy: 'firma', id, odpowiedz: { wybor: 'tak' } })).rejects.toMatchObject({ code: '23514' });
    expect(await zapisz('owner', { rodzaj: 'inne', dotyczy: 'firma', id: '2027', odpowiedz: { wybor: 'tak' } })).toEqual({ status: 'refused', code: 'kind' });
    expect(await zapisz('ksiegowa', { rodzaj: 'najem_warunki', dotyczy: 'firma', id: '2027', odpowiedz: { wybor: 'tak' } })).toEqual({ status: 'refused', code: 'role' });
    const dodane = await noweSlady(() => zapisz('admin', { rodzaj: 'najem_warunki', dotyczy: 'firma', id: '2027', odpowiedz: { wybor: 'tak' } }));
    expect(dodane).toMatchObject([{ rodzaj: 'najem_warunki', dotyczyId: '2027', przed: { wybor: 'nie_wiem' }, po: { wybor: 'tak' } }]);

    const dane = await czytajDaneNajmu(klienci.czlonek, FIRMA, 2027, [], [{ najem: true }]);
    expect([...dane!.odpowiedzi].sort()).toEqual([
      [kluczNajmu('najem_powiazanie', 'nabywca', cele.nabywca), 'nie_wiem'], [kluczNajmu('najem_warunki', 'firma', '2027'), 'tak'],
      [kluczNajmu('najem_wlasnosc', 'firma', '2027'), 'nie_wiem'], [kluczNajmu('najem_wlasnosc', 'nabywca', cele.nabywca), 'nie_wiem'],
    ]);
    expect((await czytajDaneNajmu(klienci.obcy, FIRMA, 2027, [], [{ najem: true }]))!.odpowiedzi.size).toBe(0);
    // Odpowiedzi o najmie nie mieszają się z odpowiedziami o okres.
    expect((await czytajPodstawyOkresu(klienci.czlonek, FIRMA)).odpowiedzi.size).toBe(0);
  });

  it('00283 (Z-132): odpowiedź o noclegi jest jedna na firmę, z dwóch dozwolonych, ze śladem, a program ją czyta', async () => {
    const noclegi = { rodzaj: 'noclegi', dotyczy: 'firma', id: FIRMA };
    for (const z of [{ odpowiedz: { doby: 'moze' } }, { odpowiedz: { doby: 'tak', x: 1 } }, { odpowiedz: {} }, { id: INNA, odpowiedz: { doby: 'tak' } }, { dotyczy: 'faktura', id: FAKTURA, odpowiedz: { doby: 'tak' } }]) {
      await expect(zapisz('owner', { ...noclegi, ...z }), JSON.stringify(z)).rejects.toMatchObject({ code: '23514' });
    }
    expect(await zapisz('czlonek', { ...noclegi, odpowiedz: { doby: 'tak' } })).toEqual({ status: 'refused', code: 'role' });
    const dodane = await noweSlady(async () => {
      for (const doby of ['nie', 'tak']) expect(await zapisz('admin', { ...noclegi, odpowiedz: { doby } })).toEqual({ status: 'saved' });
    });
    expect(dodane).toMatchObject([{ rodzaj: 'noclegi', przed: null, po: { doby: 'nie' } }, { rodzaj: 'noclegi', przed: { doby: 'nie' }, po: { doby: 'tak' } }]);
    expect(await wBazie()).toMatchObject([{ dotyczy: 'firma', dotyczy_id: FIRMA, odpowiedz: { doby: 'tak' } }]);
    const podstawy = await czytajPodstawyOkresu(klienci.czlonek, FIRMA);
    expect([podstawy.noclegi, podstawy.odpowiedzi.size]).toEqual([{ doby: 'tak' }, 0]);
    expect((await czytajPodstawyOkresu(klienci.obcy, FIRMA)).noclegi).toBeNull();
  });

  it('granica roku przy 29 lutego taka sama jak w aplikacji', async () => {
    for (const [od, doDnia, status] of [['2028-02-29', '2029-02-28', 'saved'], ['2028-02-29', '2029-03-01', 'refused'], ['2027-03-01', '2028-02-29', 'saved'], ['2027-02-28', '2028-02-28', 'refused']] as const) {
      const odpowiedz = { okres: 'inny', od, do: doDnia };
      expect((await zapisz('owner', { odpowiedz })).status, `${od} ${doDnia}`).toBe(status);
      expect(odczytajOdpowiedzOkres('faktura', odpowiedz).ok).toBe(status === 'saved');
    }
  });

  it('bez funkcji nikt z sesji nie zapisze, nie zmieni i nie usunie, a gość nie wywoła funkcji', async () => {
    await zapisz('owner');
    const tabela = klienci.owner.from('odpowiedzi_ksiegowe');
    const wiersz = { tenant_id: FIRMA, rodzaj: 'okres_uslugi', dotyczy: 'szablon', dotyczy_id: SZABLON, odpowiedz: { okres: 'nie' } };
    for (const proba of [tabela.insert(wiersz), tabela.update({ odpowiedz: { okres: 'nie' } }).eq('tenant_id', FIRMA), tabela.delete().eq('tenant_id', FIRMA)]) {
      expect((await proba).error?.code).toBe('42501');
    }
    const gosc = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    expect((await gosc.rpc('odpowiedz_ksiegowa_zapisz', { p_firma: FIRMA, p_rodzaj: 'okres_uslugi', p_dotyczy: 'faktura', p_dotyczy_id: FAKTURA, p_odpowiedz: {} })).error?.code).toBe('42501');
    expect(await wBazie()).toHaveLength(1);
  });

  it('odczyt programu: członek firmy widzi odpowiedzi i wzór szablonu, inna firma nie widzi niczego', async () => {
    await zapisz('owner', { dotyczy: 'szablon', id: SZABLON, odpowiedz: { okres: 'poprzedni' } });
    // Okres dłuższy niż rok program odrzuca także przy odczycie, więc to brak odpowiedzi.
    bezBledu(await admin.from('odpowiedzi_ksiegowe').insert({ tenant_id: FIRMA, rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczy_id: FAKTURA, odpowiedz: { okres: 'inny', od: '2026-01-01', do: '2028-01-01' } }));
    const podstawy = await czytajPodstawyOkresu(klienci.czlonek, FIRMA);
    expect([[...podstawy.odpowiedzi], [...podstawy.wzory]]).toEqual([[[`szablon:${SZABLON}`, { okres: 'poprzedni' }]], [FAKTURA]]);
    expect((await klienci.obcy.from('odpowiedzi_ksiegowe').select('id')).data).toEqual([]);
    expect(await firmaMaUslugiZaOkres(klienci.czlonek, FIRMA, { odpowiedzi: new Map(), wzory: new Set() }, [])).toBe(false);
    const obce = await czytajPodstawyOkresu(klienci.obcy, FIRMA);
    expect([obce.odpowiedzi.size, obce.wzory.size]).toEqual([0, 0]);
  });

  it('po zmianie wzoru dawny wzór czeka na odpowiedź, po usunięciu szablonu jego odpowiedź zostaje przy fakturach, a usunięcie firmy przechodzi', async () => {
    const [DRUGA, MIESIECZNA, KWARTALNA, ZNIKAJACA, JEJ_FV] = ['a4', 'a5', 'a6', '03', 'a7'].map(uuid) as [string, string, string, string, string];
    const [poprzedni, czeka] = [{ okres: 'poprzedni' }, { okres: 'czeka' }];
    const szablon = (tenant: string, wzor: string) => ({ tenant_id: tenant, template_invoice_id: wzor, name: 'Czynsz', frequency: 'monthly', day_of_month: 28, next_run_date: '2026-11-28' });
    const dodane = [DRUGA, MIESIECZNA, KWARTALNA];
    try {
      bezBledu(await admin.from('invoices').insert([
        faktura('FV/3', DRUGA, FIRMA),
        { ...faktura('FV/4', MIESIECZNA, FIRMA), recurring_invoice_id: SZABLON, recurring_period: '2026-10' },
        { ...faktura('FV/5', KWARTALNA, FIRMA), recurring_invoice_id: SZABLON, recurring_period: '2026-Q4' },
      ].map((f) => ({ recurring_invoice_id: null, recurring_period: null, ...f }))));
      expect(await firmaMaUslugiZaOkres(klienci.owner, FIRMA, { odpowiedzi: new Map(), wzory: new Set() }, [])).toBe(true);
      await zapisz('owner', { dotyczy: 'szablon', id: SZABLON, odpowiedz: poprzedni });
      const przyFakturach = async () => (await wBazie()).filter((w) => w.dotyczy === 'faktura').map((w) => [w.dotyczy_id, w.odpowiedz]).sort();
      bezBledu(await klienci.owner.from('recurring_invoices').update({ template_invoice_id: DRUGA }).eq('id', SZABLON));
      expect(await przyFakturach()).toEqual([[FAKTURA, czeka]]);
      expect([...(await czytajPodstawyOkresu(klienci.owner, FIRMA)).wzory].sort()).toEqual([FAKTURA, DRUGA]);
      const kopie = await noweSlady(async () => bezBledu(await klienci.admin.from('recurring_invoices').delete().eq('id', SZABLON)));
      expect(kopie.map((k) => (k as { dotyczyId?: string }).dotyczyId).sort()).toEqual([DRUGA, MIESIECZNA]);
      expect(kopie.find((k) => (k as { dotyczyId?: string }).dotyczyId === DRUGA)).toMatchObject({ user_id: id.admin, zrodlo: 'dawny_wzor', po: czeka });
      expect(kopie.find((k) => (k as { dotyczyId?: string }).dotyczyId === MIESIECZNA)).toMatchObject({ user_id: id.admin, zrodlo: 'kopia_z_szablonu', szablonId: SZABLON, przed: null, po: poprzedni });
      expect(await przyFakturach()).toEqual([[FAKTURA, czeka], [DRUGA, czeka], [MIESIECZNA, poprzedni]]);
      // Odpowiedź klienta zastępuje znacznik.
      expect(await zapisz('owner', { id: DRUGA })).toEqual({ status: 'saved' });
      expect([...(await czytajPodstawyOkresu(klienci.owner, FIRMA)).wzory]).toEqual([FAKTURA]);

      bezBledu(await admin.from('tenants').upsert({ id: ZNIKAJACA, nip: '9480000073', name: 'Firma do usunięcia 00260' }));
      bezBledu(await admin.from('invoices').insert(faktura('FV/6', JEJ_FV, ZNIKAJACA)));
      // Faktura z szablonu, żeby wyzwalacz miał co kopiować w trakcie kaskady.
      const nowy = await admin.from('recurring_invoices').insert(szablon(ZNIKAJACA, JEJ_FV)).select('id').single();
      bezBledu(nowy);
      bezBledu(await admin.from('odpowiedzi_ksiegowe').insert({ tenant_id: ZNIKAJACA, rodzaj: 'okres_uslugi', dotyczy: 'szablon', dotyczy_id: (nowy.data as { id: string }).id, odpowiedz: poprzedni }));
      bezBledu(await admin.from('invoices').insert({ ...faktura('FV/7', uuid('a8'), ZNIKAJACA), recurring_invoice_id: (nowy.data as { id: string }).id, recurring_period: '2026-10' }));
      bezBledu(await admin.from('tenants').delete().eq('id', ZNIKAJACA));
      expect((await admin.from('odpowiedzi_ksiegowe').select('id').eq('tenant_id', ZNIKAJACA)).data).toEqual([]);
    } finally {
      for (const f of dodane) await admin.from('invoices').delete().eq('id', f);
    }
  });
});
