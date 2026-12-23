import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Odbiór silnika FLO dla kart kosztów (Z-006): `expense.review`, `expense.rule`
 * i `expense.missing`, od utworzenia do odrzucenia drugiej decyzji.
 *
 * Ścieżka jest prawdziwa: producent albo `createProposal`, `listProposals`,
 * `approveProposal` i `dismissProposal` z `app/actions/flo.ts`, żeton zgody
 * i wykonawca z `lib/flo/execute.ts`. Atrapy: baza (`flo-fake-db`), sesja,
 * dziennik i globalny wyłącznik. To samo na prawdziwej bazie:
 * `tests/rls-flo-karty-kosztow.test.ts`.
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
import { offersApproval } from '@/lib/flo/approve-proposal';
import { proposalApprovalVersion } from '@/lib/flo/approval-version';
import type { FloDbClient } from '@/lib/flo/db-types';
import { factsFromPayload, fingerprintOf } from '@/lib/flo/fingerprint';
import {
  produceMissingDocs,
  type ExpenseMissingSources,
} from '@/lib/flo/functions/expense-missing-producer';
import { buildExpenseReviewProposal, buildOcrFailedProposal } from '@/lib/flo/functions/expense-review';
import { buildRuleProposal, productionRuleLearningSources, proposeRuleAfterReview } from '@/lib/flo/functions/expense-rules';
import { buildChaseProposal } from '@/lib/flo/functions/payment-chase';
import { buildInvoiceConfirmProposal } from '@/lib/flo/functions/payment-confirm';
import { getFloHandler, registeredFloKinds } from '@/lib/flo/handlers';
import { readState } from '@/lib/flo/fingerprint';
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
  id,
  tenant_id: TENANT,
  source: 'ocr_photo',
  ksef_invoice_id: null,
  seller_name: 'Sklep Biurowy',
  seller_nip: null,
  gross_amount: 100,
  issue_date: '2026-11-10',
  kpir_column: 'col_13',
  category_label: 'biurowe',
  is_reviewed: false,
  is_deductible: true,
  ...pola,
});

/** Trzy miesiące tego samego abonamentu, w listopadzie dokumentu nie ma. */
const abonament: ExpenseMissingSources = {
  readRecentExpenses: async () =>
    ['08', '09', '10'].map((mm) => ({
      id: `hosting-${mm}`,
      sellerName: 'Hosting Testowy',
      grossAmount: 49,
      issueDate: `2026-${mm}-05`,
    })),
};

