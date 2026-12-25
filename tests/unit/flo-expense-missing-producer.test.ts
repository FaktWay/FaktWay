import { describe, expect, it } from 'vitest';

import {
  ASK_FROM_DAY,
  produceMissingDocs,
  runMissingDocsSweep,
  type ExpenseMissingSources,
} from '@/lib/flo/functions/expense-missing-producer';
import type { FloCardDecision } from '@/lib/flo/db-types';
import { closeProposal } from '@/lib/flo/decisions';
import type { ExpenseRecord } from '@/lib/flo/functions/expense-missing';
import { expireStale } from '@/lib/flo/proposals';
import { ruleRun, runFloTick } from '@/lib/flo/tick';

import { createFakeDb } from './flo-fake-db';

/**
 * W-04 w pulsie — „co miesiąc masz tu koszt, a w tym miesiącu nie widzę
 * dokumentu" (plan FLO 2, K1.9).
 *
 * Najważniejsze testy dotyczą milczenia: przed dziesiątym dniem miesiąca,
 * gdy dokument już jest, i gdy dokument się znalazł po pokazaniu karty.
 */

/** 15 września 2026, 07:30 w Warszawie — puls po dziesiątym dniu miesiąca. */
const NOW = new Date('2026-09-15T05:30:00.000Z');
const TENANT = 'ten-1';
const TOPIC = 'expense.missing:2026-09';

function alphaFlag(tenantId = TENANT) {
  return {
    tenant_id: tenantId,
    kind: 'expense.missing',
    enabled: true,
    reason: 'alfa W-04',
  };
}

/** Hosting co miesiąc: czerwiec, lipiec, sierpień — i cisza we wrześniu. */
function hostingHistory(): ExpenseRecord[] {
  return [
    { id: 'e1', sellerName: 'OVH', grossAmount: 49, currency: 'PLN', issueDate: '2026-06-05' },
    { id: 'e2', sellerName: 'OVH', grossAmount: 49, currency: 'PLN', issueDate: '2026-07-05' },
    { id: 'e3', sellerName: 'OVH', grossAmount: 49, currency: 'PLN', issueDate: '2026-08-05' },
  ];
}

function sources(expenses: ExpenseRecord[] = hostingHistory()) {
  const calls = { expenses: 0 };
  const value: ExpenseMissingSources = {
    readRecentExpenses: async () => {
      calls.expenses++;
      return expenses;
    },
    readGlobalKill: async () => false,
  };
  return { value, calls };
}

function liveCard(overrides: Record<string, unknown> = {}) {
  return {
    id: 'card-1',
    tenant_id: TENANT,
    kind: 'expense.missing',
    topic_key: TOPIC,
    status: 'open',
    expires_at: '2026-10-06T00:00:00.000Z',
    dismissed_reason: null,
    ...overrides,
  };
}

// ═══════════════════════════════════════════════════════════════
// Kiedy milczymy
// ═══════════════════════════════════════════════════════════════

