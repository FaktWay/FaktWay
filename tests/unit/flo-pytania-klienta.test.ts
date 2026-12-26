import { readdirSync, readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Pytania z wyborem odpowiedzi (Z-020), na atrapie bazy; na prawdziwej:
 * `tests/rls-flo-pytania-klienta.test.ts`.
 */

const m = vi.hoisted(() => ({
  client: null as unknown,
  kill: false,
  dziennik: [] as { action: string; metadata: Record<string, unknown> }[],
}));

vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/supabase/auth-context', () => ({
  requireUserAndActiveOrg: async () => ({ tenantId: 'ten-1', user: { id: 'user-1' }, role: 'owner' }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/flo/db-types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/flo/db-types')>()),
  floDb: () => m.client,
}));
vi.mock('@/lib/audit/log-system', () => ({
  logAuditSystem: async (wpis: (typeof m.dziennik)[number]) => void m.dziennik.push(wpis),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async () => m.kill,
  getGlobalFlagForExecution: async () => m.kill,
}));

import { approveFloProposal } from '@/lib/flo/approve-proposal';
import { ANSWER_NOT_SAVED_MESSAGE } from '@/lib/flo/execute';
import { buildExpenseReviewProposal, type ExpenseIssue, type OcrFacts, type SellerHistory } from '@/lib/flo/functions/expense-review';
import {
  brakOdpowiedzi,
  czyPytanieDoKlienta,
  NIE_WIEM,
  RODZAJE_PYTAN_DO_KLIENTA,
  zapytajKlienta,
  type KosztPytania,
  type Pytanie,
} from '@/lib/flo/functions/pytanie-klienta';
import { listOpen, maWyborOdpowiedzi, RODZAJE_Z_WYBOREM, toProposalView } from '@/lib/flo/proposals';
import { runFloTick, type FloTickSources } from '@/lib/flo/tick';
import type { FloApproveInput } from '@/types/flo';

import { createFakeDb } from './flo-fake-db';

const TENANT = 'ten-1';
const NOW = new Date('2026-11-20T10:00:00.000Z');
const PRZELEW: Pytanie = {
  rodzaj: 'payment.unknown', operacjaId: 'op-1', kwotaGr: 230_000, waluta: 'PLN', odbiorca: 'Jan Testowy', data: '2026-10-31',
};
const AUTO: Pytanie = { rodzaj: 'expense.vehicle', expenseId: 'exp-1', pojazdy: ['Skoda WA 12345', 'Bus WB 54321'] };

let db: ReturnType<typeof createFakeDb>;
const karty = () => db.tables.flo_proposals;
const odpowiedz = (karta: { id: string; approvalVersion?: string }, input?: FloApproveInput) =>
  approveFloProposal({ tenantId: TENANT, userId: 'user-1', role: 'owner' }, karta.id, karta.approvalVersion!, input);

/** Inna odpowiedź zamyka kartę o tym statusie, zanim kod sięgnie do tabeli. */
function zamknijPrzy(tabela: string, status: string) {
  const { client } = db;
  const from = (nazwa: 'flo_approvals') => {
    if (nazwa === tabela && karty()[0]!.status === status) karty()[0]!.status = 'done';
    return client.from(nazwa);
  };
  m.client = { ...(client as object), from };
}

