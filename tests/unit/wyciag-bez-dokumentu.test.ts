import { readdirSync, readFileSync } from 'node:fs';

import iconv from 'iconv-lite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Przelewy bez dokumentu z wyciągu (Z-135): prawdziwe akcje, parsery, reguły listy,
 * `zapytajKlienta`, odpowiedź klienta i powiadomienie. Atrapą jest baza (tabele
 * w pamięci i RPC), sesja i flagi. Na prawdziwej bazie: `tests/rls-flo-pytania-klienta.test.ts`.
 */

type Row = Record<string, unknown>;

const m = vi.hoisted(() => ({
  client: null as unknown,
  sesja: { rola: 'owner', firma: '' },
  flagi: {} as Record<string, boolean>,
  /** Tabele i RPC, których odczyt się nie udaje. */
  pada: new Set<string>(),
  znane: [] as { key: string; state: string }[],
  konta: [] as string[],
  dzwonek: [] as Row[],
  dziennik: [] as Row[],
  /** Który zapis karty ma paść: przed zapisem albo zaraz po nim. */
  przerwij: null as { zapis: number; po: boolean } | null,
}));

vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/cache/invalidation', () => ({ invalidateTenantDashboard: async () => {} }));
vi.mock('@/lib/audit/log', () => ({ logAudit: async (wpis: Row) => void m.dziennik.push(wpis) }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: async () => {} }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/flo/db-types', async (orig) => ({ ...(await orig<typeof import('@/lib/flo/db-types')>()), floDb: () => m.client }));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => m.flagi[flaga] ?? false,
}));
vi.mock('@/lib/supabase/auth-context', () => {
  class ActionAuthError extends Error {}
  return {
    ActionAuthError,
    requireOrgRole: async (role: string[], firma: { expectedTenantId: unknown }) => {
      if (firma.expectedTenantId !== m.sesja.firma) throw new ActionAuthError('Aktywna firma zmieniła się od otwarcia formularza.');
      if (!role.includes(m.sesja.rola)) throw new ActionAuthError('Niewystarczające uprawnienia');
      return { supabase: m.client, tenantId: m.sesja.firma, user: { id: 'user-1' }, role: m.sesja.rola };
    },
  };
});

const { importBankStatementAction, passBankTransfersToOfficeAction, proposeBankQuestionsAction } = await import('@/app/actions/bank-statement');
import { approveFloProposal } from '@/lib/flo/approve-proposal';
import { computeFingerprint } from '@/lib/flo/fingerprint';
import { closeProposal } from '@/lib/flo/decisions';
import { listOpen } from '@/lib/flo/proposals';
import {
  odbiorcaToFirma,
  PASS_FAILED,
  PASS_MUTED,
  PASS_NOTHING,
  PASS_ROLE_REFUSAL,
  PASS_UNAVAILABLE,
  QUESTIONS_FAILED,
  zdaniePominietych,
  type CzescPrzelewow,
} from '@/lib/import/bank/bez-dokumentu';

import { createFakeDb } from './flo-fake-db';

const FIRMA = 'ten-1';
const RACHUNEK = 'PL61109010140000071219812874';
const DRUGI_RACHUNEK = 'PL29105010251000009098143861';
const RACHUNEK_Z_USTAWIEN = 'PL12114020040000360278261045';
const RACHUNEK_Z_WYCIAGOW = 'PL55102010260000110200380279';
const JAN = 'PL27114020040000300201355387';
const INNY = 'PL49101010100160562221000000';
/** Rachunek składkowy ZUS i mikrorachunek: rozpoznaje je stała część od 3. do 13. cyfry. */
const ZUS = 'PL83600000020260123456789012';
const MIKRORACHUNEK = 'PL06101000712221234567890000';
const DZIEN = '2026-11-12';

interface Przelew {
  kwota: string;
  dzien?: string;
  rachunek?: string | null;
  nazwa?: string;
  tytul?: string;
  waluta?: string;
  wplyw?: boolean;
  /** Rachunek firmy, z którego poszedł przelew. */
  z?: string;
}
const JANA: Przelew = { kwota: '2300.00', rachunek: JAN, nazwa: 'Jan Testowy', tytul: 'TAJNY TYTUL PRZELEWU' };

function ntry({ kwota, dzien = DZIEN, rachunek = null, nazwa, tytul = 'przelew', waluta = 'PLN', wplyw = false }: Przelew): string {
  const strona = wplyw ? 'Dbtr' : 'Cdtr';
  return `<Ntry><Amt Ccy="${waluta}">${kwota}</Amt><CdtDbtInd>${wplyw ? 'CRDT' : 'DBIT'}</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>${dzien}</Dt></BookgDt>
<NtryDtls><TxDtls><RltdPties>${nazwa ? `<${strona}><Nm>${nazwa}</Nm></${strona}>` : ''}${
    rachunek ? `<${strona}Acct><Id><IBAN>${rachunek}</IBAN></Id></${strona}Acct>` : ''
  }</RltdPties><RmtInf><Ustrd>${tytul}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`;
}

