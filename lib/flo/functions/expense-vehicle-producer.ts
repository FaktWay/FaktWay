/**
 * „Do którego auta?” z porannego przebiegu (Z-137). Pyta o koszt paliwa, gdy biuro wpisało klientowi
 * co najmniej dwa auta, a miesiąc kosztu prowadzi biuro i jeszcze go nie zatwierdziło.
 *
 * Pyta tylko o paliwo: serwis, myjnia i ubezpieczenie nie mają własnej kategorii. O jeden koszt pyta raz,
 * bez względu na to, jak skończyło się pytanie. Nazwy zmienione przez biuro są dopiero w następnych
 * pytaniach, bo otwartego ten plik nie odświeża.
 *
 * Kartę, limit otwartych pytań i odmowę powtórki daje `zapytajKlienta`, a wpis w dzwonku krok po regułach
 * (`powiadomRanoOPytaniach`). Ponowienie przebiegu widzi karty z poprzedniego i pyta tylko o resztę.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { MIN_AUT_DO_PYTANIA } from '@/lib/biuro/auta';
import { domyslnyMiesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { DailyCap } from '@/lib/flo/daily-cap';
import { floDb } from '@/lib/flo/db-types';
import { tematAuta, zapytajKlienta } from '@/lib/flo/functions/pytanie-klienta';
import { isKindEnabledForTenant } from '@/lib/flo/kind-switch';
import { emptySweep, runSweep, type FloSweepResult, type FloTenantRun } from '@/lib/flo/sweep';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import type { JobLogger } from '@/lib/jobs/logger';
import { readAllById } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';

const KIND = 'expense.vehicle' as const;

/** `category_label` to wolny tekst: „Paliwo” i „paliwo” to jedna kategoria, jak w `lib/analytics-finance/costs.ts`. */
const PALIWO = ['Paliwo', 'paliwo', 'PALIWO'];

interface FirmaZAutami {
  id: string;
  tenant_id: string;
  created_at: string;
  auta: string[];
}

/** `types/database.ts` nie zna jeszcze kolumny z 00290 ani `expense_ksef_copies`. */
const baza = () => createAdminClient() as unknown as SupabaseClient;

export async function runExpenseVehicleSweep(
  tenantIds: readonly string[],
  now: Date,
  cap: DailyCap,
  logger?: Pick<JobLogger, 'error'>,
): Promise<FloSweepResult> {
  let firmy: FirmaZAutami[];
  try {
    firmy = await firmyZAutami(new Set(tenantIds));
  } catch (e) {
    // Lista jest wspólna dla wszystkich firm, a jej błąd nie może zatrzymać kroków po regułach. Liczy się jako jedna awaria.
    Sentry.captureException(e, { tags: { job: 'flo-tick', kind: KIND } });
    (logger ?? console).error(`[flo.tick] ${KIND}: lista firm z autami: ${e instanceof Error ? e.message : 'nieznany błąd'}`);
    return { ...emptySweep(), failed: 1 };
  }
  const poId = new Map(firmy.map((f) => [f.tenant_id, f]));
  return runSweep(KIND, [...poId.keys()], (tenantId) => zapytajOPaliwo(poId.get(tenantId)!, now, cap), logger);
}

