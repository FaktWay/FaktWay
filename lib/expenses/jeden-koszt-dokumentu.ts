import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { formatPlMoney } from '@/lib/format/pl';
import { costDocumentType } from '@/lib/expenses/vat-deduction-document';

/**
 * Jeden dokument kosztu to w KPiR, w JPK_V7M i na kartach kosztów jeden koszt
 * (FZ-022, reguła RP-KOSZT-01; ta sama zasada co F11-C1 w KPiR modułu,
 * `lib/ksiegowosc/kpir-dane.ts`).
 *
 * Tożsamość dokumentu: NIP sprzedawcy, numer i rok wystawienia, bez względu
 * na rodzaj. Numer jest jednoznaczny u wystawcy (art. 106e ust. 1 pkt 2 ustawy
 * o VAT), ale sprzedawca może co rok zaczynać numerację od nowa („15”, „1/01”),
 * więc ten sam numer w innym roku to inny dokument. Rodzaju w kluczu nie ma,
 * bo OCR nazywa fakturę uproszczoną (UPR, jest w KSeF) „simplified_invoice”, a
 * koszt z KSeF ma zawsze rodzaj „invoice”.
 *
 * Dubel, przy którym odczyt okresu odmawia (z numerem, datą, źródłami
 * i wyjściem, zamiast po cichu wybierać jeden koszt):
 * - ten sam dokument z KSeF i spoza KSeF (zdjęcie, wpis ręczny, import),
 *   dowolnego rodzaju: koszt z KSeF jest oryginałem, drugi to kopia (wzór FZ-022);
 * - dwa koszty spoza KSeF z tą samą kwotą brutto albo (przy fakturach) w tej
 *   samej kolumnie KPiR, np. zdjęcie wgrane dwa razy albo kopia ze źle
 *   odczytaną kwotą. Paragon numeruje kasa, a sieć z jednym NIP-em ma wiele
 *   kas, więc dwa paragony to kopia tylko przy tym samym dniu i brutto.
 * Bez odmowy: dwa koszty z KSeF (dla KSeF to różne dokumenty, np. faktura
 * i korekta z tym samym numerem) i faktura spoza KSeF rozpisana na dwie
 * kolumny KPiR z różnymi kwotami. Każdy odczyt sprawdza tylko swoje wiersze,
 * więc inne okresy liczą się jak dotąd. Nie łapie: pary w dwóch okresach
 * albo przez przełom roku (np. OCR wziął datę sprzedaży), zera na początku
 * numeru, NIP-u z błędną cyfrą, dwóch kopii spoza KSeF z tym samym numerem,
 * a różną kwotą i kolumną (FZ-022; parę ze Skrzynką zamknie zapis przy drugim źródle).
 *
 * Podejrzenie (Z-077, R-0029-v4 i R-0070-v4; odczyty podłącza drugi PR Z-077): słabszy klucz to same litery
 * i cyfry numeru („FV 12/2027” i „FV/12/2027”), a przy paragonach ten sam numer
 * i dzień z różnymi kwotami. Podejrzenie samo niczego nie łączy ani nie wyłącza:
 * odczyt odmawia jak przy pewnym dublu, a klient odpowiada w aplikacji
 * (`lib/ksiegowosc/pytanie-dubla.ts`). „Dwa różne dokumenty” zdejmuje tylko
 * podejrzenie: pewny dubel sprawdzamy wcześniej i odpowiedzi nie czyta (R-0071-v4).
 *
 * Wyjście dla klienta: przy kopii wyłącza się „Uwzględnij w KPiR” (koszt ze
 * zdjęcia w formularzu kosztu, koszt z KSeF w przeglądzie kosztu KSeF,
 * `review_ksef_expense`). Ścieżka operatora: `docs/runbooks/koszt-dwa-razy.md`.
 * Komunikat nie ma nazwy sprzedawcy (bywa osobą fizyczną), bo treść odmowy
 * eksportu trafia też do dziennika zadań.
 *
 * Postać NIP-u i numeru do porównań jak `nip10` i `documentKey` z
 * `lib/expenses/document-identity.ts` (PR #834); po jego scaleniu ten moduł
 * bierze je stamtąd. Bez NIP-u z 10 cyfr albo bez numeru dokument nie ma
 * klucza i nie jest porównywany (np. sprzedawca zagraniczny).
 */

export interface DokumentKosztu {
  seller_nip: string | null;
  document_number: string | null;
  issue_date?: string | null;
  seller_name?: string | null;
  source?: string | null;
  ksef_invoice_id?: string | null;
  document_type?: string | null;
  ocr_extracted_data?: unknown;
  gross_amount?: number | string | null;
  vat_deductible_amount?: number | string | null;
  kpir_column?: string | null;
}