function camt(przelewy: readonly Przelew[]): Uint8Array {
  const rachunki = [...new Set(przelewy.map((p) => p.z ?? RACHUNEK))];
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt>${rachunki
    .map((r) => `<Stmt><Id>${r}</Id><Acct><Id><IBAN>${r}</IBAN></Id></Acct>${przelewy.filter((p) => (p.z ?? RACHUNEK) === r).map(ntry).join('')}</Stmt>`)
    .join('')}</BkToCstmrStmt></Document>`);
}

/** Ten sam wyciąg w MT940. */
function mt940(przelewy: readonly Przelew[]): Uint8Array {
  const linie = przelewy.flatMap((p, i) => {
    const [, rr, mm, dd] = /^\d\d(\d\d)-(\d\d)-(\d\d)$/.exec(p.dzien ?? DZIEN)!;
    return [
      `:61:${rr}${mm}${dd}${mm}${dd}D${p.kwota.replace('.', ',')}N150NONREF//33705006000014${i}`,
      '150 0', ':86:020~00150', `~20${p.tytul ?? 'przelew'}`, `~32${p.nazwa ?? ''}`, ...(p.rachunek ? [`~38${p.rachunek}`] : []),
    ];
  });
  return new Uint8Array(iconv.encode(['', ':20:MT940', `:25:/${RACHUNEK}`, ':28C:105', ':60F:C261101PLN9000,00', ...linie, ':62F:C261130PLN0,00', '-', ''].join('\r\n'), 'cp852'));
}

function formularz(plik: Uint8Array, klucze?: readonly string[]): FormData {
  const form = new FormData();
  form.set('file', new File([plik as BlobPart], 'wyciag'));
  form.set('tenantId', FIRMA);
  if (klucze) form.set('klucze', JSON.stringify(klucze));
  return form;
}

let db: ReturnType<typeof createFakeDb>;
const tabela = (nazwa: string) => (db.tables as unknown as Record<string, Row[]>)[nazwa]!;
/** Kopia: tablica atrapy ma podmienione `push`. */
const pytania = () => [...db.tables.flo_proposals];

const koszt = (o: Row): Row => ({
  id: `koszt-${db.tables.expenses.length + 1}`, tenant_id: FIRMA, seller_name: 'Dostawca', seller_nip: null, document_number: 'FV/1', gross_amount: 100, vat_amount: 0,
  payment_due_date: null, payment_account: null, payment_split: false, payment_terms: null, paid_at: null, issue_date: DZIEN, ocr_extracted_data: null, faktura: null, ...o,
});