describe('W-04 — kiedy agent milczy', () => {
  it('przed dziesiątym dniem miesiąca: nie pytamy i nic nie czytamy', async () => {
    // Faktura za hosting potrafi przyjść piątego. Pytanie pierwszego byłoby
    // nagabywaniem o coś, co jest w drodze.
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });
    const src = sources();

    const result = await produceMissingDocs(
      TENANT,
      new Date('2026-09-09T05:30:00.000Z'),
      db.client,
      src.value,
    );

    expect(result.outcome).toBe('too_early');
    expect(ASK_FROM_DAY).toBe(10);
    expect(src.calls.expenses).toBe(0);
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('dokument za ten miesiąc już jest: cisza', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });

    const result = await produceMissingDocs(
      TENANT,
      NOW,
      db.client,
      sources([
        ...hostingHistory(),
        { id: 'e4', sellerName: 'OVH', grossAmount: 49, currency: 'PLN', issueDate: '2026-09-04' },
      ]).value,
    );

    expect(result.outcome).toBe('nothing');
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('konto poza kanarkiem: liczymy do trybu cichego, klient nie dostaje karty', async () => {
    // Do 24.09 ten test brzmiał „konto poza kanarkiem: nic nie czytamy"
    // i pilnował BŁĘDU: bramka przed odczytem wycinała też kanarka, więc tryb
    // cichy nie zapisał dla tej reguły ani jednego wpisu. Konto poza
    // kanarkiem ma liczyć — klient nie dostaje karty, operator dostaje wpis.
    const db = createFakeDb();
    const src = sources();

    const result = await produceMissingDocs(TENANT, NOW, db.client, src.value);

    expect(result.outcome).not.toBe('created');
    expect(src.calls.expenses).toBeGreaterThan(0);
    expect(db.tables.flo_proposals).toHaveLength(0);
  });

  it('konto wypisane przez operatora: kosztów nawet nie czytamy', async () => {
    const db = createFakeDb({ flo_kind_flags: [{ tenant_id: TENANT, kind: 'expense.missing', enabled: false, reason: 'klient poprosił' }] });
    const src = sources();

    const result = await produceMissingDocs(TENANT, NOW, db.client, src.value);

    expect(result.outcome).toBe('disabled');
    expect(src.calls.expenses).toBe(0);
  });

  it('„nigdy więcej takich": cisza bez odczytu', async () => {
    const db = createFakeDb({
      flo_kind_flags: [alphaFlag()],
      flo_decisions: [
        {
          tenant_id: TENANT,
          kind: 'expense.missing',
          accepted: 0,
          dismissed: 2,
          muted_until: '2026-12-01T00:00:00.000Z',
        },
      ],
    });
    const src = sources();

    const result = await produceMissingDocs(TENANT, NOW, db.client, src.value);

    expect(result.outcome).toBe('disabled');
    expect(src.calls.expenses).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════
// Kiedy pytamy
// ═══════════════════════════════════════════════════════════════

describe('W-04 — pytanie o zgubiony dokument', () => {
  it('trzy miesiące z rzędu, w tym miesiącu pusto: pytamy o DOKUMENT', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });

    const result = await produceMissingDocs(TENANT, NOW, db.client, sources().value);

    expect(result.outcome).toBe('created');
    const row = db.tables.flo_proposals[0]!;
    expect(row.topic_key).toBe(TOPIC);
    expect(row.title).toContain('OVH');
    // Zasada językowa: pytamy o dokument, nie proponujemy dopisania kwoty.
    expect(String(row.body)).toContain('zgubił się');
    expect(String(row.body)).not.toContain('dodać');

    const payload = row.payload as Record<string, unknown>;
    // Karta nie ma czego wykonać — prowadzi do wgrania dokumentu.
    expect(payload.primaryIntent).toBe('open');
    expect(payload.primaryLabel).toBe('Wgraj dokument');
  });

  it('drugi przebieg w tym samym miesiącu odświeża kartę, nie przesuwa ważności', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });
    const src = sources().value;

    await produceMissingDocs(TENANT, NOW, db.client, src);
    const first = { ...db.tables.flo_proposals[0]! };

    const result = await produceMissingDocs(
      TENANT,
      new Date('2026-09-16T05:30:00.000Z'),
      db.client,
      src,
    );

    expect(result.outcome).toBe('refreshed');
    expect(db.tables.flo_proposals).toHaveLength(1);
    expect(db.tables.flo_proposals[0]!.expires_at).toBe(first.expires_at);
  });

  it('AWARIA: dokument się znalazł — otwarte pytanie znika', async () => {
    // Klient wgrał fakturę po zobaczeniu karty. Pytanie o coś, co system już
    // widzi, traktuje go jak niekompetentnego.
    const db = createFakeDb({
      flo_kind_flags: [alphaFlag()],
      flo_proposals: [liveCard()],
    });

    const result = await produceMissingDocs(
      TENANT,
      NOW,
      db.client,
      sources([
        ...hostingHistory(),
        { id: 'e4', sellerName: 'OVH', grossAmount: 49, currency: 'PLN', issueDate: '2026-09-12' },
      ]).value,
    );

    expect(result).toEqual({ outcome: 'closed', closed: 1 });
    expect(db.tables.flo_proposals[0]).toMatchObject({
      status: 'expired',
      dismissed_reason: 'stale',
    });
  });

  it('zatwierdzonej karty nie zamykamy — i nie próbujemy nawet zapisu', async () => {
    // Człowiek już się zgodził. Zapis z warunkiem `status = 'open'` i tak by
    // nic nie zmienił, ale nie chcemy polegać na jednej warstwie: liczba
    // zapisów ma zostać zerem.
    const db = createFakeDb({
      flo_kind_flags: [alphaFlag()],
      flo_proposals: [liveCard({ status: 'approved' })],
    });
    const writesBefore = db.writes;

    const result = await produceMissingDocs(
      TENANT,
      NOW,
      db.client,
      sources([
        ...hostingHistory(),
        { id: 'e4', sellerName: 'OVH', grossAmount: 49, currency: 'PLN', issueDate: '2026-09-12' },
      ]).value,
    );

    expect(result).toEqual({ outcome: 'nothing', closed: 0 });
    expect(db.tables.flo_proposals[0]!.status).toBe('approved');
    expect(db.writes).toBe(writesBefore);
  });
});

