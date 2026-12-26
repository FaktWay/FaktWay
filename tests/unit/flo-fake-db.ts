/**
 * Atrapa klienta bazy dla testów agenta FLO.
 *
 * PO CO: najważniejsza własność wykonawcy — „pięćdziesiąt równoległych
 * kliknięć daje jedno wykonanie” — jest własnością WSPÓŁBIEŻNOŚCI. Testu na
 * to nie da się napisać atrapą, która odpowiada natychmiast: pierwszy
 * wywołujący wygrywałby zawsze, bo nikt nie zdążyłby mu wejść w drogę.
 *
 * Dlatego każda operacja tej atrapy oddaje sterowanie (`await Promise.resolve()`)
 * zanim dotknie danych. Dzięki temu wszystkie równoległe wywołania zdążą
 * przejść przez odczyt, zanim którekolwiek wykona zapis — czyli dokładnie
 * ten przeplot, który w prawdziwej bazie robią osobne połączenia.
 *
 * Obsługuje tylko te operacje, których agent naprawdę używa. Świadomie nie
 * jest to symulator PostgREST-a — gdyby nim był, testowalibyśmy własną
 * imitację zamiast własnego kodu.
 *
 * `order()` sortuje naprawdę (od sesji 29 planu skalowania; wcześniej nic nie
 * robił): odczyty stronami po kluczu (`gt` + `order` + `limit`) bez tego
 * dostawałyby te same wiersze dwa razy. Napisy po jednostkach kodu, jak
 * kolacja "C" — tak samo porównuje `gt` niżej.
 */

import type { FloDbClient } from '@/lib/flo/db-types';

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;
type SortKey = { column: string; ascending: boolean };

function compareValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Jak ORDER BY w Postgresie: kolejne klucze, NULL na końcu przy rosnącym i na początku przy malejącym. */
function compareRows(a: Row, b: Row, sort: readonly SortKey[]): number {
  for (const { column, ascending } of sort) {
    const x = columnValue(a, column) ?? null;
    const y = columnValue(b, column) ?? null;
    if (x === null && y === null) continue;
    if (x === null) return ascending ? 1 : -1;
    if (y === null) return ascending ? -1 : 1;
    const result = compareValues(x, y);
    if (result !== 0) return ascending ? result : -result;
  }
  return 0;
}
function columnValue(row: Row, column: string): unknown {
  if (!column.includes('->')) return row[column];
  const [root, ...keys] = column.split(/->>?/);
  let value: unknown = row[root!];
  for (const key of keys) {
    if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, key)) return null;
    value = (value as Row)[key];
  }
  if (value == null) return null;
  return column.includes('->>') ? String(value) : value;
}

/** Aliasy ścieżek JSON z listy kolumn (`fx:ocr_extracted_data->fx`), liczone jak w PostgREST. */
function jsonAliases(columns?: string): [string, string][] {
  return (columns ?? '').split(',').flatMap((part) => {
    const match = /^\s*(\w+):(\w+->.+?)\s*$/.exec(part);
    return match ? [[match[1]!, match[2]!] as [string, string]] : [];
  });
}

interface Tables {
  invoices: Row[];
  expenses: Row[];
  expense_ksef_copies: Row[];
  payments: Row[];
  payment_imports: Row[];
  contractors: Row[];
  payment_reminders: Row[];
  flo_proposals: Row[];
  flo_approvals: Row[];
  flo_decisions: Row[];
  flo_prefs: Row[];
  flo_usage: Row[];
  flo_shadow: Row[];
  flo_kind_flags: Row[];
  flo_rollout: Row[];
  categorization_rules: Row[];
  biuro_klienci: Row[];
  biuro_miesiace: Row[];
}

export interface FakeDb {
  client: FloDbClient;
  tables: Tables;
  /** Ile razy sięgnięto do zapisu — do wykrywania niepotrzebnego ruchu. */
  writes: number;
}

const yieldToOthers = () => Promise.resolve();

