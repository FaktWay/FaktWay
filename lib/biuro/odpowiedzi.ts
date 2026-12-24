/**
 * Sekcja „Odpowiedzi klienta” w „Miesiącu klienta” (Z-034): które pytania czekają
 * i co klient odpowiedział. Tylko odczyt: biuro nie odpowiada za klienta.
 *
 * Czekają wszystkie otwarte pytania firmy, bez względu na miesiąc na ekranie.
 * Odpowiedzi są od pierwszego dnia miesiąca na ekranie (czas polski), na pytania
 * z tego miesiąca i wcześniejszych, więc pytanie nie znika po odpowiedzi.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { czytajPolaczoneKopie, miesiacPytania, otworzKlienta, zKosztami } from '@/lib/biuro/miesiac-klienta-dane';
import type { FloApprovalRow, FloDismissedReason, FloProposalRow } from '@/lib/flo/db-types';
import { czyPytanieDoKlienta, NIE_WIEM, RODZAJE_PYTAN_DO_KLIENTA, wybranaOdpowiedz } from '@/lib/flo/functions/pytanie-klienta';
import { maWyborOdpowiedzi, toProposalView } from '@/lib/flo/proposals';
import { warsawMidnightIso } from '@/lib/format/warsaw-date';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { readAllById } from '@/lib/pagination/keyset';
import type { FloAction, FloApproveInput } from '@/types/flo';

interface Pytanie {
  /** Id karty. */
  id: string;
  /** Tytuł karty, który widział klient. */
  pytanie: string;
  /** RRRR-MM według `miesiacPytania`. */
  miesiac: string;
}

export interface CzekajacePytanie extends Pytanie {
  /** Chwila zadania pytania. */
  od: string;
}

export interface OdpowiedzKlienta extends Pytanie {
  /** Słowa z przycisku; `null`, gdy zapis zgody nie mówi, co klient wybrał. */
  odpowiedz: string | null;
  nieWiem: boolean;
  kto: string;
  kiedy: string;
}

export interface OdpowiedziKlienta {
  /** Od najdłużej czekającego. */
  czekaja: CzekajacePytanie[];
  /** Najpierw „Nie wiem, zapytaj biuro”, potem od najnowszej. */
  odpowiedzi: OdpowiedzKlienta[];
}

export type WynikOdpowiedzi = { ok: true; dane: OdpowiedziKlienta } | { ok: false; powod: 'brak_dostepu' | 'odczyt' };

/** `miesiac` po `miesiacBiura`; flagę panelu sprawdza strona i akcja. */
export async function czytajOdpowiedziKlienta(tenantId: string, miesiac: string, teraz: Date = new Date()): Promise<WynikOdpowiedzi> {
  const otwarty = await otworzKlienta(tenantId);
  if (!otwarty.ok) return otwarty;
  try {
    const [czekaja, odpowiedzi] = await Promise.all([
      czytajCzekajace(otwarty.client, tenantId, teraz),
      czytajOdpowiedzi(otwarty.client, tenantId, miesiac, teraz),
    ]);
    return { ok: true, dane: { czekaja, odpowiedzi } };
  } catch (e) {
    console.error('[biuro] odpowiedzi klienta:', e instanceof Error ? e.message : e);
    return { ok: false, powod: 'odczyt' };
  }
}