async function lista(plik: Uint8Array): Promise<CzescPrzelewow> {
  const wynik = await proposeBankQuestionsAction(formularz(plik));
  if (!wynik.success || !wynik.czesc) throw new Error(`brak listy: ${JSON.stringify(wynik)}`);
  return wynik.czesc;
}
async function przekaz(plik: Uint8Array, bez: readonly string[] = []) {
  const { przelewy } = await lista(plik);
  return passBankTransfersToOfficeAction(formularz(plik, przelewy.map((p) => p.key).filter((k) => !bez.includes(k))));
}
/** Klucz przelewu, jaki miałby na liście: do wywołania akcji wprost, gdy listy nie ma. */
const DOWOLNY_KLUCZ = `v1:${'ab'.repeat(32)}`;
const odpowiedz = async (value: string) => {
  const [karta] = await listOpen(FIRMA);
  expect(await approveFloProposal({ tenantId: FIRMA, userId: 'user-1', role: 'owner' }, karta!.id, karta!.approvalVersion!, { value })).toEqual({ ok: true });
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-20T10:00:00Z'), toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.assign(m, {
    sesja: { rola: 'owner', firma: FIRMA }, flagi: { pytaniaKlientaEnabled: true, biuroEnabled: true },
    pada: new Set(), znane: [], konta: [], dzwonek: [], dziennik: [], przerwij: null,
  });
  db = createFakeDb({ flo_kind_flags: ['payment.unknown', 'expense.vehicle'].map((kind) => ({ tenant_id: FIRMA, kind, enabled: true, reason: 'test' })) });
  Object.assign(db.tables, {
    tenants: [{ id: FIRMA, name: 'Usługi Remontowe Anna Wzorcowa', bank_account: RACHUNEK_Z_USTAWIEN }],
    // Biuro od listopada, więc pierwszy miesiąc, który prowadzi, to październik.
    biuro_klienci: [{ tenant_id: FIRMA, biuro_id: 'biuro-1', created_at: '2026-11-03T10:00:00Z' }],
    biuro_miesiace: [],
  });
  const karty = db.tables.flo_proposals;
  const push = karty.push.bind(karty);
  karty.push = (...nowe) => push(...nowe.map((k) => ({ created_at: new Date().toISOString(), executed_at: null, ...k })));

  const blad = { data: null, count: null, error: { code: 'XX000', message: 'awaria' } };
  const padajaca = (): unknown => new Proxy({}, { get: (_t, pole) => (pole === 'then' ? (ok: (v: unknown) => unknown) => Promise.resolve(blad).then(ok) : pole === 'maybeSingle' ? async () => blad : padajaca) });
  const rpc = async (fn: string, args: Row = {}) => {
    if (m.pada.has(fn)) return blad;
    if (fn === 'biuro_klienta') return { data: tabela('biuro_klienci').map((b) => ({ biuro_id: b.biuro_id, nazwa: 'Wzorcowe', logo_storage_key: null })), error: null };
    if (fn === 'bank_known_operations') return { data: { status: 'ok', known: m.znane.filter((z) => (args.p_keys as string[]).includes(z.key)) }, error: null };
    if (fn === 'bank_operations') {
      return { data: { pending: [], decided: [], pending_total: 0, confirmed_total: 0, skipped_total: 0, accounts: m.konta.map((account) => ({ account, operations: 1, last_imported_at: null })) }, error: null };
    }
    if (fn === 'import_bank_operations') return { data: { status: 'imported', inserted: (args.p_operations as Row[]).length, duplicates: 0 }, error: null };
    if (fn === 'app_notification_publish') {
      if (m.dzwonek.some((w) => w.p_object_key === args.p_object_key)) return { data: 0, error: null };
      m.dzwonek.push(args);
      return { data: 1, error: null };
    }
    return (db.client as unknown as { rpc: (fn: string, args: Row) => Promise<unknown> }).rpc(fn, args);
  };
  let zapis = 0;
  const from = (nazwa: 'flo_proposals') => {
    if (m.pada.has(nazwa)) return padajaca();
    const tabela = db.client.from(nazwa);
    if (nazwa !== 'flo_proposals') return tabela;
    return { ...tabela, insert: (row: never) => {
      const { zapis: ktory, po } = m.przerwij ?? { zapis: 0, po: false };
      if (++zapis !== ktory) return tabela.insert(row);
      if (!po) throw new Error('zerwane połączenie');
      return { select: () => ({ maybeSingle: async () => {
        await tabela.insert(row).select().maybeSingle();
        throw new Error('zginęła odpowiedź bazy');
      } }) };
    } };
  };
  m.client = { rpc, from };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('od wczytania pliku do pytania u klienta', () => {
  it('lista niczego nie zapisuje; „Przekaż biuru” stawia jedno pytanie bez rachunku i tytułu i jeden wpis w dzwonku', async () => {
    const plik = camt([JANA]);
    const czesc = await lista(plik);
    expect(czesc.przelewy).toEqual([{ key: expect.stringMatching(/^v1:[0-9a-f]{64}$/), data: DZIEN, kwotaGr: 230_000, odbiorca: 'Jan Testowy' }]);
    expect(czesc.wolne).toBe(5);
    expect(db.writes).toBe(0);
    expect([m.dzwonek, m.dziennik]).toEqual([[], []]);

    expect(await przekaz(plik)).toEqual({ success: true, message: expect.stringContaining('Przelewy przekazane biuru: 1.') });
    expect(pytania()).toMatchObject([{
      kind: 'payment.unknown', status: 'open', topic_key: `payment.unknown:${czesc.przelewy[0]!.key}`,
      payload: { kwotaGr: 230_000, waluta: 'PLN', kontrahent: 'Jan Testowy', data: DZIEN, month: '2026-11' },
    }]);
    const zapis = JSON.stringify([pytania(), m.dzwonek, m.dziennik]);
    for (const tajne of ['TAJNY', JAN, JAN.slice(2), RACHUNEK]) expect(zapis).not.toContain(tajne);
    expect(m.dzwonek).toMatchObject([{ p_kind: 'biuro_pytania', p_title: 'Biuro Wzorcowe: 1 krótkie pytanie' }]);
    expect(m.dziennik).toEqual([expect.objectContaining({ action: 'bank.transfers_passed_to_office', tenantId: FIRMA, metadata: { nowe: 1, ponowione: 0 } })]);
  });

  it('przelew, którego klient nie zostawił do przekazania, nie idzie do biura, także z kluczem spoza listy', async () => {
    const plik = camt([JANA, { kwota: '50.00', rachunek: INNY, nazwa: 'Piotr Inny' }]);
    const [, piotr] = (await lista(plik)).przelewy;
    expect(await passBankTransfersToOfficeAction(formularz(plik, [piotr!.key, DOWOLNY_KLUCZ]))).toMatchObject({ success: true });
    expect(pytania().map((k) => (k.payload as Row).kontrahent)).toEqual(['Piotr Inny']);
    for (const klucze of [[], [DOWOLNY_KLUCZ], ['zly klucz']]) {
      expect(await passBankTransfersToOfficeAction(formularz(plik, klucze))).toEqual({ success: false, error: PASS_NOTHING });
    }
    expect(await passBankTransfersToOfficeAction(formularz(plik))).toEqual({ success: false, error: PASS_NOTHING });
    expect(pytania()).toHaveLength(1);
  });
});

