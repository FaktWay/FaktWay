/**
 * „Przelewy bez dokumentu” na ekranie „Bank” (Z-135): które wypływy z wczytanego
 * wyciągu klient może przekazać biuru pytaniem „Co to było?” (`payment.unknown`,
 * Z-020), i teksty tej części.
 *
 * Czysta funkcja `przelewyBezDokumentu` niczego nie czyta ani nie zapisuje. Dane
 * z bazy podaje `bez-dokumentu-dane.ts`, a zapis (samo pytanie, bez rachunku
 * i tytułu przelewu) jest dopiero po „Przekaż biuru”.
 *
 * Moduł bez importów serwerowych: bierze go też komponent kliencki.
 * Testy: `tests/unit/wyciag-bez-dokumentu.test.ts`.
 */

import { shiftMonth } from '@/lib/expenses/month';
import { addDaysToIsoDate } from '@/lib/format/warsaw-date';
import { STALA_NBP } from '@/lib/ksiegowosc/mikrorachunek';

import { dopasujKoszty, type KosztDoPrzelewu } from './koszty';
import { rachunekZnormalizowany } from './rachunek';
import { foldText, maKodPocztowy, nazwaBezAdresu } from './tekst';
import type { BankOperation } from './typy';

/** Cyfry od 3. do 13. rachunku składkowego ZUS: 60000002 to numer rozliczeniowy, 026 oznacza ZUS. */
const STALA_ZUS = '60000002026';

/** Koszt wystawiony wcześniej niż tyle dni przed przelewem nie jest już jego dokumentem. */
const DNI_PRZED_PRZELEWEM = 60;
/** Do tego dnia następnego miesiąca sprzedawca wystawia fakturę do przedpłaty (art. 106i ust. 2 ustawy o VAT). */
const DZIEN_FAKTURY_DO_PRZEDPLATY = '15';

/** Dlaczego wypływu nie ma na liście. Kolejność jest kolejnością sprawdzania i zdania pod listą. */
export const POWODY_POMINIECIA = ['waluta', 'bez_rachunku', 'podatki', 'wlasny', 'miesiac', 'wczesniej', 'dokument', 'prywatny'] as const;
export type PowodPominiecia = (typeof POWODY_POMINIECIA)[number];
export type Pominiete = Record<PowodPominiecia, number>;

const OPIS_POWODU: Record<PowodPominiecia, string> = {
  waluta: 'w innej walucie niż złoty',
  bez_rachunku: 'bez rachunku odbiorcy, czyli opłaty banku, płatności kartą i wypłaty z bankomatu',
  podatki: 'do ZUS albo na mikrorachunek podatkowy',
  wlasny: 'na własny rachunek',
  miesiac: 'z miesiąca, którego biuro nie prowadzi albo który już zatwierdziło',
  wczesniej: 'przekazane biuru albo pominięte wcześniej',
  dokument: 'z dokumentem w Wydatkach',
  prywatny: 'do odbiorcy oznaczonego w ostatnich 12 miesiącach jako „Prywatne”',
};

/** Koszt firmy, który może być dokumentem przelewu. */
export interface KosztZDokumentem {
  /** Dzień wystawienia, RRRR-MM-DD. */
  wystawiony: string;
  /** Brutto w groszach; `null`, gdy kwoty w złotych nie znamy (dokument w walucie bez kursu). */
  bruttoGr: number | null;
  rachunek: string | null;
}

export interface DanePrzelewow {
  nazwaFirmy: string;
  /** Rachunki firmy z ustawień i z wcześniejszych wyciągów; rachunki z tego pliku dokłada funkcja. */
  rachunkiFirmy: readonly (string | null)[];
  /** Miesiące `RRRR-MM`, które prowadzi biuro i których jeszcze nie zatwierdziło. */
  miesiaceBiura: ReadonlySet<string>;
  /** Koszty z listy „Do zapłaty” na rachunki z pliku (`dopasujKoszty`). */
  doZaplaty: readonly KosztDoPrzelewu[];
  /** Koszty wystawione w okresie `okresKosztow`. */
  koszty: readonly KosztZDokumentem[];
  /** Operacje zapisane wcześniej: klucz i stan (`bank_known_operations`). */
  znane: ReadonlyMap<string, string>;
  /** Klucze przelewów, o które pytanie już powstało, bez względu na to, jak się skończyło. */
  przekazane: ReadonlySet<string>;
  /** Te z nich, na które klient jeszcze nie odpowiedział. */
  czekaja: ReadonlySet<string>;
  /** Odbiorcy z odpowiedzią „Prywatne”, zapisani przez `nazwaOdbiorcy`. */
  prywatni: ReadonlySet<string>;
}

