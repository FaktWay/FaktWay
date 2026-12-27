import { describe, expect, it, vi } from 'vitest';

const bazaKosztow = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => bazaKosztow.client }));

import {
  collectSellerAmounts,
  LEARN_AFTER_OCCURRENCES,
  productionRuleLearningSources,
  proposeRuleAfterReview,
  type ReviewedExpense,
  type RuleLearningSources,
  type SellerExpense,
} from '@/lib/flo/functions/expense-rules';

import { readSellerHistory } from '@/lib/flo/functions/expense-review';
import { classifyByExactName } from '@/lib/categorization/name-rule';
import { classifyByNip } from '@/lib/categorization/rule-engine';
import { ruleKeyOf } from '@/lib/flo/fingerprint';
import { withPlnConfirmation } from '@/lib/expenses/ocr-currency-review';
import { costInPln } from '@/lib/ocr/currency';

import { createFakeDb } from './flo-fake-db';
import { memoryClient } from './helpers/baza-w-pamieci';

/**
 * W-03 — pytanie o regułę po potwierdzeniu kategorii (plan FLO 2, K1.8).
 *
 * Reguła księguje sama, cicho i przez wiele miesięcy, więc najważniejsze testy
 * w tym pliku dotyczą sytuacji, w których agent ma MILCZEĆ: sprzedawca
 * księgowany raz tak, raz inaczej, reguła już istniejąca i konto poza kanarkiem.
 */

const NOW = new Date('2026-09-23T10:00:00.000Z');
const TENANT = 'ten-1';
const EXPENSE = 'exp-2';

function alphaFlag(tenantId = TENANT) {
  return { tenant_id: tenantId, kind: 'expense.rule', enabled: true, reason: 'alfa W-03' };
}

function reviewed(overrides: Partial<ReviewedExpense> = {}): ReviewedExpense {
  return {
    sellerName: 'Adobe',
    sellerNip: null,
    kpirColumn: 'col_13',
    categoryLabel: 'oprogramowanie',
    ...overrides,
  };
}

function sources(overrides: Partial<RuleLearningSources> = {}) {
  const calls = { expense: 0, history: 0, rules: 0 };
  const value: RuleLearningSources = {
    readReviewedExpense: async () => {
      calls.expense++;
      return reviewed();
    },
    readSellerExpenses: async () => {
      calls.history++;
      return [
        { grossAmount: 100, kpirColumn: 'col_13' },
        { grossAmount: 120, kpirColumn: 'col_13' },
      ] satisfies SellerExpense[];
    },
    hasRuleFor: async () => {
      calls.rules++;
      return false;
    },
    readGlobalKill: async () => false,
    ...overrides,
  };
  return { value, calls };
}

// ═══════════════════════════════════════════════════════════════
// Funkcja czysta
// ═══════════════════════════════════════════════════════════════