// ═══════════════════════════════════════════════════════════════
// Raz w miesiącu i nie w kółko o to samo (Z-068)
// ═══════════════════════════════════════════════════════════════

/** Koszt sprzedawcy piątego dnia każdego z podanych miesięcy. */
function costs(sellerName: string, grossAmount: number, ...months: string[]): ExpenseRecord[] {
  return months.map((month) => ({
    id: `${sellerName}-${month}`,
    sellerName,
    grossAmount,
    currency: 'PLN',
    issueDate: `${month}-05`,
  }));
}

/** Konto, na którym puls chodzi dzień po dniu, a klient odpowiada na karty. */
function account(...expenses: ExpenseRecord[][]) {
  const history = expenses.flat();
  const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });
  const cards = (month: string) =>
    db.tables.flo_proposals.filter((row) => row.topic_key === `expense.missing:${month}`);
  return {
    db,
    cards,
    add: (...more: ExpenseRecord[]) => history.push(...more),
    /** Jak `runFloTick`: najpierw terminy kart, potem producent. */
    async tick(day: string) {
      const now = new Date(`${day}T05:30:00.000Z`);
      await expireStale(now, db.client);
      return (await produceMissingDocs(TENANT, now, db.client, sources(history).value)).outcome;
    },
    /** Odpowiedź klienta tą samą drogą, którą idzie `dismissProposal`. */
    async answer(day: string, decision: FloCardDecision) {
      const open = db.tables.flo_proposals.find((row) => row.status === 'open')!;
      const closed = await closeProposal(
        { proposalId: String(open.id), tenantId: TENANT, userId: 'user-1', decision },
        new Date(`${day}T12:00:00.000Z`),
        db.client,
      );
      expect(closed).toBe(true);
    },
    sellers: (month: string) => {
      const last = cards(month).at(-1);
      const missing = (last?.payload as { missing: { sellerName: string }[] } | undefined)?.missing;
      return (missing ?? []).map((entry) => entry.sellerName);
    },
  };
}

