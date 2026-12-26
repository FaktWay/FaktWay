import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb, type Row } from '../helpers/fake-supabase-memory';

/**
 * Z-058: operator podpina firmy klientów do biura, odpina je i osobno przełącza
 * im moduł składek (`/admin/biura/[id]`). Prawdziwe akcje (także przełącznik flag),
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
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', () => ({ czytajTenMiesiac: async () => ({ ok: true, wynik: { profil: { forma: 'skala' } } }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  notFound: () => {
    throw new Error('test-not-found');
  },
}));

import BiuroPage from '@/app/admin/biura/[id]/page';
import { odepnijFirmeAction, podepnijFirmeAction, przelaczModulAction, szukajFirmyAction } from '@/app/admin/biura/actions';
import { ACTION_LABELS } from '@/lib/audit/labels';
import { BEZ_WYLICZENIA } from '@/lib/biuro/kwoty-miesiaca';
import { RODZAJE_KWOT } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { kwotyDoZapisu, skladkiMiesiaca } from '@/lib/biuro/zatwierdzenie';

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

let poUpsercie: () => void;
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
  poUpsercie = () => {};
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
    flo_kind_flags: [],
    flo_proposals: [],
    audit_logs: [],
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
          wynik.then = (ok, zle) => czekaj((odp) => {
            poUpsercie();
            return zgub ? { data: null, error: AWARIA } : odp;
          }).then(ok, zle);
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
    expect(wpisy()).toEqual([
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

  it.each([
    ['wyłączonego', undefined],
    ['wyłączonego wierszem', { tenant_id: NOWA, ksiegowosc_enabled: false, exports_enabled: true }],
    ['włączonego wcześniej', { tenant_id: NOWA, ksiegowosc_enabled: true, exports_enabled: true }],
  ])('podpięcie nie zmienia modułu %s', async (_opis, wiersz) => {
    if (wiersz) db.tables.tenant_feature_flags!.push(wiersz);
    const przed = JSON.stringify(db.tables.tenant_feature_flags);
    expect(await podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc')).toMatchObject({ success: true });
    expect(JSON.stringify(db.tables.tenant_feature_flags)).toBe(przed);
    expect(db.touched).not.toContain('tenant_feature_flags');
    expect(wpisy().map((w) => w.action)).toEqual(['admin.biuro.client_attached']);
  });

  it('zdanie „biuro wpisuje kwoty samo” jest prawdą: po podpięciu bez modułu obie wpisane kwoty idą do zatwierdzenia (Z-133)', async () => {
    await podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc');
    expect(await wierszFirmy('Pracownia Testowa')).toContain('wyłączony: biuro wpisuje kwoty samo');
    const dane = await miesiacKlienta(NOWA);
    expect(skladkiMiesiaca(dane)).toEqual(RODZAJE_KWOT.map((rodzaj) => ({ rodzaj, stan: 'brak', powod: BEZ_WYLICZENIA })));

    const wpisane = RODZAJE_KWOT.map((rodzaj, i) => ({ rodzaj, kwotaGr: 100 + i, kto: 'Anna', kiedy: '2026-12-09T10:00:00Z' }));
    expect(kwotyDoZapisu({ ...dane, kwotyBiura: { ok: true, dane: wpisane } })).toEqual(
      wpisane.map(({ rodzaj, kwotaGr }) => ({ rodzaj, kwota_gr: kwotaGr, termin: '2026-12-21', zrodlo: 'biuro' })),
    );
  });

  it('włączenie bez zaznaczonej bramy to odmowa bez zapisu, a z zaznaczoną włącza tylko tej firmie, z jednym wpisem', async () => {
    powiazania().push(powiazanie(33, BIURO, NOWA, 'dzialalnosc'), powiazanie(34, BIURO, BLIZNIACZA, 'dzialalnosc'));
    await expectOdmowa(() => przelaczModulAction(BIURO, NOWA, true, false), /zaznacz, że brama z sekcji 11/i);
    // Akcję można wywołać z dowolną wartością.
    await expectOdmowa(() => przelaczModulAction(BIURO, NOWA, true, 'tak' as unknown as boolean), /zaznacz, że brama/i);
    await expectOdmowa(() => przelaczModulAction(BIURO, NOWA, undefined as unknown as boolean, false), /zaznacz, że brama/i);
    expect(await przelaczModulAction(BIURO, NOWA, true, true)).toMatchObject({ success: true });
    expect([modul(NOWA), modul(BLIZNIACZA)]).toEqual([true, false]);
    expect(m.cache.mock.calls).toEqual([[NOWA]]);
    expect(wpisy()).toEqual([
      expect.objectContaining({ action: 'admin.flag.toggled', tenantId: NOWA, metadata: expect.objectContaining({ flag: 'ksiegowosc_enabled', enabled: true }) }),
    ]);
    expect((await miesiacKlienta(NOWA)).wyliczenie).toEqual({ ok: true, dane: { ok: true, wynik: { profil: { forma: 'skala' } }, przychodOdStycznia: { stan: 'znany' }, zaliczkiBezDnia: { stan: 'odczytane', niesprawdzone: [] } } });
  });

  it('wyłączenie nie wymaga bramy, zostawia inne funkcje firmy i ma jeden wpis', async () => {
    expect(await przelaczModulAction(BIURO, PODPIETA, false, false)).toMatchObject({ success: true });
    expect(db.tables.tenant_feature_flags).toEqual([{ tenant_id: PODPIETA, ksiegowosc_enabled: false, exports_enabled: true }]);
    expect(wpisy()).toEqual([expect.objectContaining({ action: 'admin.flag.toggled', tenantId: PODPIETA })]);
  });

  it('każda odmowa ma własne zdanie', async () => {
    await expectOdmowa(() => przelaczModulAction(BIURO, PODPIETA, true, true), /ma już ten stan/i);
    await expectOdmowa(() => przelaczModulAction(BIURO, ZAJETA, true, true), /nie ma już w tym biurze/i);
    await expectOdmowa(() => przelaczModulAction(INNE_BIURO, ZAJETA, true, true), /składek spółki nie liczymy/i);
    await expectOdmowa(() => przelaczModulAction(DEMO, PODPIETA, true, true), /biuro demo/i);
    powiazania().push(powiazanie(33, BIURO, USUNIETA, 'dzialalnosc'));
    await expectOdmowa(() => przelaczModulAction(BIURO, USUNIETA, true, true), /jest usunięta/i);
  });

  it.each([
    ['tenant_feature_flags:upsert', true],
    ['tenant_feature_flags:select', true],
    ['tenant_feature_flags:upsert', false],
  ])('błąd (%s, włączenie: %s) zostawia stan bez zmian i mówi o tym, a ponowienie działa', async (co, wlacz) => {
    db.tables.tenant_feature_flags![0]!.ksiegowosc_enabled = !wlacz;
    db.failures[co] = AWARIA;
    await expectOdmowa(() => przelaczModulAction(BIURO, PODPIETA, wlacz, true), /został bez zmian/i);
    db.failures = {};
    expect(await przelaczModulAction(BIURO, PODPIETA, wlacz, true)).toMatchObject({ success: true });
    expect(modul(PODPIETA)).toBe(wlacz);
  });

  it('zgubiona odpowiedź zapisu: zmiana jest udana, ma jeden wpis i czyści pamięć podręczną', async () => {
    zgubOdpowiedz = 'flaga';
    expect(await przelaczModulAction(BIURO, PODPIETA, false, false)).toMatchObject({ success: true });
    expect(modul(PODPIETA)).toBe(false);
    expect(wpisy()).toEqual([expect.objectContaining({ action: 'admin.flag.toggled', tenantId: PODPIETA })]);
    expect(m.cache).toHaveBeenCalledTimes(1);
  });

  it('gdy po zgubionej odpowiedzi pada też odczyt, ekran nie obiecuje, że nic się nie zmieniło', async () => {
    zgubOdpowiedz = 'flaga';
    poUpsercie = () => (db.failures['tenant_feature_flags:select'] = AWARIA);
    expect(await przelaczModulAction(BIURO, PODPIETA, false, false)).toEqual({ success: false, error: expect.stringMatching(/nie wiemy, czy/i) });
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
        metadata: { rodzaj: 'dzialalnosc', podpieta_od: '2026-12-01T10:00:00Z', zamkniete_pytania: 0 },
      },
    ]);
  });

  it('nie rusza firmy innego biura, a biuro demo i awaria mają własne zdania', async () => {
    await expectOdmowa(() => odepnijFirmeAction(BIURO, ZAJETA), /nie ma już w tym biurze/i);
    await expectOdmowa(() => odepnijFirmeAction(BIURO, 'zly'), /nie ma już w tym biurze/i);
    await expectOdmowa(() => odepnijFirmeAction(DEMO, PODPIETA), /biuro demo/i);
    db.failures['biuro_klienci:delete'] = AWARIA;
    await expectOdmowa(() => odepnijFirmeAction(BIURO, PODPIETA), /dalej podpięta/i);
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

describe('pytania do klienta przy odpięciu (Z-152)', () => {
  const RODZAJE = ['expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle'];
  const ustaw = (tenant: string, enabled: boolean, rodzaje = RODZAJE) =>
    (db.tables.flo_kind_flags ??= []).push(...rodzaje.map((kind) => ({ tenant_id: tenant, kind, enabled, reason: 'wcześniejszy powód' })));
  const rodzajeFirmy = (tenant: string) => (db.tables.flo_kind_flags ?? []).filter((w) => w.tenant_id === tenant).map((w) => w.enabled);
  const karta = (n: number, tenant_id: string, o: Row = {}): Row => ({ id: id(n), tenant_id, kind: 'payment.unknown', status: 'open', dismissed_reason: null, created_at: '2026-12-01T10:00:00Z', ...o });
  const stany = () => db.tables.flo_proposals!.map((k) => [k.status, k.dismissed_reason]);
  const STALE = ['expired', 'stale'];

  beforeEach(() => {
    db.tables.flo_proposals = [
      karta(201, PODPIETA), karta(202, PODPIETA, { kind: 'expense.review', status: 'approved' }),
      karta(203, PODPIETA, { status: 'executing' }), karta(204, PODPIETA, { status: 'done' }), karta(205, PODPIETA, { kind: 'payment.chase' }), karta(206, ZAJETA),
    ];
  });
  const NIETKNIETE = [['executing', null], ['done', null], ['open', null], ['open', null]];

  it.each([
    ['wszystkie włączone', RODZAJE],
    ['włączona część', RODZAJE.slice(0, 2)],
  ])('%s: wyłącza rodzaje, zamyka pytania jako stale i odpina, z jednym wpisem', async (_opis, wlaczone) => {
    ustaw(PODPIETA, true, wlaczone);
    ustaw(ZAJETA, true);
    expect(await odepnijFirmeAction(BIURO, PODPIETA)).toEqual({ success: true, message: 'Firma odpięta od biura' });
    expect(powiazaniaFirmy(PODPIETA)).toEqual([]);
    expect(rodzajeFirmy(PODPIETA)).toEqual(RODZAJE.map(() => false));
    expect(rodzajeFirmy(ZAJETA)).toEqual(RODZAJE.map(() => true));
    expect(stany()).toEqual([STALE, STALE, ...NIETKNIETE]);
    expect(wpisy()).toEqual([
      expect.objectContaining({
        action: 'admin.biuro.client_detached',
        metadata: { rodzaj: 'dzialalnosc', podpieta_od: '2026-12-01T10:00:00Z', wlaczone: false, zamkniete_pytania: 2 },
      }),
    ]);
  });

  it('firma bez wpisów o rodzajach dalej ich nie ma, a pytania i tak gasną', async () => {
    expect(await odepnijFirmeAction(BIURO, PODPIETA)).toMatchObject({ success: true });
    expect(rodzajeFirmy(PODPIETA)).toEqual([]);
    expect(stany()).toEqual([STALE, STALE, ...NIETKNIETE]);
  });

  it.each(['flo_kind_flags:select', 'flo_kind_flags:upsert', 'flo_proposals:update', 'biuro_klienci:delete'])(
    'błąd przed usunięciem powiązania (%s) zostawia firmę podpiętą, a ponowienie kończy odpięcie',
    async (miejsce) => {
      ustaw(PODPIETA, true);
      db.failures[miejsce] = AWARIA;
      expect(await odepnijFirmeAction(BIURO, PODPIETA)).toEqual({ success: false, error: expect.stringMatching(/firma jest dalej podpięta.*jeszcze raz/i) });
      expect(powiazaniaFirmy(PODPIETA)).toHaveLength(1);
      // Dziennik nie mówi o odpięciu, którego nie było, tylko o pytaniach, gdy ich stan się zmienił.
      const zmienione = miejsce === 'flo_proposals:update' || miejsce === 'biuro_klienci:delete';
      expect(wpisy().map((w) => w.action)).toEqual(zmienione ? ['admin.biuro.questions_changed'] : []);
      // Liczba zamkniętych pytań nie ginie, gdy pada dopiero samo odpięcie.
      if (miejsce === 'biuro_klienci:delete') expect(wpisy()[0]!.metadata).toEqual({ wlaczone: false, powod: 'Odpięcie firmy od biura', zamkniete_pytania: 2 });

      m.audyt.mockClear();
      delete db.failures[miejsce];
      expect(await odepnijFirmeAction(BIURO, PODPIETA)).toMatchObject({ success: true });
      expect(powiazaniaFirmy(PODPIETA)).toEqual([]);
      expect(rodzajeFirmy(PODPIETA)).toEqual(RODZAJE.map(() => false));
      expect(stany()).toEqual([STALE, STALE, ...NIETKNIETE]);
      expect(wpisy().map((w) => w.action)).toEqual(['admin.biuro.client_detached']);
    },
  );

  it('podpięcie zamyka pytania, które wróciły do klienta już po odpięciu, a firmy bez wpisów o rodzajach nie rusza', async () => {
    db.tables.flo_proposals = [karta(201, NOWA), karta(202, SPOLKA)];
    ustaw(NOWA, false);
    db.failures['flo_proposals:update'] = AWARIA;
    expect(await podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc')).toMatchObject({ success: false });
    expect(powiazaniaFirmy(NOWA)).toEqual([]);
    delete db.failures['flo_proposals:update'];
    // Pytania zgasły, a podpięcie padło: liczba zostaje w dzienniku, ale nie jako podpięcie.
    db.failures['biuro_klienci:insert'] = AWARIA;
    expect(await podepnijFirmeAction(BIURO, NOWA, 'dzialalnosc')).toMatchObject({ success: false });
    expect(wpisy()).toEqual([expect.objectContaining({ action: 'admin.biuro.questions_changed', metadata: { zamkniete_pytania: 1 } })]);
    delete db.failures['biuro_klienci:insert'];
    db.tables.flo_proposals[0]!.status = 'open';
    m.audyt.mockClear();
    for (const f of [NOWA, SPOLKA]) expect(await podepnijFirmeAction(BIURO, f, 'dzialalnosc')).toMatchObject({ success: true });
    expect(stany()).toEqual([STALE, ['open', null]]);
    expect(wpisy().map((w) => w.metadata)).toEqual([{ rodzaj: 'dzialalnosc', zamkniete_pytania: 1 }, { rodzaj: 'dzialalnosc' }]);
  });
});

describe('lista firm na stronie biura', () => {
  const BEZ_DOSTEPU = 'biuro nie ma jeszcze dostępu';

  it('pokazuje nazwę, NIP, rodzaj, dzień powiązania i stan modułu, tylko firm tego biura', async () => {
    powiazania().push(powiazanie(33, BIURO, SPOLKA, 'spolka'), powiazanie(34, BIURO, NOWA, 'dzialalnosc'));
    const wiersz = await wierszFirmy('Firma Podpięta');
    for (const tekst of ['4444444444', 'Działalność', '1.12.2026', 'włączony: biuro widzi składki policzone przez FaktWay', 'Licz składki w FaktWay']) {
      expect(wiersz).toContain(tekst);
    }
    const bezModulu = await wierszFirmy('Pracownia Testowa');
    expect(bezModulu).toContain('wyłączony: biuro wpisuje kwoty samo');
    expect(bezModulu).toContain('Licz składki w FaktWay');
    const spolka = await wierszFirmy('Spółka Testowa');
    expect(spolka).toContain('nie dotyczy spółki');
    expect(spolka).not.toContain('Licz składki w FaktWay');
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
      // Prawda przy włączonym i przy wyłączonym module: strona VAT zostaje tylko przy włączonym (Z-018 jej nie zmienia).
      expect(html.replace(/\s+/g, ' ')).toContain('nie widzi kwoty VAT na „Ten miesiąc” i „Odłóż na podatek”, a przy włączonym module składek dalej widzi ją na stronie VAT.');
      expect(html).toContain('Podpięcie nie włącza ani nie wyłącza modułu składek');
      expect(html).toContain('od miesiąca: listopad 2026');
      expect(html).toContain('Odpięcie nie wyłącza modułu');
      expect(html).toContain('Odpięcie wyłącza włączone pytania do klienta');
      expect(html).toContain('href="/admin/flags"');
    } finally {
      vi.useRealTimers();
    }
  });

  it('firma usunięta jest oznaczona, a biuro demo ma samą listę bez formularza i przycisków', async () => {
    powiazania().push(powiazanie(33, BIURO, USUNIETA, 'dzialalnosc'), powiazanie(34, DEMO, NOWA, 'dzialalnosc'));
    const usunieta = await wierszFirmy('Firma Usunięta');
    expect(usunieta).toContain('firma usunięta');
    expect(usunieta).not.toContain('Licz składki w FaktWay');
    const demo = await strona(DEMO);
    expect(demo).toContain('Pracownia Testowa');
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
  ['przełączenie modułu', () => przelaczModulAction(BIURO, PODPIETA, false, true)],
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
