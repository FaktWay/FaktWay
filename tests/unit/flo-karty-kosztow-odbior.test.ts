import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Odbiór silnika FLO dla kart kosztów (Z-006): `expense.review`, `expense.rule`
 * i `expense.missing`, od utworzenia do odrzucenia drugiej decyzji.
 *
 * Prawdziwa ścieżka od producenta po wykonawcę; atrapy to baza, sesja, dziennik
 * i globalny wyłącznik. Na prawdziwej bazie: `tests/rls-flo-karty-kosztow.test.ts`.
 */

const m = vi.hoisted(() => ({ client: null as unknown, kill: false }));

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
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: async () => undefined }));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async () => m.kill,
  getGlobalFlagForExecution: async () => m.kill,
}));

import { approveProposal, cancelScheduled, dismissProposal, listProposals } from '@/app/actions/flo';
import { categorizeExpense } from '@/lib/categorization';
import { offersApproval } from '@/lib/flo/approve-proposal';
import { proposalApprovalVersion } from '@/lib/flo/approval-version';
import type { FloDbClient } from '@/lib/flo/db-types';
import { factsFromPayload, fingerprintOf, readState } from '@/lib/flo/fingerprint';
import { produceMissingDocs, type ExpenseMissingSources } from '@/lib/flo/functions/expense-missing-producer';
import { buildExpenseReviewProposal, buildOcrFailedProposal } from '@/lib/flo/functions/expense-review';
import { buildRuleProposal, productionRuleLearningSources, proposeRuleAfterReview } from '@/lib/flo/functions/expense-rules';
import { buildChaseProposal } from '@/lib/flo/functions/payment-chase';
import { buildInvoiceConfirmProposal } from '@/lib/flo/functions/payment-confirm';
import { getFloHandler, registeredFloKinds } from '@/lib/flo/handlers';
import { formatPlnPlain } from '@/lib/flo/money';
import { createProposal, type CreateProposalInput } from '@/lib/flo/proposals';
import type { FloProposalKind } from '@/types/flo';

import { createFakeDb } from './flo-fake-db';

const TENANT = 'ten-1';
const NOW = new Date('2026-11-20T10:00:00.000Z');
const KINDS = ['expense.review', 'expense.rule', 'expense.missing'] as const;
type CostKind = (typeof KINDS)[number];

let db: ReturnType<typeof createFakeDb>;

const koszt = (id: string, pola: Record<string, unknown> = {}) => ({
  id, tenant_id: TENANT, source: 'ocr_photo', ksef_invoice_id: null, seller_name: 'Sklep Biurowy', seller_nip: null, gross_amount: 100,
  issue_date: '2026-11-10', kpir_column: 'col_13', category_label: 'biurowe', is_reviewed: false, is_deductible: true, ...pola,
});

/** Trzy miesiące tego samego abonamentu, w listopadzie dokumentu nie ma. */
const abonament: ExpenseMissingSources = {
  readRecentExpenses: async () =>
    ['08', '09', '10'].map((mm) => ({
      id: `hosting-${mm}`,
      sellerName: 'Hosting Testowy',
      grossAmount: 49,
      currency: 'PLN',
      issueDate: `2026-${mm}-05`,
    })),
};

function kartaPrzegladu(waluta = 'PLN') {
  return buildExpenseReviewProposal({
    tenantId: TENANT,
    expenseId: 'exp-1',
    ocrJobId: 'ocr-1',
    facts: {
      sellerName: 'Sklep Biurowy', sellerNip: null, netAmount: null, vatAmount: null, grossAmount: 100,
      issueDate: '2026-11-10', confidence: 0.97, categoryLabel: 'biurowe', amountCurrency: waluta,
    },
    history: { count: 5, medianGross: 100 },
    applied: { kpirColumn: 'col_13', categoryLabel: 'biurowe' },
    now: NOW,
  });
}

/** Producent danego rodzaju, tak jak woła go aplikacja. */
const utworz: Record<CostKind, () => Promise<string>> = {
  'expense.review': async () => (await createProposal(kartaPrzegladu())).status,
  'expense.rule': () =>
    proposeRuleAfterReview(TENANT, 'exp-1', NOW, db.client, productionRuleLearningSources()),
  'expense.missing': async () =>
    (await produceMissingDocs(TENANT, NOW, db.client as FloDbClient, abonament)).outcome,
};

async function otwartaKarta(kind: FloProposalKind) {
  const karty = (await listProposals()).filter((karta) => karta.kind === kind);
  expect(karty).toHaveLength(1);
  return karty[0]!;
}

const regula = (pola: Record<string, unknown> = {}) => ({
  id: 'regula-1', tenant_id: TENANT, match_type: 'name_exact', match_value: 'Sklep Biurowy',
  kpir_column: 'col_13', category_label: 'biurowe', min_amount: 40, max_amount: 250, ...pola,
});

const kartaReguly = (kwota: number, sellerNip: string | null) =>
  buildRuleProposal({
    tenantId: TENANT, sellerName: 'Sklep', sellerNip, categoryLabel: 'biurowe', kpirColumn: 'col_13',
    amounts: [kwota, kwota], now: NOW,
  })!;

/** Baza, w której zapytania do jednej tabeli idą przez `podmiana`. */
function podstaw(tabela: string, podmiana: (prawdziwa: object) => object) {
  const zdrowa = db.client;
  m.client = {
    ...(zdrowa as object),
    from: (table: string) => {
      const prawdziwa = zdrowa.from(table as 'flo_decisions');
      return table === tabela ? podmiana(prawdziwa) : prawdziwa;
    },
  };
}