describe('ponowienie po przerwanym przekazaniu', () => {
  const plik = camt([100, 200, 300, 400, 500].map((n) => ({ kwota: `${n}.00`, rachunek: JAN, nazwa: `Odbiorca ${n}` })));
  const klucze = async () => (await lista(plik)).przelewy.map((p) => p.key);
  const wpisy = () => m.dziennik.map((w) => w.metadata);

  it('baza pada przy trzecim: klient wie o dwóch pierwszych, a drugie kliknięcie dokłada resztę', async () => {
    const wszystkie = await klucze();
    m.przerwij = { zapis: 3, po: false };
    expect(await passBankTransfersToOfficeAction(formularz(plik, wszystkie))).toEqual({ success: false, error: PASS_FAILED });
    expect([pytania().length, m.dzwonek.length]).toEqual([2, 1]);
    expect(wpisy()).toEqual([{ nowe: 2, ponowione: 0 }]);

    expect(await passBankTransfersToOfficeAction(formularz(plik, wszystkie))).toEqual({ success: true, message: expect.stringContaining('przekazane biuru: 5.') });
    expect(new Set(pytania().map((k) => k.topic_key)).size).toBe(5);
    expect(pytania()).toHaveLength(5);
    expect(wpisy()[1]).toEqual({ nowe: 3, ponowione: 2 });
  });

  it('karta powstała, a odpowiedź bazy zginęła: ponowienie nie mówi „nic nie przekazaliśmy” i dzwoni', async () => {
    const [jeden] = await klucze();
    m.przerwij = { zapis: 1, po: true };
    expect(await passBankTransfersToOfficeAction(formularz(plik, [jeden!]))).toEqual({ success: false, error: PASS_FAILED });
    expect([pytania().length, m.dzwonek.length]).toEqual([1, 0]);

    expect(await passBankTransfersToOfficeAction(formularz(plik, [jeden!]))).toEqual({ success: true, message: expect.stringContaining('przekazane biuru: 1.') });
    expect([pytania().length, m.dzwonek.length]).toEqual([1, 1]);
    expect(wpisy()).toEqual([{ nowe: 0, ponowione: 1 }]);
  });

  it('drugie kliknięcie po odpowiedzi i po „Nie teraz”: pytania nie wracają', async () => {
    const dwa = (await klucze()).slice(0, 2);
    await passBankTransfersToOfficeAction(formularz(plik, dwa));
    await odpowiedz('inne');
    const otwarte = pytania().find((k) => k.status === 'open')!;
    await closeProposal({ proposalId: String(otwarte.id), tenantId: FIRMA, userId: 'user-1', decision: 'not_now' });
    expect(await passBankTransfersToOfficeAction(formularz(plik, dwa))).toEqual({ success: true, message: 'Przelewy przekazane biuru: 2.' });
    expect(pytania().map((k) => k.status).sort()).toEqual(['dismissed', 'done']);
  });
});

describe('czego na liście nie ma', () => {
  it.each<[string, Przelew, keyof CzescPrzelewow['pominiete'], string]>([
    ['składki ZUS', { kwota: '1600.00', rachunek: ZUS, nazwa: 'ZUS' }, 'podatki', 'do ZUS albo na mikrorachunek podatkowy: 1'],
    ['mikrorachunek podatkowy', { kwota: '900.00', rachunek: MIKRORACHUNEK, nazwa: 'Urząd Skarbowy' }, 'podatki', 'do ZUS albo na mikrorachunek podatkowy: 1'],
    ['drugi rachunek z tego samego pliku', { kwota: '500.00', rachunek: DRUGI_RACHUNEK, nazwa: 'Oszczędności' }, 'wlasny', 'na własny rachunek: 1'],
    ['rachunek z ustawień firmy', { kwota: '500.00', rachunek: RACHUNEK_Z_USTAWIEN }, 'wlasny', 'na własny rachunek: 1'],
    ['rachunek z wcześniejszego wyciągu', { kwota: '500.00', rachunek: RACHUNEK_Z_WYCIAGOW }, 'wlasny', 'na własny rachunek: 1'],
    ['właściciel z nazwy firmy', { kwota: '500.00', rachunek: INNY, nazwa: 'WZORCOWA ANNA' }, 'wlasny', 'na własny rachunek: 1'],
    ['właściciel z adresem doklejonym przez bank', { kwota: '500.00', rachunek: INNY, nazwa: 'ANNA WZORCOWA UL. KWIATOWA 1 00-950 WARSZAWA' }, 'wlasny', 'na własny rachunek: 1'],
    ['opłata banku', { kwota: '9.00', tytul: 'Opłata za prowadzenie rachunku' }, 'bez_rachunku', 'opłaty banku, płatności kartą i wypłaty z bankomatu: 1'],
    ['płatność kartą', { kwota: '120.00', nazwa: 'STACJA PALIW' }, 'bez_rachunku', 'opłaty banku, płatności kartą i wypłaty z bankomatu: 1'],
    ['wypływ w euro', { kwota: '80.00', waluta: 'EUR', rachunek: INNY, nazwa: 'Piotr Inny' }, 'waluta', 'w innej walucie niż złoty: 1'],
  ])('%s', async (_opis, przelew, powod, zdanie) => {
    m.konta = [RACHUNEK_Z_WYCIAGOW];
    const { przelewy, pominiete } = await lista(camt([JANA, przelew, { kwota: '1.00', wplyw: true, z: DRUGI_RACHUNEK, rachunek: INNY }]));
    expect(przelewy.map((p) => p.odbiorca)).toEqual(['Jan Testowy']);
    expect(pominiete[powod]).toBe(1);
    const tekst = zdaniePominietych(pominiete)!;
    expect(tekst).toContain('których nie ma na liście: 1 (');
    expect(tekst).toContain(zdanie);
  });

  it('kilka powodów naraz: suma i każdy powód z liczbą; bez pominiętych nie ma zdania', async () => {
    const { pominiete } = await lista(camt([JANA, { kwota: '1600.00', rachunek: ZUS }, { kwota: '900.00', rachunek: MIKRORACHUNEK }, { kwota: '9.00' }]));
    expect(zdaniePominietych(pominiete)).toBe(
      'Wypływy z tego pliku, których nie ma na liście: 3 (bez rachunku odbiorcy, czyli opłaty banku, płatności kartą i wypłaty z bankomatu: 1; do ZUS albo na mikrorachunek podatkowy: 2).',
    );
    expect(zdaniePominietych((await lista(camt([JANA]))).pominiete)).toBeNull();
  });

  it.each([
    ['Anna Wzorcowa', 'Usługi Remontowe Anna Wzorcowa', true],
    ['Łukasz Żak', 'FIRMA HANDLOWA LUKASZ ZAK', true],
    ['ANNA WZORCOWA JANA PAWŁA II 10 00-950 WARSZAWA', 'Usługi Remontowe Anna Wzorcowa', true],
    ['ANNA TESTOWA JANA PAWŁA II 10 00-950 WARSZAWA', 'Usługi Remontowe Anna Wzorcowa', false],
    ['Anna', 'Usługi Remontowe Anna Wzorcowa', false],
    ['Jan Testowy', 'Usługi Remontowe Anna Wzorcowa', false],
    // Wspólna forma prawna nie robi z innej spółki tej samej firmy.
    ['Wzorcowa sp. z o.o.', 'Anna Wzorcowa sp. z o.o.', false],
    [null, 'Anna Wzorcowa', false],
  ])('odbiorca „%s” przy firmie „%s”: własny %s', (odbiorca, nazwa, wynik) => {
    expect(odbiorcaToFirma(odbiorca, nazwa)).toBe(wynik);
  });
});

