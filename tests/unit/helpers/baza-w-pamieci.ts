/**
 * Baza w pamięci dla testów łańcucha „import → baza → eksport”: ten sam
 * klient obsługuje zapytania silnika importu (`@/lib/supabase/server`)
 * i pobierania danych eksportu (`@/lib/supabase/admin`). Wiersze zapisane
 * przez import czyta potem eksport — bez ręcznego przepisywania.
 *
 * Obsługa: select (kolumny, count/head), insert (wiersz albo tablica, z
 * `.select()` zwraca wstawione), update, delete, eq/neq/in/is/not/gte/lte/gt/lt, overlaps,
 * `or` dla kontroli środowiska z data-fetchera, wyszukiwania
 * (`searchOrFilter`: ilike/eq) i proste alternatywy warunków
 * (`orPredicate` atrapy: dzień wpływu E11), order, limit, range, single,
 * maybeSingle. Kolumny JSON jak w PostgREST: `alias:kolumna->klucz` w select
 * (pełny wiersz zostaje, alias dochodzi) i `kolumna->klucz` w filtrach.
 */

import { orPredicate } from '@/lib/demo/fake-postgrest';

export type Row = Record<string, unknown>;

export interface MemoryTables {
  [table: string]: Row[];
}

let nextId = 1;

/** `fa3_data->annotations` / `fa3_data->>key` — wartość ze ścieżki JSON (jak PostgREST). */
function valueAt(row: Row, key: string): unknown {
  const parts = key.split(/->>?/);
  let value: unknown = row[parts[0]!];
  for (const part of parts.slice(1)) {
    value = value && typeof value === 'object' && !Array.isArray(value) ? (value as Row)[part] : undefined;
  }
  return value;
}

/** Aliasy `alias:kolumna->klucz` (i `kolumna->klucz` bez aliasu) z listy select. */
function jsonAliases(columns: string | undefined): Array<[string, string]> {
  if (!columns) return [];
  return columns.split(',').map((c) => c.trim()).filter((c) => c.includes('->')).map((c) => {
    const [alias, path] = c.includes(':') ? c.split(':') as [string, string] : [c.split(/->>?/).pop()!, c];
    return [alias.trim(), path.trim()];
  });
}

/** `->>` daje w PostgREST tekst, więc `true` z JSON porównuje się z „true”. */
const tekstJson = (key: string, value: unknown): unknown => (key.includes('->>') && value != null ? String(value) : value);

