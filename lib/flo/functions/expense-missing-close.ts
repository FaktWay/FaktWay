/**
 * Pytanie o brakujący dokument znika, gdy dokument jest (Z-151).
 *
 * O tym, że jest, mówi baza, a nie to, co właśnie zapisano: karta traci sprzedawcę tylko wtedy, gdy firma ma koszt
 * od niego z datą wystawienia w miesiącu pytania i dodatnią kwotą (korekta zmniejszająca to nie ten dokument).
 * Pozostałych sprzedawców i termin karta zachowuje, a zmieniona treść ma nową wersję, więc odpowiedź na poprzednią
 * dostaje 409.
 *
 * Karta pamięta, kogo z niej zdjęto (`found`). Zdjęcie bywa odczytane ze złą datą albo nazwą: gdy po poprawce lub
 * usunięciu kosztu dokumentu znowu nie ma, sprzedawca wraca na kartę, a karta zamknięta przez dokument otwiera się
 * do swojego dawnego terminu. Karty po odpowiedzi klienta, po terminie i po „Dokumenty kompletne” nie wracają.
 * Powrót to pytanie, więc obowiązują go te same zasady co nowe (`mogaWrocic`); samo zamykanie o nic nie pyta.
 *
 * Wołają to: zapis kosztu (zdjęcie, skrzynka KSeF, wpis ręczny, poprawka w formularzu), jego usunięcie i poranny
 * przebieg. Ponowienie nic nie zmienia.
 */

import * as Sentry from '@sentry/nextjs';

import { floDb, type FloDbClient, type FloProposalRow } from '@/lib/flo/db-types';
import { isMuted } from '@/lib/flo/decisions';
import {
  buildMissingDocsProposal,
  cardEntries,
  monthsBefore,
  sellerKey,
  sellersFromCard,
  withoutForgotten,
  type MissingDocument,
} from '@/lib/flo/functions/expense-missing';
import { isKindEnabledForTenant } from '@/lib/flo/kind-switch';
import { isUniqueViolation } from '@/lib/flo/proposals';
import { readAllById } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';

const KIND = 'expense.missing' as const;

/** Temat karty: jedno pytanie na miesiąc (RRRR-MM). */
export const missingDocsTopic = (month: string): string => `${KIND}:${month}`;

/** Miesiąc (RRRR-MM), o który pyta karta z tym tematem. */
export const monthOfTopic = (topicKey: string): string => topicKey.slice(KIND.length + 1);

type Karta = Pick<FloProposalRow, 'id' | 'topic_key' | 'status' | 'dismissed_reason' | 'payload' | 'fingerprint' | 'expires_at' | 'created_at'>;

/** Zamknięta, bo dokument się znalazł, a jej termin jeszcze trwa. */
export const closedByDocument = (karta: Pick<Karta, 'status' | 'dismissed_reason' | 'expires_at'>, teraz: Date): boolean =>
  karta.status === 'expired' && karta.dismissed_reason === 'stale' && Date.parse(karta.expires_at) > teraz.getTime();

/** Dwa koszty zapisane naraz zmieniają tę samą kartę: przegrany czyta ją jeszcze raz. */
const PROBY = 3;

/** Zamyka pytanie bez odpowiedzi klienta. Warunek na status chroni przed wyścigiem z klientem, który odpowiada w tej samej sekundzie. */
export async function closeFound(id: string, db: FloDbClient): Promise<boolean> {
  const { data, error } = await db
    .from('flo_proposals')
    .update({ status: 'expired', dismissed_reason: 'stale' })
    .eq('id', id)
    .eq('status', 'open')
    .select('id');
  if (error) throw new Error(error.message);
  return (data ?? []).length > 0;
}

/**
 * Biuro oznaczyło „Dokumenty kompletne”: pytanie o ten miesiąc kończy się tak samo jak po terminie, więc
 * w tym miesiącu już nie wraca, także po cofnięciu oznaczenia. Dotyczy to też karty, którą zamknął wcześniej
 * dokument. Pytania o inne miesiące i innych rodzajów zostają. Zwraca liczbę zamkniętych.
 */
export async function closeCompleteMonth(tenantId: string, month: string, db: FloDbClient = floDb()): Promise<number> {
  const zakoncz = (status: 'open' | 'expired') =>
    db
      .from('flo_proposals')
      .update({ status: 'expired', dismissed_reason: 'auto_expired' })
      .eq('tenant_id', tenantId)
      .eq('topic_key', missingDocsTopic(month))
      .eq('status', status)
      .select('id');
  // Najpierw zamknięte: powrót karty wymaga powodu `stale`, więc od tej chwili żadna z nich się już nie otworzy.
  const zamkniete = await zakoncz('expired');
  const otwarte = await zakoncz('open');
  const error = otwarte.error ?? zamkniete.error;
  if (error) throw new Error(`Nie można zamknąć pytania o dokumenty: ${error.message}`);
  return (otwarte.data ?? []).length;
}

