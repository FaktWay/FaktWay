import 'server-only';

import type { NextResponse } from 'next/server';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import {
  ID_ODPOWIEDZI,
  type OdpowiedzDoWyboru,
  type PytaniaOdpowiedz,
  type PytanieOdBiura,
  type SprzedawcaBezDokumentu,
} from '@/lib/api/mobile/kontrakt-pytania';
import { MobileUpstreamError, mobileJson } from '@/lib/api/mobile/responses';
import { czytajBiuroKlienta } from '@/lib/biuro/biuro-klienta';
import { czytajPolaczoneKopie, miesiacPytania } from '@/lib/biuro/miesiac-klienta-dane';
import { monthLabel } from '@/lib/expenses/month';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { proposalApprovalVersion } from '@/lib/flo/approval-version';
import type { FloApprovalRow, FloProposalRow } from '@/lib/flo/db-types';
import { czyPytanieDoKlienta, RODZAJE_PYTAN_DO_KLIENTA, STANY_CZEKAJACE, type KosztPytania } from '@/lib/flo/functions/pytanie-klienta';
import { readOdpowiedzi } from '@/lib/flo/proposals';
import { documentCurrency, HOME_CURRENCY, STORED_GROSS_COLUMNS, storedGrossPln } from '@/lib/ocr/currency';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { readAllById } from '@/lib/pagination/keyset';
import { isUuid } from '@/lib/supabase/active-org';
import { toGrosze } from '@/lib/xml/invoice-calculator';
import type { FloApproveInput } from '@/types/flo';

/**
 * Pytania od biura w aplikacji klienta (Z-007): otwarte karty, które są pytaniem do
 * klienta według `czyPytanieDoKlienta`, czyli te same, które biuro widzi jako
 * czekające (strona klienta, „Dziś” i tablica). Tylko odczyt; odpowiedź to Z-052.
 *
 * Zgoda, której wykonanie się nie udało (`approved`, Z-124), wraca na listę z odpowiedzią, którą
 * telefon może domknąć (`domykaZgode`).
 *
 * Zdania układa ten plik. Tytuł i treść karty pisze agent w pierwszej osobie,
 * dlatego nie wychodzą do klienta (D13).
 *
 * Klient bazy z tokenem telefonu (RLS). Awaria odczytu to 503, nigdy krótsza lista:
 * brak pytania wyglądałby jak „biuro niczego nie potrzebuje”.
 */

type Karta = FloProposalRow;

interface Koszt extends Omit<KosztPytania, 'polaczonaKopia'> {
  issue_date: string;
  seller_name: string | null;
  gross_amount: number | string | null;
  currency: string | null;
  fx: unknown;
  pln_confirmation: unknown;
}

/** Pola pytania, które zależą od rodzaju karty. */
type Tresc = Pick<PytanieOdBiura, 'pytanie' | 'odpowiedzi'> & Partial<PytanieOdBiura>;

const PUSTE = { kwotaGr: null, waluta: null, kontrahent: null, data: null, kosztId: null, sprzedawcy: [] };

const tekst = (wartosc: unknown): string | null => (typeof wartosc === 'string' && wartosc.trim() ? wartosc.trim() : null);

/** Kwota zawsze z walutą: jedno bez drugiego to brak kwoty. */
function kwota(kwotaGr: unknown, waluta: unknown): { kwotaGr: number; waluta: string } | null {
  return typeof kwotaGr === 'number' && Number.isSafeInteger(kwotaGr) && typeof waluta === 'string' && /^[A-Z]{3}$/.test(waluta)
    ? { kwotaGr, waluta }
    : null;
}

/** Złote, gdy je znamy, a bez kursu kwota i waluta z dokumentu. Nieznana kwota to `null`, nie zero. */
function kwotaKosztu(koszt: Koszt) {
  // `Number(null)` i `Number('')` to 0, a „0 zł” klient mógłby potwierdzić.
  if (koszt.gross_amount === null || koszt.gross_amount === '' || !Number.isFinite(Number(koszt.gross_amount))) return null;
  const zlote = storedGrossPln({ ...koszt });
  return zlote === null
    ? kwota(toGrosze(Number(koszt.gross_amount)), documentCurrency(koszt))
    : kwota(toGrosze(zlote), HOME_CURRENCY);
}

