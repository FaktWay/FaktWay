import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { kosztyKsefSprzedOkresu, wybierzKosztyOkresu, type WierszKosztu } from '@/lib/exports/odliczenie-dane';

import { getRlsTestEnvironment } from './helpers/rls-environment';

// Czy firma ma biuro, mówi test; powiązanie z biurem czyta osobny klient serwisowy z konfiguracji aplikacji, a sprawdza je `rls-biuro`.
const m = vi.hoisted(() => ({ biuro: false }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), firmaMaBiuro: async () => m.biuro }));

/**
 * Z-078 na prawdziwej bazie: zapytania o koszty z KSeF odliczane w innym miesiącu niż wystawienie (`or()` z chwilą
 * nadania numeru, ścieżki JSON adnotacji) i 00266, czyli dwa nowe rodzaje odpowiedzi zapisywane funkcją z 00260.
 */
const hasDatabase = ['URL', 'ANON_KEY', 'SERVICE_ROLE_KEY'].every((k) => process.env[`RLS_TEST_SUPABASE_${k}`]?.trim());
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey) : (null as unknown as SupabaseClient);

const FIRMA = 'f0780000-0000-4000-8000-0000000000c1';
const EMAIL = 'rls-odliczenie-owner@ksef-saas.test';
const PASS = 'RlsOdliczeniePass2027Aa!';
let owner: SupabaseClient;
let n = 0;

const bezBledu = ({ error }: { error: unknown }) => {
  if (error) throw error;
};

/** Koszt ze skrzynki KSeF: faktura otrzymana i wydatek. */
async function koszt(k: { wystawiony: string; numer: string | null; ksefNumer?: string; srodowisko?: 'test' | 'production'; p16: 1 | 2 | null; zaplacono?: string; dataKosztu?: string; zmniejsza?: object[] }): Promise<string> {
  n += 1;
  const koniec = String(n).padStart(12, '0');
  const znak = k.zmniejsza ? -1 : 1;
  const [faktura, wydatek] = [`f0781111-0000-4000-8000-${koniec}`, `f0782222-0000-4000-8000-${koniec}`];
  bezBledu(await admin.from('invoices').insert({
    id: faktura, tenant_id: FIRMA, direction: 'incoming', origin: 'ksef_inbox', internal_number: `FZ/${n}`, invoice_type: 'VAT', invoice_kind: 'regular', issue_date: k.wystawiony,
    seller_nip: '1234567890', buyer_nip: '9480000014', net_total: 1000, vat_total: 230, gross_total: 1230, ksef_status: 'accepted', ksef_environment: k.srodowisko ?? 'test',
    ksef_number: k.ksefNumer ?? `1234567890-20270610-${koniec}-00`, ksef_accepted_at: k.numer, xml_storage_path: 'x.xml', seller_data: { nip: '1234567890' }, buyer_data: { nip: '9480000014' },
    fa3_data: k.p16 === null ? { _ksefContent: 'unreadable' } : { _ksefContent: 'ok', inboxContent: { annotations: { cashMethod: k.p16 }, ...(k.zmniejsza ? { correctedInvoices: k.zmniejsza } : {}) } },
  }));
  bezBledu(await admin.from('expenses').insert({
    id: wydatek, tenant_id: FIRMA, source: 'ksef_inbox', ksef_invoice_id: faktura, issue_date: k.dataKosztu ?? k.wystawiony, document_number: `FZ/${n}`, document_type: 'invoice', seller_name: 'Sprzedawca',
    seller_nip: '1234567890', net_amount: 1000 * znak, vat_amount: 230 * znak, gross_amount: 1230 * znak, vat_deductible_amount: 230 * znak, vat_rate: '23', kpir_column: 'col_13', category_label: 'Inne',
    is_deductible: true, is_reviewed: true, paid_at: k.zaplacono ?? null,
  }));
  return wydatek;
}