/** Wiersz listy: to samo, co zobaczy biuro. */
export interface PrzelewBezDokumentu {
  /** Klucz operacji (`operationKeys`), ten sam przy ponownym wczytaniu i w innym formacie. */
  key: string;
  /** RRRR-MM-DD. */
  data: string;
  /** Dodatnia. */
  kwotaGr: number;
  odbiorca: string | null;
}

/** Nazwa odbiorcy do porównań: bez adresu, wielkości liter, polskich znaków i nadmiarowych odstępów. */
export function nazwaOdbiorcy(nazwa: string | null | undefined): string | null {
  const czysta = nazwaBezAdresu(nazwa);
  return czysta === null ? null : foldText(czysta);
}

/** Forma prawna nie odróżnia firm: „Kowalski sp. z o.o.” to nie „Jan Kowalski sp. z o.o.”. */
const FORMA_PRAWNA = new Set(['SP', 'SPOLKA', 'OGRANICZONA', 'ODPOWIEDZIALNOSCIA', 'ZOO', 'SA']);

function slowa(nazwa: string | null): Set<string> {
  return new Set((nazwaOdbiorcy(nazwa) ?? '').split(/[^A-Z0-9]+/).filter((s) => s.length > 1 && !FORMA_PRAWNA.has(s)));
}

/**
 * Czy odbiorca to właściciel: co najmniej dwa słowa, wszystkie są w nazwie firmy (kolejność bywa odwrotna).
 * Gdy bank dokleił adres, którego nie da się odciąć w całości („JANA PAWŁA II 10 00-950”), liczą się dwa pierwsze.
 */
export function odbiorcaToFirma(odbiorca: string | null, nazwaFirmy: string): boolean {
  const wszystkie = [...slowa(odbiorca)];
  const kto = maKodPocztowy(odbiorca) ? wszystkie.slice(0, 2) : wszystkie;
  const firma = slowa(nazwaFirmy);
  return kto.length >= 2 && kto.every((s) => firma.has(s));
}

/** Rachunek składkowy ZUS albo mikrorachunek podatkowy, po samym numerze (moduł składek może być wyłączony). */
function rachunekPodatkowy(rachunek: string): boolean {
  if (!/^PL\d{26}$/.test(rachunek)) return false;
  const stala = rachunek.slice(4, 15);
  return stala === STALA_ZUS || stala === STALA_NBP;
}

/** Dni wystawienia (włącznie), w których koszt może być dokumentem przelewu z tego dnia. */
export function okresKosztow(dzienPrzelewu: string): { od: string; do: string } {
  const od = addDaysToIsoDate(dzienPrzelewu, -DNI_PRZED_PRZELEWEM);
  if (od === null) throw new Error('Przelew z wyciągu ma niepoprawny dzień');
  return { od, do: `${shiftMonth(dzienPrzelewu.slice(0, 7), 1)}-${DZIEN_FAKTURY_DO_PRZEDPLATY}` };
}

/**
 * Przelewy w złotych, do których wciąż nie ma kosztu na tę samą kwotę z okresu `okresKosztow` (Z-165). Jeden koszt zamyka jeden przelew.
 * Późniejszy przelew ma późniejszy początek i nie wcześniejszy koniec okresu, więc branie po kolei najstarszego pasującego kosztu
 * zamyka ich najwięcej, ile się da. Dopasowanie nie patrzy na sprzedawcę: przy dwóch równych kwotach zostaje przelew późniejszy.
 */
export function przelewyBezKosztu<P extends { id: string; kwotaGr: number; okres: { od: string; do: string } }>(przelewy: readonly P[], koszty: readonly Pick<KosztZDokumentem, 'wystawiony' | 'bruttoGr'>[]): P[] {
  const wolne = [...koszty].sort((a, b) => a.wystawiony.localeCompare(b.wystawiony));
  return [...przelewy]
    .sort((a, b) => a.okres.od.localeCompare(b.okres.od) || a.id.localeCompare(b.id))
    .filter(({ kwotaGr, okres }) => {
      const i = wolne.findIndex((k) => k.bruttoGr === kwotaGr && k.wystawiony >= okres.od && k.wystawiony <= okres.do);
      if (i >= 0) wolne.splice(i, 1);
      return i < 0;
    });
}

