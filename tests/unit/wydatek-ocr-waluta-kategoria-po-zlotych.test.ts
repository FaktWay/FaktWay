import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import { Constants } from '@/types/database';

/**
 * Kategoria kosztu OCR w walucie obcej po potwierdzeniu złotych (R1, obszar `koszty`).
 *
 * Job OCR bez kursu NBP zapisuje koszt poza KPiR i kategoryzuje go bez kwoty
 * w złotych (#816, `plnAmountUnknown`): reguła firmy z widełkami (w złotych)
 * i model wtedy nie rozstrzygają, więc koszt dostaje często kategorię
 * domyślną („Pozostałe wydatki”, kolumna 13, metoda `manual`, pewność 0,3).
 * Gdy klient wpisze kwoty w złotych i to potwierdzi (`confirmPlnAmounts`,
 * E17b), koszt wchodzi do KPiR. Do tej poprawki z kategorią, której
 * klasyfikator nie liczył od kwoty w złotych.
 *
 * Niezmiennik: po potwierdzeniu złotych koszt ma kategorię, którą
 * klasyfikator daje dla kwoty w złotych z wiersza (tej, która idzie do KPiR),
 * chyba że kategorię wybrał klient. Gdy przeliczona kategoria jest inna niż
 * ta, którą klient widział, koszt zostaje „do opisania” (decyzja Igora
 * z 20.11.2026), jak każdy koszt OCR z kategorią od automatu. Ślad
 * potwierdzenia przy koszcie ma wtedy kategorię sprzed przeliczenia.
 *
 * Drugi niezmiennik: złote potwierdza się raz. Żądanie z `confirmPlnAmounts`
 * (tak albo nie) przy koszcie, który ma już potwierdzone złote, przyszło z
 * ekranu otwartego przed tamtym zapisem (odpowiedź nie doszła, druga karta,
 * drugi telefon). Jego kwoty, KPiR i kategoria są sprzed zapisu, więc serwer
 * odmawia (409 w telefonie) i niczego nie zapisuje.
 *
 * Klasyfikator, który nie rozstrzyga od złotych (żadna reguła ani heurystyka
 * nie pasuje, a model odmówił, nie odpowiedział albo odpowiedział spoza
 * listy), kończy na kategorii domyślnej. To „nie wiadomo”, nie kategoria od
 * złotych, więc zostaje kategoria, którą klient widział i zatwierdził.
 *
 * Prawdziwa ścieżka: akcja strony `reviewExpenseAction` i trasa telefonu
 * `reviewExpenseFromMobile` → `reviewExpense` → prawdziwy `categorizeExpense`
 * (reguły NIP i nazwy z widełkami, słowa kluczowe, heurystyki, model)
 * i prawdziwy `learnFromCorrection`. Atrapy tylko dla bazy (tabele w pamięci,
 * filtry jak w PostgREST, sesja i budżet AI firmy) i HTTP (Anthropic).
 * Wyjątek: atrapa `categorizeExpense` przekazuje wywołanie prawdziwej
 * funkcji, a jeden test podaje przez nią metodę spoza enumu bazy.
 */

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER = '33333333-3333-4333-8333-333333333333';
const RULE_ID = '44444444-4444-4444-8444-444444444444';
const EXPENSE = '55555555-5555-4555-8555-555555555555';
/** Fikcyjny NIP testowy (AGENTS.md, „KSeF-specific”). */
const NIP = '1234567890';

const db = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  type Filter = { op: 'eq' | 'gt' | 'notNull'; column: string; value?: unknown };

  const tables: Record<string, Row[]> = {};
  const writes: { table: string; action: 'update' | 'upsert'; values: Row }[] = [];
  const reads: string[] = [];

  /** Zapytanie supabase-js na tabelach w pamięci: tyle, ile używa ta ścieżka. */
  function from(table: string) {
    const filters: Filter[] = [];
    let action: 'select' | 'update' | 'upsert' = 'select';
    let values: Row = {};
    let returning = false;
    let max: number | null = null;
    let byId = false;

    const matching = (): Row[] => {
      const rows = (tables[table] ?? []).filter((row) =>
        filters.every((f) => {
          if (f.op === 'eq') return row[f.column] === f.value;
          if (f.op === 'gt') return String(row[f.column]) > String(f.value);
          return row[f.column] !== null && row[f.column] !== undefined;
        }),
      );
      if (byId) rows.sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
      return max === null ? rows : rows.slice(0, max);
    };
    const settle = (): { data: Row[] | null; error: null } => {
      if (action === 'update') {
        const rows = matching();
        for (const row of rows) Object.assign(row, structuredClone(values));
        writes.push({ table, action, values });
        return { data: returning ? rows.map((row) => ({ ...row })) : null, error: null };
      }
      if (action === 'upsert') {
        writes.push({ table, action, values });
        return { data: null, error: null };
      }
      reads.push(table);
      return { data: matching().map((row) => ({ ...row })), error: null };
    };

    const query = {
      select: () => {
        if (action !== 'select') returning = true;
        return query;
      },
      eq: (column: string, value: unknown) => {
        filters.push({ op: 'eq', column, value });
        return query;
      },
      gt: (column: string, value: unknown) => {
        filters.push({ op: 'gt', column, value });
        return query;
      },
      not: (column: string, operator: string, value: unknown) => {
        if (operator !== 'is' || value !== null) {
          throw new Error(`atrapa bazy: nieobsłużone not(${column}, ${operator})`);
        }
        filters.push({ op: 'notNull', column });
        return query;
      },
      order: (column: string) => {
        byId = column === 'id';
        return query;
      },
      limit: (n: number) => {
        max = n;
        return query;
      },
      update: (patch: Row) => {
        action = 'update';
        values = patch;
        return query;
      },
      upsert: (row: Row) => {
        action = 'upsert';
        values = row;
        return query;
      },
      maybeSingle: async () => {
        const { data } = settle();
        if (data === null) return { data: null, error: null };
        return data.length > 1
          ? { data: null, error: { message: `atrapa bazy: ${data.length} wierszy w ${table}` } }
          : { data: data[0] ?? null, error: null };
      },
      then: (ok: (value: unknown) => unknown, fail?: (reason: unknown) => unknown) =>
        Promise.resolve(settle()).then(ok, fail),
    };
    return query;
  }

  return { tables, writes, reads, from, ai: vi.fn(), budget: vi.fn() };
});

