import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb, type Row } from '../helpers/fake-supabase-memory';

/**
 * Z-057: operator zakłada biuro i prowadzi listę jego pracowników
 * (`/admin/biura`). Prawdziwe akcje, odczyty i strony; atrapy tylko dla bazy,
 * GoTrue, dziennika i sprawdzenia operatora (ono ma własne testy).
 */

const mocks = vi.hoisted(() => ({
  guard: vi.fn(),
  klient: vi.fn(),
  listUsers: vi.fn(),
  audyt: vi.fn(),
  odswiez: vi.fn(),
}));

vi.mock('@/lib/auth/admin-guard', () => ({ requireAdmin: mocks.guard }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.klient }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: mocks.audyt }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.odswiez }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  notFound: () => {
    throw new Error('test-not-found');
  },
}));

import {
  dodajPracownikaAction,
  usunPracownikaAction,
  zalozBiuroAction,
  zmienRoleAction,
} from '@/app/admin/biura/actions';
import BiuroPage from '@/app/admin/biura/[id]/page';
import BiuraPage from '@/app/admin/biura/page';

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OPERATOR = { userId: id(900), email: 'operator@example.test' };
const BIURO = id(1);
const DEMO = id(2);
const ANNA = { id: id(11), email: 'Anna@Example.test', email_confirmed_at: '2026-10-01T00:00:00Z' };
const PIOTR = { id: id(12), email: 'piotr@example.test', email_confirmed_at: '2026-10-01T00:00:00Z' };
const NOWA = { id: id(13), email: 'nowa@example.test', email_confirmed_at: '2026-10-01T00:00:00Z' };
const BEZ_POTWIERDZENIA = { id: id(14), email: 'czeka@example.test', email_confirmed_at: null };
const KONTA = [ANNA, PIOTR, NOWA, BEZ_POTWIERDZENIA];

const WIERSZ_ANNY = id(21);
const WIERSZ_PIOTRA = id(22);
const WIERSZ_DEMO = id(23);

let db: MemoryDb;
/** Wołane po każdym `await` na tabeli pracowników; tu test psuje bazę w środku akcji albo gubi odpowiedź. */
let poZapytaniu: (nr: number, odpowiedz: { data: unknown; error: unknown }) => unknown;

function pracownik(wiersz: string, biuro: string, osoba: string, rola: string): Row {
  return { id: wiersz, biuro_id: biuro, user_id: osoba, rola, created_at: '2026-12-01T10:00:00Z' };
}

/** Same dane, bez kolejności i bez dat wstawianych przez bazę. */
const stan = () => JSON.stringify([db.tables.biura, db.tables.biuro_pracownicy]);
const role = (biuro: string) =>
  db.tables.biuro_pracownicy!.filter((p) => p.biuro_id === biuro).map((p) => [p.user_id, p.rola]);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = memoryDb({
    biura: [
      { id: BIURO, nazwa: 'Biuro Próbne', demo: false, logo_storage_key: null, created_at: '2026-12-01T10:00:00Z' },
      { id: DEMO, nazwa: 'Biuro Pokazowe', demo: true, logo_storage_key: null, created_at: '2026-12-02T10:00:00Z' },
    ],
    biuro_pracownicy: [
      pracownik(WIERSZ_ANNY, BIURO, ANNA.id, 'wlasciciel'),
      pracownik(WIERSZ_PIOTRA, BIURO, PIOTR.id, 'pracownik'),
      pracownik(WIERSZ_DEMO, DEMO, ANNA.id, 'wlasciciel'),
    ],
    biuro_klienci: [31, 32, 33].map((n) => ({ id: id(n), biuro_id: BIURO, tenant_id: id(n + 100), rodzaj: 'spolka' })),
  });
  mocks.guard.mockResolvedValue(OPERATOR);
  mocks.listUsers.mockResolvedValue({ data: { users: KONTA }, error: null });
  poZapytaniu = (_nr, odpowiedz) => odpowiedz;
  let nrZapytania = 0;
  mocks.klient.mockImplementation(() => ({
    // Odczyt oddaje kopię wiersza, jak prawdziwa baza; atrapa oddaje sam wiersz, który zmienia późniejszy zapis.
    from: (tabela: string) => {
      const q = fakeSupabase(db).from(tabela);
      const jeden = q.maybeSingle;
      const wiele = q.then;
      return Object.assign(q, {
        maybeSingle: async () => structuredClone(await jeden()),
        then: (ok: (v: unknown) => unknown, zle?: (e: unknown) => unknown) =>
          wiele((odp) =>
            tabela === 'biuro_pracownicy' ? poZapytaniu(++nrZapytania, odp as { data: unknown; error: unknown }) : odp,
          ).then(ok, zle),
      });
    },
    auth: {
      admin: {
        listUsers: mocks.listUsers,
        getUserById: async (osoba: string) => ({ data: { user: KONTA.find((k) => k.id === osoba) ?? null }, error: null }),
      },
    },
  }));
});