function maDokument(op: BankOperation, rachunek: string, { doZaplaty, koszty }: DanePrzelewow): boolean {
  if (dopasujKoszty(op, doZaplaty) !== null) return true;
  const okres = okresKosztow(op.bookingDate);
  return koszty.some(
    (k) =>
      k.wystawiony >= okres.od &&
      k.wystawiony <= okres.do &&
      (k.bruttoGr === -op.amountGrosze || rachunekZnormalizowany(k.rachunek) === rachunek),
  );
}

/**
 * Lista do przekazania, od największej kwoty, i liczba pominiętych z każdego powodu.
 * `keys` to `operationKeys(wyplywyZlote(operations))`, w tej samej kolejności.
 * `czekajace` to przelewy z pliku, o które pytanie już czeka: potrzebne tylko przy ponowieniu.
 */
export function przelewyBezDokumentu(
  operations: readonly BankOperation[],
  keys: readonly string[],
  dane: DanePrzelewow,
): { przelewy: PrzelewBezDokumentu[]; pominiete: Pominiete; czekajace: PrzelewBezDokumentu[] } {
  const wlasne = new Set([...operations.map((op) => op.account), ...dane.rachunkiFirmy].map((r) => rachunekZnormalizowany(r)));
  const klucze = new Map(wyplywyZlote(operations).map((op, i) => [op, keys[i]!]));
  const pominiete = Object.fromEntries(POWODY_POMINIECIA.map((p) => [p, 0])) as Pominiete;
  const przelewy: PrzelewBezDokumentu[] = [];
  const czekajace: PrzelewBezDokumentu[] = [];

  const powod = (op: BankOperation, key: string | undefined): PowodPominiecia | null => {
    if (key === undefined) return 'waluta';
    const rachunek = rachunekZnormalizowany(op.counterpartyAccount);
    if (rachunek === null) return 'bez_rachunku';
    if (rachunekPodatkowy(rachunek)) return 'podatki';
    if (wlasne.has(rachunek) || odbiorcaToFirma(op.counterpartyName, dane.nazwaFirmy)) return 'wlasny';
    if (!dane.miesiaceBiura.has(op.bookingDate.slice(0, 7))) return 'miesiac';
    const stan = dane.znane.get(key);
    if (dane.przekazane.has(key) || (stan !== undefined && stan !== 'confirmed')) return 'wczesniej';
    if (stan === 'confirmed' || maDokument(op, rachunek, dane)) return 'dokument';
    const odbiorca = nazwaOdbiorcy(op.counterpartyName);
    return odbiorca !== null && dane.prywatni.has(odbiorca) ? 'prywatny' : null;
  };

  for (const op of operations) {
    if (op.amountGrosze >= 0) continue;
    const key = klucze.get(op);
    const dlaczego = powod(op, key);
    if (dlaczego !== null) pominiete[dlaczego] += 1;
    if (dlaczego === null || (key !== undefined && dane.czekaja.has(key))) {
      const cel = dlaczego === null ? przelewy : czekajace;
      cel.push({ key: key!, data: op.bookingDate, kwotaGr: -op.amountGrosze, odbiorca: nazwaBezAdresu(op.counterpartyName) });
    }
  }
  // Stała kolejność: dwa te same żądania naraz przekazują te same przelewy.
  przelewy.sort((a, b) => b.kwotaGr - a.kwotaGr || a.data.localeCompare(b.data) || (a.key < b.key ? -1 : 1));
  return { przelewy, pominiete, czekajace };
}

/** Wypływy w złotych, po których liczy się klucz, tak jak przy zapłatach kosztów (ten sam przelew ma jeden klucz). */
export function wyplywyZlote(operations: readonly BankOperation[]): BankOperation[] {
  return operations.filter((op) => op.amountGrosze < 0 && op.currency === 'PLN');
}

// ─── Wynik akcji i teksty ekranu ─────────────────────────────────────────

export interface CzescPrzelewow {
  przelewy: PrzelewBezDokumentu[];
  pominiete: Pominiete;
  /** Ile pytań można teraz zadać, żeby na odpowiedź nie czekało więcej niż `limit`. */
  wolne: number;
  limit: number;
  /** Cztery takie pytania odłożone przez „Nie teraz” w 30 dni: nowych na razie nie zadajemy. */
  wyciszone: boolean;
}

/** `czesc: null`: ekran jest taki jak bez tej funkcji (firma bez biura, funkcja wyłączona, miesiąc poza biurem). */
export type ProposeBankQuestionsResult = { success: true; czesc: CzescPrzelewow | null } | { success: false; error: string };
export type PassBankTransfersResult = { success: true; message: string } | { success: false; error: string };