// Baza: sesja i członkostwo w firmie (bramka akcji strony).
vi.mock('@/lib/supabase/auth-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/auth-context')>()),
  requireUserAndActiveOrg: async () => ({
    supabase: { from: db.from },
    user: { id: USER },
    tenantId: TENANT,
    role: 'owner',
  }),
}));
// Baza: klient z sesji (RLS) i klient serwisowy klasyfikatora; ta sama baza.
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: db.from }) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: db.from }) }));
// Baza: budżet AI firmy (AUD-107); test liczy, o co ścieżka pytała.
vi.mock('@/lib/ai/tenant-ai-budget', () => ({
  checkTenantAiBudget: db.budget,
  recordTenantAiUsage: async () => undefined,
}));
// HTTP: wywołanie modelu w klasyfikatorze kosztów (`classifyByAI`).
vi.mock('@/lib/anthropic/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/anthropic/client')>()),
  getAnthropic: () => ({ messages: { create: db.ai } }),
}));
// Klasyfikator prawdziwy: atrapa tylko przekazuje wywołanie. Jeden test podaje
// przez nią metodę, której enum bazy jeszcze nie zna (klasyfikator przed migracją).
vi.mock('@/lib/categorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/categorization')>();
  return { ...actual, categorizeExpense: vi.fn(actual.categorizeExpense) };
});
// Baza i HTTP spoza ścieżki zapisu: kolejka jobów i magazyn plików (trasy telefonu).
vi.mock('@/lib/jobs/enqueue', () => ({ sendJobEvent: vi.fn() }));
vi.mock('@/lib/storage/expenses', () => ({ uploadExpensePhoto: vi.fn(), deleteExpensePhoto: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { reviewExpenseAction } from '@/app/actions/expenses';
import { reviewExpenseFromMobile } from '@/lib/api/mobile/wydatki';
import { categorizeExpense, type CategorizationResult } from '@/lib/categorization';

import { uwagaPoZapisie } from '../../mobile/src/lib/wydatek/zatwierdzenie';

type Updates = Parameters<typeof reviewExpenseAction>[1];

/** Ślad OCR faktury z Dubaju: AED, NBP nie publikuje kursu w tabeli A. */
function aedTrace(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seller_name: 'Kontrahent Testowy FZE',
    seller_nip: NIP,
    seller_address: null,
    document_number: 'INV-2026-0042',
    document_type: 'invoice',
    issue_date: '2026-10-20',
    currency: 'AED',
    net_amount: 95.24,
    vat_amount: 4.76,
    gross_amount: 100,
    vat_rate: 'mixed',
    line_items: null,
    ocr_confidence: 0.93,
    notes: null,
    ...fields,
  };
}

/** Kategoria domyślna klasyfikatora (`categorizeExpense`, ostatnia warstwa). */
const DOMYSLNA = {
  kpir_column: 'col_13',
  category_label: 'Pozostałe wydatki',
  categorization_method: 'manual',
  categorization_confidence: 0.3,
} as const;

/** Kategoria od modelu w koszcie sprzed #816: job pytał model z kwotą w walucie jako złotymi. */
const Z_MODELU = {
  kpir_column: 'col_13',
  category_label: 'Usługi obce',
  categorization_method: 'ai_claude',
  categorization_confidence: 0.7,
} as const;

/** Wiersz `expenses` tak, jak zapisuje go job OCR przy braku kursu (#816, E17b). */
function ocrAed(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EXPENSE,
    tenant_id: TENANT,
    source: 'ocr_photo',
    ksef_invoice_id: null,
    seller_name: 'Kontrahent Testowy FZE',
    seller_nip: NIP,
    document_number: 'INV-2026-0042',
    issue_date: '2026-10-20',
    net_amount: 95.24,
    vat_amount: 4.76,
    gross_amount: 100,
    vat_deductible_amount: 0,
    is_deductible: false,
    is_reviewed: false,
    ...DOMYSLNA,
    updated_at: '2026-10-20T10:00:00Z',
    ocr_extracted_data: aedTrace(),
    ...fields,
  };
}

/** Kwoty po przeliczeniu przez klienta (kurs przykładowy 1,08 zł za 1 AED). */
const plnAmounts = { net_amount: 102.86, vat_amount: 5.14, gross_amount: 108 };

/** To, co wysyła formularz: kwoty w złotych, kategoria, którą klient widzi, potwierdzenie złotych. */
const zatwierdzenie = (fields: Record<string, unknown> = {}): Updates =>
  ({
    ...plnAmounts,
    kpir_column: DOMYSLNA.kpir_column,
    category_label: DOMYSLNA.category_label,
    is_deductible: true,
    confirmPlnAmounts: true,
    ...fields,
  }) as Updates;

/** Reguła firmy po NIP z widełkami w złotych (migracja 00063). */
function regulaNip(widelki: { min_amount: number | null; max_amount: number | null }) {
  return {
    id: RULE_ID,
    tenant_id: TENANT,
    match_type: 'nip',
    match_value: NIP,
    hit_count: 3,
    kpir_column: 'col_10',
    category_label: 'Towary handlowe',
    ...widelki,
  };
}

/** Jedyny zapis wydatku (patch akcji). */
function zapis(): Record<string, unknown> {
  const rows = db.writes.filter((w) => w.table === 'expenses');
  expect(rows).toHaveLength(1);
  return rows[0]!.values;
}

/** Wiersz wydatku po zapisie. */
const wiersz = () => db.tables.expenses![0]!;

/** Zapisy „reguła użyta” (`hit_count`): reguła rozstrzygnęła kategorię. */
const uzyciaReguly = () => db.writes.filter((w) => w.table === 'categorization_rules' && w.action === 'update');

/** Nauka reguły z poprawki klienta (`learnFromCorrection`). */
const naukaReguly = () => db.writes.filter((w) => w.table === 'categorization_rules' && w.action === 'upsert');

/** Ślad potwierdzenia złotych w zapisie wydatku. */
const potwierdzenieWZapisie = () => (zapis().ocr_extracted_data as { pln_confirmation: object }).pln_confirmation;

/**
 * Cała treść logu, argument po argumencie. Wyjątek z komunikatem i stosem:
 * `JSON.stringify` daje z niego „{}”, więc nie pokazałby wycieku.
 */
function trescLogu(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls
    .flat()
    .map((a) => (a instanceof Error ? `${a.message}\n${a.stack ?? ''}` : typeof a === 'string' ? a : JSON.stringify(a)))
    .join('\n');
}

/** Blok danych faktury z promptu klasyfikatora (`wrapAsData`: jedna linia JSON). */
function daneDlaModelu(): Record<string, unknown> {
  expect(db.ai).toHaveBeenCalledTimes(1);
  const params = db.ai.mock.calls[0]![0] as { messages: { content: string }[] };
  const line = params.messages[0]!.content.split('\n').find((l) => l.startsWith('{"sprzedawca"'));
  if (!line) throw new Error('brak bloku danych faktury w prompcie klasyfikatora');
  return JSON.parse(line) as Record<string, unknown>;
}

const zaakceptuj = (updates: Updates) => reviewExpenseAction(EXPENSE, updates);

/** Treść z telefonu (`zmianyWydatku` w aplikacji): kategoria, którą klient widzi, i potwierdzenie złotych. */
const zmianyTelefonu = {
  seller_name: 'Kontrahent Testowy FZE',
  seller_nip: NIP,
  issue_date: '2026-10-20',
  ...plnAmounts,
  kpir_column: 'col_13',
  category_label: 'Pozostałe wydatki',
  is_deductible: true,
  confirmPlnAmounts: true,
};

/** `POST /api/mobile/v1/wydatki/{id}/zatwierdzenie` za bramką telefonu (sesja i firma). */
function zTelefonu(zmiany: Record<string, unknown> = zmianyTelefonu): Promise<Response> {
  const caller = {
    requestId: 'req-1',
    headers: {},
    user: { id: USER, email: null, providers: ['email'] },
    org: { tenantId: TENANT, role: 'owner' },
    db: { from: db.from },
  } as unknown as MobileCaller;
  return reviewExpenseFromMobile(
    caller,
    EXPENSE,
    new Request(`https://app.example.test/api/mobile/v1/wydatki/${EXPENSE}/zatwierdzenie`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ zmiany }),
    }),
  );
}