describe('koszt, który jest dokumentem przelewu 2 300,00 zł z 12.11.2026 r.', () => {
  it.each<[string, Row, boolean]>([
    ['ten sam rachunek (bez „PL”), inna kwota', { gross_amount: 150, payment_account: JAN.slice(2) }, true],
    ['ta sama kwota, 60 dni przed przelewem', { gross_amount: 2300, issue_date: '2026-09-13' }, true],
    ['ta sama kwota, 15. dzień następnego miesiąca', { gross_amount: 2300, issue_date: '2026-12-15' }, true],
    ['grosz więcej i inny rachunek', { gross_amount: 2300.01, payment_account: INNY }, false],
    ['ta sama kwota, 61 dni przed przelewem', { gross_amount: 2300, issue_date: '2026-09-12' }, false],
    ['ta sama kwota, 16. dzień następnego miesiąca', { gross_amount: 2300, issue_date: '2026-12-16' }, false],
    ['ten sam rachunek, faktura sprzed roku', { gross_amount: 150, payment_account: JAN, issue_date: '2025-11-12' }, false],
    ['2 300,00 euro bez kursu', { gross_amount: 2300, ocr_extracted_data: { currency: 'EUR' } }, false],
    ['faktura z innego środowiska KSeF', { gross_amount: 2300, faktura: { ksef_environment: 'production' } }, false],
    // `dopasujKoszty`: niezapłacona faktura na ten rachunek czeka w „Zapłatach kosztów”, więc biura o nią nie pytamy.
    ['stara faktura z listy „Do zapłaty” na ten rachunek', { gross_amount: 150, payment_account: JAN, issue_date: '2026-05-01', payment_due_date: '2026-05-15', faktura: { currency: 'PLN', ksef_environment: 'test' } }, true],
  ])('%s', async (_opis, pola, zdejmuje) => {
    db.tables.expenses.push(koszt(pola));
    const { przelewy, pominiete } = await lista(camt([JANA]));
    expect(przelewy).toHaveLength(zdejmuje ? 0 : 1);
    expect(pominiete.dokument).toBe(zdejmuje ? 1 : 0);
  });

  /**
   * Z-164: koszty czyta się raz dla całego pliku, od najwcześniejszego do najpóźniejszego okresu jego przelewów. Przy jednym
   * przelewie koszt spoza okresu odpada już w zapytaniu; przy dwóch dochodzi i odrzucić go musi samo dopasowanie.
   */
  it.each<[string, string, string, boolean]>([
    ['październikowy, koszt z 15. dnia następnego miesiąca', '2026-10-12', '2026-11-15', true],
    ['październikowy, koszt z 16. dnia następnego miesiąca', '2026-10-12', '2026-11-16', false],
    ['listopadowy, koszt 60 dni przed przelewem', '2026-11-12', '2026-09-13', true],
    ['listopadowy, koszt 61 dni przed przelewem', '2026-11-12', '2026-09-12', false],
  ])('dwa przelewy z różnych miesięcy, %s', async (_opis, dzien, wystawiony, zdejmuje) => {
    db.tables.expenses.push(koszt({ gross_amount: 2300, issue_date: wystawiony }));
    const drugi: Przelew = { kwota: '999.00', rachunek: INNY, nazwa: 'Inny Odbiorca', dzien: dzien === '2026-10-12' ? '2026-11-12' : '2026-10-12' };
    const { przelewy, pominiete } = await lista(camt([{ ...JANA, dzien }, drugi]));
    expect(przelewy.map((p) => p.kwotaGr)).toEqual(zdejmuje ? [99_900] : [230_000, 99_900]);
    expect(pominiete.dokument).toBe(zdejmuje ? 1 : 0);
  });

  it('przelew potwierdzony wcześniej jako zapłata kosztu ma dokument, a pominięty nie wraca', async () => {
    const [jan] = (await lista(camt([JANA]))).przelewy;
    m.znane = [{ key: jan!.key, state: 'confirmed' }];
    expect(await lista(camt([JANA]))).toMatchObject({ przelewy: [], pominiete: { dokument: 1 } });
    m.znane = [{ key: jan!.key, state: 'skipped' }];
    expect(await lista(camt([JANA]))).toMatchObject({ przelewy: [], pominiete: { wczesniej: 1 } });
  });
});