/** Jeden wspólny odczyt, więc firma bez dwóch aut nie ma ani jednego własnego zapytania. */
async function firmyZAutami(aktywne: ReadonlySet<string>): Promise<FirmaZAutami[]> {
  if (aktywne.size === 0) return [];
  // Te same warunki co przy porannym wpisie: bez listy pytań w aplikacji klient nie miałby gdzie odpowiedzieć.
  const [biura, pytania, agentZatrzymany] = await Promise.all([
    getGlobalFlagForExecution('biuroEnabled'),
    getGlobalFlagForExecution('pytaniaKlientaEnabled'),
    getGlobalFlagForExecution('killFloAgent'),
  ]);
  if (!biura || !pytania || agentZatrzymany) return [];
  const firmy = await readAllById<FirmaZAutami>('auta klientów biur', (afterId, limit) => {
    let q = baza().from('biuro_klienci').select('id, tenant_id, created_at, auta');
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return firmy.filter((f) => aktywne.has(f.tenant_id) && f.auta.length >= MIN_AUT_DO_PYTANIA);
}

async function zapytajOPaliwo(firma: FirmaZAutami, now: Date, cap: DailyCap): Promise<FloTenantRun> {
  const tenantId = firma.tenant_id;
  if (!(await isKindEnabledForTenant(KIND, tenantId, floDb())).enabled) return {};

  let asked = 0;
  for (const koszt of await kosztyDoZapytania(firma, now)) {
    if (!cap.canAsk(tenantId)) break;
    const [wynik] = await zapytajKlienta(tenantId, [{ rodzaj: KIND, expenseId: koszt.id, pojazdy: firma.auta }], { powiadom: false });
    if (wynik?.status === 'created') {
      cap.spend(tenantId);
      asked += 1;
    } else if (wynik?.status === 'limit' || wynik?.status === 'muted' || wynik?.status === 'disabled') {
      // Brak miejsca albo cisza dotyczą całego rodzaju, więc następny koszt dostałby to samo. Wróci rano.
      break;
    }
  }
  return { asked };
}

interface Koszt {
  id: string;
  issue_date: string;
  gross_amount: number | string;
}

/** Koszty paliwa, o które jeszcze nie pytano, od najstarszego. */
async function kosztyDoZapytania(firma: FirmaZAutami, now: Date): Promise<Koszt[]> {
  const db = baza();
  const tenantId = firma.tenant_id;
  const miesiace = await readAllById<{ id: string; miesiac: string; zatwierdzono_o: string | null; dokumenty_komplet_o: string | null }>('miesiące biura', (afterId, limit) => {
    let q = db.from('biuro_miesiace').select('id, miesiac, zatwierdzono_o, dokumenty_komplet_o').eq('tenant_id', tenantId);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  // Ta sama zasada co `miesiacProwadziBiuro` (`lib/biuro/widok-kwot.ts`), ale jednym odczytem dla wszystkich miesięcy; zgodność sprawdza test.
  const pierwszy = domyslnyMiesiacBiura(new Date(firma.created_at));
  const zatwierdzone = new Set(miesiace.filter((w) => w.zatwierdzono_o !== null).map((w) => w.miesiac.slice(0, 7)));
  const zKompletem = new Set(miesiace.filter((w) => w.dokumenty_komplet_o !== null).map((w) => w.miesiac.slice(0, 7)));
  const doRozliczenia = (m: string) => !zatwierdzone.has(m) && (m >= pierwszy || zKompletem.has(m));
  const od = [pierwszy, ...zKompletem].sort()[0]!;

  const koszty = (
    await readAllById<Koszt>('koszty paliwa', (afterId, limit) => {
      let q = db.from('expenses').select('id, issue_date, gross_amount').eq('tenant_id', tenantId).in('category_label', PALIWO)
        // Koszt wyłączony, np. po odpowiedzi „to ten sam dokument” (Z-077), nie jest drugim zakupem.
        .neq('is_deductible', false)
        .gte('issue_date', `${od}-01`).lte('issue_date', todayInWarsaw(now));
      if (afterId) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    })
  ).filter((k) => doRozliczenia(k.issue_date.slice(0, 7)) && Number(k.gross_amount) > 0);
  if (koszty.length === 0) return [];

  const [karty, kopie] = await Promise.all([
    // Karta w każdym stanie, także wygasła i odrzucona. Bez `stale`: takiego pytania biuro nie widzi (odpięcie firmy, Z-152,
    // albo kwota zmieniona po pytaniu), więc bez nowego nikt by się o tym aucie nie dowiedział.
    // Kwotę porównuje dopiero odpowiedź klienta, a nowe pytanie ma już nową, więc pytania nie wracają co rano.
    readAllById<{ id: string; topic_key: string; dismissed_reason: string | null }>('pytania o auto', (afterId, limit) => {
      let q = floDb().from('flo_proposals').select('id, topic_key, dismissed_reason').eq('tenant_id', tenantId).eq('kind', KIND);
      if (afterId) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    }),
    // Zdjęcie połączone z fakturą z KSeF to ten sam zakup: dokumentem jest faktura.
    readAllById<{ id: string; copy_expense_id: string; ksef_expense_id: string }>('połączone kopie', (afterId, limit) => {
      let q = db.from('expense_ksef_copies').select('id, copy_expense_id, ksef_expense_id').eq('tenant_id', tenantId).eq('status', 'linked');
      if (afterId) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    }),
  ]);
  const tematy = new Set(karty.filter((k) => k.dismissed_reason !== 'stale').map((k) => k.topic_key));
  const pomin = new Set(kopie.map((k) => k.copy_expense_id));
  // O fakturę połączoną ze zdjęciem, o które klient był już pytany, nie pyta drugi raz.
  for (const k of kopie) if (tematy.has(tematAuta(k.copy_expense_id))) pomin.add(k.ksef_expense_id);
  return koszty
    .filter((k) => !pomin.has(k.id) && !tematy.has(tematAuta(k.id)))
    .sort((a, b) => a.issue_date.localeCompare(b.issue_date) || a.id.localeCompare(b.id));
}