const OSTATNI: Record<string, string> = { '2027-01': '31', '2027-02': '28', '2027-03': '31', '2027-04': '30', '2027-05': '31', '2027-06': '30' };
async function wybor(mies: string, client: SupabaseClient = owner) {
  const okres = { periodStart: `${mies}-01`, periodEnd: `${mies}-${OSTATNI[mies]}` };
  const kolumny = 'id, issue_date, document_number, ksef_invoice_id, vat_deductible_amount, paid_at';
  const { data, error } = await client.from('expenses').select(kolumny).eq('tenant_id', FIRMA).gte('issue_date', okres.periodStart).lte('issue_date', okres.periodEnd);
  if (error) throw error;
  const dobrane = await kosztyKsefSprzedOkresu<WierszKosztu>(client, FIRMA, 'test', okres, kolumny);
  return wybierzKosztyOkresu(client, FIRMA, 'test', okres, [...(data as WierszKosztu[]), ...dobrane]);
}
/** Numery kosztów miesiąca; z gwiazdką te bez ustalonego miesiąca. */
async function miesiac(mies: string, client: SupabaseClient = owner): Promise<string[]> {
  const { koszty } = await wybor(mies, client);
  return koszty.map(({ wiersz, odmowa }) => `${String(wiersz.document_number)}${odmowa ? '*' : ''}`).sort();
}
const zapisz = async (rodzaj: string, id: string, odpowiedz: object) => {
  const { data, error } = await owner.rpc('odpowiedz_ksiegowa_zapisz', { p_firma: FIRMA, p_rodzaj: rodzaj, p_dotyczy: 'koszt', p_dotyczy_id: id, p_odpowiedz: odpowiedz });
  if (error) throw error;
  return data as { status: string };
};

async function sprzatnij() {
  for (const t of ['odpowiedzi_ksiegowe', 'expenses', 'invoices']) bezBledu(await admin.from(t).delete().eq('tenant_id', FIRMA));
}

