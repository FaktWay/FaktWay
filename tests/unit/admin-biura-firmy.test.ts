import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb, type Row } from '../helpers/fake-supabase-memory';

/**
 * Z-058: operator podpina firmy klientów do biura, odpina je i włącza im moduł
 * składek (`/admin/biura/[id]`). Prawdziwe akcje (także przełącznik flag),
 * odczyty, strona i „Miesiąc klienta”; atrapy dla bazy, dziennika, pamięci
 * podręcznej i sprawdzenia operatora (ono ma własne testy).
 */

const m = vi.hoisted(() => ({ guard: vi.fn(), klient: vi.fn(), audyt: vi.fn(), cache: vi.fn(), sesja: null as unknown }));

vi.mock('@/lib/auth/admin-guard', () => ({ requireAdmin: m.guard }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.klient }));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: async () => m.sesja }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: m.audyt }));
vi.mock('@/lib/cache/invalidation', () => ({ invalidateAllTenantCaches: m.cache }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: async () => false }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', () => ({ czytajTenMiesiac: async () => ({ ok: true }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  notFound: () => {
    throw new Error('test-not-found');
  },
}));

import BiuroPage from '@/app/admin/biura/[id]/page';
import { odepnijFirmeAction, podepnijFirmeAction, szukajFirmyAction, wlaczModulAction } from '@/app/admin/biura/actions';
import { ACTION_LABELS } from '@/lib/audit/labels';
import { czytajMiesiacKlienta } from '@/lib/biuro/miesiac-klienta-dane';

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OPERATOR = { userId: id(900), email: 'operator@example.test' };
const [BIURO, INNE_BIURO, DEMO] = [id(1), id(2), id(3)];
const [ANNA, PIOTR, WLASCICIEL_FIRMY] = [id(11), id(12), id(13)];
/** Fikcyjne NIP-y; dwie firmy mają ten sam. */
const NIP_PODWOJNY = '1234567890';
const [NOWA, BLIZNIACZA, SPOLKA, USUNIETA, ZAJETA, PODPIETA] = [id(101), id(102), id(103), id(104), id(105), id(106)];

const firma = (n: string, name: string, nip: string, o: Row = {}): Row => ({
  id: n, name, nip, created_at: '2026-05-04T10:00:00Z', deleted_at: null, ksef_verified_at: null, ksef_verified_environment: null, ...o,
});
const powiazanie = (n: number, biuro_id: string, tenant_id: string, rodzaj: string): Row => ({
  id: id(n), biuro_id, tenant_id, rodzaj, created_at: '2026-12-01T10:00:00Z',
});
const czlonek = (n: number, organization_id: string, user_id: string, status = 'active', role = 'accountant'): Row => ({
  id: id(n), organization_id, user_id, status, role,
});

const AWARIA = { code: '08006', message: 'awaria' };
let db: MemoryDb;
/** Zapis wszedł, a jego odpowiedź zginęła. */
let zgubOdpowiedz: 'insert' | 'delete' | 'flaga' | null;

