import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { AuditAction } from '@/lib/audit/log';
import { logAuditSystem } from '@/lib/audit/log-system';
import { dawnyNumerZImportu, NUMER_ROZKODOWANY, numerZOryginalu } from '@/lib/import/numer-z-importu';
import type { JobContext } from '@/lib/jobs/registry';
import { ORIGINAL_IMPORT_SOURCE } from '@/lib/ksef/duplicate-check';
import { createAdminClient } from '@/lib/supabase/admin';

/**
 * Cron `cron.import-number-repair` (raz na dobę, Z-108): numer faktury z importu sprzed Z-013, zapisany w bazie
 * z odwołaniem do znaku („FV&#47;1/2026”), staje się zwykłym numerem („FV/1/2026”).
 *
 * Dawna jest faktura ze śladem importu (`fa3_data.import`) bez znacznika `numerRozkodowany`. Każdy import od Z-108
 * zapisuje znacznik, bo parser sam rozkodowuje numer, więc „&#47;” w takiej fakturze to prawdziwa część numeru.
 * Bez śladu importu (numer wpisany w FaktWay, szkic zapisany potem w formularzu) numeru nie zmieniamy.
 *
 * Każda faktura idzie w dwóch krokach i oba da się powtórzyć:
 *  1. jeden UPDATE zmienia numer i zostawia w `fa3_data.import.dawnyNumer` dawny zapis z `audyt: false`;
 *  2. wpis w audycie, a po nim `audyt: true`.
 * Przebieg zaczyna od faktur przerwanych między krokami, więc żadna zmiana nie zostaje bez śladu i nie ma dwóch wpisów.
 * Oba zapisy przechodzą tylko, gdy od odczytu nikt faktury nie zmienił (`updated_at` ustawia wyzwalacz bazy).
 */

const STRONA = 100;
/** Resztę bierze następny przebieg: poprawione faktury wypadają z zapytania. */
const BUDZET_MS = 10 * 60 * 1000;

const POPRAWIONO: AuditAction = 'invoice.import_number_corrected';
const ZOSTAWIONO: AuditAction = 'invoice.import_number_left';

type Powod = 'number_taken' | 'unsent_correction';
type Wynik = 'poprawiona' | 'zostawiona' | 'bez_zmian';
type Klucz = { id: string; tenant_id: string };
type Obiekt = Record<string, unknown>;

interface Faktura extends Klucz {
  direction: string;
  internal_number: string | null;
  seller_nip: string | null;
  issue_date: string;
  origin: string | null;
  notes: string | null;
  ksef_status: string | null;
  submitted_to_ksef_at: string | null;
  offline_idempotency_key: string | null;
  updated_at: string;
  fa3_data: unknown;
}

const KOLUMNY =
  'id, tenant_id, direction, internal_number, seller_nip, issue_date, origin, notes, ksef_status, submitted_to_ksef_at, offline_idempotency_key, updated_at, fa3_data';

const obiekt = (v: unknown): Obiekt | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obiekt) : null);
const sladImportu = (f: Faktura) => obiekt(obiekt(f.fa3_data)?.import);
/** `fa3_data` faktury z innym śladem importu, reszta bez zmian. */
const zeSladem = (f: Faktura, slad: Obiekt) => ({ ...obiekt(f.fa3_data), import: slad });

function blad(co: string, error: { message: string } | null): never {
  throw new Error(`Numery z importu: ${co}: ${error?.message ?? 'brak danych'}`);
}

