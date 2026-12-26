import 'server-only';

import type { NextResponse } from 'next/server';
import { z } from 'zod';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import { ID_ODPOWIEDZI, type OdpowiedzNaPytanieOdpowiedz } from '@/lib/api/mobile/kontrakt-pytania';
import { czyPytaniaWlaczone, czytajPytania, mozeOdpowiadac } from '@/lib/api/mobile/pytania';
import { mobileError, mobileJson, MobileUpstreamError } from '@/lib/api/mobile/responses';
import { readJsonBody } from '@/lib/api/mobile/tresc';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { isApprovalVersion, proposalApprovalVersion } from '@/lib/flo/approval-version';
import { approveFloProposal, IN_PROGRESS_REFUSAL, mayApproveProposal, type ApprovalActor } from '@/lib/flo/approve-proposal';
import { floDb, type FloCardDecision, type FloProposalRow } from '@/lib/flo/db-types';
import { dismissFloProposal } from '@/lib/flo/dismiss-proposal';
import { KIND_DISABLED_MESSAGE } from '@/lib/flo/execute';
import { daneZgody, domykaZgode, RODZAJE_PYTAN_DO_KLIENTA, zgodaZChwili, type ZgodaKarty } from '@/lib/flo/functions/pytanie-klienta';
import { isKindEnabledForTenant } from '@/lib/flo/kind-switch';
import { maWyborOdpowiedzi } from '@/lib/flo/proposals';
import { isUuid } from '@/lib/supabase/active-org';
import { isFloProposalKind } from '@/types/flo';

/**
 * Odpowiedź klienta na pytanie od biura (Z-052). Przyjmuje tylko to, co klient widzi
 * na liście z Z-007 (`czytajPytania`): to samo pytanie, ta sama wersja, id z listy.
 *
 * Osoba z biura firmy nie odpowiada tu za klienta, także jako właściciel tej firmy (Z-161, `mozeOdpowiadac`).
 * Reguła dotyczy tylko aplikacji. Karty agenta na stronie celowo zostają bez niej: to ekran prowadzącego firmę, a nie
 * pytania od biura. Odpowiedź osoby z biura na stronie ma w panelu znak `zBiura`, więc nie udaje odpowiedzi klienta.
 *
 * Odczyt tokenem telefonu (RLS). Zapis tą samą drogą co na stronie: zgoda przez
 * `approveFloProposal`, a „Nie mam dokumentów” i „Pytaj za każdym razem” przez
 * `dismissFloProposal`.
 *
 * Ponowienie po zerwanym połączeniu: o wyniku rozstrzyga karta, nie to, kto wygrał.
 * Zamknięta z tą samą odpowiedzią daje 200 bez zapisu, z inną albo po zmianie treści 409.
 */

type Karta = FloProposalRow;

const BRAK = 'Nie ma takiego pytania w wybranej firmie. Odśwież listę pytań.';
const ZAMKNIETE = 'To pytanie ma już odpowiedź albo jest nieaktualne. Odśwież listę pytań.';
const ZMIENIONE = 'To pytanie zmieniło się w międzyczasie. Odśwież listę i odpowiedz jeszcze raz.';
const NIEZAPISANA = 'Odpowiedź się nie zapisała. Spróbuj ponownie za chwilę.';
const ZAPISYWANA = 'Odpowiedź na to pytanie jest właśnie zapisywana. Odśwież listę za chwilę.';
const ODPOWIADA_KLIENT = 'Na pytania od biura odpowiada klient, więc osoba z biura nie może odpowiedzieć za niego.';
const WYLACZONE = 'Odpowiadanie na pytania od biura jest teraz wyłączone.';

const zadanieSchema = z.object({ wersja: z.string().refine(isApprovalVersion), odpowiedz: z.string().min(1).max(200) }).strict();

/** Odpowiedzi, które zamykają kartę bez zgody, i decyzja, którą zapisują. */
const BEZ_ZGODY: Partial<Record<string, Exclude<FloCardDecision, 'accepted'>>> = {
  [ID_ODPOWIEDZI.nieMamDokumentow]: 'never_subject',
  [ID_ODPOWIEDZI.pytajZaKazdymRazem]: 'silence_subject',
};

/** Ile czekamy na wynik równoległego żądania; telefon przerywa po 15 s. */
const CZEKAJ_MS = 3_000;
const KROK_MS = 100;
const poczekaj = () => new Promise((dalej) => setTimeout(dalej, KROK_MS));

