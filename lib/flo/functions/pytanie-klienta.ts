/**
 * Pytania biura do klienta z wyborem odpowiedzi (Z-020): `payment.unknown`
 * („Co to było?” o przelew bez dokumentu) i `expense.vehicle` („Do którego
 * auta?” przy koszcie paliwa).
 *
 * ODPOWIEDŹ JEST TYLKO INFORMACJĄ. Wykonawca zapisuje ją w szczegółach decyzji i
 * nic więcej: nie tworzy kosztu, nie zmienia kategorii ani `is_reviewed`, nie
 * dodaje reguły. Skutek w księgach wymaga zatwierdzonej karty reguły.
 *
 * Rysuje je tylko aplikacja na telefon; karty strony ich nie znają.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { MAX_AUT } from '@/lib/biuro/auta';
import { powiadomOPytaniach } from '@/lib/biuro/powiadomienia';
import { renderCopy } from '@/lib/flo/copy';
import { FLO_DAILY_NEW_CARDS_CAP } from '@/lib/flo/daily-cap';
import { floDb, type FloApprovalRow, type FloDismissedReason, type FloProposalRow } from '@/lib/flo/db-types';
import { factsFromPayload, fingerprintOf, vehicleFacts } from '@/lib/flo/fingerprint';
import { registerFloHandler, type FloHandler } from '@/lib/flo/handlers';
import { formatMoneyPlain } from '@/lib/flo/money';
import {
  createProposal,
  readOdpowiedzi,
  RODZAJE_Z_WYBOREM,
  type CreateProposalInput,
  type CreateProposalResult,
} from '@/lib/flo/proposals';
import { bezUwag } from '@/lib/expenses/uwagi-odczytu';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { nazwaBezAdresu } from '@/lib/import/bank/tekst';
import { documentCurrency, HOME_CURRENCY, STORED_GROSS_COLUMNS, storedGrossPln } from '@/lib/ocr/currency';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { createAdminClient } from '@/lib/supabase/admin';
import { toGrosze } from '@/lib/xml/invoice-calculator';
import { ID_ODPOWIEDZI } from '@/lib/api/mobile/kontrakt-pytania';
import type { Database } from '@/types/database';
import type { FloAnswer, FloApproveInput, FloProposalKind } from '@/types/flo';

/** Rodzaje kart, które bywają pytaniem do klienta: ta sama lista co w `biuro_stan_miesiaca` (00244). */
export const RODZAJE_PYTAN_DO_KLIENTA = [
  'expense.review',
  'expense.rule',
  'expense.missing',
  'payment.unknown',
  'expense.vehicle',
] as const satisfies readonly FloProposalKind[];

/**
 * Stany karty, która czeka na klienta. `approved` to zgoda, której wykonanie się nie udało: `executeProposal`
 * i `flo.tick` oddają kartę do ponownej zgody klienta i sami jej nie wykonują, więc to dalej pytanie bez odpowiedzi (Z-124).
 */
export const STANY_CZEKAJACE = ['open', 'approved'] as const;

const czeka = (karta: Pick<FloProposalRow, 'status' | 'expires_at'>, teraz: Date): boolean =>
  // Nieczytelna data daje NaN, a porównanie z NaN to „nie”.
  (STANY_CZEKAJACE as readonly string[]).includes(karta.status) && Date.parse(karta.expires_at) > teraz.getTime();

export interface KosztPytania {
  id: string;
  source: string;
  ksef_invoice_id: string | null;
  /** Koszt jest już opisany. */
  is_reviewed: boolean;
  /** `expense_ksef_copies.status = 'linked'`: dokumentem jest koszt z KSeF, nie ta kopia. */
  polaczonaKopia: boolean;
}

export type ZgodaKarty = Pick<FloApprovalRow, 'consumed_at' | 'snapshot'>;