interface Zakup {
  sellerName: string;
  issueDate: string;
}

/**
 * Ta sama kwota i ten sam próg co `isPurchase` w porannym przebiegu: `storedGrossPln` też oddaje `gross_amount`, tylko z walutą.
 * Zakupy firmy z datą wystawienia od pierwszego dnia `od` do końca miesiąca `do_`; bez `do_` do dziś i dalej.
 */
async function zakupy(tenantId: string, od: string, do_?: string): Promise<Zakup[]> {
  const koszty = await readAllById<{ id: string; seller_name: string | null; issue_date: string }>('koszty do pytania o dokument', (afterId, limit) => {
    let q = createAdminClient()
      .from('expenses')
      .select('id, seller_name, issue_date')
      .eq('tenant_id', tenantId)
      .gt('gross_amount', 0)
      .gte('issue_date', `${od}-01`);
    if (do_) q = q.lt('issue_date', `${monthsBefore(do_, -1)}-01`);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return koszty.flatMap((k) => (k.seller_name ? [{ sellerName: k.seller_name, issueDate: k.issue_date }] : []));
}

/** Rok wstecz: tyle samo, ile czyta poranny przebieg. */
const MIESIACE_HISTORII = 12;

/**
 * Których zdjętych sprzedawców wolno znowu dopisać do karty. Zasady nowego pytania: rodzaj włączony i niewyciszony,
 * klient nie powiedział „Nie mam” o tym sprzedawcy, a firma ma od niego jakikolwiek zakup (bez niego to dawna nazwa).
 */
async function mogaWrocic(tenantId: string, bezDokumentu: readonly MissingDocument[], month: string, karty: readonly Karta[], db: FloDbClient, teraz: Date, readGlobalKill?: () => Promise<boolean>): Promise<MissingDocument[]> {
  if (bezDokumentu.length === 0) return [];
  // Ta sama funkcja co przy nowej karcie: najpierw globalny wyłącznik `killFloAgent`, potem rodzaj w tej firmie.
  if (!(await isKindEnabledForTenant(KIND, tenantId, db, readGlobalKill)).enabled || (await isMuted(tenantId, KIND, teraz, db))) return [];
  const historia = await zakupy(tenantId, monthsBefore(month, MIESIACE_HISTORII));
  const odKogo = new Set(historia.map((z) => sellerKey(z.sellerName)));
  const nieMam = karty.filter((k) => k.status === 'dismissed' && k.dismissed_reason === 'never_subject');
  return withoutForgotten(
    bezDokumentu.filter((s) => odKogo.has(sellerKey(s.sellerName))),
    nieMam.map((k) => ({ month: monthOfTopic(k.topic_key), payload: k.payload ?? {} })),
    historia,
  );
}

/**
 * Karta, którą wolno zmienić w tym miesiącu: otwarta, a bez niej najnowsza zamknięta przez dokument, o ile
 * miesiąca nie zakończyło nic innego (odpowiedź klienta, termin, komplet) i nikt teraz na niego nie odpowiada.
 */
function kartaMiesiaca(karty: readonly Karta[], teraz: Date): Karta | null {
  const otwarta = karty.find((k) => k.status === 'open');
  if (otwarta) return otwarta;
  if (karty.some((k) => !(k.status === 'expired' && k.dismissed_reason === 'stale'))) return null;
  const [najnowsza] = [...karty].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return najnowsza && closedByDocument(najnowsza, teraz) ? najnowsza : null;
}

/** Zgadza karty firmy z jej kosztami. Zwraca, ile pytań zostało zamkniętych. */
export async function closeFoundDocs(
  tenantId: string,
  db: FloDbClient = floDb(),
  teraz: Date = new Date(),
  /** Bez niego `isKindEnabledForTenant` czyta `killFloAgent` samo. */
  readGlobalKill?: () => Promise<boolean>,
): Promise<number> {
  let zamkniete = 0;
  for (let proba = 1; proba <= PROBY; proba++) {
    const { data, error } = await db
      .from('flo_proposals')
      .select('id, topic_key, status, dismissed_reason, payload, fingerprint, expires_at, created_at')
      .eq('tenant_id', tenantId)
      .eq('kind', KIND);
    if (error) throw new Error(`Nie można odczytać pytań o dokumenty: ${error.message}`);
    const karty = (data ?? []) as Karta[];

    let przegrane = 0;
    for (const temat of new Set(karty.map((k) => k.topic_key))) {
      const miesiac = karty.filter((k) => k.topic_key === temat);
      const karta = kartaMiesiaca(miesiac, teraz);
      if (!karta) continue;
      const wynik = await zgodzZKosztami(tenantId, karta, miesiac, karty, db, teraz, readGlobalKill);
      if (wynik === 'zamknieta') zamkniete += 1;
      if (wynik === 'przegrana') przegrane += 1;
    }
    if (przegrane === 0) return zamkniete;
  }
  throw new Error('Pytanie o dokumenty zmieniało się przy każdej próbie zapisu');
}

/** Zdjęci przez dokument ze wszystkich kart miesiąca, każdy raz: druga karta tego miesiąca nie zasłania pamięci pierwszej. */
function zdjeciWMiesiacu(miesiac: readonly Karta[], month: string, poza: readonly MissingDocument[]): MissingDocument[] {
  const widziani = new Set(poza.map((s) => sellerKey(s.sellerName)));
  return miesiac
    .flatMap((k) => sellersFromCard(k.payload ?? {}, 'found', month))
    .filter(({ sellerName }) => !widziani.has(sellerKey(sellerName)) && widziani.add(sellerKey(sellerName)));
}

async function zgodzZKosztami(
  tenantId: string,
  karta: Karta,
  miesiac: readonly Karta[],
  karty: readonly Karta[],
  db: FloDbClient,
  teraz: Date,
  readGlobalKill?: () => Promise<boolean>,
): Promise<'zamknieta' | 'zmieniona' | 'bez_zmian' | 'przegrana'> {
  const month = monthOfTopic(karta.topic_key);
  const otwarta = karta.status === 'open';
  // Na karcie zamkniętej przez dokument `missing` jest puste. Niepuste znaczy, że zamknęło ją coś innego, np. „Nie mam” z innego miesiąca.
  const braki = otwarta ? sellersFromCard(karta.payload ?? {}, 'missing', month) : [];
  const zdjeci = zdjeciWMiesiacu(miesiac, month, braki);
  // Nieczytelna lista nie dowodzi, że dokument jest: pytanie zostaje.
  if (braki.length + zdjeci.length === 0 || (otwarta && braki.length === 0)) return 'bez_zmian';

  const maDokument = new Set((await zakupy(tenantId, month, month)).map((z) => sellerKey(z.sellerName)));
  const jest = ({ sellerName }: MissingDocument) => maDokument.has(sellerKey(sellerName));
  const wracaja = await mogaWrocic(tenantId, zdjeci.filter((s) => !jest(s)), month, karty, db, teraz, readGlobalKill);
  if (!braki.some(jest) && wracaja.length === 0) return 'bez_zmian';

  const missing = [...braki.filter((s) => !jest(s)), ...wracaja];
  const found = [...braki.filter(jest), ...zdjeci.filter((s) => !wracaja.includes(s))];
  const nowa = buildMissingDocsProposal({ tenantId, missing, found, month });
  // Bez `expires_at`: ani krótsza lista, ani powrót nie przedłuża pytania.
  const zmiana = nowa
    ? { status: 'open' as const, dismissed_reason: null, title: nowa.title, body: nowa.body, payload: nowa.payload, fingerprint: nowa.fingerprint }
    : { status: 'expired' as const, dismissed_reason: 'stale' as const, payload: { ...karta.payload, missing: [], found: cardEntries(found) } };
  let zapis = db.from('flo_proposals').update(zmiana).eq('id', karta.id).eq('status', karta.status).eq('fingerprint', karta.fingerprint);
  // Komplet oznaczony po naszym odczycie zmienia powód, a taka karta nie wraca.
  if (!otwarta) zapis = zapis.eq('dismissed_reason', 'stale');
  const { data, error } = await zapis.select('id');
  // Poranny przebieg postawił w tym czasie nową kartę o ten miesiąc.
  if (error && isUniqueViolation(error)) return 'przegrana';
  if (error) throw new Error(error.message);
  if ((data ?? []).length === 0) return 'przegrana';
  return nowa ? 'zmieniona' : 'zamknieta';
}

/**
 * To samo zaraz po zapisie albo usunięciu kosztu. Koszt jest już w bazie, więc błąd idzie do Sentry i nie zmienia
 * wyniku zapisu; kartę zgodzi wtedy następny zapis kosztu albo poranny przebieg.
 */
export async function closeFoundDocsAfterSave(tenantId: string, expenseId: string): Promise<void> {
  try {
    await closeFoundDocs(tenantId);
  } catch (e) {
    Sentry.captureException(e, { tags: { step: 'close-missing-docs', tenant_id: tenantId }, extra: { expenseId } });
  }
}