/** Atrapa z UNIQUE (tenant_id) z 00243; na prawdziwej bazie sprawdza je `tests/rls-biuro-miesiac.test.ts` (23505). */
function klienciBiura() {
  const q = fakeSupabase(db).from('biuro_klienci');
  const usun = q.delete;
  return Object.assign(q, {
    insert: async (w: Row) => {
      if (db.failures['biuro_klienci:insert']) return { data: null, error: db.failures['biuro_klienci:insert'] };
      if (powiazania().some((p) => p.tenant_id === w.tenant_id)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      powiazania().push({ created_at: '2026-12-24T10:00:00Z', ...w });
      return { data: null, error: zgubOdpowiedz === 'insert' ? AWARIA : null };
    },
    delete: () => {
      const wynik = usun();
      const czekaj = wynik.then;
      return Object.assign(wynik, {
        then: (ok: (v: unknown) => unknown, zle?: (e: unknown) => unknown) =>
          czekaj((o) => (zgubOdpowiedz === 'delete' ? { data: null, error: AWARIA } : o)).then(ok, zle),
      });
    },
  });
}

const powiazania = () => db.tables.biuro_klienci!;
const powiazaniaFirmy = (tenant: string) => powiazania().filter((p) => p.tenant_id === tenant);
const modul = (tenant: string) => db.tables.tenant_feature_flags!.find((f) => f.tenant_id === tenant)?.ksiegowosc_enabled ?? false;
const wpisy = () => m.audyt.mock.calls.map(([w]) => w as Row);
const strona = async (biuro = BIURO) => renderToStaticMarkup(await BiuroPage({ params: Promise.resolve({ id: biuro }) }));
const wierszFirmy = async (nazwa: string) => (await strona()).split('<tr').find((w) => w.includes(nazwa))!;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  zgubOdpowiedz = null;
  db = memoryDb({
    biura: [
      { id: BIURO, nazwa: 'Biuro Próbne', demo: false },
      { id: INNE_BIURO, nazwa: 'Biuro Drugie', demo: false },
      { id: DEMO, nazwa: 'Biuro Pokazowe', demo: true },
    ],
    biuro_pracownicy: [
      { id: id(21), biuro_id: BIURO, user_id: ANNA, rola: 'wlasciciel' },
      { id: id(22), biuro_id: BIURO, user_id: PIOTR, rola: 'pracownik' },
    ],
    tenants: [
      firma(NOWA, 'Pracownia Testowa', NIP_PODWOJNY),
      firma(BLIZNIACZA, 'Pracownia Druga', NIP_PODWOJNY, {
        created_at: '2026-08-20T23:30:00Z', ksef_verified_at: '2026-08-21T10:00:00Z', ksef_verified_environment: 'test',
      }),
      firma(SPOLKA, 'Spółka Testowa', '1111111111'),
      firma(USUNIETA, 'Firma Usunięta', '2222222222', { deleted_at: '2026-11-01T10:00:00Z' }),
      firma(ZAJETA, 'Firma Zajęta', '3333333333'),
      firma(PODPIETA, 'Firma Podpięta', '4444444444'),
    ],
    biuro_klienci: [powiazanie(31, INNE_BIURO, ZAJETA, 'spolka'), powiazanie(32, BIURO, PODPIETA, 'dzialalnosc')],
    memberships: [],
    tenant_feature_flags: [{ tenant_id: PODPIETA, ksiegowosc_enabled: true, exports_enabled: true }],
    biuro_miesiace: [{ id: id(41), biuro_id: BIURO, tenant_id: PODPIETA, miesiac: '2026-11-01' }],
    biuro_kwoty: [{ id: id(42), tenant_id: PODPIETA, miesiac: '2026-11-01' }],
  });
  m.guard.mockResolvedValue(OPERATOR);
  m.klient.mockImplementation(() => ({
    from: (tabela: string) => {
      const q = tabela === 'biuro_klienci' ? klienciBiura() : fakeSupabase(db).from(tabela);
      const jeden = q.maybeSingle;
      const upsert = q.upsert;
      if (tabela === 'tenant_feature_flags') {
        q.upsert = (w, o) => {
          const wynik = upsert(w, o);
          const czekaj = wynik.then;
          const zgub = zgubOdpowiedz === 'flaga';
          zgubOdpowiedz = null;
          wynik.then = (ok, zle) => czekaj((odp) => (zgub ? { data: null, error: AWARIA } : odp)).then(ok, zle);
          return wynik;
        };
      }
      // Odczyt oddaje kopię wiersza, jak prawdziwa baza.
      return Object.assign(q, { maybeSingle: async () => structuredClone(await jeden()) });
    },
    auth: { admin: { getUserById: async () => ({ data: { user: null }, error: null }) } },
  }));
});
afterEach(() => vi.unstubAllEnvs());

