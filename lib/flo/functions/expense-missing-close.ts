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
 *
 * Woła to poranny przebieg. Ponowienie nic nie zmienia.
 */

import { floDb, type FloDbClient, type FloProposalRow } from '@/lib/flo/db-types';
import {
  buildMissingDocsProposal,
  cardEntries,
  monthsBefore,
  sellerKey,
  sellersFromCard,
  type MissingDocument,
} from '@/lib/flo/functions/expense-missing';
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
  const otwarte = await zakoncz('open');
  const zamkniete = await zakoncz('expired');
  const error = otwarte.error ?? zamkniete.error;
  if (error) throw new Error(`Nie można zamknąć pytania o dokumenty: ${error.message}`);
  return (otwarte.data ?? []).length;
}

/** Klucze sprzedawców, od których firma ma zakup z datą wystawienia w tym miesiącu. */
async function sprzedawcyMiesiaca(tenantId: string, month: string): Promise<Set<string>> {
  const koszty = await readAllById<{ id: string; seller_name: string | null }>('koszty miesiąca pytania', (afterId, limit) => {
    let q = createAdminClient()
      .from('expenses')
      .select('id, seller_name')
      .eq('tenant_id', tenantId)
      .gt('gross_amount', 0)
      .gte('issue_date', `${month}-01`)
      .lt('issue_date', `${monthsBefore(month, -1)}-01`);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Set(koszty.flatMap((k) => (k.seller_name ? [sellerKey(k.seller_name)] : [])));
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
export async function closeFoundDocs(tenantId: string, db: FloDbClient = floDb(), teraz: Date = new Date()): Promise<number> {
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
      const karta = kartaMiesiaca(karty.filter((k) => k.topic_key === temat), teraz);
      if (!karta) continue;
      const wynik = await zgodzZKosztami(tenantId, karta, db);
      if (wynik === 'zamknieta') zamkniete += 1;
      if (wynik === 'przegrana') przegrane += 1;
    }
    if (przegrane === 0) return zamkniete;
  }
  throw new Error('Pytanie o dokumenty zmieniało się przy każdej próbie zapisu');
}

async function zgodzZKosztami(tenantId: string, karta: Karta, db: FloDbClient): Promise<'zamknieta' | 'zmieniona' | 'bez_zmian' | 'przegrana'> {
  const month = monthOfTopic(karta.topic_key);
  const otwarta = karta.status === 'open';
  // Na karcie zamkniętej przez dokument `missing` jest puste. Niepuste znaczy, że zamknęło ją coś innego, np. „Nie mam” z innego miesiąca.
  const braki = otwarta ? sellersFromCard(karta.payload ?? {}, 'missing', month) : [];
  const zdjeci = sellersFromCard(karta.payload ?? {}, 'found', month);
  // Nieczytelna lista nie dowodzi, że dokument jest: pytanie zostaje.
  if (braki.length + zdjeci.length === 0 || (otwarta && braki.length === 0)) return 'bez_zmian';

  const maDokument = await sprzedawcyMiesiaca(tenantId, month);
  const jest = ({ sellerName }: MissingDocument) => maDokument.has(sellerKey(sellerName));
  if (!braki.some(jest) && zdjeci.every(jest)) return 'bez_zmian';

  const wszyscy = [...braki, ...zdjeci];
  const missing = wszyscy.filter((s) => !jest(s));
  const found = wszyscy.filter(jest);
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