beforeEach(() => {
  Object.assign(db.tables, {
    expenses: [ocrAed()],
    categorization_rules: [],
    kpir_global_rules: [],
  });
  db.writes.length = 0;
  db.reads.length = 0;
  db.ai.mockReset().mockResolvedValue({
    content: [{ type: 'text', text: '{"kpir_column":"col_13","category_label":"Usługi obce","reasoning":"atrapa"}' }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  db.budget.mockReset().mockResolvedValue({ allowed: true });
  // Z powrotem prawdziwy klasyfikator, także po teście, który nie zużył swojej odpowiedzi.
  vi.mocked(categorizeExpense).mockReset();
});

describe('potwierdzenie złotych: kategoria od klasyfikatora liczona od kwoty w złotych', () => {
  it('kwoty, które się nie zgadzają: odmowa bez wołania klasyfikatora, bo i tak ich nie zapiszemy (Z-179)', async () => {
    expect(await zaakceptuj(zatwierdzenie({ gross_amount: 118 }))).toMatchObject({ success: false, error: 'Netto i VAT muszą dawać kwotę brutto.' });
    expect(categorizeExpense).not.toHaveBeenCalled();
    expect(db.ai).not.toHaveBeenCalled();
  });

  it('reguła NIP firmy z widełkami obejmującymi kwotę w złotych: kategoria z reguły, koszt w KPiR i do opisania', async () => {
    // 100 AED poza widełkami, 108 zł w widełkach: rozstrzyga kwota w złotych.
    db.tables.categorization_rules = [regulaNip({ min_amount: 105, max_amount: 500 })];

    const result = await zaakceptuj(zatwierdzenie());

    expect(result).toEqual({ success: true });
    expect(zapis()).toMatchObject({
      ...plnAmounts,
      kpir_column: 'col_10',
      category_label: 'Towary handlowe',
      categorization_method: 'learned',
      categorization_confidence: 0.98,
      is_deductible: true,
      is_reviewed: false,
    });
    expect(zapis().ocr_extracted_data).toMatchObject({
      currency: 'AED',
      gross_amount: 100,
      pln_confirmation: {
        confirmed_by: USER,
        confirmed_at: expect.any(String),
        // Automat zmienił kategorię w zapisie klienta: przy koszcie zostaje, jaka była.
        category_before: {
          kpir_column: 'col_13',
          category_label: 'Pozostałe wydatki',
          categorization_method: 'manual',
          categorization_confidence: 0.3,
        },
      },
    });
    expect(uzyciaReguly()).toHaveLength(1);
    // Przeliczenie to nie poprawka klienta: bez nauki reguły i bez modelu.
    expect(naukaReguly()).toEqual([]);
    expect(db.ai).not.toHaveBeenCalled();
  });

  it('widełki obejmują kwotę w walucie, nie w złotych: reguła się nie stosuje, model ocenia złote', async () => {
    // 100 AED w widełkach 90–105, 108 zł poza nimi.
    db.tables.categorization_rules = [regulaNip({ min_amount: 90, max_amount: 105 })];

    await zaakceptuj(zatwierdzenie());

    expect(uzyciaReguly()).toEqual([]);
    expect(daneDlaModelu()).toMatchObject({ kwota_brutto_pln: 108, nip: NIP });
    expect(zapis()).toMatchObject({
      kpir_column: 'col_13',
      category_label: 'Usługi obce',
      categorization_method: 'ai_claude',
      categorization_confidence: 0.7,
      is_deductible: true,
      is_reviewed: false,
    });
  });

  it('bez reguł model dostaje kwotę w złotych wpisaną przez klienta', async () => {
    await zaakceptuj(zatwierdzenie());

    expect(db.budget).toHaveBeenCalledWith(TENANT, 'classify');
    expect(daneDlaModelu()).toMatchObject({
      sprzedawca: 'Kontrahent Testowy FZE',
      numer_faktury: 'INV-2026-0042',
      kwota_brutto_pln: 108,
    });
    expect(zapis()).toMatchObject({ category_label: 'Usługi obce', categorization_method: 'ai_claude', is_reviewed: false });
  });

  it('reguła nazwy z widełkami po kategorii z heurystyki: paragon bez NIP', async () => {
    // Heurystyka „hotel” dała „Podróże służbowe”; reguła nazwy z poprawki klienta ma widełki w złotych.
    db.tables.expenses = [
      ocrAed({
        seller_name: 'Hotel Marina LLC',
        seller_nip: null,
        kpir_column: 'col_13',
        category_label: 'Podróże służbowe',
        categorization_method: 'ml_heuristic',
        categorization_confidence: 0.75,
        ocr_extracted_data: aedTrace({ seller_name: 'Hotel Marina LLC', seller_nip: null, document_type: 'receipt' }),
      }),
    ];
    db.tables.categorization_rules = [
      {
        id: RULE_ID,
        tenant_id: TENANT,
        match_type: 'name_exact',
        match_value: 'Hotel Marina LLC',
        hit_count: 1,
        kpir_column: 'col_13',
        category_label: 'Szkolenia i konferencje',
        min_amount: 105,
        max_amount: 500,
      },
    ];

    await zaakceptuj(
      zatwierdzenie({ seller_name: 'Hotel Marina LLC', seller_nip: null, category_label: 'Podróże służbowe' }),
    );

    expect(zapis()).toMatchObject({
      kpir_column: 'col_13',
      category_label: 'Szkolenia i konferencje',
      categorization_method: 'learned',
      categorization_confidence: 0.96,
      is_deductible: true,
      is_reviewed: false,
    });
    expect(db.ai).not.toHaveBeenCalled();
  });

  it('reguła firmy z tą samą nazwą kategorii w innej kolumnie: zmiana kolumny, koszt do opisania', async () => {
    // Sama nazwa się nie zmienia, więc o zmianie mówi kolumna KPiR.
    db.tables.categorization_rules = [
      { ...regulaNip({ min_amount: 105, max_amount: 500 }), kpir_column: 'col_10', category_label: 'Pozostałe wydatki' },
    ];

    const result = await zaakceptuj(zatwierdzenie());

    expect(result).toEqual({ success: true });
    expect(zapis()).toMatchObject({
      kpir_column: 'col_10',
      category_label: 'Pozostałe wydatki',
      categorization_method: 'learned',
      is_deductible: true,
      is_reviewed: false,
    });
    expect(potwierdzenieWZapisie()).toMatchObject({
      category_before: { kpir_column: 'col_13', category_label: 'Pozostałe wydatki', categorization_method: 'manual' },
    });
  });

  it('przeliczenie daje tę samą kategorię (heurystyka hotelu): koszt opisany, bez śladu kategorii', async () => {
    db.tables.categorization_rules = [];
    db.tables.expenses = [
      ocrAed({
        seller_name: 'Hotel Marina LLC',
        seller_nip: null,
        category_label: 'Podróże służbowe',
        categorization_method: 'ml_heuristic',
        categorization_confidence: 0.75,
        ocr_extracted_data: aedTrace({ seller_name: 'Hotel Marina LLC', seller_nip: null, document_type: 'receipt' }),
      }),
    ];

    const result = await zaakceptuj(
      zatwierdzenie({ seller_name: 'Hotel Marina LLC', seller_nip: null, category_label: 'Podróże służbowe' }),
    );

    expect(result).toEqual({ success: true });
    expect(zapis()).toMatchObject({ ...plnAmounts, kpir_column: 'col_13', category_label: 'Podróże służbowe', is_deductible: true, is_reviewed: true });
    expect(zapis()).not.toHaveProperty('categorization_method');
    expect(potwierdzenieWZapisie()).not.toHaveProperty('category_before');
    expect(categorizeExpense).toHaveBeenCalledTimes(1);
    expect(db.ai).not.toHaveBeenCalled();
  });

  it('klasyfikator nie rozstrzyga, a koszt ma kategorię domyślną: koszt opisany jak dotąd', async () => {
    // Budżet AI firmy wyczerpany: klasyfikator kończy na kategorii domyślnej.
    db.budget.mockResolvedValue({ allowed: false });

    const result = await zaakceptuj(zatwierdzenie());

    expect(result).toEqual({ success: true });
    expect(zapis()).toMatchObject({ kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_deductible: true, is_reviewed: true });
    expect(zapis()).not.toHaveProperty('categorization_method');
    expect(zapis().ocr_extracted_data).toMatchObject({ pln_confirmation: { confirmed_by: USER } });
    expect(potwierdzenieWZapisie()).not.toHaveProperty('category_before');
    expect(db.ai).not.toHaveBeenCalled();
  });

  it('telefon: ta sama zasada, odpowiedź mówi, że koszt czeka na opis', async () => {
    db.tables.categorization_rules = [regulaNip({ min_amount: 105, max_amount: 500 })];

    const response = await zTelefonu();

    expect(response.status).toBe(200);
    const odpowiedz = (await response.json()) as { wydatek: { opisany: boolean } };
    expect(odpowiedz).toEqual({ wydatek: { id: EXPENSE, opisany: false, wKpir: true } });
    expect(wiersz()).toMatchObject({ kpir_column: 'col_10', category_label: 'Towary handlowe', categorization_method: 'learned' });
    // Telefon po tej odpowiedzi (`zatwierdzKoszt`): koszt jest w KPiR z kwotami
    // w złotych, więc bez uwagi „zapisany poza KPiR, kwoty w walucie dokumentu”.
    expect(uwagaPoZapisie(odpowiedz.wydatek.opisany, 'AED', { zlotePotwierdzone: true })).toBeNull();
  });
});

describe('kategorii wybranej przez klienta przeliczenie nie rusza', () => {
  beforeEach(() => {
    // Reguła, która po przeliczeniu dałaby inną kategorię niż wybór klienta.
    db.tables.categorization_rules = [regulaNip({ min_amount: 105, max_amount: 500 })];
  });

  it('klient zmienia kategorię w tym zapisie: jego wybór, nauka reguły, bez klasyfikatora', async () => {
    await zaakceptuj(zatwierdzenie({ category_label: 'Usługi obce' }));

    expect(zapis()).toMatchObject({
      kpir_column: 'col_13',
      category_label: 'Usługi obce',
      categorization_method: 'manual',
      is_deductible: true,
      is_reviewed: true,
    });
    expect(uzyciaReguly()).toEqual([]);
    expect(naukaReguly()).toHaveLength(1);
    expect(naukaReguly()[0]!.values).toMatchObject({ match_type: 'nip', match_value: NIP, category_label: 'Usługi obce' });
  });

  it('klient zmienił kategorię wcześniej (zapis poza KPiR bez potwierdzenia)', async () => {
    // Zmiana klienta ustawia metodę `manual`, pewność zostaje z odczytu.
    db.tables.expenses = [ocrAed({ category_label: 'Usługi obce' })];

    await zaakceptuj(zatwierdzenie({ category_label: 'Usługi obce' }));

    expect(zapis()).toMatchObject({ kpir_column: 'col_13', category_label: 'Usługi obce', is_reviewed: true });
    expect(zapis()).not.toHaveProperty('categorization_method');
    expect(uzyciaReguly()).toEqual([]);
  });

  it('kategoria z heurystyki zmieniona wcześniej przez klienta na „Pozostałe wydatki”', async () => {
    // Pewność 0,75 z heurystyki: to nie kategoria domyślna, tylko wybór klienta.
    db.tables.expenses = [ocrAed({ categorization_confidence: 0.75 })];

    await zaakceptuj(zatwierdzenie());

    expect(zapis()).toMatchObject({ kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_reviewed: true });
    expect(zapis()).not.toHaveProperty('categorization_method');
    expect(uzyciaReguly()).toEqual([]);
  });
});

describe('klasyfikator nie rozstrzyga od złotych: zostaje kategoria, którą klient widział', () => {
  // Koszt sprzed #816 z kategorią od modelu. Po potwierdzeniu złotych nie
  // pasuje żadna reguła ani heurystyka, a model nie daje odpowiedzi. Kategoria
  // domyślna znaczy wtedy „nie wiadomo”: nie zastępuje kategorii, którą klient
  // zatwierdzał, i nie zostawia kosztu „do opisania”.
  let logBledow: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    db.tables.expenses = [ocrAed(Z_MODELU)];
    // Błąd modelu klasyfikator loguje sam (`AI categorization failed`).
    logBledow = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logBledow.mockRestore();
  });

  it.each([
    ['budżet AI firmy wyczerpany', () => db.budget.mockResolvedValue({ allowed: false })],
    ['model zwraca błąd', () => db.ai.mockRejectedValue(new Error('atrapa: model przeciążony'))],
    [
      'model odpowiada kolumną spoza listy',
      () =>
        db.ai.mockResolvedValue({
          content: [{ type: 'text', text: '{"kpir_column":"col_99","category_label":"Inne","reasoning":"atrapa"}' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
    ],
  ])('%s: kategoria bez zmian, koszt opisany w złotych', async (_przyczyna, ustaw) => {
    ustaw();

    const result = await zaakceptuj(zatwierdzenie({ category_label: Z_MODELU.category_label }));

    expect(result).toEqual({ success: true });
    expect(categorizeExpense).toHaveBeenCalledTimes(1);
    expect(zapis()).toMatchObject({ ...plnAmounts, kpir_column: 'col_13', category_label: 'Usługi obce', is_deductible: true, is_reviewed: true });
    expect(zapis()).not.toHaveProperty('categorization_method');
    expect(zapis()).not.toHaveProperty('categorization_confidence');
    expect(zapis().ocr_extracted_data).toMatchObject({ pln_confirmation: { confirmed_by: USER } });
    expect(potwierdzenieWZapisie()).not.toHaveProperty('category_before');
    expect(wiersz()).toMatchObject({ ...Z_MODELU, is_reviewed: true });
  });
});

describe('zapis z ekranu otwartego przed potwierdzeniem złotych (odpowiedź nie doszła, druga karta, drugi telefon)', () => {
  /** Zdanie odmowy: co się stało i co zrobić (protokół naprawy, punkt 4). */
  const ODMOWA = 'Ten wydatek zapisał się już z kwotami w złotych. Otwórz go jeszcze raz: zobaczysz zapisane kwoty i kategorię.';

  /** Koszt po pierwszym zapisie: w KPiR w złotych, kategoria z reguły, do opisania. */
  const poPierwszymZapisie = {
    ...plnAmounts,
    kpir_column: 'col_10',
    category_label: 'Towary handlowe',
    categorization_method: 'learned',
    is_deductible: true,
    is_reviewed: false,
  };

  /** Formularz sprzed zapisu, na którym klient nie zaznaczył złotych: kwoty z odczytu (AED). */
  const kwotyWAed = { net_amount: 95.24, vat_amount: 4.76, gross_amount: 100 };

  beforeEach(() => {
    db.tables.categorization_rules = [regulaNip({ min_amount: 105, max_amount: 500 })];
  });

  it('strona: odmowa ze zdaniem, co zrobić; kategoria z przeliczenia zostaje, bez nauki reguły', async () => {
    expect(await zaakceptuj(zatwierdzenie())).toEqual({ success: true });
    db.writes.length = 0;

    // Formularz sprzed zapisu: kategoria sprzed przeliczenia i potwierdzenie złotych jeszcze raz.
    // Zapis cofnąłby kategorię, a `learnFromCorrection` nadpisałby regułę firmy „Pozostałymi wydatkami”.
    const result = await zaakceptuj(zatwierdzenie());

    expect(result).toEqual({ success: false, error: ODMOWA });
    expect(db.writes).toEqual([]);
    expect(wiersz()).toMatchObject(poPierwszymZapisie);
  });

  it('telefon przerwał żądanie po 15 s, klient zapisuje jeszcze raz: 409 ze zdaniem z serwera', async () => {
    expect((await zTelefonu()).status).toBe(200);
    db.writes.length = 0;

    const response = await zTelefonu();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: 'expense_invalid', message: ODMOWA } });
    expect(db.writes).toEqual([]);
    expect(wiersz()).toMatchObject(poPierwszymZapisie);
  });

  it('ponowienie z tą samą kategorią też odmowa: kwoty, KPiR i notatka z ekranu są sprzed zapisu', async () => {
    // Przeliczenie dało tę samą kategorię (bez reguły, budżet AI wyczerpany), więc
    // kategoria nie odróżnia ekranu sprzed zapisu. Odróżnia go potwierdzenie złotych.
    db.tables.categorization_rules = [];
    db.budget.mockResolvedValue({ allowed: false });
    expect(await zaakceptuj(zatwierdzenie())).toEqual({ success: true });
    db.writes.length = 0;

    const result = await zaakceptuj(zatwierdzenie({ gross_amount: 110, notes: 'z drugiej karty' }));

    expect(result).toEqual({ success: false, error: ODMOWA });
    expect(db.writes).toEqual([]);
    expect(wiersz()).toMatchObject({ ...plnAmounts, kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_deductible: true, is_reviewed: true });
  });

  it('strona, druga karta bez zaznaczonych złotych: odmowa, kwoty w walucie nie wchodzą do KPiR jako złote', async () => {
    expect(await zaakceptuj(zatwierdzenie())).toEqual({ success: true });
    db.writes.length = 0;

    // Bez odmowy: 100 AED zapisane jako 100 zł w KPiR, koszt „opisany”, kategoria
    // cofnięta i reguła firmy nadpisana „Pozostałymi wydatkami”.
    const result = await zaakceptuj(zatwierdzenie({ ...kwotyWAed, confirmPlnAmounts: false }));

    expect(result).toEqual({ success: false, error: ODMOWA });
    expect(db.writes).toEqual([]);
    expect(naukaReguly()).toEqual([]);
    expect(wiersz()).toMatchObject(poPierwszymZapisie);
  });

  it('telefon sprzed zapisu, zapis poza KPiR bez złotych: 409, koszt zostaje w KPiR w złotych', async () => {
    expect((await zTelefonu()).status).toBe(200);
    db.writes.length = 0;

    const response = await zTelefonu({ ...zmianyTelefonu, ...kwotyWAed, is_deductible: false, confirmPlnAmounts: false });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: 'expense_invalid', message: ODMOWA } });
    expect(db.writes).toEqual([]);
    expect(wiersz()).toMatchObject(poPierwszymZapisie);
  });

  it('zwykła poprawka po potwierdzeniu (formularz już bez pola złotych): zapis jak dotąd', async () => {
    expect(await zaakceptuj(zatwierdzenie())).toEqual({ success: true });
    db.writes.length = 0;

    // Formularz otwarty po zapisie: kwoty w złotych, bez `confirmPlnAmounts`.
    const result = await zaakceptuj(
      zatwierdzenie({ kpir_column: 'col_10', category_label: 'Towary handlowe', confirmPlnAmounts: undefined, notes: 'sprawdzone' }),
    );

    expect(result).toEqual({ success: true });
    expect(zapis()).toMatchObject({ ...plnAmounts, notes: 'sprawdzone', is_deductible: true, is_reviewed: true });
    expect(db.ai).not.toHaveBeenCalled();
  });
});