function kartaPrzegladu(waluta = 'PLN') {
  return buildExpenseReviewProposal({
    tenantId: TENANT,
    expenseId: 'exp-1',
    ocrJobId: 'ocr-1',
    facts: {
      sellerName: 'Sklep Biurowy',
      sellerNip: null,
      netAmount: null,
      vatAmount: null,
      grossAmount: 100,
      issueDate: '2026-11-10',
      confidence: 0.97,
      categoryLabel: 'biurowe',
      amountCurrency: waluta,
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

const wiersz = (id: string) => db.tables.flo_proposals.find((row) => row.id === id)!;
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

    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });

    expect(db.tables.expenses[0]).toMatchObject({ id: 'exp-1', is_reviewed: true });
    expect(wiersz(karta.id).status).toBe('done');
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

    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });
    expect(db.tables.categorization_rules).toHaveLength(1);
    expect(db.tables.categorization_rules[0]).toMatchObject({
      tenant_id: TENANT,
      match_type: 'name_exact',
      match_value: 'Sklep Biurowy',
      kpir_column: 'col_13',
      min_amount: 40,
      max_amount: 250,
    });
    expect(wiersz(karta.id).status).toBe('done');
    expect(await listProposals()).toEqual([]);

    // Ta sama odpowiedź drugi raz: „zrobione”, ale bez drugiej reguły i drugiej decyzji.
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });
    expect(db.tables.categorization_rules).toHaveLength(1);
    expect(decyzja('expense.rule')).toMatchObject({ accepted: 1 });

    // Inna odpowiedź na zamkniętą kartę: odrzucona.
    await dismissProposal(karta.id, 'not_now');
    expect(wiersz(karta.id).status).toBe('done');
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
    await utworz[kind]();
    const karta = await otwartaKarta(kind);
    await dismissProposal(karta.id, 'not_now');

    expect(await approveProposal(karta.id, karta.approvalVersion!)).toMatchObject({ ok: false, reason: 'expired' });
    expect(wiersz(karta.id).status).toBe('dismissed');
    expect(db.tables.expenses[0]!.is_reviewed).toBe(false);
    expect(db.tables.categorization_rules).toHaveLength(0);
    expect(decyzja(kind)).toBeUndefined();
  });

  it('dwa równoległe odrzucenia tej samej karty zapisują jedną decyzję', async () => {
    await utworz['expense.missing']();
    const karta = await otwartaKarta('expense.missing');
    await Promise.all([dismissProposal(karta.id, 'not_now'), dismissProposal(karta.id, 'not_now')]);
    expect(decyzja('expense.missing:2026-11')).toMatchObject({ dismissed: 1, muted_until: null });
  });

  it('karty w trakcie wykonania nie da się odrzucić', async () => {
    await utworz['expense.review']();
    const karta = await otwartaKarta('expense.review');
    wiersz(karta.id).status = 'executing';
    await dismissProposal(karta.id, 'not_now');
    expect(wiersz(karta.id).status).toBe('executing');
    expect(db.tables.flo_decisions).toHaveLength(0);
  });

  it('nieudany zapis decyzji oddaje kartę, więc odpowiedź można powtórzyć', async () => {
    await utworz['expense.missing']();
    const karta = await otwartaKarta('expense.missing');
    const zdrowa = db.client;
    m.client = {
      ...(zdrowa as object),
      from: (table: string) => {
        const tabela = zdrowa.from(table as 'flo_decisions');
        return table === 'flo_decisions'
          ? { ...tabela, upsert: async () => ({ error: { message: 'baza niedostępna' } }) }
          : tabela;
      },
    };
    await expect(dismissProposal(karta.id, 'never')).rejects.toThrow('baza niedostępna');
    expect(wiersz(karta.id)).toMatchObject({ status: 'open', dismissed_reason: null });

    m.client = zdrowa;
    await dismissProposal(karta.id, 'never');
    expect(wiersz(karta.id)).toMatchObject({ status: 'dismissed', dismissed_reason: 'never' });
    expect(decyzja('expense.missing')?.muted_until).toEqual(expect.any(String));
  });
});

describe('karta bez przycisku zgody nie przyjmuje zgody', () => {
  it('koszt bez kursu waluty: „Zgadza się” wysłane do serwera nie oznacza kosztu', async () => {
    db.tables.expenses[0]!.is_deductible = false;
    await createProposal(kartaPrzegladu('EUR'));
    const karta = await otwartaKarta('expense.review');
    expect(karta.primary).toMatchObject({ intent: 'open', label: 'Uzupełnij kwotę w złotych' });

    const wynik = await approveProposal(karta.id, karta.approvalVersion!);
    expect(wynik).toMatchObject({ ok: false, reason: 'blocked' });
    expect(db.tables.expenses[0]!.is_reviewed).toBe(false);
    expect(wiersz(karta.id).status).toBe('open');
    expect(db.tables.flo_approvals).toHaveLength(0);
  });

  it.each([
    ['nieudany odczyt zdjęcia', async () => createProposal(buildOcrFailedProposal(TENANT, 'ocr-9', NOW))],
    ['brakujący dokument', async () => utworz['expense.missing']()],
  ])('%s: zgoda odmówiona bez żetonu, karta zostaje otwarta', async (_nazwa, przygotuj) => {
    await przygotuj();
    const [karta] = await listProposals();
    expect(await approveProposal(karta!.id, karta!.approvalVersion!)).toMatchObject({ ok: false, reason: 'blocked' });
    expect(wiersz(karta!.id).status).toBe('open');
    expect(db.tables.flo_approvals).toHaveLength(0);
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
    expect(db.tables.flo_approvals).toHaveLength(0);
    expect(db.tables.expenses[0]!.is_reviewed).toBe(false);
    expect(wiersz('karta-x').status).toBe('open');
  });

  it('druga akcja „correct” przechodzi przez bramkę, a rodzaj bez wykonawcy niczego nie wykonuje', async () => {
    db.tables.flo_kind_flags.push({ tenant_id: TENANT, kind: 'accountant.package', enabled: true, reason: 'test' });
    const payload = { primaryIntent: 'open', secondary: [{ label: 'Nie zaimportowało się', intent: 'correct' }] };
    const wersja = dodaj({ kind: 'accountant.package', payload, fingerprint: fingerprintOf(factsFromPayload(payload)) });
    const wynik = await approveProposal('karta-x', wersja);
    expect(wynik).toMatchObject({ ok: false, reason: 'blocked', message: expect.stringContaining('nie umiem wykonać') });
    expect(wiersz('karta-x').status).toBe('open');
  });
});

