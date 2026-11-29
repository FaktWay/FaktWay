import 'server-only';

import type { NextResponse } from 'next/server';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import type { AkceptacjaKosztuOdpowiedz, AkceptacjeKosztowOdpowiedz } from '@/lib/api/mobile/kontrakt';
import { MobileUpstreamError, mobileError, mobileJson } from '@/lib/api/mobile/responses';
import { isUuid } from '@/lib/supabase/active-org';
import { ACCEPTANCE_STATUS_LABELS, acceptanceStatus } from '@/lib/expenses/acceptance';
import { ACCEPTANCE_LIST_LABELS, showAcceptanceColumn } from '@/lib/expenses/acceptance-list';
import { loadExpenseAcceptance } from '@/lib/expenses/acceptance-load';
import { loadAcceptanceStatuses } from '@/lib/expenses/acceptance-list-load';

/**
 * Stan akceptacji kosztu przez księgową dla telefonu (plan kompletnej
 * aplikacji, krok 6.2, część 5b): odczyt, jak lista kosztów i ekran kosztu na
 * stronie. Telefon niczego tu nie decyduje (decyzja zostaje na stronie i w
 * funkcji `expense_acceptance_decide`, 00214), a akceptacja pozostaje
 * informacyjna: nie zmienia kosztu, KPiR, VAT ani raportów.
 *
 * Ta sama reguła stanu co strona: `expense_acceptance_status` (00226) dla listy
 * i `expense_acceptance_state` (00214) dla ekranu, z RLS czytającego i aktywnej
 * firmy. Błąd bazy albo zły kształt to 503 do ponowienia, nigdy zgadywany stan.
 * Koszt, którego lista nie zwróciła (usunięty między zapytaniami), czeka na
 * akceptację, jak na stronie.
 */

/** Tyle kosztów naraz: strona listy kosztów (limit 1000 w bazie) pokazuje mniej niż jedną porcję telefonu. */
export const AKCEPTACJE_MAX_ID = 100;

const NOT_FOUND_EXPENSE = 'Nie znaleziono tego wydatku w wybranej firmie. Odśwież listę wydatków.';
const BAD_IDS = `Podaj od 1 do ${AKCEPTACJE_MAX_ID} identyfikatorów wydatków (ids, rozdzielone przecinkami).`;

function tenantOf(caller: MobileCaller): string {
  if (!caller.org) throw new Error('Trasa akceptacji kosztu bez firmy (org: required)');
  return caller.org.tenantId;
}

/** `GET /api/mobile/v1/wydatki/akceptacja?ids=a,b`. */
export async function acceptanceStatesForMobile(caller: MobileCaller, request: Request): Promise<NextResponse> {
  const headers = caller.headers;
  const raw = new URL(request.url).searchParams.get('ids') ?? '';
  const ids = [...new Set(raw.split(',').map((id) => id.trim().toLowerCase()).filter((id) => id !== ''))];
  if (ids.length === 0 || ids.length > AKCEPTACJE_MAX_ID || !ids.every(isUuid)) {
    return mobileError(400, 'invalid_request', BAD_IDS, headers, 'ids');
  }

  const loaded = await loadAcceptanceStatuses(caller.db, ids);
  if (!loaded.ok) throw new MobileUpstreamError('akceptacje kosztów: odczyt stanów listy');

  const akceptacje = ids.map((id) => {
    const stan = loaded.statuses.get(id) ?? 'awaiting';
    return { wydatekId: id, stan, etykieta: ACCEPTANCE_LIST_LABELS[stan] };
  });
  const body: AkceptacjeKosztowOdpowiedz = {
    pokazAkceptacje: showAcceptanceColumn(akceptacje.map((a) => ({ acceptance: a.stan }))),
    akceptacje,
  };
  return mobileJson(body, 200, headers);
}

/** `GET /api/mobile/v1/wydatki/{id}/akceptacja`. */
export async function acceptanceForMobile(caller: MobileCaller, expenseId: string): Promise<NextResponse> {
  const headers = caller.headers;
  if (!isUuid(expenseId)) return mobileError(404, 'not_found', NOT_FOUND_EXPENSE, headers);
  const id = expenseId.toLowerCase();

  // Koszt spoza firmy to 404 (funkcja bazy oddaje wtedy NULL, nie do odróżnienia od błędu odczytu).
  const { data: expense, error } = await caller.db.from('expenses').select('id').eq('id', id).eq('tenant_id', tenantOf(caller)).maybeSingle();
  if (error) throw new MobileUpstreamError('akceptacja kosztu: odczyt kosztu');
  if (!expense) return mobileError(404, 'not_found', NOT_FOUND_EXPENSE, headers);

  const loaded = await loadExpenseAcceptance(caller.db, id, caller.user.id);
  if (!loaded.ok) throw new MobileUpstreamError('akceptacja kosztu: odczyt stanu');

  const { state, decidedByLabel } = loaded;
  const stan = acceptanceStatus(state);
  const body: AkceptacjaKosztuOdpowiedz = {
    akceptacja: {
      stan,
      etykieta: ACCEPTANCE_STATUS_LABELS[stan],
      powod: state.reason,
      decydowala: decidedByLabel,
      decyzjaZ: state.decidedAt,
    },
  };
  return mobileJson(body, 200, headers);
}
