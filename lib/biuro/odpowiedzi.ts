/**
 * Sekcja „Odpowiedzi klienta” w „Miesiącu klienta” (Z-034): które pytania czekają
 * i co klient odpowiedział. Tylko odczyt.
 * Odpowiedź, którą dała osoba z biura, ma znak `zBiura` (Z-161). Rozstrzyga zapis przy zgodzie z chwili odpowiedzi, więc
 * późniejsze przyjście albo odejście z biura znaku nie zmienia. Odrzucenie („Nie mam tego dokumentu”, „Pytaj za każdym
 * razem”) nie ma zgody, więc przy nim liczy się obecny skład biura; nie zapisuje ono też nic w kosztach ani w podatkach.
 *
 * Czekają wszystkie otwarte pytania firmy, bez względu na miesiąc na ekranie.
 * Odpowiedzi są wszystkie od pierwszego dnia miesiąca na ekranie (czas polski), więc pytanie nie znika
 * po odpowiedzi także wtedy, gdy samo jest z późniejszego miesiąca (Z-124). Miesiąc stoi przy każdym.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { czytajNazwy, czytajPolaczoneKopie, otworzKlienta, zKosztami, type KosztKarty } from '@/lib/biuro/miesiac-klienta-dane';
import { miesiacPytania, napisZTelefonu, opisPytania, trescPytania, type OpisPytania } from '@/lib/biuro/tresc-pytania';
import { czytajZgody, odpowiedzZeZgody, zgodaZamkniecia, type Zgoda } from '@/lib/biuro/zgody-odpowiedzi';
import type { FloDismissedReason, FloProposalRow } from '@/lib/flo/db-types';
import { czyPytanieDoKlienta, czytajZgodyPrzerwanych, jakbyZUwaga, NIE_WIEM, RODZAJE_PYTAN_DO_KLIENTA, STANY_CZEKAJACE } from '@/lib/flo/functions/pytanie-klienta';
import { maWyborOdpowiedzi, toProposalView } from '@/lib/flo/proposals';
import { warsawMidnightIso } from '@/lib/format/warsaw-date';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { readAllById } from '@/lib/pagination/keyset';
import type { FloAction } from '@/types/flo';

/** Pytanie i szczegóły, które widział klient (`opisPytania`). */
interface Pytanie extends OpisPytania {
  /** Id karty. */
  id: string;
  /** RRRR-MM według `miesiacPytania`. */
  miesiac: string;
}

export interface CzekajacePytanie extends Pytanie {
  /** Chwila zadania pytania. */
  od: string;
  /** Pytanie o brakujący dokument: zamyka je też oznaczenie „Dokumenty kompletne” za jego miesiąc. */
  zamykaKomplet: boolean;
}

export interface OdpowiedzKlienta extends Pytanie {
  /** Słowa z przycisku; `null`, gdy zapis zgody nie mówi, co klient wybrał. */
  odpowiedz: string | null;
  nieWiem: boolean;
  kto: string;
  /** Odpowiedziała osoba, która pracuje w tym biurze (Z-161). */
  zBiura?: true;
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
      czytajOdpowiedzi(otwarty.client, otwarty.biuroId, tenantId, miesiac, teraz),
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
    let q = client.from('flo_proposals').select('*').eq('tenant_id', tenantId).in('status', status === 'open' ? [...STANY_CZEKAJACE] : [status]).in('kind', [...RODZAJE_PYTAN_DO_KLIENTA]);
    if (od) q = q.gte(od.kolumna, od.chwila);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
}

