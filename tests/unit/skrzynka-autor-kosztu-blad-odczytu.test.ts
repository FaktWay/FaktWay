import { createClient } from '@supabase/supabase-js';
import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { opcje } from '../filtr/generatory/ustawienia';

/**
 * Ustalenie z #802 („Osobne ustalenia”, punkt 1; R1 `koszty`): job skrzynki
 * `auto-categorize-inbox` czytał autora kosztu z `memberships` bez `error`.
 * Limit czasu, 5xx bramki, przerwa bazy albo odpowiedź bez listy wierszy
 * wyglądały jak firma bez użytkownika: krok rzucał `NonRetriableError`
 * („Brak użytkownika w tenancie”), pg-boss nie ponawiał, kosztu nie było,
 * a zgłoszenie mówiło o firmie bez członków. Błąd samego odczytu właściciela
 * przy udanym drugim odczycie dawał koszt z autorem innym niż właściciel.
 *
 * Ta sama klasa błędu w innych odczytach tego joba:
 * - odczyt faktury do kosztu (`fetch-invoice-with-currency`) zamieniał każdy
 *   błąd na „Faktura nie istnieje”;
 * - sprawdzenie faktury przed zapisem kosztu zamieniało odpowiedź bez wiersza
 *   i bez błędu na „requires reconciliation”;
 * - po błędzie odczytu stanu faktury na starcie (`check-already-processed`)
 *   job szedł pełną drogą, która przy zastanym koszcie nie dopisywała terminu,
 *   rachunku i MPP z pliku, a potem gasiła znacznik: warunki płatności ginęły
 *   na stałe;
 * - odczyty do dopasowania paragonu (`find-receipt-for-fp`) przy odpowiedzi
 *   bez treści kończyły „bez kandydata” i gasiły znacznik: faktura do paragonu
 *   nie łączyła się z paragonem z NIP, więc zakup mógł wejść do KPiR dwa razy,
 *   bez ostrzeżenia dla klienta.
 *
 * Testy idą przez prawdziwy runner, prawdziwy `step` workera, prawdziwego
 * klienta Supabase, prawdziwą kategoryzację (reguła firmy po NIP, bez AI),
 * prawdziwy odczyt warunków płatności i znacznika FP z pliku, prawdziwe
 * dopasowanie paragonu i prawdziwy dzwonek. Atrapy modułów są dwie:
 * `@/lib/supabase/server` (klient z atrapą `fetch`, czyli PostgREST
 * w pamięci, z RPC dzwonka i dopasowania paragonu) i `@/lib/storage/r2-client`
 * (klient S3 magazynu). Limit czasu klienta to odrzucony `fetch` z tym samym
 * `SupabaseTimeoutError`, który rzuca `createSupabaseFetch`; samego zegara
 * test nie uruchamia.
 *
 * Czego te testy nie obejmują (osobne ustalenia w opisie PR): błędów odczytu
 * reguł kategorii (`lib/categorization/rule-engine.ts`) i ustawień VAT firmy
 * (`readTenantVatExemption`). Atrapa nie wstrzykuje tam błędów.
 */

type Row = Record<string, unknown>;

const m = vi.hoisted(() => ({
  client: null as unknown,
  /** Magazyn R2: klucz → treść pliku. */
  r2: new Map<string, string>(),
  /** Magazyn chwilowo nie odpowiada (błąd sieci w tej próbie zadania). */
  r2Down: false,
}));

vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Config: () => ({
    accountId: 'test',
    accessKeyId: 'test',
    secretAccessKey: 'test',
    bucketName: 'faktury-test',
    endpoint: 'https://r2.example.invalid',
  }),
  getR2Client: () => ({
    send: async (command: { input: { Key: string } }) => {
      if (m.r2Down) throw Object.assign(new Error('getaddrinfo EAI_AGAIN r2.example.invalid'), { code: 'EAI_AGAIN' });
      const content = m.r2.get(command.input.Key);
      if (content === undefined) throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
      return { Body: { transformToByteArray: async () => new TextEncoder().encode(content) } };
    },
  }),
}));

import { NonRetriableError } from '@/lib/jobs/errors';
import type { JobContext } from '@/lib/jobs/registry';
import { runAutoCategorizeInbox } from '@/lib/jobs/runners/auto-categorize-inbox';
import { createJobStep } from '@/lib/jobs/step-shim';
import { SupabaseTimeoutError, WORKER_READ_TIMEOUT_MS } from '@/lib/supabase/fetch-timeout';

/** Ponowienia kolejki `inbox.invoice-received` (`maxRetries: 2` w `lib/jobs/handlers/package-c.ts`). */
const RETRIES = 2;