/** Odmowa: własne zdanie, żadnej zmiany w danych i żadnego wpisu w dzienniku. */
async function expectOdmowa(akcja: () => Promise<{ success: boolean; error?: string }>, zdanie: RegExp) {
  const przed = stan();
  const wynik = await akcja();
  expect(wynik).toEqual({ success: false, error: expect.stringMatching(zdanie) });
  expect(stan()).toBe(przed);
  expect(mocks.audyt).not.toHaveBeenCalled();
}

/** Dokładnie jeden wpis, od operatora, bez firmy i bez adresu e-mail. */
function expectJedenWpis(action: string, entityId: string, metadata: Record<string, unknown>) {
  expect(mocks.audyt).toHaveBeenCalledTimes(1);
  const wpis = mocks.audyt.mock.calls[0]![0];
  expect(wpis).toEqual({ action, tenantId: null, userId: OPERATOR.userId, entityType: 'biuro', entityId, metadata });
  expect(JSON.stringify(wpis)).not.toContain('@');
}

describe('założenie biura', () => {
  it('zapisuje jedno biuro z demo = false i jednego właściciela, z jednym wpisem w dzienniku', async () => {
    expect(await zalozBiuroAction('  Nowe Biuro 1 ', ' NOWA@example.test ')).toMatchObject({ success: true });

    const nowe = db.tables.biura!.filter((b) => ![BIURO, DEMO].includes(String(b.id)));
    expect(nowe).toHaveLength(1);
    expect(nowe[0]).toMatchObject({ nazwa: 'Nowe Biuro 1', demo: false });
    expect(role(String(nowe[0]!.id))).toEqual([[NOWA.id, 'wlasciciel']]);
    expectJedenWpis('admin.biuro.created', String(nowe[0]!.id), { osoba_id: NOWA.id });
    expect(mocks.odswiez).toHaveBeenCalledWith('/admin/biura');
  });

  it('nieudany zapis właściciela nie zostawia biura', async () => {
    db.failures['biuro_pracownicy:insert'] = { code: '08006', message: 'awaria' };
    await expectOdmowa(() => zalozBiuroAction('Nowe Biuro', NOWA.email), /spróbuj ponownie/i);
    expect(db.tables.biura).toHaveLength(2);
  });

  it('gdy nie da się też wycofać biura, operator dowiaduje się o biurze bez właściciela i zostaje wpis', async () => {
    db.failures['biuro_pracownicy:insert'] = { code: '08006', message: 'awaria' };
    db.failures['biura:delete'] = { code: '08006', message: 'awaria' };
    const wynik = await zalozBiuroAction('Nowe Biuro', NOWA.email);
    expect(wynik).toEqual({ success: false, error: expect.stringMatching(/bez właściciela.*dodaj/i) });
    expectJedenWpis('admin.biuro.created', String(db.tables.biura![2]!.id), { bez_wlasciciela: true });
  });

  it('gdy nie zapisało się samo biuro, a baza dalej nie odpowiada, nie ma mowy o biurze bez właściciela', async () => {
    db.failures['biura:insert'] = { code: '08006', message: 'awaria' };
    db.failures['biura:delete'] = { code: '08006', message: 'awaria' };
    await expectOdmowa(() => zalozBiuroAction('Nowe Biuro', NOWA.email), /spróbuj ponownie/i);
  });

  it.each([
    ['jeden znak', 'A'],
    ['same spacje', '     '],
    ['121 znaków', 'A'.repeat(121)],
    ['znak sterujący', 'Biuro\tPróbne'],
    ['bez litery i cyfry', '--- !'],
    ['nie tekst', 7 as unknown as string],
  ])('zła nazwa: %s', async (_opis, nazwa) => {
    await expectOdmowa(() => zalozBiuroAction(nazwa, NOWA.email), /nazwa biura.*od 2 do 120 znaków/i);
  });

  it('przyjmuje nazwę z brzegu reguły: 2 i 120 znaków', async () => {
    expect(await zalozBiuroAction('Ąż', NOWA.email)).toMatchObject({ success: true });
    expect(await zalozBiuroAction('B'.repeat(120), NOWA.email)).toMatchObject({ success: true });
    expect(db.tables.biura).toHaveLength(4);
  });

  it('nazwę odrzuconą dopiero przez bazę opisuje tym samym zdaniem', async () => {
    db.failures['biura:insert'] = { code: '23514', message: 'biura_nazwa_check' };
    await expectOdmowa(() => zalozBiuroAction('Nowe Biuro', NOWA.email), /od 2 do 120 znaków/i);
  });

  it('nieznany adres, adres bez potwierdzenia i awaria odczytu kont to trzy różne zdania', async () => {
    await expectOdmowa(() => zalozBiuroAction('Nowe Biuro', 'nikt@example.test'), /nie ma konta/i);
    await expectOdmowa(() => zalozBiuroAction('Nowe Biuro', BEZ_POTWIERDZENIA.email), /nie potwierdziła/i);
    await expectOdmowa(() => zalozBiuroAction('Nowe Biuro', '   '), /podaj adres e-mail/i);
    mocks.listUsers.mockResolvedValue({ data: null, error: { message: 'timeout' } });
    await expectOdmowa(() => zalozBiuroAction('Nowe Biuro', 'nikt@example.test'), /spróbuj ponownie/i);
  });
});