/** Koszt z identyfikatorem: na nim stoi odpowiedź klienta. */
export type KosztZId = DokumentKosztu & { id: string };

export interface ZdublowanyDokument {
  /** Numer z kosztu z KSeF, a bez niego z pierwszego kosztu grupy, bez spacji na brzegach. */
  numer: string;
  sprzedawca: string;
  /** Data wystawienia (RRRR-MM-DD) tego samego kosztu co numer, gdy jest. */
  data?: string | null;
  ile: number;
  /** Jeden z kosztów jest ze Skrzynki KSeF (ma numer KSeF). */
  zKsef: boolean;
  /** Źródła kosztów grupy, bez powtórzeń, najpierw KSeF („ze Skrzynki KSeF”, „ze zdjęcia”…). */
  zrodla?: readonly string[];
  /** Ile dokumentów w odczycie ma dubla (ten i pozostałe). */
  dokumentow?: number;
}

/** Początek odmowy: rozpoznają ją zadanie eksportu, historia eksportu i raport KPiR. */
export const ODMOWA_DUBLA_KOSZTU = 'Ten sam dokument jest w kosztach więcej niż raz: ';

const PARAGONY = new Set(['receipt', 'simplified_invoice']);

/** NIP do porównań: same cyfry, dokładnie 10, inaczej brak. */
function nipDoPorownan(value: unknown): string | null {
  const cyfry = typeof value === 'string' ? value.replace(/\D/g, '') : '';
  return cyfry.length === 10 ? cyfry : null;
}

/** Numer do porównań: bez odstępów, wielkimi literami („fv 1/10” = „FV1/10”). */
function numerDoPorownan(value: unknown): string | null {
  const klucz = typeof value === 'string' ? value.replace(/\s+/g, '').toUpperCase() : '';
  return klucz || null;
}

const dzien = (value: unknown): string => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : '');
/**
 * Kwota brutto tylko do porównań (bez liczenia): ta sama kwota z bazy jako liczba
 * albo tekst `numeric` („123.00”) daje ten sam zapis liczby.
 */
const brutto = (value: unknown): string => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? String(n) : '';
};

/** Klucz dokumentu kosztu (NIP, numer i rok wystawienia) albo `null`, gdy brakuje NIP-u z 10 cyfr albo numeru. */
export function kluczDokumentuKosztu(w: DokumentKosztu): string | null {
  const nip = nipDoPorownan(w.seller_nip);
  const numer = numerDoPorownan(w.document_number);
  if (!nip || !numer) return null;
  return `${nip}|${numer}|${dzien(w.issue_date).slice(0, 4)}`;
}

const zeSkrzynki = (w: DokumentKosztu) => w.source === 'ksef_inbox' || (w.ksef_invoice_id ?? null) !== null;

const paragon = (w: DokumentKosztu) => PARAGONY.has(costDocumentType(w));
const kolumna = (w: DokumentKosztu) => (typeof w.kpir_column === 'string' && w.kpir_column ? w.kpir_column : null);

/** Dwa koszty spoza KSeF tego samego klucza to kopia: to samo brutto (paragon także ten sam dzień) albo faktura w tej samej kolumnie KPiR. */
function kopiaSpozaKsef(a: DokumentKosztu, b: DokumentKosztu): boolean {
  if (paragon(a) || paragon(b)) return dzien(a.issue_date) === dzien(b.issue_date) && brutto(a.gross_amount) === brutto(b.gross_amount);
  return brutto(a.gross_amount) === brutto(b.gross_amount) || (kolumna(a) !== null && kolumna(a) === kolumna(b));
}

/** Grupa kosztów jednego dokumentu jest dublem: KSeF i spoza KSeF albo kopia spoza KSeF. */
function jestDublem(grupa: readonly DokumentKosztu[]): boolean {
  const spoza = grupa.filter((w) => !zeSkrzynki(w));
  if (spoza.length === 0) return false;
  if (spoza.length < grupa.length) return true;
  return spoza.some((a, i) => spoza.slice(i + 1).some((b) => kopiaSpozaKsef(a, b)));
}

/** Źródło kosztu w odmowie. */
function zrodlo(w: DokumentKosztu): string {
  if (zeSkrzynki(w)) return 'ze Skrzynki KSeF';
  if (w.source === 'ocr_photo') return 'ze zdjęcia';
  if (w.source === 'manual') return 'wpisany ręcznie';
  if (w.source === 'import') return 'z importu';
  return 'z innego źródła';
}