/** Zgoda zużyta dokładnie w tej chwili: wykonawca wpisuje ją do zgody i do karty, więc zgoda z innej próby nie pasuje. */
export const zgodaZChwili = (zgody: readonly ZgodaKarty[], chwila: string | null): ZgodaKarty | undefined =>
  zgody.find((z) => z.consumed_at !== null && Date.parse(z.consumed_at) === Date.parse(chwila ?? ''));

/** Chwila kliknięcia z migawki (`approveFloProposal`): zegar aplikacji, ten sam co `approved_at`. `created_at` nadaje baza i może się różnić o milisekundy. */
const klikniecie = (zgoda: ZgodaKarty): number => Date.parse(String(zgoda.snapshot.clickedAt));

/** Co klient wpisał w zgodzie. `{}`: zwykłe „tak” bez danych. */
export const daneZgody = (zgoda: ZgodaKarty): FloApproveInput => (zgoda.snapshot.input as FloApproveInput | null | undefined) ?? {};

/**
 * Czy tę odpowiedź z telefonu wolno przyjąć na karcie `approved`. Samo „tak” niczego nie zamyka: odpowiedź idzie potem
 * przez `approveFloProposal` jak nowa zgoda i wykonawca robi swoje (koszt zostaje opisany).
 * Koszt tylko po zgodzie na to samo: z telefonu albo zwykłym „tak” ze strony.
 * Reguła tylko po „Zawsze tak” z telefonu: zgoda ze strony miała utworzyć regułę, a domknięcie
 * z telefonu zamknęłoby kartę bez niej. Strona nie zbiera już zgód na pytania, więc to tylko dawne karty.
 *
 * Zgoda powstaje, zanim wykonawca przejmie kartę, a zużywa się po przejęciu. Przerwane pomiędzy ponowienie zostawia więc
 * na karcie chwilę bez pary, a obok niezużytą zgodę (Z-124). Kartę tłumaczy ostatnia zużyta, a bez niej niezużyta sprzed
 * przejęcia; młodsza jest z innego żądania. Zgoda wycofana przez `createApproval` też ma `consumed_at`,
 * dlatego najpierw szukamy tej z chwilą karty. Pasować musi ona i każda niezużyta. Karty bez takiej zgody telefon nie rusza.
 */
export function domykaZgode(karta: Pick<FloProposalRow, 'kind' | 'approved_at'>, zgody: readonly ZgodaKarty[], odpowiedz: string): boolean {
  const koszt = karta.kind === 'expense.review' && odpowiedz === ID_ODPOWIEDZI.zgadzaSie;
  const regula = karta.kind === 'expense.rule' && odpowiedz === ID_ODPOWIEDZI.zawszeTak;
  if (!koszt && !regula) return false;
  const [ostatnia] = zgody.filter((z) => z.consumed_at !== null).sort((a, b) => Date.parse(b.consumed_at!) - Date.parse(a.consumed_at!));
  const niezuzyte = zgody.filter((z) => z.consumed_at === null);
  const powod = zgodaZChwili(zgody, karta.approved_at) ?? ostatnia ?? niezuzyte.find((z) => klikniecie(z) <= Date.parse(karta.approved_at ?? ''));
  return powod !== undefined && [powod, ...niezuzyte].every((zgoda) => {
    const { value, ...inne } = daneZgody(zgoda);
    return Object.keys(inne).length === 0 && (value === odpowiedz || (koszt && value === undefined));
  });
}

