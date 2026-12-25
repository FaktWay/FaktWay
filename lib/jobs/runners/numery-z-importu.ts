import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { AuditAction } from '@/lib/audit/log';
import { logAuditSystem } from '@/lib/audit/log-system';
import { NUMER_ROZKODOWANY, numerZOryginalu } from '@/lib/import/numer-z-importu';
import type { JobContext } from '@/lib/jobs/registry';
import { createAdminClient } from '@/lib/supabase/admin';
import { dekodujOdwolaniaXml } from '@/lib/xml/odwolania-znakow';

/**
 * Cron `cron.import-number-repair` (raz na dobę, Z-108): numer faktury z importu sprzed Z-013, zapisany w bazie
 * z odwołaniem do znaku („FV&#47;1/2026”), staje się zwykłym numerem („FV/1/2026”).
 *
 * Zadanie bierze tylko faktury ze śladem importu z XML (`ZRODLA_XML`) bez znacznika `numerRozkodowany`, który zapisuje
 * każdy import od Z-108. Sam brak znacznika nie dowodzi, że zapis jest dawny, bo „&#47;” bywa prawdziwą częścią numeru:
 * - faktura z KSeF: rozkodowany numer musi być równy numerowi, który podaje KSeF;
 * - faktura z pliku: musiała powstać, zanim parser zaczął rozkodowywać numery (`PARSER_ROZKODOWUJE_OD`).
 * Bez tego dowodu numer zostaje, z wpisem dla operatora.
 *
 * Jeden UPDATE zmienia numer i zostawia w `fa3_data.import.dawnyNumer` dawny zapis z chwilą zmiany, a potem powstaje
 * wpis w audycie. UPDATE przechodzi tylko, gdy od odczytu nikt faktury nie zmienił (`updated_at` ustawia wyzwalacz bazy).
 * Każdy przebieg sprawdza jeszcze raz zmiany z ostatnich dni: dopisuje audyt po przerwanym przebiegu i zgłasza operatorowi
 * korektę z dawnym numerem, zapisaną w tej samej chwili. Numeru nie cofa: w KSeF faktura ma poprawny.
 */

const STRONA = 100;
/** Resztę bierze następny przebieg: poprawione faktury wypadają z zapytania. */
const BUDZET_MS = 10 * 60 * 1000;
/**
 * Zapis korekty porównuje numer faktury pierwotnej z bazą (`normalizePayload` w `issue-correction.ts`), więc po zmianie
 * odmawia dawnego numeru, także z kopii roboczej formularza. Zostają sekundy między tym porównaniem a zapisem
 * i audyt po przerwaniu: 14 dni to zapas na nieudane noce.
 */
const PONOWNE_SPRAWDZENIE_MS = 14 * 24 * 60 * 60 * 1000;

/** Importy z XML. Numer z każdego innego źródła (CSV i przyszłe) jest taki jak w pliku i ten sam plik poda go drugi raz. */
const ZRODLA_XML: readonly unknown[] = ['ksef_history', 'jpk_fa'];
/** Z-013 weszło wtedy na `main` (#1189), więc żadna wcześniejsza wersja, także na produkcji, nie rozkodowywała numerów. */
const PARSER_ROZKODOWUJE_OD = Date.parse('2026-12-22T22:53:22Z');

const POPRAWIONO: AuditAction = 'invoice.import_number_corrected';
const ZOSTAWIONO: AuditAction = 'invoice.import_number_left';

type Powod = 'number_taken' | 'unsent_correction' | 'correction_old_number' | 'original_unknown' | 'original_differs' | 'import_date';
type Wynik = 'poprawiona' | 'zostawiona' | 'bez_zmian';
type Klucz = { id: string; tenant_id: string };
type Obiekt = Record<string, unknown>;

interface Faktura extends Klucz {
  direction: string;
  internal_number: string | null;
  seller_nip: string | null;
  issue_date: string;
  origin: string | null;
  ksef_status: string | null;
  ksef_number: string | null;
  ksef_environment: string | null;
  submitted_to_ksef_at: string | null;
  offline_idempotency_key: string | null;
  updated_at: string;
  fa3_data: unknown;
}

const KOLUMNY =
  'id, tenant_id, direction, internal_number, seller_nip, issue_date, origin, ksef_status, ksef_number, ksef_environment, submitted_to_ksef_at, offline_idempotency_key, updated_at, fa3_data';

