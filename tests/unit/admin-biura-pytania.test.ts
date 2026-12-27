import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb, type Row } from '../helpers/fake-supabase-memory';

/**
 * Z-127: przełącznik „Pytania do klienta” na `/admin/biura/[id]`. Prawdziwa akcja, strona
 * i `isKindEnabledForTenant`; atrapy dla bazy, dziennika i sprawdzenia operatora.
 */

const m = vi.hoisted(() => ({ guard: vi.fn(), klient: vi.fn(), audyt: vi.fn() }));

vi.mock('@/lib/auth/admin-guard', () => ({ requireAdmin: m.guard }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.klient }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: m.audyt }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }), notFound: vi.fn() }));

import BiuroPage from '@/app/admin/biura/[id]/page';
import { przelaczPytaniaAction } from '@/app/admin/biura/actions';
import { ACTION_LABELS } from '@/lib/audit/labels';
import { RODZAJE_PYTAN_DEMO } from '@/lib/demo/biuro/pytania';
import type { FloDbClient } from '@/lib/flo/db-types';
import { isKindEnabledForTenant } from '@/lib/flo/kind-switch';

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OPERATOR = { userId: id(900), email: 'operator@example.test' };
const [BIURO, INNE_BIURO, DEMO] = [id(1), id(2), id(3)];
const [FIRMA, SPOLKA, USUNIETA, INNEGO_BIURA, BEZ_BIURA, POKAZOWA] = [id(101), id(102), id(103), id(104), id(105), id(106)];
/** Lista z migracji 00244, wypisana wprost: skrócenie stałej w kodzie ma tu wyjść. */
const RODZAJE = ['expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle'] as const;
const POWOD = 'Klient ma aplikację z ekranem pytań';
const AWARIA = { code: '08006', message: 'awaria' };

let db: MemoryDb;
/** Który z kolei zapis rodzaju kończy się błędem; `weszlo`: zapis doszedł, zginęła tylko odpowiedź. */
let bladZapisu: { ktory: number; weszlo: boolean } | null;
let poBledzie: () => void;
let zapisy: number;
/** Zamknięcie kart weszło, a zginęła odpowiedź bazy. */
let zgubOdpowiedzKart: boolean;

const karty = () => (db.tables.flo_proposals ??= []);
/** Karta firmy; domyślnie otwarte pytanie o przelew. */
const karta = (n: number, tenant_id = FIRMA, o: Row = {}): string => {
  karty().push({ id: id(n), tenant_id, kind: 'payment.unknown', status: 'open', dismissed_reason: null, ...o });
  return id(n);
};
const stanKarty = (k: string) => {
  const { status, dismissed_reason } = karty().find((w) => w.id === k)!;
  return [status, dismissed_reason];
};
const ZGASZONA = ['expired', 'questions_off'];
const wpisyRodzajow = () => (db.tables.flo_kind_flags ??= []);
const ustaw = (tenant: string, enabled: boolean, rodzaje: readonly string[] = RODZAJE) =>
  rodzaje.forEach((kind) => wpisyRodzajow().push({ tenant_id: tenant, kind, enabled, reason: 'wcześniejszy powód' }));
const stan = (tenant: string) =>
  Object.fromEntries(wpisyRodzajow().filter((w) => w.tenant_id === tenant).map((w) => [w.kind, w.enabled]));