function pytanieOKoszt({ payload }: Karta, koszt: Koszt): Tresc {
  // Bez złotych „Zgadza się” potwierdziłoby kwotę, której nikt nie zna. Rozstrzyga też obecny
  // koszt, nie sama karta: po jej utworzeniu ktoś mógł zmienić walutę albo kwotę.
  const kwotaTeraz = kwotaKosztu(koszt);
  const bezZlotych = payload?.primaryIntent === 'open' || kwotaTeraz?.waluta !== HOME_CURRENCY;
  return {
    pytanie: bezZlotych
      ? 'Ile ten wydatek kosztował w złotych?'
      : 'Czy to wydatek Twojej firmy, a sprzedawca, kwota i data się zgadzają?',
    ...kwotaTeraz,
    kontrahent: tekst(koszt.seller_name),
    data: koszt.issue_date,
    kosztId: koszt.id,
    odpowiedzi: bezZlotych ? [] : [{ id: ID_ODPOWIEDZI.zgadzaSie, etykieta: 'Zgadza się' }],
  };
}

function pytanieORegule({ payload }: Karta): Tresc | null {
  const kontrahent = tekst(payload?.sellerName);
  const kategoria = tekst(payload?.categoryLabel);
  if (!kontrahent || !kategoria) return null;
  return {
    // Koszt bez nazwy kategorii ma w jej miejscu kod kolumny KPiR, a tego klient nie zna.
    pytanie: kategoria === payload?.kpirColumn
      ? 'Czy wydatki od tego sprzedawcy zawsze opisywać tak samo?'
      : `Czy wydatki od tego sprzedawcy zawsze zaliczać do kategorii „${kategoria}”?`,
    kontrahent,
    odpowiedzi: [
      { id: ID_ODPOWIEDZI.zawszeTak, etykieta: 'Zawsze tak' },
      { id: ID_ODPOWIEDZI.pytajZaKazdymRazem, etykieta: 'Pytaj za każdym razem' },
    ],
  };
}

function brakujacy(payload: Karta['payload']): SprzedawcaBezDokumentu[] {
  if (!Array.isArray(payload?.missing)) return [];
  return (payload.missing as unknown[]).flatMap((wpis) => {
    const { sellerName, zwykle } = (wpis ?? {}) as { sellerName?: unknown; zwykle?: { kwotaGr?: unknown; waluta?: unknown } | null };
    const nazwa = tekst(sellerName);
    // Karty sprzed Z-007 mają same nazwy.
    return nazwa ? [{ nazwa, zwykle: kwota(zwykle?.kwotaGr, zwykle?.waluta) }] : [];
  });
}

function pytanieOBraki(karta: Karta): Tresc | null {
  const sprzedawcy = brakujacy(karta.payload);
  if (sprzedawcy.length === 0) return null;
  const miesiac = monthLabel(miesiacPytania(karta, null));
  const jeden = sprzedawcy.length === 1;
  return {
    pytanie: jeden
      ? `Czy masz dokument za ${miesiac} od tego sprzedawcy?`
      : `Czy masz dokumenty za ${miesiac} od tych sprzedawców?`,
    kontrahent: jeden ? sprzedawcy[0]!.nazwa : null,
    sprzedawcy,
    odpowiedzi: [{ id: ID_ODPOWIEDZI.nieMamDokumentow, etykieta: jeden ? 'Nie mam tego dokumentu' : 'Nie mam tych dokumentów' }],
  };
}

/** `payment.unknown` i `expense.vehicle` mają kwotę, kontrahenta, datę i odpowiedzi w ładunku (Z-020). */
function pytanieZWyborem({ payload }: Karta, pytanie: string, koszt: Koszt | null): Tresc | null {
  const odpowiedzi = readOdpowiedzi(payload ?? {})?.map(({ id, label }): OdpowiedzDoWyboru => ({ id, etykieta: label }));
  if (!odpowiedzi) return null;
  return {
    pytanie,
    ...kwota(payload?.kwotaGr, payload?.waluta),
    kontrahent: tekst(payload?.kontrahent),
    data: tekst(payload?.data),
    kosztId: koszt?.id ?? null,
    odpowiedzi,
  };
}

function tresc(karta: Karta, koszt: Koszt | null): Tresc | null {
  switch (karta.kind) {
    case 'expense.review': return koszt && pytanieOKoszt(karta, koszt);
    case 'expense.rule': return pytanieORegule(karta);
    case 'expense.missing': return pytanieOBraki(karta);
    case 'payment.unknown': return pytanieZWyborem(karta, 'Za co był ten przelew?', null);
    case 'expense.vehicle': return pytanieZWyborem(karta, 'Którego auta dotyczy ten wydatek?', koszt);
    default: return null;
  }
}

/**
 * Pytanie dla aplikacji albo `null`, gdy ładunku karty nie da się pokazać. Takiej
 * karty żaden budowniczy nie tworzy, a klient nie miałby na nią jak odpowiedzieć.
 */
