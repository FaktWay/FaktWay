import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * „Do którego auta?” z porannego przebiegu (Z-137): cały `runFloTick` z prawdziwą regułą,
 * prawdziwym `zapytajKlienta` i prawdziwą odpowiedzią. Atrapą jest baza i flagi globalne.
 */

type Wiersz = Record<string, unknown>;

const m = vi.hoisted(() => ({ client: null as unknown, flagi: {} as Record<string, boolean | Error> }));
const sentry = vi.hoisted(() => ({ captureException: vi.fn(), addBreadcrumb: vi.fn() }));

vi.mock('@sentry/nextjs', () => sentry);
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: async () => {} }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/flo/db-types', async (orig) => ({ ...(await orig<typeof import('@/lib/flo/db-types')>()), floDb: () => m.client }));
vi.mock('@/lib/feature-flags/global-flags', () => {
  const flaga = async (nazwa: string) => {
    const stan = m.flagi[nazwa] ?? false;
    if (stan instanceof Error) throw stan;
    return stan;
  };
  return { getGlobalFlag: flaga, getGlobalFlagForExecution: flaga };
});

import { miesiacProwadziBiuro } from '@/lib/biuro/widok-kwot';
import { approveFloProposal } from '@/lib/flo/approve-proposal';
import { dismissFloProposal } from '@/lib/flo/dismiss-proposal';
import { NIE_WIEM, zapytajKlienta } from '@/lib/flo/functions/pytanie-klienta';
import { listOpen } from '@/lib/flo/proposals';
import { productionTickSources, ruleRun, runFloTick, type FloTickResult } from '@/lib/flo/tick';

import { createFakeDb } from './flo-fake-db';

const [FIRMA, DRUGA] = ['ten-1', 'ten-2'] as const;
const AUTA = ['Bus dostawczy', 'Auto osobowe'];
/** 7:30 w Polsce, pora `cron.flo-tick`. */
const RANO = new Date('2026-12-01T06:30:00.000Z');
const dzienPozniej = (dni: number) => new Date(RANO.getTime() + dni * 86_400_000);

let db: ReturnType<typeof createFakeDb>;
let awaria: string | null;
const tabela = (nazwa: string) => (db.tables as unknown as Record<string, Wiersz[]>)[nazwa]!;
const pytania = (firma: string = FIRMA) => db.tables.flo_proposals.filter((k) => k.kind === 'expense.vehicle' && k.tenant_id === firma);
const oKoszty = () => pytania().map((k) => (k.payload as Wiersz).expenseId);

const koszt = (id: string, o: Wiersz = {}): Wiersz => ({
  id, tenant_id: FIRMA, source: 'manual', ksef_invoice_id: null, seller_name: 'Stacja Testowa', category_label: 'Paliwo',
  issue_date: '2026-11-12', gross_amount: 300, ocr_extracted_data: null, ...o,
});
/** Powiązanie z 15.10.2026: pierwszy miesiąc biura to wrzesień, jak w `miesiacProwadziBiuro`. */
const powiazanie = (o: Wiersz = {}): Wiersz => ({ id: 'pow-1', biuro_id: 'biuro-1', tenant_id: FIRMA, created_at: '2026-10-15T10:00:00Z', auta: AUTA, ...o });
const miesiac = (m: string, o: Wiersz): Wiersz => ({ id: `mies-${m}`, tenant_id: FIRMA, miesiac: `${m}-01`, zatwierdzono_o: null, kwoty_wyslano_o: null, dokumenty_komplet_o: null, ...o });

