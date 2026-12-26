/**
 * Odczyty serwerowe „Przelewów bez dokumentu” (Z-135). Nic tu nie zapisuje.
 *
 * Dane firmy (koszty, rachunki, operacje) czyta klient z sesji (RLS). Karty pytań
 * i miesiące biura czyta klient serwisowy, bo sesja klienta ich nie widzi
 * (jak w `lib/biuro/widok-kwot.ts`); `tenantId` jest z sesji, nigdy z formularza.
 *
 * Każdy błąd odczytu rzuca: „nie wiem” to nie „brak dokumentu” ani „brak biura”.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePages } from '@/lib/accounting/read-complete-pages';
import { czytajBiuroKlienta } from '@/lib/biuro/biuro-klienta';
import { miesiacProwadziBiuro } from '@/lib/biuro/widok-kwot';
import { czytajZgody, odpowiedzZeZgody, zgodaZamkniecia } from '@/lib/biuro/zgody-odpowiedzi';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { FloProposalRow } from '@/lib/flo/db-types';
import { isSilenced } from '@/lib/flo/decisions';
import { MAX_OTWARTYCH_Z_WYBOREM, ODPOWIEDZ_PRYWATNE, STANY_ZAJMUJACE_MIEJSCE, tematPrzelewu } from '@/lib/flo/functions/pytanie-klienta';
import { isKindEnabledForTenant } from '@/lib/flo/kind-switch';
import { RODZAJE_Z_WYBOREM } from '@/lib/flo/proposals';
import { todayInWarsaw, warsawMidnightIso } from '@/lib/format/warsaw-date';
import { STORED_GROSS_COLUMNS, storedGrossPln } from '@/lib/ocr/currency';
import { readAllById } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';
import type { KsefEnvironment } from '@/types/ksef';

import {
  nazwaOdbiorcy,
  okresKosztow,
  przelewyBezDokumentu,
  wyplywyZlote,
  type CzescPrzelewow,
  type KosztZDokumentem,
  type PrzelewBezDokumentu,
} from './bez-dokumentu';
import { groszeZBazy, MAX_BANK_OPERATIONS, parseBankOperationsRpc } from './ekran';
import { operationKeys } from './klucz';
import type { KosztDoPrzelewu } from './koszty';
import { czytajKosztyNaRachunki, czytajZnaneOperacje } from './koszty-dane';
import type { BankOperation } from './typy';

type SesjaRpc = { rpc(fn: string, args?: object): PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }> };

const admin = () => createAdminClient() as unknown as SupabaseClient;

/** Czy klient miałby gdzie odpowiedzieć: flaga pytań, biuro firmy i rodzaj `payment.unknown` włączony dla firmy. */
export async function pytaniaOPrzelewyWlaczone(client: SupabaseClient, tenantId: string): Promise<boolean> {
  if (!(await getGlobalFlagForExecution('pytaniaKlientaEnabled'))) return false;
  if ((await czytajBiuroKlienta(client, tenantId)) === null) return false;
  return (await isKindEnabledForTenant('payment.unknown', tenantId)).enabled;
}

export interface PrzelewyZPliku {
  czesc: CzescPrzelewow;
  /** Do ponowienia przerwanego przekazania; ekran tego nie dostaje. */
  ponowienie: { przekazane: ReadonlySet<string>; czekajace: PrzelewBezDokumentu[] };
}

/** Lista z pliku. `null`: tej części nie ma i nic nie wolno przekazać. */
export async function czytajPrzelewyBezDokumentu(
  client: SupabaseClient,
  tenantId: string,
  srodowisko: KsefEnvironment,
  operations: readonly BankOperation[],
  teraz: Date = new Date(),
): Promise<PrzelewyZPliku | null> {
  const wyplywy = operations.filter((op) => op.amountGrosze < 0);
  if (wyplywy.length === 0) return null;
  if (!(await pytaniaOPrzelewyWlaczone(client, tenantId))) return null;
  const miesiaceBiura = await otwarteMiesiaceBiura(tenantId, new Set(wyplywy.map((op) => op.bookingDate.slice(0, 7))));
  if (miesiaceBiura.size === 0) return null;

  const zlote = wyplywyZlote(operations);
  const keys = operationKeys(zlote);
  const [firma, doZaplaty, koszty, znane, pytania, cisza] = await Promise.all([
    czytajFirme(client, tenantId),
    czytajDoZaplaty(client, tenantId, srodowisko, zlote, todayInWarsaw(teraz)),
    czytajKoszty(client, tenantId, srodowisko, zlote),
    czytajZnane(client, keys),
    czytajPytania(tenantId, teraz),
    isSilenced(tenantId, 'payment.unknown', tematPrzelewu(''), teraz),
  ]);
  const { przekazane, czekaja, prywatni, otwarte } = pytania;
  const { czekajace, ...lista } = przelewyBezDokumentu(operations, keys, { ...firma, miesiaceBiura, doZaplaty, koszty, znane, przekazane, czekaja, prywatni });
  return {
    czesc: { ...lista, wolne: Math.max(0, MAX_OTWARTYCH_Z_WYBOREM - otwarte), limit: MAX_OTWARTYCH_Z_WYBOREM, wyciszone: cisza.silenced },
    ponowienie: { przekazane, czekajace },
  };
}