async function nowaKarta(kind: CostKind) {
  await utworz[kind]();
  return otwartaKarta(kind);
}

const zgoda = (karta: { id: string; approvalVersion?: string }) => approveProposal(karta.id, karta.approvalVersion!);
const wiersz = (id: string) => db.tables.flo_proposals.find((row) => row.id === id)!;
const stan = (karta: { id: string }) => wiersz(karta.id).status;
const reguly = () => db.tables.categorization_rules;
const koszt1 = () => db.tables.expenses[0]!;
const flagi = () => db.tables.flo_kind_flags;
const zetony = () => db.tables.flo_approvals;
const slady = () => db.tables.flo_shadow;
const decyzja = (klucz: string) => db.tables.flo_decisions.find((row) => row.kind === klucz);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  m.kill = false;
  db = createFakeDb({
    // Wszystkie trzy rodzaje są w kanarku; wpis operatora wpuszcza to konto.
    flo_kind_flags: KINDS.map((kind) => ({ tenant_id: TENANT, kind, enabled: true, reason: 'test' })),
    expenses: [koszt('exp-1'), koszt('exp-2', { is_reviewed: true })],
  });
  m.client = db.client;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('karta kosztu od utworzenia do zamknięcia', () => {
  it('expense.review: „Zgadza się” oznacza koszt, zapisuje decyzję i zamyka kartę; druga decyzja niczego nie zmienia', async () => {
    expect(await utworz['expense.review']()).toBe('created');
    const karta = await otwartaKarta('expense.review');
    expect(karta.primary).toMatchObject({ intent: 'approve' });

    expect(await zgoda(karta)).toEqual({ ok: true });

    expect(db.tables.expenses[0]).toMatchObject({ id: 'exp-1', is_reviewed: true });
    expect(stan(karta)).toBe('done');
    expect((await listProposals()).map((k) => k.id)).not.toContain(karta.id);
    expect(decyzja('expense.review')).toMatchObject({ tenant_id: TENANT, accepted: 1, dismissed: 0 });
    expect(decyzja('expense.review:exp-1')).toMatchObject({ accepted: 1, dismissed: 0 });

    const przed = structuredClone(db.tables.flo_decisions);
    await dismissProposal(karta.id, 'never');
    expect(wiersz(karta.id)).toMatchObject({ status: 'done' });
    expect(wiersz(karta.id).dismissed_reason).toBeUndefined();
    expect(db.tables.flo_decisions).toEqual(przed);
  });

  it('expense.rule: „Tak, zawsze tak księguj” zapisuje jedną regułę; drugie kliknięcie nie wykonuje się drugi raz', async () => {
    expect(await utworz['expense.rule']()).toBe('created');
    const karta = await otwartaKarta('expense.rule');
    expect(karta.primary).toMatchObject({ label: 'Tak, zawsze tak księguj', intent: 'approve' });

    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(reguly()).toHaveLength(1);
    expect(reguly()[0]).toMatchObject({
      tenant_id: TENANT,
      match_type: 'name_exact',
      match_value: 'Sklep Biurowy',
      kpir_column: 'col_13',
      min_amount: 40,
      max_amount: 250,
    });
    expect(stan(karta)).toBe('done');
    expect(await listProposals()).toEqual([]);

    // Ta sama odpowiedź drugi raz: „zrobione”, ale bez drugiej reguły i drugiej decyzji.
    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(reguly()).toHaveLength(1);
    expect(decyzja('expense.rule')).toMatchObject({ accepted: 1 });

    // Inna odpowiedź na zamkniętą kartę: odrzucona.
    await dismissProposal(karta.id, 'not_now');
    expect(stan(karta)).toBe('done');
    expect(decyzja('expense.rule:Sklep Biurowy')).toMatchObject({ accepted: 1, dismissed: 0 });
  });

  it('expense.missing: odrzucenie zapisuje decyzję o miesiącu i zamyka kartę; drugie „nie” nie liczy się drugi raz', async () => {
    expect(await utworz['expense.missing']()).toBe('created');
    const karta = await otwartaKarta('expense.missing');
    // Ta karta nie ma czego zatwierdzić: prowadzi do wgrania dokumentu.
    expect(karta.primary).toMatchObject({ label: 'Wgraj dokument', intent: 'open' });

    await dismissProposal(karta.id, 'not_now');
    expect(wiersz(karta.id)).toMatchObject({ status: 'dismissed', dismissed_reason: 'not_now' });
    expect(await listProposals()).toEqual([]);
    expect(decyzja('expense.missing:2026-11')).toMatchObject({ accepted: 0, dismissed: 1, muted_until: null });

    // Podwójne kliknięcie to jedna odpowiedź, a nie dwa odrzucenia i 90 dni ciszy.
    await dismissProposal(karta.id, 'not_now');
    await dismissProposal(karta.id, 'never');
    expect(wiersz(karta.id).dismissed_reason).toBe('not_now');
    expect(decyzja('expense.missing:2026-11')).toMatchObject({ dismissed: 1, muted_until: null });
    expect(decyzja('expense.missing')).toBeUndefined();
  });

  it.each(['expense.review', 'expense.rule'] as const)('%s: zgoda po odrzuceniu nie wykonuje niczego', async (kind) => {
    const karta = await nowaKarta(kind);
    await dismissProposal(karta.id, 'not_now');

    expect(await zgoda(karta)).toMatchObject({ ok: false, reason: 'expired' });
    expect(stan(karta)).toBe('dismissed');
    expect(koszt1().is_reviewed).toBe(false);
    expect(reguly()).toHaveLength(0);
    expect(decyzja(kind)).toBeUndefined();
  });

  it('dwa równoległe odrzucenia tej samej karty zapisują jedną decyzję', async () => {
    const karta = await nowaKarta('expense.missing');
    await Promise.all([dismissProposal(karta.id, 'not_now'), dismissProposal(karta.id, 'not_now')]);
    expect(decyzja('expense.missing:2026-11')).toMatchObject({ dismissed: 1, muted_until: null });
  });

  it('karty w trakcie wykonania nie da się odrzucić', async () => {
    const karta = await nowaKarta('expense.review');
    wiersz(karta.id).status = 'executing';
    await dismissProposal(karta.id, 'not_now');
    expect(stan(karta)).toBe('executing');
    expect(db.tables.flo_decisions).toHaveLength(0);
  });

  it('nieudany zapis decyzji zostawia kartę otwartą, więc odpowiedź można powtórzyć', async () => {
    const karta = await nowaKarta('expense.missing');
    m.client = { ...(db.client as object), rpc: async () => ({ data: null, error: { message: 'baza niedostępna' } }) };
    await expect(dismissProposal(karta.id, 'never')).rejects.toThrow('baza niedostępna');
    expect(wiersz(karta.id).status).toBe('open');
    for (const pole of ['dismissed_reason', 'dismissed_by', 'dismissed_at']) {
      expect(wiersz(karta.id)[pole] ?? null).toBeNull();
    }
    expect(db.tables.flo_decisions).toHaveLength(0);

    m.client = db.client;
    await dismissProposal(karta.id, 'never');
    expect(wiersz(karta.id)).toMatchObject({ status: 'dismissed', dismissed_reason: 'never' });
    expect(decyzja('expense.missing')?.muted_until).toEqual(expect.any(String));
  });

  it('proces przerwany po pierwszym zapisie nie zostawia zamkniętej karty bez decyzji', async () => {
    const karta = await nowaKarta('expense.missing');
    const zdrowa = db.client;
    const przed = db.writes;
    const zywy = () => {
      if (db.writes > przed) throw new Error('proces przerwany');
    };
    m.client = {
      from: (table: string) => (zywy(), zdrowa.from(table as 'flo_decisions')),
      rpc: (fn: string, args: object) => (zywy(), zdrowa.rpc(fn as never, args as never)),
    };
    await dismissProposal(karta.id, 'not_now').catch(() => undefined);
    expect(stan(karta)).toBe('dismissed');
    expect(decyzja('expense.missing:2026-11')).toMatchObject({ dismissed: 1 });
  });

  it.each(['accepted', 'silence_subject', 'cokolwiek'])('odpowiedź „%s” przysłana z przeglądarki: odmowa, karta otwarta', async (tryb) => {
    const karta = await nowaKarta('expense.review');
    // Od Z-052 akcja oddaje powód odmowy, zamiast rzucać błędem.
    expect(await dismissProposal(karta.id, tryb as never)).toMatchObject({ ok: false, reason: 'unknown_answer' });
    expect(stan(karta)).toBe('open');
    expect(db.tables.flo_decisions).toHaveLength(0);
  });
});

