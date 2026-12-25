import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Strażnik UX-01 (WZR-02 / MOD-S01): każda akcja, która z danych formularza
 * tworzy NOWY dokument (szkic albo „Wystaw i wyślij”), musi przyjąć
 * `expectedTenantId` i przekazać go do `requireUserAndActiveOrg`, które
 * porównuje go z firmą z ciasteczka. Zachowanie sprawdza
 * `firma-z-formularza.test.ts`; ten test pilnuje, żeby nowa akcja nie ominęła
 * reguły po cichu.
 *
 * Każda eksportowana akcja w `components/invoices/*actions*.ts` musi być
 * sklasyfikowana: na liście wystawiania albo na liście wyjątków z powodem.
 * Nowa akcja spoza obu list wywala test — trzeba świadomie zdecydować.
 * To samo dla plików w `app/`, `components/`, `lib/`, które zapisują
 * dokument albo zlecają wysyłkę (`ISSUING_FILES` / `EXEMPT_FILES` niżej;
 * wzorce, po których skan je rozpoznaje — `writesDocument`).
 */

const DIR = join(process.cwd(), 'components', 'invoices');

/** Akcje tworzące dokument z formularza — firma formularza musi zgadzać się z firmą z ciasteczka. */
const ISSUING: Record<string, string[]> = {
  'actions.ts': ['saveDraftAction', 'saveAndSendInvoiceAction'],
  'advance-actions.ts': ['saveAdvanceAction', 'saveAndSendAdvanceAction'],
  'final-actions.ts': ['saveFinalAction', 'saveAndSendFinalAction'],
  'correction-actions.ts': ['saveCorrectionDraftAction', 'saveAndSendCorrectionAction'],
};

/**
 * Akcje bez kontroli firmy formularza. Powód musi tłumaczyć, czemu pomylenie
 * firm nie wystawi dokumentu za inną firmę.
 */
const ID_BOUND = 'działa na istniejącym dokumencie wskazanym id; zapytanie filtruje tenant_id firmy z sesji, więc dokument innej firmy to „nie znaleziono”';
const EXEMPT: Record<string, string> = {
  lookupBuyerAction: 'odczyt nabywcy z bazy kontrahentów albo GUS; zapisuje tylko podpowiedź kontrahenta, nie dokument',
  prefillFromLastInvoiceAction: 'tylko odczyt podkładu formularza; nic nie zapisuje',
  prefillFromInvoiceAction: 'tylko odczyt podkładu formularza; nic nie zapisuje',
  previewInvoiceRateAction: 'tylko odczyt kursu NBP do podglądu w formularzu; nic nie zapisuje, a zapis faktury w walucie sprawdza firmę formularza',
  getCorrectionParentContextAction: 'tylko odczyt faktury pierwotnej korekty; zapis korekty sprawdza firmę formularza',
  downloadInvoiceXmlAction: ID_BOUND,
  resendInvoiceAction: ID_BOUND,
  resetInvoiceToDraftAction: ID_BOUND,
  decideKsefDuplicateAction: ID_BOUND,
  recheckKsefDuplicateAction: ID_BOUND,
  emailInvoiceAction: ID_BOUND,
  sendDraftInvoiceAction: ID_BOUND,
  deleteDraftInvoiceAction: ID_BOUND,
  getBuyerLinkAction: ID_BOUND,
  createBuyerLinkAction: ID_BOUND,
  revokeBuyerLinkAction: ID_BOUND,
};

/** Pliki akcji wystawiania — ich akcje sprawdzają testy niżej, akcja po akcji. */
const ISSUING_FILES = Object.keys(ISSUING).map((file) => `components/invoices/${file}`);

/**
 * Od M8 (zwykła faktura) i M8b (zaliczka, rozliczenie, korekta) planu aplikacji
 * mobilnej zapis dokumentu leży w `lib/invoices/issue-*.ts` (ta sama droga dla
 * telefonu), a plik akcji podaje tylko sesję i firmę formularza. Skan widzi wtedy
 * zapis w pliku z `lib/`, który plik akcji importuje; kontrolę firmy formularza
 * w samej akcji sprawdzają dalej testy akcja po akcji.
 */
const ISSUING_LIB: Record<string, string> = {
  'components/invoices/actions.ts': 'lib/invoices/issue-regular.ts',
  'components/invoices/advance-actions.ts': 'lib/invoices/issue-advance.ts',
  'components/invoices/final-actions.ts': 'lib/invoices/issue-final.ts',
  'components/invoices/correction-actions.ts': 'lib/invoices/issue-correction.ts',
};

