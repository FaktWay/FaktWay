import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Poranne powiadomienie o pytaniach od biura (Z-134) na prawdziwej drodze: karty stawiają
 * prawdziwi producenci, a wpis robi cały `runFloTick`. Atrapą jest baza: tabele FLO, biura
 * i dzwonek z kluczem unikalnym z 00188. Prawdziwą sprawdza `tests/rls-biuro-powiadomienia.test.ts`.
 */

type Wiersz = Record<string, unknown>;

const m = vi.hoisted(() => ({ client: null as unknown, flagi: {} as Record<string, boolean | Error> }));
const sentry = vi.hoisted(() => ({ captureException: vi.fn(), addBreadcrumb: vi.fn() }));

vi.mock('@sentry/nextjs', () => sentry);
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/flo/db-types', async (orig) => ({
  ...(await orig<typeof import('@/lib/flo/db-types')>()),
  floDb: () => m.client,
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => {
    const stan = m.flagi[flaga] ?? false;
    if (stan instanceof Error) throw stan;
    return stan;
  },
}));

import { biuroPytaniaNotification } from '@/lib/app-notifications/texts';
import { powiadomOKwotach } from '@/lib/biuro/powiadomienia';
import type { ExpenseRecord } from '@/lib/flo/functions/expense-missing';
import { runMissingDocsSweep } from '@/lib/flo/functions/expense-missing-producer';
import { buildExpenseReviewProposal, type OcrFacts } from '@/lib/flo/functions/expense-review';
import { proposeRuleAfterReview } from '@/lib/flo/functions/expense-rules';
import { RODZAJE_PYTAN_DO_KLIENTA, zapytajKlienta } from '@/lib/flo/functions/pytanie-klienta';
import { createProposal } from '@/lib/flo/proposals';
import { productionTickSources, ruleRun, runFloTick, type FloTickResult, type FloTickSources } from '@/lib/flo/tick';

import { createFakeDb } from './flo-fake-db';

const [FIRMA, DRUGA, BEZ_BIURA] = ['ten-1', 'ten-2', 'ten-3'] as const;
const FIRMY = [FIRMA, DRUGA, BEZ_BIURA];
const WIECZOR = new Date('2026-11-19T18:00:00.000Z');
/** 7:30 w Polsce, pora `cron.flo-tick`. */
const RANO = new Date('2026-11-20T06:30:00.000Z');
const NASTEPNY_WIECZOR = new Date('2026-11-20T18:00:00.000Z');
const NASTEPNE_RANO = new Date('2026-11-21T06:30:00.000Z');

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let licznik = 0;
let db: ReturnType<typeof createFakeDb>;
/** Tabela albo firma, której odczyt ma się nie udać. */
let awaria: { tabela?: string; biuroFirmy?: string };
let odczyty: { tabela: string; firma?: unknown }[];
const tabela = (nazwa: string) => (db.tables as unknown as Record<string, Wiersz[]>)[nazwa]!;
/** Tytuł z modułu treści; samą odmianę sprawdza `biuro-powiadomienia.test.ts`. */
const tytul = (liczba: number) => biuroPytaniaNotification({ tenantId: FIRMA, nazwaBiura: 'Wzorcowe', liczba, dzien: '2026-11-20' }).title;
const wpisy = (firma?: string) =>
  tabela('app_notifications').filter((w) => !firma || w.tenant_id === firma).map((w) => [w.tenant_id, w.object_key, w.title]);