export function memoryClient(
  tables: MemoryTables,
  options: {
    failInsertInto?: readonly string[];
    failUpdateOf?: readonly string[];
    /**
     * Limit wierszy odpowiedzi SELECT jak `PGRST_DB_MAX_ROWS` na produkcji
     * (1000): ucina BEZ błędu. Domyślnie bez limitu (sesja 27 planu skalowania).
     */
    maxRows?: number;
  } = {},
) {
  function from(table: string) {
    const rows = (tables[table] ??= []);
    const predicates: Array<(r: Row) => boolean> = [];
    let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: Row | Row[] = {};
    let head = false;
    let singular = false;
    const sorts: { key: string; ascending: boolean }[] = [];
    let limitN: number | null = null;
    let window: [number, number] | null = null;
    let inserted: Row[] = [];
    let aliases: Array<[string, string]> = [];

    const exec = () => {
      if (op === 'insert') {
        if (options.failInsertInto?.includes(table)) return { data: null, error: { message: 'db down' }, count: null };
        const list = Array.isArray(payload) ? payload : [payload];
        inserted = list.map((p) => ({ id: p.id ?? `${table}-${nextId++}`, ...p }));
        rows.push(...inserted);
        const data = inserted.map((r) => ({ ...r }));
        return { data: singular ? data[0] ?? null : data, error: null, count: null };
      }
      let hit = rows.filter((r) => predicates.every((p) => p(r)));
      if (op === 'update') {
        if (options.failUpdateOf?.includes(table)) return { data: null, error: { message: 'db down' }, count: null };
        hit.forEach((r) => Object.assign(r, payload));
        const data = hit.map((r) => ({ ...r }));
        return { data: singular ? data[0] ?? null : data, error: null, count: null };
      }
      if (op === 'delete') {
        for (const r of hit) rows.splice(rows.indexOf(r), 1);
        const data = hit.map((r) => ({ ...r }));
        return { data: singular ? data[0] ?? null : data, error: null, count: null };
      }
      if (sorts.length > 0) {
        // Jak w PostgREST: pierwszy `order` jest główny, a klucz może być ścieżką JSON. Brak wartości idzie na początek.
        hit = [...hit].sort((a, b) => sorts.reduce(
          (wynik, { key, ascending }) => wynik || String(valueAt(a, key) ?? '').localeCompare(String(valueAt(b, key) ?? '')) * (ascending ? 1 : -1), 0));
      }
      const count = hit.length;
      if (window) hit = hit.slice(window[0], window[1] + 1);
      if (limitN !== null) hit = hit.slice(0, limitN);
      if (options.maxRows !== undefined) hit = hit.slice(0, options.maxRows);
      const data = hit.map((r) => ({ ...r, ...Object.fromEntries(aliases.map(([alias, path]) => [alias, valueAt(r, path) ?? null])) }));
      return { data: head ? null : singular ? data[0] ?? null : data, error: null, count };
    };

    const q = {
      select: (cols?: string, options?: { head?: boolean; count?: string }) => {
        head = Boolean(options?.head);
        aliases = jsonAliases(cols);
        return q;
      },
      insert: (p: Row | Row[]) => { op = 'insert'; payload = p; return q; },
      update: (p: Row) => { op = 'update'; payload = p; return q; },
      delete: () => { op = 'delete'; return q; },
      eq: (k: string, v: unknown) => { predicates.push((r) => tekstJson(k, valueAt(r, k)) === v); return q; },
      neq: (k: string, v: unknown) => { predicates.push((r) => r[k] !== v); return q; },
      in: (k: string, vs: unknown[]) => { predicates.push((r) => vs.includes(r[k])); return q; },
      /** Tylko wzorzec `%tekst%` (zawiera), z rozróżnianiem wielkości liter jak LIKE. */
      like: (k: string, wzorzec: string) => {
        const m = /^%([^%_\\]+)%$/.exec(wzorzec);
        if (!m) throw new Error(`baza w pamięci: like obsługuje tylko „%tekst%”, nie „${wzorzec}”`);
        predicates.push((r) => String(r[k] ?? '').includes(m[1]!));
        return q;
      },
      overlaps: (k: string, vs: unknown[]) => {
        predicates.push((r) => Array.isArray(r[k]) && (r[k] as unknown[]).some((x) => vs.includes(x)));
        return q;
      },
      is: (k: string, v: unknown) => { predicates.push((r) => (valueAt(r, k) ?? null) === v); return q; },
      not: (k: string, operator: string, v: unknown) => {
        if (operator === 'is') predicates.push((r) => (r[k] ?? null) !== v);
        else if (operator === 'in') {
          const values = String(v).replace(/^\(|\)$/g, '').split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
          predicates.push((r) => !values.includes(String(r[k])));
        } else predicates.push((r) => r[k] !== v);
        return q;
      },
      // `null` nie spełnia warunku, jak w SQL (tekst „null” jest większy od każdej daty).
      gte: (k: string, v: unknown) => { predicates.push((r) => r[k] != null && String(r[k]) >= String(v)); return q; },
      lte: (k: string, v: unknown) => { predicates.push((r) => r[k] != null && String(r[k]) <= String(v)); return q; },
      gt: (k: string, v: unknown) => { predicates.push((r) => r[k] != null && String(r[k]) > String(v)); return q; },
      lt: (k: string, v: unknown) => { predicates.push((r) => r[k] != null && String(r[k]) < String(v)); return q; },
      or: (expr: string) => {
        // Kontrola proweniencji data-fetchera: przyjęte bez środowiska albo z innego.
        const m = /^ksef_environment\.is\.null,ksef_environment\.neq\.(test|demo|production)$/.exec(expr);
        if (m) {
          predicates.push((r) => r.ksef_environment == null || r.ksef_environment !== m[1]);
          return q;
        }
        if (!expr.includes('.ilike.')) {
          predicates.push(orPredicate(expr)); // rzuca przy nieobsługiwanym warunku
          return q;
        }
        // Wyszukiwanie `searchOrFilter` (lista faktur, wybór faktury do korekty):
        // `kolumna.ilike.%fraza%` i `kolumna.eq.wartość`, rozdzielone przecinkami.
        const parts = expr.split(',').map((part) => /^([\w>-]+?)\.(ilike|eq)\.(.*)$/.exec(part));
        if (parts.some((p) => !p)) throw new Error(`baza w pamięci: nieobsługiwany filtr or(${expr})`);
        const tests = parts.map((p) => {
          const [, key, op, value] = p as RegExpExecArray as unknown as [string, string, string, string];
          if (op === 'eq') return (r: Row) => String(valueAt(r, key)) === value || Number(valueAt(r, key)) === Number(value);
          const needle = value.replace(/^%|%$/g, '').toLowerCase();
          return (r: Row) => String(valueAt(r, key) ?? '').toLowerCase().includes(needle);
        });
        predicates.push((r) => tests.some((t) => t(r)));
        return q;
      },
      /** `filter('fa3_data->>pole', 'gte', '6')`: jeden warunek w zapisie PostgREST. Używa go `inbox-backfill` (licznik faktur po wyczerpaniu prób). */
      filter: (k: string, operator: string, v: unknown) => { predicates.push(orPredicate(`${k}.${operator}.${String(v)}`)); return q; },
      order: (key: string, o?: { ascending?: boolean }) => { sorts.push({ key, ascending: o?.ascending ?? true }); return q; },
      limit: (n: number) => { limitN = n; return q; },
      range: (a: number, b: number) => { window = [a, b]; return q; },
      single: () => { singular = true; return q; },
      maybeSingle: () => { singular = true; return q; },
      then: <A, B>(ok: (v: ReturnType<typeof exec>) => A, fail?: (e: unknown) => B) => Promise.resolve(exec()).then(ok, fail),
    };
    return q;
  }
  return { from };
}