/** Zgody kart `approved`, po id karty, wszystkich osób z firmy (RLS w 00061 pokazuje je każdemu jej członkowi); bez takich kart nie pyta bazy. */
export async function czytajZgodyPrzerwanych(client: SupabaseClient, tenantId: string, karty: readonly Pick<FloProposalRow, 'id' | 'status'>[]): Promise<Map<string, ZgodaKarty[]>> {
  const przerwane = karty.flatMap((k) => (k.status === 'approved' ? [k.id] : []));
  const zgody = await readAllByIdInList<ZgodaKarty & Pick<FloApprovalRow, 'id' | 'proposal_id'>>('zgody przerwanych pytań', przerwane, (ids, afterId, limit) => {
    let q = client.from('flo_approvals').select('id, proposal_id, consumed_at, snapshot').eq('tenant_id', tenantId).in('proposal_id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Map(przerwane.map((id) => [id, zgody.filter((z) => z.proposal_id === id)]));
}

/**
 * Czy karta czeka na odpowiedź klienta. Status i termin są tutaj, bo `listOpen`
 * oddaje też karty zatwierdzone i po terminie. `koszt` to koszt o id z ładunku
 * albo `null`; liczy się tylko przy `expense.review`. `zgody` (`czytajZgodyPrzerwanych`) liczą się tylko przy `approved`:
 * karta czeka na klienta, gdy ma on odpowiedź, która ją domknie. Bez takiej koszt jest do opisania przez biuro.
 * O koszt pytamy tylko wtedy, gdy program ma do niego uwagę (Z-162): karta bez uwag jest samą informacją.
 */
export function czyPytanieDoKlienta(
  karta: Pick<FloProposalRow, 'kind' | 'status' | 'expires_at' | 'payload' | 'approved_at'>,
  koszt: KosztPytania | null,
  teraz: Date,
  zgody: readonly ZgodaKarty[] = [],
): boolean {
  if (!czeka(karta, teraz)) return false;
  // Tylko koszt i stały opis bywają `approved`: przelew i auto wracają po awarii do `open` (`losOdpowiedzi`, `flo.tick`), a brakujący dokument nie ma zgody.
  if (karta.status === 'approved' && ![ID_ODPOWIEDZI.zgadzaSie, ID_ODPOWIEDZI.zawszeTak].some((o) => domykaZgode(karta, zgody, o))) return false;
  if (!(RODZAJE_PYTAN_DO_KLIENTA as readonly string[]).includes(karta.kind)) return false;
  if (karta.kind !== 'expense.review') return true;

  const expenseId = karta.payload?.expenseId;
  return (
    typeof expenseId === 'string' &&
    !bezUwag(karta.payload.issues) &&
    koszt !== null &&
    koszt.id === expenseId &&
    koszt.source !== 'ksef_inbox' &&
    koszt.ksef_invoice_id === null &&
    !koszt.polaczonaKopia &&
    // Zgoda się wykonała, a nie zamknęła się tylko karta: `flo.tick` oddaje ją jako `approved`, ale pytać nie ma już o co.
    !(karta.status === 'approved' && koszt.is_reviewed)
  );
}

/** Karta czytana tak, jakby program miał uwagę do kosztu: liczą się wszystkie pozostałe warunki z `czyPytanieDoKlienta`. */
export const jakbyZUwaga = <K extends Pick<FloProposalRow, 'payload'>>(karta: K): K => ({ ...karta, payload: { ...karta.payload, issues: undefined } });

/** Dlaczego biuro nie ma odpowiedzi: minął termin, klient odłożył pytanie („Nie teraz”), odpowiedział, a zapis przepadł, albo operator wyłączył pytania (Z-152). */
export type BrakOdpowiedzi = 'termin' | 'odlozone' | 'niezapisana' | 'wylaczone';

/** Powody, które zapisuje odpowiedź klienta (`FloCardDecision` bez zgody). Inne odrzucenie nie znaczy, że klient odłożył pytanie. */
const ODLOZONE_PRZEZ_KLIENTA: readonly (FloDismissedReason | null)[] = ['not_now', 'never', 'never_subject', 'silence_subject'];

/**
 * Pytanie z wyborem, na które biuro nie ma odpowiedzi (Z-124); `null`: czeka, ma odpowiedź, właśnie ją zapisuje
 * albo zgasło, bo sprawa sama zniknęła (`stale`). Karta po terminie liczy się od razu, zanim `flo.tick` zmieni jej stan.
 * `approved_at` ma karta, na którą klient już odpowiadał. Po awarii takie pytanie wraca do `open` bez tej chwili (`losOdpowiedzi`,
 * `flo.tick`), więc `niezapisana` to ostatnie zabezpieczenie: biuro nie czyta wtedy, że klient nie odpowiedział.
 * Czy tej samej sprawy nie prowadzi już nowsza karta, sprawdza wołający.
 */
export function brakOdpowiedzi(
  karta: Pick<FloProposalRow, 'status' | 'expires_at' | 'dismissed_reason' | 'approved_at'>,
  teraz: Date,
): BrakOdpowiedzi | null {
  if (karta.dismissed_reason === 'stale') return null;
  if (karta.status === 'dismissed') return ODLOZONE_PRZEZ_KLIENTA.includes(karta.dismissed_reason) ? 'odlozone' : null;
  if (karta.status === 'approved') return 'niezapisana';
  const poTerminie = karta.status === 'expired' || (karta.status === 'open' && !czeka(karta, teraz));
  if (!poTerminie) return null;
  if (karta.approved_at) return 'niezapisana';
  return karta.dismissed_reason === 'questions_off' ? 'wylaczone' : 'termin';
}

/** Zawsze ostatnia: klient ma wyjście, gdy nie zna odpowiedzi. */
export const NIE_WIEM: FloAnswer = { id: 'nie_wiem', label: 'Nie wiem, zapytaj biuro' };

/** Id odpowiedzi „Prywatne” przy przelewie. */
export const ODPOWIEDZ_PRYWATNE = 'prywatne';

const ODPOWIEDZI_PRZELEWU: readonly FloAnswer[] = [
  { id: ID_ODPOWIEDZI.mamRachunek, label: 'Podwykonawca, mam rachunek' },
  { id: ODPOWIEDZ_PRYWATNE, label: 'Prywatne' },
  { id: ID_ODPOWIEDZI.inne, label: 'Inne' },
  NIE_WIEM,
];

/**
 * Tyle pytań o przelew i auto czeka naraz w jednej firmie (Z-135): każde wstrzymuje
 * zatwierdzenie miesiąca. Ta sama liczba co dzienny limit nowych kart.
 */
export const MAX_OTWARTYCH_Z_WYBOREM = FLO_DAILY_NEW_CARDS_CAP;

/** Karta w tych stanach zajmuje jedno z tych miejsc. */
export const STANY_ZAJMUJACE_MIEJSCE = ['open', 'approved', 'executing'] as const;

/** Temat karty przelewu: po kluczu operacji poznaje się, że pytanie już było. */
export const tematPrzelewu = (operacjaId: string): string => `payment.unknown:${operacjaId}`;

/** Temat karty o auto: jeden na koszt, więc po nim poznaje się, że o ten koszt już pytano. */
export const tematAuta = (expenseId: string): string => `expense.vehicle:${expenseId}`;

/** Odpowiedź z listy na karcie albo `null`, gdy wartości nie ma lub jest spoza listy. */
export function wybranaOdpowiedz(
  payload: Record<string, unknown>,
  input: FloApproveInput | undefined,
): FloAnswer | null {
  return readOdpowiedzi(payload)?.find((odpowiedz) => odpowiedz.id === input?.value) ?? null;
}

const zapiszOdpowiedz: FloHandler = async ({ proposal, input }) => {
  const odpowiedz = wybranaOdpowiedz(proposal.payload, input);
  if (!odpowiedz) throw new Error('Odpowiedź spoza listy na karcie');
  return {
    summary: `Odpowiedź klienta: ${odpowiedz.label}`,
    details: { odpowiedz: odpowiedz.id, odpowiedzEtykieta: odpowiedz.label },
  };
};

registerFloHandler('payment.unknown', zapiszOdpowiedz);
registerFloHandler('expense.vehicle', zapiszOdpowiedz);

export type Pytanie =
  | {
      rodzaj: 'payment.unknown';
      operacjaId: string;
      kwotaGr: number;
      waluta: string;
      odbiorca: string | null;
      /** Dzień operacji, RRRR-MM-DD. Jego miesiąc jest miesiącem pytania. */
      data: string;
    }
  | {
      rodzaj: 'expense.vehicle';
      expenseId: string;
      /** Nazwy pojazdów firmy, od jednej do pięciu, w kolejności na ekranie. */
      pojazdy: readonly string[];
    };

export type WynikPytania =
  | CreateProposalResult
  /** Klient już odpowiedział; drugi raz nie pytamy. */
  | { status: 'answered'; id: string }
  /** Odpowiedź jest właśnie zapisywana; przerwany zapis otwiera pytanie ponownie (`flo.tick`). */
  | { status: 'in_progress'; id: string }
  | { status: 'no_expense' }
  /**
   * Na odpowiedź czeka już `MAX_OTWARTYCH_Z_WYBOREM` innych pytań; tego nie zadaliśmy i nikt nie zada go sam.
   * Wołający musi o tym powiedzieć i zapytać jeszcze raz po odpowiedzi. Poranna reguła o autach
   * (`expense-vehicle-producer.ts`) próbuje następnego dnia, a skrypt biura demo kończy się błędem.
   */
  | { status: 'limit' };

/** Zapis przerwał się w środku: `wyniki` mówią o pytaniach sprzed błędu. */
export class PytaniaPrzerwane extends Error {
  constructor(
    readonly wyniki: readonly WynikPytania[],
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : 'Nie udało się zadać wszystkich pytań', { cause });
    this.name = 'PytaniaPrzerwane';
  }
}

const WAZNOSC_DNI = 30;

/**
 * Zadaje klientowi pytania. Wynik ma tę samą kolejność co `pytania`. Klucz
 * tematu to rodzaj i identyfikator operacji albo kosztu, więc powtórzone
 * wywołanie odświeża otwartą kartę zamiast stawiać drugą.
 *
 * Błędne pytanie to wyjątek, zanim powstanie którakolwiek karta. Błąd w trakcie to
 * `PytaniaPrzerwane`, a klient dostaje powiadomienie o kartach, które już powstały.
 *
 * Firma prowadzona przez biuro dostaje przy nowych kartach jedno powiadomienie
 * o wszystkich otwartych pytaniach, najwyżej jedno dziennie (Z-033). Nieudane nie
 * cofa kart. `powiadom: false` jest dla danych demo.
 */
export async function zapytajKlienta(
  tenantId: string,
  pytania: readonly Pytanie[],
  { powiadom = true }: { powiadom?: boolean } = {},
): Promise<WynikPytania[]> {
  pytania.forEach(sprawdzPytanie);
  const wyniki: WynikPytania[] = [];
  let przerwane: PytaniaPrzerwane | null = null;
  for (const pytanie of pytania) {
    try {
      wyniki.push(await zadajPytanie(tenantId, pytanie));
    } catch (error) {
      przerwane = new PytaniaPrzerwane(wyniki, error);
      break;
    }
  }

  const zywe = new Set(wyniki.flatMap((w) => (w.status === 'created' || w.status === 'updated' ? [w.id] : [])));
  if (powiadom && zywe.size > 0) {
    await powiadomOPytaniach(tenantId, async () => {
      const otwarte = await otwartePytania(tenantId, new Date());
      // Poza kartą utworzoną teraz liczy się też karta z dziś: ponowienie zadania przerwanego
      // przed zapisem widzi ją jako `updated`. Odświeżenie starszej karty nie jest powodem.
      const dzis = todayInWarsaw();
      const nowe =
        wyniki.some((w) => w.status === 'created') ||
        otwarte.some((k) => zywe.has(k.id) && todayInWarsaw(new Date(k.created_at)) === dzis);
      return nowe ? otwarte.length : 0;
    });
  }
  if (przerwane) throw przerwane;
  return wyniki;
}

const STRONA_PYTAN = 100;

/** Wszystkie karty firmy, które czekają na odpowiedź klienta. */
export async function otwartePytania(tenantId: string, teraz: Date): Promise<FloProposalRow[]> {
  const otwarte: FloProposalRow[] = [];
  for (let ostatnie: string | null = null; ; ) {
    let zapytanie = floDb()
      .from('flo_proposals')
      .select('*')
      .eq('tenant_id', tenantId)
      .in('status', STANY_CZEKAJACE)
      .in('kind', RODZAJE_PYTAN_DO_KLIENTA);
    if (ostatnie !== null) zapytanie = zapytanie.gt('id', ostatnie);
    const { data, error } = await zapytanie.order('id', { ascending: true }).limit(STRONA_PYTAN);
    if (error) throw new Error(error.message);
    const strona = data ?? [];
    const [koszty, zgody] = await Promise.all([
      kosztyPytan(tenantId, strona),
      czytajZgodyPrzerwanych(createAdminClient() as unknown as SupabaseClient, tenantId, strona),
    ]);
    otwarte.push(
      ...strona.filter((k) => czyPytanieDoKlienta(k, koszty.get(String(k.payload?.expenseId)) ?? null, teraz, zgody.get(k.id))),
    );
    if (strona.length < STRONA_PYTAN) return otwarte;
    ostatnie = strona[strona.length - 1]!.id;
  }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Koszty z kart `expense.review`, bo tylko przy nich koszt rozstrzyga. */
async function kosztyPytan(tenantId: string, karty: readonly FloProposalRow[]): Promise<Map<string, KosztPytania>> {
  const ids = [
    ...new Set(
      karty.flatMap(({ kind, payload }) =>
        // Zły identyfikator w ładunku nie może zatrzymać całego odczytu.
        kind === 'expense.review' && typeof payload?.expenseId === 'string' && UUID.test(payload.expenseId)
          ? [payload.expenseId]
          : [],
      ),
    ),
  ];
  if (ids.length === 0) return new Map();
  // `types/database.ts` nie zna jeszcze `expense_ksef_copies`.
  const client = createAdminClient() as unknown as SupabaseClient;
  const [koszty, kopie] = await Promise.all([
    client.from('expenses').select('id, source, ksef_invoice_id, is_reviewed').eq('tenant_id', tenantId).in('id', ids),
    client
      .from('expense_ksef_copies')
      .select('copy_expense_id')
      .eq('tenant_id', tenantId)
      .eq('status', 'linked')
      .in('copy_expense_id', ids),
  ]);
  const error = koszty.error ?? kopie.error;
  if (error) throw new Error(error.message);
  const polaczone = new Set((kopie.data ?? []).map((k) => k.copy_expense_id as string));
  return new Map(
    (koszty.data ?? []).map((k) => [
      k.id as string,
      { id: k.id, source: k.source, ksef_invoice_id: k.ksef_invoice_id, is_reviewed: k.is_reviewed, polaczonaKopia: polaczone.has(k.id) },
    ]),
  );
}

async function zadajPytanie(tenantId: string, pytanie: Pytanie): Promise<WynikPytania> {
  const karta =
    pytanie.rodzaj === 'payment.unknown'
      ? kartaPrzelewu(tenantId, pytanie)
      : await kartaPojazdu(tenantId, pytanie);
  if (!karta) return { status: 'no_expense' };

  // `createProposal` zna tylko żywe karty, a zamknięta odpowiedzią ma zostać zamknięta.
  const odpowiedziane = await odpowiedzianaKarta(tenantId, karta.topicKey);
  if (odpowiedziane) return odpowiedziane;

  if (await brakMiejsca(tenantId, karta.topicKey)) return { status: 'limit' };

  let wynik = await createProposal(karta);
  // Puste id: równoległe wywołanie utworzyło tę kartę przed nami. Teraz już ją widać.
  if (wynik.status === 'updated' && !wynik.id) wynik = await createProposal(karta);
  if (wynik.status !== 'created') return wynik;

  // Klient mógł odpowiedzieć między sprawdzeniem a zapisem: wtedy nowa karta pyta drugi raz o to samo.
  const wMiedzyczasie = await odpowiedzianaKarta(tenantId, karta.topicKey);
  if (!wMiedzyczasie) return wynik;
  const { error } = await floDb()
    .from('flo_proposals')
    .update({ status: 'expired', dismissed_reason: 'stale' })
    .eq('id', wynik.id)
    .eq('tenant_id', tenantId)
    .eq('status', 'open');
  if (error) throw new Error(error.message);
  return wMiedzyczasie;
}

/**
 * Liczone przed każdą kartą, razem z odpowiedziami w trakcie zapisu: przerwany zapis otwiera pytanie ponownie.
 * Dwa te same żądania naraz dają te same karty (temat jest unikalny).
 * Dwa różne w tej samej chwili mogą przekroczyć limit o jedno pytanie, bo odczyt i zapis to dwa kroki.
 * Otwarte pytanie na ten temat odświeża się zawsze.
 */
async function brakMiejsca(tenantId: string, topicKey: string): Promise<boolean> {
  const { data, error } = await floDb()
    .from('flo_proposals')
    .select('topic_key')
    .eq('tenant_id', tenantId)
    .in('status', STANY_ZAJMUJACE_MIEJSCE)
    .in('kind', RODZAJE_Z_WYBOREM)
    .gt('expires_at', new Date().toISOString());
  if (error) throw new Error(error.message);
  const otwarte = data ?? [];
  return otwarte.length >= MAX_OTWARTYCH_Z_WYBOREM && !otwarte.some((k) => k.topic_key === topicKey);
}

async function odpowiedzianaKarta(tenantId: string, topicKey: string): Promise<WynikPytania | null> {
  const { data, error } = await floDb()
    .from('flo_proposals')
    .select('id, status')
    .eq('tenant_id', tenantId)
    .eq('topic_key', topicKey)
    .in('status', ['executing', 'done'])
    .limit(1);
  if (error) throw new Error(error.message);
  const karta = (data ?? [])[0];
  return karta ? { status: karta.status === 'done' ? 'answered' : 'in_progress', id: karta.id } : null;
}

function kartaPrzelewu(
  tenantId: string,
  pytanie: Extract<Pytanie, { rodzaj: 'payment.unknown' }>,
): CreateProposalInput {
  const { waluta } = pytanie;
  // Adres odbiorcy, który bank dokleja do nazwy, nie jest do niczego potrzebny.
  const kontrahent = nazwaBezAdresu(pytanie.odbiorca);
  const payload = {
    ...wspolnyLadunek(ODPOWIEDZI_PRZELEWU),
    operacjaId: pytanie.operacjaId,
    month: pytanie.data.slice(0, 7),
    kwotaGr: pytanie.kwotaGr,
    waluta,
    kontrahent,
    data: pytanie.data,
  };
  return {
    tenantId,
    kind: 'payment.unknown',
    topicKey: tematPrzelewu(pytanie.operacjaId),
    ...renderCopy('payment.unknown', {
      kwota: formatMoneyPlain(pytanie.kwotaGr / 100, waluta),
      odbiorca: kontrahent ?? 'bez nazwy na wyciągu',
      data: dataPoPolsku(pytanie.data),
    }),
    fingerprint: fingerprintOf(factsFromPayload(payload)),
    payload,
    ...wspolnePola(),
  };
}

async function kartaPojazdu(
  tenantId: string,
  pytanie: Extract<Pytanie, { rodzaj: 'expense.vehicle' }>,
): Promise<CreateProposalInput | null> {
  const client: SupabaseClient<Database> = createAdminClient();
  const { data: koszt, error } = await client
    .from('expenses')
    .select(`seller_name, issue_date, ${STORED_GROSS_COLUMNS}` as const)
    .eq('id', pytanie.expenseId)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!koszt) return null;

  // Przy kursie `gross_amount` jest już w złotych; bez kursu to kwota dokumentu, więc bez „zł”.
  const zlote = storedGrossPln(koszt);
  const waluta = zlote === null ? documentCurrency({ currency: koszt.currency }) : HOME_CURRENCY;
  const kwota = zlote ?? Number(koszt.gross_amount);
  const facts = vehicleFacts(koszt);
  const odpowiedzi = [
    ...pytanie.pojazdy.map((nazwa, i) => ({ id: `pojazd_${i + 1}`, label: nazwa.trim() })),
    NIE_WIEM,
  ];
  return {
    tenantId,
    kind: 'expense.vehicle',
    topicKey: tematAuta(pytanie.expenseId),
    ...renderCopy('expense.vehicle', {
      sprzedawca: koszt.seller_name.trim() || 'Koszt bez nazwy sprzedawcy',
      kwota: formatMoneyPlain(kwota, waluta),
      data: dataPoPolsku(koszt.issue_date),
    }),
    fingerprint: fingerprintOf(facts),
    payload: {
      ...wspolnyLadunek(odpowiedzi),
      expenseId: pytanie.expenseId,
      kwotaGr: toGrosze(kwota),
      waluta,
      kontrahent: koszt.seller_name.trim() || null,
      data: koszt.issue_date,
      facts,
    },
    evidence: [{ label: 'Wydatek', href: `/expenses/${pytanie.expenseId}` }],
    ...wspolnePola(),
  };
}

function wspolnyLadunek(odpowiedzi: readonly FloAnswer[]) {
  return {
    odpowiedzi,
    primaryLabel: 'Wybierz odpowiedź',
    // Bez „Nigdy więcej takich”: jedno dotknięcie uciszyłoby pytania biura na kwartał.
    secondary: [{ label: 'Nie teraz', intent: 'snooze' }],
  };
}

function wspolnePola() {
  return { expiresAt: new Date(Date.now() + WAZNOSC_DNI * 86_400_000), priority: 30 };
}

function dataPoPolsku(iso: string): string {
  return iso.slice(0, 10).split('-').reverse().join('.');
}

function sprawdzPytanie(pytanie: Pytanie): void {
  if (pytanie.rodzaj === 'payment.unknown') {
    if (!pytanie.operacjaId.trim()) throw new Error('Pytanie o przelew bez identyfikatora operacji');
    if (!Number.isSafeInteger(pytanie.kwotaGr) || pytanie.kwotaGr <= 0) {
      throw new Error('Pytanie o przelew wymaga dodatniej kwoty w groszach');
    }
    // `documentCurrency` nieznany kod zamienia na PLN, a obca kwota nie może udawać złotych.
    if (!/^[A-Z]{3}$/.test(pytanie.waluta)) throw new Error('Pytanie o przelew wymaga kodu waluty ISO');
    if (!dzienKalendarza(pytanie.data)) throw new Error('Pytanie o przelew wymaga daty RRRR-MM-DD');
    return;
  }
  const nazwy = pytanie.pojazdy.map((nazwa) => nazwa.trim());
  if (nazwy.length < 1 || nazwy.length > MAX_AUT || nazwy.includes('') || new Set(nazwy).size !== nazwy.length) {
    throw new Error(`Pytanie o pojazd wymaga od 1 do ${MAX_AUT} różnych nazw`);
  }
}

function dzienKalendarza(data: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return false;
  const dzien = new Date(`${data}T00:00:00Z`);
  return !Number.isNaN(dzien.getTime()) && dzien.toISOString().slice(0, 10) === data;
}