describe('zapis reguły jest odporny na ponowienie', () => {
  const regula = (pola: Record<string, unknown> = {}) => ({
    id: 'regula-1', tenant_id: TENANT, match_type: 'name_exact', match_value: 'Sklep Biurowy',
    kpir_column: 'col_13', category_label: 'biurowe', min_amount: 40, max_amount: 250, ...pola,
  });

  it('wykonanie przerwane po zapisie reguły: ponowna zgoda kończy kartę, reguła jest jedna', async () => {
    await utworz['expense.rule']();
    const karta = await otwartaKarta('expense.rule');
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });
    // Proces padł przed zamknięciem karty, puls podniósł ją do „zatwierdzona”.
    wiersz(karta.id).status = 'approved';

    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });
    expect(wiersz(karta.id).status).toBe('done');
    expect(db.tables.categorization_rules).toHaveLength(1);
  });

  it('karta zatwierdzona z zapisaną regułą: „Nie teraz” i „Nigdy” niczego nie zmieniają', async () => {
    await utworz['expense.rule']();
    const karta = await otwartaKarta('expense.rule');
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });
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
    const karta = buildRuleProposal({
      tenantId: TENANT, sellerName: 'Sklep', sellerNip: null, categoryLabel: 'biurowe', kpirColumn: 'col_13',
      amounts: [kwota, kwota], now: NOW,
    })!;
    expect(karta.payload).toMatchObject({ minAmount: min, maxAmount: max });
    expect(karta.body).toContain(`od ${formatPlnPlain(min)} do ${formatPlnPlain(max)}`);
  });

  it('taka sama reguła dodana przed zgodą: sukces bez drugiego wiersza', async () => {
    await utworz['expense.rule']();
    const karta = await otwartaKarta('expense.rule');
    db.tables.categorization_rules.push(regula());
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });
    expect(db.tables.categorization_rules).toEqual([regula()]);
  });

  it.each([
    ['inna kolumna', { kpir_column: 'col_10' }],
    ['inna kategoria', { category_label: 'towary' }],
    ['reguła z innymi widełkami', { max_amount: 5000 }],
    ['reguła różna o grosz', { min_amount: 40.01 }],
    ['reguła bez widełek', { min_amount: null, max_amount: null }],
  ])('%s dodana przed zgodą: karta nieaktualna ze zdaniem, reguła bez zmian', async (_nazwa, pola) => {
    await utworz['expense.rule']();
    const karta = await otwartaKarta('expense.rule');
    db.tables.categorization_rules.push(regula(pola));
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({
      ok: false, reason: 'stale', message: 'Ten sprzedawca ma już inną regułę, więc niczego nie zmieniłem.',
    });
    expect(wiersz(karta.id)).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
    expect(db.tables.categorization_rules).toEqual([regula(pola)]);
  });

  it.each([
    ['inna kolumna', { kpir_column: 'col_10' }],
    ['reguła bez widełek', { min_amount: null, max_amount: null }],
  ])('wykonawca sam nie nadpisuje innej reguły, gdy wyścig ominął sprawdzenie: %s', async (_nazwa, pola) => {
    await utworz['expense.rule']();
    const karta = await otwartaKarta('expense.rule');
    db.tables.categorization_rules.push(regula(pola));
    const proposal = wiersz(karta.id) as never;
    await expect(
      getFloHandler('expense.rule')!({ proposal, userId: 'user-1', approvalId: 'a', snapshot: {} }),
    ).rejects.toThrow('inną regułę');
    expect(db.tables.categorization_rules).toHaveLength(1);
  });
});