describe('drugie wczytanie', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['pytanie czeka', async () => {}],
    ['klient odpowiedział', () => odpowiedz('inne')],
    ['klient wybrał „Nie teraz”', async () => {
      expect(await closeProposal({ proposalId: String(pytania()[0]!.id), tenantId: FIRMA, userId: 'user-1', decision: 'not_now' })).toBe(true);
    }],
    ['pytanie wygasło', async () => void Object.assign(pytania()[0]!, { status: 'expired', dismissed_reason: 'auto_expired' })],
    ['operator wyłączył pytania, a biuro widzi przelew bez odpowiedzi (Z-152)', async () => void Object.assign(pytania()[0]!, { status: 'expired', dismissed_reason: 'questions_off' })],
  ])('%s: przekazany przelew nie wraca z tego samego pliku ani z MT940', async (_opis, potem) => {
    await przekaz(camt([JANA]));
    await potem();
    for (const plik of [camt([JANA]), mt940([JANA])]) expect(await lista(plik)).toMatchObject({ przelewy: [], pominiete: { wczesniej: 1 } });
    // Inny przelew do tej samej osoby jest nowym pytaniem.
    expect((await lista(mt940([JANA, { ...JANA, dzien: '2026-11-13' }]))).przelewy).toHaveLength(1);
  });

  it('pytanie zamknięte przy odpięciu firmy (Z-152): przelew wraca na listę, bo następne biuro o nim nie wie', async () => {
    await przekaz(camt([JANA]));
    Object.assign(pytania()[0]!, { status: 'expired', dismissed_reason: 'stale' });
    expect((await lista(camt([JANA]))).przelewy).toHaveLength(1);
    await przekaz(camt([JANA]));
    expect(pytania().map((k) => k.status)).toEqual(['expired', 'open']);
    expect(await lista(camt([JANA]))).toMatchObject({ przelewy: [], pominiete: { wczesniej: 1 } });
  });

  /**
   * Każde miejsce, które nadaje powód `stale`, i czy może nim zgasić kartę przelewu. Nowe miejsce psuje ten test:
   * trzeba wtedy sprawdzić, czy przelew nie wróciłby na listę, choć biuro o nim wie (`przekazane` w `bez-dokumentu-dane.ts`).
   */
  it('powód `stale` przy przelewie znaczy tylko odpięcie firmy albo drugą kartę tej samej sprawy', async () => {
    const pliki = ['lib', 'app'].flatMap((k) => readdirSync(k, { recursive: true, encoding: 'utf8' }).map((p) => `${k}/${p}`)).filter((p) => /\.tsx?$/.test(p));
    const nadaja = pliki.filter((p) => /dismissed_reason: 'stale'|\w, 'stale'\)/.test(readFileSync(p, 'utf8').replace(/\.eq\('dismissed_reason', 'stale'\)/g, '')));
    expect(nadaja.sort()).toEqual([
      'lib/admin/biuro-pytania.ts', // odpięcie firmy
      'lib/flo/execute.ts', // re-walidacja: przelewu nie gasi, niżej
      'lib/flo/functions/expense-missing-close.ts', // tylko expense.missing
      'lib/flo/functions/expense-review-close.ts', // tylko expense.review
      'lib/flo/functions/onboarding-producer.ts', // tylko karty startowe
      'lib/flo/functions/payment-confirm-producer.ts', // tylko payment.confirm
      'lib/flo/functions/pytanie-klienta.ts', // obok karty z odpowiedzią
      'lib/flo/tick.ts', // obok żywej karty tej samej sprawy
      'lib/jobs/runners/process-ocr.ts', // tylko karta nieudanego odczytu
    ]);
    // Re-walidacja porównuje odcisk karty z odciskiem dzisiejszego stanu, a ten przy przelewie liczy się z samej karty.
    await przekaz(camt([JANA]));
    const karta = pytania()[0]!;
    expect((await computeFingerprint('payment.unknown', karta.payload as Row, FIRMA)).fingerprint).toBe(karta.fingerprint);
  });

  it('karta `stale` obok karty z odpowiedzią na ten sam przelew: przelew nie wraca', async () => {
    await przekaz(camt([JANA]));
    await odpowiedz('inne');
    const [odpowiedziana] = pytania();
    db.tables.flo_proposals.push({ ...odpowiedziana!, id: 'karta-obok', status: 'expired', dismissed_reason: 'stale' });
    expect(await lista(camt([JANA]))).toMatchObject({ przelewy: [], pominiete: { wczesniej: 1 } });
  });

  it('odbiorca z odpowiedzią „Prywatne” nie wraca przez 12 miesięcy, potem znów jest na liście', async () => {
    vi.setSystemTime(new Date('2026-02-20T10:00:00Z'));
    tabela('biuro_klienci')[0]!.created_at = '2026-01-05T10:00:00Z';
    await przekaz(camt([{ ...JANA, dzien: '2026-02-10' }]));
    await odpowiedz('prywatne');

    vi.setSystemTime(new Date('2026-11-20T10:00:00Z'));
    const plik = camt([{ ...JANA, nazwa: 'JAN  TESTOWY UL. POLNA 3 00-950 WARSZAWA' }, { kwota: '50.00', rachunek: INNY, nazwa: 'Piotr Inny' }]);
    expect(await lista(plik)).toMatchObject({ przelewy: [{ odbiorca: 'Piotr Inny' }], pominiete: { prywatny: 1 } });

    vi.setSystemTime(new Date('2027-02-21T10:00:00Z'));
    expect((await lista(plik)).przelewy).toHaveLength(2);
  });

  it('inna odpowiedź niż „Prywatne” nie ucisza odbiorcy', async () => {
    await przekaz(camt([JANA]));
    await odpowiedz('podwykonawca');
    expect((await lista(camt([{ ...JANA, dzien: '2026-11-13' }]))).przelewy).toHaveLength(1);
  });

  it('przelew oznaczony „Nie przekazuj” wraca, bo nic o nim nie zapisaliśmy', async () => {
    const plik = camt([JANA, { kwota: '50.00', rachunek: INNY, nazwa: 'Piotr Inny' }]);
    const [jan] = (await lista(plik)).przelewy;
    await przekaz(plik, [jan!.key]);
    expect(JSON.stringify(pytania())).not.toContain('Jan Testowy');
    expect((await lista(plik)).przelewy.map((p) => p.odbiorca)).toEqual(['Jan Testowy']);
  });
});