const wszystkie = (enabled: boolean) => Object.fromEntries(RODZAJE.map((r) => [r, enabled]));
const dziennik = () => m.audyt.mock.calls.map(([w]) => w as Row);
const wiersz = async (nazwa: string, biuro = BIURO) =>
  renderToStaticMarkup(await BiuroPage({ params: Promise.resolve({ id: biuro }) })).split('<tr').find((w) => w.includes(nazwa))!;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  bladZapisu = null;
  poBledzie = () => {};
  zapisy = 0;
  zgubOdpowiedzKart = false;
  const firma = (n: string, name: string, deleted_at: string | null = null): Row => ({ id: n, name, nip: '1234567890', deleted_at });
  const powiazanie = (n: number, biuro_id: string, tenant_id: string, rodzaj = 'dzialalnosc'): Row => ({
    id: id(n), biuro_id, tenant_id, rodzaj, created_at: '2026-12-01T10:00:00Z',
  });
  db = memoryDb({
    biura: [
      { id: BIURO, nazwa: 'Biuro Próbne', demo: false },
      { id: INNE_BIURO, nazwa: 'Biuro Drugie', demo: false },
      { id: DEMO, nazwa: 'Biuro Pokazowe', demo: true },
    ],
    tenants: [
      firma(FIRMA, 'Pracownia Testowa'), firma(SPOLKA, 'Spółka Testowa'), firma(USUNIETA, 'Firma Usunięta', '2026-11-01T10:00:00Z'),
      firma(INNEGO_BIURA, 'Firma Zajęta'), firma(BEZ_BIURA, 'Firma Luzem'), firma(POKAZOWA, 'Firma Pokazowa'),
    ],
    biuro_klienci: [
      powiazanie(31, BIURO, FIRMA), powiazanie(32, BIURO, SPOLKA, 'spolka'), powiazanie(33, BIURO, USUNIETA),
      powiazanie(34, INNE_BIURO, INNEGO_BIURA), powiazanie(35, DEMO, POKAZOWA),
    ],
  });
  m.guard.mockResolvedValue(OPERATOR);
  m.klient.mockImplementation(() => ({
    from: (tabela: string) => {
      const q = fakeSupabase(db).from(tabela);
      if (tabela === 'flo_proposals' && zgubOdpowiedzKart) {
        const update = q.update;
        q.update = (w, o) => {
          const wynik = update(w, o);
          const czekaj = wynik.then;
          wynik.then = (ok, zle) => czekaj(() => ({ data: null, count: null, error: AWARIA })).then(ok, zle);
          return wynik;
        };
      }
      if (tabela !== 'flo_kind_flags') return q;
      const upsert = q.upsert;
      q.upsert = (w, o) => {
        zapisy += 1;
        const blad = bladZapisu?.ktory === zapisy ? bladZapisu : null;
        if (!blad) return upsert(w, o);
        const wynik = upsert(blad.weszlo ? w : { tenant_id: 'nikt', kind: 'nic' }, o);
        const czekaj = wynik.then;
        wynik.then = (ok, zle) => czekaj(() => {
          poBledzie();
          return { data: null, error: AWARIA };
        }).then(ok, zle);
        return wynik;
      };
      return q;
    },
  }));
});

async function expectOdmowa(akcja: () => Promise<{ success: boolean }>, zdanie: RegExp) {
  const przed = JSON.stringify(wpisyRodzajow());
  expect(await akcja()).toEqual({ success: false, error: expect.stringMatching(zdanie) });
  expect(JSON.stringify(wpisyRodzajow())).toBe(przed);
  expect(m.audyt).not.toHaveBeenCalled();
}