describe('bez przeliczenia albo bez szkody dla zapisu', () => {
  beforeEach(() => {
    db.tables.categorization_rules = [regulaNip({ min_amount: 105, max_amount: 500 })];
  });

  it.each([false, undefined])(
    'zapis poza KPiR bez potwierdzenia złotych (confirmPlnAmounts: %s): kategoria bez zmian, koszt do opisania (E17b)',
    async (confirmPlnAmounts) => {
      // Oba formularze wysyłają `false`, gdy klient nie zaznaczył złotych: to nie ekran sprzed zapisu.
      const result = await zaakceptuj(zatwierdzenie({ is_deductible: false, confirmPlnAmounts }));

      expect(result).toEqual({ success: true });
      expect(zapis()).toMatchObject({ kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_deductible: false, is_reviewed: false });
      expect(zapis()).not.toHaveProperty('ocr_extracted_data');
      expect(uzyciaReguly()).toEqual([]);
      expect(db.ai).not.toHaveBeenCalled();
    },
  );

  it('koszt bez metody kategoryzacji (sprzed kategoryzacji): kategoria bez zmian, bez klasyfikatora', async () => {
    db.tables.expenses = [ocrAed({ categorization_method: null, categorization_confidence: null })];

    const result = await zaakceptuj(zatwierdzenie());

    expect(result).toEqual({ success: true });
    expect(zapis()).toMatchObject({ ...plnAmounts, kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_deductible: true, is_reviewed: true });
    expect(zapis()).not.toHaveProperty('categorization_method');
    expect(db.reads.filter((t) => t === 'categorization_rules' || t === 'kpir_global_rules')).toEqual([]);
    expect(db.ai).not.toHaveBeenCalled();
  });

  it('odczyt dokumentu spoza schematu: kategoria bez zmian, koszt w złotych, log bez danych dokumentu', async () => {
    // Stawka spoza listy schematu odczytu (np. ślad sprzed zmiany formatu).
    db.tables.expenses = [ocrAed({ ocr_extracted_data: aedTrace({ vat_rate: '7' }) })];
    const ostrzezenie = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await zaakceptuj(zatwierdzenie());

      expect(result).toEqual({ success: true });
      expect(zapis()).toMatchObject({ ...plnAmounts, kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_deductible: true, is_reviewed: true });
      expect(zapis()).not.toHaveProperty('categorization_method');
      expect(uzyciaReguly()).toEqual([]);
      expect(db.ai).not.toHaveBeenCalled();
      expect(ostrzezenie).toHaveBeenCalledTimes(1);
      const log = trescLogu(ostrzezenie);
      expect(log).not.toContain(NIP);
      expect(log).not.toContain('Kontrahent Testowy');
    } finally {
      ostrzezenie.mockRestore();
    }
  });

  it('koszt w złotych: zapis bez klasyfikatora', async () => {
    db.tables.expenses = [ocrAed({ is_deductible: true, ocr_extracted_data: aedTrace({ currency: 'PLN' }) })];

    await zaakceptuj(zatwierdzenie({ confirmPlnAmounts: undefined }));

    expect(zapis()).toMatchObject({ kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_reviewed: true });
    expect(db.reads.filter((t) => t === 'categorization_rules' || t === 'kpir_global_rules')).toEqual([]);
    expect(db.ai).not.toHaveBeenCalled();
  });

  it('awaria klasyfikatora: stara kategoria, koszt zapisany w złotych jak dotąd', async () => {
    db.tables.categorization_rules = [];
    db.budget.mockRejectedValue(new Error('atrapa: baza budżetu niedostępna'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await zaakceptuj(zatwierdzenie());

      expect(result).toEqual({ success: true });
      expect(zapis()).toMatchObject({
        ...plnAmounts,
        kpir_column: 'col_13',
        category_label: 'Pozostałe wydatki',
        is_deductible: true,
        is_reviewed: true,
      });
      expect(zapis()).not.toHaveProperty('categorization_method');
      expect(zapis().ocr_extracted_data).toMatchObject({ pln_confirmation: { confirmed_by: USER } });
      // Log bez treści wyjątku (może zawierać dane dokumentu albo odpowiedź bazy).
      expect(error).toHaveBeenCalledWith('[expenses] kategoria po potwierdzeniu złotych bez zmian: klasyfikator niedostępny');
      expect(trescLogu(error)).not.toContain('atrapa: baza budżetu niedostępna');
    } finally {
      error.mockRestore();
    }
  });

  it('metoda, której enum bazy nie zna (klasyfikator nowszy niż migracja): kategoria bez zmian', async () => {
    // Bez warunku na typy bazy: dotyczy każdej przyszłej metody przed jej migracją.
    vi.mocked(categorizeExpense).mockResolvedValueOnce({
      kpir_column: 'col_10',
      category_label: 'Towary handlowe',
      confidence: 0.9,
      // Metoda spoza typu: tak wygląda klasyfikator nowszy niż enum w bazie.
      method: 'rule_future' as unknown as CategorizationResult['method'],
    });

    const result = await zaakceptuj(zatwierdzenie());

    expect(result).toEqual({ success: true });
    expect(categorizeExpense).toHaveBeenCalledTimes(1);
    expect(zapis()).toMatchObject({ ...plnAmounts, kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_deductible: true, is_reviewed: true });
    expect(zapis()).not.toHaveProperty('categorization_method');
    expect(potwierdzenieWZapisie()).not.toHaveProperty('category_before');
  });

  it('globalna reguła NIP: kategoria i metoda zapisują się przy koszcie', async () => {
    // Paragon bez NIP w odczycie; klient dopisuje NIP, dla którego jest reguła globalna.
    db.tables.categorization_rules = [];
    db.tables.kpir_global_rules = [{ nip: NIP, keyword: null, kpir_column: 'col_13', category_label: 'Paliwo' }];
    db.tables.expenses = [ocrAed({ seller_nip: null, ocr_extracted_data: aedTrace({ seller_nip: null }) })];

    const result = await zaakceptuj(zatwierdzenie({ seller_nip: NIP }));

    expect(result).toEqual({ success: true });
    // Od 00242 enum bazy zna metody reguł globalnych, więc kategoria z reguły wchodzi do kosztu.
    expect(Constants.public.Enums.categorization_method).toContain('rule_global_nip');
    expect(zapis()).toMatchObject({
      category_label: 'Paliwo',
      categorization_method: 'rule_global_nip',
      categorization_confidence: 0.95,
      is_reviewed: false,
    });
  });
});