async function czytajKarte({ db }: MobileCaller, tenantId: string, id: string): Promise<Karta | null> {
  const { data, error } = await db.from('flo_proposals').select('*').eq('tenant_id', tenantId).eq('id', id).maybeSingle();
  if (error) throw new MobileUpstreamError('biuro.pytania.karta');
  const karta = data as Karta | null;
  return karta && (RODZAJE_PYTAN_DO_KLIENTA as readonly string[]).includes(karta.kind) ? karta : null;
}

async function zgodyKarty({ db }: MobileCaller, karta: Karta): Promise<ZgodaKarty[]> {
  const { data, error } = await db
    .from('flo_approvals')
    .select('id, consumed_at, snapshot')
    .eq('tenant_id', karta.tenant_id)
    .eq('proposal_id', karta.id);
  if (error) throw new MobileUpstreamError('biuro.pytania.zgoda');
  return data as ZgodaKarty[];
}

/** Id odpowiedzi, z którą zamknięto kartę, także na stronie. `null`: zamknęło ją coś innego. */
async function zapisanaOdpowiedz(caller: MobileCaller, karta: Karta): Promise<string | null> {
  if (karta.status === 'dismissed') {
    if (karta.kind === 'expense.missing' && karta.dismissed_reason === 'never_subject') return ID_ODPOWIEDZI.nieMamDokumentow;
    if (karta.kind === 'expense.rule' && karta.dismissed_reason === 'silence_subject') return ID_ODPOWIEDZI.pytajZaKazdymRazem;
    return null;
  }
  if (karta.status !== 'done') return null;
  if (karta.kind === 'expense.review') return ID_ODPOWIEDZI.zgadzaSie;
  if (karta.kind === 'expense.rule') return ID_ODPOWIEDZI.zawszeTak;
  if (!maWyborOdpowiedzi(karta.kind)) return null;
  const zgoda = zgodaZChwili(await zgodyKarty(caller, karta), karta.executed_at);
  return (zgoda && daneZgody(zgoda).value) ?? null;
}

/**
 * Karta `approved`: zgoda jest, a wykonanie nie doszło do końca (`flo.tick` podnosi
 * tak przerwane). Ta sama odpowiedź ją domyka, zamiast czekać na termin karty; którą zgodę wolno, mówi `domykaZgode`.
 *
 * `approved` nie jest stanem przejściowym zgody: `executeProposal` przejmuje kartę z `open` od razu
 * do `executing`, więc równoległe żądanie widzi „w toku” i czeka. Pytanie z wyborem wraca do `open`.
 */
async function doDokonczenia(caller: MobileCaller, karta: Karta, odpowiedz: string): Promise<boolean> {
  return karta.status === 'approved' && domykaZgode(karta, await zgodyKarty(caller, karta), odpowiedz);
}

/** Wyłącznik agenta i rodzaju, sprawdzany przed zgodą: wykonawca odmówiłby dopiero po jej zapisie. */
async function rodzajWlaczony(karta: Karta, tenantId: string): Promise<boolean> {
  if (!isFloProposalKind(karta.kind)) return false;
  try {
    return (await isKindEnabledForTenant(karta.kind, tenantId, floDb(), () => getGlobalFlagForExecution('killFloAgent'))).enabled;
  } catch {
    throw new MobileUpstreamError('biuro.pytania.wylacznik');
  }
}

type Zapis = 'zapisana' | 'w_toku' | 'wylaczona' | 'odmowa' | 'blad';

async function zapisz(actor: ApprovalActor, karta: Karta, wersja: string, odpowiedz: string): Promise<Zapis> {
  try {
    const decyzja = BEZ_ZGODY[odpowiedz];
    if (decyzja) return (await dismissFloProposal(actor, karta.id, decyzja, karta)).ok ? 'zapisana' : 'odmowa';
    const wynik = await approveFloProposal(actor, karta.id, wersja, { value: odpowiedz }, {
      // Zgoda ze strony mogła wejść po naszym odczycie i czekać na ponowienie.
      fromStatus: karta.status === 'approved' ? 'approved' : 'open',
    });
    if (wynik.ok) return 'zapisana';
    if (wynik.message === KIND_DISABLED_MESSAGE) return 'wylaczona';
    return wynik.message === IN_PROGRESS_REFUSAL ? 'w_toku' : 'odmowa';
  } catch (error) {
    // Zapis mógł wejść mimo błędu: rozstrzyga ponowny odczyt karty.
    console.error('[api.mobile.pytania] zapis odpowiedzi:', error instanceof Error ? error.message : 'nieznany błąd');
    return 'blad';
  }
}