describe('przełączenie pytań', () => {
  it.each([
    ['działalność, włączenie', FIRMA, true],
    ['działalność, wyłączenie', FIRMA, false],
    ['spółka, włączenie', SPOLKA, true],
  ])('%s: zmienia pięć rodzajów tylko tej firmie, z jednym wpisem', async (_opis, tenant, wlacz) => {
    ustaw(tenant, !wlacz);
    ustaw(INNEGO_BIURA, !wlacz);
    expect(await przelaczPytaniaAction(BIURO, tenant, wlacz, `  ${POWOD} `)).toMatchObject({ success: true });
    expect(stan(tenant)).toEqual(wszystkie(wlacz));
    expect(wpisyRodzajow().filter((w) => w.tenant_id === tenant).map((w) => w.reason)).toEqual(RODZAJE.map(() => POWOD));
    expect(stan(INNEGO_BIURA)).toEqual(wszystkie(!wlacz));
    expect(wpisyRodzajow()).toHaveLength(10);
    expect(dziennik()).toEqual([
      {
        action: 'admin.biuro.questions_changed', tenantId: tenant, userId: OPERATOR.userId, entityType: 'biuro', entityId: BIURO,
        metadata: { wlaczone: wlacz, powod: POWOD, ...(wlacz ? {} : { zamkniete_pytania: 0 }) },
      },
    ]);
  });

  it('po włączeniu agent może zadać każde z pięciu pytań firmie, która nie miała żadnego wpisu', async () => {
    const wolno = () => Promise.all(RODZAJE.map(async (r) => (await isKindEnabledForTenant(r, FIRMA, m.klient() as FloDbClient, async () => false)).enabled));
    expect(await wolno()).toEqual(RODZAJE.map(() => false));
    expect(await przelaczPytaniaAction(BIURO, FIRMA, true, POWOD)).toMatchObject({ success: true });
    expect(await wolno()).toEqual(RODZAJE.map(() => true));
  });

  it('nie rusza innych rodzajów kart tej firmy', async () => {
    wpisyRodzajow().push({ tenant_id: FIRMA, kind: 'payment.chase', enabled: false, reason: 'prośba klienta' });
    await przelaczPytaniaAction(BIURO, FIRMA, true, POWOD);
    expect(stan(FIRMA)).toEqual({ ...wszystkie(true), 'payment.chase': false });
  });

  it('każda odmowa ma własne zdanie i niczego nie zapisuje', async () => {
    ustaw(SPOLKA, true);
    for (const powod of ['', '   abc   ', undefined as unknown as string, 'x'.repeat(301)]) {
      await expectOdmowa(() => przelaczPytaniaAction(BIURO, FIRMA, true, powod), /powód.*od 5 do 300/i);
    }
    await expectOdmowa(() => przelaczPytaniaAction(BIURO, FIRMA, 'nie' as unknown as boolean, POWOD), /odśwież stronę/i);
    await expectOdmowa(() => przelaczPytaniaAction(BIURO, SPOLKA, true, POWOD), /mają już ten stan/i);
    await expectOdmowa(() => przelaczPytaniaAction(BIURO, BEZ_BIURA, true, POWOD), /nie ma już w tym biurze/i);
    await expectOdmowa(() => przelaczPytaniaAction(BIURO, INNEGO_BIURA, true, POWOD), /nie ma już w tym biurze/i);
    await expectOdmowa(() => przelaczPytaniaAction(BIURO, 'zly', true, POWOD), /nie ma już w tym biurze/i);
    await expectOdmowa(() => przelaczPytaniaAction(BIURO, USUNIETA, true, POWOD), /jest usunięta/i);
    await expectOdmowa(() => przelaczPytaniaAction(DEMO, POKAZOWA, true, POWOD), /biuro demo/i);
  });

  it('bez uprawnień operatora akcja kończy się przed otwarciem bazy, bez wpisu', async () => {
    const brak = new Error('test-brak-uprawnien');
    m.guard.mockRejectedValue(brak);
    await expect(przelaczPytaniaAction(BIURO, FIRMA, true, POWOD)).rejects.toBe(brak);
    expect(m.klient).not.toHaveBeenCalled();
    expect(m.audyt).not.toHaveBeenCalled();
  });
});