describe('W-04: jedno pytanie na miesiąc', () => {
  it('po „Nie teraz” karta nie wraca w tym samym miesiącu, a w następnym agent pyta', async () => {
    const acc = account(costs('OVH', 49, '2026-06', '2026-07', '2026-08'));
    expect(await acc.tick('2026-09-15')).toBe('created');
    await acc.answer('2026-09-15', 'not_now');

    expect(await acc.tick('2026-09-16')).toBe('nothing');
    expect(await acc.tick('2026-09-30')).toBe('nothing');
    expect(acc.cards('2026-09')).toHaveLength(1);

    expect(await acc.tick('2026-10-10')).toBe('created');
    expect(acc.sellers('2026-10')).toEqual(['OVH']);
  });

  it.each(['never', 'silence_subject'] as const)(
    'odrzucenie z powodem „%s” też zamyka miesiąc, nawet po zdjęciu wyciszenia',
    async (decision) => {
      const acc = account(costs('OVH', 49, '2026-06', '2026-07', '2026-08'));
      await acc.tick('2026-09-15');
      await acc.answer('2026-09-15', decision);
      acc.db.tables.flo_decisions.length = 0;

      expect(await acc.tick('2026-09-16')).toBe('nothing');
      expect(acc.cards('2026-09')).toHaveLength(1);
    },
  );

  it('„Nie teraz” kliknięte w trakcie przebiegu też zamyka miesiąc', async () => {
    const acc = account(costs('OVH', 49, '2026-06', '2026-07', '2026-08'));
    await acc.tick('2026-09-15');

    // Drugi odczyt wyłącznika robi `createProposal`, już po odczycie kart.
    let reads = 0;
    const result = await produceMissingDocs(TENANT, new Date('2026-09-16T05:30:00.000Z'), acc.db.client, {
      ...sources(costs('OVH', 49, '2026-06', '2026-07', '2026-08')).value,
      readGlobalKill: async () => {
        if (++reads === 2) await acc.answer('2026-09-16', 'not_now');
        return false;
      },
    });

    expect(result).toEqual({ outcome: 'nothing', closed: 0 });
    expect(acc.db.tables.flo_proposals.filter((row) => row.status === 'open')).toHaveLength(0);
    expect(await acc.tick('2026-09-17')).toBe('nothing');
  });

  it('karta po terminie bez odpowiedzi nie wraca w tym samym miesiącu', async () => {
    const acc = account(costs('OVH', 49, '2026-05', '2026-06', '2026-07'));
    expect(await acc.tick('2026-08-10')).toBe('created');

    // Termin karty to 21 dni, więc mija 31 sierpnia o 5:30.
    expect(await acc.tick('2026-08-30')).toBe('refreshed');
    await expireStale(new Date('2026-08-31T05:31:00.000Z'), acc.db.client);
    expect(acc.cards('2026-08')).toMatchObject([
      { status: 'expired', dismissed_reason: 'auto_expired' },
    ]);
    const after = await produceMissingDocs(
      TENANT,
      new Date('2026-08-31T05:31:00.000Z'),
      acc.db.client,
      sources(costs('OVH', 49, '2026-05', '2026-06', '2026-07')).value,
    );
    expect(after.outcome).toBe('nothing');
    expect(acc.cards('2026-08')).toHaveLength(1);
  });

  it('karta zamknięta, bo dokument się znalazł, nie blokuje nowej', async () => {
    const acc = account(
      costs('OVH', 49, '2026-06', '2026-07', '2026-08'),
      costs('Biuro na godziny', 300, '2026-06', '2026-07', '2026-08', '2026-09'),
    );
    acc.db.tables.flo_proposals.push(liveCard({ status: 'expired', dismissed_reason: 'stale' }));

    expect(await acc.tick('2026-09-20')).toBe('created');
    expect(acc.cards('2026-09')).toHaveLength(2);
    expect(acc.sellers('2026-09')).toEqual(['OVH']);
  });
});