describe('wyścigi i przerwane wykonanie', () => {
  /** Uruchamia `zdarzenie` przy pierwszym odczycie tabeli, czyli w środku trwającej zgody. */
  function wtracie(tabelaZdarzenia: string, zdarzenie: () => void) {
    const zdrowa = db.client;
    let bylo = false;
    m.client = {
      ...(zdrowa as object),
      from: (table: string) => {
        if (table === tabelaZdarzenia && !bylo) {
          bylo = true;
          zdarzenie();
        }
        return zdrowa.from(table as 'flo_decisions');
      },
    };
  }

  it('druga zgoda, która zaczęła się przed końcem pierwszej, nie przestawia wykonanej karty na wygasłą', async () => {
    await utworz['expense.review']();
    const karta = await otwartaKarta('expense.review');
    wtracie('flo_kind_flags', () => {
      Object.assign(db.tables.expenses.find((e) => e.id === 'exp-1')!, { is_reviewed: true });
      wiersz(karta.id).status = 'done';
    });
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });
    expect(wiersz(karta.id)).toMatchObject({ status: 'done' });
    expect(wiersz(karta.id).dismissed_reason ?? null).toBeNull();
  });

  it('karta odrzucona w trakcie zgody zostaje odrzucona, a zgoda dostaje odmowę', async () => {
    await utworz['expense.review']();
    const karta = await otwartaKarta('expense.review');
    wtracie('flo_kind_flags', () => {
      Object.assign(db.tables.expenses.find((e) => e.id === 'exp-1')!, { gross_amount: 999 });
      Object.assign(wiersz(karta.id), { status: 'dismissed', dismissed_reason: 'not_now' });
    });
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toMatchObject({ ok: false, reason: 'blocked' });
    expect(wiersz(karta.id)).toMatchObject({ status: 'dismissed', dismissed_reason: 'not_now' });
  });

  it('przegląd przerwany po zapisie kosztu: ponowna zgoda kończy kartę i zapisuje decyzję', async () => {
    await utworz['expense.review']();
    const karta = await otwartaKarta('expense.review');
    db.tables.expenses.find((e) => e.id === 'exp-1')!.is_reviewed = true;
    wiersz(karta.id).status = 'approved';

    expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });
    expect(wiersz(karta.id).status).toBe('done');
    expect(decyzja('expense.review')).toMatchObject({ accepted: 1 });
  });

  it('otwarta karta kosztu przejrzanego ręcznie dalej jest nieaktualna, a zatwierdzona po zmianie kwoty też', async () => {
    await utworz['expense.review']();
    const karta = await otwartaKarta('expense.review');
    const koszt = db.tables.expenses.find((e) => e.id === 'exp-1')!;
    Object.assign(koszt, { is_reviewed: true, gross_amount: 999 });
    wiersz(karta.id).status = 'approved';
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toMatchObject({ ok: false, reason: 'stale' });

    Object.assign(koszt, { gross_amount: 100 });
    wiersz(karta.id).status = 'open';
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toMatchObject({ ok: false, reason: 'stale' });
  });

  it.each(['expense.review', 'expense.rule'] as const)(
    '%s: „Wstrzymaj” nie otwiera karty, której skutek jest w bazie, a bez skutku otwiera',
    async (kind) => {
      await utworz[kind]();
      const karta = await otwartaKarta(kind);
      wiersz(karta.id).status = 'approved';
      await cancelScheduled(karta.id);
      expect(wiersz(karta.id).status).toBe('open');

      expect(await approveProposal(karta.id, karta.approvalVersion!)).toEqual({ ok: true });
      wiersz(karta.id).status = 'approved';
      await cancelScheduled(karta.id);
      await dismissProposal(karta.id, 'never');
      expect(wiersz(karta.id).status).toBe('approved');
    },
  );

  it('ta sama nazwa w innym zapisie to ten sam sprzedawca: inna reguła unieważnia kartę', async () => {
    await utworz['expense.rule']();
    const karta = await otwartaKarta('expense.rule');
    db.tables.categorization_rules.push({
      id: 'regula-x', tenant_id: TENANT, match_type: 'name_exact', match_value: 'SKLEP  Biurowy ', kpir_column: 'col_10',
      category_label: 'towary', min_amount: null, max_amount: null,
    });
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toMatchObject({ ok: false, reason: 'stale' });
    expect(db.tables.categorization_rules).toHaveLength(1);
  });

  it('karta z NIP widzi też inną regułę po nazwie tego sprzedawcy', async () => {
    const payload = {
      sellerName: 'Sklep Biurowy', sellerNip: '1234567890', kpirColumn: 'col_13', categoryLabel: 'biurowe',
      minAmount: 40, maxAmount: 250,
    };
    expect((await readState('expense.rule', payload, TENANT)).facts.otherRule).toBeUndefined();
    db.tables.categorization_rules.push({
      id: 'regula-n', tenant_id: TENANT, match_type: 'name_exact', match_value: 'sklep biurowy', kpir_column: 'col_10',
      category_label: 'towary', min_amount: null, max_amount: null,
    });
    expect((await readState('expense.rule', payload, TENANT)).facts.otherRule).toBe('regula-n');
  });

  it('kwota w euro bez kursu nie wchodzi do widełek w złotych', async () => {
    for (const e of db.tables.expenses.filter((x) => x.id !== 'exp-1')) {
      Object.assign(e, { gross_amount: 1000, currency: 'EUR' });
    }
    expect(await utworz['expense.rule']()).toBe('too_few');

    db.tables.expenses.push({ ...db.tables.expenses.find((e) => e.id === 'exp-1')!, id: 'exp-pln' });
    expect(await utworz['expense.rule']()).toBe('created');
    expect((await otwartaKarta('expense.rule')).body).toContain('od 40,00 zł do 250,00 zł');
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
    'expense.rule': () => [
      buildRuleProposal({
        tenantId: TENANT, sellerName: 'Sklep', sellerNip: '1234567890', categoryLabel: 'biurowe', kpirColumn: 'col_13',
        amounts: [100, 100], now: NOW,
      })!,
    ],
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
    expect(registeredFloKinds().sort()).toEqual(Object.keys(KARTY).sort());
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
    db.tables.flo_kind_flags.find((row) => row.kind === kind)!.enabled = false;
    expect(await utworz[kind]()).toBe('disabled');
    expect(db.tables.flo_proposals).toHaveLength(0);
    expect(db.tables.flo_shadow).toHaveLength(0);
  });

  it.each(KINDS)('%s: killFloAgent wygrywa z wpisem operatora', async (kind) => {
    m.kill = true;
    expect(await utworz[kind]()).toBe('disabled');
    expect(db.tables.flo_proposals).toHaveLength(0);
    expect(db.tables.flo_shadow).toHaveLength(0);
  });

  it.each(KINDS)('%s: bez wpisu i bez wiersza kanarka zostaje tylko ślad w trybie cichym', async (kind) => {
    db.tables.flo_kind_flags.length = 0;
    expect(await utworz[kind]()).toBe('disabled');
    expect(db.tables.flo_proposals).toHaveLength(0);
    expect(db.tables.flo_shadow).toHaveLength(1);
  });

  it('wyłączenie po utworzeniu blokuje też zgodę na kartę, która już stoi', async () => {
    await utworz['expense.review']();
    const karta = await otwartaKarta('expense.review');
    m.kill = true;
    expect(await approveProposal(karta.id, karta.approvalVersion!)).toMatchObject({ ok: false, reason: 'blocked' });
    expect(db.tables.expenses[0]!.is_reviewed).toBe(false);
  });
});