/**
 * Wartości `DEFAULT` z migracji, których kod celowo nie wysyła przy wstawianiu.
 *
 * Bez tego propozycja utworzona przez `createProposal` nie miałaby statusu,
 * a kolejny przebieg producenta nie rozpoznałby jej jako żywej karty — test
 * „drugi przebieg nie stawia drugiej karty" przechodziłby albo padał z powodu
 * atrapy, a nie kodu.
 */
const INSERT_DEFAULTS: Partial<Record<keyof Tables, Row>> = {
  flo_proposals: { status: 'open' },
  // Postgres daje tu NULL, nie brak pola. Atrapa zostawiająca `undefined`
  // sprawiała, że `summarizeShadow` (porównuje `=== null`) liczyła wpis
  // oczekujący jako rozstrzygnięty i nietrafiony — czyli test pokazywałby
  // 0% trafności tam, gdzie produkcja pokazuje „jeszcze nie wiadomo".
  flo_shadow: { matched: null, actual: null },
  // Zgoda powstaje niezużyta — bez tego warunek `consumed_at IS NULL` nie
  // znalazłby świeżego żetonu.
  flo_approvals: { consumed_at: null },
};

export function createFakeDb(seed: Partial<Tables> = {}, beforeUpdate?: () => void): FakeDb {
  const tables: Tables = {
    invoices: seed.invoices ?? [],
    expenses: seed.expenses ?? [],
    expense_ksef_copies: seed.expense_ksef_copies ?? [],
    payments: seed.payments ?? [],
    payment_imports: seed.payment_imports ?? [],
    contractors: seed.contractors ?? [],
    payment_reminders: seed.payment_reminders ?? [],
    flo_proposals: seed.flo_proposals ?? [],
    flo_approvals: seed.flo_approvals ?? [],
    flo_decisions: seed.flo_decisions ?? [],
    flo_prefs: seed.flo_prefs ?? [],
    flo_usage: seed.flo_usage ?? [],
    flo_shadow: seed.flo_shadow ?? [],
    flo_kind_flags: seed.flo_kind_flags ?? [],
    flo_rollout: seed.flo_rollout ?? [],
    categorization_rules: seed.categorization_rules ?? [],
    biuro_klienci: seed.biuro_klienci ?? [],
    biuro_miesiace: seed.biuro_miesiace ?? [],
  };
  const state = { writes: 0 };

  function makeQuery(rows: Row[], filters: Filter[], mode: 'read' | 'update' | 'delete', patch?: Row,
    /** `bounds` z `range()` — granice włączne, jak w PostgREST; `sort` z kolejnych `order()`. */
    options: { count?: 'exact'; limit?: number; bounds?: [number, number]; sort?: SortKey[]; columns?: string } = {}) {
    const apply = () => {
      let matched = rows.filter((row) => filters.every((f) => f(row)));
      // Kopia tablicy, ale te same obiekty wierszy — update i delete niżej działają na nich.
      if (options.sort?.length) matched = [...matched].sort((a, b) => compareRows(a, b, options.sort!));
      return options.bounds ? matched.slice(options.bounds[0], options.bounds[1] + 1) : matched;
    };

    const run = async (): Promise<{ data: Row[] | null; error: null; count: number | null }> => {
      await yieldToOthers();
      if (mode === "update") beforeUpdate?.();
      const matched = apply();
      const count = options.count === 'exact' ? matched.length : null;
      if (mode === 'update' && patch) {
        state.writes++;
        for (const row of matched) Object.assign(row, patch);
      }
      if (mode === 'delete') {
        state.writes++;
        for (const row of matched) {
          const idx = rows.indexOf(row);
          if (idx >= 0) rows.splice(idx, 1);
        }
      }
      return { data: matched.slice(0, options.limit).map((r) => ({
        ...r,
        ...Object.fromEntries(jsonAliases(options.columns).map(([alias, path]) => [alias, columnValue(r, path)])),
      })), error: null, count };
    };

    const builder = {
      eq: (col: string, value: unknown) =>
        makeQuery(rows, [...filters, (r) => columnValue(r, col) === value], mode, patch, options),
      neq: (col: string, value: unknown) =>
        makeQuery(rows, [...filters, (r) => r[col] !== value], mode, patch, options),
      not: (col: string, operator: 'like' | 'is', pattern: string | null) => {
        if (operator === 'is' && pattern === null) return makeQuery(rows, [...filters, (r) => (r[col] ?? null) !== null], mode, patch, options);
        if (operator !== 'like' || pattern === null) throw new Error('Unsupported fake filter');
        const escaped = pattern.split('').map((char) => char === '%' ? '.*' : char === '_' ? '.' : '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join('');
        const matches = new RegExp('^' + escaped + '$');
        return makeQuery(rows, [...filters, (r) => {
          const value = columnValue(r, col);
          return typeof value === 'string' && !matches.test(value);
        }], mode, patch, options);
      },
      in: (col: string, values: readonly unknown[]) =>
        makeQuery(rows, [...filters, (r) => values.includes(r[col])], mode, patch, options),
      contains: (col: string, values: readonly unknown[]) =>
        makeQuery(rows, [...filters, (r) => {
          const actual = columnValue(r, col);
          return Array.isArray(actual) && values.every((value) => actual.includes(value));
        }], mode, patch, options),
      is: (col: string, value: unknown) =>
        makeQuery(rows, [...filters, (r) => (r[col] ?? null) === value], mode, patch, options),
      lt: (col: string, value: string | number) =>
        makeQuery(rows, [...filters, (r) => String(r[col]) < String(value)], mode, patch, options),
      lte: (col: string, value: string | number) =>
        makeQuery(rows, [...filters, (r) => String(r[col]) <= String(value)], mode, patch, options),
      gt: (col: string, value: string | number) =>
        makeQuery(rows, [...filters, (r) => String(r[col] ?? '') > String(value)], mode, patch, options),
      gte: (col: string, value: string | number) =>
        makeQuery(rows, [...filters, (r) => String(r[col] ?? '') >= String(value)], mode, patch, options),
      /** Operator `match` z PostgREST, czyli `~` w Postgresie: NULL nie pasuje nigdy. */
      filter: (col: string, operator: 'match', pattern: string) => {
        if (operator !== 'match') throw new Error('Unsupported fake filter');
        return makeQuery(rows, [...filters, (r) => {
          const value = columnValue(r, col);
          return typeof value === 'string' && new RegExp(pattern).test(value);
        }], mode, patch, options);
      },
      or: (expression: string) => {
        const clauses = expression.split(',').map((part) => {
          const match = /^(payment_date|created_at|transaction_date|booking_date|imported_at)\.gte\.(.+)$/.exec(part);
          if (!match) throw new Error('Unsupported fake OR filter: ' + part);
          return { column: match[1]!, cutoff: match[2]! };
        });
        return makeQuery(rows, [...filters, (row) => clauses.some(({ column, cutoff }) => {
          const value = columnValue(row, column);
          return typeof value === 'string' && value >= cutoff;
        })], mode, patch, options);
      },
      order: (column: string, opts?: { ascending?: boolean }) =>
        makeQuery(rows, filters, mode, patch, {
          ...options,
          sort: [...(options.sort ?? []), { column, ascending: opts?.ascending ?? true }],
        }),
      limit: (value: number) => makeQuery(rows, filters, mode, patch, { ...options, limit: value }),
      /** Stronicowanie — tnie PO filtrach, tak jak robi to PostgREST. */
      range: (from: number, to: number) =>
        makeQuery(rows, filters, mode, patch, { ...options, bounds: [from, to] }),
      select: (columns?: string, selectOptions?: { count?: 'exact' }) =>
        makeQuery(rows, filters, mode, patch, { ...options, columns, count: selectOptions?.count ?? options.count }),
      maybeSingle: async () => {
        const { data } = await run();
        return { data: data?.[0] ?? null, error: null };
      },
      single: async () => {
        const { data } = await run();
        return { data: data?.[0] ?? null, error: null };
      },
      then: (resolve: (v: { data: Row[] | null; error: null; count: number | null }) => unknown, reject?: (e: unknown) => unknown) =>
        run().then(resolve, reject),
    };

    return builder;
  }

  /**
   * `flo_close_proposal` (00247): karta i decyzja w JEDNYM kroku po oddaniu sterowania.
   * Prawdziwą funkcję sprawdza `tests/rls-flo-zamkniecie-karty.test.ts`.
   */
  function closeProposal(args: Record<string, unknown>): boolean {
    const card = tables.flo_proposals.find((r) =>
      r.id === args.p_proposal_id && r.tenant_id === args.p_tenant_id && r.status === args.p_from_status);
    if (!card) return false;
    state.writes += 1;
    const decision = args.p_decision;
    const save = (kind: unknown, next: (old: Row) => Row) => {
      const old = tables.flo_decisions.find((r) => r.tenant_id === args.p_tenant_id && r.kind === kind);
      const base = old ?? { tenant_id: args.p_tenant_id, kind, accepted: 0, dismissed: 0, muted_until: null, last_at: args.p_now };
      Object.assign(base, next(base));
      if (!old) tables.flo_decisions.push(base);
    };
    if (decision === 'accepted') {
      Object.assign(card, { status: 'done', executed_at: args.p_now });
      if (args.p_payload) card.payload = { ...(card.payload as Row), ...(args.p_payload as Row) };
      for (const kind of [card.kind, card.topic_key]) {
        save(kind, (d) => ({ accepted: Number(d.accepted) + 1, dismissed: 0, muted_until: null, last_at: args.p_now }));
      }
      return true;
    }
    Object.assign(card, {
      status: 'dismissed', dismissed_reason: decision, dismissed_by: args.p_user_id, dismissed_at: args.p_now,
    });
    const muteAfter = Number(args.p_mute_after);
    if (decision === 'not_now') {
      save(card.topic_key, (d) => {
        const dismissed = Number(d.dismissed) + 1;
        return { dismissed, muted_until: dismissed >= muteAfter ? args.p_mute_until : d.muted_until, last_at: args.p_now };
      });
    } else if (decision === 'silence_subject') {
      save(card.topic_key, () => ({ muted_until: args.p_mute_until }));
    } else {
      save(decision === 'never' ? card.kind : card.topic_key, (d) => ({
        dismissed: Math.max(Number(d.dismissed), muteAfter), muted_until: args.p_mute_until, last_at: args.p_now,
      }));
    }
    return true;
  }

  const client = {
    /** `flo_record_usage` (00105): dodawanie w JEDNYM kroku po oddaniu sterowania — jak w bazie. */
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'flo_close_proposal') {
        await yieldToOthers();
        return { data: closeProposal(args), error: null };
      }
      // 00280: zamyka tylko kartę o tej samej treści. Prawdziwą funkcję sprawdza `tests/rls-mobile-pytania-odpowiedz.test.ts`.
      if (fn === 'flo_dismiss_unchanged_proposal') {
        await yieldToOthers();
        const card = tables.flo_proposals.find((r) => r.id === args.p_proposal_id);
        const zmieniona = Object.entries(args.p_expected as Row).some(([pole, v]) => JSON.stringify(card?.[pole]) !== JSON.stringify(v));
        return { data: !zmieniona && closeProposal({ ...args, p_from_status: 'open' }), error: null };
      }
      if (fn !== 'flo_record_usage') throw new Error('Nieobsługiwane RPC w atrapie: ' + fn);
      await yieldToOthers();
      state.writes += 1;
      const row = tables.flo_usage.find((r) => r.tenant_id === args.p_tenant_id && r.day === args.p_day);
      if (row) {
        row.input_tokens = Number(row.input_tokens ?? 0) + Number(args.p_input_tokens);
        row.output_tokens = Number(row.output_tokens ?? 0) + Number(args.p_output_tokens);
        row.cost_usd = Number(row.cost_usd ?? 0) + Number(args.p_cost_usd);
        row.calls = Number(row.calls ?? 0) + 1;
      } else {
        tables.flo_usage.push({
          tenant_id: args.p_tenant_id, day: args.p_day, input_tokens: args.p_input_tokens,
          output_tokens: args.p_output_tokens, cost_usd: args.p_cost_usd, calls: 1,
        });
      }
      return { error: null };
    },
    from(table: keyof Tables) {
      const rows = tables[table];
      return {
        select: (columns?: string, options?: { count?: 'exact' }) => makeQuery(rows, [], 'read', undefined, { ...options, columns }),
        insert: (payload: Row | Row[]) => {
          const incoming = Array.isArray(payload) ? payload : [payload];
          const inserted: Row[] = [];
          const run = async () => {
            await yieldToOthers();
            state.writes++;
            if (table === 'flo_approvals' && incoming.some((row) =>
              rows.some((existing) => existing.proposal_id === row.proposal_id && existing.consumed_at == null))) {
              return { data: null, error: { code: '23505', message: 'duplicate approval' } };
            }
            // `flo_proposals_topic_live` z 00061: jeden temat to najwyżej jedna żywa karta.
            const zywa = (r: Row) => ['open', 'approved'].includes(String(r.status ?? 'open'));
            if (table === 'flo_proposals' && incoming.some((row) => row.topic_key !== undefined &&
              rows.some((r) => zywa(r) && zywa(row) && r.tenant_id === row.tenant_id && r.topic_key === row.topic_key))) {
              return { data: null, error: { code: '23505', message: 'duplicate topic' } };
            }
            // UNIQUE (tenant_id, match_type, match_value) z 00034.
            if (table === 'categorization_rules' && incoming.some((row) =>
              rows.some((r) => ['tenant_id', 'match_type', 'match_value'].every((k) => r[k] === row[k])))) {
              return { data: null, error: { code: '23505', message: 'duplicate rule' } };
            }
            for (const row of incoming) {
              const withId = {
                id: row.id ?? `id-${rows.length + 1}`,
                ...INSERT_DEFAULTS[table],
                ...row,
              };
              rows.push(withId);
              inserted.push(withId);
            }
            return { data: inserted.map((r) => ({ ...r })), error: null };
          };
          return {
            select: () => ({
              maybeSingle: async () => {
                const { data, error } = await run();
                return { data: data?.[0] ?? null, error };
              },
              single: async () => {
                const { data, error } = await run();
                return { data: data?.[0] ?? null, error };
              },
            }),
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
              run().then(resolve, reject),
          };
        },
        upsert: (payload: Row | Row[], opts?: { onConflict?: string }) => {
          const incoming = Array.isArray(payload) ? payload : [payload];
          const keys = (opts?.onConflict ?? 'id').split(',').map((k) => k.trim());
          const run = async () => {
            await yieldToOthers();
            state.writes++;
            for (const row of incoming) {
              const existing = rows.find((r) => keys.every((k) => r[k] === row[k]));
              if (existing) Object.assign(existing, row);
              else rows.push({ ...row });
            }
            return { data: null, error: null };
          };
          return {
            select: () => makeQuery(rows, [], 'read'),
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
              run().then(resolve, reject),
          };
        },
        // `count: 'exact'` jak w supabase-js: liczba zmienionych wierszy w `count`.
        update: (patch: Row, opts?: { count?: 'exact' }) =>
          makeQuery(rows, [], 'update', patch, { count: opts?.count }),
        delete: () => makeQuery(rows, [], 'delete'),
      };
    },
  } as unknown as FloDbClient;

  return {
    client,
    tables,
    get writes() {
      return state.writes;
    },
  } as FakeDb;
}