describe('W-04: „Nie mam tych dokumentów”', () => {
  /** Trzech sprzedawców; w sierpniu brakuje dwóch i klient mówi, że ich nie ma. */
  async function afterRefusal() {
    const acc = account(
      costs('OVH', 49, '2026-05', '2026-06', '2026-07'),
      costs('Adobe', 120, '2026-05', '2026-06', '2026-07'),
      costs('Najem biura', 900, '2026-05', '2026-06', '2026-07', '2026-08'),
    );
    expect(await acc.tick('2026-08-12')).toBe('created');
    expect(acc.sellers('2026-08')).toEqual(['Adobe', 'OVH']);
    await acc.answer('2026-08-12', 'never_subject');
    return acc;
  }

  it('następny miesiąc pyta tylko o trzeciego sprzedawcę', async () => {
    const acc = await afterRefusal();
    expect(await acc.tick('2026-09-10')).toBe('created');
    expect(acc.sellers('2026-09')).toEqual(['Najem biura']);
  });

  it('koszt z miesiąca pytania przywraca pytania tylko o tego sprzedawcę', async () => {
    const acc = await afterRefusal();
    // Inny zapis nazwy to ten sam sprzedawca, tak jak przy wykrywaniu cyklu.
    acc.add({ id: 'late', sellerName: ' ovh ', grossAmount: 49, currency: 'PLN', issueDate: '2026-08-01' });
    expect(await acc.tick('2026-09-10')).toBe('created');
    expect(acc.sellers('2026-09')).toEqual(['Najem biura', 'OVH']);
  });

  it('koszt z późniejszego miesiąca też przywraca pytania', async () => {
    const acc = await afterRefusal();
    acc.add(...costs('Adobe', 120, '2026-09'));
    expect(await acc.tick('2026-09-10')).toBe('created');
    expect(acc.sellers('2026-09')).toEqual(['Najem biura']);
    await acc.answer('2026-09-10', 'not_now');

    expect(await acc.tick('2026-10-10')).toBe('created');
    expect(acc.sellers('2026-10')).toEqual(['Najem biura', 'Adobe']);
  });

  it('koszt sprzed miesiąca pytania, dopisany później, niczego nie przywraca', async () => {
    const acc = await afterRefusal();
    acc.add({ id: 'old', sellerName: 'OVH', grossAmount: 49, currency: 'PLN', issueDate: '2026-07-31' });
    await acc.tick('2026-09-10');
    expect(acc.sellers('2026-09')).toEqual(['Najem biura']);
  });

  it('po drugim „nie mam” liczy się późniejszy miesiąc pytania', async () => {
    const acc = await afterRefusal();
    acc.add(...costs('OVH', 49, '2026-08'));
    await acc.tick('2026-09-10');
    await acc.answer('2026-09-10', 'never_subject');
    // Sierpniowy koszt cofnął pierwszą odpowiedź, ale nie tę z września.
    expect(await acc.tick('2026-10-10')).toBe('nothing');
    expect(acc.cards('2026-10')).toHaveLength(0);
  });

  it('„Nie teraz” nie zapomina sprzedawców, a odpowiedź innej firmy nie zmienia nic', async () => {
    const acc = account(costs('OVH', 49, '2026-06', '2026-07', '2026-08'));
    acc.db.tables.flo_proposals.push(
      liveCard({
        id: 'cudza', tenant_id: 'ten-2', topic_key: 'expense.missing:2026-08', status: 'dismissed',
        dismissed_reason: 'never_subject', payload: { missing: [{ sellerName: 'OVH' }] },
      }),
      liveCard({
        id: 'swoja', topic_key: 'expense.missing:2026-08', status: 'dismissed',
        dismissed_reason: 'not_now', payload: { missing: [{ sellerName: 'OVH' }] },
      }),
    );
    expect(await acc.tick('2026-09-10')).toBe('created');
    expect(acc.sellers('2026-09')).toEqual(['OVH']);
  });
});