describe('model nie odpowiada w zapisie kosztu (LIM-05)', () => {
  // Telefon przerywa żądanie po 15 s (`LIMIT_ZADANIA_MS` w
  // `mobile/src/lib/api/polaczenie.ts`), a przeliczenie kategorii woła model
  // w tym żądaniu. Reszta zapisu (sesja, odczyty, reguły, zapis, dziennik)
  // i sieć telefonu potrzebują zapasu, więc model ma najwyżej 10 s, nie 45 s
  // jak w jobie (`lib/categorization/ai-classifier.ts`).
  const ZAPIS_MAX_MS = 10_000;
  let logBledow: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    // Połączenie, które stanęło: błąd dopiero po przerwaniu sygnałem wywołującego.
    db.ai.mockReset().mockImplementation(
      (_params: unknown, opcje?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          opcje?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('This operation was aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    logBledow = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logBledow.mockRestore();
    vi.useRealTimers();
  });

  /** Przesuwa udawany zegar od timera do timera, aż zapis się skończy; mówi, po ilu udawanych milisekundach. */
  async function czasZapisu<T>(praca: Promise<T>): Promise<{ wynik: T; ms: number }> {
    const start = Date.now();
    const stan: { wynik?: { ok: true; wartosc: T } | { ok: false; blad: unknown } } = {};
    void praca.then(
      (wartosc) => {
        stan.wynik = { ok: true, wartosc };
      },
      (blad: unknown) => {
        stan.wynik = { ok: false, blad };
      },
    );
    for (let krok = 0; !stan.wynik && krok < 1_000; krok++) {
      // Prawdziwe `setImmediate` (bez atrapy): odczyt treści żądania i praca bez timerów.
      await new Promise<void>((gotowe) => setImmediate(gotowe));
      if (!stan.wynik && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
    }
    if (!stan.wynik) throw new Error('zapis nie skończył się mimo przesuwania zegara');
    if (!stan.wynik.ok) throw stan.wynik.blad;
    return { wynik: stan.wynik.wartosc, ms: Date.now() - start };
  }

  it('telefon: koszt zapisany w złotych przed limitem telefonu, kategoria bez zmian', async () => {
    const { wynik: response, ms } = await czasZapisu(zTelefonu());

    expect(ms, 'telefon przerywa żądanie po 15 s, a model czekał 45 s').toBeLessThanOrEqual(ZAPIS_MAX_MS);
    expect(db.ai).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ wydatek: { id: EXPENSE, opisany: true, wKpir: true } });
    expect(zapis()).toMatchObject({
      ...plnAmounts,
      kpir_column: 'col_13',
      category_label: 'Pozostałe wydatki',
      is_deductible: true,
      is_reviewed: true,
    });
    expect(zapis()).not.toHaveProperty('categorization_method');
  });

  it('telefon: model nie odpowiada przy kategorii od modelu sprzed #816, kategoria bez zmian', async () => {
    db.tables.expenses = [ocrAed(Z_MODELU)];

    const { wynik: response } = await czasZapisu(zTelefonu({ ...zmianyTelefonu, category_label: Z_MODELU.category_label }));

    expect(response.status).toBe(200);
    // Kategoria, którą klient zatwierdzał, zostaje, więc koszt jest opisany.
    expect(await response.json()).toEqual({ wydatek: { id: EXPENSE, opisany: true, wKpir: true } });
    expect(zapis()).toMatchObject({ ...plnAmounts, kpir_column: 'col_13', category_label: 'Usługi obce', is_reviewed: true });
    expect(zapis()).not.toHaveProperty('categorization_method');
    expect(potwierdzenieWZapisie()).not.toHaveProperty('category_before');
  });

  it('strona: ten sam sufit', async () => {
    const { wynik, ms } = await czasZapisu(zaakceptuj(zatwierdzenie()));

    expect(ms).toBeLessThanOrEqual(ZAPIS_MAX_MS);
    expect(wynik).toEqual({ success: true });
    expect(zapis()).toMatchObject({ kpir_column: 'col_13', category_label: 'Pozostałe wydatki', is_reviewed: true });
  });
});
