import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { PARAMETRY_KADR, type ParametryKadr } from '@/lib/kadry/parametry';
import { czyDzien, dataPrzychodu, rokDnia } from '@/lib/kadry/rachunek/data-przychodu';
import { odmowa } from '@/lib/kadry/rachunek/odmowy';
import { policzRachunekZaWylacznikiem } from '@/lib/kadry/rachunek/za-wylacznikiem';
import type {
  Dotychczas,
  Odmowa,
  PowodOdmowy,
  Rachunek,
  RodzajKosztow,
  TytulZlecenia,
  WejscieRachunku,
} from '@/lib/kadry/rachunek/typy';
import { czyKadryWlaczone } from '@/lib/kadry/wylacznik';

/**
 * Szkic, zatwierdzenie i korekta rachunku do umowy zlecenia i o dzieło
 * (plan kadr i płac, K4). Warstwa między ekranem i silnikiem K3 a tabelą
 * `kadry_rachunki` (00299).
 *
 * - Każda funkcja zaczyna od wyłącznika `kadry` (I-17): wyłączony albo błąd
 *   odczytu to odmowa przed dotknięciem bazy.
 * - Silnik liczy tylko z pełnych oświadczeń (I-9): tytuł ubezpieczenia
 *   i rodzaj kosztów wynikają z karty osoby i umowy; brak albo niejednoznaczność
 *   to odmowa z wyjściem, nigdy tytuł domyślny. Do bazy trafia tylko udane
 *   wyliczenie.
 * - Sumy narastające z roku (limit podstawy składek, koszty autorskie, próg
 *   podatkowy, ulga dla młodych) to kwoty „przed FaktWay” podane przez klienta
 *   plus zatwierdzone rachunki tej osoby z tego roku, bez zastąpionych korektą.
 *   Szkice do sum nie wchodzą. Rachunek z datą wcześniejszą niż zatwierdzony
 *   odmawia (kolejność dat), bo sumy narastające liczy się po kolei.
 * - Zatwierdzenie przelicza szkic na świeżych sumach i porównuje z zapisanym
 *   wynikiem; różnica (zmiana rejestru, późniejsze zatwierdzenie) to odmowa
 *   „przelicz szkic”. Niezmienność zatwierdzonego rachunku i aktualność sum
 *   pilnuje też wyzwalacz bazy (00299, I-6), a audyt (I-14) robi wyzwalacz.
 * - Ponowienie: zatwierdzenie już zatwierdzonego rachunku nic nie zmienia
 *   i zwraca ten sam wynik; przeliczenie szkicu z `rachunekId` nadpisuje
 *   szkic; zapis nowego szkicu bez `rachunekId` po ponowieniu daje drugi
 *   szkic (szkic nie wchodzi do sum ani do dokumentów, więc to bez skutku).
 *   Korektę jednego rachunku może mieć tylko jeden wiersz (indeks unikalny).
 *
 * Klient bazy to klient z sesji użytkownika (RLS: zapis owner i admin).
 * Tu nie ma logowania, `logAudit` ani zdarzeń pg-boss, a w `wejscie` nie ma
 * danych osobowych (I-11).
 */

export type KodOdmowyRachunku =
  | PowodOdmowy
  | 'nie_znaleziono'
  | 'sprzeczne_oswiadczenia'
  | 'wczesniejsza_data'
  | 'korygowac_mozna_zatwierdzony'
  | 'pozniejsze_rachunki'
  | 'korekta_juz_istnieje'
  | 'zmiana_roku_korekty'
  | 'zla_umowa'
  | 'rachunek_zatwierdzony'
  | 'szkic_nieaktualny'
  | 'blad_bazy';

/** Odmowa z wyjściem: `komunikat` dla klienta (co zrobić), `operator` dla wsparcia (ścieżka). */
export class RachunekOdmowaError extends Error {
  constructor(
    readonly kod: KodOdmowyRachunku,
    readonly komunikat: string,
    readonly operator: string,
  ) {
    super(`${kod}: ${komunikat}`);
    this.name = 'RachunekOdmowaError';
  }
}

export interface KontekstRachunku {
  tenantId: string;
}