describe('W-04: co jest cyklem', () => {
  it('abonament zakończony w maju: pytanie w czerwcu i w lipcu, w sierpniu już nie', async () => {
    const acc = account(costs('OVH', 49, '2026-03', '2026-04', '2026-05'));
    expect(await acc.tick('2026-06-10')).toBe('created');
    expect(await acc.tick('2026-07-10')).toBe('created');
    expect(await acc.tick('2026-08-10')).toBe('nothing');
    expect(acc.db.tables.flo_proposals).toHaveLength(2);
  });

  it('to samo na przełomie roku: ostatni koszt w listopadzie', async () => {
    const acc = account(costs('OVH', 49, '2026-09', '2026-10', '2026-11'));
    expect(await acc.tick('2026-12-10')).toBe('created');
    expect(await acc.tick('2027-01-10')).toBe('created');
    expect(await acc.tick('2027-02-10')).toBe('nothing');
  });

  it('koszty co trzy miesiące nie dają pytania w żadnym miesiącu', async () => {
    const acc = account(costs('Księgi wieczyste', 200, '2025-09', '2025-12', '2026-03', '2026-06'));
    for (const month of ['2026-06', '2026-07', '2026-08', '2026-09']) {
      expect(await acc.tick(`${month}-15`)).toBe('nothing');
    }
  });

  it('przerwa po trzech miesiącach z rzędu nie kończy cyklu, gdy koszt wrócił', async () => {
    const acc = account(costs('OVH', 49, '2026-03', '2026-04', '2026-05', '2026-07'));
    expect(await acc.tick('2026-08-10')).toBe('created');
  });
});

// ═══════════════════════════════════════════════════════════════
// Wszystkie konta i puls
// ═══════════════════════════════════════════════════════════════

describe('W-04 — wszystkie konta', () => {
  it('awaria jednego konta nie zabiera pytań pozostałym', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag('ten-bad'), alphaFlag()] });
    const errors: string[] = [];

    const result = await runMissingDocsSweep(
      ['ten-bad', TENANT],
      NOW,
      db.client,
      {
        readRecentExpenses: async (tenantId) => {
          if (tenantId === 'ten-bad') throw new Error('timeout zapytania');
          return hostingHistory();
        },
        readGlobalKill: async () => false,
      },
      { error: (message: string) => errors.push(message) },
    );

    expect(result).toEqual({ asked: 1, closed: 0, failed: 1 });
    expect(errors[0]).toContain('ten-bad');
    expect(db.tables.flo_proposals).toHaveLength(1);
  });

  it('przed dziesiątym przebieg nie wchodzi nawet w pętlę po kontach', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });
    const src = sources();

    const result = await runMissingDocsSweep(
      [TENANT],
      new Date('2026-09-02T05:30:00.000Z'),
      db.client,
      src.value,
    );

    expect(result).toEqual({ asked: 0, closed: 0, failed: 0 });
    expect(src.calls.expenses).toBe(0);
  });

  it('puls pyta o zgubione dokumenty i zwraca liczby', async () => {
    const db = createFakeDb({ flo_kind_flags: [alphaFlag()] });

    const result = await runFloTick(undefined, NOW, db.client, {
      listTenantIds: async () => [TENANT],
      readGlobalKill: async () => false,
      paymentConfirm: {
        readOverdueInvoices: async () => [],
        readInvoiceState: async () => ({ facts: {}, context: {} }),
        readGlobalKill: async () => false,
      },
      expenseMissing: sources().value,
      invoiceMissing: { readIssuedInvoices: async () => [] },
    onboarding: { readAccount: async () => null },
    pytajOAuta: async () => ({ asked: 0, closed: 0, failed: 0 }), powiadomOPytaniach: async () => ({ firmy: 0, nieudane: 0 }),
    });

    expect(ruleRun(result, 'expense.missing')).toEqual({
      kind: 'expense.missing',
      asked: 1,
      closed: 0,
      failed: 0,
    });
    expect(result.failedTenants).toBe(0);
  });
});