/** Pierwszy dokument (w kolejności wierszy), który jest wśród kosztów dublem, z liczbą takich dokumentów. */
export function zdublowanyDokument(wiersze: readonly DokumentKosztu[]): ZdublowanyDokument | null {
  const grupy = new Map<string, DokumentKosztu[]>();
  for (const w of wiersze) {
    const klucz = kluczDokumentuKosztu(w);
    if (klucz) grupy.set(klucz, [...(grupy.get(klucz) ?? []), w]);
  }
  const duble = [...grupy.values()].filter(jestDublem);
  if (duble.length === 0) return null;
  const grupa = duble[0];
  // Numer, nazwa i data jak w KSeF, gdy jest koszt z KSeF (oryginał), inaczej z pierwszego kosztu.
  const wzor = [...grupa.filter(zeSkrzynki), ...grupa.filter((w) => !zeSkrzynki(w))];
  return {
    numer: (wzor[0].document_number ?? '').trim(),
    sprzedawca: wzor.map((w) => w.seller_name?.trim()).find(Boolean) ?? 'sprzedawcy bez nazwy',
    data: dzien(wzor[0].issue_date) || null,
    ile: grupa.length,
    zKsef: grupa.some(zeSkrzynki),
    zrodla: [...new Set(wzor.map(zrodlo))],
    dokumentow: duble.length,
  };
}