describe('pracownicy biura', () => {
  it('dodaje osobę z wybraną rolą i jednym wpisem bez adresu', async () => {
    expect(await dodajPracownikaAction(BIURO, NOWA.email, 'pracownik')).toMatchObject({ success: true });
    expect(role(BIURO)).toContainEqual([NOWA.id, 'pracownik']);
    expectJedenWpis('admin.biuro.member_added', BIURO, { osoba_id: NOWA.id, rola: 'pracownik' });
    expect(mocks.odswiez).toHaveBeenCalledWith(`/admin/biura/${BIURO}`);
  });

  it('każda odmowa ma własne zdanie i nic nie zapisuje', async () => {
    await expectOdmowa(() => dodajPracownikaAction(BIURO, 'nikt@example.test', 'pracownik'), /nie ma konta/i);
    await expectOdmowa(() => dodajPracownikaAction(BIURO, 'anna@example.test', 'pracownik'), /już pracuje w tym biurze/i);
    await expectOdmowa(() => dodajPracownikaAction(BIURO, NOWA.email, 'szef'), /wybierz rolę/i);
    await expectOdmowa(() => zmienRoleAction(BIURO, WIERSZ_PIOTRA, 'szef'), /wybierz rolę/i);
    await expectOdmowa(() => zmienRoleAction(BIURO, WIERSZ_PIOTRA, 'pracownik'), /ma już tę rolę/i);
    await expectOdmowa(() => dodajPracownikaAction(id(99), NOWA.email, 'pracownik'), /nie ma takiego biura/i);
    await expectOdmowa(() => dodajPracownikaAction('zly-identyfikator', NOWA.email, 'pracownik'), /nie ma takiego biura/i);
    mocks.listUsers.mockResolvedValue({ data: null, error: { message: 'timeout' } });
    await expectOdmowa(() => dodajPracownikaAction(BIURO, 'nikt@example.test', 'pracownik'), /spróbuj ponownie/i);
  });

  it('osoba dodana w tej samej chwili z drugiego okna (23505) to „już pracuje”, a awaria „spróbuj ponownie”', async () => {
    db.failures['biuro_pracownicy:insert'] = { code: '23505', message: 'duplicate key' };
    await expectOdmowa(() => dodajPracownikaAction(BIURO, NOWA.email, 'pracownik'), /już pracuje w tym biurze/i);
    db.failures['biuro_pracownicy:insert'] = { code: '08006', message: 'awaria' };
    await expectOdmowa(() => dodajPracownikaAction(BIURO, NOWA.email, 'pracownik'), /spróbuj ponownie/i);
  });

  it('nie rusza pracownika innego biura', async () => {
    await expectOdmowa(() => usunPracownikaAction(BIURO, WIERSZ_DEMO), /nie ma już tej osoby/i);
    await expectOdmowa(() => zmienRoleAction(BIURO, WIERSZ_DEMO, 'pracownik'), /nie ma już tej osoby/i);
  });

  it('ostatniego właściciela nie da się usunąć ani zmienić mu roli', async () => {
    await expectOdmowa(() => usunPracownikaAction(BIURO, WIERSZ_ANNY), /ostatni właściciel/i);
    await expectOdmowa(() => zmienRoleAction(BIURO, WIERSZ_ANNY, 'pracownik'), /ostatni właściciel/i);
  });

  it('jednego z dwóch właścicieli można usunąć', async () => {
    db.tables.biuro_pracownicy![1]!.rola = 'wlasciciel';
    expect(await usunPracownikaAction(BIURO, WIERSZ_ANNY)).toMatchObject({ success: true });
    expect(role(BIURO)).toEqual([[PIOTR.id, 'wlasciciel']]);
    expectJedenWpis('admin.biuro.member_removed', BIURO, { osoba_id: ANNA.id, rola: 'wlasciciel' });
  });

  it('jednemu z dwóch właścicieli można zmienić rolę', async () => {
    db.tables.biuro_pracownicy![1]!.rola = 'wlasciciel';
    expect(await zmienRoleAction(BIURO, WIERSZ_ANNY, 'pracownik')).toMatchObject({ success: true });
    expect(role(BIURO)).toEqual([[ANNA.id, 'pracownik'], [PIOTR.id, 'wlasciciel']]);
    expectJedenWpis('admin.biuro.member_role_changed', BIURO, { osoba_id: ANNA.id, rola: 'pracownik', poprzednia: 'wlasciciel' });
  });

  it('zwykłego pracownika można usunąć i awansować przy jednym właścicielu', async () => {
    expect(await zmienRoleAction(BIURO, WIERSZ_PIOTRA, 'wlasciciel')).toMatchObject({ success: true });
    db.tables.biuro_pracownicy![1]!.rola = 'pracownik';
    expect(await usunPracownikaAction(BIURO, WIERSZ_PIOTRA)).toMatchObject({ success: true });
    expect(role(BIURO)).toEqual([[ANNA.id, 'wlasciciel']]);
  });

  it('dwa okna naraz odbierają rolę dwóm ostatnim właścicielom: biuro nie zostaje bez właściciela', async () => {
    db.tables.biuro_pracownicy![1]!.rola = 'wlasciciel';
    const wyniki = await Promise.all([
      usunPracownikaAction(BIURO, WIERSZ_ANNY),
      zmienRoleAction(BIURO, WIERSZ_PIOTRA, 'pracownik'),
    ]);
    expect(role(BIURO).filter(([, rola]) => rola === 'wlasciciel').length).toBeGreaterThan(0);
    expect(mocks.audyt).toHaveBeenCalledTimes(wyniki.filter((w) => w.success).length);
  });
});