/** Każde zapytanie o tabelę z `awaria.tabela` kończy się błędem, a filtr firmy zostaje w `odczyty`. */
function podgladany(client: object): object {
  const from = (client as { from: (t: string) => object }).from;
  const owin = (q: object, wpis: { tabela: string; firma?: unknown }): object =>
    new Proxy(q, {
      get(cel, pole, odbiorca) {
        const v = Reflect.get(cel, pole, odbiorca) as unknown;
        if (pole === 'then' && awaria.tabela === wpis.tabela) {
          return (ok: (w: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'awaria odczytu' } }).then(ok);
        }
        if (typeof v !== 'function' || pole === 'then') return v;
        return (...args: unknown[]) => {
          if (args[0] === 'tenant_id') wpis.firma = args[1];
          const wynik = (v as (...a: unknown[]) => unknown).apply(cel, args);
          return typeof wynik === 'object' && wynik !== null && !(wynik instanceof Promise) ? owin(wynik, wpis) : wynik;
        };
      },
    });
  return {
    ...client,
    from: (nazwa: string) => {
      const wpis = { tabela: nazwa };
      odczyty.push(wpis);
      return owin(from(nazwa), wpis);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: WIECZOR, toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  sentry.captureException.mockClear();
  m.flagi = { biuroEnabled: true, pytaniaKlientaEnabled: true };
  awaria = {};
  odczyty = [];
  licznik = 0;
  historia = {};
  db = createFakeDb({
    flo_kind_flags: FIRMY.flatMap((tenant_id) => RODZAJE_PYTAN_DO_KLIENTA.map((kind) => ({ tenant_id, kind, enabled: true, reason: 'test' }))),
  });
  Object.assign(db.tables, {
    app_notifications: [],
    biuro_klienci: [FIRMA, DRUGA].map((tenant_id, i) => ({ id: uuid(900 + i), biuro_id: 'biuro-1', tenant_id })),
  });
  // Baza sama wpisuje datę utworzenia; atrapa jej nie zna.
  const push = db.tables.flo_proposals.push.bind(db.tables.flo_proposals);
  db.tables.flo_proposals.push = (...nowe) => push(...nowe.map((k) => ({ created_at: new Date().toISOString(), ...k })));

  const rpc = async (fn: string, args: Wiersz) => {
    if (fn === 'biuro_klienta') {
      odczyty.push({ tabela: 'biuro_klienta', firma: args.p_tenant });
      if (awaria.biuroFirmy === args.p_tenant) return { data: null, error: { message: 'awaria biura' } };
      const jest = tabela('biuro_klienci').some((k) => k.tenant_id === args.p_tenant);
      return { data: jest ? [{ biuro_id: 'biuro-1', nazwa: 'Wzorcowe', logo_storage_key: null }] : [], error: null };
    }
    if (fn !== 'app_notification_publish') throw new Error(`nieoczekiwane RPC ${fn}`);
    const wpis = { tenant_id: args.p_tenant_id, kind: args.p_kind, object_key: args.p_object_key };
    if (tabela('app_notifications').some((w) => Object.entries(wpis).every(([k, v]) => w[k] === v))) return { data: 0, error: null };
    tabela('app_notifications').push({ ...wpis, id: uuid(++licznik), title: args.p_title, created_at: new Date().toISOString() });
    return { data: 1, error: null };
  };
  m.client = podgladany({ ...(db.client as object), rpc });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ─── Pytania od prawdziwych producentów ───────────────────────────────

async function sprawdzenieKosztu(tenantId = FIRMA as string, source = 'ocr_photo', { znany = false, ...zmiany }: Partial<OcrFacts> & { znany?: boolean } = {}) {
  const expenseId = uuid(++licznik);
  db.tables.expenses.push({ id: expenseId, tenant_id: tenantId, source, ksef_invoice_id: null });
  // Tak samo stawia ją `lib/jobs/runners/process-ocr.ts` po odczycie zdjęcia.
  await createProposal(buildExpenseReviewProposal({
    tenantId, expenseId, history: { count: znany ? 5 : 0, medianGross: znany ? 120 : 0 }, applied: { kpirColumn: 'col_13', categoryLabel: 'Paliwo' },
    facts: { sellerName: 'Stacja Testowa', sellerNip: null, netAmount: 100, vatAmount: 23, grossAmount: 123, issueDate: '2026-11-19', confidence: 0.5, categoryLabel: 'Paliwo', ...zmiany },
  }));
}

const stalyOpis = () =>
  proposeRuleAfterReview(FIRMA, 'koszt', new Date(), db.client, {
    readReviewedExpense: async () => ({ sellerName: 'Hosting Testowy', sellerNip: null, kpirColumn: 'col_13', categoryLabel: 'Oprogramowanie' }),
    readSellerExpenses: async () => [100, 110, 120].map((grossAmount) => ({ kpirColumn: 'col_13', grossAmount })),
    hasRuleFor: async () => false,
    readGlobalKill: async () => false,
  });

/** Koszty co miesiąc od tego samego sprzedawcy, w listopadzie jeszcze żadnego. Czyta je też poranna reguła. */
let historia: Record<string, ExpenseRecord[]>;
const braki = { readRecentExpenses: async (firma: string) => historia[firma] ?? [], readGlobalKill: async () => false };
const brakujacyDokument = () => {
  historia[FIRMA] = ['2026-08', '2026-09', '2026-10'].map((miesiac) => ({
    id: `koszt-${miesiac}`, sellerName: 'Prąd Testowy', issueDate: `${miesiac}-05`, grossAmount: 180.5, currency: 'PLN',
  }));
  return runMissingDocsSweep([FIRMA], new Date(), db.client, braki);
};

const przelew = (nr: number, tenantId: string = FIRMA) =>
  zapytajKlienta(tenantId, [{ rodzaj: 'payment.unknown', operacjaId: `op-${nr}`, kwotaGr: 230_000, waluta: 'PLN', odbiorca: 'Jan Testowy', data: '2026-10-31' }]);

/** Prawdziwy przebieg z prawdziwym krokiem pytań; reguły nie mają dziś nic do zrobienia. */
function przebieg(kiedy: Date, zmiany: Partial<FloTickSources> = {}): Promise<FloTickResult> {
  vi.setSystemTime(kiedy);
  return runFloTick(undefined, kiedy, db.client, {
    listTenantIds: async () => FIRMY,
    readGlobalKill: async () => false,
    paymentConfirm: { readOverdueInvoices: async () => [], readInvoiceState: async () => ({ facts: {}, context: {} }), readGlobalKill: async () => false },
    expenseMissing: braki,
    invoiceMissing: { readIssuedInvoices: async () => [], readGlobalKill: async () => false },
    onboarding: { readAccount: async () => null, readGlobalKill: async () => false },
    pytajOAuta: async () => ({ asked: 0, closed: 0, failed: 0 }),
    powiadomOPytaniach: productionTickSources().powiadomOPytaniach,
    ...zmiany,
  });
}

describe('poranny wpis o pytaniach, które powstały po cichu', () => {
  it.each([
    ['sprawdzenie kosztu', () => sprawdzenieKosztu(), 'expense.review'],
    ['stały opis', stalyOpis, 'expense.rule'],
    ['brakujący dokument', brakujacyDokument, 'expense.missing'],
  ])('%s: wieczorem bez wpisu, rano jeden', async (_opis, zapytaj, rodzaj) => {
    await zapytaj();
    expect(db.tables.flo_proposals.map((k) => [k.kind, k.status])).toEqual([[rodzaj, 'open']]);
    expect(wpisy()).toEqual([]);
    expect((await przebieg(RANO)).pytania).toEqual({ firmy: 1, nieudane: 0 });
    expect(wpisy()).toEqual([[FIRMA, '2026-11-20', tytul(1)]]);
  });

  it('wszystkie trzy: jeden wpis z liczbą 3; drugi przebieg i następny dzień nic nie dodają', async () => {
    await sprawdzenieKosztu();
    await stalyOpis();
    await brakujacyDokument();
    const oczekiwane = [[FIRMA, '2026-11-20', tytul(3)]];
    await przebieg(RANO);
    expect(wpisy()).toEqual(oczekiwane);
    expect((await przebieg(new Date(RANO.getTime() + 60_000))).pytania).toEqual({ firmy: 0, nieudane: 0 });
    expect((await przebieg(NASTEPNE_RANO)).pytania).toEqual({ firmy: 0, nieudane: 0 });
    expect(wpisy()).toEqual(oczekiwane);
  });

  it('20 paragonów, w tym 17 bez uwag: jeden wpis z liczbą 3, a karta powstaje do każdego (Z-162)', async () => {
    // Od 40,00 do 200,00 zł, co 10 zł.
    for (let zl = 40; zl <= 200; zl += 10) await sprawdzenieKosztu(FIRMA, 'ocr_photo', { znany: true, confidence: 0.95, netAmount: zl, vatAmount: 0, grossAmount: zl });
    expect(db.tables.flo_proposals).toHaveLength(17);
    expect((await przebieg(RANO)).pytania).toEqual({ firmy: 0, nieudane: 0 });
    expect(wpisy()).toEqual([]);

    await sprawdzenieKosztu(FIRMA, 'ocr_photo', { znany: true });
    await sprawdzenieKosztu(FIRMA, 'ocr_photo', { confidence: 0.95, netAmount: 1200, vatAmount: 0, grossAmount: 1200 });
    await sprawdzenieKosztu(FIRMA, 'ocr_photo', { znany: true, confidence: 0.95, grossAmount: 150 });
    await przebieg(NASTEPNE_RANO);
    expect(db.tables.flo_proposals).toHaveLength(20);
    expect(wpisy()).toEqual([[FIRMA, '2026-11-21', tytul(3)]]);
  });

  it('nowe pytanie obok dwóch starych: następnego dnia wpis z liczbą 3', async () => {
    await sprawdzenieKosztu();
    await stalyOpis();
    await przebieg(RANO);
    vi.setSystemTime(NASTEPNY_WIECZOR);
    await sprawdzenieKosztu();
    await przebieg(NASTEPNE_RANO);
    expect(wpisy()).toEqual([
      [FIRMA, '2026-11-20', tytul(2)],
      [FIRMA, '2026-11-21', tytul(3)],
    ]);
  });

  it('przelew powiadamia od razu i rano się nie powtarza, a pytanie dołożone po nim już tak', async () => {
    await przelew(1);
    const wieczorny = [FIRMA, '2026-11-19', tytul(1)];
    expect(wpisy()).toEqual([wieczorny]);
    await przebieg(RANO);
    expect(wpisy()).toEqual([wieczorny]);

    vi.setSystemTime(new Date('2026-11-20T12:00:00.000Z'));
    await sprawdzenieKosztu();
    await przebieg(NASTEPNE_RANO);
    expect(wpisy()).toEqual([wieczorny, [FIRMA, '2026-11-21', tytul(2)]]);
  });

  it('drugi przelew tego samego dnia, bez własnego wpisu, trafia do porannego', async () => {
    await przelew(1);
    vi.setSystemTime(new Date(WIECZOR.getTime() + 3_600_000));
    await przelew(2);
    expect(wpisy()).toHaveLength(1);
    await przebieg(RANO);
    expect(wpisy().at(-1)).toEqual([FIRMA, '2026-11-20', tytul(2)]);
  });

  it('wpis o kwotach z tego samego dnia, późniejszy niż pytanie, porannego wpisu o pytaniach nie wycisza (Z-164)', async () => {
    await sprawdzenieKosztu();
    vi.setSystemTime(new Date(WIECZOR.getTime() + 3_600_000));
    expect(await powiadomOKwotach(FIRMA, '2026-10', 1)).toEqual({ status: 'zapisane', nowe: 1 });
    expect(tabela('app_notifications').map((w) => w.kind)).toEqual(['biuro_kwoty']);
    expect((await przebieg(RANO)).pytania).toEqual({ firmy: 1, nieudane: 0 });
    expect(tabela('app_notifications').map((w) => w.kind)).toEqual(['biuro_kwoty', 'biuro_pytania']);
    expect(wpisy().at(-1)).toEqual([FIRMA, '2026-11-20', tytul(1)]);
  });

  it('brakujący dokument, który postawił sam poranny przebieg, jest już w tym samym wpisie', async () => {
    await brakujacyDokument();
    db.tables.flo_proposals.length = 0;
    await przebieg(RANO);
    expect(wpisy()).toEqual([[FIRMA, '2026-11-20', tytul(1)]]);
  });

  it('zgoda, której wykonanie się nie udało, liczy się jak otwarte pytanie, także gdy jest jedyną kartą (Z-124)', async () => {
    await sprawdzenieKosztu();
    await sprawdzenieKosztu(DRUGA);
    await stalyOpis();
    // Proces padł w trakcie wykonania. Kartę do ponownej zgody oddaje prawdziwy `flo.tick`, a sam jej nie wykonuje.
    const chwila = WIECZOR.toISOString();
    const przerwane = db.tables.flo_proposals.filter((k) => k.kind === 'expense.review');
    for (const k of przerwane) {
      Object.assign(k, { status: 'executing', approved_at: chwila });
      db.tables.flo_approvals.push({
        id: uuid(++licznik), tenant_id: k.tenant_id, proposal_id: k.id, user_id: 'klient', created_at: chwila, consumed_at: chwila, expires_at: chwila, snapshot: { input: { value: 'zgadza_sie' } },
      });
    }
    await przebieg(RANO);
    expect(przerwane.map((k) => [k.status, k.executed_at ?? null])).toEqual([['approved', null], ['approved', null]]);
    expect(db.tables.expenses.some((k) => k.is_reviewed === true)).toBe(false);
    expect(wpisy()).toEqual([[FIRMA, '2026-11-20', tytul(2)], [DRUGA, '2026-11-20', tytul(1)]]);
  });

  it('dwa przebiegi naraz dają jeden wpis', async () => {
    await sprawdzenieKosztu();
    await Promise.all([przebieg(RANO), przebieg(RANO)]);
    expect(wpisy()).toHaveLength(1);
  });
});

describe('kto wpisu nie dostaje', () => {
  it('firma bez biura, karta po terminie, koszt z KSeF i firma spoza listy aktywnych', async () => {
    await sprawdzenieKosztu(BEZ_BIURA);
    await sprawdzenieKosztu(FIRMA, 'ksef_inbox');
    await stalyOpis();
    db.tables.flo_proposals.at(-1)!.expires_at = new Date(RANO.getTime() - 1).toISOString();
    await sprawdzenieKosztu(DRUGA);
    // Kontrola: ta sama baza z drugą firmą na liście daje wpis tylko jej.
    await przebieg(RANO, { listTenantIds: async () => [FIRMA, BEZ_BIURA] });
    expect(wpisy()).toEqual([]);
    await przebieg(RANO);
    expect(wpisy()).toEqual([[DRUGA, '2026-11-20', tytul(1)]]);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it.each([
    ['biura wyłączone', { biuroEnabled: false }],
    // Aplikacja nie pokazuje wtedy listy, więc wpis prowadziłby donikąd.
    ['pytania w aplikacji wyłączone', { pytaniaKlientaEnabled: false }],
    ['agent zatrzymany', { killFloAgent: true }],
  ])('%s: bez wpisu i bez czytania kart; po zmianie flagi wpis przychodzi', async (_opis, flagi) => {
    await sprawdzenieKosztu();
    const dobre = m.flagi;
    m.flagi = { ...dobre, ...flagi };
    expect((await przebieg(RANO)).pytania).toEqual({ firmy: 0, nieudane: 0 });
    expect(wpisy()).toEqual([]);
    expect(odczyty.some((o) => o.tabela === 'biuro_klienci')).toBe(false);
    m.flagi = dobre;
    await przebieg(NASTEPNE_RANO);
    expect(wpisy()).toHaveLength(1);
  });

  it('firma bez otwartych kart nie ma ani jednego własnego zapytania', async () => {
    await sprawdzenieKosztu();
    odczyty = [];
    await productionTickSources().powiadomOPytaniach(FIRMY, RANO);
    expect(wpisy(FIRMA)).toHaveLength(1);
    // Zapytanie wspólne ma listę firm, własne ma jedną firmę.
    expect([...new Set(odczyty.map((o) => o.firma).filter((f) => typeof f === 'string'))]).toEqual([FIRMA]);
  });
});

describe('awarie', () => {
  it('nieudany odczyt jednej firmy: wpis drugiej, wynik reguł i błąd w Sentry; następnego dnia wpis się nadrabia', async () => {
    await sprawdzenieKosztu(FIRMA);
    await sprawdzenieKosztu(DRUGA);
    await brakujacyDokument();
    db.tables.flo_proposals.pop();
    awaria = { biuroFirmy: FIRMA };
    const wynik = await przebieg(RANO);
    expect(wynik.pytania).toEqual({ firmy: 1, nieudane: 1 });
    // Kartę o brakującym dokumencie postawiła poranna reguła.
    expect(ruleRun(wynik, 'expense.missing')).toMatchObject({ asked: 1, failed: 0 });
    expect(wpisy().map(([firma]) => firma)).toEqual([DRUGA]);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    expect(sentry.captureException.mock.calls[0]![1]).toMatchObject({ extra: { tenantId: FIRMA } });

    awaria = {};
    await przebieg(NASTEPNE_RANO);
    expect(wpisy().map(([firma, dzien]) => [firma, dzien])).toEqual([[DRUGA, '2026-11-20'], [FIRMA, '2026-11-21']]);
  });

  it('nieudany odczyt ostatniego wpisu to brak wpisu i zgłoszony błąd, nie powtórka', async () => {
    await sprawdzenieKosztu();
    await przebieg(RANO);
    awaria = { tabela: 'app_notifications' };
    expect((await przebieg(NASTEPNE_RANO)).pytania).toEqual({ firmy: 0, nieudane: 1 });
    expect(wpisy()).toHaveLength(1);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['listy firm z biurem', () => { awaria = { tabela: 'biuro_klienci' }; }],
    ['flagi biur', () => { m.flagi.biuroEnabled = new Error('baza nie odpowiada'); }],
  ])('nieudany odczyt %s: przebieg kończy się wynikiem reguł, błąd jest w Sentry i w logu', async (_opis, zepsuj) => {
    await brakujacyDokument();
    db.tables.flo_proposals.pop();
    zepsuj();
    const wynik = await przebieg(RANO);
    expect(wynik.pytania).toBeNull();
    expect(ruleRun(wynik, 'expense.missing')).toMatchObject({ asked: 1, failed: 0 });
    expect(wpisy()).toEqual([]);
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
  });
});