describe('karta bez przycisku zgody nie przyjmuje zgody', () => {
  it('koszt bez kursu waluty: „Zgadza się” wysłane do serwera nie oznacza kosztu', async () => {
    koszt1().is_deductible = false;
    await createProposal(kartaPrzegladu('EUR'));
    const karta = await otwartaKarta('expense.review');
    expect(karta.primary).toMatchObject({ intent: 'open', label: 'Uzupełnij kwotę w złotych' });

    const wynik = await zgoda(karta);
    expect(wynik).toMatchObject({ ok: false, reason: 'blocked' });
    expect(koszt1().is_reviewed).toBe(false);
    expect(stan(karta)).toBe('open');
    expect(zetony()).toHaveLength(0);
  });

  it.each([
    ['nieudany odczyt zdjęcia', async () => createProposal(buildOcrFailedProposal(TENANT, 'ocr-9', NOW))],
    ['brakujący dokument', async () => utworz['expense.missing']()],
  ])('%s: zgoda odmówiona bez żetonu, karta zostaje otwarta', async (_nazwa, przygotuj) => {
    await przygotuj();
    const [karta] = await listProposals();
    expect(await approveProposal(karta!.id, karta!.approvalVersion!)).toMatchObject({ ok: false, reason: 'blocked' });
    expect(wiersz(karta!.id).status).toBe('open');
    expect(zetony()).toHaveLength(0);
  });
});