describe('limit otwartych pytań', () => {
  /** Kwoty od 101 do 112 zł, w pliku pomieszane; czeka już jedno pytanie o auto. */
  const dwanascie = camt([7, 1, 12, 3, 10, 5, 2, 9, 4, 11, 6, 8].map((n) => ({ kwota: `${100 + n}.00`, rachunek: JAN, nazwa: `Odbiorca Numer ${n}` })));
  const kwoty = () => pytania().filter((k) => k.kind === 'payment.unknown').map((k) => (k.payload as { kwotaGr: number }).kwotaGr).sort();
  const NAJWIEKSZE = [10_900, 11_000, 11_100, 11_200];
  const auto = (n: number, pola: Row = {}) => db.tables.flo_proposals.push({
    id: `auto-${n}`, tenant_id: FIRMA, kind: 'expense.vehicle', topic_key: `expense.vehicle:${n}`, status: 'open', payload: {}, expires_at: '2026-12-20T10:00:00Z', ...pola,
  });

  it('12 przelewów i pytanie o auto: 4 pytania o największe kwoty, zostało 8', async () => {
    auto(1);
    expect((await lista(dwanascie)).wolne).toBe(4);
    expect(await przekaz(dwanascie)).toEqual({ success: true, message: expect.stringMatching(/przekazane biuru: 4\..*Zostało: 8\./) });
    expect(kwoty()).toEqual(NAJWIEKSZE);

    // Miejsc już nie ma: ponowienie niczego nie dokłada i mówi dlaczego.
    const { przelewy, wolne } = await lista(dwanascie);
    expect([przelewy.length, wolne]).toEqual([8, 0]);
    expect(await przekaz(dwanascie)).toEqual({ success: false, error: expect.stringContaining('ile może naraz (5)') });
    expect(kwoty()).toEqual(NAJWIEKSZE);
  });

  it('dwa te same żądania naraz: te same 4 pytania', async () => {
    auto(1);
    const klucze = (await lista(dwanascie)).przelewy.map((p) => p.key);
    const wyniki = await Promise.all([1, 2].map(() => passBankTransfersToOfficeAction(formularz(dwanascie, klucze))));
    expect(wyniki.map((w) => w.success)).toEqual([true, true]);
    expect(kwoty()).toEqual(NAJWIEKSZE);
    expect(m.dzwonek).toHaveLength(1);
  });

  it('pytania po terminie i z odpowiedzią nie zajmują miejsca', async () => {
    auto(1, { expires_at: '2026-11-19T10:00:00Z' });
    auto(2, { status: 'done' });
    expect((await lista(dwanascie)).wolne).toBe(5);
  });

  it('cztery pytania odłożone w 30 dni: lista mówi, że nowych nie zadajemy, a akcja odmawia', async () => {
    db.tables.flo_decisions.push(...[1, 2, 3, 4].map((n) => ({ tenant_id: FIRMA, kind: `payment.unknown:v1:${n}`, accepted: 0, dismissed: 1, muted_until: null, last_at: '2026-11-15T10:00:00Z' })));
    expect((await lista(camt([JANA]))).wyciszone).toBe(true);
    expect(await przekaz(camt([JANA]))).toEqual({ success: false, error: PASS_MUTED });
    expect(pytania()).toEqual([]);
  });
});