/**
 * Pliki z zapisem dokumentu albo zleceniem wysyłki (wg `writesDocument`), które
 * nie wystawiają dokumentu z formularza faktury. Powód mówi, czemu — i skąd
 * plik bierze firmę.
 */
const EXEMPT_FILES: Record<string, string> = {
  'components/invoices/actions-detail.ts': 'akcje na istniejącym dokumencie wskazanym id (ponowienie, reset, duplikat, e-mail, XML) — patrz EXEMPT',
  'components/invoices/buyer-link-actions.ts': 'link dla nabywcy na istniejącej fakturze (odczyt, tworzenie, cofnięcie po id); firma z sesji, zapis klientem sesji (RLS)',
  'lib/invoices/form-autosave.ts': 'kopia robocza formularza (invoice_form_drafts, 00207), nie dokument; z invoices tylko odczyt klucza zapisu; firmę podaje wołający z sesji (akcja z expectedTenantId albo strona)',
  'lib/invoices/ksef-submit-enqueue.ts': 'definicja zlecenia wysyłki; firmę podaje wołający (akcja albo job)',
  'lib/ksef/offline-queue.ts': 'kolejka offline wysyłki (ksef_offline_queue); firmę podaje wołający',
  'lib/ksef/submission-log.ts': 'dziennik prób wysyłki (ksef_submissions); firmę podaje wołający',
  'lib/import/outside-ksef-zapis.ts': 'dopisanie i usunięcie faktury wystawionej poza KSeF (kopia dokumentu klienta, nie wystawianie); rolę i firmę podaje wołający (akcja po requireUserAndActiveOrg), klient sesji (RLS)',
  'lib/import/import-engine.ts': 'import dokumentów w jobach (plik, historia KSeF); firma z danych joba',
  'lib/jobs/runners/inbox-polling.ts': 'job: zapis faktur odebranych z KSeF; firma z danych joba',
  'lib/jobs/runners/auto-categorize-inbox.ts': 'job: koszt z faktury odebranej (expenses); firma z danych joba',
  'lib/flo/functions/payment-confirm.ts': 'potwierdzenie wpłaty (payments); firma z zapisanej propozycji',
  'app/actions/recurring-invoices.ts': 'harmonogram faktur cyklicznych (recurring_invoices); z invoices tylko odczyt szablonu',
  'lib/reminders/prepare-preview.ts': 'podgląd przypomnienia o płatności (flo_proposals, od M10a wspólny dla strony i telefonu); z invoices tylko odczyt',
  'lib/billing/refund-correction-issue.ts': 'korekta (anulowanie) faktury za abonament po zwrocie Stripe (RPC create_billing_refund_correction); dane nabywcy kopiowane z faktury pierwotnej, bez formularza',
  'lib/billing/self-invoice.ts': 'faktura za abonament (RPC create_billing_vat_invoice); firma klienta z płatności Stripe, sprzedawca z konfiguracji operatora',
  'lib/jobs/runners/self-invoice-payment.ts': 'job: wysyłka faktury za abonament; firma z danych płatności',
  'lib/ksef/duplicate-decision-rpc.ts': 'decyzja o duplikacie istniejącego dokumentu wskazanego id (RPC decide_ksef_duplicate*); firmę podaje wołający — decideKsefDuplicateAction albo operator',
  'lib/invoices/ksef-requeue-event.ts': 'definicja zdarzenia ponowienia wysyłki; firma z wiersza faktury',
  'lib/jobs/runners/ksef-lifecycle-reconcile.ts': 'job: domykanie cyklu wysyłki; firma z wiersza faktury',
  'lib/jobs/runners/ksef-unsent-alarm.ts': 'job: alarm o niewysłanej fakturze; faktur tylko czyta, pisze ślady w audit_logs; firma z wiersza faktury',
  'app/admin/ksef/actions.ts': 'operator w /admin: ponowienie wysyłki i decyzja o duplikacie istniejącego dokumentu; firma z wiersza faktury',
  'lib/demo/biuro/dokumenty.ts': 'zmyślone faktury 60 firm biura demo o stałych identyfikatorach (skrypt i reset w tle poza produkcją, Z-041); bez formularza i bez wysyłki',
  'lib/jobs/runners/bulk-import.ts': 'job: import z pliku (silnik importu); firma z danych joba',
  'lib/jobs/runners/ksef-history-sync.ts': 'job: pobranie historii z KSeF (silnik importu); firma z danych joba',
  'lib/invoices/issue-regular.ts': 'logika „Wystaw i wyślij” i szkicu (M8 planu aplikacji mobilnej); firmę podaje wołający: akcje strony po requireUserAndActiveOrg z expectedTenantId (UX-01 w akcji, ISSUING), telefon po authenticateMobileRequest',
  'lib/invoices/issue-advance.ts': 'logika zaliczki: szkic i „Wystaw i wyślij” (M8b planu aplikacji mobilnej); firmę podaje wołający: akcje strony po requireUserAndActiveOrg z expectedTenantId (UX-01 w akcji, ISSUING), telefon po authenticateMobileRequest',
  'lib/invoices/issue-final.ts': 'logika faktury rozliczającej: szkic (wysyłka ROZ wstrzymana; M8b planu aplikacji mobilnej); firmę podaje wołający: akcje strony po requireUserAndActiveOrg z expectedTenantId (UX-01 w akcji, ISSUING), telefon po authenticateMobileRequest',
  'lib/invoices/issue-correction.ts': 'logika korekty: szkic i „Wystaw i wyślij” (M8b planu aplikacji mobilnej); faktura pierwotna z bazy tej firmy; firmę podaje wołający: akcje strony po requireUserAndActiveOrg z expectedTenantId (UX-01 w akcji, ISSUING), telefon po authenticateMobileRequest',
  'lib/invoices/ksef-resend.ts': 'ponowienie wysyłki istniejącego dokumentu wskazanego id (resendInvoiceAction, trasa telefonu, M8b); zapytanie filtruje tenant_id firmy z sesji, więc faktura innej firmy to „nie znaleziono”',
  'lib/invoices/send-draft.ts': 'wysyłka istniejącego szkicu wskazanego id (sendDraftInvoiceAction, trasa telefonu); zapytanie filtruje tenant_id firmy z sesji, więc szkic innej firmy to „nie znaleziono”',
  'lib/api/mobile/faktury-wspolne.ts': 'API telefonu (POST /api/mobile/v1/faktury, M8 i M8b; kroki klucza przeniesione z faktury.ts): bez ciasteczka firmy; firma z nagłówka X-Active-Org wysłanego z formularza, członkostwo sprawdzone tokenem w authenticateMobileRequest, zapis klientem z tym nagłówkiem (RLS get_current_tenant_id); telefon zapamiętuje firmę przy otwarciu formularza i odmawia zapisu w innej (bladFirmyZapisu w mobile/src/lib/faktura/wystawienie.ts, jak expectedTenantId)',
  'lib/api/v1/invoice-create.ts': 'publiczne API (POST /api/v1/invoices, krok 7.1): bez sesji i ciasteczka firmy; firmę ustala baza ze skrótu klucza w tokenie (api_create_invoice, 00184), a wysyłka dostaje firmę klucza z api_key_session',
};