beforeEach(() => {
  vi.useFakeTimers({ now: RANO, toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  sentry.captureException.mockClear();
  m.flagi = { biuroEnabled: true, pytaniaKlientaEnabled: true };
  awaria = null;
  db = createFakeDb({
    flo_kind_flags: [FIRMA, DRUGA].flatMap((tenant_id) => ['expense.vehicle', 'payment.unknown'].map((kind) => ({ tenant_id, kind, enabled: true, reason: 'test' }))),
    expenses: [koszt('paliwo')],
  });
  Object.assign(db.tables, { app_notifications: [], biuro_klienci: [powiazanie()], biuro_miesiace: [] });
  const push = db.tables.flo_proposals.push.bind(db.tables.flo_proposals);
  db.tables.flo_proposals.push = (...nowe) => push(...nowe.map((k) => ({ created_at: new Date().toISOString(), ...k })));

  const { client } = db as unknown as { client: { from: (t: string) => object; rpc: (f: string, a: Wiersz) => Promise<unknown> } };
  const padnij = (): object => new Proxy({}, {
    get: (_c, k) => (k === 'then' ? (ok: (w: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'awaria odczytu' } }).then(ok) : () => padnij()),
  });
  m.client = {
    ...client,
    from: (t: string) => (t === awaria ? padnij() : client.from(t)),
    rpc: async (fn: string, a: Wiersz) => {
      if (fn === 'biuro_klienta') return { data: [{ biuro_id: 'biuro-1', nazwa: 'Wzorcowe', logo_storage_key: null }], error: null };
      if (fn !== 'app_notification_publish') return client.rpc(fn, a);
      tabela('app_notifications').push({ id: `wpis-${tabela('app_notifications').length}`, tenant_id: a.p_tenant_id, kind: a.p_kind, title: a.p_title, created_at: new Date().toISOString() });
      return { data: 1, error: null };
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Prawdziwy przebieg i prawdziwa reguła; pozostałe nie mają dziś nic do zrobienia. */
function przebieg(kiedy: Date = RANO, firmy: string[] = [FIRMA, DRUGA]): Promise<FloTickResult> {
  vi.setSystemTime(kiedy);
  return runFloTick(undefined, kiedy, m.client as never, {
    ...productionTickSources(),
    listTenantIds: async () => firmy,
    readGlobalKill: async () => false,
    paymentConfirm: { readOverdueInvoices: async () => [], readInvoiceState: async () => ({ facts: {}, context: {} }), readGlobalKill: async () => false },
    expenseMissing: { readRecentExpenses: async () => [], readGlobalKill: async () => false },
    invoiceMissing: { readIssuedInvoices: async () => [], readGlobalKill: async () => false },
    onboarding: { readAccount: async () => null, readGlobalKill: async () => false },
  });
}
const pytanieOAuto = (wynik: FloTickResult) => ruleRun(wynik, 'expense.vehicle');

const OSOBA = { tenantId: FIRMA, userId: 'user-1', role: 'owner' } as const;
async function odpowiedz(ile: number) {
  for (const karta of (await listOpen(FIRMA)).slice(0, ile)) {
    expect(await approveFloProposal(OSOBA, karta.id, karta.approvalVersion!, { value: NIE_WIEM.id })).toEqual({ ok: true });
  }
}

describe('koszt „Paliwo” w firmie z dwoma autami', () => {
  it('daje rano jedno pytanie z obiema nazwami i „Nie wiem”, a klient dostaje o nim jeden wpis', async () => {
    expect(pytanieOAuto(await przebieg())).toEqual({ kind: 'expense.vehicle', asked: 1, closed: 0, failed: 0 });
    const [karta, ...reszta] = await listOpen(FIRMA);
    expect(reszta).toEqual([]);
    expect(karta).toMatchObject({ kind: 'expense.vehicle', title: 'Stacja Testowa, 300,00 zł. Do którego auta?' });
    expect(karta!.odpowiedzi!.map((o) => o.label)).toEqual([...AUTA, 'Nie wiem, zapytaj biuro']);
    expect(tabela('app_notifications')).toHaveLength(1);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['bez odpowiedzi', async () => {}],
    ['po odpowiedzi', () => odpowiedz(1)],
    ['po „Nie teraz”', async () => {
      const [karta] = await listOpen(FIRMA);
      await dismissFloProposal(OSOBA, karta!.id, 'not_now');
      expect(pytania()[0]!.status).toBe('dismissed');
    }],
    ['po terminie', async () => void Object.assign(pytania()[0]!, { expires_at: '2026-12-01T07:00:00.000Z' })],
    ['po wyłączeniu i ponownym włączeniu pytań (Z-152)', async () => void Object.assign(pytania()[0]!, { status: 'expired', dismissed_reason: 'questions_off' })],
    ['po zmianie nazw przez biuro', async () => void Object.assign(tabela('biuro_klienci')[0]!, { auta: ['Skoda', 'Fiat'] })],
  ])('drugi raz o ten sam koszt nie pyta: %s', async (_opis, zdarzenie) => {
    await przebieg();
    await zdarzenie();
    const tresc = JSON.stringify(pytania()[0]!.payload);
    for (const dni of [1, 2]) expect(pytanieOAuto(await przebieg(dzienPozniej(dni))).asked).toBe(0);
    expect(pytania()).toHaveLength(1);
    expect(JSON.stringify(pytania()[0]!.payload)).toBe(tresc);
  });

  it('pytanie zamknięte przy odpięciu firmy (Z-152) następne biuro zadaje od nowa, raz: inaczej nikt by o tym aucie nie wiedział', async () => {
    await przebieg();
    Object.assign(pytania()[0]!, { status: 'expired', dismissed_reason: 'stale' });
    expect(pytanieOAuto(await przebieg(dzienPozniej(1))).asked).toBe(1);
    expect(pytanieOAuto(await przebieg(dzienPozniej(2))).asked).toBe(0);
    expect(pytania().map((k) => k.status)).toEqual(['expired', 'open']);
  });

  it('kwota kosztu zmieniona po pytaniu: odpowiedź się nie zapisuje, a rano jest jedno nowe pytanie z nową kwotą', async () => {
    await przebieg();
    const [karta] = await listOpen(FIRMA);
    db.tables.expenses[0]!.gross_amount = 450;
    expect(await approveFloProposal(OSOBA, karta!.id, karta!.approvalVersion!, { value: NIE_WIEM.id })).toMatchObject({ ok: false });
    expect(pytania()[0]).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
    expect(pytanieOAuto(await przebieg(dzienPozniej(1))).asked).toBe(1);
    expect((await listOpen(FIRMA)).map((k) => k.title)).toEqual(['Stacja Testowa, 450,00 zł. Do którego auta?']);
    await odpowiedz(1);
    expect(pytanieOAuto(await przebieg(dzienPozniej(2))).asked).toBe(0);
  });

  it('zdjęcie i ta sama faktura z KSeF to jeden zakup: jedno pytanie, także gdy fakturę połączono po pytaniu', async () => {
    db.tables.expenses.push(koszt('ksef', { source: 'ksef_inbox' }));
    db.tables.expense_ksef_copies.push({ id: 'kopia-1', tenant_id: FIRMA, copy_expense_id: 'paliwo', ksef_expense_id: 'ksef', status: 'linked' });
    await przebieg();
    expect(oKoszty()).toEqual(['ksef']);

    db.tables.flo_proposals.length = 0;
    db.tables.expense_ksef_copies.length = 0;
    db.tables.expenses.pop();
    await przebieg(dzienPozniej(1));
    db.tables.expenses.push(koszt('ksef', { source: 'ksef_inbox' }));
    db.tables.expense_ksef_copies.push({ id: 'kopia-1', tenant_id: FIRMA, copy_expense_id: 'paliwo', ksef_expense_id: 'ksef', status: 'linked' });
    await przebieg(dzienPozniej(2));
    expect(oKoszty()).toEqual(['paliwo']);

    // Pytanie o zdjęcie zamknęło odpięcie firmy (Z-152): nowe jest jedno, o fakturę, a nie dwa.
    Object.assign(pytania()[0]!, { status: 'expired', dismissed_reason: 'stale' });
    for (const dni of [3, 4]) await przebieg(dzienPozniej(dni));
    expect(oKoszty()).toEqual(['paliwo', 'ksef']);
  });
});

describe('kiedy pytania nie ma', () => {
  it.each<[string, () => void]>([
    ['brak aut', () => void Object.assign(tabela('biuro_klienci')[0]!, { auta: [] })],
    ['jedno auto', () => void Object.assign(tabela('biuro_klienci')[0]!, { auta: ['Bus dostawczy'] })],
    ['inna kategoria', () => void Object.assign(db.tables.expenses[0]!, { category_label: 'Telekomunikacja' })],
    ['bez kategorii', () => void Object.assign(db.tables.expenses[0]!, { category_label: null })],
    ['miesiąc sprzed biura', () => void Object.assign(db.tables.expenses[0]!, { issue_date: '2026-08-31' })],
    ['miesiąc zatwierdzony', () => void tabela('biuro_miesiace').push(miesiac('2026-11', { zatwierdzono_o: '2026-12-01T05:00:00Z' }))],
    ['firma bez biura', () => void (tabela('biuro_klienci').length = 0)],
    ['wyłączony rodzaj', () => void Object.assign(db.tables.flo_kind_flags[0]!, { enabled: false })],
    ['rodzaj jeszcze nieodsłonięty', () => void db.tables.flo_kind_flags.shift()],
    ['wyłączona flaga pytań', () => void (m.flagi.pytaniaKlientaEnabled = false)],
    ['wyłączone biura', () => void (m.flagi.biuroEnabled = false)],
    ['zatrzymany agent', () => void (m.flagi.killFloAgent = true)],
    ['korekta na minus', () => void Object.assign(db.tables.expenses[0]!, { gross_amount: -300 })],
    ['koszt wyłączony, np. jako dubel (Z-077)', () => void Object.assign(db.tables.expenses[0]!, { is_deductible: false })],
    ['data z przyszłości', () => void Object.assign(db.tables.expenses[0]!, { issue_date: '2027-11-12' })],
    ['koszt innej firmy', () => void Object.assign(db.tables.expenses[0]!, { tenant_id: DRUGA })],
  ])('%s', async (_opis, zmien) => {
    zmien();
    expect(pytanieOAuto(await przebieg())).toEqual({ kind: 'expense.vehicle', asked: 0, closed: 0, failed: 0 });
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('kontrola: miesiące, o które pyta, to dokładnie te z `miesiacProwadziBiuro`, których biuro nie zatwierdziło', async () => {
    const miesiace = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];
    db.tables.expenses.splice(0, 1, ...miesiace.map((x) => koszt(x, { issue_date: `${x}-30` })));
    // Lipiec sprzed biura ma komplet dokumentów, więc prowadzi go biuro; w sierpniu ktoś tylko sprawdził wyjątek.
    tabela('biuro_miesiace').push(
      miesiac('2026-07', { dokumenty_komplet_o: '2026-11-02T10:00:00Z' }), miesiac('2026-08', {}), miesiac('2026-10', { zatwierdzono_o: '2026-11-05T10:00:00Z' }),
    );
    await przebieg();
    const prowadzi: string[] = [];
    for (const x of miesiace) if (x !== '2026-10' && (await miesiacProwadziBiuro(FIRMA, x))) prowadzi.push(x);
    expect(prowadzi).toEqual(['2026-07', '2026-09', '2026-11']);
    expect(oKoszty()).toEqual(prowadzi);
  });
});

describe('limity', () => {
  const przelew = (nr: number) =>
    zapytajKlienta(FIRMA, [{ rodzaj: 'payment.unknown', operacjaId: `op-${nr}`, kwotaGr: 230_000, waluta: 'PLN', odbiorca: 'Jan Testowy', data: '2026-11-10' }]);
  /** W bazie od najnowszego, żeby o kolejności decydowała data. */
  const dziewiec = () => void db.tables.expenses.splice(0, 1, ...Array.from({ length: 9 }, (_, i) => koszt(`k${9 - i}`, { issue_date: `2026-11-0${9 - i}` })));

  it('9 kosztów i dwa otwarte pytania o przelew: 3 pytania o najstarsze, a po dwóch odpowiedziach dwa kolejne', async () => {
    dziewiec();
    vi.setSystemTime(dzienPozniej(-1));
    await przelew(1);
    await przelew(2);
    expect(pytanieOAuto(await przebieg()).asked).toBe(3);
    expect(oKoszty()).toEqual(['k1', 'k2', 'k3']);
    expect(pytanieOAuto(await przebieg(dzienPozniej(1))).asked).toBe(0);
    await odpowiedz(2);
    expect(pytanieOAuto(await przebieg(dzienPozniej(2))).asked).toBe(2);
    expect(oKoszty()).toEqual(['k1', 'k2', 'k3', 'k4', 'k5']);
  });

  it('dzienny limit przebiegu: po trzech kartach z tego dnia zostają dwa miejsca, choć klient już odpowiedział', async () => {
    dziewiec();
    vi.setSystemTime(new Date('2026-12-01T05:00:00.000Z'));
    for (const nr of [1, 2, 3]) await przelew(nr);
    await odpowiedz(3);
    const wynik = await przebieg();
    expect(pytanieOAuto(wynik).asked).toBe(2);
    expect(wynik.withheld).toBe(1);
  });
});

describe('awarie', () => {
  it('nieudany odczyt jednej z tabel: brak pytania, błąd w wyniku i w Sentry, a następny przebieg pyta', async () => {
    for (const [i, zepsuta] of ['biuro_miesiace', 'expenses', 'expense_ksef_copies'].entries()) {
      awaria = zepsuta;
      expect(pytanieOAuto(await przebieg(dzienPozniej(i))), zepsuta).toMatchObject({ asked: 0, failed: 1 });
    }
    expect(sentry.captureException).toHaveBeenCalledTimes(3);
    awaria = null;
    expect(pytanieOAuto(await przebieg(dzienPozniej(3))).asked).toBe(1);
  });

  it.each<[string, () => void]>([
    ['firm z biurem', () => void (awaria = 'biuro_klienci')],
    ['flagi', () => void (m.flagi.biuroEnabled = new Error('baza nie odpowiada'))],
  ])('nieudany odczyt %s nie przerywa przebiegu', async (_opis, zepsuj) => {
    zepsuj();
    expect(pytanieOAuto(await przebieg())).toMatchObject({ asked: 0, failed: 1 });
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('błąd w jednej firmie nie zabiera pytania drugiej', async () => {
    tabela('biuro_klienci')[0]!.created_at = 'nie data';
    tabela('biuro_klienci').push(powiazanie({ id: 'pow-2', tenant_id: DRUGA }));
    db.tables.expenses.push(koszt('drugiej', { tenant_id: DRUGA }));
    expect(pytanieOAuto(await przebieg())).toMatchObject({ asked: 1, failed: 1 });
    expect(pytania(DRUGA)).toHaveLength(1);
  });
});