describe('błąd zapisu', () => {
  it.each([true, false])('w połowie (włączenie: %s): mówi, że zmiana jest niepełna, a ponowienie ją kończy', async (wlacz) => {
    ustaw(FIRMA, !wlacz);
    bladZapisu = { ktory: 3, weszlo: false };
    expect(await przelaczPytaniaAction(BIURO, FIRMA, wlacz, POWOD)).toEqual({ success: false, error: expect.stringMatching(/niepełna.*jeszcze raz/i) });
    expect(Object.values(stan(FIRMA)).filter((e) => e === wlacz)).toHaveLength(2);
    // Część zmiany zaszła, więc dziennik firmy ją ma, z dopiskiem.
    expect(dziennik()).toEqual([expect.objectContaining({ tenantId: FIRMA, metadata: { wlaczone: wlacz, powod: POWOD, niepelna: true } })]);
    expect(await wiersz('Pracownia Testowa')).toContain('zmiana niepełna');

    m.audyt.mockClear();
    expect(await przelaczPytaniaAction(BIURO, FIRMA, wlacz, POWOD)).toMatchObject({ success: true });
    expect(stan(FIRMA)).toEqual(wszystkie(wlacz));
    expect(dziennik()).toEqual([expect.objectContaining({ metadata: { wlaczone: wlacz, powod: POWOD, ...(wlacz ? {} : { zamkniete_pytania: 0 }) } })]);
  });

  it('ponowienie, które znowu pada w tym samym miejscu, dalej mówi „niepełna”, ale drugiego wpisu nie ma', async () => {
    ustaw(FIRMA, true, RODZAJE.slice(0, 2));
    bladZapisu = { ktory: 3, weszlo: false };
    await expect(przelaczPytaniaAction(BIURO, FIRMA, true, POWOD)).resolves.toEqual({ success: false, error: expect.stringMatching(/niepełna/i) });
    expect(m.audyt).not.toHaveBeenCalled();
  });

  it('przy pierwszym rodzaju: nic się nie zmieniło i ekran tak mówi', async () => {
    ustaw(FIRMA, false);
    db.failures['flo_kind_flags:upsert'] = AWARIA;
    await expectOdmowa(() => przelaczPytaniaAction(BIURO, FIRMA, true, POWOD), /zostały bez zmian/i);
  });

  it('nieudany odczyt przed zmianą niczego nie zapisuje', async () => {
    db.failures['flo_kind_flags:select'] = AWARIA;
    await expectOdmowa(() => przelaczPytaniaAction(BIURO, FIRMA, true, POWOD), /zostały bez zmian/i);
  });

  it('zgubiona odpowiedź na ostatni zapis: zmiana jest udana i ma jeden wpis', async () => {
    bladZapisu = { ktory: 5, weszlo: true };
    expect(await przelaczPytaniaAction(BIURO, FIRMA, true, POWOD)).toMatchObject({ success: true });
    expect(stan(FIRMA)).toEqual(wszystkie(true));
    expect(dziennik()).toEqual([expect.objectContaining({ metadata: { wlaczone: true, powod: POWOD } })]);
  });

  it.each([
    ['nic nie weszło', 1, false],
    ['weszło wszystko', 5, true],
  ])('gdy pada też odczyt po błędzie (%s), ani ekran, ani dziennik nie zgadują wyniku', async (_opis, ktory, weszlo) => {
    ustaw(FIRMA, false);
    bladZapisu = { ktory, weszlo };
    poBledzie = () => (db.failures['flo_kind_flags:select'] = AWARIA);
    expect(await przelaczPytaniaAction(BIURO, FIRMA, true, POWOD)).toEqual({ success: false, error: expect.stringMatching(/nie wiemy, czy/i) });
    expect(dziennik()).toEqual([expect.objectContaining({ tenantId: FIRMA, metadata: { wlaczone: true, powod: POWOD, wynik_nieznany: true } })]);
  });
});