/** Karty rodzajów, które bywają pytaniem; `od` ogranicza zamknięte do chwili zamknięcia. */
function czytajKarty(
  client: SupabaseClient,
  tenantId: string,
  status: 'open' | 'done' | 'dismissed',
  od?: { kolumna: 'executed_at' | 'dismissed_at'; chwila: string },
): Promise<FloProposalRow[]> {
  return readAllById<FloProposalRow>(`pytania ${status}`, (afterId, limit) => {
    let q = client.from('flo_proposals').select('*').eq('tenant_id', tenantId).eq('status', status).in('kind', [...RODZAJE_PYTAN_DO_KLIENTA]);
    if (od) q = q.gte(od.kolumna, od.chwila);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
}

async function czytajCzekajace(client: SupabaseClient, tenantId: string, teraz: Date): Promise<CzekajacePytanie[]> {
  const karty = await zKosztami(client, tenantId, await czytajKarty(client, tenantId, 'open'));
  // Połączona kopia rozstrzyga tylko przy `expense.review`.
  const kopie = karty.some(({ karta }) => karta.kind === 'expense.review') ? await czytajPolaczoneKopie(client, tenantId) : new Map<string, string>();
  return karty
    .filter(({ karta, koszt }) => czyPytanieDoKlienta(karta, koszt && { ...koszt, polaczonaKopia: kopie.has(koszt.id) }, teraz))
    .map(({ karta, koszt }) => ({ id: karta.id, pytanie: karta.title, miesiac: miesiacPytania(karta, koszt), od: karta.created_at }))
    .sort((a, b) => Date.parse(a.od) - Date.parse(b.od));
}

type Przycisk = (akcja: FloAction) => boolean;

/**
 * Odrzucenia, które są odpowiedzią klienta, i przycisk, którym się je daje (`components/flo/thread-client.tsx`).
 * `slowa` są dla karty bez takiego przycisku: `never_subject` wysyła telefon przy brakującym dokumencie (Z-007).
 */
const ODRZUCENIA: Partial<Record<FloDismissedReason, { przycisk: Przycisk; slowa: string }>> = {
  not_now: { przycisk: (a) => a.intent === 'dismiss' || a.intent === 'snooze', slowa: 'Nie teraz' },
  never: { przycisk: (a) => a.intent === 'mute' && a.scope !== 'subject', slowa: 'Nigdy więcej takich' },
  never_subject: { przycisk: (a) => a.intent === 'mute' && a.scope === 'subject', slowa: 'Nie mam tych dokumentów' },
  silence_subject: { przycisk: (a) => a.intent === 'dismiss', slowa: 'Pytaj za każdym razem' },
};

type Zgoda = Pick<FloApprovalRow, 'id' | 'proposal_id' | 'user_id' | 'consumed_at'> & { input: FloApproveInput | null; odpowiedzi: unknown };

async function czytajOdpowiedzi(client: SupabaseClient, tenantId: string, miesiac: string, teraz: Date): Promise<OdpowiedzKlienta[]> {
  const chwila = warsawMidnightIso(`${miesiac}-01`);
  const [wykonane, odrzucone] = await Promise.all([
    czytajKarty(client, tenantId, 'done', { kolumna: 'executed_at', chwila }),
    czytajKarty(client, tenantId, 'dismissed', { kolumna: 'dismissed_at', chwila }),
  ]);
  const zamkniete = [...wykonane, ...odrzucone.filter((k) => k.dismissed_reason !== null && k.dismissed_reason in ODRZUCENIA)];
  const pytania = (await zKosztami(client, tenantId, zamkniete)).filter(
    ({ karta, koszt }) => bylaPytaniem(karta, koszt, teraz) && miesiacPytania(karta, koszt) <= miesiac,
  );

  const zgody = await czytajZgody(client, tenantId, pytania.flatMap(({ karta }) => (karta.status === 'done' ? [karta.id] : [])));
  const wpisy = pytania.map(({ karta, koszt }) => {
    // `executeProposal` zużywa zgodę i zamyka kartę z tym samym czasem, więc zgoda z innej próby nie pasuje.
    const zgoda = zgody.find((z) => z.proposal_id === karta.id && chwilaMs(z.consumed_at) === chwilaMs(karta.executed_at));
    const wykonana = karta.status === 'done';
    return {
      karta,
      koszt,
      osoba: wykonana ? (zgoda?.user_id ?? karta.approved_by) : (karta.dismissed_by ?? null),
      kiedy: (wykonana ? karta.executed_at : karta.dismissed_at)!,
      wybor: wykonana ? slowaZgody(karta, zgoda) : { slowa: slowaOdrzucenia(karta), nieWiem: false },
    };
  });

  const nazwy = await czytajNazwy(client, wpisy.flatMap(({ osoba }) => osoba ?? []));
  return wpisy
    .map(({ karta, koszt, osoba, kiedy, wybor }) => ({
      id: karta.id,
      pytanie: karta.title,
      miesiac: miesiacPytania(karta, koszt),
      odpowiedz: wybor.slowa,
      nieWiem: wybor.nieWiem,
      kto: osoba === null ? 'Konto usunięte' : (nazwy.get(osoba) ?? 'Osoba spoza firmy'),
      kiedy,
    }))
    .sort((a, b) => Number(b.nieWiem) - Number(a.nieWiem) || Date.parse(b.kiedy) - Date.parse(a.kiedy));
}

const chwilaMs = (chwila: string | null) => (chwila === null ? null : Date.parse(chwila));

/**
 * Zamknięta karta pyta jak otwarta. Połączenie kosztu z fakturą z KSeF pomijamy:
 * mogło przyjść po odpowiedzi, a ta ma zostać na liście.
 */
function bylaPytaniem(karta: FloProposalRow, koszt: { id: string; source: string } | null, teraz: Date): boolean {
  return czyPytanieDoKlienta(
    { ...karta, status: 'open', expires_at: new Date(teraz.getTime() + 1).toISOString() },
    koszt && { ...koszt, ksef_invoice_id: null, polaczonaKopia: false },
    teraz,
  );
}

async function czytajZgody(client: SupabaseClient, tenantId: string, karty: string[]): Promise<Zgoda[]> {
  return readAllByIdInList<Zgoda>('zgody na odpowiedzi', karty, (ids, afterId, limit) => {
    let q = client
      .from('flo_approvals')
      .select('id, proposal_id, user_id, consumed_at, input:snapshot->input, odpowiedzi:snapshot->payload->odpowiedzi')
      .eq('tenant_id', tenantId)
      .in('proposal_id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<{ data: Zgoda[] | null; error: { message: string } | null }>;
  });
}

/** Przy karcie z listą odpowiedzi słowa są w migawce zgody, przy pozostałych to główny przycisk karty. */
function slowaZgody(karta: FloProposalRow, zgoda: Zgoda | undefined): { slowa: string | null; nieWiem: boolean } {
  if (maWyborOdpowiedzi(karta.kind)) {
    const wybrana = zgoda ? wybranaOdpowiedz({ odpowiedzi: zgoda.odpowiedzi }, zgoda.input ?? undefined) : null;
    return { slowa: wybrana?.label ?? null, nieWiem: wybrana?.id === NIE_WIEM.id };
  }
  const glowny = toProposalView(karta)?.primary;
  return { slowa: glowny?.intent === 'approve' ? glowny.label : null, nieWiem: false };
}

function slowaOdrzucenia(karta: FloProposalRow): string | null {
  const odrzucenie = karta.dismissed_reason && ODRZUCENIA[karta.dismissed_reason];
  if (!odrzucenie) return null;
  return toProposalView(karta)?.secondary.find(odrzucenie.przycisk)?.label ?? odrzucenie.slowa;
}

/** RLS oddaje osoby, które mają wspólną aktywną firmę z zalogowanym (00058). */
async function czytajNazwy(client: SupabaseClient, osoby: string[]): Promise<Map<string, string>> {
  const wiersze = await readAllByIdInList<{ id: string; name: string | null }>('osoby', osoby, (ids, afterId, limit) => {
    let q = client.from('users').select('id, name').in('id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Map(wiersze.map((w) => [w.id, w.name?.trim() || 'Osoba bez nazwy']));
}