describe('drugie okno zmienia rolę między odczytem a zapisem', () => {
  it.each([
    ['usunięcie', () => usunPracownikaAction(BIURO, WIERSZ_ANNY)],
    ['zmiana roli', () => zmienRoleAction(BIURO, WIERSZ_ANNY, 'pracownik')],
  ])('%s: spóźniony zapis nie trafia w osobę, która ma już inną rolę', async (_opis, pierwszeOkno) => {
    db.tables.biuro_pracownicy![1]!.rola = 'wlasciciel';
    // Pierwsze okno zna już rolę Anny i liczy właścicieli; w tej chwili drugie okno kończy swoją zmianę.
    poZapytaniu = async (_nr, odpowiedz) => {
      poZapytaniu = (_n, o) => o;
      expect(await zmienRoleAction(BIURO, WIERSZ_ANNY, 'pracownik')).toMatchObject({ success: true });
      return odpowiedz;
    };
    expect(await pierwszeOkno()).toEqual({ success: false, error: expect.stringMatching(/nie ma już tej osoby/i) });
    expect(role(BIURO)).toEqual([[ANNA.id, 'pracownik'], [PIOTR.id, 'wlasciciel']]);
    // Jedyny wpis jest z drugiego okna.
    expectJedenWpis('admin.biuro.member_role_changed', BIURO, { osoba_id: ANNA.id, rola: 'pracownik', poprzednia: 'wlasciciel' });
  });
});