export interface WejscieSzkicu {
  umowaId: string;
  /** Tylko przy przeliczeniu istniejącego szkicu. */
  rachunekId?: string;
  dataWyplaty: string;
  dataPostawieniaDoDyspozycji: string | null;
  przychodGr: number;
  naRzeczWlasnegoPracodawcy: boolean | null;
  chorobowe: boolean | null;
  ulgaDlaMlodych: boolean | null;
  podstawaInnegoTytuluGr: number | null;
  minuty?: number | null;
  /** Sumy narastające z roku sprzed rachunków w FaktWay (zero też trzeba podać wprost). */
  dotychczasPrzed: Dotychczas;
}

/** Wejście zapisane w bazie: wejście silnika i kwoty „przed FaktWay” (bez danych osobowych). */
export type WejscieZapisane = WejscieRachunku & { dotychczasPrzed: Dotychczas };

export interface WynikZapisu {
  rachunekId: string;
  rachunek: Rachunek;
}

export interface WynikZatwierdzenia {
  rachunekId: string;
  rachunek: Rachunek;
  juzZatwierdzony: boolean;
}

const DOKUMENT = 'Rachunek do umowy zlecenia lub o dzieło';
const SCIEZKA_BAZA =
  'Operator: sprawdź błąd w logach aplikacji i wiersz w tabeli kadry_rachunki (service_role), runbook docs/runbooks/wdrozenie-produkcji.md.';
const SCIEZKA_KARTA =
  'Operator: dane uzupełnia klient w karcie osoby i umowy; to nie jest brak po stronie wsparcia, a rachunku nie wolno liczyć z domyślnych założeń.';
const SCIEZKA_KOREKTA = 'Operator: brak, to rozstrzygnięcie klienta (kolejność rachunków); wiersze w kadry_rachunki (service_role) tylko do odczytu.';

function blad(kod: KodOdmowyRachunku, komunikat: string, operator: string): RachunekOdmowaError {
  return new RachunekOdmowaError(kod, komunikat, operator);
}

function zOdmowy(o: Odmowa): RachunekOdmowaError {
  return new RachunekOdmowaError(o.powod, o.komunikat, o.operator);
}

async function wymagajWlaczonego(): Promise<void> {
  let wlaczone = false;
  try {
    wlaczone = (await czyKadryWlaczone()) === true;
  } catch {
    wlaczone = false;
  }
  if (!wlaczone) {
    const w = odmowa('kadry_wylaczone');
    if (!w.ok) throw zOdmowy(w.odmowa);
  }
}

const bladBazy = () => blad('blad_bazy', `${DOKUMENT} nie został zapisany. Spróbuj ponownie za chwilę.`, SCIEZKA_BAZA);
const nieZnaleziono = () =>
  blad('nie_znaleziono', `${DOKUMENT}: nie znaleziono umowy albo rachunku w Twojej firmie. Odśwież stronę i wybierz go jeszcze raz.`, SCIEZKA_BAZA);

interface OsobaWiersz {
  id: string;
  inny_tytul: string | null;
  uczen_student: boolean | null;
  emeryt_rencista: boolean | null;
}
interface UmowaWiersz {
  id: string;
  osoba_id: string;
  typ: 'zlecenie' | 'dzielo';
  prawa_autorskie: boolean | null;
}
interface RachunekWiersz {
  id: string;
  umowa_id: string;
  osoba_id: string;
  status: 'szkic' | 'zatwierdzony';
  rok: number;
  koryguje_id: string | null;
  wejscie: WejscieZapisane;
  wynik: Rachunek;
  zatwierdzony_at?: string | null;
}

/** I-3: tytuł wynika z oświadczeń osoby; brak albo niejednoznaczność to odmowa, nie tytuł domyślny. */
function tytulZOsoby(o: OsobaWiersz): TytulZlecenia | null {
  if (o.inny_tytul === null || o.uczen_student === null || o.emeryt_rencista === null) return null;
  if (o.uczen_student && o.emeryt_rencista) {
    throw sprzeczne();
  }
  if (o.uczen_student || o.emeryt_rencista) {
    // Status ucznia, studenta albo emeryta obok innego tytułu to osobne rozstrzygnięcie księgowej (plan, Z2-Z4).
    if (o.inny_tytul !== 'brak') throw sprzeczne();
    return o.uczen_student ? 'uczen_student' : 'emeryt_rencista';
  }
  return o.inny_tytul === 'brak' ? 'jedyny' : 'inny_tytul';
}