describe('W-03 — kwoty i spójność historii sprzedawcy', () => {
  it('kwoty ze wszystkich dokumentów, także jeszcze nieprzejrzanych', () => {
    const { amounts, mixed } = collectSellerAmounts(
      [
        { grossAmount: 100, kpirColumn: 'col_13' },
        { grossAmount: 140, kpirColumn: null },
        { grossAmount: 0, kpirColumn: null },
      ],
      'col_13',
    );

    expect(amounts).toEqual([100, 140]);
    expect(mixed).toBe(false);
  });

  it('AWARIA: ten sam sprzedawca księgowany różnie to historia niespójna', () => {
    // Reguła z takiej historii zgadywałaby, które z dwóch księgowań jest tym
    // właściwym — i myliłaby się cicho, przez miesiące.
    const { mixed } = collectSellerAmounts(
      [
        { grossAmount: 100, kpirColumn: 'col_13' },
        { grossAmount: 120, kpirColumn: 'col_10' },
      ],
      'col_13',
    );

    expect(mixed).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════
// Producent
// ═══════════════════════════════════════════════════════════════

describe('W-03 — kiedy agent pyta o regułę', () => {
  it('drugi koszt tego sprzedawcy: pytanie z widełkami i dwiema odpowiedziami', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });

    const outcome = await proposeRuleAfterReview(
      TENANT,
      EXPENSE,
      NOW,
      db.client,
      sources().value,
    );

    expect(outcome).toBe('created');
    expect(db.tables.flo_proposals).toHaveLength(1);

    const row = db.tables.flo_proposals[0]!;
    expect(row.topic_key).toBe('expense.rule:Adobe');
    expect(row.title).toContain('Adobe');

    const payload = row.payload as Record<string, unknown>;
    // Widełki: 100/2,5 do 120×2,5 — zakup innej klasy i tak zapyta.
    expect(payload.minAmount).toBe(40);
    expect(payload.maxAmount).toBe(300);
    expect(payload.primaryLabel).toBe('Tak, zawsze tak księguj');
    expect(payload.secondary).toEqual([
      { label: 'Pytaj za każdym razem', intent: 'dismiss' },
    ]);
  });

  it('pierwszy koszt sprzedawcy: milczymy', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });

    const outcome = await proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, {
      ...sources().value,
      readSellerExpenses: async () => [{ grossAmount: 100, kpirColumn: 'col_13' }],
    });

    expect(outcome).toBe('too_few');
    expect(LEARN_AFTER_OCCURRENCES).toBe(2);
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('AWARIA: sprzedawca księgowany różnie — nie proponujemy reguły', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });

    const outcome = await proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, {
      ...sources().value,
      readSellerExpenses: async () => [
        { grossAmount: 100, kpirColumn: 'col_13' },
        { grossAmount: 2000, kpirColumn: 'col_10' },
      ],
    });

    expect(outcome).toBe('mixed_history');
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('reguła dla tego sprzedawcy już istnieje: nie pytamy i nie czytamy historii', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });
    const src = sources({ hasRuleFor: async () => true });

    const outcome = await proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, src.value);

    expect(outcome).toBe('rule_exists');
    expect(src.calls.history).toBe(0);
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('szuka reguły po NIP-ie ORAZ po nazwie', async () => {
    // Reguła mogła powstać, gdy sprzedawca nie miał jeszcze odczytanego NIP-u.
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });
    const asked: unknown[] = [];

    await proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, {
      ...sources().value,
      readReviewedExpense: async () => reviewed({ sellerNip: '1234567890' }),
      hasRuleFor: async (_tenantId, seller) => {
        asked.push({ nip: seller.sellerNip, nazwa: seller.sellerName });
        return false;
      },
    });

    expect(asked[0]).toEqual({ nip: '1234567890', nazwa: 'Adobe' });
    expect(db.tables.flo_proposals[0]!.topic_key).toBe('expense.rule:1234567890');
  });

  it('koszt bez kategorii: nie ma czego utrwalać', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });

    const outcome = await proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, {
      ...sources().value,
      readReviewedExpense: async () => reviewed({ kpirColumn: '' }),
    });

    expect(outcome).toBe('no_category');
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('koszt spoza konta: odmowa bez śladu', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });

    const outcome = await proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, {
      ...sources().value,
      readReviewedExpense: async () => null,
    });

    expect(outcome).toBe('missing');
    expect(db.tables.flo_proposals).toHaveLength(0);
  });
});

