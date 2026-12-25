/**
 * Biuro demo na bazie testowej (Z-005): biuro, konto właściciela i 60 firm
 * klientów, dokumenty jednego miesiąca (Z-026), a do tego konto jednego klienta,
 * pytania, wpłaty i pliki JPK_V7M do kontroli (Z-038).
 *
 *   pnpm tsx scripts/demo/biuro-demo.ts                      zakłada biuro, dokumenty odtwarza od zera
 *   pnpm tsx scripts/demo/biuro-demo.ts --miesiac 2026-10    to samo dla innego miesiąca
 *   pnpm tsx scripts/demo/biuro-demo.ts --plik-jpk spolka.xml --plik-jpk-klient klient.xml
 *                                                            do tego pliki JPK_V7M spółki i działalności
 *   pnpm tsx scripts/demo/biuro-demo.ts --nazwa "Biuro ABC"  zmienia nazwę biura
 *   pnpm tsx scripts/demo/biuro-demo.ts --logo logo.png      zmienia logo biura
 *   pnpm tsx scripts/demo/biuro-demo.ts --reset              usuwa biuro demo i jego firmy
 *
 * Instrukcja: docs/runbooks/biuro-demo.md. Ponowne uruchomienie niczego nie
 * powiela: identyfikatory są stałe. Dokumenty i ustawienia firm (podatki,
 * KSeF, księgowość) wracają do stanu początkowego; samo `--nazwa` albo `--logo` ich nie rusza.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { SupabaseClient } from '@supabase/supabase-js';
import { config } from 'dotenv';
import { PgBoss } from 'pg-boss';

import type { BiuroRow } from '../../lib/biuro/db-types';
import { prepareLogoUpload, type PreparedLogo } from '../../lib/pdf/logo-obraz';
import { getR2Client, getR2Config } from '../../lib/storage/r2-client';
import { uploadRequestOptions } from '../../lib/storage/s3-timeouts';
import { createScriptAdminClient } from '../_supabase';

import { BIURO_ID, BIURO_NAZWA, FIRMY_DEMO, KLIENT_EMAIL, KLIENT_ID, KONTO_EMAIL, KONTO_ID, NR_KLIENTA, POWIAZANIE_O, PROFIL_OD } from './biuro-demo-dane';
import { miesiacDemo, sprawdz, srodowiskoDemo, zapiszDokumenty } from './biuro-demo-dokumenty';
import { przygotujPlikiJpk } from './biuro-demo-jpk';
import { odmowNaProdukcji } from './straznik-produkcji';

function wymagana(nazwa: string): string {
  const wartosc = process.env[nazwa]?.trim();
  if (!wartosc) throw new Error(`Brakuje zmiennej ${nazwa} (docs/runbooks/biuro-demo.md).`);
  return wartosc;
}

async function wierszBiura(admin: SupabaseClient): Promise<BiuroRow | null> {
  const { data, error } = await admin.from('biura').select('*').eq('id', BIURO_ID).maybeSingle();
  sprawdz('Odczyt biura', error);
  return data as BiuroRow | null;
}

const KONTA = [
  { id: KONTO_ID, email: KONTO_EMAIL, nazwa: 'Konto Demo', haslo: 'BIURO_DEMO_HASLO' },
  { id: KLIENT_ID, email: KLIENT_EMAIL, nazwa: 'Klient Demo', haslo: 'BIURO_DEMO_HASLO_KLIENTA' },
] as const;

type Konto = Omit<(typeof KONTA)[number], 'haslo'> & { password: string };

/** Hasła obu kont, zanim cokolwiek powstanie: bez drugiego zostałoby biuro bez konta klienta. */
const kontaZHaslami = (): Konto[] => KONTA.map(({ haslo, ...konto }) => ({ ...konto, password: wymagana(haslo) }));

async function zalozKonto(admin: SupabaseClient, { id, email, nazwa, password }: Konto): Promise<void> {
  const { data, error } = await admin.auth.admin.getUserById(id);
  if (data.user) return;
  if (error && error.status !== 404) throw new Error(`Odczyt konta ${email}: ${error.message}`);
  const wynik = await admin.auth.admin.createUser({ id, email, password, email_confirm: true, user_metadata: { full_name: nazwa } });
  sprawdz(`Założenie konta ${email}`, wynik.error);
}