describe('awaria bazy w środku zmiany', () => {
  const AWARIA = { code: '08006', message: 'awaria' };
  /** Zapis wszedł, ale jego odpowiedź zginęła. */
  const zgubOdpowiedz = (ktora: number) => {
    poZapytaniu = (nr, odpowiedz) => (nr === ktora ? { data: null, error: AWARIA } : odpowiedz);
  };

  it('dodanie osoby ze zgubioną odpowiedzią jest udane i ma wpis', async () => {
    zgubOdpowiedz(1);
    expect(await dodajPracownikaAction(BIURO, NOWA.email, 'pracownik')).toMatchObject({ success: true });
    expectJedenWpis('admin.biuro.member_added', BIURO, { osoba_id: NOWA.id, rola: 'pracownik' });
  });

  it('usunięcie i zmiana roli ze zgubioną odpowiedzią są udane i mają wpis', async () => {
    db.tables.biuro_pracownicy![1]!.rola = 'wlasciciel';
    zgubOdpowiedz(2);
    expect(await zmienRoleAction(BIURO, WIERSZ_ANNY, 'pracownik')).toMatchObject({ success: true });
    expect(mocks.audyt).toHaveBeenCalledTimes(1);
    zgubOdpowiedz(4);
    expect(await usunPracownikaAction(BIURO, WIERSZ_ANNY)).toMatchObject({ success: true });
    expect(role(BIURO)).toEqual([[PIOTR.id, 'wlasciciel']]);
    expect(mocks.audyt).toHaveBeenCalledTimes(2);
  });

  it('zapis, który naprawdę nie wszedł, to odmowa', async () => {
    db.failures['biuro_pracownicy:delete'] = AWARIA;
    db.failures['biuro_pracownicy:update'] = AWARIA;
    await expectOdmowa(() => usunPracownikaAction(BIURO, WIERSZ_PIOTRA), /spróbuj ponownie/i);
    await expectOdmowa(() => zmienRoleAction(BIURO, WIERSZ_PIOTRA, 'wlasciciel'), /spróbuj ponownie/i);
  });

  it('gdy po zapisie nie da się policzyć właścicieli, zmiana się cofa', async () => {
    db.tables.biuro_pracownicy![1]!.rola = 'wlasciciel';
    zgubOdpowiedz(3);
    await expectOdmowa(() => zmienRoleAction(BIURO, WIERSZ_ANNY, 'pracownik'), /spróbuj ponownie/i);
  });

  it.each([
    ['liczenie też pada', true, /nie udało się sprawdzić, czy biuro ma właściciela/i],
    ['drugi właściciel zniknął', false, /bez właściciela.*dodaj/i],
  ])('gdy nie da się cofnąć zmiany (%s), komunikat mówi prawdę i zostaje wpis', async (_opis, padaLiczenie, zdanie) => {
    db.tables.biuro_pracownicy![1]!.rola = 'wlasciciel';
    db.failures['biuro_pracownicy:upsert'] = AWARIA;
    poZapytaniu = (nr, odpowiedz) => {
      if (nr !== 3) return odpowiedz;
      return padaLiczenie ? { data: null, error: AWARIA } : { data: [], error: null };
    };
    const wynik = await usunPracownikaAction(BIURO, WIERSZ_ANNY);
    expect(wynik).toEqual({ success: false, error: expect.stringMatching(zdanie) });
    expectJedenWpis('admin.biuro.member_removed', BIURO, { osoba_id: ANNA.id, rola: 'wlasciciel' });
  });
});

