import 'server-only';

import { revalidatePath } from 'next/cache';

import { odpowiedzZBiura } from '@/lib/biuro/widok-kwot';
import { createApproval } from '@/lib/flo/approval';
import { approvalOperationHash, isApprovalVersion, parseApprovalInput, proposalApprovalVersion } from '@/lib/flo/approval-version';
import { floDb, type FloProposalRow } from '@/lib/flo/db-types';
import { executeProposal } from '@/lib/flo/execute';
// Skutek uboczny: rejestracja wykonawców propozycji. NIE USUWAĆ (opis w `app/actions/flo.ts`).
import '@/lib/flo/functions';
import { RODZAJE_PYTAN_DO_KLIENTA, wybranaOdpowiedz } from '@/lib/flo/functions/pytanie-klienta';
import { maWyborOdpowiedzi, toProposalView } from '@/lib/flo/proposals';
import { approvedReminderDelivery } from '@/lib/reminders/delivery-consent';
import type { UserRole } from '@/lib/supabase/auth-context';
import type { FloAction, FloApproveInput, FloApproveResult, FloProposalKind } from '@/types/flo';

/**
 * Zatwierdzenie propozycji: żeton zgody, potem wykonanie. Wspólne dla akcji
 * strony (`approveProposal` w `app/actions/flo.ts`, sesja z ciasteczek) i API
 * telefonu (zatwierdzenie przypomnienia o zapłacie, `POST
 * /api/mobile/v1/przypomnienia/{id}/zatwierdz`; plan aplikacji mobilnej 4.3,
 * M10a). Logika przeniesiona z akcji bez zmian.
 *
 * Kolejność jest nienegocjowalna. Żeton musi istnieć PRZED wykonaniem, bo
 * to on jest dowodem zgody — a funkcje wychodzące odmawiają działania bez
 * niego. Migawka zapisuje dokładnie to, co człowiek miał na ekranie:
 * tytuł, treść i dane akcji.
 *
 * Ponowienie: żeton jest jeden na propozycję (`createApproval`), więc drugie
 * zatwierdzenie tej samej propozycji kończy się „Ta sprawa jest już w toku”
 * bez drugiego wykonania; przypomnienie ma do tego zapis zlecenia etapu
 * (`hasReminderDispatch`).
 */

const ANSWERED_REFUSAL = 'Na to pytanie jest już odpowiedź.';

export interface ApprovalActor {
  tenantId: string;
  userId: string;
  role: UserRole;
}

export interface ApprovalOptions {
  /**
   * Tylko ten rodzaj propozycji (telefon zatwierdza tylko przypomnienie o zapłacie;
   * aplikacja nie ma Flo, plan D13). Inny rodzaj odmawia przed żetonem.
   */
  onlyKind?: FloProposalKind;
  /** Stan, w którym wołający widział kartę; inny w chwili przejęcia to odmowa. */
  fromStatus?: 'open' | 'approved';
}

export const APPROVAL_ROLE_REFUSAL = 'Działania FLO zatwierdza właściciel albo administrator firmy.';
export const OTHER_KIND_REFUSAL = 'Tę propozycję zatwierdzisz na faktway.pl.';

/** Zgodę na tę kartę ma już inne żądanie: jego wynik widać na karcie za chwilę. */
export const IN_PROGRESS_REFUSAL = 'Ta sprawa jest już w toku.';

const NO_APPROVAL_REFUSAL = 'Tej sprawy nie da się zatwierdzić jednym kliknięciem. Otwórz ją i uzupełnij dane.';

/**
 * Czy karta w ogóle ma przycisk zgody. Ocenia ten sam widok, z którego ekran
 * buduje przyciski, więc serwer przyjmuje tylko to, co człowiek mógł kliknąć.
 * Karta, która tylko prowadzi do formularza (koszt bez kursu waluty, nieudany
 * odczyt, brakujący dokument), zgody nie ma. Brak widoku = odmowa.
 *
 * `input` i `correct` też idą przez zatwierdzenie (`thread-client.tsx`); dane
 * z pola sprawdza wykonawca, a rodzaj bez wykonawcy kończy się odmową.
 */
export function offersApproval(row: FloProposalRow): boolean {
  const view = toProposalView(row);
  if (!view) return false;
  return [view.primary, ...view.secondary].some((action: FloAction) =>
    ['approve', 'input', 'correct'].includes(action.intent),
  );
}