describe.skipIf(!hasDatabase)('Z-078: miesiąc odliczenia VAT z kosztu na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    const { data } = await admin.auth.admin.createUser({ email: EMAIL, password: PASS, email_confirm: true });
    let id = data.user?.id;
    for (let page = 1; !id && page < 50; page++) {
      id = (await admin.auth.admin.listUsers({ page, perPage: 1000 })).data.users.find((u) => u.email === EMAIL)?.id;
    }
    if (!id) throw new Error('nie ma konta testowego');
    bezBledu(await admin.from('users').upsert({ id, name: 'owner' }, { onConflict: 'id' }));
    // `audit_logs` jest tylko do dopisywania, więc firma zostaje między przebiegami (upsert).
    bezBledu(await admin.from('tenants').upsert({ id: FIRMA, nip: '9480000014', name: 'Firma 00266' }));
    await sprzatnij();
    bezBledu(await admin.from('memberships').delete().eq('organization_id', FIRMA));
    bezBledu(await admin.from('memberships').insert({ organization_id: FIRMA, user_id: id, role: 'owner', status: 'active' }));
    owner = createClient(environment!.url, environment!.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { 'x-active-org': FIRMA } },
    });
    bezBledu(await owner.auth.signInWithPassword({ email: EMAIL, password: PASS }));
  }, 60_000);
  beforeEach(async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    n = 0;
    m.biuro = false;
    await sprzatnij();
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (!hasDatabase) return;
    await sprzatnij();
    bezBledu(await admin.from('memberships').delete().eq('organization_id', FIRMA));
  });

  it('numer z następnego miesiąca czasu polskiego, metoda kasowa i nieznane P_16: miesiące z sesji klienta i z klucza serwisowego', async () => {
    await koszt({ wystawiony: '2027-03-31', numer: '2027-03-31T22:30:00+00:00', p16: 2 }); // FZ/1: kwiecień
    await koszt({ wystawiony: '2027-01-12', numer: '2027-01-12T10:00:00+00:00', p16: 1, zaplacono: '2027-02-10' }); // FZ/2: luty
    await koszt({ wystawiony: '2027-01-12', numer: '2027-01-12T10:00:00+00:00', p16: 1 }); // FZ/3: bez zapłaty nigdzie
    await koszt({ wystawiony: '2027-03-02', numer: '2027-03-02T10:00:00+00:00', p16: null }); // FZ/4: brak w marcu
    await koszt({ wystawiony: '2027-05-20', numer: null, p16: 2 }); // FZ/5: dzień z numeru, 10.06.2027
    for (const client of [owner, admin]) {
      const wynik = [];
      for (const mies of Object.keys(OSTATNI)) wynik.push(await miesiac(mies, client));
      expect(wynik).toEqual([[], ['FZ/2'], ['FZ/4*'], ['FZ/1'], [], ['FZ/5']]);
    }
  });

  it('data wystawienia poprawiona przy koszcie i korekta zmniejszająca sprzed zapłaty: VAT nie ginie i nie wychodzi za wysoki', async () => {
    await koszt({ wystawiony: '2027-04-01', dataKosztu: '2027-03-31', numer: '2027-04-01T10:00:00+00:00', p16: 2 }); // FZ/1: kwiecień
    await koszt({ wystawiony: '2027-01-12', numer: '2027-01-12T10:00:00+00:00', p16: 1, zaplacono: '2027-04-08' }); // FZ/2: kwiecień, z korektą
    await koszt({ wystawiony: '2027-02-10', numer: '2027-02-10T10:00:00+00:00', p16: 1, zmniejsza: [{ ksefNumber: '1234567890-20270610-000000000002-00' }] }); // FZ/3
    expect([await miesiac('2027-02'), await miesiac('2027-03'), await miesiac('2027-04')]).toEqual([['FZ/3*'], [], ['FZ/1', 'FZ/2*']]);
  });

  it('zapłata z pierwszego i ostatniego dnia miesiąca należy do niego, a koszt z innego środowiska KSeF nie należy nigdzie', async () => {
    const styczen = { wystawiony: '2027-01-12', numer: '2027-01-12T10:00:00+00:00', p16: 1 } as const;
    await koszt({ ...styczen, zaplacono: '2027-04-01' }); // FZ/1
    // 30.04.2027 to ostatni dzień roboczy miesiąca, więc należy do kwietnia albo maja: brak w obu.
    await koszt({ ...styczen, zaplacono: '2027-04-30' }); // FZ/2
    await koszt({ ...styczen, zaplacono: '2027-04-08', srodowisko: 'production' }); // FZ/3
    await koszt({ wystawiony: '2027-03-28', numer: '2027-04-02T10:00:00+00:00', p16: 2, srodowisko: 'production' }); // FZ/4
    expect([await miesiac('2027-01'), await miesiac('2027-03'), await miesiac('2027-04'), await miesiac('2027-05')]).toEqual([[], [], ['FZ/1', 'FZ/2*'], ['FZ/2*']]);
  });

  it('korekta zatrzymuje tylko fakturę, którą może poprawiać', async () => {
    await koszt({ wystawiony: '2027-01-12', numer: '2027-01-12T10:00:00+00:00', p16: 1, zaplacono: '2027-04-08' }); // FZ/1
    await koszt({ wystawiony: '2027-03-05', numer: '2027-03-05T10:00:00+00:00', p16: 1, zaplacono: '2027-04-09' }); // FZ/2: po korekcie
    // FZ/3: faktura bez numeru KSeF, więc żaden z tych kosztów; faktura z innego dnia.
    await koszt({ wystawiony: '2027-02-10', numer: '2027-02-10T10:00:00+00:00', p16: 1, zmniejsza: [{ number: 'FV/9', issueDate: '2025-11-03', withoutKsefNumber: true }, { issueDate: '2027-01-05' }] });
    expect(await miesiac('2027-04')).toEqual(['FZ/1', 'FZ/2']);
    // FZ/4: oryginał korekty jest nieczytelny, więc nie wiadomo, czego dotyczy; nie dotyczy faktury wystawionej po niej.
    await koszt({ wystawiony: '2027-02-11', numer: '2027-02-11T10:00:00+00:00', p16: null, zmniejsza: [] });
    expect(await miesiac('2027-04')).toEqual(['FZ/1*', 'FZ/2']);
  });

  it('bez zapisanej chwili numer z ostatniego dnia miesiąca: brak w obu miesiącach, a przy późniejszej zapłacie kasowej kwota', async () => {
    await koszt({ wystawiony: '2027-01-12', numer: null, ksefNumer: '1234567890-20270131-000000000001-00', p16: 2 }); // FZ/1: styczeń albo luty
    await koszt({ wystawiony: '2027-01-12', numer: null, ksefNumer: '1234567890-20270131-000000000002-00', p16: 1, zaplacono: '2027-05-10' }); // FZ/2: maj w obu przypadkach
    expect([await miesiac('2027-01'), await miesiac('2027-02'), await miesiac('2027-05')]).toEqual([['FZ/1*'], ['FZ/1*'], ['FZ/2']]);
  });

  it('pytania i uwagi: bez odpowiedzi pierwsze, zbędne pytanie znika, firma z biurem nie dostaje żadnego', async () => {
    const pozna = await koszt({ wystawiony: '2027-01-15', numer: '2027-06-10T09:00:00+00:00', p16: 2 });
    const oba = await koszt({ wystawiony: '2027-01-10', numer: '2027-06-10T09:00:00+00:00', p16: 1, zaplacono: '2027-01-29' });
    const pytania = async (mies: string) => (await wybor(mies)).pytania.map((p) => [p.koszt.numer, p.pytanie, p.odpowiedz !== null]);
    expect(await pytania('2027-06')).toEqual([['FZ/2', 'wplyw', false], ['FZ/2', 'otrzymanie', false], ['FZ/1', 'otrzymanie', false]]);
    expect(await pytania('2027-04')).toEqual([]);

    m.biuro = true;
    const zBiurem = await wybor('2027-06');
    expect([zBiurem.pytania, zBiurem.koszty.map((k) => /biuro rachunkowe/.test(k.odmowa ?? ''))]).toEqual([[], [true, true]]);
    m.biuro = false;

    await zapisz('odliczenie_otrzymanie', oba, { otrzymanie: 'ksef' });
    expect(await pytania('2027-06')).toEqual([['FZ/1', 'otrzymanie', false], ['FZ/2', 'otrzymanie', true]]);
    await zapisz('odliczenie_otrzymanie', pozna, { otrzymanie: 'wczesniej', dzien: '2027-01-15' });
    for (const mies of ['2027-01', '2027-06']) expect((await wybor(mies)).uwagi).toEqual([expect.stringMatching(/FZ\/1[\s\S]*styczeń 2027[\s\S]*wymaga korekty/)]);
    expect((await wybor('2027-02')).uwagi).toEqual([]);
  });

  it('00266: odpowiedzi zapisuje funkcja z 00260, a po nich miesiąc jest znany', async () => {
    const pozna = await koszt({ wystawiony: '2027-01-15', numer: '2027-06-10T09:00:00+00:00', p16: 2 });
    const kasowa = await koszt({ wystawiony: '2027-01-12', numer: '2027-01-12T10:00:00+00:00', p16: 1, zaplacono: '2027-01-29' });
    expect([await miesiac('2027-01'), await miesiac('2027-02'), await miesiac('2027-06')]).toEqual([['FZ/1*', 'FZ/2*'], ['FZ/1*', 'FZ/2*'], ['FZ/1*']]);
    expect(await zapisz('odliczenie_otrzymanie', pozna, { otrzymanie: 'wczesniej', dzien: '2027-01-15' })).toEqual({ status: 'saved' });
    expect(await zapisz('odliczenie_wplyw', kasowa, { wplyw: '2027-02-01' })).toEqual({ status: 'saved' });
    expect(await zapisz('odliczenie_wplyw', kasowa, { wplyw: '2027-02-01' })).toEqual({ status: 'unchanged' });
    expect([await miesiac('2027-01'), await miesiac('2027-02'), await miesiac('2027-06')]).toEqual([['FZ/1'], ['FZ/2'], []]);
    expect(await zapisz('odliczenie_otrzymanie', pozna, { otrzymanie: 'ksef' })).toEqual({ status: 'saved' });
    expect([await miesiac('2027-01'), await miesiac('2027-06')]).toEqual([[], ['FZ/1']]);
  });

  it('00266: zły kształt odpowiedzi zatrzymuje baza, także przy innym `dotyczy`', async () => {
    const id = 'f0782222-0000-4000-8000-000000000001';
    for (const [rodzaj, odpowiedz] of [
      ['odliczenie_otrzymanie', {}], ['odliczenie_otrzymanie', { otrzymanie: 'wczesniej' }], ['odliczenie_otrzymanie', { otrzymanie: 'ksef', dzien: '2027-01-15' }],
      ['odliczenie_otrzymanie', { wplyw: '2027-01-15' }], ['odliczenie_wplyw', { wplyw: 'jutro' }], ['odliczenie_wplyw', { wplyw: '2027-02-01', x: 1 }],
    ] as const) await expect(zapisz(rodzaj, id, odpowiedz), JSON.stringify([rodzaj, odpowiedz])).rejects.toMatchObject({ code: '23514' });
    // Rodzaju, którego nie ma na liście, nie przyjmuje już funkcja (00283), a wpisu obok niej dalej baza.
    expect(await zapisz('nieznany_rodzaj', id, { wplyw: '2027-02-01' })).toEqual({ status: 'refused', code: 'kind' });
    expect((await admin.from('odpowiedzi_ksiegowe').insert({ tenant_id: FIRMA, rodzaj: 'nieznany_rodzaj', dotyczy: 'koszt', dotyczy_id: id, odpowiedz: { wplyw: '2027-02-01' } })).error?.code).toBe('23514');
    const przyFirmie = await admin.from('odpowiedzi_ksiegowe').insert({ tenant_id: FIRMA, rodzaj: 'odliczenie_wplyw', dotyczy: 'firma', dotyczy_id: '2027', odpowiedz: { wplyw: '2027-02-01' } });
    expect(przyFirmie.error?.code).toBe('23514');
  });
});