/** Poprawny numer dawnej faktury z importu albo `null`, gdy tej faktury zadanie nie dotyczy. */
export function poprawnyNumer(f: Faktura): string | null {
  const slad = sladImportu(f);
  if (!slad || slad[NUMER_ROZKODOWANY] === true) return null;
  // Oryginał zapisany po decyzji o duplikacie 440 to dokument, który wysłał FaktWay.
  if (slad.source === ORIGINAL_IMPORT_SOURCE) return null;
  // Import zapisuje szkic albo fakturę przyjętą; każdy inny stan daje dopiero wysyłka z FaktWay.
  if (f.ksef_status !== 'draft' && f.ksef_status !== 'accepted') return null;
  if (f.submitted_to_ksef_at || f.offline_idempotency_key) return null;
  const rozkodowany = dawnyNumerZImportu(f);
  const numer = rozkodowany && ((f.origin === 'ksef_import' && numerZOryginalu(f.fa3_data)) || rozkodowany);
  return numer && numer !== f.internal_number ? numer : null;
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

/** Jeden wpis w audycie na fakturę (i powód): ponowny przebieg go nie powtarza. */
async function wpisz(client: SupabaseClient, f: Klucz, action: AuditAction, metadata: Obiekt & { reason?: Powod }): Promise<void> {
  let zapytanie = client.from('audit_logs').select('id').eq('tenant_id', f.tenant_id).eq('entity_type', 'invoice').eq('entity_id', f.id).eq('action', action);
  if (metadata.reason) zapytanie = zapytanie.eq('metadata->>reason', metadata.reason);
  const { data, error } = await zapytanie.limit(1);
  if (error || !data) blad('odczyt audytu', error);
  if (data.length > 0) return;
  await logAuditSystem({ tenantId: f.tenant_id, action, entityType: 'invoice', entityId: f.id, metadata }, { throwOnError: true });
}

async function zostaw(client: SupabaseClient, f: Klucz, reason: Powod, stary: string, nowy: string, other: string | null): Promise<Wynik> {
  await wpisz(client, f, ZOSTAWIONO, { reason, old_number: stary, correct_number: nowy, other_invoice_id: other });
  return 'zostawiona';
}

/** Krok 2: ślad w audycie. Zaczyna od świeżego odczytu, bo woła go też następny przebieg. */
async function dokoncz(client: SupabaseClient, klucz: Klucz): Promise<Wynik> {
  const f = await odczytaj(client, klucz);
  const slad = f && sladImportu(f);
  const dawny = obiekt(slad?.dawnyNumer);
  if (!f?.internal_number || !slad || typeof dawny?.numer !== 'string' || dawny.audyt !== false) return 'bez_zmian';
  // Klient mógł zapisać korektę z dawnym numerem między sprawdzeniem a zmianą: wtedy numer wraca.
  const korekta = await niewyslanaKorekta(client, f, dawny.numer);
  if (korekta) {
    const { dawnyNumer: _dawny, [NUMER_ROZKODOWANY]: _znacznik, ...bezPoprawki } = slad;
    const cofniete = await zapisz(client, f, { internal_number: dawny.numer, fa3_data: zeSladem(f, bezPoprawki) });
    if (cofniete === 'zajety') throw new Error('Numery z importu: dawny numer faktury z niewysłaną korektą jest już zajęty');
    return cofniete ? zostaw(client, f, 'unsent_correction', dawny.numer, f.internal_number, korekta) : 'bez_zmian';
  }
  await wpisz(client, f, POPRAWIONO, { old_number: dawny.numer, new_number: f.internal_number });
  await zapisz(client, f, { fa3_data: zeSladem(f, { ...slad, dawnyNumer: { ...dawny, audyt: true } }) });
  return 'poprawiona';
}

/** Krok 1: zmiana numeru, potem krok 2. */
async function popraw(client: SupabaseClient, klucz: Klucz): Promise<Wynik> {
  const f = await odczytaj(client, klucz);
  const stary = f?.internal_number;
  const nowy = f && poprawnyNumer(f);
  if (!f || !stary || !nowy || (await wysylanaStad(client, f))) return 'bez_zmian';

  const korekta = await niewyslanaKorekta(client, f);
  if (korekta) return zostaw(client, f, 'unsent_correction', stary, nowy, korekta);
  const inna = await zajetyPrzez(client, f, nowy);
  if (inna) return zostaw(client, f, 'number_taken', stary, nowy, inna);

  const zapisane = await zapisz(client, f, {
    internal_number: nowy,
    fa3_data: zeSladem(f, { ...sladImportu(f), [NUMER_ROZKODOWANY]: true, dawnyNumer: { numer: stary, audyt: false } }),
  });
  if (zapisane === 'zajety') return zostaw(client, f, 'number_taken', stary, nowy, await zajetyPrzez(client, f, nowy));
  return zapisane ? dokoncz(client, f) : 'bez_zmian';
}

/** Strona faktur o `id` większym niż `po`: `przerwane` między krokami albo z odwołaniem do znaku w numerze. */
async function strona(client: SupabaseClient, przerwane: boolean, po: string | null): Promise<Klucz[]> {
  let zapytanie = client.from('invoices').select('id, tenant_id');
  zapytanie = przerwane
    ? zapytanie.eq('fa3_data->import->dawnyNumer->>audyt', 'false')
    : zapytanie.like('internal_number', '%&#%').is(`fa3_data->import->>${NUMER_ROZKODOWANY}`, null).in('origin', ['ksef_import', 'file_import', 'app']);
  if (po) zapytanie = zapytanie.gt('id', po);
  const { data, error } = await zapytanie.order('id', { ascending: true }).limit(STRONA);
  if (error || !data) blad('odczyt listy faktur', error);
  return data as Klucz[];
}

export async function poprawNumeryZImportu(client: SupabaseClient, budzetMs = BUDZET_MS) {
  const koniec = Date.now() + budzetMs;
  const wynik: Record<Wynik, number> = { poprawiona: 0, zostawiona: 0, bez_zmian: 0 };
  const bledy: Array<{ invoiceId: string; blad: unknown }> = [];
  for (const przerwane of [true, false]) {
    let po: string | null = null;
    for (;;) {
      const klucze = await strona(client, przerwane, po);
      if (klucze.length === 0) break;
      for (const klucz of klucze) {
        if (Date.now() >= koniec) return { ...wynik, bledy };
        try {
          wynik[await (przerwane ? dokoncz : popraw)(client, klucz)] += 1;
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