describe('W-03 — bramki', () => {
  it('konto poza kanarkiem: liczymy do trybu cichego, klient nie dostaje karty', async () => {
    // Tak wygląda dziś każde konto na produkcji: `flo_rollout` jest puste.
    // Do 24.09 ten test brzmiał „konto poza kanarkiem: nic nie czytamy"
    // i pilnował BŁĘDU: bramka przed odczytem wycinała też kanarka, więc tryb
    // cichy nie zapisał dla tej reguły ani jednego wpisu. Konto poza
    // kanarkiem ma liczyć — klient nie dostaje karty, operator dostaje wpis.
    const db = createFakeDb();
    const src = sources();

    const outcome = await proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, src.value);

    expect(outcome).not.toBe('created');
    expect(src.calls.expense + src.calls.history + src.calls.rules).toBeGreaterThan(0);
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('konto wypisane przez operatora: kosztów nawet nie czytamy', async () => {
    const db = createFakeDb({ flo_kind_flags: [{ tenant_id: TENANT, kind: 'expense.rule', enabled: false, reason: 'klient poprosił' }] });
    const src = sources();

    const outcome = await proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, src.value);

    expect(outcome).toBe('disabled');
    expect(src.calls).toEqual({ expense: 0, history: 0, rules: 0 });
  });

  it('„nigdy więcej takich": cisza bez odczytu', async () => {
    const db = createFakeDb({
      flo_kind_flags: [alphaFlag()],
      flo_decisions: [
        {
          tenant_id: TENANT,
          kind: 'expense.rule',
          accepted: 0,
          dismissed: 2,
          muted_until: '2026-12-01T00:00:00.000Z',
        },
      ],
    });
    const src = sources();

    const outcome = await proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, src.value);

    expect(outcome).toBe('disabled');
    expect(src.calls.expense).toBe(0);
  });
});

describe('widełki liczą się tylko ze złotych (Z-006)', () => {
  /** Koszt 100 euro przeliczony i zapisany tak, jak robi to odczyt dokumentu. */
  const przeliczony = () => {
    const wynik = costInPln(
      { currency: 'EUR', net_amount: 100, vat_amount: 0, gross_amount: 100 },
      '2026-11-10',
      { found: true, rate: { currency: 'EUR', mid: 4.2, tableNo: '217/A/NBP/2026', effectiveDate: '2026-11-09' }, gapDays: 1 },
    );
    if (wynik.kind !== 'pln') throw new Error('brak kursu');
    return { gross_amount: wynik.gross, ocr_extracted_data: JSON.parse(JSON.stringify({ currency: 'EUR', fx: wynik.fx })) };
  };
  const koszt = (id: string, pola: Record<string, unknown> = {}) => ({
    id, tenant_id: TENANT, seller_name: 'Adobe', seller_nip: null, gross_amount: 100, kpir_column: 'col_13',
    category_label: 'oprogramowanie', ...pola,
  });
  const zapytaj = async (...expenses: Record<string, unknown>[]) => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()], expenses });
    bazaKosztow.client = db.client;
    const outcome = await proposeRuleAfterReview(TENANT, 'k1', NOW, db.client, {
      ...productionRuleLearningSources(),
      hasRuleFor: async () => false,
      readGlobalKill: async () => false,
    });
    return { outcome, payload: db.tables.flo_proposals[0]?.payload as Record<string, unknown> | undefined };
  };

  it('tysiąc euro bez kursu nie jest tysiącem złotych: ani nie poszerza widełek, ani nie liczy się jako drugi koszt', async () => {
    const euro = koszt('k2', { gross_amount: 1000, ocr_extracted_data: { currency: 'EUR' } });
    expect((await zapytaj(koszt('k1'), euro)).outcome).toBe('too_few');

    const trzy = await zapytaj(koszt('k1'), euro, koszt('k3'));
    expect(trzy.outcome).toBe('created');
    expect(trzy.payload).toMatchObject({ minAmount: 40, maxAmount: 250 });
  });

  it.each([
    ['z kursem zapisanym przez odczyt dokumentu', przeliczony()],
    ['ze złotymi potwierdzonymi przez klienta', {
      gross_amount: 420, ocr_extracted_data: withPlnConfirmation({ currency: 'EUR' }, 'user-1', NOW.toISOString()),
    }],
  ])('koszt w euro %s jest już w złotych i się liczy', async (_nazwa, pola) => {
    const wynik = await zapytaj(koszt('k1'), koszt('k2', pola));
    expect(wynik.payload).toMatchObject({ minAmount: 40, maxAmount: 1050 });
    expect((await readSellerHistory(TENANT, 'Adobe')).entries?.map((e) => e.grossPln)).toEqual([100, 420]);
  });

  it.each([
    ['pusty kurs', { fx: {} }],
    ['kurs zerowy', { fx: { mid: 0 } }],
    ['puste potwierdzenie', { pln_confirmation: {} }],
    ['tablica zamiast potwierdzenia', { pln_confirmation: [1] }],
  ])('%s nie dowodzi złotych: ani w widełkach, ani w historii sprzedawcy', async (_nazwa, pola) => {
    const pusty = koszt('k2', { gross_amount: 1000, ocr_extracted_data: { currency: 'EUR', ...pola } });
    expect((await zapytaj(koszt('k1'), pusty)).outcome).toBe('too_few');
    expect(await readSellerHistory(TENANT, 'Adobe')).toMatchObject({ count: 2, medianGross: 100 });
  });

  it('euro bez kursu w innej kolumnie księgi dalej znaczy: sprzedawca bywa księgowany różnie', async () => {
    const wynik = await zapytaj(koszt('k1'), koszt('k3'), koszt('k2', { ocr_extracted_data: { currency: 'EUR' }, kpir_column: 'col_10' }));
    expect(wynik.outcome).toBe('mixed_history');
  });
});