const MIGRATIONS = join(process.cwd(), 'supabase', 'migrations');

/**
 * Funkcje SQL, które wstawiają wiersz do `invoices` — wprost albo przez inną
 * taką funkcję — wg ostatniej definicji w migracjach. Wywołanie `.rpc('<nazwa>'`
 * to zapis dokumentu tak samo jak `.from('invoices').insert(`, więc nowa
 * funkcja tworząca faktury trafia do skanu bez ręcznej listy.
 */
function invoiceInsertingRpcs(): Set<string> {
  const bodies = new Map<string, string>();
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(MIGRATIONS, file), 'utf8');
    for (const m of sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?(\w+)\s*\(/gi)) {
      const rest = sql.slice(m.index!);
      const open = /\bAS\s+(\$\w*\$)/i.exec(rest);
      if (!open) continue;
      const start = open.index + open[0].length;
      const end = rest.indexOf(open[1]!, start);
      if (end > start) bodies.set(m[1]!.toLowerCase(), rest.slice(start, end));
    }
  }
  const inserting = new Set(
    [...bodies].filter(([, body]) => /\bINSERT\s+INTO\s+(?:public\.)?invoices\b/i.test(body)).map(([name]) => name),
  );
  // Domknięcie: funkcja wołająca funkcję, która wstawia fakturę, też ją wstawia.
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, body] of bodies) {
      if (!inserting.has(name) && [...inserting].some((callee) => new RegExp(`\\b${callee}\\s*\\(`, 'i').test(body))) {
        inserting.add(name);
        grew = true;
      }
    }
  }
  return inserting;
}