describe('pytania, które już czekają (Z-152)', () => {
  const wylacz = () => przelaczPytaniaAction(BIURO, FIRMA, false, POWOD);

  it('wyłączenie zamyka otwarte i zatwierdzone karty pięciu rodzajów tylko tej firmy, a liczba jest w dzienniku', async () => {
    ustaw(FIRMA, true);
    const zgasna = [...RODZAJE.map((kind, i) => karta(200 + i, FIRMA, { kind })), karta(210, FIRMA, { kind: 'expense.rule', status: 'approved' })];
    karta(220, FIRMA, { status: 'executing' });
    karta(221, FIRMA, { status: 'done' });
    karta(222, FIRMA, { status: 'dismissed', dismissed_reason: 'not_now' });
    karta(223, FIRMA, { status: 'expired', dismissed_reason: 'stale' });
    karta(224, FIRMA, { kind: 'payment.chase' });
    karta(225, INNEGO_BIURA);
    const zostana = structuredClone(karty().slice(6));

    expect(await wylacz()).toEqual({ success: true, message: 'Pytania do klienta wyłączone' });
    for (const k of zgasna) expect(stanKarty(k)).toEqual(ZGASZONA);
    expect(karty().slice(6)).toEqual(zostana);
    expect(dziennik()).toEqual([expect.objectContaining({ tenantId: FIRMA, metadata: { wlaczone: false, powod: POWOD, zamkniete_pytania: 6 } })]);

    // Ponowne włączenie niczego nie otwiera.
    expect(await przelaczPytaniaAction(BIURO, FIRMA, true, POWOD)).toMatchObject({ success: true });
    for (const k of zgasna) expect(stanKarty(k)).toEqual(ZGASZONA);
  });

  it('karty gasną dopiero po wyłączeniu wszystkich rodzajów, a włączenie żadnej nie rusza', async () => {
    ustaw(FIRMA, true);
    const k = karta(200);
    bladZapisu = { ktory: 5, weszlo: false };
    expect(await wylacz()).toEqual({ success: false, error: expect.stringMatching(/niepełna/i) });
    expect(stanKarty(k)).toEqual(['open', null]);
    bladZapisu = null;
    expect(await przelaczPytaniaAction(BIURO, FIRMA, true, POWOD)).toMatchObject({ success: true });
    expect(stanKarty(k)).toEqual(['open', null]);
  });

  it('nieudane zamknięcie to zmiana niepełna: lista to pokazuje, a ponowienie kończy resztę', async () => {
    ustaw(FIRMA, true);
    const k = [karta(200), karta(201)];
    db.failures['flo_proposals:update'] = AWARIA;
    expect(await wylacz()).toEqual({ success: false, error: expect.stringMatching(/niepełna.*mogą dalej czekać.*jeszcze raz/i) });
    expect(stan(FIRMA)).toEqual(wszystkie(false));
    expect(dziennik()).toEqual([expect.objectContaining({ metadata: { wlaczone: false, powod: POWOD, niepelna: true } })]);
    const w = await wiersz('Pracownia Testowa');
    expect(w).toContain('wyłączone, ale nie są zamknięte zadane wcześniej pytania: 2');
    expect(w).toContain('Zamknij pytania');

    // Druga nieudana próba niczego już nie zmieniła, więc nie ma wpisu.
    m.audyt.mockClear();
    expect(await wylacz()).toMatchObject({ success: false });
    expect(m.audyt).not.toHaveBeenCalled();

    delete db.failures['flo_proposals:update'];
    expect(await wylacz()).toMatchObject({ success: true });
    for (const jedna of k) expect(stanKarty(jedna)).toEqual(ZGASZONA);
    expect(dziennik()).toEqual([expect.objectContaining({ metadata: { wlaczone: false, powod: POWOD, zamkniete_pytania: 2 } })]);
    expect(await wiersz('Pracownia Testowa')).not.toContain('Zamknij pytania');
    // Nie ma już czego kończyć.
    m.audyt.mockClear();
    await expectOdmowa(wylacz, /mają już ten stan/i);
  });

  it('zgubiona odpowiedź na zamknięcie: zmiana jest udana, a dziennik mówi, że liczby nie zna', async () => {
    ustaw(FIRMA, true);
    const k = karta(200);
    zgubOdpowiedzKart = true;
    expect(await wylacz()).toMatchObject({ success: true });
    expect(stanKarty(k)).toEqual(ZGASZONA);
    expect(dziennik()).toEqual([expect.objectContaining({ metadata: { wlaczone: false, powod: POWOD, zamkniete_pytania: 'nieznane' } })]);
  });

  it('nieodczytana liczba pytań nie zabiera listy firm ani przełącznika', async () => {
    ustaw(FIRMA, true);
    karta(200);
    expect(await wiersz('Pracownia Testowa')).toContain('>włączone');
    db.failures['flo_proposals:select'] = AWARIA;
    const w = await wiersz('Pracownia Testowa');
    expect(w).toContain('Zadawaj pytania klientowi');
    // Nieznana liczba to nie zero: przerwaną zmianę dalej da się dokończyć.
    ustaw(SPOLKA, false);
    const spolka = await wiersz('Spółka Testowa');
    expect(spolka).toContain('Zamknij pytania');
    expect(spolka).toContain('nie udało się sprawdzić, czy zadane wcześniej pytania są zamknięte');
    delete db.failures['flo_proposals:select'];
    expect(await wylacz()).toMatchObject({ success: true });
  });
});