function sprzeczne(): RachunekOdmowaError {
  return blad(
    'sprzeczne_oswiadczenia',
    `${DOKUMENT} nie powstał: oświadczenia w karcie osoby (status ucznia, studenta lub emeryta i inny tytuł ubezpieczenia) nie pozwalają jednoznacznie ustalić ubezpieczeń. Sprawdź oświadczenia z osobą i popraw je w karcie, a jeśli są prawdziwe, zapytaj księgową kadrową, bo takiego przypadku program nie rozstrzyga sam.`,
    SCIEZKA_KARTA,
  );
}

function koszty(u: UmowaWiersz): RodzajKosztow | null {
  if (u.typ === 'zlecenie') return 'zwykle';
  if (u.prawa_autorskie === null) return null;
  return u.prawa_autorskie ? 'autorskie' : 'zwykle';
}

function liczba(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw bladBazy();
  return v;
}

function kanon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(kanon).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${kanon(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

async function wiersz<T>(zapytanie: PromiseLike<{ data: unknown; error: unknown }>): Promise<T | null> {
  const { data, error } = await zapytanie;
  if (error) throw bladBazy();
  return (data as T | null) ?? null;
}

async function wczytajUmowe(klient: SupabaseClient, tenantId: string, umowaId: string): Promise<{ umowa: UmowaWiersz; osoba: OsobaWiersz }> {
  const umowa = await wiersz<UmowaWiersz>(
    klient.from('kadry_umowy').select('id, osoba_id, typ, prawa_autorskie').eq('tenant_id', tenantId).eq('id', umowaId).maybeSingle(),
  );
  if (!umowa) throw nieZnaleziono();
  const osoba = await wiersz<OsobaWiersz>(
    klient.from('kadry_osoby').select('id, inny_tytul, uczen_student, emeryt_rencista').eq('tenant_id', tenantId).eq('id', umowa.osoba_id).maybeSingle(),
  );
  if (!osoba) throw nieZnaleziono();
  return { umowa, osoba };
}

/** Zatwierdzone rachunki osoby z roku, bez zastąpionych korektą i bez wskazanego do poprawienia. */
async function zatwierdzoneOsoby(klient: SupabaseClient, tenantId: string, osobaId: string, rok: number, pomin: string | null): Promise<RachunekWiersz[]> {
  const { data, error } = await klient
    .from('kadry_rachunki')
    .select('id, umowa_id, osoba_id, status, rok, koryguje_id, wejscie, wynik, zatwierdzony_at')
    .eq('tenant_id', tenantId)
    .eq('osoba_id', osobaId)
    .eq('rok', rok)
    .eq('status', 'zatwierdzony');
  if (error) throw bladBazy();
  const wszystkie = (data ?? []) as RachunekWiersz[];
  const zastapione = new Set(wszystkie.map((r) => r.koryguje_id).filter((x): x is string => x !== null));
  return wszystkie.filter((r) => !zastapione.has(r.id) && r.id !== pomin);
}

function dodaj(a: Dotychczas, b: Dotychczas): Dotychczas {
  return {
    podstawaLimituSpolecznychGr: a.podstawaLimituSpolecznychGr + b.podstawaLimituSpolecznychGr,
    kosztyAutorskieGr: a.kosztyAutorskieGr + b.kosztyAutorskieGr,
    podstawaZaliczkiGr: a.podstawaZaliczkiGr + b.podstawaZaliczkiGr,
    przychodZwolnionyGr: a.przychodZwolnionyGr + b.przychodZwolnionyGr,
  };
}

function sumaZRachunkow(rachunki: RachunekWiersz[]): Dotychczas {
  return rachunki.reduce<Dotychczas>(
    (suma, r) =>
      dodaj(suma, {
        podstawaLimituSpolecznychGr: liczba(r.wynik.podstawaSpolecznaGr),
        kosztyAutorskieGr: r.wejscie.koszty === 'autorskie' ? liczba(r.wynik.kosztyGr) : 0,
        podstawaZaliczkiGr: liczba(r.wynik.podstawaZaliczkiGr),
        przychodZwolnionyGr: liczba(r.wynik.zwolnionyZPitGr),
      }),
    { podstawaLimituSpolecznychGr: 0, kosztyAutorskieGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 },
  );
}

function sprawdzPrzed(d: Dotychczas): void {
  const wartosci = [d?.podstawaLimituSpolecznychGr, d?.kosztyAutorskieGr, d?.podstawaZaliczkiGr, d?.przychodZwolnionyGr];
  if (!wartosci.every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) {
    const w = odmowa('nieprawidlowe_dane');
    if (!w.ok) throw zOdmowy(w.odmowa);
  }
}

interface Przygotowane {
  osobaId: string;
  rok: number;
  zapisane: WejscieZapisane;
  rachunek: Rachunek;
}

/** Wspólna ścieżka szkicu i zatwierdzenia: oświadczenia, sumy narastające, silnik K3. */
async function przygotuj(
  klient: SupabaseClient,
  tenantId: string,
  wejscie: Omit<WejscieSzkicu, 'rachunekId'>,
  rejestr: Readonly<Record<number, ParametryKadr>>,
  pomin: string | null,
): Promise<Przygotowane> {
  const { umowa, osoba } = await wczytajUmowe(klient, tenantId, wejscie.umowaId);
  sprawdzPrzed(wejscie.dotychczasPrzed);
  const tytul = tytulZOsoby(osoba);
  const bazowe: WejscieRachunku = {
    typUmowy: umowa.typ,
    dataWyplaty: wejscie.dataWyplaty,
    dataPostawieniaDoDyspozycji: wejscie.dataPostawieniaDoDyspozycji,
    przychodGr: wejscie.przychodGr,
    koszty: koszty(umowa),
    tytul: umowa.typ === 'dzielo' ? null : tytul,
    podstawaInnegoTytuluGr: wejscie.podstawaInnegoTytuluGr,
    naRzeczWlasnegoPracodawcy: wejscie.naRzeczWlasnegoPracodawcy,
    chorobowe: wejscie.chorobowe,
    ulgaDlaMlodych: wejscie.ulgaDlaMlodych,
    minuty: wejscie.minuty ?? null,
    dotychczas: wejscie.dotychczasPrzed,
  };

  let dotychczas = wejscie.dotychczasPrzed;
  let rok = 0;
  if (czyDzien(wejscie.dataWyplaty) && (wejscie.dataPostawieniaDoDyspozycji === null || czyDzien(wejscie.dataPostawieniaDoDyspozycji))) {
    const dzien = dataPrzychodu(wejscie.dataWyplaty, wejscie.dataPostawieniaDoDyspozycji);
    rok = rokDnia(dzien);
    const wczesniejsze = await zatwierdzoneOsoby(klient, tenantId, osoba.id, rok, pomin);
    if (wczesniejsze.some((r) => String(r.wynik.dataPrzychodu) > dzien)) {
      throw blad(
        'wczesniejsza_data',
        `${DOKUMENT} nie powstał: ta osoba ma już zatwierdzony rachunek z późniejszą datą przychodu w tym roku. Sumy narastające liczymy po kolei, więc wprowadzaj rachunki w kolejności dat albo popraw późniejszy rachunek korektą.`,
        SCIEZKA_KOREKTA,
      );
    }
    dotychczas = dodaj(wejscie.dotychczasPrzed, sumaZRachunkow(wczesniejsze));
  }

  const zapisane: WejscieZapisane = { ...bazowe, dotychczas, dotychczasPrzed: wejscie.dotychczasPrzed };
  const wynik = await policzRachunekZaWylacznikiem({ ...bazowe, dotychczas }, rejestr);
  if (!wynik.ok) throw zOdmowy(wynik.odmowa);
  return { osobaId: osoba.id, rok: wynik.rachunek.rok, zapisane, rachunek: wynik.rachunek };
}

function wierszDoZapisu(p: Przygotowane) {
  return { rok: p.rok, data_przychodu: p.rachunek.dataPrzychodu, wejscie: p.zapisane, wynik: p.rachunek };
}

function mapujBladZapisu(error: { code?: string; message?: string }): RachunekOdmowaError {
  if (error.code === '23505') {
    return blad(
      'korekta_juz_istnieje',
      `${DOKUMENT}: ten rachunek ma już korektę. Otwórz ją na liście rachunków i popraw jej szkic albo zatwierdź.`,
      SCIEZKA_KOREKTA,
    );
  }
  if (error.code === '23514') {
    return blad(
      'szkic_nieaktualny',
      `${DOKUMENT} nie został zapisany, bo stan rachunków tej osoby zmienił się w międzyczasie. Przelicz szkic jeszcze raz.`,
      `Operator: odmowa wyzwalacza guard_kadry_rachunki (${error.message ?? 'brak treści'}), migracja 00299.`,
    );
  }
  return bladBazy();
}

async function zapiszWiersz(
  klient: SupabaseClient,
  tenantId: string,
  p: Przygotowane,
  umowaId: string,
  opcje: { rachunekId?: string; korygujeId?: string | null },
): Promise<string> {
  if (opcje.rachunekId) {
    const { data, error } = await klient
      .from('kadry_rachunki')
      .update(wierszDoZapisu(p))
      .eq('tenant_id', tenantId)
      .eq('id', opcje.rachunekId)
      .eq('status', 'szkic')
      .select('id');
    if (error) throw mapujBladZapisu(error as { code?: string; message?: string });
    if (!data || data.length === 0) {
      throw blad(
        'rachunek_zatwierdzony',
        `${DOKUMENT} jest już zatwierdzony albo nie istnieje, więc nie można go przeliczyć. Zatwierdzony rachunek poprawia się korektą.`,
        SCIEZKA_KOREKTA,
      );
    }
    return opcje.rachunekId;
  }
  const id = randomUUID();
  const { error } = await klient.from('kadry_rachunki').insert({
    id,
    tenant_id: tenantId,
    osoba_id: p.osobaId,
    umowa_id: umowaId,
    status: 'szkic',
    koryguje_id: opcje.korygujeId ?? null,
    ...wierszDoZapisu(p),
  });
  if (error) throw mapujBladZapisu(error as { code?: string; message?: string });
  return id;
}

/**
 * Szkic korekty zostaje w roku poprawianego rachunku: inaczej po zatwierdzeniu pierwotny rachunek
 * zniknąłby z sum narastających swojego roku, a korekta wpadłaby do innego (błędne składki i zaliczki
 * następnych rachunków). Sprawdzane przed silnikiem, żeby odmowa miała właściwą przyczynę.
 */
async function wymagajRokuPoprawianego(
  klient: SupabaseClient,
  tenantId: string,
  korygowanyId: string,
  dataWyplaty: string,
  dataPostawienia: string | null,
): Promise<void> {
  if (!czyDzien(dataWyplaty) || (dataPostawienia !== null && !czyDzien(dataPostawienia))) return;
  const rokNowy = rokDnia(dataPrzychodu(dataWyplaty, dataPostawienia));
  const x = await wiersz<{ rok: number }>(
    klient.from('kadry_rachunki').select('rok').eq('tenant_id', tenantId).eq('id', korygowanyId).maybeSingle(),
  );
  if (!x) throw nieZnaleziono();
  if (x.rok !== rokNowy) {
    throw blad(
      'zmiana_roku_korekty',
      `${DOKUMENT}: korekta nie może przenieść wypłaty do innego roku, bo zmienia się wtedy zestaw zasad i sum. Zachowaj rok poprawianego rachunku.`,
      SCIEZKA_KOREKTA,
    );
  }
}

/** Nowy szkic albo przeliczenie istniejącego (z `rachunekId`). Odmowa silnika nic nie zapisuje. */
export async function zapiszSzkicRachunku(
  klient: SupabaseClient,
  kontekst: KontekstRachunku,
  wejscie: WejscieSzkicu,
  rejestr: Readonly<Record<number, ParametryKadr>> = PARAMETRY_KADR,
): Promise<WynikZapisu> {
  await wymagajWlaczonego();
  let pomin: string | null = null;
  if (wejscie.rachunekId) {
    const istniejacy = await wiersz<RachunekWiersz>(
      klient
        .from('kadry_rachunki')
        .select('id, umowa_id, status, koryguje_id')
        .eq('tenant_id', kontekst.tenantId)
        .eq('id', wejscie.rachunekId)
        .maybeSingle(),
    );
    if (!istniejacy) throw nieZnaleziono();
    if (istniejacy.status !== 'szkic' || istniejacy.umowa_id !== wejscie.umowaId) {
      throw blad(
        'rachunek_zatwierdzony',
        `${DOKUMENT} jest już zatwierdzony, więc nie można go przeliczyć. Zatwierdzony rachunek poprawia się korektą.`,
        SCIEZKA_KOREKTA,
      );
    }
    pomin = istniejacy.koryguje_id;
    if (pomin) await wymagajRokuPoprawianego(klient, kontekst.tenantId, pomin, wejscie.dataWyplaty, wejscie.dataPostawieniaDoDyspozycji);
  }
  const p = await przygotuj(klient, kontekst.tenantId, wejscie, rejestr, pomin);
  const rachunekId = await zapiszWiersz(klient, kontekst.tenantId, p, wejscie.umowaId, { rachunekId: wejscie.rachunekId });
  return { rachunekId, rachunek: p.rachunek };
}

/** Zatwierdzenie: przelicza na świeżych sumach i zatwierdza tylko, gdy wynik jest taki sam jak w szkicu. */
export async function zatwierdzRachunek(
  klient: SupabaseClient,
  kontekst: KontekstRachunku,
  rachunekId: string,
  rejestr: Readonly<Record<number, ParametryKadr>> = PARAMETRY_KADR,
): Promise<WynikZatwierdzenia> {
  await wymagajWlaczonego();
  const r = await wiersz<RachunekWiersz>(
    klient
      .from('kadry_rachunki')
      .select('id, umowa_id, osoba_id, status, rok, koryguje_id, wejscie, wynik')
      .eq('tenant_id', kontekst.tenantId)
      .eq('id', rachunekId)
      .maybeSingle(),
  );
  if (!r) throw nieZnaleziono();
  if (r.status === 'zatwierdzony') return { rachunekId, rachunek: r.wynik, juzZatwierdzony: true };

  const w = r.wejscie;
  if (r.koryguje_id) {
    await wymagajRokuPoprawianego(klient, kontekst.tenantId, r.koryguje_id, w.dataWyplaty, w.dataPostawieniaDoDyspozycji);
  }
  const p = await przygotuj(
    klient,
    kontekst.tenantId,
    {
      umowaId: r.umowa_id,
      dataWyplaty: w.dataWyplaty,
      dataPostawieniaDoDyspozycji: w.dataPostawieniaDoDyspozycji,
      przychodGr: w.przychodGr,
      naRzeczWlasnegoPracodawcy: w.naRzeczWlasnegoPracodawcy,
      chorobowe: w.chorobowe,
      ulgaDlaMlodych: w.ulgaDlaMlodych,
      podstawaInnegoTytuluGr: w.podstawaInnegoTytuluGr,
      minuty: w.minuty ?? null,
      dotychczasPrzed: w.dotychczasPrzed,
    },
    rejestr,
    r.koryguje_id,
  );
  if (kanon(p.rachunek) !== kanon(r.wynik) || kanon(p.zapisane) !== kanon(r.wejscie)) {
    throw blad(
      'szkic_nieaktualny',
      `${DOKUMENT} nie został zatwierdzony: dane, z których powstał szkic, zmieniły się od jego policzenia (inne rachunki tej osoby, karta osoby albo zasady płacowe). Przelicz szkic i zatwierdź go jeszcze raz.`,
      'Operator: porównanie szkicu z wyliczeniem na świeżych sumach; sprawdź zmiany w kadry_rachunki tej osoby, kadry_osoby, kadry_umowy i w lib/kadry/parametry.',
    );
  }
  const { data, error } = await klient
    .from('kadry_rachunki')
    .update({ status: 'zatwierdzony' })
    .eq('tenant_id', kontekst.tenantId)
    .eq('id', rachunekId)
    .eq('status', 'szkic')
    .select('id');
  if (error) throw mapujBladZapisu(error as { code?: string; message?: string });
  if (!data || data.length === 0) {
    // Ktoś zatwierdził ten sam szkic w tej chwili: stan docelowy jest ten sam.
    const teraz = await wiersz<{ status: string }>(
      klient.from('kadry_rachunki').select('status').eq('tenant_id', kontekst.tenantId).eq('id', rachunekId).maybeSingle(),
    );
    if (teraz?.status === 'zatwierdzony') return { rachunekId, rachunek: p.rachunek, juzZatwierdzony: true };
    throw nieZnaleziono();
  }
  return { rachunekId, rachunek: p.rachunek, juzZatwierdzony: false };
}

/** Korekta zatwierdzonego rachunku (I-6): nowy szkic z odwołaniem, pierwotny zostaje bez zmian. */
export async function utworzKorekteRachunku(
  klient: SupabaseClient,
  kontekst: KontekstRachunku,
  korygowanyId: string,
  wejscie: Omit<WejscieSzkicu, 'rachunekId'>,
  rejestr: Readonly<Record<number, ParametryKadr>> = PARAMETRY_KADR,
): Promise<WynikZapisu> {
  await wymagajWlaczonego();
  const x = await wiersz<RachunekWiersz>(
    klient
      .from('kadry_rachunki')
      .select('id, umowa_id, osoba_id, status, rok, koryguje_id, wejscie, wynik')
      .eq('tenant_id', kontekst.tenantId)
      .eq('id', korygowanyId)
      .maybeSingle(),
  );
  if (!x) throw nieZnaleziono();
  if (x.status !== 'zatwierdzony') {
    throw blad(
      'korygowac_mozna_zatwierdzony',
      `${DOKUMENT}: korektę tworzy się do zatwierdzonego rachunku. Ten jest jeszcze szkicem, więc przelicz go zamiast korygować.`,
      SCIEZKA_KOREKTA,
    );
  }
  if (wejscie.umowaId !== x.umowa_id) {
    throw blad('zla_umowa', `${DOKUMENT}: korekta musi dotyczyć tej samej umowy co poprawiany rachunek.`, SCIEZKA_KOREKTA);
  }
  const istniejaca = await wiersz<{ id: string }>(
    klient.from('kadry_rachunki').select('id').eq('tenant_id', kontekst.tenantId).eq('koryguje_id', korygowanyId).maybeSingle(),
  );
  if (istniejaca) throw mapujBladZapisu({ code: '23505' });

  const aktualne = await zatwierdzoneOsoby(klient, kontekst.tenantId, x.osoba_id, x.rok, null);
  const pozniejsze = aktualne.some(
    (r) =>
      r.id !== x.id &&
      (String(r.wynik.dataPrzychodu) > String(x.wynik.dataPrzychodu) ||
        (String(r.wynik.dataPrzychodu) === String(x.wynik.dataPrzychodu) && String(r.zatwierdzony_at ?? '') > String(x.zatwierdzony_at ?? ''))),
  );
  if (pozniejsze) {
    throw blad(
      'pozniejsze_rachunki',
      `${DOKUMENT} nie powstał: ta osoba ma w tym roku późniejsze zatwierdzone rachunki, a poprawka tego rachunku zmieniłaby ich sumy narastające. Program tego nie przelicza sam. Zacznij od korekty najpóźniejszego rachunku albo zapytaj księgową kadrową.`,
      SCIEZKA_KOREKTA,
    );
  }
  const p = await przygotuj(klient, kontekst.tenantId, wejscie, rejestr, korygowanyId);
  if (p.rok !== x.rok) {
    throw blad(
      'zmiana_roku_korekty',
      `${DOKUMENT}: korekta nie może przenieść wypłaty do innego roku, bo zmienia się wtedy zestaw zasad i sum. Zachowaj rok poprawianego rachunku.`,
      SCIEZKA_KOREKTA,
    );
  }
  const rachunekId = await zapiszWiersz(klient, kontekst.tenantId, p, x.umowa_id, { korygujeId: korygowanyId });
  return { rachunekId, rachunek: p.rachunek };
}