const uuid = (group: number, n: number) =>
  `${String(group).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;

const TENANT = uuid(9, 1);
const INVOICE = uuid(1, 1);
/** Fikcyjny NIP testowy (AGENTS.md, „KSeF-specific”). */
const SELLER_NIP = '1234567890';
const XML_PATH = `${TENANT}/ksef/2026/11/${INVOICE}.xml`;
/**
 * Plik FA(3) w archiwum: tylko to, co czytają odczyt warunków płatności (MPP,
 * termin, rachunek) i znacznik faktury do paragonu (`Fa/FP`). Rachunek jak
 * w `koszty-warunki-platnosci.test.ts`.
 */
const XML =
  '<?xml version="1.0" encoding="UTF-8"?><Faktura><Fa><KodWaluty>PLN</KodWaluty>' +
  '<Adnotacje><P_18A>2</P_18A></Adnotacje><FP>1</FP>' +
  '<Platnosc><TerminPlatnosci><Termin>2026-12-02</Termin></TerminPlatnosci><FormaPlatnosci>6</FormaPlatnosci>' +
  '<RachunekBankowy><NrRB>PL61 1090 1014 0000 0712 1981 2874</NrRB></RachunekBankowy></Platnosc></Fa></Faktura>';
/** Warunki płatności z `XML` w kolumnach kosztu (00177). */
const TERMS = {
  payment_due_date: '2026-12-02',
  payment_account: 'PL61109010140000071219812874',
  payment_split: false,
  payment_terms: { zrodlo: 'ksef_xml', liczbaTerminow: 1, problemy: [] },
};
/** Paragon z NIP wgrany wcześniej, kandydat do faktury do paragonu. */
const RECEIPT = uuid(3, 1);
const DANE = { invoiceId: INVOICE, tenantId: TENANT, environment: 'test' as const };
/** Jedyny uprawniony `NonRetriableError` w tych scenariuszach (faktura jest poprawna). */
const NO_MEMBER = `Brak użytkownika w tenancie — nie tworzę expense (faktura ${INVOICE})`;

/** Błędy odczytu, jakie zwraca PostgREST albo bramka przed nim (jak w `archiwum-skrot-xml.test.ts`). */
const FAULTS = {
  'limit czasu zapytania (57014)': () =>
    Response.json(
      { code: '57014', message: 'canceling statement due to statement timeout', details: null, hint: null },
      { status: 500 },
    ),
  // 503 biblioteka ponawia sama (do 3 razy); `Retry-After: 0`, żeby test nie czekał.
  'bramka 503 ze stroną HTML': () =>
    new Response('<html><head><title>503 Service Temporarily Unavailable</title></head></html>', {
      status: 503,
      headers: { 'content-type': 'text/html', 'retry-after': '0' },
    }),
  'baza niedostępna (PGRST001)': () =>
    Response.json(
      { code: 'PGRST001', message: 'Database client error. Retrying the connection.', details: null, hint: null },
      { status: 503, headers: { 'retry-after': '0' } },
    ),
  'brak uprawnień (42501)': () =>
    Response.json({ code: '42501', message: 'permission denied for table', details: null, hint: null }, { status: 403 }),
  // Odrzucony `fetch`: biblioteka nie ponawia i oddaje `error` z pustym kodem.
  'limit czasu klienta (SupabaseTimeoutError)': () => {
    throw new SupabaseTimeoutError(WORKER_READ_TIMEOUT_MS, 'GET');
  },
  // Odpowiedzi spoza umowy: biblioteka oddaje `data: null` bez `error`.
  'pusta odpowiedź 200 bramki': () => new Response('', { status: 200 }),
  '404 bez treści (biblioteka zgłasza 204)': () => new Response('', { status: 404 }),
} satisfies Record<string, () => Response>;

type Fault = keyof typeof FAULTS;
const FAULT_NAMES = Object.keys(FAULTS) as Fault[];

/**
 * Odczyty, w które test wstrzykuje błędy, rozpoznawane po tabeli i filtrach:
 * - `faktura-stan`: stan faktury na starcie (`check-already-processed`: znacznik i koszt);
 * - `czlonek-wlasciciel`, `czlonek-dowolny`: autor kosztu z `memberships`;
 * - `faktura-do-kosztu`: odczyt faktury z pozycjami (`fetch-invoice-with-currency`);
 * - `faktura-tozsamosc`: sprawdzenie faktury przed zapisem kosztu (`create-expense`);
 * - `koszt-istniejacy`: odczyt kosztu tej faktury przed zapisem i po konflikcie 23505;
 * - `faktura-paragon`, `paragony`: faktura i paragony z NIP do dopasowania (`find-receipt-for-fp`).
 */
type Site =
  | 'faktura-stan'
  | 'czlonek-wlasciciel'
  | 'czlonek-dowolny'
  | 'faktura-do-kosztu'
  | 'faktura-tozsamosc'
  | 'koszt-istniejacy'
  | 'faktura-paragon'
  | 'paragony';
const SITES: Site[] = [
  'faktura-stan',
  'czlonek-wlasciciel',
  'czlonek-dowolny',
  'faktura-do-kosztu',
  'faktura-tozsamosc',
  'koszt-istniejacy',
  'faktura-paragon',
  'paragony',
];

function siteOf(method: string, table: string, params: URLSearchParams): Site | null {
  if (method !== 'GET') return null;
  const select = params.get('select') ?? '';
  if (table === 'memberships') return params.has('role') ? 'czlonek-wlasciciel' : 'czlonek-dowolny';
  if (table === 'invoices' && select.includes('invoice_line_items')) return 'faktura-do-kosztu';
  if (table === 'invoices' && select.includes('expenses')) return 'faktura-stan';
  if (table === 'invoices' && params.has('origin')) return 'faktura-tozsamosc';
  if (table === 'invoices' && select.includes('gross_total')) return 'faktura-paragon';
  if (table === 'expenses' && params.get('ksef_invoice_id') === 'is.null') return 'paragony';
  if (table === 'expenses' && select === 'id' && params.has('ksef_invoice_id')) return 'koszt-istniejacy';
  return null;
}

/** Wartość kolumny; `a->>b` jak w PostgREST: pole JSON jako tekst. */
function valueOf(row: Row, column: string): unknown {
  const arrow = column.indexOf('->>');
  if (arrow === -1) return row[column];
  const base = row[column.slice(0, arrow)];
  const value = base && typeof base === 'object' ? (base as Row)[column.slice(arrow + 3)] : undefined;
  return value == null ? null : String(value);
}

function compare(a: unknown, b: string): number {
  const x = Number(a);
  const y = Number(b);
  if (typeof a === 'number' && Number.isFinite(y)) return x - y;
  return String(a) < b ? -1 : String(a) > b ? 1 : 0;
}

/** Warunek z adresu: tylko operatory, których używa ten job. */
function condition(column: string, raw: string): (row: Row) => boolean {
  if (raw === 'is.null') return (row) => valueOf(row, column) == null;
  if (raw === 'not.is.null') return (row) => valueOf(row, column) != null;
  const dot = raw.indexOf('.');
  const op = raw.slice(0, dot);
  const value = raw.slice(dot + 1);
  const known = (test: (v: unknown) => boolean) => (row: Row) => {
    const v = valueOf(row, column);
    return v != null && test(v);
  };
  switch (op) {
    case 'eq':
      return known((v) => String(v) === value);
    case 'neq':
      return known((v) => String(v) !== value);
    case 'gt':
      return known((v) => compare(v, value) > 0);
    case 'gte':
      return known((v) => compare(v, value) >= 0);
    case 'lt':
      return known((v) => compare(v, value) < 0);
    case 'lte':
      return known((v) => compare(v, value) <= 0);
    default:
      throw new Error(`atrapa PostgREST: nieobsługiwany operator ${raw} (${column})`);
  }
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'columns', 'on_conflict']);

/** Osadzenia z `select`, których używa job: tabela → relacja → tabela wierszy i kolumna klucza. */
const EMBEDS: Record<string, Record<string, { table: string; key: string }>> = {
  invoices: {
    invoice_line_items: { table: 'invoice_line_items', key: 'invoice_id' },
    expenses: { table: 'expenses', key: 'ksef_invoice_id' },
  },
};

/** `a,b,rel!hint(c,d)` → pozycje najwyższego poziomu. */
function parseSelect(raw: string): Array<{ name: string; inner: string | null }> {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (i === raw.length || (ch === ',' && depth === 0)) {
      items.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  return items.filter(Boolean).map((item) => {
    const open = item.indexOf('(');
    if (open === -1) return { name: item, inner: null };
    return { name: item.slice(0, open).split('!')[0]!, inner: item.slice(open + 1, -1) };
  });
}

function project(tables: Record<string, Row[]>, table: string, row: Row, select: string | null): Row {
  if (!select || select === '*') return { ...row };
  const out: Row = {};
  for (const { name, inner } of parseSelect(select)) {
    if (inner === null) {
      if (name === '*') Object.assign(out, row);
      else out[name] = row[name] ?? null;
      continue;
    }
    const rel = EMBEDS[table]?.[name];
    if (!rel) throw new Error(`atrapa PostgREST: nieznane osadzenie ${table}.${name}`);
    out[name] = (tables[rel.table] ?? [])
      .filter((child) => child[rel.key] === row.id)
      .map((child) => project(tables, rel.table, child, inner));
  }
  return out;
}

/** `.single()`: PostgREST oddaje obiekt albo 406 PGRST116, gdy wierszy nie jest dokładnie jeden. */
function respond(rows: Row[], singular: boolean, status = 200): Response {
  if (!singular) return Response.json(rows, { status });
  if (rows.length === 1) return Response.json(rows[0], { status });
  return Response.json(
    {
      code: 'PGRST116',
      details: `The result contains ${rows.length} rows`,
      hint: null,
      message: 'JSON object requested, multiple (or no) rows returned',
    },
    { status: 406 },
  );
}

/** Indeks 00121: jeden koszt na fakturę KSeF w firmie. */
function uniqueViolation(table: string, row: Row, rows: Row[]): Response | null {
  if (table !== 'expenses' || row.ksef_invoice_id == null) return null;
  if (!rows.some((r) => r.tenant_id === row.tenant_id && r.ksef_invoice_id === row.ksef_invoice_id)) return null;
  return Response.json(
    {
      code: '23505',
      message: 'duplicate key value violates unique constraint "uq_expenses_tenant_ksef_invoice"',
      details: null,
      hint: null,
    },
    { status: 409 },
  );
}

/**
 * PostgREST w pamięci. `fault(site)` decyduje, czy odczyt pada w bieżącej
 * próbie zadania (także w ponowieniach biblioteki); `intercept(site)` podmienia
 * odpowiedź albo stan bazy tuż przed odczytem (scenariusze bez błędu).
 */
function server(tables: Record<string, Row[]>) {
  const srv = {
    fault: null as ((site: Site) => Fault | null) | null,
    intercept: null as ((site: Site) => Response | null) | null,
    /** Odczyty, które w bieżącej próbie dostały błąd. */
    faulted: new Set<Site>(),
    /** Wywołania RPC dzwonka (`app_notification_publish`). */
    notifications: [] as Row[],
    /** Dopasowania paragonu zapisane przez RPC `match_receipt_to_ksef_invoice`. */
    receiptMatches: [] as Row[],
    client: null as unknown,
  };
  let seq = 0;
  srv.client = createClient('https://database.example.invalid', 'synthetic-local-key', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        const singular = (headers.get('accept') ?? '').includes('application/vnd.pgrst.object+json');
        const representation = (headers.get('prefer') ?? '').includes('return=representation');
        const path = url.pathname.replace(/^\/rest\/v1\//, '');
        const body = typeof init?.body === 'string' && init.body !== '' ? (JSON.parse(init.body) as Row | Row[]) : null;

        if (path.startsWith('rpc/')) {
          if (path === 'rpc/app_notification_publish' && body && !Array.isArray(body)) {
            srv.notifications.push(body);
            return Response.json(1);
          }
          // RPC 00175 w skrócie: koszt faktury ze skrzynki dostaje dopasowanie
          // raz, powtórka to `already_recorded` (samą funkcję SQL sprawdza
          // `tests/rls-faktura-do-paragonu.test.ts`).
          if (path === 'rpc/match_receipt_to_ksef_invoice' && body && !Array.isArray(body)) {
            const invoiceCost = (tables.expenses ?? []).find(
              (e) =>
                e.id === body.p_invoice_expense_id &&
                e.tenant_id === body.p_tenant_id &&
                e.source === 'ksef_inbox' &&
                e.ksef_invoice_id != null,
            );
            if (!invoiceCost) return Response.json('not_applicable');
            if (srv.receiptMatches.some((r) => r.p_invoice_expense_id === body.p_invoice_expense_id)) {
              return Response.json('already_recorded');
            }
            srv.receiptMatches.push(body);
            return Response.json(body.p_auto_link === true ? 'linked' : 'candidates');
          }
          return Response.json(
            { code: 'PGRST202', message: `atrapa PostgREST: brak funkcji ${path}`, details: null, hint: null },
            { status: 404 },
          );
        }

        const table = path;
        const site = siteOf(method, table, url.searchParams);
        if (site) {
          const replaced = srv.intercept?.(site) ?? null;
          if (replaced) return replaced;
          const fault = srv.fault?.(site) ?? null;
          if (fault) {
            srv.faulted.add(site);
            return FAULTS[fault]();
          }
        }

        const rows = (tables[table] ??= []);
        let filters: Array<(row: Row) => boolean>;
        try {
          filters = [...url.searchParams]
            .filter(([key]) => !RESERVED.has(key))
            .map(([key, raw]) => condition(key, raw));
        } catch (e) {
          return Response.json({ code: 'PGRST100', message: String(e), details: null, hint: null }, { status: 400 });
        }
        const select = url.searchParams.get('select');
        const matching = () => rows.filter((row) => filters.every((f) => f(row)));

        if (method === 'GET') {
          let found = matching();
          const order = url.searchParams.get('order');
          if (order) {
            const [column, direction] = order.split('.') as [string, string | undefined];
            found = [...found].sort((a, b) => {
              const c = String(a[column]) < String(b[column]) ? -1 : String(a[column]) > String(b[column]) ? 1 : 0;
              return direction === 'desc' ? -c : c;
            });
          }
          const limit = Number(url.searchParams.get('limit') ?? 1000);
          return respond(found.slice(0, limit).map((row) => project(tables, table, row, select)), singular);
        }
        if (method === 'POST' && body) {
          const created: Row[] = [];
          for (const value of Array.isArray(body) ? body : [body]) {
            const row: Row = { id: uuid(5, (seq += 1)), ...value };
            const refused = uniqueViolation(table, row, [...rows, ...created]);
            if (refused) return refused;
            created.push(row);
          }
          rows.push(...created);
          return representation
            ? respond(created.map((row) => project(tables, table, row, select)), singular, 201)
            : new Response(null, { status: 201 });
        }
        if (method === 'PATCH' && body && !Array.isArray(body)) {
          const updated = matching();
          for (const row of updated) Object.assign(row, body);
          return representation
            ? respond(updated.map((row) => project(tables, table, row, select)), singular)
            : new Response(null, { status: 204 });
        }
        return Response.json(
          { code: 'PGRST000', message: `atrapa PostgREST: nieobsługiwane ${method} ${table}`, details: null, hint: null },
          { status: 400 },
        );
      },
    },
  });
  return srv;
}

type Role = 'owner' | 'admin' | 'member' | 'accountant';
type Status = 'active' | 'suspended' | 'revoked';
interface Member {
  role: Role;
  status: Status;
}

/**
 * Faktura ze skrzynki (przyjęta, z plikiem w archiwum i zapalonym znacznikiem
 * `_pendingFullFetch`), reguła kategorii firmy po NIP sprzedawcy i członkowie
 * firmy w podanej kolejności (odczyt „dowolnego aktywnego” bierze pierwszego).
 * `receipt`: firma wgrała wcześniej paragon z NIP z tego zakupu.
 */
function scenario(members: Member[], options: { receipt?: boolean } = {}) {
  const membership: Row[] = members.map((member, i) => ({
    id: uuid(6, i + 1),
    organization_id: TENANT,
    user_id: uuid(7, i + 1),
    role: member.role,
    status: member.status,
  }));
  const tables: Record<string, Row[]> = {
    invoices: [
      {
        id: INVOICE,
        tenant_id: TENANT,
        direction: 'incoming',
        origin: 'ksef_inbox',
        ksef_status: 'accepted',
        ksef_environment: 'test',
        ksef_number: `${SELLER_NIP}-20261118-0000000000AB-01`,
        internal_number: 'FV 7/11/2026',
        issue_date: '2026-11-18',
        seller_data: { name: 'Hurtownia Testowa', nip: SELLER_NIP },
        seller_nip: SELLER_NIP,
        gross_total: 123,
        net_total: 100,
        vat_total: 23,
        currency: 'PLN',
        fa3_data: { _pendingFullFetch: true },
        xml_storage_path: XML_PATH,
      },
    ],
    invoice_line_items: [
      { id: uuid(2, 1), invoice_id: INVOICE, name: 'Usługa', quantity: 1, unit_price_net: 100, gross_amount: 123, vat_rate: '23' },
    ],
    memberships: membership,
    categorization_rules: [
      {
        id: uuid(4, 1),
        tenant_id: TENANT,
        match_type: 'nip',
        match_value: SELLER_NIP,
        kpir_column: 'col_13',
        category_label: 'Usługi obce',
        min_amount: null,
        max_amount: null,
        hit_count: 0,
      },
    ],
    tenants: [{ id: TENANT, vat_exemption_basis: null }],
    // Paragon ze zdjęcia: kolumny, które czyta dopasowanie (dzień w oknie FP).
    expenses: options.receipt
      ? [
          {
            id: RECEIPT,
            tenant_id: TENANT,
            source: 'ocr_photo',
            ksef_invoice_id: null,
            document_type: 'simplified_invoice',
            seller_nip: SELLER_NIP,
            gross_amount: 123,
            issue_date: '2026-11-14',
            ocr_extracted_data: null,
          },
        ]
      : [],
    global_feature_flags: [],
  };
  m.r2.set(XML_PATH, XML);
  return { tables, membership };
}

function context() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { step: createJobStep(logger), logger, attempt: 0 } satisfies JobContext;
}

/** Koszty z tej faktury (bez paragonu, który firma wgrała wcześniej). */
const costs = (tables: Record<string, Row[]>) => tables.expenses.filter((e) => e.ksef_invoice_id === INVOICE);

interface Outcome {
  kind: 'ok' | 'retry' | 'non-retriable';
  message: string;
}

/** Jedna próba zadania, jak w workerze: `NonRetriableError` kończy zadanie, inny błąd idzie do ponowienia. */
async function attempt(ctx: JobContext = context()): Promise<Outcome> {
  try {
    await runAutoCategorizeInbox(DANE, ctx);
    return { kind: 'ok', message: '' };
  } catch (e) {
    return { kind: e instanceof NonRetriableError ? 'non-retriable' : 'retry', message: e instanceof Error ? e.message : String(e) };
  }
}

const pending = (tables: Record<string, Row[]>) =>
  (tables.invoices[0]?.fa3_data as Row | undefined)?._pendingFullFetch;

/**
 * Niezmiennik po każdej próbie: `NonRetriableError` tylko „brak użytkownika”
 * w firmie bez aktywnego członka i tylko po udanych odczytach członków; koszt
 * faktury najwyżej jeden, z autorem z aktywnych członków, a gdy firma ma
 * aktywnego właściciela, to z nim; dzwonek najwyżej raz. Znacznik skrzynki
 * gaśnie dopiero po całej pracy: koszt jest, ma warunki płatności z pliku,
 * a paragon z NIP, gdy firma go ma, dostał dopasowanie.
 */
function violations(tables: Record<string, Row[]>, membership: Row[], outcome: Outcome, srv: ReturnType<typeof server>): string[] {
  const found: string[] = [];
  const active = membership.filter((r) => r.status === 'active');
  const owners = active.filter((r) => r.role === 'owner');
  const expenses = costs(tables);
  if (pending(tables) === false) {
    if (expenses.length === 0) found.push('znacznik zgaszony bez kosztu');
    for (const e of expenses) {
      if (e.payment_terms == null) found.push('znacznik zgaszony, a koszt bez warunków płatności z pliku');
    }
    const receipt = tables.expenses.some((e) => e.id === RECEIPT);
    if (receipt && !expenses.some((e) => srv.receiptMatches.some((r) => r.p_invoice_expense_id === e.id))) {
      found.push('znacznik zgaszony bez dopasowania paragonu z NIP');
    }
  }
  if (expenses.length > 1) found.push(`${expenses.length} koszty jednej faktury`);
  for (const e of expenses) {
    if (!active.some((r) => r.user_id === e.created_by)) {
      found.push(`koszt z autorem spoza aktywnych członków firmy (${String(e.created_by)})`);
    } else if (owners.length > 0 && !owners.some((r) => r.user_id === e.created_by)) {
      found.push(`koszt z autorem innym niż aktywny właściciel (${String(e.created_by)})`);
    }
  }
  if (outcome.kind === 'non-retriable') {
    if (outcome.message !== NO_MEMBER) found.push(`NonRetriableError przy poprawnej fakturze: ${outcome.message}`);
    else if (active.length > 0) found.push('NonRetriableError „brak użytkownika” w firmie z aktywnym członkiem');
    else if (srv.faulted.has('czlonek-wlasciciel') || srv.faulted.has('czlonek-dowolny')) {
      found.push('NonRetriableError „brak użytkownika” po błędzie odczytu członków');
    }
  }
  if (srv.notifications.length > 1) found.push(`${srv.notifications.length} wpisy w dzwonku`);
  return found;
}

const OWNER_AFTER_ACCOUNTANT: Member[] = [
  { role: 'accountant', status: 'active' },
  { role: 'owner', status: 'active' },
];
/** Firma bez aktywnego właściciela: autorem kosztu jest aktywny członek (drugi odczyt). */
const NO_ACTIVE_OWNER: Member[] = [
  { role: 'owner', status: 'revoked' },
  { role: 'accountant', status: 'active' },
];

beforeEach(() => {
  m.r2.clear();
  m.r2Down = false;
});

describe('skrzynka: błąd odczytu członków firmy to nie firma bez użytkownika (ustalenie z #802)', () => {
  it.each(FAULT_NAMES)(
    '%s w obu odczytach członków: krok pada do ponowienia, kosztu nie ma; ponowienie od zera tworzy koszt z właścicielem',
    async (fault) => {
      const { tables, membership } = scenario(OWNER_AFTER_ACCOUNTANT);
      const srv = server(tables);
      m.client = srv.client;
      srv.fault = (site) => (site === 'czlonek-wlasciciel' || site === 'czlonek-dowolny' ? fault : null);

      const first = await attempt();
      expect(first.kind).toBe('retry');
      expect(first.message).toMatch(/nie można odczytać właściciela firmy do kosztu faktury/);
      expect(tables.expenses).toEqual([]);
      expect(srv.notifications).toEqual([]);
      expect(pending(tables)).toBe(true);

      // Ponowienie pg-boss: cały handler od nowa, błąd minął.
      srv.fault = null;
      await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
      expect(tables.expenses).toHaveLength(1);
      expect(tables.expenses[0]!.created_by).toBe(membership[1]!.user_id);
      expect(srv.notifications).toHaveLength(1);
      expect(pending(tables)).toBe(false);
    },
  );

  it.each(FAULT_NAMES)(
    '%s tylko w odczycie właściciela: koszt nie powstaje z autorem innym niż właściciel',
    async (fault) => {
      const { tables, membership } = scenario(OWNER_AFTER_ACCOUNTANT);
      const srv = server(tables);
      m.client = srv.client;
      srv.fault = (site) => (site === 'czlonek-wlasciciel' ? fault : null);

      const first = await attempt();
      expect(first.kind).toBe('retry');
      expect(first.message).toMatch(/nie można odczytać właściciela firmy do kosztu faktury/);
      expect(tables.expenses).toEqual([]);

      srv.fault = null;
      await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
      expect(tables.expenses.map((e) => e.created_by)).toEqual([membership[1]!.user_id]);
    },
  );

  it.each(FAULT_NAMES)(
    '%s w odczycie aktywnych członków firmy bez właściciela: krok pada do ponowienia zamiast „brak użytkownika”',
    async (fault) => {
      const { tables, membership } = scenario([
        { role: 'owner', status: 'revoked' },
        { role: 'accountant', status: 'active' },
      ]);
      const srv = server(tables);
      m.client = srv.client;
      srv.fault = (site) => (site === 'czlonek-dowolny' ? fault : null);

      const first = await attempt();
      expect(first.kind).toBe('retry');
      expect(first.message).toMatch(/nie można odczytać aktywnych członków firmy do kosztu faktury/);
      expect(tables.expenses).toEqual([]);

      srv.fault = null;
      await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
      expect(tables.expenses.map((e) => e.created_by)).toEqual([membership[1]!.user_id]);
    },
  );

  it('limit czasu klienta: komunikat ma „bez kodu” i nazwę błędu zamiast pustego kodu', async () => {
    const { tables } = scenario(OWNER_AFTER_ACCOUNTANT);
    const srv = server(tables);
    m.client = srv.client;
    srv.fault = (site) => (site === 'czlonek-wlasciciel' ? 'limit czasu klienta (SupabaseTimeoutError)' : null);

    const first = await attempt();
    expect(first.kind).toBe('retry');
    expect(first.message).toMatch(/nie można odczytać właściciela firmy do kosztu faktury \S+ \(bez kodu: TimeoutError: /);
  });

  /**
   * Odpowiedzi spoza umowy PostgREST w odczytach członków, bez `error`: wiersz
   * bez poprawnego `user_id` i obiekt zamiast listy. `expenses.created_by`
   * dopuszcza NULL (00113), więc runner jest jedyną ochroną przed kosztem bez
   * autora albo z autorem z drugiego odczytu: każda z nich pada do ponowienia.
   * Członek z poprawnym `user_id` w obu firmach to `membership[1]`.
   */
  const OUTSIDE_CONTRACT = [
    ['wiersz z user_id null', () => [{ user_id: null }]],
    ['wiersz bez kolumny user_id', () => [{}]],
    ['wiersz z pustym user_id', () => [{ user_id: '' }]],
    ['wiersz z liczbą zamiast user_id', () => [{ user_id: 7 }]],
    ['null zamiast wiersza', () => [null]],
  ] as const;
  const MEMBER_READS = [
    ['czlonek-wlasciciel', 'właściciela', OWNER_AFTER_ACCOUNTANT],
    ['czlonek-dowolny', 'aktywnych członków', NO_ACTIVE_OWNER],
  ] as const;

  describe.each(MEMBER_READS)('odpowiedź spoza umowy w odczycie %s', (site, who, members) => {
    it.each(OUTSIDE_CONTRACT)('%s: krok pada do ponowienia, kosztu nie ma', async (_name, body) => {
      const { tables } = scenario(members);
      const srv = server(tables);
      m.client = srv.client;
      srv.intercept = (s) => (s === site ? Response.json(body()) : null);

      const first = await attempt();
      expect(first.kind).toBe('retry');
      expect(first.message).toContain(`nie można odczytać ${who} firmy do kosztu faktury ${INVOICE} (wiersz członkostwa bez user_id)`);
      expect(tables.expenses).toEqual([]);
      expect(srv.notifications).toEqual([]);
      expect(pending(tables)).toBe(true);
    });

    it('obiekt zamiast listy, z poprawnym user_id: krok pada do ponowienia, kosztu nie ma', async () => {
      const { tables, membership } = scenario(members);
      const srv = server(tables);
      m.client = srv.client;
      srv.intercept = (s) => (s === site ? Response.json({ user_id: membership[1]!.user_id }) : null);

      const first = await attempt();
      expect(first.kind).toBe('retry');
      expect(first.message).toContain(
        `nie można odczytać ${who} firmy do kosztu faktury ${INVOICE} (odpowiedź bazy bez listy wierszy i bez błędu)`,
      );
      expect(tables.expenses).toEqual([]);
    });
  });

  it('firma bez aktywnego członka (odczyty udane, puste listy): NonRetriableError jak dotąd, kosztu nie ma', async () => {
    const { tables } = scenario([
      { role: 'owner', status: 'revoked' },
      { role: 'member', status: 'suspended' },
    ]);
    const srv = server(tables);
    m.client = srv.client;

    await expect(attempt()).resolves.toEqual({ kind: 'non-retriable', message: NO_MEMBER });
    expect(tables.expenses).toEqual([]);
    expect(srv.notifications).toEqual([]);
    expect(pending(tables)).toBe(true);
  });

  it('firma bez aktywnego właściciela: autorem kosztu jest aktywny członek (bez zmian)', async () => {
    const { tables, membership } = scenario([
      { role: 'owner', status: 'suspended' },
      { role: 'accountant', status: 'active' },
    ]);
    const srv = server(tables);
    m.client = srv.client;

    await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
    expect(tables.expenses.map((e) => e.created_by)).toEqual([membership[1]!.user_id]);
    expect(pending(tables)).toBe(false);
  });
});

describe('skrzynka: błąd odczytu faktury to nie brak faktury (ten sam błąd w tym jobie)', () => {
  it.each(FAULT_NAMES)(
    '%s w odczycie faktury do kosztu: krok pada do ponowienia zamiast „Faktura nie istnieje”',
    async (fault) => {
      const { tables, membership } = scenario(OWNER_AFTER_ACCOUNTANT);
      const srv = server(tables);
      m.client = srv.client;
      srv.fault = (site) => (site === 'faktura-do-kosztu' ? fault : null);

      const first = await attempt();
      expect(first.kind).toBe('retry');
      expect(first.message).toMatch(/nie można odczytać faktury \S+ do kosztu/);
      expect(tables.expenses).toEqual([]);

      srv.fault = null;
      await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
      expect(tables.expenses.map((e) => e.created_by)).toEqual([membership[1]!.user_id]);
    },
  );

  it.each(FAULT_NAMES)(
    '%s w sprawdzeniu faktury przed zapisem kosztu: krok pada do ponowienia z kodem błędu',
    async (fault) => {
      const { tables } = scenario(OWNER_AFTER_ACCOUNTANT);
      const srv = server(tables);
      m.client = srv.client;
      srv.fault = (site) => (site === 'faktura-tozsamosc' ? fault : null);

      const first = await attempt();
      expect(first.kind).toBe('retry');
      expect(first.message).toMatch(/nie można sprawdzić faktury \S+ przed zapisem kosztu \(/);
      expect(tables.expenses).toEqual([]);

      srv.fault = null;
      await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
      expect(tables.expenses).toHaveLength(1);
    },
  );

  it('faktura usunięta przed odczytem do kosztu (PGRST116, odczyt udany): NonRetriableError „Faktura nie istnieje” jak dotąd', async () => {
    const { tables } = scenario(OWNER_AFTER_ACCOUNTANT);
    const srv = server(tables);
    m.client = srv.client;
    srv.intercept = (site) => {
      if (site === 'faktura-do-kosztu') tables.invoices.length = 0;
      return null;
    };

    await expect(attempt()).resolves.toEqual({ kind: 'non-retriable', message: 'Faktura nie istnieje' });
    expect(tables.expenses).toEqual([]);
  });

  it('faktura już nie jest przyjęta w KSeF (odczyt udany, zero wierszy): NonRetriableError jak dotąd', async () => {
    const { tables } = scenario(OWNER_AFTER_ACCOUNTANT);
    tables.invoices[0]!.ksef_status = 'rejected';
    const srv = server(tables);
    m.client = srv.client;

    await expect(attempt()).resolves.toEqual({
      kind: 'non-retriable',
      message: 'KSeF expense invoice identity requires reconciliation',
    });
    expect(tables.expenses).toEqual([]);
  });
});

describe('skrzynka: błąd odczytu stanu faktury nie gubi warunków płatności (ta sama klasa błędu)', () => {
  it.each(FAULT_NAMES)(
    '%s w odczycie stanu faktury przy koszcie bez warunków: termin, rachunek i MPP z pliku trafiają na koszt przed zgaszeniem znacznika',
    async (fault) => {
      const { tables } = scenario(OWNER_AFTER_ACCOUNTANT);
      const srv = server(tables);
      m.client = srv.client;

      // Pierwsze zdarzenie: magazyn nie odpowiada, koszt powstaje bez warunków, znacznik zostaje.
      m.r2Down = true;
      await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
      expect(costs(tables)).toHaveLength(1);
      expect(costs(tables)[0]!.payment_terms ?? null).toBeNull();
      expect(pending(tables)).toBe(true);

      // Zdarzenie z crona uzupełniającego: magazyn działa, pada odczyt stanu faktury.
      m.r2Down = false;
      srv.fault = (site) => (site === 'faktura-stan' ? fault : null);
      await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
      // Błąd naprawdę trafił w odczyt stanu (inaczej próba szłaby gałęzią zastanego kosztu).
      expect(srv.faulted.has('faktura-stan')).toBe(true);
      expect(costs(tables)).toHaveLength(1);
      expect(costs(tables)[0]).toMatchObject(TERMS);
      expect(srv.notifications).toHaveLength(1);
      expect(pending(tables)).toBe(false);
    },
  );

  it('warunki dopisane raz: duplikat zadania po domknięciu nie nadpisuje odczytu', async () => {
    const { tables } = scenario(OWNER_AFTER_ACCOUNTANT);
    const srv = server(tables);
    m.client = srv.client;
    m.r2Down = true;
    await attempt();
    m.r2Down = false;
    srv.fault = (site) => (site === 'faktura-stan' ? 'limit czasu zapytania (57014)' : null);
    await attempt();
    expect(srv.faulted.has('faktura-stan')).toBe(true);
    expect(costs(tables)[0]).toMatchObject(TERMS);
    const written = structuredClone(costs(tables)[0]!);

    // Duplikat zadania, znowu z błędem odczytu stanu, a plik mówi już co innego:
    // pełna droga nie nadpisuje warunków (`payment_terms IS NULL`).
    srv.faulted.clear();
    m.r2.set(XML_PATH, XML.replace('2026-12-02', '2026-12-09'));
    await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
    expect(srv.faulted.has('faktura-stan')).toBe(true);
    expect(costs(tables)).toEqual([written]);
    expect(srv.notifications).toHaveLength(1);
  });

  it('błąd odczytu stanu faktury idzie do logu z kodem, a job idzie pełną drogą', async () => {
    const { tables } = scenario(OWNER_AFTER_ACCOUNTANT);
    const srv = server(tables);
    m.client = srv.client;
    srv.fault = (site) => (site === 'faktura-stan' ? 'brak uprawnień (42501)' : null);
    const ctx = context();

    await expect(attempt(ctx)).resolves.toEqual({ kind: 'ok', message: '' });
    expect(srv.faulted.has('faktura-stan')).toBe(true);
    expect(ctx.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('nie można odczytać stanu faktury'),
      expect.objectContaining({ invoiceId: INVOICE, error: expect.stringMatching(/^42501: /) }),
    );
    expect(costs(tables)).toHaveLength(1);
    expect(costs(tables)[0]).toMatchObject(TERMS);
    expect(pending(tables)).toBe(false);
  });

  it('przegrany wyścig o zapis kosztu (23505): warunki płatności z pliku trafiają na koszt dubla przed zgaszeniem znacznika', async () => {
    const { tables, membership } = scenario(OWNER_AFTER_ACCOUNTANT);
    const srv = server(tables);
    m.client = srv.client;
    // Dubel zadania zapisał koszt tej faktury między odczytem kosztu a zapisem
    // w tej próbie. Jego odczyt pliku padł, więc koszt nie ma warunków płatności.
    const RIVAL = uuid(5, 900);
    let raced = false;
    srv.intercept = (site) => {
      if (site !== 'koszt-istniejacy' || raced) return null;
      raced = true;
      tables.expenses.push({
        id: RIVAL,
        tenant_id: TENANT,
        source: 'ksef_inbox',
        ksef_invoice_id: INVOICE,
        created_by: membership[1]!.user_id,
        payment_terms: null,
      });
      return Response.json([]);
    };

    await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
    expect(raced).toBe(true);
    expect(costs(tables)).toHaveLength(1);
    expect(costs(tables)[0]).toMatchObject({ id: RIVAL, ...TERMS });
    // Wpis w dzwonku należy do zadania, które zapisało koszt; ta próba go nie dubluje.
    expect(srv.notifications).toEqual([]);
    expect(pending(tables)).toBe(false);
  });
});

describe('skrzynka: błąd odczytu do dopasowania paragonu to nie brak paragonu (ta sama klasa błędu)', () => {
  const READS = [
    ['faktura-paragon', /nie można odczytać faktury \S+ do dopasowania paragonu \(/],
    ['paragony', /nie można odczytać paragonów z NIP do faktury \S+ \(/],
  ] as const;

  describe.each(READS)('odczyt %s', (site, message) => {
    it.each(FAULT_NAMES)(
      '%s: krok pada do ponowienia z kodem, dopasowanie zapisane przed zgaszeniem znacznika',
      async (fault) => {
        const { tables } = scenario(OWNER_AFTER_ACCOUNTANT, { receipt: true });
        const srv = server(tables);
        m.client = srv.client;
        srv.fault = (s) => (s === site ? fault : null);

        const first = await attempt();
        expect(first.kind).toBe('retry');
        expect(first.message).toMatch(message);
        expect(costs(tables)).toHaveLength(1);
        expect(srv.receiptMatches).toEqual([]);
        expect(pending(tables)).toBe(true);

        // Ponowienie od zera: koszt już jest, dopasowanie dochodzi w gałęzi zastanego kosztu.
        srv.fault = null;
        await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
        expect(srv.receiptMatches).toEqual([
          expect.objectContaining({
            p_tenant_id: TENANT,
            p_invoice_expense_id: costs(tables)[0]!.id,
            p_receipt_expense_ids: [RECEIPT],
            p_auto_link: false,
          }),
        ]);
        expect(srv.notifications).toHaveLength(1);
        expect(pending(tables)).toBe(false);
      },
    );
  });

  it('bez błędów: faktura do paragonu z paragonem z NIP dostaje dopasowanie raz (bez zmian)', async () => {
    const { tables } = scenario(OWNER_AFTER_ACCOUNTANT, { receipt: true });
    const srv = server(tables);
    m.client = srv.client;

    await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
    expect(srv.receiptMatches).toEqual([
      expect.objectContaining({ p_invoice_expense_id: costs(tables)[0]!.id, p_receipt_expense_ids: [RECEIPT] }),
    ]);
    expect(pending(tables)).toBe(false);
  });

  it('faktura usunięta przed dopasowaniem (PGRST116, odczyt udany): bez dopasowania i bez błędu (jak dotąd)', async () => {
    const { tables } = scenario(OWNER_AFTER_ACCOUNTANT, { receipt: true });
    const srv = server(tables);
    m.client = srv.client;
    srv.intercept = (site) => {
      if (site === 'faktura-paragon') tables.invoices.length = 0;
      return null;
    };

    await expect(attempt()).resolves.toEqual({ kind: 'ok', message: '' });
    expect(costs(tables)).toHaveLength(1);
    expect(srv.receiptMatches).toEqual([]);
  });
});

describe('skrzynka: niezmiennik autora kosztu przy losowych błędach odczytu (ustalenie z #802)', () => {
  /**
   * Losowi członkowie firmy (rola, stan, kolejność w tabeli), paragon z NIP
   * albo jego brak, losowe błędy odczytu i niedostępny magazyn w kolejnych
   * próbach zadania. Próby jak w workerze: pierwsza i dwa ponowienia, każda od
   * zera; błędy tylko w próbach przed ostatnią. Po każdej próbie niezmiennik
   * z `violations`. Po ostatniej próbie (bez błędów) firma z aktywnym członkiem
   * ma dokładnie jeden koszt z warunkami płatności z pliku, jeden wpis
   * w dzwonku, dopasowanie paragonu, gdy go ma, i zgaszony znacznik, a firma
   * bez aktywnego członka kończy na `NonRetriableError` bez kosztu.
   */
  it('NonRetriableError tylko dla firmy bez aktywnego członka po udanych odczytach; koszt raz, z właścicielem, gdy jest', async () => {
    const member = fc.record({
      role: fc.constantFrom<Role>('owner', 'admin', 'member', 'accountant'),
      status: fc.constantFrom<Status>('active', 'suspended', 'revoked'),
    });
    const arbitrary = fc.record({
      members: fc.array(member, { maxLength: 4 }),
      receipt: fc.boolean(),
      // Próby 0…RETRIES-1, w których magazyn plików nie odpowiada.
      r2Down: fc.subarray(Array.from({ length: RETRIES }, (_, i) => i)),
      // Błędy odczytu w próbach 0…RETRIES-1: [próba, odczyt, rodzaj].
      faults: fc.array(
        fc.tuple(fc.integer({ min: 0, max: RETRIES - 1 }), fc.constantFrom(...SITES), fc.constantFrom(...FAULT_NAMES)),
        { maxLength: 8 },
      ),
    });

    await fc.assert(
      fc.asyncProperty(arbitrary, async ({ members, receipt, r2Down, faults }) => {
        m.r2.clear();
        const { tables, membership } = scenario(members, { receipt });
        const srv = server(tables);
        m.client = srv.client;

        let last: Outcome = { kind: 'ok', message: '' };
        for (let a = 0; a <= RETRIES; a += 1) {
          const now = faults.filter(([at]) => at === a);
          srv.faulted.clear();
          srv.fault = (site) => now.find(([, s]) => s === site)?.[2] ?? null;
          m.r2Down = r2Down.includes(a);
          last = await attempt();
          expect(violations(tables, membership, last, srv)).toEqual([]);
        }

        if (membership.some((r) => r.status === 'active')) {
          expect(last.kind).toBe('ok');
          expect(costs(tables)).toHaveLength(1);
          expect(costs(tables)[0]).toMatchObject(TERMS);
          expect(srv.notifications).toHaveLength(1);
          expect(srv.receiptMatches).toHaveLength(receipt ? 1 : 0);
          expect(pending(tables)).toBe(false);
        } else {
          expect(last).toEqual({ kind: 'non-retriable', message: NO_MEMBER });
          expect(costs(tables)).toEqual([]);
          expect(srv.notifications).toEqual([]);
          expect(srv.receiptMatches).toEqual([]);
        }
      }),
      opcje(100),
    );
  }, 120_000);
});