const obiekt = (v: unknown): Obiekt | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obiekt) : null);
const sladImportu = (f: Faktura) => obiekt(obiekt(f.fa3_data)?.import);
/** `fa3_data` faktury z innym śladem importu, reszta bez zmian. */
const zeSladem = (f: Faktura, slad: Obiekt) => ({ ...obiekt(f.fa3_data), import: slad });

function blad(co: string, error: { message: string } | null): never {
  throw new Error(`Numery z importu: ${co}: ${error?.message ?? 'brak danych'}`);
}

/** Rozkodowany numer faktury z importu XML bez znacznika albo `null`, gdy tej faktury zadanie nie dotyczy. */
function rozkodowanyNumer(f: Faktura): string | null {
  const slad = sladImportu(f);
  // Lista źródeł pomija też oryginał po decyzji o duplikacie 440: jego numer ma być równy numerowi dokumentu z FaktWay.
  if (!slad || !ZRODLA_XML.includes(slad.source) || slad[NUMER_ROZKODOWANY] === true || !f.internal_number?.includes('&#')) return null;
  // Import zapisuje szkic albo fakturę przyjętą; każdy inny stan daje dopiero wysyłka z FaktWay.
  if (f.ksef_status !== 'draft' && f.ksef_status !== 'accepted') return null;
  if (f.submitted_to_ksef_at || f.offline_idempotency_key) return null;
  const numer = dekodujOdwolaniaXml(f.internal_number).trim();
  return numer && numer !== f.internal_number ? numer : null;
}

/** Numer, który podaje KSeF: z oryginału zapisanego przy uzupełnieniu albo z listy faktur w historii KSeF. */
async function numerWKsef(client: SupabaseClient, f: Faktura): Promise<string | null> {
  const zapisany = f.origin === 'ksef_import' ? numerZOryginalu(f.fa3_data) : null;
  if (zapisany || !f.ksef_number || !f.ksef_environment) return zapisany;
  // Najwyżej jeden wiersz: `ksef_history_items_identity` (00155) to UNIQUE na tych czterech kolumnach.
  const { data, error } = await client
    .from('ksef_history_items').select('invoice_number')
    .eq('tenant_id', f.tenant_id).eq('environment', f.ksef_environment).eq('direction', f.direction).eq('ksef_number', f.ksef_number)
    .maybeSingle();
  if (error) blad('odczyt historii KSeF', error);
  return (data?.invoice_number as string | undefined)?.trim() || null;
}

async function odczytaj(client: SupabaseClient, { id, tenant_id }: Klucz): Promise<Faktura | null> {
  const { data, error } = await client.from('invoices').select(KOLUMNY).eq('id', id).eq('tenant_id', tenant_id).maybeSingle();
  if (error) blad('odczyt faktury', error);
  return data as Faktura | null;
}

/** `false`: ktoś zmienił fakturę po odczycie, więc weźmie ją następny przebieg. */
async function zapisz(client: SupabaseClient, f: Faktura, zmiana: Obiekt): Promise<boolean | 'zajety'> {
  const { data, error } = await client
    .from('invoices').update(zmiana)
    .eq('id', f.id).eq('tenant_id', f.tenant_id).eq('updated_at', f.updated_at)
    .select('id');
  // Unikalny numer sprzedaży w firmie (00120): inna faktura zajęła go po naszym sprawdzeniu.
  if (error?.code === '23505') return 'zajety';
  if (error || !data) blad('zapis faktury', error);
  return data.length === 1;
}

/** Próba wysyłki tej faktury z FaktWay, także nieudana. */
async function wysylanaStad(client: SupabaseClient, f: Klucz): Promise<boolean> {
  const { data, error } = await client.from('ksef_submissions').select('id').eq('tenant_id', f.tenant_id).eq('invoice_id', f.id).limit(1);
  if (error || !data) blad('odczyt prób wysyłki', error);
  return data.length > 0;
}

/**
 * Korekta, która może jeszcze pójść do KSeF (odrzuconą da się przywrócić do szkicu). Ma w sobie numer faktury
 * pierwotnej, a wysyłka porównuje go z bazą (`assertSubmitReferences`), więc po zmianie numeru by nie wyszła.
 * Z `zNumerem` tylko korekta, która ma w sobie ten numer.
 */