describe('przełącznik na liście firm', () => {
  const NAPIS = 'Zadawaj pytania klientowi';

  it.each([
    ['wszystkie włączone', () => ustaw(FIRMA, true), 'włączone', 'true'],
    ['wszystkie wyłączone', () => ustaw(FIRMA, false), 'wyłączone', 'false'],
    ['część włączona, reszta wyłączona', () => (ustaw(FIRMA, true, RODZAJE.slice(0, 2)), ustaw(FIRMA, false, RODZAJE.slice(2))), 'zmiana niepełna', 'false'],
    ['część bez wpisu', () => ustaw(FIRMA, true, RODZAJE.slice(0, 4)), 'zmiana niepełna', 'false'],
    ['bez wpisów', () => {}, 'nieustawione', 'false'],
  ])('%s: opis i przełącznik mówią to samo', async (_opis, przygotuj, opis, wcisniety) => {
    przygotuj();
    const w = await wiersz('Pracownia Testowa');
    expect(w).toContain(`>${opis}`);
    expect(w).toContain(NAPIS);
    expect(w.split(NAPIS)[0]!.split('role="switch"').at(-1)).toContain(`aria-checked="${wcisniety}"`);
  });

  it('mówi, że klient odpowiada w aplikacji na telefonie, i ma go też spółka', async () => {
    const w = await wiersz('Spółka Testowa');
    expect(w).toContain(NAPIS);
    expect(w).toMatch(/odpowiada w aplikacji na telefonie.*dopiero, gdy ma w niej ekran pytań/);
  });

  it('nie ma go firma niepodpięta, firma biura demo ani firma usunięta', async () => {
    expect(await wiersz('Firma Luzem')).toBeUndefined();
    expect(await wiersz('Firma Zajęta')).toBeUndefined();
    expect(await wiersz('Firma Usunięta')).not.toContain(NAPIS);
    const pokazowa = await wiersz('Firma Pokazowa', DEMO);
    expect(pokazowa).toContain('Firma Pokazowa');
    expect(pokazowa).not.toContain(NAPIS);
    // Rada o przełączniku też jest tylko tam, gdzie on jest.
    const strona = async (biuro: string) => renderToStaticMarkup(await BiuroPage({ params: Promise.resolve({ id: biuro }) }));
    expect(await strona(BIURO)).toMatch(/pytaniaKlientaEnabled[^]*killFloAgent/);
    expect(await strona(DEMO)).not.toContain('pytaniaKlientaEnabled');
  });

  it('błąd odczytu nie udaje wyłączonych pytań', async () => {
    db.failures['flo_kind_flags:select'] = AWARIA;
    await expect(wiersz('Pracownia Testowa')).rejects.toThrow('flo_kind_flags');
  });
});

describe('stan flag globalnych (Z-160)', () => {
  const flagi = (biuroEnabled: boolean, pytaniaKlientaEnabled: boolean) =>
    (db.tables.global_feature_flags = Object.entries({ biuroEnabled, pytaniaKlientaEnabled }).map(([flag, enabled]) => ({ flag, enabled })));
  const strona = async () => renderToStaticMarkup(await BiuroPage({ params: Promise.resolve({ id: BIURO }) }));
  const NIE_DOSTAJE = '>włączone, ale klient ich jeszcze nie dostaje<';

  it.each([
    ['obie włączone', () => flagi(true, true), 'Panel biura i pytania do klienta są włączone', '>włączone<'],
    ['obie wyłączone', () => flagi(false, false), 'Panel biura i pytania do klienta są wyłączone', NIE_DOSTAJE],
    ['bez wierszy flag', () => {}, 'Panel biura i pytania do klienta są wyłączone', NIE_DOSTAJE],
    ['tylko panel', () => flagi(true, false), 'Włączone niepełnie: biura widzą swój panel, ale żaden klient nie dostaje pytań', NIE_DOSTAJE],
    ['tylko pytania', () => flagi(false, true), 'Włączone niepełnie: biura nie widzą swojego panelu, a klienci nie dostają pytań', NIE_DOSTAJE],
    [
      'nieudany odczyt', () => (flagi(true, true), (db.failures['global_feature_flags:select'] = AWARIA)),
      'Nie udało się sprawdzić, czy panel biura i pytania do klienta są włączone', '>włączone, ale nie udało się sprawdzić, czy klient je dostaje<',
    ],
  ])('%s: jedno zdanie nad listą i prawdziwy opis przy firmie z włączonymi pytaniami', async (_opis, przygotuj, zdanie, opis) => {
    ustaw(FIRMA, true);
    ustaw(SPOLKA, false);
    przygotuj();
    const [przedLista] = (await strona()).split('>Firma</th>');
    expect(przedLista).toContain(zdanie);
    expect(await wiersz('Pracownia Testowa')).toContain(opis);
    // Przy wyłączonych pytaniach firmy flaga niczego nie zmienia.
    expect(await wiersz('Spółka Testowa')).toContain('>wyłączone<');
  });

  it('czyta flagi wprost z bazy, więc zmianę widać od razu po odświeżeniu strony', async () => {
    flagi(false, false);
    expect(await strona()).toContain('są wyłączone');
    flagi(true, true);
    expect(await strona()).toContain('są włączone');
  });
});