/** Z podanych miesięcy te, które biuro prowadzi i których nie zatwierdziło: pytanie o zatwierdzony nic by nie zmieniło. */
async function otwarteMiesiaceBiura(tenantId: string, miesiace: ReadonlySet<string>): Promise<Set<string>> {
  const prowadzone: string[] = [];
  for (const miesiac of miesiace) if (await miesiacProwadziBiuro(tenantId, miesiac)) prowadzone.push(miesiac);
  if (prowadzone.length === 0) return new Set();
  const { data, error } = await admin()
    .from('biuro_miesiace')
    .select('miesiac, zatwierdzono_o')
    .eq('tenant_id', tenantId)
    .in('miesiac', prowadzone.map((m) => `${m}-01`));
  if (error) throw new Error(`miesiące biura: ${error.message}`);
  const zatwierdzone = new Set((data ?? []).filter((w) => w.zatwierdzono_o !== null).map((w) => String(w.miesiac).slice(0, 7)));
  return new Set(prowadzone.filter((m) => !zatwierdzone.has(m)));
}

async function czytajFirme(client: SupabaseClient, tenantId: string): Promise<{ nazwaFirmy: string; rachunkiFirmy: (string | null)[] }> {
  const [firma, operacje] = await Promise.all([
    client.from('tenants').select('name, bank_account').eq('id', tenantId).maybeSingle(),
    (client as unknown as SesjaRpc).rpc('bank_operations'),
  ]);
  if (firma.error || !firma.data) throw new Error(`dane firmy: ${firma.error?.message ?? 'brak wiersza'}`);
  const bank = operacje.error ? null : parseBankOperationsRpc(operacje.data);
  if (!bank) throw new Error(`bank_operations: ${operacje.error?.code ?? 'zły kształt wyniku'}`);
  const { name, bank_account: rachunek } = firma.data as { name: string; bank_account: string | null };
  return { nazwaFirmy: name, rachunkiFirmy: [rachunek, ...bank.accounts.map((a) => a.account)] };
}

/** Tyle rachunków naraz mieści się w adresie zapytania (każdy idzie z „PL” i bez). */
const RACHUNKOW_NARAZ = 50;

async function czytajDoZaplaty(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment, zlote: readonly BankOperation[], dzis: string): Promise<KosztDoPrzelewu[]> {
  const rachunki = [...new Set(zlote.map((op) => op.counterpartyAccount))];
  const koszty: KosztDoPrzelewu[] = [];
  for (let i = 0; i < rachunki.length; i += RACHUNKOW_NARAZ) {
    koszty.push(...(await czytajKosztyNaRachunki(client, tenantId, srodowisko, rachunki.slice(i, i + RACHUNKOW_NARAZ), dzis)));
  }
  return koszty;
}

/** Koszty wystawione w dniach, w których mogą być dokumentem przelewu z pliku. Koszt z innego środowiska KSeF odpada. */
async function czytajKoszty(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment, zlote: readonly BankOperation[]): Promise<KosztZDokumentem[]> {
  if (zlote.length === 0) return [];
  const okresy = zlote.map((op) => okresKosztow(op.bookingDate));
  const od = okresy.reduce((m, o) => (o.od < m ? o.od : m), okresy[0]!.od);
  const doDnia = okresy.reduce((m, o) => (o.do > m ? o.do : m), okresy[0]!.do);
  type Wiersz = { id: string; issue_date: string; payment_account: string | null; faktura: { ksef_environment: string | null } | null } & Record<string, unknown>;
  const wiersze = await readCompletePages<Wiersz>('koszty do przelewów bez dokumentu', async (from, to) => {
    const wynik = await client
      .from('expenses')
      .select(`id, issue_date, payment_account, ${STORED_GROSS_COLUMNS}, faktura:invoices!expenses_ksef_invoice_id_fkey(ksef_environment)`, { count: 'exact' })
      .eq('tenant_id', tenantId)
      .gte('issue_date', od)
      .lte('issue_date', doDnia)
      .order('id', { ascending: true })
      .range(from, to);
    return { data: wynik.data as unknown as Wiersz[] | null, count: wynik.count, error: wynik.error };
  });
  return wiersze
    .filter((w) => !w.faktura || w.faktura.ksef_environment === srodowisko)
    .map((w) => ({ wystawiony: w.issue_date, bruttoGr: groszeZBazy(storedGrossPln(w)), rachunek: w.payment_account }));
}