describe('serwer ocenia zgodę po tym samym widoku co ekran', () => {
  const dodaj = (pola: Record<string, unknown>) => {
    db.tables.flo_proposals.push({
      id: 'karta-x', tenant_id: TENANT, topic_key: 'x', status: 'open', title: 'T', body: 'B', payload: {},
      evidence: [], fingerprint: 'fp', priority: 50, created_at: NOW.toISOString(),
      expires_at: '2026-12-20T00:00:00.000Z', ...pola,
    });
    return proposalApprovalVersion(db.tables.flo_proposals.at(-1) as never);
  };

  it.each([
    ['nieznany rodzaj z przyciskiem „otwórz”', { kind: 'expense.nieznany', payload: { primaryIntent: 'open' } }],
    ['uszkodzony ładunek z przyciskiem „otwórz”', { kind: 'expense.review', payload: { primaryIntent: 'open', expenseId: 'exp-1', secondary: 'zepsute' } }],
    ['meldunek, w którym „otwórz” wynika z rodzaju, nie z ładunku', { kind: 'wrapped.ready' }],
  ])('%s: odmowa bez żetonu', async (_nazwa, pola) => {
    const wersja = dodaj(pola);
    expect(await approveProposal('karta-x', wersja)).toMatchObject({ ok: false, reason: 'blocked' });
    expect(zetony()).toHaveLength(0);
    expect(koszt1().is_reviewed).toBe(false);
    expect(wiersz('karta-x').status).toBe('open');
  });

  it('druga akcja „correct” przechodzi przez bramkę, a rodzaj bez wykonawcy niczego nie wykonuje', async () => {
    flagi().push({ tenant_id: TENANT, kind: 'accountant.package', enabled: true, reason: 'test' });
    const payload = { primaryIntent: 'open', secondary: [{ label: 'Nie zaimportowało się', intent: 'correct' }] };
    const wersja = dodaj({ kind: 'accountant.package', payload, fingerprint: fingerprintOf(factsFromPayload(payload)) });
    const wynik = await approveProposal('karta-x', wersja);
    expect(wynik).toMatchObject({ ok: false, reason: 'blocked', message: expect.stringContaining('nie umiem wykonać') });
    expect(wiersz('karta-x').status).toBe('open');
  });
});

describe('zapis reguły jest odporny na ponowienie', () => {
  it('wykonanie przerwane po zapisie reguły: ponowna zgoda kończy kartę, reguła jest jedna', async () => {
    const karta = await nowaKarta('expense.rule');
    expect(await zgoda(karta)).toEqual({ ok: true });
    // Proces padł przed zamknięciem karty, puls podniósł ją do „zatwierdzona”.
    wiersz(karta.id).status = 'approved';

    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(stan(karta)).toBe('done');
    expect(reguly()).toHaveLength(1);
  });

  it('karta zatwierdzona z zapisaną regułą: „Nie teraz” i „Nigdy” niczego nie zmieniają', async () => {
    const karta = await nowaKarta('expense.rule');
    expect(await zgoda(karta)).toEqual({ ok: true });
    wiersz(karta.id).status = 'approved';
    const decyzje = structuredClone(db.tables.flo_decisions);

    await dismissProposal(karta.id, 'not_now');
    await dismissProposal(karta.id, 'never');
    expect(wiersz(karta.id)).toMatchObject({ status: 'approved' });
    expect(db.tables.flo_decisions).toEqual(decyzje);
  });

  it.each([
    [100.01, 40, 250.03],
    [33.33, 13.33, 83.33],
    [0.01, 0, 0.03],
    [1234.57, 493.83, 3086.43],
  ])('widełki z kwoty %s są w pełnych groszach: treść karty i ładunek mówią to samo', (kwota, min, max) => {
    const karta = kartaReguly(kwota, null);
    expect(karta.payload).toMatchObject({ minAmount: min, maxAmount: max });
    expect(karta.body).toContain(`od ${formatPlnPlain(min)} do ${formatPlnPlain(max)}`);
  });

  it('taka sama reguła dodana przed zgodą: sukces bez drugiego wiersza', async () => {
    const karta = await nowaKarta('expense.rule');
    reguly().push(regula());
    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(reguly()).toEqual([regula()]);
  });

  it.each([
    ['inna kolumna', { kpir_column: 'col_10' }],
    ['inna kategoria', { category_label: 'towary' }],
    ['reguła z innymi widełkami', { max_amount: 5000 }],
    ['reguła różna o grosz', { min_amount: 40.01 }],
    ['reguła bez widełek', { min_amount: null, max_amount: null }],
  ])('%s dodana przed zgodą: karta nieaktualna ze zdaniem, reguła bez zmian', async (_nazwa, pola) => {
    const karta = await nowaKarta('expense.rule');
    reguly().push(regula(pola));
    expect(await zgoda(karta)).toEqual({
      ok: false, reason: 'stale', message: 'Ten sprzedawca ma już inną regułę, więc niczego nie zmieniłem.',
    });
    expect(wiersz(karta.id)).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
    expect(reguly()).toEqual([regula(pola)]);
  });

  it.each([
    ['inna kolumna', { kpir_column: 'col_10' }],
    ['reguła bez widełek', { min_amount: null, max_amount: null }],
  ])('wykonawca sam nie nadpisuje innej reguły, gdy wyścig ominął sprawdzenie: %s', async (_nazwa, pola) => {
    const karta = await nowaKarta('expense.rule');
    reguly().push(regula(pola));
    const proposal = wiersz(karta.id) as never;
    await expect(
      getFloHandler('expense.rule')!({ proposal, userId: 'user-1', approvalId: 'a', snapshot: {} }),
    ).rejects.toThrow('inną regułę');
    expect(reguly()).toHaveLength(1);
  });
});