export function mayApproveProposal(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

export async function approveFloProposal(
  actor: ApprovalActor,
  id: string,
  expectedVersion: string,
  input?: FloApproveInput,
  options: ApprovalOptions = {},
): Promise<FloApproveResult> {
  const { tenantId, role } = actor;
  const user = { id: actor.userId };
  // AUD-113: zatwierdzenie uruchamia działanie na zewnątrz w imieniu firmy
  // (np. ponaglenie do kontrahenta) — tylko właściciel i administrator.
  if (!mayApproveProposal(role)) {
    return { ok: false, reason: 'blocked', message: APPROVAL_ROLE_REFUSAL };
  }
  if (!isApprovalVersion(expectedVersion)) {
    return { ok: false, reason: 'stale', message: 'Odśwież propozycję i sprawdź ją przed zatwierdzeniem.' };
  }
  try {
    input = parseApprovalInput(input);
  } catch {
    return { ok: false, reason: 'blocked', message: 'Sprawdź wprowadzone dane.' };
  }

  const loaded = await floDb()
    .from('flo_proposals')
    .select('*')
    .eq('id', id)
    // Filtr po organizacji to druga linia obrony obok RLS: klient administracyjny
    // omija polityki, więc przynależność sprawdzamy tu jawnie.
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (loaded.error) throw new Error(loaded.error.message);
  const proposal = loaded.data as FloProposalRow | null;

  if (!proposal) {
    return {
      ok: false,
      reason: 'expired',
      message: 'Tej propozycji już nie ma.',
    };
  }

  if (options.onlyKind && proposal.kind !== options.onlyKind) {
    return { ok: false, reason: 'blocked', message: OTHER_KIND_REFUSAL };
  }

  if (proposalApprovalVersion(proposal) !== expectedVersion) {
    return { ok: false, reason: 'stale', message: 'Propozycja zmieniła się. Sprawdź ją ponownie przed zatwierdzeniem.' };
  }

  if (!offersApproval(proposal)) {
    return { ok: false, reason: 'blocked', message: NO_APPROVAL_REFUSAL };
  }

  if (proposal.kind === 'payment.chase') {
    try {
      if (proposal.payload.preparedBy !== user.id) throw new Error('wrong-previewer');
      approvedReminderDelivery(proposal, input);
    } catch {
      return { ok: false, reason: 'blocked', message: 'Przygotuj nowy podgląd przypomnienia. Zachowaj informację o płatności, która mogła już zostać wykonana.' };
    }
  }

  // Pytanie z wyborem (Z-020): zły wybór i druga odpowiedź odpadają przed żetonem.
  // Odmowa dopiero u wykonawcy zużyłaby zgodę i zabrała pytanie z listy klienta.
  const pytanie = maWyborOdpowiedzi(proposal.kind);
  if (pytanie) {
    if (proposal.status === 'done') return { ok: false, reason: 'blocked', message: ANSWERED_REFUSAL };
    if (proposal.status === 'executing') {
      return { ok: false, reason: 'blocked', message: 'Odpowiedź na to pytanie jest właśnie zapisywana. Odśwież za chwilę.' };
    }
    if (proposal.status !== 'open' && proposal.status !== 'approved') {
      return { ok: false, reason: 'expired', message: 'To pytanie jest już nieaktualne.' };
    }
    if (!wybranaOdpowiedz(proposal.payload, input)) {
      return { ok: false, reason: 'blocked', message: 'Wybierz jedną z odpowiedzi.' };
    }
  }

  const zBiura = (RODZAJE_PYTAN_DO_KLIENTA as readonly string[]).includes(proposal.kind) ? await odpowiedzZBiura(tenantId, user.id) : null;

  let approvalId: string;
  try {
    approvalId = await createApproval({
      proposalId: id,
      tenantId,
      userId: user.id,
      snapshot: {
        approvalVersion: 1,
        proposalVersion: expectedVersion,
        operationHash: approvalOperationHash(expectedVersion, input),
        title: proposal.title,
        body: proposal.body,
        kind: proposal.kind,
        payload: proposal.payload,
        // Co klient wpisał albo zaznaczył, klikając.
        input: input ?? null,
        clickedAt: new Date().toISOString(),
        // Z-161: czy odpowiedziała osoba z biura firmy, według składu biura z tej chwili.
        ...(zBiura !== null && { zBiura }),
      },
    });
  } catch {
    // Żeton już istnieje i jest zużyty — czyli ktoś kliknął przed nami.
    return {
      ok: false,
      reason: 'blocked',
      message: IN_PROGRESS_REFUSAL,
    };
  }

  let zamknela = false;
  const result = await executeProposal({
    proposalId: id,
    tenantId,
    userId: user.id,
    approvalId,
    proposalVersion: expectedVersion,
    input,
    tylkoZeStanu: options.fromStatus,
    poZamknieciu: () => {
      zamknela = true;
    },
  });

  revalidatePath('/flo');
  revalidatePath('/dashboard');
  // „ok” bez zamknięcia: zapisana jest inna odpowiedź.
  if (pytanie && result.ok && !zamknela) {
    return { ok: false, reason: 'blocked', message: ANSWERED_REFUSAL };
  }
  return result;
}