/** Odmowa: własne zdanie, żadnej zmiany w danych i żadnego wpisu w dzienniku. */
async function expectOdmowa(akcja: () => Promise<{ success: boolean }>, zdanie: RegExp) {
  const przed = JSON.stringify(db.tables);
  expect(await akcja()).toEqual({ success: false, error: expect.stringMatching(zdanie) });
  expect(JSON.stringify(db.tables)).toBe(przed);
  expect(m.audyt).not.toHaveBeenCalled();
}

describe('podpięcie firmy', () => {
  it.each([
    ['działalność', NOWA, 'dzialalnosc'],
    ['spółka', SPOLKA, 'spolka'],
  ])('%s: jeden wiersz z wybranym rodzajem i jeden wpis z tenantId', async (_opis, tenant, rodzaj) => {
    expect(await podepnijFirmeAction(BIURO, tenant, rodzaj)).toMatchObject({ success: true });
    expect(powiazania()).toHaveLength(3);
    expect(powiazaniaFirmy(tenant)).toEqual([expect.objectContaining({ biuro_id: BIURO, tenant_id: tenant, rodzaj })]);
    expect(wpisy().filter((w) => w.action === 'admin.biuro.client_attached')).toEqual([
      { action: 'admin.biuro.client_attached', tenantId: tenant, userId: OPERATOR.userId, entityType: 'biuro', entityId: BIURO, metadata: { rodzaj } },
    ]);
  });

  it('dwie firmy z tym samym NIP to wybór, z datą założenia i stanem KSeF, a podpina się wskazana', async () => {
    expect(await szukajFirmyAction(BIURO, ' PL 123-456-78-90 ')).toEqual({
      success: true,
      firmy: [
        { tenantId: NOWA, nazwa: 'Pracownia Testowa', nip: NIP_PODWOJNY, zalozona: '4.05.2026', ksef: false, biuro: 'brak' },
        // 23:30 UTC to w Polsce już następny dzień.
        { tenantId: BLIZNIACZA, nazwa: 'Pracownia Druga', nip: NIP_PODWOJNY, zalozona: '21.08.2026', ksef: true, biuro: 'brak' },
      ],
    });
    expect(powiazania()).toHaveLength(2);
    expect(await podepnijFirmeAction(BIURO, BLIZNIACZA, 'dzialalnosc')).toMatchObject({ success: true });
    expect(powiazaniaFirmy(BLIZNIACZA)).toHaveLength(1);
    expect(powiazaniaFirmy(NOWA)).toHaveLength(0);
  });

  it('wyszukanie mówi, że firma ma już to albo inne biuro, i pomija firmy usunięte obok istniejącej', async () => {
    expect(await szukajFirmyAction(BIURO, '3333333333')).toMatchObject({ firmy: [{ tenantId: ZAJETA, biuro: 'inne' }] });
    expect(await szukajFirmyAction(BIURO, '4444444444')).toMatchObject({ firmy: [{ tenantId: PODPIETA, biuro: 'to' }] });
    db.tables.tenants![1]!.deleted_at = '2026-11-01T10:00:00Z';
    const wynik = await szukajFirmyAction(BIURO, NIP_PODWOJNY);
    expect(wynik.success && wynik.firmy.map((f) => f.tenantId)).toEqual([NOWA]);
  });

  it('każda odmowa ma własne zdanie i niczego nie zapisuje', async () => {
    await expectOdmowa(() => szukajFirmyAction(BIURO, '123'), /NIP.*10 cyfr/i);
    await expectOdmowa(() => szukajFirmyAction(BIURO, '9999999999'), /nie ma firmy o tym NIP/i);
    await expectOdmowa(() => szukajFirmyAction(BIURO, '2222222222'), /jest usunięta/i);
    await expectOdmowa(() => szukajFirmyAction(DEMO, NIP_PODWOJNY), /biuro demo/i);
    await expectOdmowa(() => podepnijFirmeAction(BIURO, id(999), 'spolka'), /nie ma już tej firmy/i);
    await expectOdmowa(() => podepnijFirmeAction(BIURO, 'zly', 'spolka'), /nie ma już tej firmy/i);
    await expectOdmowa(() => podepnijFirmeAction(BIURO, USUNIETA, 'spolka'), /jest usunięta/i);
    await expectOdmowa(() => podepnijFirmeAction(BIURO, ZAJETA, 'spolka'), /ma już inne biuro/i);
    await expectOdmowa(() => podepnijFirmeAction(BIURO, PODPIETA, 'dzialalnosc'), /już w tym biurze/i);
    await expectOdmowa(() => podepnijFirmeAction(BIURO, PODPIETA, 'spolka'), /już w tym biurze/i);
    await expectOdmowa(() => podepnijFirmeAction(DEMO, NOWA, 'spolka'), /biuro demo/i);
    await expectOdmowa(() => podepnijFirmeAction(id(99), NOWA, 'spolka'), /nie ma takiego biura/i);
    await expectOdmowa(() => podepnijFirmeAction(BIURO, NOWA, 'fundacja'), /wybierz rodzaj/i);
  });

  it.each(['tenants:select', 'biuro_klienci:select', 'biuro_klienci:insert'])('awaria bazy (%s) to „spróbuj ponownie”, nie „nie ma firmy”', async (co) => {
    db.failures[co] = AWARIA;
    await expectOdmowa(() => podepnijFirmeAction(BIURO, NOWA, 'spolka'), /spróbuj ponownie/i);
    if (co.endsWith('select')) await expectOdmowa(() => szukajFirmyAction(BIURO, NIP_PODWOJNY), /spróbuj ponownie/i);
  });

  it.each([
    ['dwa biura', INNE_BIURO, /ma już inne biuro/i],
    ['to samo biuro, dwa kliknięcia', BIURO, /już w tym biurze/i],
  ])('dwa podpięcia tej samej firmy naraz (%s): jedno powiązanie, druga próba to odmowa', async (_opis, drugie, zdanie) => {
    const wyniki = await Promise.all([podepnijFirmeAction(BIURO, SPOLKA, 'spolka'), podepnijFirmeAction(drugie, SPOLKA, 'spolka')]);
    expect(powiazaniaFirmy(SPOLKA)).toHaveLength(1);
    expect(wyniki.filter((w) => w.success)).toHaveLength(1);
    expect(wyniki.find((w) => !w.success)).toEqual({ success: false, error: expect.stringMatching(zdanie) });
    expect(m.audyt).toHaveBeenCalledTimes(1);
  });

  it('zapis ze zgubioną odpowiedzią jest udany i ma wpis', async () => {
    zgubOdpowiedz = 'insert';
    expect(await podepnijFirmeAction(BIURO, SPOLKA, 'spolka')).toMatchObject({ success: true });
    expect(powiazaniaFirmy(SPOLKA)).toHaveLength(1);
    expect(m.audyt).toHaveBeenCalledTimes(1);
  });
});