async function zadaj(pytanie: Pytanie) {
  expect(await zapytajKlienta(TENANT, [pytanie])).toEqual([{ status: 'created', id: expect.any(String) }]);
  const otwarte = await listOpen(TENANT);
  expect(otwarte).toHaveLength(1);
  return otwarte[0]!;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  m.kill = false;
  m.dziennik = [];
  db = createFakeDb({
    flo_kind_flags: ['payment.unknown', 'expense.vehicle'].map((kind) => ({ tenant_id: TENANT, kind, enabled: true, reason: 'test' })),
    expenses: [
      {
        id: 'exp-1', tenant_id: TENANT, source: 'manual', ksef_invoice_id: null, seller_name: 'Stacja Testowa', gross_amount: 284.6,
        issue_date: '2026-11-12', kpir_column: 'col_13', is_reviewed: false, is_deductible: true, ocr_extracted_data: null,
      },
      { id: 'exp-obcy', tenant_id: 'ten-2', seller_name: 'Obca Stacja', gross_amount: 10, issue_date: '2026-11-12' },
    ],
  });
  m.client = db.client;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('najwyżej 5 otwartych pytań o przelew i auto w firmie (Z-135)', () => {
  const przelewy = (ile: number) => Array.from({ length: ile }, (_, i): Pytanie => ({ ...PRZELEW, operacjaId: `op-${i + 1}` }) as Pytanie);

  it('szóste nie powstaje; otwarte odświeża się dalej, a odpowiedź zwalnia miejsce', async () => {
    expect((await zapytajKlienta(TENANT, [AUTO, ...przelewy(6)])).map((w) => w.status)).toEqual([...Array(5).fill('created'), 'limit', 'limit']);
    expect(karty()).toHaveLength(5);
    expect((await zapytajKlienta(TENANT, przelewy(6))).map((w) => w.status)).toEqual([...Array(4).fill('updated'), 'limit', 'limit']);

    const [karta] = await listOpen(TENANT);
    expect(await odpowiedz(karta!, { value: NIE_WIEM.id })).toEqual({ ok: true });
    expect((await zapytajKlienta(TENANT, [przelewy(6)[5]!]))[0]!.status).toBe('created');
  });

  it('odpowiedź w trakcie zapisu dalej zajmuje miejsce, bo przerwany zapis otworzy pytanie ponownie', async () => {
    await zapytajKlienta(TENANT, przelewy(5));
    for (const status of ['approved', 'executing']) {
      karty()[0]!.status = status;
      expect((await zapytajKlienta(TENANT, [przelewy(6)[5]!]))[0]!.status).toBe('limit');
    }
  });

  it('każdy, kto pyta o przelew albo auto, jest na tej liście, bo musi powiedzieć o wyniku `limit`', () => {
    const pliki = ['app', 'lib', 'scripts', 'components'].flatMap((katalog) =>
      readdirSync(katalog, { recursive: true, encoding: 'utf8' }).map((plik) => `${katalog}/${plik}`),
    );
    const wolajacy = pliki.filter((p) => /\.(ts|tsx|mjs)$/.test(p) && readFileSync(p, 'utf8').includes('zapytajKlienta('));
    expect(wolajacy.sort()).toEqual([
      // „Bank” mówi, ile przelewów zostało, a po odpowiedzi ten sam plik pokazuje je jeszcze raz (`wyciag-bez-dokumentu.test.ts`).
      'app/actions/bank-statement.ts',
      // Każdy wynik inny niż `created` i `updated` kończy skrypt i reset błędem.
      'lib/demo/biuro/pytania.ts',
      // Poranna reguła o autach: przy `limit` przestaje pytać i wraca następnego dnia (`flo-pytania-o-auto.test.ts`).
      'lib/flo/functions/expense-vehicle-producer.ts',
      'lib/flo/functions/pytanie-klienta.ts',
    ]);
  });

  it('pytania po terminie, innego rodzaju i innej firmy nie zajmują miejsca', async () => {
    const obce = { status: 'open', payload: {}, expires_at: '2026-12-20T10:00:00.000Z', tenant_id: TENANT, kind: 'payment.unknown' };
    for (let i = 0; i < 5; i++) {
      karty().push(
        { ...obce, id: `t-${i}`, topic_key: `t-${i}`, expires_at: NOW.toISOString() },
        { ...obce, id: `r-${i}`, topic_key: `r-${i}`, kind: 'expense.rule' },
        { ...obce, id: `f-${i}`, topic_key: `f-${i}`, tenant_id: 'ten-2' },
      );
    }
    expect((await zapytajKlienta(TENANT, [PRZELEW]))[0]!.status).toBe('created');
  });

  it('błąd bazy w środku: wyjątek mówi, co już powstało, a ponowienie dokłada resztę bez drugiej karty', async () => {
    const { client } = db;
    m.client = { ...(client as object), from: (nazwa: 'flo_proposals') => {
      if (nazwa === 'flo_proposals' && karty().length === 2) throw new Error('zerwane połączenie');
      return client.from(nazwa);
    } };
    // Druga karta już jest w bazie, ale jej wyniku nie potwierdziliśmy.
    await expect(zapytajKlienta(TENANT, przelewy(3))).rejects.toMatchObject({ name: 'PytaniaPrzerwane', message: 'zerwane połączenie', wyniki: [{ status: 'created' }] });
    m.client = client;
    expect((await zapytajKlienta(TENANT, przelewy(3))).map((w) => w.status)).toEqual(['updated', 'updated', 'created']);
    expect(karty()).toHaveLength(3);
  });

  it('adres doklejony przez bank nie trafia do karty', async () => {
    await zapytajKlienta(TENANT, [{ ...PRZELEW, odbiorca: 'JAN TESTOWY UL. POLNA 3 00-950 WARSZAWA' } as Pytanie]);
    expect(karty()[0]!.payload).toMatchObject({ kontrahent: 'JAN TESTOWY' });
    expect(JSON.stringify(karty())).not.toMatch(/POLNA|00-950|WARSZAWA/);
  });
});

describe('pytanie od utworzenia do odpowiedzi', () => {
  it.each([
    ['payment.unknown', PRZELEW, 'prywatne', 'Prywatne', 'inne'],
    ['expense.vehicle', AUTO, 'pojazd_2', 'Bus WB 54321', 'pojazd_1'],
    ['payment.unknown', PRZELEW, NIE_WIEM.id, NIE_WIEM.label, 'inne'],
  ] as const)('%s: utworzenie, lista, odpowiedź „%s”, zamknięcie; druga odpowiedź odrzucona', async (kind, pytanie, id, label, inna) => {
    const karta = await zadaj(pytanie);
    expect(karta.kind).toBe(kind);
    const kosztyPrzed = structuredClone(db.tables.expenses);

    expect(await odpowiedz(karta, { value: id })).toEqual({ ok: true });
    expect(karty()[0]).toMatchObject({ status: 'done', approved_by: 'user-1' });
    expect(await listOpen(TENANT)).toEqual([]);
    expect(m.dziennik).toHaveLength(1);
    expect(m.dziennik[0]).toMatchObject({
      action: 'flo.proposal.executed',
      // Po `approvalId` poznaje się zgodę, która naprawdę zamknęła pytanie (Z-034).
      metadata: { odpowiedz: id, odpowiedzEtykieta: label, kind, approvalId: db.tables.flo_approvals[0]!.id },
    });
    expect(db.tables.expenses).toEqual(kosztyPrzed);
    expect(db.tables.categorization_rules).toEqual([]);

    const zgody = structuredClone(db.tables.flo_approvals);
    expect(zgody).toMatchObject([{ consumed_at: expect.any(String), snapshot: { input: { value: id } } }]);
    for (const value of [inna, id]) {
      expect(await odpowiedz(karta, { value })).toMatchObject({ ok: false, reason: 'blocked' });
    }
    expect(db.tables.flo_approvals).toEqual(zgody);
    expect(m.dziennik).toHaveLength(1);
  });

  describe.each([['przelew', PRZELEW], ['auto', AUTO]])('pytanie (%s) czeka na klienta 30 dni', (_opis, pytanie) => {
    const termin = NOW.getTime() + 30 * 86_400_000;

    it('odpowiedź w ostatniej chwili przechodzi', async () => {
      const karta = await zadaj(pytanie);
      expect(karty()[0]!.expires_at).toBe(new Date(termin).toISOString());
      vi.setSystemTime(termin - 1);
      expect(await odpowiedz(karta, { value: NIE_WIEM.id })).toEqual({ ok: true });
    });

    it('odpowiedź po terminie jest odrzucona i nic nie zapisuje', async () => {
      const karta = await zadaj(pytanie);
      vi.setSystemTime(termin);
      expect(await odpowiedz(karta, { value: NIE_WIEM.id })).toMatchObject({ ok: false, reason: 'expired' });
      expect(m.dziennik.filter((w) => w.action === 'flo.proposal.executed')).toEqual([]);
    });
  });

  it('dwie różne odpowiedzi naraz: przyjęta najwyżej jedna i tylko ona mówi „ok”', async () => {
    const karta = await zadaj(PRZELEW);
    const wyniki = await Promise.all(['prywatne', 'inne'].map((value) => odpowiedz(karta, { value })));
    const wykonane = m.dziennik.filter((w) => w.action === 'flo.proposal.executed');
    expect(wyniki.filter((w) => w.ok)).toHaveLength(wykonane.length);
    expect(wykonane.length).toBeLessThanOrEqual(1);
    if (wykonane.length === 0) expect(karty()[0]!.status).toBe('open');
  });

  it.each(['open', 'executing'])('spóźniona odpowiedź nie dostaje „ok”: inna zamknęła kartę, gdy ta widziała ją jako %s', async (status) => {
    const karta = await zadaj(PRZELEW);
    zamknijPrzy('flo_approvals', status);
    expect(await odpowiedz(karta, { value: 'inne' })).toMatchObject({ ok: false, reason: 'blocked' });
    // Biuro czyta odpowiedź z wpisu „executed”, więc przegrana nie może go zostawić.
    expect(m.dziennik.map((w) => w.action)).toEqual(status === 'open' ? [] : ['flo.proposal.failed']);
  });

  it.each([
    ['spoza listy', { value: 'pojazd_1' }],
    ['etykieta zamiast id', { value: 'Prywatne' }],
    ['pusta', { value: '' }],
    ['bez wartości', {}],
    ['bez danych', undefined],
  ])('odpowiedź %s: odrzucona, karta zostaje otwarta i nic się nie zapisuje', async (_opis, input) => {
    const karta = await zadaj(PRZELEW);
    const przed = structuredClone(db.tables);
    expect(await odpowiedz(karta, input)).toMatchObject({ ok: false, reason: 'blocked' });
    expect(db.tables).toEqual(przed);
    expect(m.dziennik).toEqual([]);
    expect(karty()[0]!.status).toBe('open');
  });

  it('opisanie kosztu nie zabiera pytania o auto, a zmiana kwoty i usunięcie kosztu tak', async () => {
    const karta = await zadaj(AUTO);
    const koszt = db.tables.expenses[0]!;
    Object.assign(koszt, { is_reviewed: true, kpir_column: 'col_10', is_deductible: false });
    expect(await odpowiedz(karta, { value: 'pojazd_1' })).toEqual({ ok: true });

    Object.assign(karty()[0]!, { status: 'open' });
    koszt.gross_amount = 300;
    expect(await odpowiedz(karta, { value: 'pojazd_1' })).toEqual({
      ok: false, reason: 'stale', message: 'Kwota tego kosztu zmieniła się, więc pytanie jest nieaktualne.',
    });
    Object.assign(karty()[0]!, { status: 'open' });
    db.tables.expenses.splice(0, 1);
    expect(await odpowiedz(karta, { value: 'pojazd_1' })).toEqual({
      ok: false, reason: 'stale', message: 'Tego kosztu już nie ma, więc odpowiedź nie jest potrzebna.',
    });
  });
});

describe('pytanie, którego zapis odpowiedzi przerwano, i karta nie do odpowiedzi', () => {
  it('po przerwaniu wraca na listę i przyjmuje nową odpowiedź', async () => {
    const karta = await zadaj(PRZELEW);
    await odpowiedz(karta, { value: 'prywatne' });
    // Zgoda zużyta, karta niezamknięta: tak wygląda proces, który padł w środku.
    Object.assign(karty()[0]!, { status: 'executing', executed_at: null, approved_at: '2026-11-20T09:00:00.000Z' });
    expect(await odpowiedz(karta, { value: 'inne' })).toMatchObject({ ok: false, message: expect.stringContaining('Odśwież') });
    expect(await zapytajKlienta(TENANT, [PRZELEW])).toEqual([{ status: 'in_progress', id: karta.id }]);
    expect(karty()).toHaveLength(1);

    const puste = { listTenantIds: async () => [], pytajOAuta: async () => ({ asked: 0, closed: 0, failed: 0 }), powiadomOPytaniach: async () => ({ firmy: 0, nieudane: 0 }) } as unknown as FloTickSources;
    await runFloTick(undefined, NOW, db.client, puste);
    expect(karty()[0]).toMatchObject({ status: 'open', approved_at: null, approved_by: null });
    const [wrocila] = await listOpen(TENANT);
    expect(czyPytanieDoKlienta(karty()[0] as never, null, NOW)).toBe(true);
    expect(await odpowiedz(wrocila!, { value: 'inne' })).toEqual({ ok: true });
    expect(karty()[0]!.status).toBe('done');
  });

  describe.each([['przelew', PRZELEW, 'prywatne'], ['auto', AUTO, 'pojazd_1']] as const)('baza oddaje błąd przy zamknięciu karty (%s, Z-052)', (_opis, pytanie, value) => {
    /** `inna`: kartę zdążyła zamknąć inna odpowiedź. `wszedl`: zapis się udał, zginęła tylko odpowiedź bazy. */
    function awaria(skutek: 'nic' | 'wszedl' | 'inna') {
      const zdrowa = db.client;
      m.client = {
        from: (tabela: 'flo_proposals') => zdrowa.from(tabela),
        rpc: async (fn: string, args: object) => {
          if (skutek === 'wszedl') await zdrowa.rpc(fn as never, args as never);
          if (skutek === 'inna') Object.assign(karty()[0]!, { status: 'done', executed_at: '2026-11-20T09:59:00.000Z' });
          return { data: null, error: { message: 'zerwane połączenie' } };
        },
      };
    }

    it('zapis nie wszedł: pytanie od razu otwarte, w dzienniku „failed”, druga próba przechodzi', async () => {
      const karta = await zadaj(pytanie);
      awaria('nic');
      expect(await odpowiedz(karta, { value })).toEqual({ ok: false, reason: 'blocked', message: ANSWER_NOT_SAVED_MESSAGE });
      expect(karty()[0]).toMatchObject({ status: 'open', approved_at: null, approved_by: null });
      expect(m.dziennik.map((w) => w.action)).toEqual(['flo.proposal.failed']);

      m.client = db.client;
      expect(await odpowiedz(karta, { value })).toEqual({ ok: true });
      expect(m.dziennik.map((w) => w.action)).toEqual(['flo.proposal.failed', 'flo.proposal.executed']);
    });

    it('zapis wszedł: karta zamknięta z tą odpowiedzią i „ok”', async () => {
      const karta = await zadaj(pytanie);
      awaria('wszedl');
      expect(await odpowiedz(karta, { value })).toEqual({ ok: true });
      expect(karty()[0]!.status).toBe('done');
      expect(m.dziennik).toMatchObject([{ action: 'flo.proposal.executed', metadata: { odpowiedz: value } }]);
    });

    it('zapis wszedł, a potem baza przestała odpowiadać: wpis „executed” zostaje dla biura', async () => {
      const karta = await zadaj(pytanie);
      const zdrowa = db.client;
      let padla = false;
      const blad = { data: null, error: { message: 'brak połączenia' } };
      const martwe = { update: () => martwe, eq: () => martwe, select: async () => blad };
      m.client = {
        from: (tabela: 'flo_proposals') => (padla ? martwe : zdrowa.from(tabela)),
        rpc: async (fn: string, args: object) => (await zdrowa.rpc(fn as never, args as never), (padla = true), blad),
      };
      await expect(odpowiedz(karta, { value })).rejects.toThrow('stan propozycji nie zapisany');
      expect(karty()[0]!.status).toBe('done');
      expect(m.dziennik).toMatchObject([{ action: 'flo.proposal.executed', metadata: { odpowiedz: value } }]);
    });

    it('kartę zamknęła inna odpowiedź: odmowa i brak wpisu „executed”', async () => {
      const karta = await zadaj(pytanie);
      awaria('inna');
      expect(await odpowiedz(karta, { value })).toMatchObject({ ok: false, reason: 'blocked' });
      expect(m.dziennik.map((w) => w.action)).toEqual(['flo.proposal.failed']);
    });
  });

  it.each(['dismissed', 'expired', 'blocked'])('karta %s: odmowa bez zapisu zgody', async (status) => {
    const karta = await zadaj(PRZELEW);
    karty()[0]!.status = status;
    expect(await odpowiedz(karta, { value: 'inne' })).toMatchObject({ ok: false, reason: 'expired' });
    expect(db.tables.flo_approvals).toEqual([]);
    expect(karty()[0]!.status).toBe(status);
  });

  it('karta po terminie: odmowa, nic nie wykonane', async () => {
    const karta = await zadaj(PRZELEW);
    vi.setSystemTime(new Date('2027-01-20T10:00:00.000Z'));
    expect(await odpowiedz(karta, { value: 'inne' })).toMatchObject({ ok: false, reason: 'expired' });
    expect(m.dziennik).toEqual([]);
  });

  it('odpowiedź z innej firmy: odmowa, karta zostaje otwarta', async () => {
    const karta = await zadaj(PRZELEW);
    const obcy = { tenantId: 'ten-2', userId: 'user-2', role: 'owner' } as const;
    expect(await approveFloProposal(obcy, karta.id, karta.approvalVersion!, { value: 'inne' })).toMatchObject({ ok: false, reason: 'expired' });
    expect(karty()[0]!.status).toBe('open');
    expect(db.tables.flo_approvals).toEqual([]);
  });
});

describe('zapytajKlienta', () => {
  it('odpowiedź przyszła między sprawdzeniem a zapisem: druga karta nie zostaje otwarta', async () => {
    const karta = await zadaj(PRZELEW);
    // Cisza jest czytana po sprawdzeniu odpowiedzi, a przed szukaniem żywej karty.
    zamknijPrzy('flo_decisions', 'open');
    expect(await zapytajKlienta(TENANT, [PRZELEW])).toEqual([{ status: 'answered', id: karta.id }]);
    expect(await listOpen(TENANT)).toEqual([]);
  });

  it('ta sama operacja dwa razy: jedna karta z miesiącem operacji', async () => {
    const [pierwszy] = await zapytajKlienta(TENANT, [PRZELEW]);
    const drugi = await zapytajKlienta(TENANT, [PRZELEW, PRZELEW]);
    expect(drugi).toEqual([{ status: 'updated', id: karty()[0]!.id }, { status: 'updated', id: karty()[0]!.id }]);
    expect(pierwszy).toMatchObject({ status: 'created' });
    expect(karty()).toHaveLength(1);
    // Miesiąc operacji (październik), nie miesiąc pytania (listopad).
    expect(karty()[0]).toMatchObject({ topic_key: 'payment.unknown:op-1', payload: { operacjaId: 'op-1', month: '2026-10' } });
  });

  it('ten sam koszt dwa razy: jedna karta, inny temat dostaje własną', async () => {
    await zapytajKlienta(TENANT, [AUTO, AUTO, PRZELEW]);
    expect(karty().map((k) => k.topic_key)).toEqual(['expense.vehicle:exp-1', 'payment.unknown:op-1']);
  });

  it('pytanie z odpowiedzią nie wraca przy następnym wywołaniu', async () => {
    const karta = await zadaj(PRZELEW);
    await odpowiedz(karta, { value: 'inne' });
    expect(await zapytajKlienta(TENANT, [PRZELEW])).toEqual([{ status: 'answered', id: karta.id }]);
    expect(karty()).toHaveLength(1);
  });

  it('koszt, którego nie ma, i koszt innej firmy: bez karty', async () => {
    const wynik = await zapytajKlienta(TENANT, ['brak', 'exp-obcy'].map((expenseId) => ({ ...AUTO, expenseId }) as Pytanie));
    expect(wynik).toEqual([{ status: 'no_expense' }, { status: 'no_expense' }]);
    expect(karty()).toEqual([]);
  });

  it.each<[string, Partial<Record<string, unknown>>, Pytanie]>([
    ['kwota zero', { kwotaGr: 0 }, PRZELEW],
    ['kwota z ułamkiem grosza', { kwotaGr: 10.5 }, PRZELEW],
    ['nieznana waluta', { waluta: 'euro' }, PRZELEW],
    ['data spoza kalendarza', { data: '2026-02-30' }, PRZELEW],
    ['data nie w RRRR-MM-DD', { data: '31.10.2026' }, PRZELEW],
    ['pusta operacja', { operacjaId: ' ' }, PRZELEW],
    ['bez pojazdów', { pojazdy: [] }, AUTO],
    ['sześć pojazdów', { pojazdy: ['a', 'b', 'c', 'd', 'e', 'f'] }, AUTO],
    ['pusta nazwa pojazdu', { pojazdy: ['Skoda', ' '] }, AUTO],
    ['dwa razy ten sam pojazd', { pojazdy: ['Skoda', 'Skoda '] }, AUTO],
  ])('%s: błąd, zanim powstanie którakolwiek karta', async (_opis, zmiana, wzor) => {
    await expect(zapytajKlienta(TENANT, [PRZELEW, { ...wzor, ...zmiana } as Pytanie])).rejects.toThrow();
    expect(karty()).toEqual([]);
  });

  it('wyłączony rodzaj i brak wpisu firmy: karta nie powstaje', async () => {
    db.tables.flo_kind_flags.splice(0, 1);
    db.tables.flo_kind_flags[0]!.enabled = false;
    expect(await zapytajKlienta(TENANT, [PRZELEW, AUTO])).toEqual([{ status: 'disabled' }, { status: 'disabled' }]);
    expect(karty()).toEqual([]);
  });
});

describe('widok karty', () => {
  it('payment.unknown: kwota, odbiorca, data i odpowiedzi', async () => {
    const karta = await zadaj(PRZELEW);
    expect(karta.title).toBe('Przelew 2 300,00 zł. Co to było?');
    expect(karta.body).toBe('Odbiorca: Jan Testowy. Data przelewu: 31.10.2026.');
    expect(karta.odpowiedzi).toEqual([
      { id: 'podwykonawca', label: 'Podwykonawca, mam rachunek' },
      { id: 'prywatne', label: 'Prywatne' },
      { id: 'inne', label: 'Inne' },
      { id: 'nie_wiem', label: 'Nie wiem, zapytaj biuro' },
    ]);
  });

  it('expense.vehicle: kwota, sprzedawca, data i auta', async () => {
    const karta = await zadaj(AUTO);
    expect(karta.title).toBe('Stacja Testowa, 284,60 zł. Do którego auta?');
    expect(karta.body).toBe('Data zakupu: 12.11.2026.');
    expect(karta.odpowiedzi).toEqual([
      { id: 'pojazd_1', label: 'Skoda WA 12345' },
      { id: 'pojazd_2', label: 'Bus WB 54321' },
      { id: 'nie_wiem', label: 'Nie wiem, zapytaj biuro' },
    ]);
  });

  it('przelew bez nazwy odbiorcy i w obcej walucie', async () => {
    const karta = await zadaj({ ...PRZELEW, odbiorca: ' ', waluta: 'EUR' } as Pytanie);
    expect(karta.title).toBe('Przelew 2 300,00 EUR. Co to było?');
    expect(karty()[0]!.payload).toMatchObject({ kontrahent: null, waluta: 'EUR', kwotaGr: 230_000 });
    expect(karta.body).toBe('Odbiorca: bez nazwy na wyciągu. Data przelewu: 31.10.2026.');
  });

  it.each([
    ['bez kursu to kwota dokumentu', { currency: 'EUR' }, 'EUR', 'EUR'],
    ['z kursem to już złote', { currency: 'EUR', fx: { mid: 4.25 } }, 'zł', 'PLN'],
  ])('koszt w walucie %s', async (_opis, odczyt, znak, waluta) => {
    db.tables.expenses[0]!.ocr_extracted_data = odczyt;
    expect((await zadaj(AUTO)).title).toBe(`Stacja Testowa, 284,60 ${znak}. Do którego auta?`);
    expect(karty()[0]!.payload).toMatchObject({ kwotaGr: 28_460, waluta });
  });

  const wiersz = (kind: string, payload: Record<string, unknown>) =>
    ({
      id: 'k', tenant_id: TENANT, kind, topic_key: `${kind}:1`, status: 'open', title: 'T', body: 'B', payload, evidence: [],
      fingerprint: 'f', priority: 50, expires_at: '2026-12-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z',
    }) as never;

  it('pozostałe rodzaje nie mają pola odpowiedzi', () => {
    const odpowiedzi = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
    for (const kind of ['expense.review', 'expense.rule', 'expense.missing', 'payment.confirm']) {
      expect(toProposalView(wiersz(kind, { odpowiedzi })), kind).not.toHaveProperty('odpowiedzi');
    }
  });

  it.each([
    ['jedna', [{ id: 'a', label: 'A' }]],
    ['siedem', Array.from({ length: 7 }, (_, i) => ({ id: `${i}`, label: `${i}` }))],
    ['powtórzone id', [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }]],
    ['bez etykiety', [{ id: 'a', label: 'A' }, { id: 'b' }]],
    ['nie lista', 'a,b'],
  ])('uszkodzona lista odpowiedzi (%s) to brak odpowiedzi', (_opis, odpowiedzi) => {
    expect(toProposalView(wiersz('payment.unknown', { odpowiedzi }))).not.toHaveProperty('odpowiedzi');
  });
});