async function czytajCzekajace(client: SupabaseClient, tenantId: string, teraz: Date): Promise<CzekajacePytanie[]> {
  const karty = await zKosztami(client, tenantId, await czytajKarty(client, tenantId, 'open'));
  const zgody = await czytajZgodyPrzerwanych(client, tenantId, karty.map(({ karta }) => karta));
  // Połączona kopia rozstrzyga tylko przy `expense.review`.
  const kopie = karty.some(({ karta }) => karta.kind === 'expense.review') ? await czytajPolaczoneKopie(client, tenantId) : new Map<string, string>();
  return karty
    .filter(({ karta, koszt }) => czyPytanieDoKlienta(karta, koszt && { ...koszt, polaczonaKopia: kopie.has(koszt.id) }, teraz, zgody.get(karta.id)))
    .map(({ karta, koszt }) => ({ id: karta.id, ...opisPytania(karta, koszt), miesiac: miesiacPytania(karta, koszt), od: karta.created_at, zamykaKomplet: karta.kind === 'expense.missing' }))
    .sort((a, b) => Date.parse(a.od) - Date.parse(b.od));
}

type Przycisk = (akcja: FloAction) => boolean;

/**
 * Odrzucenia, które są odpowiedzią klienta, i przycisk, którym się je daje (`components/flo/thread-client.tsx`).
 * `slowa` są dla karty bez takiego przycisku.
 */
const ODRZUCENIA: Partial<Record<FloDismissedReason, { przycisk: Przycisk; slowa: string }>> = {
  not_now: { przycisk: (a) => a.intent === 'dismiss' || a.intent === 'snooze', slowa: 'Nie teraz' },
  never: { przycisk: (a) => a.intent === 'mute' && a.scope !== 'subject', slowa: 'Nigdy więcej takich' },
  never_subject: { przycisk: (a) => a.intent === 'mute' && a.scope === 'subject', slowa: 'Nie mam tych dokumentów' },
  silence_subject: { przycisk: (a) => a.intent === 'dismiss', slowa: 'Pytaj za każdym razem' },
};

/**
 * Które z podanych osób pracują w tym biurze. Sesja pracownika widzi w RLS wszystkie osoby swojego biura, nie tylko siebie
 * (`biuro_pracownicy_select`, 00243: `biuro_id IN (SELECT moje_biura())`; test na bazie w `rls-biuro-odpowiedzi`). Błąd odczytu rzuca.
 */