describe('układ pytań biura pokazowego (Z-176)', () => {
  const NIEPELNA = 'zmiana niepełna: część pytań jest włączona inaczej niż reszta';
  const POKAZ = 'pytanie o brakujący dokument jest na pokaz celowo wyłączone, a cztery pozostałe rodzaje są włączone';
  /** Wpisy z listy, z której zapisuje je skrypt: zmiana listy bez zmiany zdania psuje pierwszy test. */
  const zeSkryptu = (tenant: string) => RODZAJE_PYTAN_DEMO.forEach((r) => ustaw(tenant, r.enabled, [r.kind]));
  const flagi = (enabled: boolean) =>
    (db.tables.global_feature_flags = ['biuroEnabled', 'pytaniaKlientaEnabled'].map((flag) => ({ flag, enabled })));

  it('układ ze skryptu ma własne zdanie, a przy wyłączonych flagach mówi też, że klient pytań nie dostaje', async () => {
    // Zdanie mówi o czterech włączonych.
    expect(RODZAJE_PYTAN_DEMO.filter((r) => r.enabled)).toHaveLength(4);
    zeSkryptu(POKAZOWA);
    flagi(true);
    expect(await wiersz('Firma Pokazowa', DEMO)).toContain(`>${POKAZ}<`);
    flagi(false);
    expect(await wiersz('Firma Pokazowa', DEMO)).toContain(`>${POKAZ}, ale klient ich jeszcze nie dostaje<`);
    db.failures['global_feature_flags:select'] = AWARIA;
    expect(await wiersz('Firma Pokazowa', DEMO)).toContain(`>${POKAZ}, ale nie udało się sprawdzić, czy klient je dostaje<`);
  });

  it.each([
    ['wyłączone inne pytanie', () => (ustaw(POKAZOWA, false, ['expense.rule']), ustaw(POKAZOWA, true, RODZAJE.filter((r) => r !== 'expense.rule')))],
    ['wyłączone dwa pytania', () => (ustaw(POKAZOWA, false, ['expense.missing', 'expense.rule']), ustaw(POKAZOWA, true, ['expense.review', 'payment.unknown', 'expense.vehicle']))],
    ['brakuje jednego wpisu', () => (ustaw(POKAZOWA, false, ['expense.missing']), ustaw(POKAZOWA, true, ['expense.review', 'expense.rule', 'payment.unknown']))],
  ])('inny układ w biurze pokazowym to dalej zmiana niepełna: %s', async (_opis, przygotuj) => {
    przygotuj();
    flagi(true);
    expect(await wiersz('Firma Pokazowa', DEMO)).toContain(`>${NIEPELNA}<`);
  });

  it('ten sam układ w prawdziwym biurze to zmiana niepełna', async () => {
    zeSkryptu(FIRMA);
    flagi(true);
    expect(await wiersz('Pracownia Testowa')).toContain(NIEPELNA);
    expect(await wiersz('Pracownia Testowa')).not.toContain('celowo wyłączone');
  });
});

it('klient czyta w swoim dzienniku nazwę zdarzenia, nie kod', () => {
  expect(ACTION_LABELS['admin.biuro.questions_changed']).toMatch(/pytania od biura/);
});