describe('wyścigi i przerwane wykonanie', () => {
  /** Uruchamia `zdarzenie` przy pierwszym odczycie tabeli, czyli w środku trwającej zgody. */
  function wtracie(tabelaZdarzenia: string, zdarzenie: () => void) {
    let bylo = false;
    podstaw(tabelaZdarzenia, (t) => {
      if (!bylo) zdarzenie();
      bylo = true;
      return t;
    });
  }

  it('druga zgoda, która zaczęła się przed końcem pierwszej, nie przestawia wykonanej karty na wygasłą', async () => {
    const karta = await nowaKarta('expense.review');
    wtracie('flo_kind_flags', () => {
      Object.assign(koszt1(), { is_reviewed: true });
      wiersz(karta.id).status = 'done';
    });
    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(wiersz(karta.id)).toMatchObject({ status: 'done' });
    expect(wiersz(karta.id).dismissed_reason ?? null).toBeNull();
  });

  it('karta odrzucona w trakcie zgody zostaje odrzucona, a zgoda dostaje odmowę', async () => {
    const karta = await nowaKarta('expense.review');
    wtracie('flo_kind_flags', () => {
      Object.assign(koszt1(), { gross_amount: 999 });
      Object.assign(wiersz(karta.id), { status: 'dismissed', dismissed_reason: 'not_now' });
    });
    expect(await zgoda(karta)).toMatchObject({ ok: false, reason: 'blocked' });
    expect(wiersz(karta.id)).toMatchObject({ status: 'dismissed', dismissed_reason: 'not_now' });
  });

  it('przegląd przerwany po zapisie kosztu: ponowna zgoda kończy kartę i zapisuje decyzję', async () => {
    const karta = await nowaKarta('expense.review');
    koszt1().is_reviewed = true;
    wiersz(karta.id).status = 'approved';

    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(stan(karta)).toBe('done');
    expect(decyzja('expense.review')).toMatchObject({ accepted: 1 });
  });

  it('otwarta karta kosztu przejrzanego ręcznie dalej jest nieaktualna, a zatwierdzona po zmianie kwoty też', async () => {
    const karta = await nowaKarta('expense.review');
    const koszt = koszt1();
    Object.assign(koszt, { is_reviewed: true, gross_amount: 999 });
    wiersz(karta.id).status = 'approved';
    expect(await zgoda(karta)).toMatchObject({ ok: false, reason: 'stale' });

    Object.assign(koszt, { gross_amount: 100 });
    wiersz(karta.id).status = 'open';
    expect(await zgoda(karta)).toMatchObject({ ok: false, reason: 'stale' });
  });

  it.each(['expense.review', 'expense.rule'] as const)(
    '%s: „Wstrzymaj” nie otwiera karty, której skutek jest w bazie, a bez skutku otwiera',
    async (kind) => {
      const karta = await nowaKarta(kind);
      wiersz(karta.id).status = 'approved';
      await cancelScheduled(karta.id);
      expect(stan(karta)).toBe('open');

      expect(await zgoda(karta)).toEqual({ ok: true });
      wiersz(karta.id).status = 'approved';
      await cancelScheduled(karta.id);
      await dismissProposal(karta.id, 'never');
      expect(stan(karta)).toBe('approved');
    },
  );

  it('ta sama nazwa w innym zapisie to ten sam sprzedawca: inna reguła unieważnia kartę', async () => {
    const karta = await nowaKarta('expense.rule');
    reguly().push(regula({ match_value: 'SKLEP  Biurowy ', kpir_column: 'col_10' }));
    expect(await zgoda(karta)).toMatchObject({ ok: false, reason: 'stale' });
    expect(reguly()).toHaveLength(1);
  });

  it('karta z NIP przy takiej samej regule po nazwie: sukces bez drugiego wiersza', async () => {
    for (const e of db.tables.expenses) e.seller_nip = '1234567890';
    const karta = await nowaKarta('expense.rule');
    reguly().push(regula({ match_value: 'SKLEP Biurowy' }));
    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(stan(karta)).toBe('done');
    expect(reguly()).toHaveLength(1);
  });

  it('karta z NIP widzi też inną regułę po nazwie tego sprzedawcy', async () => {
    const payload = {
      sellerName: 'Sklep Biurowy', sellerNip: '1234567890', kpirColumn: 'col_13', categoryLabel: 'biurowe',
      minAmount: 40, maxAmount: 250,
    };
    expect((await readState('expense.rule', payload, TENANT)).facts.otherRule).toBeUndefined();
    reguly().push(regula({ match_value: 'sklep biurowy', kpir_column: 'col_10' }));
    expect((await readState('expense.rule', payload, TENANT)).facts.otherRule).toBe('regula-1');
  });
});

