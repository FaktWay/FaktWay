/**
 * Dane powiadomień modułu księgowości (plan księgowości JDG, K5): firmy
 * w pilotażu, wpis `tax_notifications` (00169) przed wysyłką i po niej,
 * odbiorca maila. Tylko w zadaniach, kluczem serwisowym (AGENTS.md).
 *
 * Idempotencja jak `billing_notifications` (00048): wpis „sending” powstaje
 * przed wysyłką, więc ponowienie zadania od zera nie wyśle drugi raz; wpis
 * „failed” i przerwany „sending” wolno przejąć.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { pracownicyBiuraFirmy } from '@/lib/biuro/widok-kwot';
import { isMissingColumnError } from '@/lib/invoices/business-start';
import { readAllById } from '@/lib/pagination/keyset';
import { nazwaFirmy, osobyZWielomaFirmami } from '@/lib/push/odbiorcy';

/** Limit odczytu PostgREST; pilotaż to kilka firm, więcej to sygnał, że pora na fan-out. */
const LIMIT_FIRM = 1000;

/** Firmy z `ksiegowosc_enabled = true`; obszar i globalny stop sprawdza wołający (`czyKsiegowoscWlaczona`). */
export async function firmyWPilotazu(admin: SupabaseClient): Promise<string[]> {
  const { data, error } = await admin.from('tenant_feature_flags').select('tenant_id').eq('ksiegowosc_enabled', true).limit(LIMIT_FIRM);
  if (error) {
    if (isMissingColumnError(error.code)) return [];
    throw new Error(`Nie można odczytać firm w pilotażu księgowości: ${error.message}`);
  }
  const firmy = (data ?? []).map((w) => (w as { tenant_id: string }).tenant_id);
  if (firmy.length >= LIMIT_FIRM) {
    throw new Error(`Pilotaż księgowości ma ${LIMIT_FIRM} lub więcej firm: zadanie potrzebuje fan-outu na kolejkę (plan, sekcja 9).`);
  }
  return [...new Set(firmy)].sort();
}

export type Zajecie = 'zajete' | 'duplikat';

/**
 * Wpis przed wysyłką. UNIQUE (tenant_id, rozliczenie, etap) zatrzymuje drugą
 * wysyłkę; „failed” i „sending” (przerwany przebieg) przejmuje się warunkowo.
 */
export async function zajmij(admin: SupabaseClient, tenantId: string, rozliczenie: string, etap: string): Promise<Zajecie> {
  const { error } = await admin.from('tax_notifications').insert({ tenant_id: tenantId, rozliczenie, etap, status: 'sending' });
  if (!error) return 'zajete';
  if (error.code !== '23505') throw new Error(`Nie można zapisać powiadomienia: ${error.message}`);
  const { data, error: bladPrzejecia } = await admin
    .from('tax_notifications')
    .update({ status: 'sending', blad: null })
    .eq('tenant_id', tenantId)
    .eq('rozliczenie', rozliczenie)
    .eq('etap', etap)
    .in('status', ['failed', 'sending'])
    .select('id');
  if (bladPrzejecia) throw new Error(`Nie można przejąć powiadomienia: ${bladPrzejecia.message}`);
  return data && data.length > 0 ? 'zajete' : 'duplikat';
}

export async function zamknij(
  admin: SupabaseClient,
  tenantId: string,
  rozliczenie: string,
  etap: string,
  wynik: { status: 'sent'; wynik: Record<string, unknown> } | { status: 'failed'; blad: string },
): Promise<void> {
  const zmiana =
    wynik.status === 'sent'
      ? { status: 'sent', wynik: wynik.wynik, blad: null, wyslano_o: new Date().toISOString() }
      : { status: 'failed', blad: wynik.blad.slice(0, 500) };
  const { error } = await admin.from('tax_notifications').update(zmiana).eq('tenant_id', tenantId).eq('rozliczenie', rozliczenie).eq('etap', etap);
  if (error) throw new Error(`Nie można zamknąć powiadomienia: ${error.message}`);
}

/** Komu i jak wysłać mail z przypomnieniem. `wieleFirm`: osoba ma więcej niż jedną aktywną firmę, a `firma` to nazwa tej jednej (Z-129). */
export interface OdbiorcaMaila {
  userId: string;
  email: string;
  wieleFirm: boolean;
  firma?: string;
}

/**
 * Odbiorca maila z przypomnieniem: najwcześniej dołączony właściciel firmy, a gdy go nie ma, najwcześniejszy administrator.
 * Pracownicy biura, które prowadzi firmę, się nie liczą, jak w pushu (Z-154): firmę klienta mógł założyć pracownik biura,
 * a klient jest wtedy administratorem, bo właściciela nie da się zaprosić. `null`: po stronie klienta nikt nie ma konta.
 * Błąd odczytu rzuca, więc zadanie się ponawia, zanim mail wyjdzie do niewłaściwej osoby. W ostatniej próbie nieudany
 * odczyt samych osób z biura idzie do Sentry, a mail do najwcześniejszego właściciela, jak przed Z-154: ma on dostęp do
 * firmy, a bez tego nikt nie dostałby przypomnienia.
 *
 * Nazwę funkcji podaje reguła RP-PRZYP-01 w `filtr/przepisy`.
 */
export async function wlasciciel(
  admin: SupabaseClient,
  tenantId: string,
  { ostatniaProba = false }: { ostatniaProba?: boolean } = {},
): Promise<OdbiorcaMaila | null> {
  // Strony idą po `id`, a sortowanie w JS jest stabilne, więc przy równej dacie wygrywa niższe `id`. `joined_at` jest NOT NULL (00036).
  const osoby = (
    await readAllById<{ id: string; user_id: string; role: string; joined_at: string }>('właściciele i administratorzy firmy', (afterId, limit) => {
      let q = admin
        .from('memberships')
        .select('id, user_id, role, joined_at')
        .eq('organization_id', tenantId)
        .in('role', ['owner', 'admin'])
        .eq('status', 'active');
      if (afterId) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    })
  ).sort((a, b) => Date.parse(a.joined_at) - Date.parse(b.joined_at));
  const zBiura = await pracownicyBiuraFirmy(tenantId, osoby.map((o) => o.user_id)).catch((e: unknown): ReadonlySet<string> => {
    if (!ostatniaProba) throw e;
    Sentry.captureException(e, { tags: { area: 'ksiegowosc.terminy' }, extra: { tenantId, krok: 'odbiorca-maila-ostatnia-proba' } });
    return new Set();
  });
  const klient = osoby.filter((o) => !zBiura.has(o.user_id));
  const userId = (klient.find((o) => o.role === 'owner') ?? klient[0])?.user_id;
  if (!userId) return null;
  const { data: konto, error: bladKonta } = await admin.auth.admin.getUserById(userId);
  if (bladKonta) throw new Error(`Nie można odczytać konta odbiorcy maila: ${bladKonta.message}`);
  const email = konto.user?.email;
  if (!email) return null;
  const wieleFirm = (await osobyZWielomaFirmami(admin, [userId])).has(userId);
  const firma = wieleFirm ? await nazwaFirmy(admin, tenantId) : undefined;
  return { userId, email, wieleFirm, ...(firma ? { firma } : {}) };
}