async function czytajZnane(client: SupabaseClient, keys: readonly string[]): Promise<Map<string, string>> {
  const znane = new Map<string, string>();
  for (let i = 0; i < keys.length; i += MAX_BANK_OPERATIONS) {
    for (const [key, stan] of await czytajZnaneOperacje(client, keys.slice(i, i + MAX_BANK_OPERATIONS))) znane.set(key, stan);
  }
  return znane;
}

type Karta = Pick<FloProposalRow, 'id' | 'kind' | 'topic_key' | 'status' | 'expires_at' | 'payload' | 'executed_at' | 'dismissed_reason'>;

/** Jeden odczyt kart, z którego liczą się i wolne miejsca, i przelewy już przekazane: razem opisują tę samą chwilę. */
async function czytajPytania(tenantId: string, teraz: Date): Promise<{ przekazane: Set<string>; czekaja: Set<string>; prywatni: Set<string>; otwarte: number }> {
  const db = admin();
  const karty = await readAllById<Karta>('pytania o przelewy', (afterId, limit) => {
    let q = db
      .from('flo_proposals')
      .select('id, kind, topic_key, status, expires_at, payload, executed_at, dismissed_reason')
      .eq('tenant_id', tenantId)
      .in('kind', [...RODZAJE_Z_WYBOREM]);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<{ data: Karta[] | null; error: { message: string } | null }>;
  });
  const przelewy = karty.filter((k) => k.kind === 'payment.unknown');

  const dzis = todayInWarsaw(teraz);
  const rokTemu = Date.parse(warsawMidnightIso(`${Number(dzis.slice(0, 4)) - 1}${dzis.slice(4)}`));
  const odpowiedziane = przelewy.filter((k) => k.status === 'done' && k.executed_at !== null && Date.parse(k.executed_at) >= rokTemu);
  const zgody = await czytajZgody(db, tenantId, odpowiedziane.map((k) => k.id));
  // `nazwaOdbiorcy` obcina adres po obu stronach, więc pasuje też karta zapisana z adresem.
  const prywatni = odpowiedziane
    .filter((k) => odpowiedzZeZgody(zgodaZamkniecia(k, zgody))?.id === ODPOWIEDZ_PRYWATNE)
    .map((k) => nazwaOdbiorcy(typeof k.payload?.kontrahent === 'string' ? k.payload.kontrahent : null));

  const zajmujace = karty.filter((k) => (STANY_ZAJMUJACE_MIEJSCE as readonly string[]).includes(k.status) && Date.parse(k.expires_at) > teraz.getTime());
  const klucze = (lista: readonly Karta[]) => new Set(lista.map((k) => k.topic_key.slice(tematPrzelewu('').length)));
  return {
    // Bez `stale`. Karta przelewu dostaje ten powód tylko w dwóch przypadkach: przy odpięciu firmy (`zamknijPytaniaPrzyOdpieciu`, Z-152),
    // a wtedy biuro jej nie widzi i przelew można przekazać jeszcze raz, albo gdy tę samą sprawę prowadzi inna karta (`zadajPytanie`,
    // `expireSuperseded`), a wtedy blokuje ona. Re-walidacja jej nie gasi: odcisk przelewu liczy się z samej karty (`kartaPrzelewu`).
    // Drugą kartę wpuszcza `flo_proposals_topic_live` (00061), bo obejmuje tylko `open` i `approved`. `prywatni` liczą się z kart `done`.
    przekazane: klucze(przelewy.filter((k) => k.dismissed_reason !== 'stale')),
    czekaja: klucze(zajmujace.filter((k) => k.kind === 'payment.unknown' && k.status === 'open')),
    prywatni: new Set(prywatni.filter((n): n is string => n !== null)),
    otwarte: zajmujace.length,
  };
}