describe('karta reguły nie powstaje, gdy sprzedawca ma już regułę (Z-081)', () => {
  const NIP = '5260250995';
  const opisane = (pola: Record<string, unknown>) => {
    for (const e of db.tables.expenses) Object.assign(e, pola);
  };

  it.each([
    ['reguła wielkimi literami', { match_value: 'SKLEP BIUROWY' }, {}],
    ['koszt z podwójnym odstępem', {}, { seller_name: 'Sklep  Biurowy' }],
    ['reguła po NIP, koszt z kreskami', { match_type: 'nip', match_value: NIP }, { seller_nip: '526-025-09-95' }],
    ['reguła po NIP, koszt z odstępami i PL', { match_type: 'nip', match_value: NIP }, { seller_nip: 'PL 526 025 09 95' }],
    ['reguła po nazwie, koszt z NIP', { match_value: 'SKLEP BIUROWY' }, { seller_nip: NIP }],
  ])('%s: karta nie powstaje, reguła bez zmian', async (_nazwa, polaReguly, polaKosztu) => {
    opisane(polaKosztu);
    reguly().push(regula({ kpir_column: 'col_10', ...polaReguly }));

    expect(await utworz['expense.rule']()).toBe('rule_exists');
    expect(db.tables.flo_proposals).toHaveLength(0);
    expect(reguly()).toEqual([regula({ kpir_column: 'col_10', ...polaReguly })]);
  });

  it('odmowa zgody, bo regułę dodano po pokazaniu karty: następny koszt nie daje nowej karty', async () => {
    const karta = await nowaKarta('expense.rule');
    const poprawka = regula({ match_value: 'SKLEP BIUROWY', kpir_column: 'col_10', min_amount: null, max_amount: null });
    reguly().push({ ...poprawka });
    expect(await zgoda(karta)).toMatchObject({ ok: false, reason: 'stale' });

    db.tables.expenses.push(koszt('exp-3', { is_reviewed: true }));
    expect(
      await proposeRuleAfterReview(TENANT, 'exp-3', NOW, db.client, productionRuleLearningSources()),
    ).toBe('rule_exists');
    expect(await listProposals()).toEqual([]);
    expect(db.tables.flo_proposals).toHaveLength(1);
    expect(reguly()).toEqual([poprawka]);
  });

  it('niepełny NIP „526”: zgoda zapisuje regułę po nazwie i następny koszt dostaje z niej kategorię', async () => {
    opisane({ seller_nip: '526' });
    const karta = await nowaKarta('expense.rule');
    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(reguly()).toHaveLength(1);
    expect(reguly()[0]).toMatchObject({ match_type: 'name_exact', match_value: 'Sklep Biurowy' });

    const nastepny = {
      seller_name: 'SKLEP BIUROWY', seller_nip: '526', seller_address: null, document_number: 'P/2', document_type: 'receipt' as const,
      issue_date: '2026-11-19', net_amount: 81.3, vat_amount: 18.7, gross_amount: 100, vat_rate: '23' as const, line_items: null,
      ocr_confidence: 0.97, notes: null,
    };
    expect(await categorizeExpense(TENANT, nastepny)).toMatchObject({
      kpir_column: 'col_13', category_label: 'biurowe', method: 'learned',
    });
  });

  it('NIP z kreskami, z odstępami i bez daje jeden klucz po NIP i jeden temat karty', async () => {
    for (const zapis of [NIP, '526-025-09-95', '526 025 09 95']) {
      db.tables.flo_proposals.length = 0;
      reguly().length = 0;
      opisane({ seller_nip: zapis });
      const karta = await nowaKarta('expense.rule');
      expect(wiersz(karta.id).topic_key).toBe(`expense.rule:${NIP}`);
      expect(await zgoda(karta)).toEqual({ ok: true });
      expect(reguly()).toHaveLength(1);
      expect(reguly()[0]).toMatchObject({ match_type: 'nip', match_value: NIP });
    }
  });

  it.each([
    ['bez żadnej reguły', []],
    ['z regułą innego sprzedawcy', [regula({ match_value: 'Sklep Biurowy Plus' }), regula({ id: 'regula-2', match_type: 'nip', match_value: '1234567890' })]],
    ['z regułą innej firmy', [regula({ tenant_id: 'ten-2' })]],
  ])('sprzedawca %s: karta powstaje, zgoda i jej powtórzenie zapisują jedną regułę', async (_nazwa, dotychczasowe) => {
    reguly().push(...dotychczasowe);
    opisane({ seller_nip: NIP });
    const karta = await nowaKarta('expense.rule');
    expect(await zgoda(karta)).toEqual({ ok: true });
    wiersz(karta.id).status = 'approved';
    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(reguly()).toHaveLength(dotychczasowe.length + 1);
  });

  it('nazwa z samych odstępów bez NIP to brak sprzedawcy: karta nie powstaje', async () => {
    opisane({ seller_name: '  ' });
    expect(await utworz['expense.rule']()).toBe('no_category');
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it.each(['name_exact', 'nip'])('błąd odczytu reguł %s nie tworzy karty', async (rodzaj) => {
    opisane({ seller_nip: NIP });
    const blad = { data: null, error: { message: 'baza niedostępna' } };
    // Pada tylko zapytanie o ten rodzaj reguł, drugie działa.
    const zepsute: object = new Proxy({}, {
      get: (_cel, pole) =>
        pole === 'then' ? (gotowe: (wynik: object) => void) => gotowe(blad) : () => zepsute,
    });
    const zepsuj = (zapytanie: object): object => new Proxy(zapytanie, {
      get: (cel, pole) => {
        const metoda = Reflect.get(cel, pole) as unknown;
        if (typeof metoda !== 'function') return metoda;
        return (...args: unknown[]) => {
          if (pole === 'eq' && args[0] === 'match_type' && args[1] === rodzaj) return zepsute;
          const wynik = metoda.apply(cel, args) as unknown;
          return pole === 'select' || pole === 'eq' ? zepsuj(wynik as object) : wynik;
        };
      },
    });
    podstaw('categorization_rules', zepsuj);
    await expect(utworz['expense.rule']()).rejects.toThrow('baza niedostępna');
    expect(db.tables.flo_proposals).toHaveLength(0);
  });
});

describe('karta reguły z NIP, którego nie ma już żaden koszt (Z-105)', () => {
  const NIP = '5260250995';
  const NIEAKTUALNA = 'Dane się zmieniły: żaden Twój koszt nie ma już tego NIP. Reguła nie powstała, nic nie musisz robić.';
  const nipKosztow = (...numery: (string | null)[]) =>
    db.tables.expenses.forEach((e, i) => { e.seller_nip = numery[i] ?? null; });

  it.each([
    ['skasowany', [null, null]],
    ['poprawiony na inny', ['1234567890', '1234567890']],
    ['poprawiony na niepełny', ['526025099', '526025099']],
    ['z dopisaną cyfrą', ['52602509951', '52602509951']],
  ])('NIP %s po powstaniu karty: „dane się zmieniły”, reguła nie powstaje', async (_nazwa, poZmianie) => {
    nipKosztow(NIP, NIP);
    const karta = await nowaKarta('expense.rule');
    nipKosztow(...poZmianie);

    expect(await zgoda(karta)).toEqual({ ok: false, reason: 'stale', message: NIEAKTUALNA });
    expect(wiersz(karta.id)).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
    expect(reguly()).toHaveLength(0);
    expect(zetony().filter((z) => z.consumed_at)).toHaveLength(0);
  });

  it.each([
    ['NIP zniknął z kosztów', null, { ok: false, reason: 'stale', message: NIEAKTUALNA }, 0],
    ['NIP dalej jest w koszcie', NIP, { ok: true }, 1],
  ])('karta zapisana przed Z-105, która czeka na odpowiedź; %s', async (_nazwa, nip, wynik, ileRegul) => {
    // Wiersz dosłownie taki, jaki zostawiła poprzednia wersja, razem z odciskiem.
    db.tables.flo_proposals.push({
      id: 'stara', tenant_id: TENANT, kind: 'expense.rule', topic_key: `expense.rule:${NIP}`, status: 'open',
      title: 'Sklep Biurowy', body: 'Zawsze tak księgować?', evidence: [], priority: 70,
      created_at: '2026-11-19T10:00:00.000Z', expires_at: '2026-12-19T10:00:00.000Z',
      fingerprint: 'd4685db5473fc05a99770c60debb8a77',
      payload: {
        sellerName: 'Sklep Biurowy', sellerNip: NIP, categoryLabel: 'biurowe', kpirColumn: 'col_13', minAmount: 40, maxAmount: 250,
        primaryLabel: 'Tak, zawsze tak księguj', secondary: [{ label: 'Pytaj za każdym razem', intent: 'dismiss' }],
      },
    });
    nipKosztow(nip);
    expect(await zgoda(await otwartaKarta('expense.rule'))).toEqual(wynik);
    expect(reguly()).toHaveLength(ileRegul);
  });

  it('NIP zniknął, a sprzedawca dostał inną regułę po nazwie: wykonawca nie zapisuje drugiej', async () => {
    nipKosztow(NIP, NIP);
    const karta = await nowaKarta('expense.rule');
    nipKosztow(null, null);
    reguly().push(regula({ kpir_column: 'col_10' }));
    await expect(
      getFloHandler('expense.rule')!({ proposal: wiersz(karta.id) as never, userId: 'user-1', approvalId: 'a', snapshot: {} }),
    ).rejects.toThrow('nie ma już tego NIP');
    expect(reguly()).toEqual([regula({ kpir_column: 'col_10' })]);
  });

  it('koszt z tym NIP ma tylko inna firma: karta nieaktualna', async () => {
    nipKosztow(NIP, NIP);
    const karta = await nowaKarta('expense.rule');
    nipKosztow(null, null);
    db.tables.expenses.push(koszt('cudzy', { tenant_id: 'ten-2', seller_nip: NIP }));
    expect(await zgoda(karta)).toMatchObject({ ok: false, reason: 'stale' });
    expect(reguly()).toHaveLength(0);
  });

  it.each(['526-025-09-95', 'PL 526 025 09 95'])('wystarczy jeden koszt z tym NIP, także zapisanym „%s”', async (zapis) => {
    nipKosztow(NIP, NIP);
    const karta = await nowaKarta('expense.rule');
    nipKosztow(null, zapis);
    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(reguly()).toMatchObject([{ match_type: 'nip', match_value: NIP }]);
  });

  it('reguła zapisana przed skasowaniem NIP, karta niedomknięta: ponowna zgoda ją kończy', async () => {
    nipKosztow(NIP, NIP);
    const karta = await nowaKarta('expense.rule');
    expect(await zgoda(karta)).toEqual({ ok: true });
    wiersz(karta.id).status = 'approved';
    nipKosztow(null, null);
    expect(await zgoda(karta)).toEqual({ ok: true });
    expect(stan(karta)).toBe('done');
    expect(reguly()).toHaveLength(1);
  });

  it('NIP skasowany między sprawdzeniem a zapisem: wykonawca sam odmawia', async () => {
    nipKosztow(NIP, NIP);
    const karta = await nowaKarta('expense.rule');
    nipKosztow(null, null);
    await expect(
      getFloHandler('expense.rule')!({ proposal: wiersz(karta.id) as never, userId: 'user-1', approvalId: 'a', snapshot: {} }),
    ).rejects.toThrow('nie ma już tego NIP');
    expect(reguly()).toHaveLength(0);
  });

  it('błąd odczytu kosztów: reguła nie powstaje, karta czeka', async () => {
    nipKosztow(NIP, NIP);
    const karta = await nowaKarta('expense.rule');
    const zepsute: object = new Proxy({}, {
      get: (_cel, pole) =>
        pole === 'then'
          ? (gotowe: (wynik: object) => void) => gotowe({ data: null, error: { message: 'baza niedostępna' } })
          : () => zepsute,
    });
    podstaw('expenses', () => zepsute);
    // Błąd bazy to nie „dane się zmieniły”: karta ma zostać do ponownej zgody.
    await expect(zgoda(karta)).rejects.toThrow('baza niedostępna');
    expect(stan(karta)).toBe('open');
    expect(reguly()).toHaveLength(0);
  });
});

describe('każdy rodzaj z wykonawcą zachowuje przycisk zgody', () => {
  const fakty = { grossTotal: 1230, amountDue: 1230, paidAmount: 0, dueDate: '2026-11-01', status: 'accepted', remindersPaused: 0 };
  const ponaglenie = (recipientEmail: string | null) =>
    buildChaseProposal({
      tenantId: TENANT, invoiceId: 'inv-1', invoiceNumber: 'FV/1', contractorName: 'Kontrahent', outstanding: 1230,
      daysOverdue: 19, stage: 'stage_1', recipientEmail, facts: fakty, now: NOW,
    });
  const wplata = () =>
    buildInvoiceConfirmProposal({
      tenantId: TENANT, invoiceId: 'inv-1', now: NOW,
      state: { facts: fakty, context: { contractorName: 'Kontrahent', invoiceNumber: 'FV/1' } },
    })!;
  const KARTY: Partial<Record<FloProposalKind, () => CreateProposalInput[]>> = {
    'expense.review': () => [kartaPrzegladu()],
    'expense.rule': () => [kartaReguly(100, '1234567890')],
    'payment.chase': () => [ponaglenie('kontrahent@example.invalid'), ponaglenie(null)],
    'payment.confirm': () => [wplata()],
  };
  const jakoWiersz = (karta: CreateProposalInput) =>
    ({
      id: 'k', tenant_id: karta.tenantId, kind: karta.kind, topic_key: karta.topicKey, status: 'open', title: karta.title,
      body: karta.body, payload: JSON.parse(JSON.stringify(karta.payload)), evidence: karta.evidence ?? [],
      fingerprint: karta.fingerprint, priority: karta.priority ?? 50, expires_at: karta.expiresAt.toISOString(),
      created_at: NOW.toISOString(),
    }) as never;

  it('lista obejmuje wszystkich zarejestrowanych wykonawców', () => {
    // Pytania z wyborem (Z-020) przechodzą całą drogę w `flo-pytania-klienta.test.ts`.
    const pytania = ['expense.vehicle', 'payment.unknown'];
    expect(registeredFloKinds().sort()).toEqual([...Object.keys(KARTY), ...pytania].sort());
  });

  it.each(Object.keys(KARTY) as FloProposalKind[])('%s: karta od producenta przechodzi bramkę', (kind) => {
    for (const karta of KARTY[kind]!()) expect(offersApproval(jakoWiersz(karta))).toBe(true);
  });

  it.each(['', 'abc', '-5', '0', '99999'])('payment.confirm: „Częściowo” z kwotą „%s” nie zapisuje wpłaty', async (value) => {
    db.tables.invoices.push({ id: 'inv-1', tenant_id: TENANT, gross_total: 1230, paid_amount: 0, invoice_kind: 'regular', payment_data: null });
    await expect(
      getFloHandler('payment.confirm')!({
        proposal: jakoWiersz(wplata()), userId: 'user-1', approvalId: 'a', snapshot: {}, input: { value },
      }),
    ).rejects.toThrow();
    expect(db.tables.payments).toHaveLength(0);
  });
});

describe('bramki zatrzymują tworzenie karty', () => {
  it.each(KINDS)('%s: wyłączony w flo_kind_flags, karta nie powstaje', async (kind) => {
    flagi().find((row) => row.kind === kind)!.enabled = false;
    expect(await utworz[kind]()).toBe('disabled');
    expect(db.tables.flo_proposals).toHaveLength(0);
    expect(slady()).toHaveLength(0);
  });

  it.each(KINDS)('%s: killFloAgent wygrywa z wpisem operatora', async (kind) => {
    m.kill = true;
    expect(await utworz[kind]()).toBe('disabled');
    expect(db.tables.flo_proposals).toHaveLength(0);
    expect(slady()).toHaveLength(0);
  });

  it.each(KINDS)('%s: bez wpisu i bez wiersza kanarka zostaje tylko ślad w trybie cichym', async (kind) => {
    flagi().length = 0;
    expect(await utworz[kind]()).toBe('disabled');
    expect(db.tables.flo_proposals).toHaveLength(0);
    expect(slady()).toHaveLength(1);
  });

  it('wyłączenie po utworzeniu blokuje też zgodę na kartę, która już stoi', async () => {
    const karta = await nowaKarta('expense.review');
    m.kill = true;
    expect(await zgoda(karta)).toMatchObject({ ok: false, reason: 'blocked' });
    expect(koszt1().is_reviewed).toBe(false);
  });
});