async function osobyZBiura(client: SupabaseClient, biuroId: string, osoby: string[]): Promise<ReadonlySet<string>> {
  if (osoby.length === 0) return new Set();
  const wiersze = await readAllByIdInList<{ id: string; user_id: string }>('osoby z biura', osoby, (ids, afterId, limit) => {
    let q = client.from('biuro_pracownicy').select('id, user_id').eq('biuro_id', biuroId).in('user_id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Set(wiersze.map((w) => w.user_id));
}

async function czytajOdpowiedzi(client: SupabaseClient, biuroId: string, tenantId: string, miesiac: string, teraz: Date): Promise<OdpowiedzKlienta[]> {
  const chwila = warsawMidnightIso(`${miesiac}-01`);
  const [wykonane, odrzucone] = await Promise.all([
    czytajKarty(client, tenantId, 'done', { kolumna: 'executed_at', chwila }),
    czytajKarty(client, tenantId, 'dismissed', { kolumna: 'dismissed_at', chwila }),
  ]);
  const zamkniete = [...wykonane, ...odrzucone.filter((k) => k.dismissed_reason !== null && k.dismissed_reason in ODRZUCENIA)];
  const pytania = (await zKosztami(client, tenantId, zamkniete)).filter(({ karta, koszt }) => bylaPytaniem(karta, koszt, teraz));

  const zgody = await czytajZgody(client, tenantId, pytania.flatMap(({ karta }) => (karta.status === 'done' ? [karta.id] : [])));
  const wpisy = pytania.map(({ karta, koszt }) => {
    const zgoda = zgodaZamkniecia(karta, zgody);
    const wykonana = karta.status === 'done';
    return {
      karta,
      koszt,
      osoba: wykonana ? (zgoda?.user_id ?? karta.approved_by) : (karta.dismissed_by ?? null),
      kiedy: (wykonana ? karta.executed_at : karta.dismissed_at)!,
      zapisane: wykonana ? zgoda?.zBiura : undefined,
      wybor: wykonana ? slowaZgody(karta, zgoda) : { slowa: slowaOdrzucenia(karta), nieWiem: false },
    };
  });

  const osoby = wpisy.flatMap(({ osoba }) => osoba ?? []);
  const [nazwy, zBiura] = await Promise.all([czytajNazwy(client, osoby), osobyZBiura(client, biuroId, osoby)]);
  return wpisy
    .map(({ karta, koszt, osoba, kiedy, wybor, zapisane }) => ({
      id: karta.id,
      ...opisPytania(karta, koszt),
      miesiac: miesiacPytania(karta, koszt),
      odpowiedz: wybor.slowa,
      nieWiem: wybor.nieWiem,
      kto: osoba === null ? 'Konto usunięte' : (nazwy.get(osoba) ?? 'Osoba spoza firmy'),
      ...((typeof zapisane === 'boolean' ? zapisane : osoba !== null && zBiura.has(osoba)) && { zBiura: true as const }),
      kiedy,
    }))
    .sort((a, b) => Number(b.nieWiem) - Number(a.nieWiem) || Date.parse(b.kiedy) - Date.parse(a.kiedy));
}

/**
 * Zamknięta karta pyta jak otwarta. Połączenie kosztu z fakturą z KSeF pomijamy:
 * mogło przyjść po odpowiedzi, a ta ma zostać na liście. Tak samo każda
 * odpowiedź przy koszcie bez uwag, choć od Z-162 to już nie jest pytanie: klient coś zdecydował,
 * więc biuro ma to widzieć bez względu na to, kiedy powstała karta.
 */
function bylaPytaniem(karta: FloProposalRow, koszt: KosztKarty | null, teraz: Date): boolean {
  return czyPytanieDoKlienta(
    { ...jakbyZUwaga(karta), status: 'open', expires_at: new Date(teraz.getTime() + 1).toISOString() },
    koszt && { ...koszt, ksef_invoice_id: null, is_reviewed: false, polaczonaKopia: false },
    teraz,
  );
}

/**
 * Przy karcie z listą odpowiedzi słowa są w migawce zgody. Przy pozostałych zgoda z telefonu ma id odpowiedzi
 * („Zawsze tak” nie tworzy reguły, Z-052), a bez niego klient kliknął na stronie główny przycisk karty.
 */
function slowaZgody(karta: FloProposalRow, zgoda: Zgoda | undefined): { slowa: string | null; nieWiem: boolean } {
  if (maWyborOdpowiedzi(karta.kind)) {
    const wybrana = odpowiedzZeZgody(zgoda);
    return { slowa: wybrana?.label ?? null, nieWiem: wybrana?.id === NIE_WIEM.id };
  }
  const zTelefonu = napisZTelefonu(zgoda?.input?.value);
  if (zTelefonu) return { slowa: zTelefonu, nieWiem: false };
  const glowny = toProposalView(karta)?.primary;
  return { slowa: glowny?.intent === 'approve' ? glowny.label : null, nieWiem: false };
}

function slowaOdrzucenia(karta: FloProposalRow): string | null {
  const odrzucenie = karta.dismissed_reason && ODRZUCENIA[karta.dismissed_reason];
  if (!odrzucenie) return null;
  // Tę odpowiedź wysyła tylko telefon, a karta na stronie nie ma dla niej przycisku.
  if (karta.kind === 'expense.missing' && karta.dismissed_reason === 'never_subject') {
    const napis = trescPytania(karta, null)?.odpowiedzi?.[0]?.etykieta;
    if (napis) return napis;
  }
  return toProposalView(karta)?.secondary.find(odrzucenie.przycisk)?.label ?? odrzucenie.slowa;
}