describe('moduł składek', () => {
  /** Komunikaty „Miesiąca klienta” dla pracownika biura, czytane tą samą bazą. */
  async function miesiacKlienta(tenant: string) {
    m.sesja = {
      auth: { getUser: async () => ({ data: { user: { id: ANNA } }, error: null }) },
      rpc: (nazwa: string) => ({
        eq: async () => ({ data: nazwa === 'moi_klienci_biura' ? powiazaniaFirmy(tenant) : [], error: null }),
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: AWARIA }).then(ok),
      }),
      from: (tabela: string) => fakeSupabase(db).from(tabela),
    };
    const wynik = await czytajMiesiacKlienta(tenant, '2026-11', new Date('2026-12-10T12:00:00Z'));
    if (!wynik.ok) throw new Error(wynik.powod);
    return wynik.dane;
  }

  it('po podpięciu działalności jest włączony, a „Miesiąc klienta” nie pisze, że jest wyłączony', async () => {
    // Sama linia w bazie, jak przed tym zadaniem: składek nie ma, bo nikt nie włączył modułu.
    powiazania().push(powiazanie(33, BIURO, BLIZNIACZA, 'dzialalnosc'));
    expect((await miesiacKlienta(BLIZNIACZA)).wyliczenie).toEqual({ ok: false, komunikat: expect.stringContaining('moduł księgowości jest wyłączony') });

    expect(await podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc')).toMatchObject({ success: true });
    expect(modul(NOWA)).toBe(true);
    expect(m.cache).toHaveBeenCalledWith(NOWA);
    const dane = await miesiacKlienta(NOWA);
    expect(dane.wyliczenie).toEqual({ ok: true, dane: { ok: true } });
    expect(JSON.stringify(dane)).not.toContain('jest wyłączony');
    // Dwie zmiany w firmie, po jednym wpisie na każdą.
    expect(wpisy().map((w) => [w.action, w.tenantId])).toEqual([['admin.biuro.client_attached', NOWA], ['admin.flag.toggled', NOWA]]);
  });

  it('spółce podpięcie go nie włącza', async () => {
    await podepnijFirmeAction(BIURO, SPOLKA, 'spolka');
    expect(modul(SPOLKA)).toBe(false);
    expect(db.touched).not.toContain('tenant_feature_flags');
  });

  it('firmie, która go już ma, podpięcie niczego w funkcjach nie zmienia', async () => {
    db.tables.tenant_feature_flags!.push({ tenant_id: NOWA, ksiegowosc_enabled: true, exports_enabled: true });
    const przed = JSON.stringify(db.tables.tenant_feature_flags);
    db.failures['tenant_feature_flags:upsert'] = AWARIA;
    expect(await podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc')).toMatchObject({ success: true });
    expect(JSON.stringify(db.tables.tenant_feature_flags)).toBe(przed);
    expect(wpisy().map((w) => w.action)).toEqual(['admin.biuro.client_attached']);
  });

  it.each(['tenant_feature_flags:upsert', 'tenant_feature_flags:select'])(
    'błąd (%s) mówi, że podpięcie jest niepełne, a ponowienie je kończy bez drugiego powiązania',
    async (co) => {
      db.failures[co] = AWARIA;
      expect(await podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc')).toEqual({ success: false, error: expect.stringMatching(/podpięcie jest niepełne/i) });
      expect(modul(NOWA)).toBe(false);
      expect(await podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc')).toEqual({ success: false, error: expect.stringMatching(/podpięcie jest niepełne/i) });

      db.failures = {};
      expect(await podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc')).toMatchObject({ success: true });
      expect(modul(NOWA)).toBe(true);
      expect(powiazaniaFirmy(NOWA)).toHaveLength(1);
      expect(wpisy().map((w) => w.action)).toEqual(['admin.biuro.client_attached', 'admin.flag.toggled']);
    },
  );

  it.each([
    ['podpięcie', () => podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc'), NOWA],
    ['„Włącz moduł”', () => wlaczModulAction(BIURO, PODPIETA), PODPIETA],
  ])('zgubiona odpowiedź zapisu flagi (%s): zmiana jest udana, ma jeden wpis i czyści pamięć podręczną', async (_opis, akcja, tenant) => {
    db.tables.tenant_feature_flags = [];
    zgubOdpowiedz = 'flaga';
    expect(await akcja()).toMatchObject({ success: true });
    expect(modul(tenant)).toBe(true);
    expect(wpisy().filter((w) => w.action === 'admin.flag.toggled')).toEqual([expect.objectContaining({ tenantId: tenant })]);
    expect(m.cache).toHaveBeenCalledTimes(1);
  });

  it('z listy włącza się go działalności tego biura, a każda odmowa ma własne zdanie', async () => {
    await expectOdmowa(() => wlaczModulAction(BIURO, PODPIETA), /jest już włączony/i);
    await expectOdmowa(() => wlaczModulAction(BIURO, ZAJETA), /nie ma już tej firmy w biurze|nie ma już w tym biurze/i);
    await expectOdmowa(() => wlaczModulAction(INNE_BIURO, ZAJETA), /składek spółki nie liczymy/i);
    await expectOdmowa(() => wlaczModulAction(DEMO, PODPIETA), /biuro demo/i);

    db.tables.tenant_feature_flags = [];
    db.failures['tenant_feature_flags:upsert'] = AWARIA;
    await expectOdmowa(() => wlaczModulAction(BIURO, PODPIETA), /nie udało się włączyć/i);
    db.failures = {};
    expect(await wlaczModulAction(BIURO, PODPIETA)).toMatchObject({ success: true });
    expect(modul(PODPIETA)).toBe(true);
    expect(wpisy()).toEqual([expect.objectContaining({ action: 'admin.flag.toggled', tenantId: PODPIETA })]);
  });
});

describe('odpięcie firmy', () => {
  it('usuwa tylko ten wiersz: miesiące, kwoty, członkostwa i moduł zostają, z jednym wpisem', async () => {
    powiazania().push(powiazanie(33, BIURO, SPOLKA, 'spolka'));
    db.tables.memberships!.push(czlonek(51, PODPIETA, ANNA));
    const { biuro_klienci: _bez, ...reszta } = structuredClone(db.tables);
    expect(await odepnijFirmeAction(BIURO, PODPIETA)).toMatchObject({ success: true });
    expect(powiazania().map((p) => p.tenant_id)).toEqual([ZAJETA, SPOLKA]);
    expect(db.tables).toMatchObject(reszta);
    expect(wpisy()).toEqual([
      {
        action: 'admin.biuro.client_detached', tenantId: PODPIETA, userId: OPERATOR.userId, entityType: 'biuro', entityId: BIURO,
        metadata: { rodzaj: 'dzialalnosc', podpieta_od: '2026-12-01T10:00:00Z' },
      },
    ]);
  });

  it('nie rusza firmy innego biura, a biuro demo i awaria mają własne zdania', async () => {
    await expectOdmowa(() => odepnijFirmeAction(BIURO, ZAJETA), /nie ma już w tym biurze/i);
    await expectOdmowa(() => odepnijFirmeAction(BIURO, 'zly'), /nie ma już w tym biurze/i);
    await expectOdmowa(() => odepnijFirmeAction(DEMO, PODPIETA), /biuro demo/i);
    db.failures['biuro_klienci:delete'] = AWARIA;
    await expectOdmowa(() => odepnijFirmeAction(BIURO, PODPIETA), /spróbuj ponownie/i);
  });

  it('dwa kliknięcia naraz dają jeden wpis, a zgubiona odpowiedź go nie gubi', async () => {
    const wyniki = await Promise.all([odepnijFirmeAction(BIURO, PODPIETA), odepnijFirmeAction(BIURO, PODPIETA)]);
    expect(wyniki.filter((w) => w.success)).toHaveLength(1);
    expect(m.audyt).toHaveBeenCalledTimes(1);

    zgubOdpowiedz = 'delete';
    expect(await odepnijFirmeAction(INNE_BIURO, ZAJETA)).toMatchObject({ success: true });
    expect(m.audyt).toHaveBeenCalledTimes(2);
  });
});

describe('lista firm na stronie biura', () => {
  const BEZ_DOSTEPU = 'biuro nie ma jeszcze dostępu';

  it('pokazuje nazwę, NIP, rodzaj, dzień powiązania i stan modułu, tylko firm tego biura', async () => {
    powiazania().push(powiazanie(33, BIURO, SPOLKA, 'spolka'), powiazanie(34, BIURO, NOWA, 'dzialalnosc'));
    const wiersz = await wierszFirmy('Firma Podpięta');
    for (const tekst of ['4444444444', 'Działalność', '1.12.2026', 'włączony']) expect(wiersz).toContain(tekst);
    expect(wiersz).not.toContain('Włącz moduł');
    expect(await wierszFirmy('Pracownia Testowa')).toContain('Włącz moduł');
    const spolka = await wierszFirmy('Spółka Testowa');
    expect(spolka).toContain('nie dotyczy spółki');
    expect(spolka).not.toContain('Włącz moduł');
    expect(await strona()).not.toContain('Firma Zajęta');
  });

  it('„biuro nie ma jeszcze dostępu” znika po przyjęciu zaproszenia z rolą accountant', async () => {
    // Nie liczą się: właściciel firmy spoza biura, członkostwo odebrane i członkostwo w innej firmie.
    db.tables.memberships = [
      czlonek(51, PODPIETA, WLASCICIEL_FIRMY, 'active', 'owner'),
      czlonek(52, PODPIETA, ANNA, 'revoked'),
      czlonek(53, NOWA, PIOTR),
    ];
    expect(await wierszFirmy('Firma Podpięta')).toContain(BEZ_DOSTEPU);

    // Przyjęte zaproszenie zakłada aktywne członkostwo z rolą z zaproszenia (accept_invitation, 00038).
    db.tables.memberships.push(czlonek(54, PODPIETA, PIOTR));
    const jeden = await wierszFirmy('Firma Podpięta');
    expect(jeden).not.toContain(BEZ_DOSTEPU);
    expect(jeden).toContain('>1<');
    db.tables.memberships[1]!.status = 'active';
    expect(await wierszFirmy('Firma Podpięta')).toContain('>2<');
  });

  it('przed podpięciem mówi, co się zmieni, a przy odpięciu prowadzi do przełączników funkcji', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-24T12:00:00Z'), toFake: ['Date'] });
    try {
      const html = await strona();
      expect(html).toContain('klient przestaje widzieć kwotę VAT');
      // Ekran VAT i plik zostają (Z-018 ich nie zmienia), a włączony moduł dopiero je otwiera.
      expect(html).toContain('rozliczenie VAT z kwotą i plikiem JPK_V7M');
      expect(html).toContain('od miesiąca: listopad 2026');
      expect(html).toContain('Odpięcie nie wyłącza modułu');
      expect(html).toContain('href="/admin/flags?q=4444444444"');
    } finally {
      vi.useRealTimers();
    }
  });

  it('firma usunięta jest oznaczona, a biuro demo ma samą listę bez formularza i przycisków', async () => {
    powiazania().push(powiazanie(33, BIURO, USUNIETA, 'spolka'), powiazanie(34, DEMO, SPOLKA, 'spolka'));
    expect(await wierszFirmy('Firma Usunięta')).toContain('firma usunięta');
    const demo = await strona(DEMO);
    expect(demo).toContain('Spółka Testowa');
    expect(demo).not.toContain('<button');
    expect(demo).not.toContain('<form');
  });

  it.each(['biuro_klienci', 'tenants', 'tenant_feature_flags', 'memberships'])('błąd odczytu (%s) nie udaje pustej listy', async (tabela) => {
    db.failures[`${tabela}:select`] = AWARIA;
    await expect(strona()).rejects.toThrow(tabela);
  });
});

it.each([
  ['wyszukanie', () => szukajFirmyAction(BIURO, NIP_PODWOJNY)],
  ['podpięcie', () => podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc')],
  ['odpięcie', () => odepnijFirmeAction(BIURO, PODPIETA)],
  ['włączenie modułu', () => wlaczModulAction(BIURO, PODPIETA)],
])('bez uprawnień operatora: %s kończy się przed otwarciem bazy', async (_opis, wywolaj) => {
  const brak = new Error('test-brak-uprawnien');
  m.guard.mockRejectedValue(brak);
  const przed = JSON.stringify(db.tables);
  await expect(wywolaj()).rejects.toBe(brak);
  expect(m.klient).not.toHaveBeenCalled();
  expect(JSON.stringify(db.tables)).toBe(przed);
  expect(m.audyt).not.toHaveBeenCalled();
});

it('klient czyta w swoim dzienniku nazwy zdarzeń, nie kody', () => {
  expect(ACTION_LABELS['admin.biuro.client_attached']).toMatch(/biur/);
  expect(ACTION_LABELS['admin.biuro.client_detached']).toMatch(/biur/);
});