describe('kiedy tej części nie ma', () => {
  it.each<[string, () => void]>([
    ['firma bez biura', () => void tabela('biuro_klienci').splice(0)],
    ['wyłączone biura', () => void (m.flagi.biuroEnabled = false)],
    ['wyłączona flaga pytaniaKlientaEnabled', () => void (m.flagi.pytaniaKlientaEnabled = false)],
    ['wyłączony rodzaj pytania', () => void (db.tables.flo_kind_flags[0]!.enabled = false)],
    ['rodzaj bez wpisu dla firmy i poza kanarkiem', () => void db.tables.flo_kind_flags.splice(0)],
    ['miesiąc sprzed biura', () => void (tabela('biuro_klienci')[0]!.created_at = '2027-01-10T10:00:00Z')],
    ['miesiąc zatwierdzony', () => void tabela('biuro_miesiace').push({ tenant_id: FIRMA, miesiac: '2026-11-01', zatwierdzono_o: '2026-11-19T10:00:00Z', dokumenty_komplet_o: null })],
  ])('%s: strona jak dziś, a akcja wywołana wprost odmawia', async (_opis, ustaw) => {
    const plik = camt([JANA]);
    const klucze = (await lista(plik)).przelewy.map((p) => p.key);
    ustaw();
    expect(await proposeBankQuestionsAction(formularz(plik))).toEqual({ success: true, czesc: null });
    expect(await passBankTransfersToOfficeAction(formularz(plik, klucze))).toEqual({ success: false, error: PASS_UNAVAILABLE });
    expect(pytania()).toEqual([]);
  });

  it('plik z dwóch miesięcy, z których jeden jest zatwierdzony: zostają przelewy z drugiego i zdanie o pominiętym', async () => {
    tabela('biuro_miesiace').push({ tenant_id: FIRMA, miesiac: '2026-10-01', zatwierdzono_o: '2026-11-19T10:00:00Z', dokumenty_komplet_o: null });
    const { przelewy, pominiete } = await lista(camt([JANA, { ...JANA, dzien: '2026-10-12' }]));
    expect(przelewy.map((p) => p.data)).toEqual([DZIEN]);
    expect(pominiete.miesiac).toBe(1);
  });

  // Pracownik biura ma w firmie klienta rolę `accountant`, tę samą co księgowa.
  it('pracownik biura i księgowa oraz karta innej firmy: odmowa listy i przekazania', async () => {
    const plik = camt([JANA]);
    const klucze = (await lista(plik)).przelewy.map((p) => p.key);
    m.sesja.rola = 'accountant';
    expect(await proposeBankQuestionsAction(formularz(plik))).toEqual({ success: false, error: PASS_ROLE_REFUSAL });
    expect(await passBankTransfersToOfficeAction(formularz(plik, klucze))).toEqual({ success: false, error: PASS_ROLE_REFUSAL });
    m.sesja = { rola: 'owner', firma: 'ten-2' };
    expect(await proposeBankQuestionsAction(formularz(plik))).toMatchObject({ success: false, error: expect.stringContaining('Aktywna firma zmieniła się') });
    expect(await passBankTransfersToOfficeAction(formularz(plik, klucze))).toMatchObject({ success: false });
    expect(pytania()).toEqual([]);
  });
});

describe('nieudany odczyt', () => {
  it.each([
    ['koszty', 'expenses'], ['wcześniejsze pytania', 'flo_proposals'], ['biuro firmy', 'biuro_klienta'], ['miesiące biura', 'biuro_klienci'],
    ['zatwierdzone miesiące', 'biuro_miesiace'], ['dane firmy', 'tenants'], ['rachunki z wyciągów', 'bank_operations'], ['zapisane operacje', 'bank_known_operations'],
  ])('%s: komunikat zamiast listy, żadnego przelewu, a wpływy z pliku zapisują się jak dziś', async (_opis, co) => {
    const plik = camt([JANA, { kwota: '100.00', wplyw: true, rachunek: INNY, nazwa: 'Nabywca' }]);
    const klucze = (await lista(plik)).przelewy.map((p) => p.key);
    m.pada.add(co);
    expect(await proposeBankQuestionsAction(formularz(plik))).toEqual({ success: false, error: QUESTIONS_FAILED });
    expect(await passBankTransfersToOfficeAction(formularz(plik, klucze))).toEqual({ success: false, error: QUESTIONS_FAILED });
    expect(pytania()).toEqual([]);
    expect(await importBankStatementAction(formularz(plik))).toMatchObject({ success: true, inserted: 1, debitsSkipped: 1 });
  });
});