describe('po „Zawsze tak” z telefonu to samo pytanie nie wraca (Z-151)', () => {
  const CHWILA = '2026-09-20T10:00:00.000Z';
  /** Karta z odpowiedzią i zgodą, która ją zamknęła; `input` jest w migawce zgody, jak zapisuje ją `approveFloProposal`. */
  function odpowiedz(input: object | null, pola: Record<string, unknown> = {}, ladunek: Record<string, unknown> = {}) {
    return createFakeDb({
      flo_kind_flags: [alphaFlag()],
      flo_proposals: [{
        id: 'stara', tenant_id: TENANT, kind: 'expense.rule', topic_key: 'expense.rule:Adobe', status: 'done', executed_at: CHWILA,
        payload: { sellerName: 'Adobe', sellerNip: null, kpirColumn: 'col_13', categoryLabel: 'oprogramowanie', ...ladunek }, ...pola,
      }],
      // Baza oddaje tę samą chwilę w innym zapisie.
      flo_approvals: [{ id: 'z-1', proposal_id: 'stara', tenant_id: TENANT, consumed_at: '2026-09-20T10:00:00+00:00', snapshot: { input } }],
    });
  }
  const zapytaj = (db: ReturnType<typeof createFakeDb>, koszt: Partial<ReviewedExpense> = {}) =>
    proposeRuleAfterReview(TENANT, EXPENSE, NOW, db.client, sources({ readReviewedExpense: async () => reviewed(koszt) }).value);
  const TAK = { value: 'zawsze_tak' };

  it('dwa następne potwierdzone koszty tego sprzedawcy w tej kategorii: żadnego pytania', async () => {
    const db = odpowiedz(TAK);
    for (let i = 0; i < 2; i++) expect(await zapytaj(db)).toBe('answered');
    expect(db.tables.flo_proposals).toHaveLength(1);
  });

  it('ten sam sprzedawca z odczytanym później NIP-em i inną wielkością liter: dalej bez pytania', async () => {
    expect(await zapytaj(odpowiedz(TAK), { sellerNip: '1234567890', sellerName: 'ADOBE' })).toBe('answered');
    expect(await zapytaj(odpowiedz(TAK, {}, { sellerNip: '1234567890', sellerName: 'Adobe Sp. z o.o.' }), { sellerNip: '123-456-78-90' })).toBe('answered');
  });

  it.each<[string, object | null, Record<string, unknown>, Partial<ReviewedExpense>]>([
    ['inna kategoria', TAK, {}, { categoryLabel: 'reklama' }],
    ['inna kolumna KPiR', TAK, { payload: { sellerName: 'Adobe', sellerNip: null, kpirColumn: 'col_10', categoryLabel: 'oprogramowanie' } }, {}],
    ['inny sprzedawca', TAK, {}, { sellerName: 'Figma' }],
    ['odpowiedź innej firmy', TAK, { tenant_id: 'ten-2' }, {}],
    ['„Pytaj za każdym razem” po zdjęciu ciszy', null, { status: 'dismissed', dismissed_reason: 'silence_subject', executed_at: null }, {}],
    // Zgoda ze strony tworzy regułę; gdy klient ją potem usunął, pytanie wraca jak dotąd.
    ['zgoda dana na stronie', null, {}, {}],
    ['zgoda z innej próby niż ta, która zamknęła kartę', TAK, { executed_at: '2026-09-21T10:00:00.000Z' }, {}],
  ])('%s: pytanie powstaje', async (_opis, input, pola, koszt) => {
    const db = odpowiedz(input, pola);
    expect(await zapytaj(db, koszt)).toBe('created');
    expect(db.tables.flo_proposals).toHaveLength(2);
  });
});