async function niewyslanaKorekta(client: SupabaseClient, f: Klucz, zNumerem?: string): Promise<string | null> {
  let zapytanie = client
    .from('invoices').select('id')
    .eq('tenant_id', f.tenant_id).eq('parent_invoice_id', f.id).eq('invoice_kind', 'correction')
    .or('ksef_status.is.null,ksef_status.neq.accepted');
  if (zNumerem !== undefined) zapytanie = zapytanie.eq('special_data->correctionData->>parentInvoiceNumber', zNumerem);
  const { data, error } = await zapytanie.limit(1);
  if (error || !data) blad('odczyt korekt', error);
  return (data[0]?.id as string | undefined) ?? null;
}

/** Inna faktura firmy z tym numerem; przy zakupie tego samego sprzedawcy i dnia, jak w imporcie (`numberKey`). */
async function zajetyPrzez(client: SupabaseClient, f: Faktura, numer: string): Promise<string | null> {
  let zapytanie = client
    .from('invoices').select('id')
    .eq('tenant_id', f.tenant_id).eq('direction', f.direction).eq('internal_number', numer).neq('id', f.id);
  if (f.direction !== 'outgoing') {
    zapytanie = zapytanie.eq('issue_date', f.issue_date);
    zapytanie = f.seller_nip === null ? zapytanie.is('seller_nip', null) : zapytanie.eq('seller_nip', f.seller_nip);
  }
  const { data, error } = await zapytanie.limit(1);
  if (error || !data) blad('odczyt numeru', error);
  return (data[0]?.id as string | undefined) ?? null;
}

/** Wpis w audycie, chyba że faktura ma już taki z polami `klucz`. `false`: wpis już był. */
async function wpisz(client: SupabaseClient, f: Klucz, action: AuditAction, metadata: Record<string, string | null>, klucz = metadata): Promise<boolean> {
  const { data, error } = await client
    .from('audit_logs').select('id')
    .eq('tenant_id', f.tenant_id).eq('entity_type', 'invoice').eq('entity_id', f.id).eq('action', action).contains('metadata', klucz)
    .limit(1);
  if (error || !data) blad('odczyt audytu', error);
  if (data.length > 0) return false;
  await logAuditSystem({ tenantId: f.tenant_id, action, entityType: 'invoice', entityId: f.id, metadata }, { throwOnError: true });
  return true;
}

async function zostaw(client: SupabaseClient, f: Klucz, reason: Powod, stary: string, nowy: string, other: string | null): Promise<Wynik> {
  await wpisz(client, f, ZOSTAWIONO, { reason, old_number: stary, correct_number: nowy, other_invoice_id: other });
  return 'zostawiona';
}

/** Po zmianie numeru: ślad w audycie i korekta zapisana w trakcie. Od świeżego odczytu, bo wołają to też następne przebiegi. */
async function sprawdzZmiane(client: SupabaseClient, klucz: Klucz): Promise<Wynik> {
  const f = await odczytaj(client, klucz);
  const dawny = obiekt(f && sladImportu(f)?.dawnyNumer);
  if (!f?.internal_number || typeof dawny?.numer !== 'string' || typeof dawny.od !== 'string') return 'bez_zmian';
  const zmiana = { old_number: dawny.numer, new_number: f.internal_number, changed_at: dawny.od };
  const nowyWpis = await wpisz(client, f, POPRAWIONO, zmiana, { changed_at: dawny.od });
  // Takiej korekty wysyłka nie przyjmie (`assertSubmitReferences`): trzeba ją usunąć i wystawić od nowa.
  const korekta = await niewyslanaKorekta(client, f, dawny.numer);
  if (korekta) await zostaw(client, f, 'correction_old_number', dawny.numer, f.internal_number, korekta);
  return nowyWpis ? 'poprawiona' : 'bez_zmian';
}