describe('biuro demo jest tylko do odczytu', () => {
  it('każdy zapis kończy się odmową', async () => {
    db.tables.biuro_pracownicy!.push(pracownik(id(24), DEMO, PIOTR.id, 'wlasciciel'));
    await expectOdmowa(() => dodajPracownikaAction(DEMO, NOWA.email, 'pracownik'), /biuro demo/i);
    await expectOdmowa(() => zmienRoleAction(DEMO, WIERSZ_DEMO, 'pracownik'), /biuro demo/i);
    await expectOdmowa(() => usunPracownikaAction(DEMO, WIERSZ_DEMO), /biuro demo/i);
  });

  it('strona biura demo nie ma formularza ani przycisków, a zwykłego biura ma', async () => {
    const demo = renderToStaticMarkup(await BiuroPage({ params: Promise.resolve({ id: DEMO }) }));
    expect(demo).toContain(ANNA.email);
    expect(demo).not.toContain('<button');
    expect(demo).not.toContain('<form');
    const zwykle = renderToStaticMarkup(await BiuroPage({ params: Promise.resolve({ id: BIURO }) }));
    expect(zwykle).toContain('Dodaj osobę');
    expect(zwykle).toContain('Usuń z biura');
  });
});

describe('strony operatora', () => {
  it('lista pokazuje nazwę, liczbę pracowników i klientów oraz znacznik demo', async () => {
    const html = renderToStaticMarkup(await BiuraPage());
    const wiersz = (nazwa: string) => html.split('<tr').find((w) => w.includes(nazwa))!;
    const liczby = (w: string) => [...w.matchAll(/>(\d+)<\/td>/g)].map((m) => Number(m[1]));
    expect(liczby(wiersz('Biuro Próbne'))).toEqual([2, 3]);
    expect(liczby(wiersz('Biuro Pokazowe'))).toEqual([1, 0]);
    expect(wiersz('Biuro Pokazowe')).toContain('>Demo<');
    expect(wiersz('Biuro Próbne')).not.toContain('>Demo<');
    expect(html).toContain('Załóż biuro');
  });

  it('biuro bez właściciela ma na liście znacznik, który znika po wyznaczeniu następcy (Z-059)', async () => {
    const wiersz = async () =>
      renderToStaticMarkup(await BiuraPage()).split('<tr').find((w) => w.includes('Biuro Próbne'))!;
    expect(await wiersz()).not.toContain('bez właściciela');

    // Usunięcie konta właściciela zabiera jego wiersz kaskadą; pracownik zostaje.
    db.tables.biuro_pracownicy = db.tables.biuro_pracownicy!.filter((p) => p.id !== WIERSZ_ANNY);
    expect(await wiersz()).toContain('>bez właściciela<');

    expect(await zmienRoleAction(BIURO, WIERSZ_PIOTRA, 'wlasciciel')).toMatchObject({ success: true });
    expect(await wiersz()).not.toContain('bez właściciela');
  });

  it('błąd odczytu nie udaje pustej listy, a nieznane biuro to 404', async () => {
    db.failures['biura:select'] = { code: '08006', message: 'awaria' };
    await expect(BiuraPage()).rejects.toThrow('biura');
    await expect(BiuroPage({ params: Promise.resolve({ id: BIURO }) })).rejects.toThrow('biura');
    db.failures = {};
    await expect(BiuroPage({ params: Promise.resolve({ id: id(99) }) })).rejects.toThrow('test-not-found');
    await expect(BiuroPage({ params: Promise.resolve({ id: 'zly' }) })).rejects.toThrow('test-not-found');
  });

  it.each([
    ['lista biur', () => BiuraPage()],
    ['strona biura', () => BiuroPage({ params: Promise.resolve({ id: BIURO }) })],
    ['założenie', () => zalozBiuroAction('Nowe Biuro', NOWA.email)],
    ['dodanie osoby', () => dodajPracownikaAction(BIURO, NOWA.email, 'pracownik')],
    ['zmiana roli', () => zmienRoleAction(BIURO, WIERSZ_PIOTRA, 'wlasciciel')],
    ['usunięcie osoby', () => usunPracownikaAction(BIURO, WIERSZ_PIOTRA)],
  ])('bez uprawnień operatora: %s kończy się przed otwarciem bazy', async (_opis, wywolaj) => {
    const brak = new Error('test-brak-uprawnien');
    mocks.guard.mockRejectedValue(brak);
    const przed = stan();
    await expect(wywolaj()).rejects.toBe(brak);
    expect(mocks.klient).not.toHaveBeenCalled();
    expect(stan()).toBe(przed);
    expect(mocks.audyt).not.toHaveBeenCalled();
  });
});