const INVOICE_RPCS = invoiceInsertingRpcs();

/**
 * Zapis dokumentu albo zlecenie wysyłki w kodzie aplikacji:
 * - `.from('invoices')` i `.insert(`/`.upsert(` w jednym pliku — celowo szeroko
 *   (nie wymaga jednego łańcucha): zapis przez zmienną pośrednią też się liczy,
 *   a nadmiar kosztuje tylko wiersz na liście wyjątków;
 * - `.rpc('<funkcja wstawiająca faktury>'` (`INVOICE_RPCS`);
 * - zlecenie wysyłki: `enqueueKsefSubmitAfterDraft(`, `buildKsefRequeueEvent(`,
 *   `invoiceSubmitRequested.create(`;
 * - wywołanie silnika importu: `processImportedInvoices(`, `processImportedInvoicesDetailed(`.
 */
function writesDocument(source: string): boolean {
  const touchesInvoices = /\.from\(\s*['"]invoices['"]\s*\)/.test(source) && /\.(?:insert|upsert)\(/.test(source);
  const callsInvoiceRpc = [...source.matchAll(/\.rpc\(\s*['"](\w+)['"]/g)]
    .some((m) => INVOICE_RPCS.has(m[1]!.toLowerCase()));
  const queuesSend = /\b(?:enqueueKsefSubmitAfterDraft|buildKsefRequeueEvent)\(|\binvoiceSubmitRequested\.create\(/.test(source);
  const runsImport = /\bprocessImportedInvoices(?:Detailed)?\(/.test(source);
  return touchesInvoices || callsInvoiceRpc || queuesSend || runsImport;
}

/** Pliki `.ts`/`.tsx` w `app/`, `components/`, `lib/`, które `writesDocument`. */
function documentWriters(): string[] {
  return ['app', 'components', 'lib'].flatMap((root) =>
    (readdirSync(join(process.cwd(), root), { recursive: true }) as string[])
      .map((rel) => `${root}/${rel.split('\\').join('/')}`)
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => writesDocument(readFileSync(join(process.cwd(), file), 'utf8'))),
  ).sort();
}

interface ExportedAction {
  file: string;
  name: string;
  params: string;
  /** Tekst od deklaracji do następnego eksportu — sygnatura i ciało. */
  text: string;
}

/** Zawartość nawiasów od `open` (indeks znaku `(`), z zagnieżdżeniami. */
function balancedParens(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '(') depth++;
    if (source[i] === ')' && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error('niedomknięty nawias');
}

function exportedActions(): ExportedAction[] {
  const files = readdirSync(DIR).filter((f) => /actions.*\.ts$/.test(f) || /-actions\.ts$/.test(f));
  return files.flatMap((file) => {
    const source = readFileSync(join(DIR, file), 'utf8');
    const starts = [...source.matchAll(/^export async function (\w+)\s*\(/gm)];
    const nextExports = [...source.matchAll(/^export /gm)].map((m) => m.index!);
    return starts.map((m) => {
      const start = m.index!;
      const end = nextExports.find((i) => i > start) ?? source.length;
      return {
        file,
        name: m[1]!,
        params: balancedParens(source, start + m[0].length - 1),
        text: source.slice(start, end),
      };
    });
  });
}

const actions = exportedActions();
const issuing = actions.filter((a) => ISSUING[a.file]?.includes(a.name));

describe('UX-01 strażnik: akcje wystawiania sprawdzają firmę formularza', () => {
  it('skan widzi pliki akcji i wszystkie akcje wystawiania', () => {
    expect(actions.length).toBeGreaterThan(10);
    expect(issuing.map((a) => a.name).sort()).toEqual(Object.values(ISSUING).flat().sort());
  });

  it('każda eksportowana akcja jest sklasyfikowana (wystawianie albo wyjątek z powodem)', () => {
    const unclassified = actions
      .filter((a) => !ISSUING[a.file]?.includes(a.name) && !(a.name in EXEMPT))
      .map((a) => `${a.file}: ${a.name}`);
    expect(unclassified).toEqual([]);
  });

  it('lista wyjątków nie ma martwych wpisów', () => {
    const names = new Set(actions.map((a) => a.name));
    expect(Object.keys(EXEMPT).filter((n) => !names.has(n))).toEqual([]);
  });

  it.each(issuing.map((a) => [`${a.file}: ${a.name}`, a] as const))(
    '%s przyjmuje expectedTenantId i przekazuje go do kontroli firmy',
    (_label, action) => {
      expect(action.params).toMatch(/\bexpectedTenantId\b/);
      const source = readFileSync(join(DIR, action.file), 'utf8');
      const direct = /requireUserAndActiveOrg\(\s*\{\s*expectedTenantId\s*\}\s*\)/.test(action.text);
      const viaHelper = action.text.match(/\b(\w*[tT]enantContext)\(\s*\{\s*expectedTenantId\s*\}\s*\)/);
      expect(direct || viaHelper, 'akcja musi wołać kontekst firmy z { expectedTenantId }').toBeTruthy();
      if (!direct && viaHelper) {
        // Pomocnik pliku przekazuje parametr dalej, a nie gubi go po drodze.
        const helper = new RegExp(
          `async function ${viaHelper[1]}\\(\\s*(\\w+)\\??:[\\s\\S]*?requireUserAndActiveOrg\\(\\s*\\1\\s*\\)`,
        );
        expect(source).toMatch(helper);
      }
    },
  );

  it('każda akcja wystawiania ma wiersz w tabeli ISSUE_PATHS testu zachowania (ciasteczko ≠ firma formularza)', () => {
    const behaviour = readFileSync(join(process.cwd(), 'tests', 'unit', 'firma-z-formularza.test.ts'), 'utf8');
    // Tylko tabela — wywołania poza nią (ścieżki szczęśliwe) nie zastępują wiersza.
    const table = behaviour.match(/const ISSUE_PATHS[\s\S]*?\r?\n\];/)?.[0] ?? '';
    expect(table).not.toBe('');
    const missing = issuing.map((a) => a.name).filter((n) => !new RegExp(`\\b${n}\\(`).test(table));
    expect(missing).toEqual([]);
  });

  describe('pliki z zapisem dokumentu w app/, components/, lib/', () => {
    const writers = documentWriters();

    it('skan widzi pliki akcji wystawiania (zapis w pliku akcji albo w jej pliku z lib/)', () => {
      const delegates = (f: string) => {
        const lib = ISSUING_LIB[f];
        if (!lib || !writers.includes(lib)) return false;
        return readFileSync(join(process.cwd(), f), 'utf8').includes(`'@/${lib.replace(/\.ts$/, '')}'`);
      };
      expect(ISSUING_FILES.filter((f) => !writers.includes(f) && !delegates(f))).toEqual([]);
    });

    it('skan migracji rozpoznaje funkcje SQL tworzące faktury (wprost i przez rdzeń)', () => {
      // Znane dziś: faktura za abonament (00152) i decyzja o duplikacie (00156).
      // Pusty wynik albo brak któregoś = zepsuty odczyt migracji, nie „brak zapisów”.
      for (const name of ['create_billing_vat_invoice', 'ksef_duplicate_decide_core', 'decide_ksef_duplicate', 'decide_ksef_duplicate_original']) {
        expect(INVOICE_RPCS, name).toContain(name);
      }
    });

    it('każdy plik z zapisem dokumentu jest sklasyfikowany (wystawianie albo wyjątek z powodem)', () => {
      const unclassified = writers.filter((f) => !ISSUING_FILES.includes(f) && !(f in EXEMPT_FILES));
      expect(unclassified).toEqual([]);
    });

    it('lista wyjątków plików nie ma martwych wpisów ani pustych powodów', () => {
      expect(Object.keys(EXEMPT_FILES).filter((f) => !writers.includes(f))).toEqual([]);
      expect(Object.entries(EXEMPT_FILES).filter(([, why]) => why.trim().length < 20).map(([f]) => f)).toEqual([]);
    });
  });

  it('formularze odsyłają firmę strony: każde wywołanie akcji wystawiania ma tenantId jako drugi argument', () => {
    const names = Object.values(ISSUING).flat();
    const forms = ['invoice-form.tsx', 'advance-form.tsx', 'final-form.tsx', 'correction-form.tsx'];
    const calls = forms.flatMap((file) => {
      const source = readFileSync(join(DIR, file), 'utf8');
      return [...source.matchAll(new RegExp(`\\b(${names.join('|')})\\(`, 'g'))].map((m) => ({
        call: `${file}: ${m[1]}`,
        args: balancedParens(source, m.index! + m[0].length - 1),
      }));
    });
    // Każdy formularz woła swoje dwie akcje (szkic i wyślij).
    expect(calls).toHaveLength(names.length);
    expect(calls.filter((c) => !/,\s*tenantId\s*$/.test(c.args)).map((c) => c.call)).toEqual([]);
  });
});