async function popraw(client: SupabaseClient, klucz: Klucz): Promise<Wynik> {
  const f = await odczytaj(client, klucz);
  const stary = f?.internal_number;
  const nowy = f && rozkodowanyNumer(f);
  if (!f || !stary || !nowy || (await wysylanaStad(client, f))) return 'bez_zmian';

  const slad = sladImportu(f);
  if (slad?.source === 'jpk_fa' && !f.ksef_number) {
    // Nieczytelna data daje NaN, więc też nie jest dowodem.
    if (!(Date.parse(String(slad.importedAt)) < PARSER_ROZKODOWUJE_OD)) return zostaw(client, f, 'import_date', stary, nowy, null);
  } else {
    const oryginal = await numerWKsef(client, f);
    // KSeF ma „&#47;” w samym numerze: zapis w bazie jest poprawny i nie ma czego zgłaszać.
    if (oryginal === stary) return 'bez_zmian';
    if (oryginal !== nowy) return zostaw(client, f, oryginal ? 'original_differs' : 'original_unknown', stary, oryginal ?? nowy, null);
  }

  const korekta = await niewyslanaKorekta(client, f);
  if (korekta) return zostaw(client, f, 'unsent_correction', stary, nowy, korekta);
  const inna = await zajetyPrzez(client, f, nowy);
  if (inna) return zostaw(client, f, 'number_taken', stary, nowy, inna);

  const zapisane = await zapisz(client, f, {
    internal_number: nowy,
    fa3_data: zeSladem(f, { ...slad, [NUMER_ROZKODOWANY]: true, dawnyNumer: { numer: stary, od: new Date().toISOString() } }),
  });
  if (zapisane === 'zajety') return zostaw(client, f, 'number_taken', stary, nowy, await zajetyPrzez(client, f, nowy));
  return zapisane ? sprawdzZmiane(client, f) : 'bez_zmian';
}

/** Strona faktur o `id` większym niż `po`: ze zmianą od `zmianyOd` albo z odwołaniem do znaku w numerze. */
async function strona(client: SupabaseClient, zmianyOd: string | null, po: string | null): Promise<Klucz[]> {
  let zapytanie = client.from('invoices').select('id, tenant_id').in('origin', ['ksef_import', 'file_import', 'app']);
  zapytanie = zmianyOd
    // `updated_at` najpierw: baza nie czyta wtedy `fa3_data` starszych faktur.
    ? zapytanie.gte('updated_at', zmianyOd).gte('fa3_data->import->dawnyNumer->>od', zmianyOd)
    : zapytanie.like('internal_number', '%&#%').is(`fa3_data->import->>${NUMER_ROZKODOWANY}`, null);
  if (po) zapytanie = zapytanie.gt('id', po);
  const { data, error } = await zapytanie.order('id', { ascending: true }).limit(STRONA);
  if (error || !data) blad('odczyt listy faktur', error);
  return data as Klucz[];
}

export async function poprawNumeryZImportu(client: SupabaseClient, budzetMs = BUDZET_MS) {
  const koniec = Date.now() + budzetMs;
  const wynik: Record<Wynik, number> = { poprawiona: 0, zostawiona: 0, bez_zmian: 0 };
  const bledy: Array<{ invoiceId: string; blad: unknown }> = [];
  for (const zmianyOd of [new Date(Date.now() - PONOWNE_SPRAWDZENIE_MS).toISOString(), null]) {
    let po: string | null = null;
    for (;;) {
      const klucze = await strona(client, zmianyOd, po);
      if (klucze.length === 0) break;
      for (const klucz of klucze) {
        if (Date.now() >= koniec) return { ...wynik, bledy };
        try {
          wynik[await (zmianyOd ? sprawdzZmiane : popraw)(client, klucz)] += 1;
        } catch (e) {
          bledy.push({ invoiceId: klucz.id, blad: e });
        }
      }
      po = klucze[klucze.length - 1]!.id;
    }
  }
  return { ...wynik, bledy };
}

/**
 * Runner joba (worker pg-boss).
 * Rejestracja: lib/jobs/handlers/package-a.ts (kolejka cron.import-number-repair).
 */
export async function runNumeryZImportu({ step, logger }: JobContext) {
  // `step.run` w workerze nie pamięta wyniku (`step-shim.ts`): ponowienie robi cały przebieg od nowa.
  const { bledy, ...wynik } = await step.run('numery-z-importu', () =>
    poprawNumeryZImportu(createAdminClient() as unknown as SupabaseClient),
  );
  logger.info('Numery faktur z importu', { ...wynik, bledy: bledy.length });
  if (bledy.length > 0) {
    // Pozostałe faktury są już zrobione; ponowienie i następna noc wezmą tylko te z błędem.
    Sentry.captureException(bledy[0]!.blad, {
      tags: { job: 'import-number-repair' },
      extra: { failed: bledy.length, invoiceIds: bledy.slice(0, 20).map((b) => b.invoiceId) },
    });
    throw new Error(`Numery z importu: ${bledy.length} faktur z błędem`);
  }
  return wynik;
}
