import { createHash } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import iconv from 'iconv-lite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseBankFile } from '@/lib/import/bank';
import { operationKeys } from '@/lib/import/bank/klucz';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Ten sam wpływ z dwóch formatów wyciągu wchodzi raz, a dwa różne wchodzą oba (Z-104, migracja 00256).
 * Prawdziwe pliki, prawdziwa akcja ekranu „Bank” i prawdziwa baza; atrapą jest tylko sesja Next.js
 * (klient zalogowanego właściciela) i odświeżanie stron. Każdy test sprawdza też, że liczby „nowe”
 * i „pominięte” z ekranu zgadzają się z liczbą wierszy w bazie.
 */

const m = vi.hoisted(() => ({ requireOrgRole: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/cache/invalidation', () => ({ invalidateTenantDashboard: vi.fn() }));
vi.mock('@/lib/supabase/auth-context', () => ({ ActionAuthError: class extends Error {}, requireOrgRole: m.requireOrgRole }));

const { importBankStatementAction } = await import('@/app/actions/bank-statement');

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey)
  : (null as unknown as SupabaseClient);

const ORG = '00256256-0000-4000-8000-00000000000a';
const ORG_B = '00256256-0000-4000-8000-00000000000b';
const EMAIL = 'rls-dwa-formaty@ksef-saas.test';
const PASS = 'RlsFormaty2026Aa!';
const NIP = '1234567890';
const RACHUNEK = 'PL61109010140000071219812874';
const DZIEN = '2026-11-05';
const KWOTA = '1230.00';

interface Wplyw {
  /** Rachunek nadawcy; `null`, gdy bank go nie podał. */
  rachunek: string | null;
  nazwa: string;
}
const NABYWCA: Wplyw = { rachunek: 'PL27114020040000300201355387', nazwa: 'Żółta Łódź' };
const DRUGI: Wplyw = { rachunek: 'PL49101010100160562221000000', nazwa: 'Drugi Nabywca' };
const BEZ_RACHUNKU: Wplyw = { rachunek: null, nazwa: 'Wpłata w okienku' };
const INNY_BEZ_RACHUNKU: Wplyw = { rachunek: null, nazwa: 'Ewa Nowak' };
/** CSV z PKO BP podaje w jednym polu nazwę i adres. */
const ADRES = ' ul. Krótka 1';
/** Ten sam wpływ co NABYWCA w pliku, w którym bank nie podał rachunku. */
const NABYWCA_SAMA_NAZWA: Wplyw = { ...NABYWCA, rachunek: null };

let owner: SupabaseClient;
let ownerId = '';

// ─── Pliki z banku ───────────────────────────────────────────────────────

/** `odwolanie`: rachunek nadawcy zapisany z odwołaniem do znaku (`PL27…&#13;`), jak w plikach części banków. */
function camt(wplywy: readonly Wplyw[], odwolanie = '&#13;'): Uint8Array {
  const wpisy = wplywy.map((w) => `<Ntry><Amt Ccy="PLN">${KWOTA}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts>BOOK</Sts>
<BookgDt><Dt>${DZIEN}</Dt></BookgDt><NtryDtls><TxDtls><RltdPties>${w.nazwa ? `<Dbtr><Nm>${w.nazwa}</Nm></Dbtr>` : ''}${
    w.rachunek ? `<DbtrAcct><Id><IBAN>${w.rachunek}${odwolanie}</IBAN></Id></DbtrAcct>` : ''
  }</RltdPties><RmtInf><Ustrd>Zapłata</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`);
  return new Uint8Array(Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt><Id>1</Id>
<Acct><Id><IBAN>${RACHUNEK}</IBAN></Id></Acct>${wpisy.join('')}</Stmt></BkToCstmrStmt></Document>`, 'utf8'));
}

/** MT940 PKO BP: puste podpole to bajt 0xFF. */
function mt940(wplywy: readonly Wplyw[]): Uint8Array {
  const linie = wplywy.flatMap((w, i) => [
    `:61:2611051105C1230,00N150NONREF//33705006000014${i}`,
    '150 0',
    ':86:020~00150',
    '~20Zapłata',
    `~32${w.nazwa}`,
    ...(w.rachunek ? [`~38${w.rachunek}`] : []),
  ]);
  const plik = ['', ':20:MT940', `:25:/${RACHUNEK}`, ':28C:105', ':60F:C261104PLN0,00', ...linie, ':62F:C261105PLN1230,00', '-', ''];
  return new Uint8Array(iconv.encode(plik.join('\r\n'), 'cp852'));
}

function csv(wplywy: readonly Wplyw[]): Uint8Array {
  return new Uint8Array(iconv.encode(wplywy.map((w, i) =>
    `111,20261105,123000,11402004,10901014,"${w.rachunek ?? ''}","${RACHUNEK.slice(2)}","${w.nazwa}|||","|||",00000000,10901014,"Zapłata|||","","337052330000001${i}","",""`,
  ).join('\r\n'), 'win1250'));
}

const FORMATY = { mt940, csv, camt } as const;

// ─── Wgranie i odczyt ────────────────────────────────────────────────────

async function liczbaWierszy(): Promise<number> {
  const { count, error } = await admin.from('payment_imports').select('id', { count: 'exact', head: true }).eq('tenant_id', ORG);
  if (error) throw error;
  return count ?? 0;
}

/** Wgrywa plik i pilnuje, że „nowe” z ekranu to dokładnie przyrost wierszy w bazie. */
async function wgraj(plik: Uint8Array): Promise<{ nowe: number; pominiete: number }> {
  const przed = await liczbaWierszy();
  const form = new FormData();
  form.set('file', new File([new Uint8Array(plik)], 'wyciag'));
  form.set('tenantId', ORG);
  const wynik = await importBankStatementAction(form);
  if (!wynik.success) throw new Error(wynik.error);
  expect((await liczbaWierszy()) - przed).toBe(wynik.inserted);
  return { nowe: wynik.inserted, pominiete: wynik.duplicates };
}

/** Wgranie tak, jak robi je aplikacja sprzed Z-104: jeden klucz, bez `sender_key`. */
async function wgrajDawnaWersja(plik: Uint8Array): Promise<void> {
  const wynik = parseBankFile(plik);
  if (!wynik.ok) throw new Error(wynik.code);
  const klucze = operationKeys(wynik.operations);
  const { data, error } = await owner.rpc('import_bank_operations', {
    p_file_format: wynik.format,
    p_operations: wynik.operations.map((op, i) => ({
      key: klucze[i], account: op.account, booking_date: op.bookingDate, amount: KWOTA, currency: 'PLN',
      counterparty_name: op.counterpartyName, counterparty_account: op.counterpartyAccount,
    })),
  });
  if (error) throw error;
  expect(data).toMatchObject({ status: 'imported' });
}

async function nadawcy(): Promise<Array<string | null>> {
  const { data, error } = await admin.from('payment_imports').select('counterparty_name').eq('tenant_id', ORG);
  if (error) throw error;
  return (data ?? []).map((w) => w.counterparty_name as string | null).sort();
}

/** Klucz bez rachunku nadawcy w zapisie sprzed Z-104: takie wiersze są już w bazach firm. */
function dawnyKlucz(numer: number): string {
  return `v1:${createHash('sha256').update(`v1|${RACHUNEK}|${DZIEN}|123000||${numer}`).digest('hex')}`;
}

/** Wiersz zapisany przez dawną wersję: `rachunek` jest pusty przed Z-064, a po Z-064 rozkodowany. */
async function dawnyWiersz(numer: number, w: Wplyw, format: 'camt053' | 'mt940' = 'camt053'): Promise<string> {
  const { data, error } = await admin.from('payment_imports').insert({
    tenant_id: ORG, provider: 'bank_file', account_iban: RACHUNEK, account_currency: 'PLN', transaction_id: dawnyKlucz(numer),
    transaction_date: DZIEN, booking_date: DZIEN, amount: KWOTA, currency: 'PLN', counterparty_name: w.nazwa || null,
    counterparty_account: w.rachunek, title: 'Zapłata', file_format: format, import_batch_id: crypto.randomUUID(), imported_by: ownerId,
  }).select('id').single();
  if (error) throw error;
  return data.id as string;
}

async function pomin(id: string): Promise<void> {
  const { data, error } = await owner.rpc('skip_bank_operation', { p_operation_id: id });
  if (error) throw error;
  expect(data).toMatchObject({ status: 'skipped' });
}

async function jedynyId(): Promise<string> {
  const { data, error } = await admin.from('payment_imports').select('id').eq('tenant_id', ORG).single();
  if (error) throw error;
  return data.id as string;
}

const sprzataj = () => admin.from('payment_imports').delete().in('tenant_id', [ORG, ORG_B]);

describe.skipIf(!hasDatabase)('Ten sam wpływ z dwóch formatów wyciągu (00256)', () => {
  beforeAll(async () => {
    const lista = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    if (lista.error) throw lista.error;
    ownerId = lista.data.users.find((u) => u.email === EMAIL)?.id ?? '';
    if (!ownerId) {
      const { data, error } = await admin.auth.admin.createUser({ email: EMAIL, password: PASS, email_confirm: true });
      if (error || !data.user) throw error ?? new Error('createUser');
      ownerId = data.user.id;
    }
    await sprzataj();
    await admin.from('memberships').delete().in('organization_id', [ORG, ORG_B]);
    for (const { error } of [
      await admin.from('tenants').upsert([{ id: ORG, nip: NIP, name: 'Firma Dwa Formaty' }, { id: ORG_B, nip: NIP, name: 'Druga firma' }], { onConflict: 'id' }),
      await admin.from('tenant_feature_flags').upsert({ tenant_id: ORG, ksiegowosc_enabled: true }, { onConflict: 'tenant_id' }),
      await admin.from('users').upsert({ id: ownerId, name: 'owner' }, { onConflict: 'id' }),
      await admin.from('memberships').insert({ organization_id: ORG, user_id: ownerId, role: 'owner', status: 'active' }),
    ]) if (error) throw error;
    owner = createClient(environment!.url, environment!.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { 'x-active-org': ORG } },
    });
    const { error } = await owner.auth.signInWithPassword({ email: EMAIL, password: PASS });
    if (error) throw error;
    m.requireOrgRole.mockResolvedValue({ supabase: owner, tenantId: ORG, user: { id: ownerId }, role: 'owner' });
  });
  beforeEach(async () => { await sprzataj(); });
  afterAll(async () => {
    await sprzataj();
    await admin.from('memberships').delete().eq('organization_id', ORG);
  });

  describe('ten sam wpływ', () => {
    it.each([['camt', 'mt940'], ['mt940', 'camt'], ['camt', 'csv'], ['csv', 'camt']] as const)(
      'rachunek z odwołaniem w CAMT.053: najpierw %s, potem %s, jeden wiersz', async (pierwszy, drugi) => {
        expect(await wgraj(FORMATY[pierwszy]([NABYWCA]))).toEqual({ nowe: 1, pominiete: 0 });
        expect(await wgraj(FORMATY[drugi]([NABYWCA]))).toEqual({ nowe: 0, pominiete: 1 });
        expect(await wgraj(FORMATY[pierwszy]([NABYWCA]))).toEqual({ nowe: 0, pominiete: 1 });
      });

    it('dwa wpływy od różnych nadawców, w drugim formacie w odwrotnej kolejności: dwa wiersze', async () => {
      expect(await wgraj(camt([NABYWCA, DRUGI]))).toEqual({ nowe: 2, pominiete: 0 });
      expect(await wgraj(csv([DRUGI, NABYWCA]))).toEqual({ nowe: 0, pominiete: 2 });
    });

    it('oba formaty wgrane jednocześnie: jeden wiersz', async () => {
      const wyniki = await Promise.all([camt, mt940, csv].map((plik) => {
        const form = new FormData();
        form.set('file', new File([new Uint8Array(plik([NABYWCA]))], 'wyciag'));
        form.set('tenantId', ORG);
        return importBankStatementAction(form);
      }));
      expect(wyniki.map((w) => (w.success ? w.inserted : w.error)).sort()).toEqual([0, 0, 1]);
      expect(await liczbaWierszy()).toBe(1);
    });

    it('pominięty wpływ nie wraca z pliku w drugim formacie', async () => {
      await wgraj(camt([NABYWCA]));
      await pomin(await jedynyId());
      expect(await wgraj(mt940([NABYWCA]))).toEqual({ nowe: 0, pominiete: 1 });
    });

    it('jeden format podaje rachunek nadawcy, drugi tylko tę samą nazwę: jeden wiersz w każdej kolejności', async () => {
      const samaNazwa = { ...NABYWCA_SAMA_NAZWA, nazwa: NABYWCA.nazwa.toUpperCase() };
      await wgraj(camt([NABYWCA]));
      expect(await wgraj(mt940([samaNazwa]))).toEqual({ nowe: 0, pominiete: 1 });
      await sprzataj();
      await wgraj(mt940([samaNazwa]));
      expect(await wgraj(camt([NABYWCA]))).toEqual({ nowe: 0, pominiete: 1 });
    });
  });

  describe('dwa różne wpływy na tę samą kwotę jednego dnia', () => {
    it.each(['mt940', 'csv', 'camt'] as const)('bez rachunku nadawcy (%s) i z rachunkiem z odwołaniem: dwa wiersze w każdej kolejności', async (format) => {
      const oba = [BEZ_RACHUNKU.nazwa, NABYWCA.nazwa];
      await wgraj(FORMATY[format]([BEZ_RACHUNKU]));
      expect(await wgraj(camt([NABYWCA]))).toEqual({ nowe: 1, pominiete: 0 });
      expect(await nadawcy()).toEqual(oba);
      await sprzataj();
      await wgraj(camt([NABYWCA]));
      expect(await wgraj(FORMATY[format]([BEZ_RACHUNKU]))).toEqual({ nowe: 1, pominiete: 0 });
      expect(await nadawcy()).toEqual(oba);
      // Cały dzień w jednym pliku, w innym formacie i kolejności: nic nowego.
      expect(await wgraj(mt940([NABYWCA, BEZ_RACHUNKU]))).toEqual({ nowe: 0, pominiete: 2 });
      expect(await wgraj(camt([BEZ_RACHUNKU, NABYWCA]))).toEqual({ nowe: 0, pominiete: 2 });
    });

    it('dwa wpływy bez rachunku od różnych osób, w dłuższym pliku w innej kolejności: oba, każdy raz', async () => {
      await wgraj(mt940([BEZ_RACHUNKU]));
      expect(await wgraj(csv([INNY_BEZ_RACHUNKU, BEZ_RACHUNKU]))).toEqual({ nowe: 1, pominiete: 1 });
      expect(await nadawcy()).toEqual([INNY_BEZ_RACHUNKU.nazwa, BEZ_RACHUNKU.nazwa]);
      expect(await wgraj(mt940([BEZ_RACHUNKU, INNY_BEZ_RACHUNKU]))).toEqual({ nowe: 0, pominiete: 2 });
    });

    it('w bazie nabywca bez rachunku, w CAMT.053 on z rachunkiem i ktoś inny bez: wchodzi tylko ten drugi', async () => {
      await wgraj(mt940([NABYWCA_SAMA_NAZWA]));
      expect(await wgraj(camt([NABYWCA, BEZ_RACHUNKU]))).toEqual({ nowe: 1, pominiete: 1 });
      expect(await nadawcy()).toEqual([BEZ_RACHUNKU.nazwa, NABYWCA.nazwa]);
    });

    it('ten sam format, dwa pliki, dwie różne osoby bez rachunku: dwa wiersze', async () => {
      await wgraj(camt([BEZ_RACHUNKU]));
      expect(await wgraj(camt([INNY_BEZ_RACHUNKU]))).toEqual({ nowe: 1, pominiete: 0 });
    });

    it('CSV dopisuje do nazwy adres: wpływ poznany po nazwie, a obcy bez rachunku wchodzi', async () => {
      const zAdresem = (w: Wplyw): Wplyw => ({ rachunek: null, nazwa: `${w.nazwa}${ADRES}` });
      await wgraj(csv([zAdresem(INNY_BEZ_RACHUNKU)]));
      expect(await wgraj(camt([BEZ_RACHUNKU, INNY_BEZ_RACHUNKU]))).toEqual({ nowe: 1, pominiete: 1 });
      expect(await nadawcy()).toEqual([`${INNY_BEZ_RACHUNKU.nazwa}${ADRES}`, BEZ_RACHUNKU.nazwa]);
      await sprzataj();
      await wgraj(csv([zAdresem(NABYWCA)]));
      expect(await wgraj(camt([BEZ_RACHUNKU, NABYWCA]))).toEqual({ nowe: 1, pominiete: 1 });
      expect(await nadawcy()).toEqual([BEZ_RACHUNKU.nazwa, `${NABYWCA.nazwa}${ADRES}`]);
    });

    it('dwa identyczne przelewy: jeden w bazie bez rachunku, drugi z rachunkiem, a w CSV oba z samą nazwą i adresem', async () => {
      await wgraj(mt940([NABYWCA_SAMA_NAZWA]));
      expect(await wgraj(camt([NABYWCA, NABYWCA]))).toEqual({ nowe: 1, pominiete: 1 });
      const zAdresem = { rachunek: null, nazwa: `${NABYWCA.nazwa}${ADRES}` };
      expect(await wgraj(csv([zAdresem, zAdresem]))).toEqual({ nowe: 0, pominiete: 2 });
    });

    it('podobne nazwisko to inna osoba: „Jan Kowal” z rachunkiem i „Jan Kowalski” bez', async () => {
      await wgraj(csv([{ rachunek: null, nazwa: 'Jan Kowalski' }]));
      expect(await wgraj(camt([{ ...NABYWCA, nazwa: 'Jan Kowal' }]))).toEqual({ nowe: 1, pominiete: 0 });
    });

    it('dawny wpływ bez nazwy i rachunku zostaje przy sobie, gdy plik ma też wpływ z nazwą', async () => {
      const bezNazwy: Wplyw = { rachunek: null, nazwa: '' };
      await wgrajDawnaWersja(camt([bezNazwy, NABYWCA]));
      expect(await wgraj(mt940([NABYWCA_SAMA_NAZWA, bezNazwy]))).toEqual({ nowe: 0, pominiete: 2 });
      await sprzataj();
      await wgrajDawnaWersja(mt940([bezNazwy]));
      expect(await wgraj(mt940([BEZ_RACHUNKU, bezNazwy]))).toEqual({ nowe: 1, pominiete: 1 });
      expect(await nadawcy()).toEqual([BEZ_RACHUNKU.nazwa, null]);
    });

    it('wiersz z tego samego formatu nie zasłania wiersza z innego', async () => {
      await wgraj(csv([{ rachunek: null, nazwa: 'WPŁATA GOTÓWKOWA' }]));
      await wgraj(mt940([{ rachunek: null, nazwa: 'Kasa 1' }, { rachunek: null, nazwa: 'Kasa 2' }]));
      const przed = await liczbaWierszy();
      expect(await wgraj(csv([{ rachunek: null, nazwa: 'KASA NR 2' }]))).toEqual({ nowe: 0, pominiete: 1 });
      expect(await liczbaWierszy()).toBe(przed);
    });

    /**
     * Niezmiennik: klient wgrywa coraz dłuższe pliki z tego samego dnia, w dowolnych formatach i kolejności
     * wpisów, a pierwszy plik mógł trafić do dawnej wersji aplikacji. Po każdym pliku w bazie jest każdy wpływ
     * z niego dokładnie raz.
     */
    it('niezmiennik: rosnące pliki w losowych formatach i kolejności dają każdy wpływ dokładnie raz', { timeout: 90_000 }, async () => {
      let ziarno = 20261224;
      const losowa = (n: number) => { ziarno = (ziarno * 48271) % 2147483647; return ziarno % n; };
      const tasuj = <T,>(lista: readonly T[]) => lista.map((w) => [losowa(1e6), w] as const).sort((a, b) => a[0] - b[0]).map(([, w]) => w);
      // NABYWCA i TRZECI są po dwa razy (identyczne przelewy); TRZECI ma rachunek tylko w CAMT.053.
      const TRZECI: Wplyw = { rachunek: 'PL10105000997603123456789123', nazwa: 'Trzeci Nabywca' };
      const BEZ_NAZWY: Wplyw = { rachunek: null, nazwa: '' };
      const zapis = (w: Wplyw, format: keyof typeof FORMATY): Wplyw => ({
        rachunek: w === TRZECI && format !== 'camt' ? null : w.rachunek,
        nazwa: format === 'csv' && w.nazwa ? `${w.nazwa}${ADRES}` : w.nazwa,
      });
      for (let proba = 0; proba < 40; proba += 1) {
        await sprzataj();
        const dzien = tasuj([NABYWCA, NABYWCA, DRUGI, TRZECI, TRZECI, BEZ_RACHUNKU, INNY_BEZ_RACHUNKU, BEZ_NAZWY]);
        const historia: string[] = [];
        for (let ile = 1 + losowa(4); ile <= dzien.length; ile += 1 + losowa(3)) {
          const format = (['camt', 'mt940', 'csv'] as const)[losowa(3)]!;
          const wpisy = tasuj(dzien.slice(0, ile));
          const plik = FORMATY[format](wpisy.map((w) => zapis(w, format)));
          const dawna = historia.length === 0 && proba % 2 === 1;
          historia.push(`${dawna ? 'dawna wersja, ' : ''}${format}: ${wpisy.map((w) => w.nazwa || 'bez nazwy').join(', ')}`);
          if (dawna) await wgrajDawnaWersja(plik);
          else await wgraj(plik);
          const wBazie = (await nadawcy()).map((n) => (n ?? '').replace(ADRES, '')).sort();
          expect(wBazie, historia.join(' | ')).toEqual(wpisy.map((w) => w.nazwa).sort());
        }
      }
    });

    it('wpływ bez rachunku jest pominięty przez klienta: inny wpływ z rachunkiem z odwołaniem i tak wchodzi', async () => {
      await wgraj(camt([BEZ_RACHUNKU]));
      await pomin(await jedynyId());
      expect(await wgraj(camt([NABYWCA]))).toEqual({ nowe: 1, pominiete: 0 });
    });

    it('dawny klucz bez rachunku należy do kogoś innego: nowy wpływ wchodzi, a drugi raz już nie', async () => {
      await dawnyWiersz(0, NABYWCA);
      expect(await wgraj(csv([BEZ_RACHUNKU]))).toEqual({ nowe: 1, pominiete: 0 });
      expect(await wgraj(csv([BEZ_RACHUNKU]))).toEqual({ nowe: 0, pominiete: 1 });
      await sprzataj();
      await dawnyWiersz(0, BEZ_RACHUNKU, 'mt940');
      expect(await wgraj(camt([NABYWCA]))).toEqual({ nowe: 1, pominiete: 0 });
      expect(await wgraj(camt([NABYWCA]))).toEqual({ nowe: 0, pominiete: 1 });
    });

    it('dawny wiersz bez rachunku z MT940 pominięty przez klienta nie zabiera wpływu z CAMT.053', async () => {
      await pomin(await dawnyWiersz(0, BEZ_RACHUNKU, 'mt940'));
      expect(await wgraj(camt([NABYWCA]))).toEqual({ nowe: 1, pominiete: 0 });
    });
  });

  describe('wiersze zapisane przez dawną wersję', () => {
    it.each([
      ['przed Z-064, zwykła nazwa', { rachunek: null, nazwa: 'Żółta Łódź' }],
      ['przed Z-064, nazwa z odwołaniami', { rachunek: null, nazwa: '&#x17B;&#243;łta &#321;ódź' }],
      ['przed Z-064, twarda spacja w nazwie', { rachunek: null, nazwa: 'Żółta&#160;Łódź' }],
      ['po Z-064, rachunek rozkodowany', NABYWCA],
    ])('%s: ten sam CAMT.053 jeszcze raz nic nie dodaje', async (_opis, wiersz) => {
      await dawnyWiersz(0, wiersz);
      expect(await wgraj(camt([NABYWCA]))).toEqual({ nowe: 0, pominiete: 1 });
    });

    it('przed Z-064 bez nazwy i pominięty przez klienta: ten sam CAMT.053 nic nie dodaje', async () => {
      const id = await dawnyWiersz(0, { rachunek: null, nazwa: '' });
      expect(await wgraj(camt([{ ...NABYWCA, nazwa: '' }]))).toEqual({ nowe: 0, pominiete: 1 });
      await pomin(id);
      expect(await wgraj(camt([NABYWCA]))).toEqual({ nowe: 0, pominiete: 1 });
    });

    it.each(['mt940', 'csv'] as const)('dawny wiersz z CAMT.053 z rachunkiem i ten sam wpływ z %s z rachunkiem bez „PL”: nic nowego', async (format) => {
      await dawnyWiersz(0, NABYWCA);
      const bezKraju = { ...NABYWCA, rachunek: NABYWCA.rachunek!.slice(2) };
      expect(await wgraj(FORMATY[format]([bezKraju]))).toEqual({ nowe: 0, pominiete: 1 });
    });

    it('sama baza też zrównuje rachunek bez „PL”, ze spacjami i z ukośnikiem', async () => {
      const nrb = NABYWCA.rachunek!.slice(2);
      for (const rachunek of [nrb, `/PL${nrb}`, `${nrb.slice(0, 2)} ${nrb.slice(2)}`]) {
        await sprzataj();
        await dawnyWiersz(0, NABYWCA);
        const { data } = await owner.rpc('import_bank_operations', {
          p_file_format: 'mt940',
          p_operations: [{ key: dawnyKlucz(5), sender_key: dawnyKlucz(6), account: RACHUNEK, booking_date: DZIEN, amount: KWOTA, currency: 'PLN', counterparty_account: rachunek }],
        });
        expect(data, rachunek).toMatchObject({ status: 'imported', inserted: 0, duplicates: 1 });
      }
    });

    it('dwa dawne wpływy od różnych nadawców i CSV w odwrotnej kolejności: nic nowego', async () => {
      await dawnyWiersz(0, NABYWCA);
      await dawnyWiersz(1, DRUGI);
      expect(await wgraj(csv([DRUGI, NABYWCA]))).toEqual({ nowe: 0, pominiete: 2 });
    });

    it('dawny wpływ bez rachunku z MT940 i ten sam z CSV z adresem w nazwie: jeden wiersz', async () => {
      await dawnyWiersz(0, BEZ_RACHUNKU, 'mt940');
      expect(await wgraj(csv([{ ...BEZ_RACHUNKU, nazwa: 'WPŁATA W OKIENKU UL. KRÓTKA 1' }]))).toEqual({ nowe: 0, pominiete: 1 });
    });
  });

  describe('bez zmian', () => {
    it.each(['camt', 'mt940', 'csv'] as const)('%s: ten sam plik drugi raz i dwa identyczne przelewy jednego dnia', async (format) => {
      const plik = FORMATY[format]([NABYWCA, NABYWCA, BEZ_RACHUNKU]);
      expect(await wgraj(plik)).toEqual({ nowe: 3, pominiete: 0 });
      expect(await wgraj(plik)).toEqual({ nowe: 0, pominiete: 3 });
      // Dłuższy plik z trzecim takim samym przelewem: dochodzi tylko on.
      expect(await wgraj(FORMATY[format]([NABYWCA, NABYWCA, NABYWCA, BEZ_RACHUNKU]))).toEqual({ nowe: 1, pominiete: 3 });
    });

    it('wpływ bez rachunku nadawcy w dwóch formatach: jeden wiersz, także gdy bank inaczej zapisze nazwę', async () => {
      await wgraj(camt([BEZ_RACHUNKU]));
      expect(await wgraj(csv([{ ...BEZ_RACHUNKU, nazwa: 'WPŁATA W OKIENKU UL. KRÓTKA 1' }]))).toEqual({ nowe: 0, pominiete: 1 });
    });

    it('druga firma: ten sam wpływ wchodzi w obu, a wiersz jednej nie zabiera wpływu drugiej', async () => {
      const { data: cudzy } = await admin.from('payment_imports').insert({
        tenant_id: ORG_B, provider: 'bank_file', account_iban: RACHUNEK, account_currency: 'PLN', transaction_id: dawnyKlucz(0),
        transaction_date: DZIEN, booking_date: DZIEN, amount: KWOTA, currency: 'PLN', counterparty_name: NABYWCA.nazwa,
        counterparty_account: NABYWCA.rachunek, file_format: 'camt053', import_batch_id: crypto.randomUUID(), imported_by: ownerId,
      }).select('id').single();
      expect(cudzy).not.toBeNull();
      expect(await wgraj(camt([NABYWCA]))).toEqual({ nowe: 1, pominiete: 0 });
    });

    it('wpływ i przelew podatkowy w jednej paczce: podatek zostaje pod swoim kluczem, liczby osobno', async () => {
      await dawnyWiersz(0, NABYWCA);
      const podatek = { key: dawnyKlucz(7), account: RACHUNEK, booking_date: DZIEN, amount: '-100.00', currency: 'PLN', tax_kind: 'us', counterparty_account: `PL12101000712222${NIP}00` };
      const wplyw = { key: dawnyKlucz(0), sender_key: dawnyKlucz(8), account: RACHUNEK, booking_date: DZIEN, amount: KWOTA, currency: 'PLN', counterparty_account: NABYWCA.rachunek };
      const paczka = { p_file_format: 'camt053', p_operations: [podatek, wplyw] };
      expect((await owner.rpc('import_bank_operations', paczka)).data).toMatchObject({ status: 'imported', inserted: 1, duplicates: 1, tax_inserted: 1 });
      expect((await owner.rpc('import_bank_operations', paczka)).data).toMatchObject({ status: 'imported', inserted: 0, duplicates: 2, tax_inserted: 0 });
      const { data } = await admin.from('payment_imports').select('transaction_id').eq('tenant_id', ORG).lt('amount', 0);
      expect(data).toEqual([{ transaction_id: podatek.key }]);
    });

    it('zły klucz nadawcy: odmowa całej paczki bez zapisu', async () => {
      const { data } = await owner.rpc('import_bank_operations', {
        p_file_format: 'csv_pko_elixir',
        p_operations: [{ key: dawnyKlucz(0), sender_key: 'abc', account: RACHUNEK, booking_date: DZIEN, amount: KWOTA, currency: 'PLN' }],
      });
      expect(data).toMatchObject({ status: 'refused', code: 'invalid_operation', index: 0 });
      expect(await liczbaWierszy()).toBe(0);
    });
  });
});