/** Dokłada brakujące wiersze; istniejących nie rusza. */
async function uzupelnij(admin: SupabaseClient, tabela: string, wiersze: Record<string, unknown>[], klucz: string): Promise<void> {
  const { error } = await admin.from(tabela).upsert(wiersze, { onConflict: klucz, ignoreDuplicates: true });
  sprawdz(`Zapis do ${tabela}`, error);
}

/** Te same granice co `biura_nazwa_check` (00243), ale przed pierwszym zapisem i po polsku. */
function poprawnaNazwa(tekst: string): string {
  const nazwa = tekst.trim();
  if (nazwa.length < 2 || nazwa.length > 120 || /\p{Cc}/u.test(nazwa) || !/[\p{L}\p{N}]/u.test(nazwa)) {
    throw new Error('Nazwa biura musi mieć od 2 do 120 znaków i co najmniej jedną literę albo cyfrę.');
  }
  return nazwa;
}

export async function zalozBiuroDemo(admin: SupabaseClient, opcje: { nazwa?: string } = {}): Promise<BiuroRow> {
  const nazwa = opcje.nazwa === undefined ? undefined : poprawnaNazwa(opcje.nazwa);
  const konta = kontaZHaslami();
  const zastane = await wierszBiura(admin);
  if (zastane && !zastane.demo) throw new Error('Biuro o identyfikatorze biura demo nie ma znacznika demo. Niczego nie zmieniam.');

  for (const konto of konta) await zalozKonto(admin, konto);
  if (zastane && nazwa) {
    const { error } = await admin.from('biura').update({ nazwa }).eq('id', BIURO_ID).eq('demo', true);
    sprawdz('Zmiana nazwy biura', error);
  }
  await uzupelnij(admin, 'biura', [{ id: BIURO_ID, nazwa: nazwa ?? BIURO_NAZWA, demo: true }], 'id');
  await uzupelnij(admin, 'biuro_pracownicy', [{ biuro_id: BIURO_ID, user_id: KONTO_ID, rola: 'wlasciciel' }], 'user_id,biuro_id');
  await uzupelnij(admin, 'tenants', FIRMY_DEMO.map((f) => ({ id: f.id, nip: f.nip, name: f.nazwa })), 'id');
  await uzupelnij(
    admin,
    'tax_profiles',
    FIRMY_DEMO.filter((f) => f.forma).map((f) => ({
      tenant_id: f.id, valid_from: PROFIL_OD, forma: f.forma, stawka_domyslna: f.stawka, zus_etap: 'pelny', zus_inne_osoby: 'nie', zus_wyzsza_podstawa: 'nie',
    })),
    'tenant_id,valid_from',
  );
  // Odebrany na pokazie dostęp zostawia wiersz ze statusem `revoked` (00103), więc role i statusy wracają, a nie tylko brakujące wiersze.
  const dostep = await admin.from('memberships').upsert(
    [
      ...FIRMY_DEMO.map((f) => ({ organization_id: f.id, user_id: KONTO_ID, role: 'accountant', status: 'active' })),
      { organization_id: FIRMY_DEMO[NR_KLIENTA]!.id, user_id: KLIENT_ID, role: 'owner', status: 'active' },
    ],
    { onConflict: 'organization_id,user_id' },
  );
  sprawdz('Zapis do memberships', dostep.error);
  await uzupelnij(admin, 'biuro_klienci', FIRMY_DEMO.map((f) => ({ biuro_id: BIURO_ID, tenant_id: f.id, rodzaj: f.rodzaj })), 'tenant_id');
  // Osobno, bo firmy z biura założonego przed Z-121 mają dzień pierwszego uruchomienia.
  const powiazanie = await admin.from('biuro_klienci').update({ created_at: POWIAZANIE_O }).eq('biuro_id', BIURO_ID).in('tenant_id', FIRMY_DEMO.map((f) => f.id));
  sprawdz('Zapis dnia powiązania firm', powiazanie.error);

  const biuro = await wierszBiura(admin);
  if (!biuro) throw new Error('Biuro demo zniknęło w trakcie pracy skryptu.');
  return biuro;
}