describe('dwaj sprzedawcy o tej samej nazwie i różnych NIP (Z-175)', () => {
  const PIERWSZY = '1234567890';
  const DRUGI = '5252241585';
  const CHWILA = '2026-09-20T10:00:00.000Z';
  const koszt = (id: string, seller_nip: string | null, gross_amount: number, pola: Record<string, unknown> = {}) => ({
    id, tenant_id: TENANT, seller_name: 'Apteka', seller_nip, gross_amount, kpir_column: 'col_13', category_label: 'Leki', ...pola,
  });
  /** Klient odpowiedział „Zawsze tak” przy koszcie z NIP `nipOdpowiedzi`, a teraz opisał koszt `k1`. */
  const zapytaj = async (nipOdpowiedzi: string | null, ...expenses: Record<string, unknown>[]) => {
    const db = createFakeDb({
      flo_kind_flags: [alphaFlag()], expenses,
      flo_proposals: [{
        id: 'stara', tenant_id: TENANT, kind: 'expense.rule', topic_key: `expense.rule:${nipOdpowiedzi ?? 'Apteka'}`, status: 'done', executed_at: CHWILA,
        payload: { sellerName: 'Apteka', sellerNip: nipOdpowiedzi, kpirColumn: 'col_13', categoryLabel: 'Leki' },
      }],
      flo_approvals: [{ id: 'z-1', proposal_id: 'stara', tenant_id: TENANT, consumed_at: CHWILA, snapshot: { input: { value: 'zawsze_tak' } } }],
    });
    bazaKosztow.client = db.client;
    const outcome = await proposeRuleAfterReview(TENANT, 'k1', NOW, db.client, { ...productionRuleLearningSources(), readGlobalKill: async () => false });
    return { outcome, nowe: db.tables.flo_proposals.slice(1) };
  };

  it('po „Zawsze tak” przy pierwszym dwa koszty drugiego dają pytanie z widełkami z kwot samego drugiego', async () => {
    const { outcome, nowe } = await zapytaj(
      PIERWSZY,
      // Pierwszy kupował drożej i bywał w innej kolumnie księgi.
      koszt('p1', PIERWSZY, 5000), koszt('p2', '123-456-78-90', 9000, { kpir_column: 'col_10' }),
      koszt('k1', DRUGI, 100), koszt('k2', '525-224-15-85', 120),
    );
    expect(outcome).toBe('created');
    expect(nowe).toMatchObject([{ topic_key: `expense.rule:${DRUGI}`, payload: { sellerNip: DRUGI, minAmount: 40, maxAmount: 300 } }]);
  });

  it('jeden koszt drugiego to za mało na pytanie, choć pierwszy ma ich wiele', async () => {
    expect((await zapytaj(PIERWSZY, koszt('p1', PIERWSZY, 100), koszt('p2', PIERWSZY, 120), koszt('k1', DRUGI, 100))).outcome).toBe('too_few');
  });

  it('koszty drugiego liczą się także za długą historią pierwszego', async () => {
    const pierwszego = Array.from({ length: 1200 }, (_, i) => koszt(`a${String(i).padStart(4, '0')}`, PIERWSZY, 5000));
    const { nowe } = await zapytaj(PIERWSZY, ...pierwszego, koszt('k1', DRUGI, 100), koszt('k2', DRUGI, 120));
    expect(nowe).toMatchObject([{ payload: { minAmount: 40, maxAmount: 300 } }]);
  });

  it.each<[string, string | null, Record<string, unknown>[]]>([
    ['ten sam NIP pod inną nazwą', PIERWSZY, ['k1', 'k2'].map((id) => koszt(id, PIERWSZY, 100, { seller_name: 'Apteka Pod Lwem' }))],
    ['koszt bez NIP', PIERWSZY, [koszt('k1', null, 100), koszt('k2', null, 120)]],
    ['numer, który nie jest polskim NIP', PIERWSZY, [koszt('k1', 'DE123456789', 100), koszt('k2', 'DE123456789', 120)]],
    ['odpowiedź przy koszcie bez NIP', null, [koszt('k1', DRUGI, 100), koszt('k2', DRUGI, 120)]],
  ])('%s: decyduje jak dotąd, pytania nie ma', async (_opis, nipOdpowiedzi, koszty) => {
    expect(await zapytaj(nipOdpowiedzi, ...koszty)).toEqual({ outcome: 'answered', nowe: [] });
  });

  // Zgoda na stronie zapisuje regułę pod `ruleKeyOf`: przy koszcie z NIP jest to sam NIP, bez nazwy, więc drugiego sprzedawcy nie obejmuje.
  describe('„Tak, zawsze tak księguj” na stronie przy pierwszym', () => {
    const REGULA = {
      id: 'r-1', tenant_id: TENANT, ...ruleKeyOf({ sellerName: 'Apteka', sellerNip: PIERWSZY }),
      kpir_column: 'col_13', category_label: 'Leki', min_amount: 40, max_amount: 300, hit_count: 0,
    };
    const poRegule = async (nip: string) => {
      const db = createFakeDb({ flo_kind_flags: [alphaFlag()], categorization_rules: [REGULA], expenses: [koszt('p1', PIERWSZY, 5000), koszt('k1', nip, 100), koszt('k2', nip, 120)] });
      bazaKosztow.client = db.client;
      const outcome = await proposeRuleAfterReview(TENANT, 'k1', NOW, db.client, { ...productionRuleLearningSources(), readGlobalKill: async () => false });
      return { outcome, karty: db.tables.flo_proposals };
    };

    it('drugi dostaje swoje pytanie, a pierwszy nie, bo regułę już ma', async () => {
      expect(await poRegule(DRUGI)).toMatchObject({ outcome: 'created', karty: [{ payload: { sellerNip: DRUGI, minAmount: 40, maxAmount: 300 } }] });
      expect(await poRegule(PIERWSZY)).toEqual({ outcome: 'rule_exists', karty: [] });
    });

    it('reguła pierwszego nie opisuje kosztów drugiego', async () => {
      bazaKosztow.client = memoryClient({ categorization_rules: [{ ...REGULA }], kpir_global_rules: [] });
      expect(await classifyByNip(TENANT, PIERWSZY, 100)).toMatchObject({ category_label: 'Leki', method: 'learned' });
      expect(await classifyByNip(TENANT, DRUGI, 100)).toBeNull();
      expect(await classifyByExactName(TENANT, 'Apteka', 100)).toBeNull();
    });
  });

  it('koszt bez NIP liczy się do historii obu sprzedawców, jak dotąd', async () => {
    const { nowe } = await zapytaj(PIERWSZY, koszt('k1', DRUGI, 100), koszt('k2', null, 200));
    expect(nowe).toMatchObject([{ payload: { minAmount: 40, maxAmount: 500 } }]);
  });
});