function doPytania(karta: Karta, koszt: Koszt | null): PytanieOdBiura | null {
  const pola = tresc(karta, koszt);
  if (!pola) {
    console.error('[api.mobile.pytania] karta bez czytelnego ładunku pominięta:', { id: karta.id, kind: karta.kind });
    return null;
  }
  return { ...PUSTE, id: karta.id, wersja: proposalApprovalVersion(karta), rodzaj: karta.kind as PytanieOdBiura['rodzaj'], ...pola };
}

const idKosztu = (karta: Karta): string | null => (isUuid(karta.payload?.expenseId) ? karta.payload.expenseId : null);

export type ZgodaKarty = Pick<FloApprovalRow, 'created_at' | 'consumed_at' | 'snapshot'>;

/** Zgoda zużyta dokładnie w tej chwili: wykonawca wpisuje ją do zgody i do karty, więc zgoda z innej próby nie pasuje. */
export const zgodaZChwili = (zgody: readonly ZgodaKarty[], chwila: string | null): ZgodaKarty | undefined =>
  zgody.find((z) => z.consumed_at !== null && Date.parse(z.consumed_at) === Date.parse(chwila ?? ''));

/** Co klient wpisał w zgodzie. `{}`: zwykłe „tak” bez danych. */
export const daneZgody = (zgoda: ZgodaKarty): FloApproveInput => (zgoda.snapshot.input as FloApproveInput | null | undefined) ?? {};

/**
 * Czy tę odpowiedź z telefonu wolno przyjąć na karcie `approved`. Samo „tak” niczego nie zamyka: odpowiedź idzie potem
 * przez `approveFloProposal` jak nowa zgoda i wykonawca robi swoje (koszt zostaje opisany).
 * Koszt tylko po zgodzie na to samo: z telefonu albo zwykłym „tak” ze strony.
 * Reguła tylko po „Zawsze tak” z telefonu: zgoda ze strony miała utworzyć regułę, a domknięcie
 * stąd zamknęłoby kartę bez niej. Strona nie zbiera już zgód na pytania, więc to tylko dawne karty.
 *
 * Zgoda powstaje, zanim wykonawca przejmie kartę, a zużywa się po przejęciu. Przerwane pomiędzy ponowienie zostawia więc
 * na karcie chwilę bez pary, a obok niezużytą zgodę (Z-124). Kartę tłumaczy ostatnia zużyta, a bez niej niezużyta sprzed
 * przejęcia; młodsza jest z innego żądania. Pasować musi ona i każda niezużyta. Karty bez takiej zgody telefon nie rusza.
 */
export function domykaZgode(karta: Pick<Karta, 'kind' | 'approved_at'>, zgody: readonly ZgodaKarty[], odpowiedz: string): boolean {
  const koszt = karta.kind === 'expense.review' && odpowiedz === ID_ODPOWIEDZI.zgadzaSie;
  const regula = karta.kind === 'expense.rule' && odpowiedz === ID_ODPOWIEDZI.zawszeTak;
  if (!koszt && !regula) return false;
  const [ostatnia] = zgody.filter((z) => z.consumed_at !== null).sort((a, b) => Date.parse(b.consumed_at!) - Date.parse(a.consumed_at!));
  const niezuzyte = zgody.filter((z) => z.consumed_at === null);
  const powod = zgodaZChwili(zgody, karta.approved_at) ?? ostatnia ?? niezuzyte.find((z) => Date.parse(z.created_at) <= Date.parse(karta.approved_at ?? ''));
  return powod !== undefined && [powod, ...niezuzyte].every((zgoda) => {
    const { value, ...inne } = daneZgody(zgoda);
    return Object.keys(inne).length === 0 && (value === odpowiedz || (koszt && value === undefined));
  });
}

/** Pytanie z przerwaną zgodą i tylko tymi odpowiedziami, które ją domkną; `null`, gdy żadna. Koszt bez kwoty w złotych klient uzupełnia jak zwykle. */
function zPrzerwanaZgoda(pytanie: PytanieOdBiura, karta: Karta, zgody: readonly ZgodaKarty[]): PytanieOdBiura | null {
  if (pytanie.odpowiedzi.length === 0) return pytanie;
  const odpowiedzi = pytanie.odpowiedzi.filter((o) => domykaZgode(karta, zgody, o.id));
  return odpowiedzi.length > 0 ? { ...pytanie, odpowiedzi } : null;
}