function wczytajLogo(plik: string): PreparedLogo {
  const wynik = prepareLogoUpload(readFileSync(plik));
  if (!wynik.ok) throw new Error(`Logo: ${wynik.error}`);
  return wynik.logo;
}

/** Nazwa z treści pliku, więc to samo logo wgrane drugi raz trafia pod ten sam klucz. */
export function kluczLogo(logo: Pick<PreparedLogo, 'data' | 'format'>): string {
  const h = createHash('sha256').update(logo.data).digest('hex');
  const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  return `biura/${BIURO_ID}/logo/${uuid}.${logo.format === 'png' ? 'png' : 'jpg'}`;
}

async function usunPlikLogo(klucz: string): Promise<void> {
  await getR2Client().send(new DeleteObjectCommand({ Bucket: getR2Config().bucketName, Key: klucz }));
}

/** Najpierw plik, potem wskaźnik w bazie, na końcu stary plik: przerwanie nie zostawia biura bez logo. */
async function zmienLogo(admin: SupabaseClient, logo: PreparedLogo, stare: string | null): Promise<void> {
  const klucz = kluczLogo(logo);
  await getR2Client().send(
    new PutObjectCommand({
      Bucket: getR2Config().bucketName,
      Key: klucz,
      Body: logo.data,
      ContentType: logo.format === 'png' ? 'image/png' : 'image/jpeg',
      CacheControl: 'private, no-store',
    }),
    uploadRequestOptions(logo.data.length),
  );
  const { error } = await admin.from('biura').update({ logo_storage_key: klucz }).eq('id', BIURO_ID).eq('demo', true);
  sprawdz('Zmiana logo biura', error);
  if (stare && stare !== klucz) await usunPlikLogo(stare);
}