export const QUESTIONS_FAILED =
  'Nie udało się przygotować listy przelewów bez dokumentu, więc żadnego nie pokazujemy. Wczytaj ten sam plik jeszcze raz: operacje zapisane wcześniej nie wejdą drugi raz.';
export const PASS_FAILED =
  'Nie udało się przekazać wszystkich przelewów. Kliknij „Przekaż biuru” jeszcze raz: przelew przekazany wcześniej nie pójdzie drugi raz.';
export const PASS_ROLE_REFUSAL = 'Przelewy przekazuje biuru właściciel, administrator albo członek firmy. Księgowa ma tu wgląd.';
export const PASS_UNAVAILABLE =
  'Tych przelewów nie da się teraz przekazać: firma nie ma biura z pytaniami w aplikacji albo miesiąca z tego pliku biuro nie prowadzi lub już go zatwierdziło.';
export const PASS_NOTHING = 'Na liście nie ma już wybranych przelewów, więc nic nie przekazaliśmy. Wczytaj ten sam plik jeszcze raz.';
export const PASS_MUTED =
  'Kilka pytań o przelewy z ostatnich 30 dni odłożono przyciskiem „Nie teraz”, więc nowych na razie nie zadajemy. Te przelewy można wyjaśnić z biurem bezpośrednio.';

/** Co zobaczy biuro i gdzie przyjdzie pytanie: stoi przy przycisku „Przekaż biuru”. */
export const CO_ZOBACZY_BIURO =
  'Biuro zobaczy kwotę, dzień i nazwę odbiorcy, a potem Twoją odpowiedź. Rachunku odbiorcy i tytułu przelewu nie zapisujemy. Pytanie „Co to było?” przyjdzie w aplikacji FaktWay na telefonie, a odpowie na nie właściciel albo administrator firmy.';

/** Dopisek do informacji przy wczytaniu pliku, tylko w firmie, która ma tę część. */
export const PRIVACY_NOTE_QUESTIONS =
  'Przelew bez dokumentu zapisujemy tylko po kliknięciu „Przekaż biuru”: kwotę, dzień, nazwę odbiorcy i znacznik operacji, bez rachunku i tytułu.';

export const limitZajety = (limit: number) =>
  `Na odpowiedź czeka już tyle pytań o przelewy i auta, ile może naraz (${limit}). Gdy na nie odpowiesz, wystarczy wczytać ten sam plik jeszcze raz.`;

/** Zdanie nad przyciskiem, gdy wybranych jest więcej niż wolnych miejsc. */
export const czescTeraz = (teraz: number, wybrane: number, limit: number) =>
  `Naraz na odpowiedź czeka najwyżej ${limit} pytań o przelewy i auta, więc teraz przekażesz przelewy o największych kwotach (${teraz}). Zostanie: ${wybrane - teraz}. Po odpowiedziach wystarczy wczytać ten sam plik jeszcze raz.`;

/** `czeka`: czy któreś pytanie z tego przekazania jest otwarte (po ponowieniu klient mógł już odpowiedzieć na wszystkie). */
export function przekazanoText({ przekazane, zostalo, czeka, wyciszone }: { przekazane: number; zostalo: number; czeka: boolean; wyciszone: boolean }): string {
  const zdania = [`Przelewy przekazane biuru: ${przekazane}.`];
  if (czeka) zdania.push('Pytanie „Co to było?” czeka w aplikacji FaktWay na telefonie.');
  if (zostalo > 0) zdania.push(`Zostało: ${zostalo}.`, wyciszone ? PASS_MUTED : 'Po odpowiedziach wystarczy wczytać ten sam plik jeszcze raz.');
  return zdania.join(' ');
}

/** Dopisek do podsumowania po wczytaniu pliku; lista jest niżej na stronie. */
export const podsumowaniePrzelewow = (liczba: number): string | null =>
  liczba > 0 ? `Przelewy bez dokumentu (${liczba}) są niżej: można je przekazać biuru.` : null;

/** Zdanie pod listą: ile wypływów z pliku na niej nie ma i dlaczego; `null`, gdy są wszystkie. */
export function zdaniePominietych(pominiete: Pominiete): string | null {
  const czesci = POWODY_POMINIECIA.filter((p) => pominiete[p] > 0).map((p) => `${OPIS_POWODU[p]}: ${pominiete[p]}`);
  if (czesci.length === 0) return null;
  const razem = POWODY_POMINIECIA.reduce((s, p) => s + pominiete[p], 0);
  return `Wypływy z tego pliku, których nie ma na liście: ${razem} (${czesci.join('; ')}).`;
}