/** Lista po polsku: „a”, „a i b”, „a, b i c”. */
const lista = (xs: readonly string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} i ${xs.at(-1)}`);

/** Odmowa dla klienta: numer, data, źródła, co z kosztami i wyjście (bez trybu rozkazującego, D8; bez nazwy sprzedawcy). */
export function komunikatDublaKosztu(d: ZdublowanyDokument): string {
  const data = d.data ? ` z ${formatIsoDatePl(d.data)}` : '';
  const zrodla = d.zrodla && d.zrodla.length > 0 ? `: ${lista(d.zrodla)}` : '';
  const wyjscie = d.zKsef
    ? 'Do kosztów wchodzi koszt z KSeF (ma numer KSeF), a przy koszcie ze zdjęcia albo wpisanym ręcznie wyłącza się w Kosztach „Uwzględnij w KPiR”.'
    : 'Do kosztów wchodzi jeden z nich, a przy pozostałych wyłącza się w Kosztach „Uwzględnij w KPiR”.';
  const inne = (d.dokumentow ?? 1) > 1 ? ` Takich dokumentów w tym okresie jest ${d.dokumentow}.` : '';
  return (
    `${ODMOWA_DUBLA_KOSZTU}${d.numer}${data} (${d.ile} razy${zrodla}), ` +
    'więc kosztów tego okresu teraz nie liczymy, żeby nie wpisać kosztu ani VAT do odliczenia podwójnie. ' +
    `${wyjscie}${inne}`
  );
}

export class ZdublowanyKosztError extends Error {
  /** Pewny dubel; przy samym podejrzeniu (`PodejrzanyDubelError`) go nie ma. Odczyty pokazują `message`, tego pola nikt nie czyta. */
  readonly dokument?: ZdublowanyDokument;

  constructor(dokument: ZdublowanyDokument | string) {
    super(typeof dokument === 'string' ? dokument : komunikatDublaKosztu(dokument));
    this.name = 'ZdublowanyKosztError';
    if (typeof dokument !== 'string') this.dokument = dokument;
  }
}

// ─── Podejrzenie (Z-077) ─────────────────────────────────────────────────────

/** Początek odmowy przy podejrzeniu, rozpoznawany w tych samych miejscach co `ODMOWA_DUBLA_KOSZTU`. */
export const ODMOWA_PODEJRZENIA_DUBLA = 'Dwa koszty wyglądają na ten sam dokument: ';

/** Odmowa przy pewnym dublu albo przy podejrzeniu, po treści zapisanej np. w historii eksportu. */
export const jestOdmowaDubla = (tresc: string): boolean => tresc.startsWith(ODMOWA_DUBLA_KOSZTU) || tresc.startsWith(ODMOWA_PODEJRZENIA_DUBLA);

/** Dwa podejrzane koszty: koszt z KSeF pierwszy, a bez niego ten z niższą kwotą. */
export interface ParaKosztow {
  zostaje: KosztZId;
  drugi: KosztZId;
  zKsef: boolean;
  /** Dwa paragony spoza KSeF: rozstrzyga numer kasy. */
  paragony: boolean;
  /** Klient odpowiedział „dwa różne dokumenty”: oba koszty się liczą. */
  rozne: boolean;
}

export const RODZAJ_DUBLA = 'dubel_kosztu';

/** Identyfikator pary w `odpowiedzi_ksiegowe.dotyczy_id`: oba UUID bez kresek, zawsze w tej samej kolejności (64 znaki). */
export const kluczPary = (a: string, b: string): string => [a, b].sort().join('').replace(/-/g, '');

/** Słabszy klucz: NIP, same litery i cyfry numeru i rok. Numer bez liter i cyfr nie ma klucza. */
function slabyKlucz(w: DokumentKosztu): string | null {
  const nip = nipDoPorownan(w.seller_nip);
  const numer = (w.document_number ?? '').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
  return nip && numer ? `${nip}|${numer}|${dzien(w.issue_date).slice(0, 4)}` : null;
}

/** Para o tym samym słabszym kluczu, która nie jest pewnym dublem (ten odmawia wcześniej). */
function podejrzane(a: DokumentKosztu, b: DokumentKosztu): boolean {
  if (zeSkrzynki(a) && zeSkrzynki(b)) return false;
  const tenSamNumer = kluczDokumentuKosztu(a) === kluczDokumentuKosztu(b);
  if (zeSkrzynki(a) || zeSkrzynki(b)) return !tenSamNumer;
  if (tenSamNumer && kopiaSpozaKsef(a, b)) return false;
  if (paragon(a) && paragon(b)) return dzien(a.issue_date) === dzien(b.issue_date);
  // OCR nazywa fakturę paragonem i odwrotnie, więc przy różnych rodzajach dzień nie rozstrzyga. Bez podejrzenia zostaje
  // tylko faktura rozpisana na dwie znane kolumny KPiR pod tym samym numerem.
  return !tenSamNumer || paragon(a) !== paragon(b) || kolumna(a) === null || kolumna(b) === null;
}

const kwota = (v: unknown) => Number(v ?? 0);

/** Kolejność w parze: koszt z KSeF, potem niższe brutto, niższy VAT do odliczenia i stały porządek po `id`. */
function kolejnosc(a: KosztZId, b: KosztZId): number {
  return (
    Number(zeSkrzynki(b)) - Number(zeSkrzynki(a)) ||
    kwota(a.gross_amount) - kwota(b.gross_amount) ||
    kwota(a.vat_deductible_amount) - kwota(b.vat_deductible_amount) ||
    (a.id < b.id ? -1 : 1)
  );
}

/** Podejrzane pary wśród kosztów, w kolejności wierszy; `rozne`: klucze par (`kluczPary`) z odpowiedzią „dwa różne dokumenty”. */
export function podejrzanePary(wiersze: readonly KosztZId[], rozne: ReadonlySet<string> = new Set()): ParaKosztow[] {
  const grupy = new Map<string, KosztZId[]>();
  for (const w of wiersze) {
    const klucz = slabyKlucz(w);
    if (klucz) grupy.set(klucz, [...(grupy.get(klucz) ?? []), w]);
  }
  return [...grupy.values()].flatMap((grupa) =>
    grupa.flatMap((a, i) =>
      grupa.slice(i + 1).filter((b) => podejrzane(a, b)).map((b) => {
        const [zostaje, drugi] = [a, b].sort(kolejnosc) as [KosztZId, KosztZId];
        const zKsef = zeSkrzynki(zostaje);
        return { zostaje, drugi, zKsef, paragony: !zKsef && paragon(a) && paragon(b), rozne: rozne.has(kluczPary(a.id, b.id)) };
      }),
    ),
  );
}

/** „FV/12/2027 z 05.02.2027 (ze Skrzynki KSeF, 1230,00 zł brutto)”, bez nazwy sprzedawcy. */
export function opisKosztu(w: DokumentKosztu): string {
  const data = dzien(w.issue_date);
  return `${(w.document_number ?? '').trim()}${data ? ` z ${formatIsoDatePl(data)}` : ''} (${zrodlo(w)}, ${formatPlMoney(kwota(w.gross_amount))} zł brutto)`;
}

/** Odmowa przy pierwszej parze bez odpowiedzi: oba koszty, skutek i wyjścia (NZ-TRESC-04, bez nazwy sprzedawcy). */
export function komunikatPodejrzenia(pary: readonly ParaKosztow[]): string {
  const { zostaje, drugi, paragony, zKsef } = pary[0]!;
  const inne = pary.length > 1 ? ` Takich par w tym okresie jest ${pary.length}.` : '';
  return (
    `${ODMOWA_PODEJRZENIA_DUBLA}${opisKosztu(zostaje)} i ${opisKosztu(drugi)}. ` +
    'Dopóki to nie jest wyjaśnione, kosztów tego okresu nie liczymy, żeby nie wpisać kosztu ani VAT do odliczenia podwójnie. ' +
    `Jeżeli to ten sam dokument, wystarczy ${zKsef ? 'przy koszcie spoza KSeF' : 'przy jednym z tych kosztów'} wyłączyć w Kosztach „Uwzględnij w KPiR”. ` +
    `W firmie z włączoną Księgowością pytanie o ${paragony ? 'numer kasy z obu paragonów' : 'te dwa dokumenty'} jest też w najnowszej aplikacji FaktWay na telefonie, na ekranie KPiR albo VAT. ` +
    `Dwa różne dokumenty, o które aplikacja nie pyta, sprawdzimy po zgłoszeniu w Pomocy.${inne}`
  );
}

export class PodejrzanyDubelError extends ZdublowanyKosztError {
  /** Wszystkie podejrzane pary odczytu, także te z odpowiedzią. */
  readonly pary: readonly ParaKosztow[];

  constructor(pary: readonly ParaKosztow[]) {
    super(komunikatPodejrzenia(pary.filter((p) => !p.rozne)));
    this.name = 'PodejrzanyDubelError';
    this.pary = pary;
  }
}

/** Dokładnie `{ dokument: 'rozne' }` przy kluczu pary; zapis w innym kształcie to brak odpowiedzi. */
const toRozne = (w: { dotyczy_id: string; odpowiedz: Record<string, unknown> | null }) =>
  /^[0-9a-f]{64}$/.test(w.dotyczy_id) && w.odpowiedz?.dokument === 'rozne' && Object.keys(w.odpowiedz).length === 1;

/** Pary z odpowiedzią „dwa różne dokumenty”. Inny zapis niczego nie zdejmuje, a błąd odczytu rzuca. */
async function czytajRozne(client: SupabaseClient, tenantId: string): Promise<Set<string>> {
  const wiersze = await readCompletePagesByKey<{ id: string; dotyczy_id: string; odpowiedz: Record<string, unknown> | null }>('odpowiedzi o kosztach', ({ afterId, limit, count, head }) => {
    let q = client
      .from('odpowiedzi_ksiegowe')
      .select('id, dotyczy_id, odpowiedz', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('rodzaj', RODZAJ_DUBLA)
      .eq('dotyczy', 'koszt');
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Set(wiersze.filter(toRozne).map((w) => w.dotyczy_id));
}

/** Rzuca `ZdublowanyKosztError`, gdy w wierszach jest pewny dubel. Odczyty przejdą na `sprawdzDubleKosztow` w następnym PR (Z-077). */
export function assertJedenKosztNaDokument(wiersze: readonly DokumentKosztu[]): void {
  const dubel = zdublowanyDokument(wiersze);
  if (dubel) throw new ZdublowanyKosztError(dubel);
}

/**
 * Jedyna droga odczytów kosztów (KPiR, raport, eksport, VAT, karty): najpierw pewny dubel, potem podejrzenia bez
 * odpowiedzi. Rzuca `ZdublowanyKosztError` albo `PodejrzanyDubelError`; zwraca pary, na które klient już odpowiedział.
 * Odpowiedzi czytamy tylko wtedy, gdy jest podejrzana para.
 */
export async function sprawdzDubleKosztow(client: SupabaseClient, tenantId: string, wiersze: readonly KosztZId[]): Promise<ParaKosztow[]> {
  const dubel = zdublowanyDokument(wiersze);
  if (dubel) throw new ZdublowanyKosztError(dubel);
  return sprawdzPodejrzenia(client, tenantId, wiersze);
}

/**
 * Same podejrzenia, dla kart kosztów: faktura z KSeF bez wiersza kosztu przy pewnym dublu się nie liczy (`purchasesWithExpense`).
 * Karty pokazują tylko odmowę z wyjściem. Pytania z odpowiedziami powstają z par KPiR i VAT, a tam są same koszty.
 */
export async function sprawdzPodejrzenia(client: SupabaseClient, tenantId: string, wiersze: readonly KosztZId[]): Promise<ParaKosztow[]> {
  if (podejrzanePary(wiersze).length === 0) return [];
  const pary = podejrzanePary(wiersze, await czytajRozne(client, tenantId));
  if (pary.some((p) => !p.rozne)) throw new PodejrzanyDubelError(pary);
  return pary;
}