interface Sql {
  executeSql(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}
interface PulaSql extends Sql {
  open(): Promise<void>;
  close(): Promise<void>;
  withTransaction<T>(praca: (tx: Sql) => Promise<T>): Promise<T>;
}

/**
 * Usuwa biuro demo, jego firmy i oba konta w jednej transakcji: albo wszystko, albo nic.
 *
 * Połączenie Postgres, a nie klient Supabase: po pierwszym logowaniu firmy demo
 * mają wpisy w `audit_logs`, a te wolno usunąć tylko z flagą ustawioną
 * w transakcji (00052). Pulę daje pg-boss, bo osobnego sterownika repo nie ma;
 * kolejki nie startujemy.
 */
export async function usunBiuroDemo(
  databaseUrl: string,
  opcje: { takzeDopisane?: boolean } = {},
): Promise<{ firmy: number; logo: string | null }> {
  const pula = new PgBoss({ connectionString: databaseUrl }).getDb() as unknown as PulaSql;
  // Rzutowanie wyłącza kontrolę typów, więc zmiana w pg-boss ma się zatrzymać tutaj, a nie w połowie resetu.
  for (const metoda of ['open', 'close', 'withTransaction'] as const) {
    if (typeof pula[metoda] !== 'function') throw new Error(`pg-boss nie ma już metody ${metoda}. Reset wymaga poprawki skryptu.`);
  }
  await pula.open();
  try {
    return await pula.withTransaction(async (tx) => {
      const { rows: [biuro] } = await tx.executeSql('SELECT demo, logo_storage_key FROM public.biura WHERE id = $1 FOR UPDATE', [BIURO_ID]);
      if (biuro && biuro.demo !== true) throw new Error('Biuro o identyfikatorze biura demo nie ma znacznika demo. Niczego nie usuwam.');

      const { rows: klienci } = await tx.executeSql('SELECT tenant_id FROM public.biuro_klienci WHERE biuro_id = $1', [BIURO_ID]);
      const wlasne = FIRMY_DEMO.map((f) => f.id);
      const { rows: dopisane } = await tx.executeSql(
        'SELECT t.name FROM public.biuro_klienci AS k JOIN public.tenants AS t ON t.id = k.tenant_id WHERE k.biuro_id = $1 AND NOT (t.id = ANY($2::uuid[])) ORDER BY t.name',
        [BIURO_ID, wlasne],
      );
      if (dopisane.length > 0 && !opcje.takzeDopisane) {
        throw new Error(`W biurze demo są firmy spoza skryptu: ${dopisane.map((d) => String(d.name)).join(', ')}. Niczego nie usuwam. Żeby usunąć także je, dodaj --takze-dopisane.`);
      }
      // Własne identyfikatory także bez wpisu w biuro_klienci: tak wygląda przerwane zakładanie.
      const firmy = [...new Set([...klienci.map((k) => String(k.tenant_id)), ...wlasne])];

      // Ten sam warunek co strażnik faktur (00224): takiej faktury nie usunie żadna rola, więc lepiej powiedzieć której.
      const { rows: [faktura] } = await tx.executeSql(
        `SELECT t.name AS firma, coalesce(i.internal_number, 'bez numeru') AS numer
           FROM public.invoices AS i JOIN public.tenants AS t ON t.id = i.tenant_id
          WHERE i.tenant_id = ANY($1::uuid[])
            AND (i.ksef_status IN ('queued', 'offline_queued', 'sending')
                 OR i.submitted_to_ksef_at IS NOT NULL OR i.offline_idempotency_key IS NOT NULL)
          ORDER BY t.name, i.internal_number LIMIT 1`,
        [firmy],
      );
      if (faktura) {
        throw new Error(`Firma „${String(faktura.firma)}” ma fakturę ${String(faktura.numer)} wysłaną albo czekającą na wysyłkę do KSeF. Baza nie pozwala jej usunąć, więc niczego nie usuwam (docs/runbooks/biuro-demo.md).`);
      }

      const konta = KONTA.map((k) => k.id);
      await tx.executeSql("SELECT set_config('app.allow_audit_purge', 'true', true)");
      await tx.executeSql('DELETE FROM public.support_conversations WHERE user_id = ANY($1::uuid[]) OR tenant_id = ANY($2::uuid[])', [konta, firmy]);
      await tx.executeSql('DELETE FROM public.audit_logs WHERE user_id = ANY($1::uuid[])', [konta]);
      await tx.executeSql('DELETE FROM public.biura WHERE id = $1', [BIURO_ID]);
      const { rows: usuniete } = await tx.executeSql('DELETE FROM public.tenants WHERE id = ANY($1::uuid[]) RETURNING id', [firmy]);
      for (const { id, email } of KONTA) {
        const { rows: [blokady] } = await tx.executeSql('SELECT to_jsonb(public.gdpr_user_deletion_blockers($1)) AS lista', [id]);
        const lista = blokady?.lista;
        if (Array.isArray(lista) && lista.length > 0) {
          throw new Error(`Konto ${email} ma dane poza firmami biura demo (${lista.join(', ')}). Niczego nie usuwam (docs/runbooks/biuro-demo.md).`);
        }
      }
      await tx.executeSql('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [konta]);
      return { firmy: usuniete.length, logo: (biuro?.logo_storage_key as string | null | undefined) ?? null };
    });
  } finally {
    await pula.close();
  }
}

const UZYCIE = 'Użycie: pnpm tsx scripts/demo/biuro-demo.ts [--miesiac RRRR-MM] [--nazwa "Nazwa"] [--logo plik.png] [--plik-jpk spolka.xml] [--plik-jpk-klient klient.xml] | --reset [--takze-dopisane]';

export async function uruchom(argumenty: string[]): Promise<string> {
  const { values: opcje } = parseArgs({
    args: argumenty,
    options: {
      reset: { type: 'boolean' }, 'takze-dopisane': { type: 'boolean' }, nazwa: { type: 'string' }, logo: { type: 'string' },
      miesiac: { type: 'string' }, 'plik-jpk': { type: 'string' }, 'plik-jpk-klient': { type: 'string' },
    },
  });
  if (opcje['takze-dopisane'] && !opcje.reset) throw new Error(UZYCIE);
  const jpk = { spolka: opcje['plik-jpk'], klient: opcje['plik-jpk-klient'] };
  const zPlikiem = jpk.spolka !== undefined || jpk.klient !== undefined;
  if (opcje.reset && (opcje.nazwa !== undefined || opcje.logo !== undefined || opcje.miesiac !== undefined || zPlikiem)) throw new Error(UZYCIE);

  // Każdy ustawiony adres, także ten, którego to wywołanie nie użyje: mieszana konfiguracja to pomyłka.
  const adresy: Record<string, string> = {};
  for (const nazwa of ['NEXT_PUBLIC_SUPABASE_URL', 'DATABASE_URL', 'R2_ENDPOINT']) {
    const wartosc = process.env[nazwa]?.trim();
    if (wartosc) adresy[nazwa] = wartosc;
  }
  await odmowNaProdukcji(adresy, process.env);
  /** Bez R2_ENDPOINT adres magazynu powstaje z identyfikatora konta, więc sprawdzamy ten gotowy. Async, żeby brak R2_* był odrzuceniem, a nie wyjątkiem poza `.catch`. */
  const sprawdzMagazyn = async () => odmowNaProdukcji({ 'Adres magazynu plików': getR2Config().endpoint }, process.env);

  if (opcje.reset) {
    const { firmy, logo } = await usunBiuroDemo(adresy.DATABASE_URL ?? wymagana('DATABASE_URL'), { takzeDopisane: opcje['takze-dopisane'] });
    if (logo) {
      await sprawdzMagazyn().then(() => usunPlikLogo(logo)).catch((e: unknown) => {
        console.error(`Dane usunięte, ale plik logo został w magazynie (${logo}): ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    return `Usunięte: biuro demo, oba konta i firmy (${firmy}).`;
  }

  // Brak hasła, zły miesiąc, środowisko albo plik zatrzymuje skrypt przed pierwszym zapisem.
  kontaZHaslami();
  // Plik JPK zgadza się tylko z zestawem, który właśnie wpisujemy, więc nie powstaje bez dokumentów.
  const zDokumentami = zPlikiem || opcje.miesiac !== undefined || (opcje.nazwa === undefined && opcje.logo === undefined);
  const dokumenty = zDokumentami ? { miesiac: miesiacDemo(opcje.miesiac), srodowisko: srodowiskoDemo() } : null;
  const logo = opcje.logo === undefined ? null : wczytajLogo(opcje.logo);
  if (logo) await sprawdzMagazyn();
  const zapiszJpk = dokumenty ? await przygotujPlikiJpk(jpk, dokumenty.miesiac, dokumenty.srodowisko) : null;
  // Ten sam adres, który sprawdził strażnik.
  const admin = createScriptAdminClient(adresy.NEXT_PUBLIC_SUPABASE_URL ?? wymagana('NEXT_PUBLIC_SUPABASE_URL'));
  const biuro = await zalozBiuroDemo(admin, { nazwa: opcje.nazwa });
  if (logo) await zmienLogo(admin, logo, biuro.logo_storage_key);
  const gotowe = `Gotowe: „${biuro.nazwa}”, ${FIRMY_DEMO.length} firm, konto biura ${KONTO_EMAIL}, konto klienta ${KLIENT_EMAIL} („${FIRMY_DEMO[NR_KLIENTA]!.nazwa}”).`;
  if (!dokumenty) return `${gotowe} Dokumentów nie zmieniałem.`;
  const ile = await zapiszDokumenty(admin, dokumenty.miesiac, dokumenty.srodowisko);
  // Dopiero teraz, bo po odmowie z bazy plik nie zgadzałby się z jej dokumentami.
  const pliki = zapiszJpk?.() ?? [];
  return `${gotowe} Miesiąc ${dokumenty.miesiac}: faktury ${ile.faktury}, koszty ${ile.koszty}, pytania ${ile.pytania}.${pliki.length > 0 ? ` Pliki JPK_V7M: ${pliki.join(', ')}.` : ''}`;
}

if (require.main === module) {
  config({ path: '.env.local', quiet: true });
  // Pytania sprawdzają wyłącznik agenta przez pamięć podręczną. Skrypt ma się łączyć tylko z bazą, a Redis z pliku może być cudzy.
  delete process.env.UPSTASH_REDIS_REST_URL;
  uruchom(process.argv.slice(2)).then(
    (wynik) => console.log(wynik),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
    },
  );
}