/** `POST /api/mobile/v1/biuro/pytania/{id}/odpowiedz`. */
export async function answerQuestionFromMobile(caller: MobileCaller, pytanieId: string, request: Request): Promise<NextResponse> {
  if (!caller.org) throw new Error('Trasa odpowiedzi na pytanie bez firmy (org: required)');
  const { headers, org } = caller;
  const odmowa = (status: number, kod: Parameters<typeof mobileError>[1], opis: string) => mobileError(status, kod, opis, headers);
  const sukces = (juzBylo: boolean) => mobileJson({ zapisana: true, juzBylo } satisfies OdpowiedzNaPytanieOdpowiedz, 200, headers);

  if (!isUuid(pytanieId)) return odmowa(404, 'not_found', BRAK);
  const id = pytanieId.toLowerCase();
  if (!(await czyPytaniaWlaczone(caller, org.tenantId))) return odmowa(422, 'question_refused', WYLACZONE);
  if (!mayApproveProposal(org.role)) return odmowa(403, 'forbidden', 'Na pytania od biura odpowiada właściciel albo administrator firmy.');
  if (!(await mozeOdpowiadac(caller))) return odmowa(403, 'forbidden', ODPOWIADA_KLIENT);
  const tresc = await readJsonBody(request, headers, { maxBytes: 10_000, tooLarge: 'Treść jest za długa do wysłania z telefonu.' });
  if (!tresc.ok) return tresc.response;
  const zadanie = zadanieSchema.safeParse(tresc.value);
  if (!zadanie.success) return odmowa(400, 'invalid_request', 'Treść żądania nie pasuje do kontraktu. Zaktualizuj aplikację FaktWay.');
  const { wersja, odpowiedz } = zadanie.data;
  const actor: ApprovalActor = { tenantId: org.tenantId, userId: caller.user.id, role: org.role };

  // `performance.now`, bo to pomiar czekania, a nie data.
  const koniec = performance.now() + CZEKAJ_MS;
  let proba: Zapis | null = null;
  for (;;) {
    const karta = await czytajKarte(caller, org.tenantId, id);
    if (!karta) return odmowa(404, 'not_found', BRAK);

    const wykonywana = karta.status === 'executing';
    const zamknieta = !['open', 'approved', 'executing'].includes(karta.status);
    // Także po własnej próbie i przy zamkniętej: odpowiedź dotyczyła treści, której już nie ma.
    if (proposalApprovalVersion(karta) !== wersja) return odmowa(409, 'question_closed', zamknieta ? ZAMKNIETE : ZMIENIONE);
    if (karta.status !== 'open' && !wykonywana && !(await doDokonczenia(caller, karta, odpowiedz))) {
      const zapisana = await zapisanaOdpowiedz(caller, karta);
      return zapisana === odpowiedz ? sukces(true) : odmowa(409, 'question_closed', ZAMKNIETE);
    }
    // Własna próba nieudana, a karta dalej bez odpowiedzi.
    if (proba === 'blad' || (proba === 'odmowa' && !wykonywana)) return odmowa(503, 'service_unavailable', wykonywana ? ZAPISYWANA : NIEZAPISANA);
    if (wykonywana || proba === 'w_toku') {
      if (performance.now() >= koniec) return odmowa(503, 'service_unavailable', ZAPISYWANA);
      await poczekaj();
      proba = null;
      continue;
    }

    if (karta.status === 'open') {
      const teraz = new Date();
      const [pytanie] = await czytajPytania(caller, org.tenantId, teraz, id).catch((error: unknown) => {
        console.error('[api.mobile.pytania] odczyt pytania:', error instanceof Error ? error.message : 'nieznany błąd');
        throw new MobileUpstreamError('biuro.pytania');
      });
      if (!pytanie) {
        if (!(Date.parse(karta.expires_at) > teraz.getTime())) return odmowa(409, 'question_closed', ZAMKNIETE);
        // Zamknięta między dwoma odczytami: rozstrzygnie następny obrót.
        if ((await czytajKarte(caller, org.tenantId, id))?.status !== 'open') continue;
        return odmowa(404, 'not_found', BRAK);
      }
      if (pytanie.wersja !== wersja) return odmowa(409, 'question_closed', ZMIENIONE);
      if (!pytanie.odpowiedzi.some((o) => o.id === odpowiedz)) {
        return odmowa(422, 'question_refused', 'Tej odpowiedzi nie ma na liście. Odśwież pytanie i wybierz jedną z podanych.');
      }
    }
    if (!BEZ_ZGODY[odpowiedz] && !(await rodzajWlaczony(karta, org.tenantId))) return odmowa(422, 'question_refused', WYLACZONE);
    proba = await zapisz(actor, karta, wersja, odpowiedz);
    if (proba === 'zapisana') return sukces(false);
    if (proba === 'wylaczona') return odmowa(422, 'question_refused', WYLACZONE);
  }
}