/** Pytania firmy, które czekają na odpowiedź. `id` zawęża do jednego, jeszcze otwartego (odpowiedź, Z-052). */
export async function czytajPytania({ db }: MobileCaller, tenantId: string, teraz: Date, id?: string): Promise<PytanieOdBiura[]> {
  const karty = await readAllById<Karta>('pytania od biura', (afterId, limit) => {
    // Cały wiersz: z niego liczy się wersja, którą odpowiedź porówna z kartą.
    let q = db.from('flo_proposals').select('*').eq('tenant_id', tenantId).in('status', id ? ['open'] : [...STANY_CZEKAJACE]).in('kind', [...RODZAJE_PYTAN_DO_KLIENTA]);
    if (id) q = q.eq('id', id);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const koszty = await readAllByIdInList<Koszt>('koszty z pytań', karty.flatMap((k) => idKosztu(k) ?? []), (ids, afterId, limit) => {
    let q = db
      .from('expenses')
      .select(`id, source, ksef_invoice_id, is_reviewed, issue_date, seller_name, ${STORED_GROSS_COLUMNS}` as const)
      .eq('tenant_id', tenantId)
      .in('id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit).returns<Koszt[]>();
  });
  const poId = new Map(koszty.map((k) => [k.id, k]));
  // Połączona kopia rozstrzyga tylko przy `expense.review`.
  const kopie = karty.some((k) => k.kind === 'expense.review') ? await czytajPolaczoneKopie(db, tenantId) : new Map<string, string>();

  const przerwane = karty.flatMap((k) => (k.status === 'approved' ? [k.id] : []));
  const zgody = await readAllByIdInList<ZgodaKarty & Pick<FloApprovalRow, 'id' | 'proposal_id'>>('zgody na pytania', przerwane, (ids, afterId, limit) => {
    let q = db.from('flo_approvals').select('id, proposal_id, created_at, consumed_at, snapshot').eq('tenant_id', tenantId).in('proposal_id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });

  return karty
    .map((karta) => ({ karta, koszt: poId.get(idKosztu(karta) ?? '') ?? null }))
    .filter(({ karta, koszt }) => czyPytanieDoKlienta(karta, koszt && { ...koszt, polaczonaKopia: kopie.has(koszt.id) }, teraz))
    .sort((a, b) => Date.parse(a.karta.created_at) - Date.parse(b.karta.created_at))
    .flatMap(({ karta, koszt }) => {
      const pytanie = doPytania(karta, koszt);
      if (!pytanie || karta.status === 'open') return pytanie ?? [];
      return zPrzerwanaZgoda(pytanie, karta, zgody.filter((z) => z.proposal_id === karta.id)) ?? [];
    });
}

/**
 * Czy firma dostaje w aplikacji pytania od biura (Z-134). Karty o kosztach powstają w każdej firmie,
 * a „pytaniem od biura” są tylko u tej, którą biuro prowadzi.
 *
 * Flaga pytań bez wiersza, z `false` i z błędem odczytu wyłącza funkcję. Nieudany odczyt biura
 * to 503: „nie wiadomo” nie może wyglądać jak „biuro o nic nie pyta”.
 */
export async function czyPytaniaWlaczone({ db }: MobileCaller, tenantId: string): Promise<boolean> {
  try {
    if (!(await getGlobalFlagForExecution('pytaniaKlientaEnabled'))) return false;
  } catch (error) {
    console.error('[api.mobile.pytania] flaga:', error instanceof Error ? error.message : 'nieznany błąd');
    return false;
  }
  try {
    // `null` także przy wyłączonej fladze `biuroEnabled`.
    return (await czytajBiuroKlienta(db, tenantId)) !== null;
  } catch (error) {
    console.error('[api.mobile.pytania] biuro:', error instanceof Error ? error.message : 'nieznany błąd');
    throw new MobileUpstreamError('biuro.pytania.biuro');
  }
}

/** `GET /api/mobile/v1/biuro/pytania`. */
export async function officeQuestionsForMobile(caller: MobileCaller): Promise<NextResponse> {
  if (!caller.org) throw new Error('Trasa pytań od biura bez firmy (org: required)');
  const { tenantId, role } = caller.org;
  const odpowiedz = (body: PytaniaOdpowiedz) => mobileJson(body, 200, caller.headers);
  if (!(await czyPytaniaWlaczone(caller, tenantId))) return odpowiedz({ wlaczone: false, mozeOdpowiadac: false, pytania: [] });

  let pytania: PytanieOdBiura[];
  try {
    pytania = await czytajPytania(caller, tenantId, new Date());
  } catch (error) {
    console.error('[api.mobile.pytania] odczyt:', error instanceof Error ? error.message : 'nieznany błąd');
    throw new MobileUpstreamError('biuro.pytania');
  }
  return odpowiedz({ wlaczone: true, mozeOdpowiadac: role === 'owner' || role === 'admin', pytania });
}