describe('czyPytanieDoKlienta', () => {
  const karta = (kind: string, payload: Record<string, unknown> = {}, pola: Record<string, unknown> = {}) =>
    ({ kind, payload, status: 'open', expires_at: '2026-12-01T00:00:00.000Z', ...pola }) as Parameters<typeof czyPytanieDoKlienta>[0];
  const koszt = (pola: Partial<KosztPytania> = {}): KosztPytania => ({
    id: 'exp-1', source: 'manual', ksef_invoice_id: null, is_reviewed: false, polaczonaKopia: false, ...pola,
  });
  const przeglad = karta('expense.review', { expenseId: 'exp-1' });

  it.each<[string, Parameters<typeof czyPytanieDoKlienta>[0], KosztPytania | null, boolean]>([
    ['karta nieudanego zdjęcia', karta('expense.review', { failed: 1, ocrJobId: 'ocr-1' }), null, false],
    ['zbiorcza karta skrzynki KSeF', karta('expense.review', { count: 3 }), null, false],
    ['karta bez expenseId, choć wołający podał koszt', karta('expense.review'), koszt(), false],
    ['koszt ze skrzynki KSeF', przeglad, koszt({ source: 'ksef_inbox' }), false],
    ['koszt z numerem faktury KSeF', przeglad, koszt({ ksef_invoice_id: 'inv-1' }), false],
    ['koszt usunięty', przeglad, null, false],
    ['inny koszt niż na karcie', przeglad, koszt({ id: 'exp-2' }), false],
    ['połączona kopia', przeglad, koszt({ polaczonaKopia: true }), false],
    ['koszt ręczny', przeglad, koszt(), true],
    ['koszt ze zdjęcia', przeglad, koszt({ source: 'ocr_photo' }), true],
    ['kopia niepołączona', przeglad, koszt({ source: 'import', polaczonaKopia: false }), true],
    ['kopia rozłączona', przeglad, koszt({ source: 'ocr_photo', polaczonaKopia: false }), true],
    ['koszt opisany, karta jeszcze otwarta', przeglad, koszt({ is_reviewed: true }), true],
    ['expense.rule', karta('expense.rule'), null, true],
    ['expense.missing', karta('expense.missing'), null, true],
    ['payment.unknown', karta('payment.unknown'), null, true],
    ['expense.vehicle', karta('expense.vehicle', { expenseId: 'exp-1' }), koszt({ source: 'ksef_inbox' }), true],
    ['rodzaj, który nie jest pytaniem', karta('payment.confirm'), null, false],
    ['rodzaj nieznany', karta('cos.innego'), null, false],
  ])('%s', (_opis, k, e, wynik) => {
    expect(czyPytanieDoKlienta(k, e, NOW)).toBe(wynik);
  });

  /** Każda uwaga osobno: fakty, które dają tylko ją (Z-162). Typ pilnuje, żeby nowa uwaga nie weszła bez wpisu. */
  const UWAGI: Record<ExpenseIssue, { facts?: Partial<OcrFacts>; history?: SellerHistory }> = {
    eu_vehicle: { facts: { pojazdZUe: true } },
    missing_rate: { facts: { amountCurrency: 'EUR' } },
    low_confidence: { facts: { confidence: 0.69 } },
    missing_field: { facts: { issueDate: null } },
    unusual_date: { facts: { issueDate: '2062-11-19', readOn: '2026-11-20' } },
    arithmetic: { facts: { grossAmount: 150 } },
    magnitude: { history: { count: 5, medianGross: 20 } },
    unknown_seller: { facts: { netAmount: 1000, vatAmount: 230, grossAmount: 1230 }, history: { count: 0, medianGross: 0 } },
    sensitive_category: { facts: { categoryLabel: 'Artykuły spożywcze' } },
  };
  const zeZdjecia = ({ facts, history = { count: 5, medianGross: 120 } }: (typeof UWAGI)[ExpenseIssue] = {}) => {
    const { kind, payload } = buildExpenseReviewProposal({
      tenantId: TENANT, expenseId: 'exp-1', history, applied: { kpirColumn: 'col_13', categoryLabel: 'Paliwo' },
      facts: { sellerName: 'Stacja Testowa', sellerNip: null, netAmount: 100, vatAmount: 23, grossAmount: 123, issueDate: '2026-11-19', confidence: 0.95, categoryLabel: 'Paliwo', ...facts },
    });
    return karta(kind, payload);
  };

  it.each(Object.entries(UWAGI))('uwaga %s daje pytanie', (uwaga, przypadek) => {
    const k = zeZdjecia(przypadek);
    expect(k.payload.issues).toEqual([uwaga]);
    expect(czyPytanieDoKlienta(k, koszt({ source: 'ocr_photo' }), NOW)).toBe(true);
  });

  it('czytelne zdjęcie bez uwag nie jest pytaniem, także po przerwanej zgodzie', () => {
    const k = zeZdjecia();
    expect(k.payload.issues).toEqual([]);
    expect(czyPytanieDoKlienta(k, koszt({ source: 'ocr_photo' }), NOW)).toBe(false);
    const chwila = '2026-11-20T09:00:00.000Z';
    expect(czyPytanieDoKlienta({ ...k, status: 'approved', approved_at: chwila }, koszt(), NOW, [{ consumed_at: chwila, snapshot: { input: { value: 'zgadza_sie' } } }])).toBe(false);
  });

  it.each([[undefined], [null], [''], [{}], [['cos_nowego']]])('karta z polem issues = %j jest pytaniem jak dotąd', (issues) => {
    expect(czyPytanieDoKlienta(karta('expense.review', { expenseId: 'exp-1', issues }), koszt(), NOW)).toBe(true);
  });

  it.each(RODZAJE_PYTAN_DO_KLIENTA)('%s: zamknięta i po terminie to nie pytanie, a po nieudanym wykonaniu jest nim dalej', (kind) => {
    const pytanie = (pola: Record<string, unknown>) =>
      czyPytanieDoKlienta(karta(kind, { expenseId: 'exp-1' }, pola), koszt(), NOW);
    expect(pytanie({})).toBe(true);
    // Zgoda bez skutku wraca do `approved` (Z-124): to pytanie tylko wtedy, gdy klient ma odpowiedź, która ją domknie.
    const chwila = '2026-11-20T09:00:00.000Z';
    const przerwana = (value: string | null, pola: Record<string, unknown> = {}, opisany = false) =>
      czyPytanieDoKlienta(karta(kind, { expenseId: 'exp-1' }, { status: 'approved', approved_at: chwila, ...pola }), koszt({ is_reviewed: opisany }), NOW,
        value === null ? [] : [{ consumed_at: chwila, snapshot: { input: { value } } }]);
    const odpowiedz = { 'expense.review': 'zgadza_sie', 'expense.rule': 'zawsze_tak' }[kind as string];
    expect(przerwana(odpowiedz ?? 'inne')).toBe(odpowiedz !== undefined);
    expect(przerwana(null)).toBe(false);
    expect(przerwana(odpowiedz ?? 'inne', { expires_at: NOW.toISOString() })).toBe(false);
    if (kind === 'expense.review') expect(przerwana('zgadza_sie', {}, true)).toBe(false);
    for (const status of ['executing', 'done', 'dismissed', 'expired', 'blocked']) {
      expect(pytanie({ status }), status).toBe(false);
    }
    expect(pytanie({ expires_at: '2026-11-20T09:59:59.999Z' })).toBe(false);
    // Jak `expires_at > now()` w bazie: równa chwila to już po terminie.
    expect(pytanie({ expires_at: NOW.toISOString() })).toBe(false);
    expect(pytanie({ expires_at: 'nie data' })).toBe(false);
  });

  it('każdy rodzaj z wyborem odpowiedzi jest pytaniem do klienta: przelew i auto', () => {
    expect(RODZAJE_PYTAN_DO_KLIENTA.filter(maWyborOdpowiedzi)).toEqual(['payment.unknown', 'expense.vehicle']);
    expect([...RODZAJE_Z_WYBOREM].filter((r) => !(RODZAJE_PYTAN_DO_KLIENTA as readonly string[]).includes(r))).toEqual([]);
  });

  it('pięć rodzajów z 00244', () => {
    expect([...RODZAJE_PYTAN_DO_KLIENTA]).toEqual([
      'expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle',
    ]);
  });
});

it.each([
  ['questions_off', null, 'wylaczone'],
  ['questions_off', '2026-11-20T10:00:00Z', 'niezapisana'],
  ['auto_expired', null, 'termin'],
  ['stale', null, null],
] as const)('karta wygasła z powodem „%s” (odpowiadał: %s) to dla biura brak odpowiedzi „%s” (Z-152)', (dismissed_reason, approved_at, brak) => {
  expect(brakOdpowiedzi({ status: 'expired', expires_at: '2099-01-01T00:00:00Z', dismissed_reason, approved_at }, new Date('2026-12-01T10:00:00Z'))).toBe(brak);
});
