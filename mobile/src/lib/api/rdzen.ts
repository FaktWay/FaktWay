/**
 * Rdzeń klienta API i odczytów z bazy (plan aplikacji 4.3, etap M7), bez
 * React Native i bez Supabase: token, odświeżenie i `fetch` przychodzą z
 * zewnątrz (`lib/api/polaczenie.ts`), więc testy (`tests/unit/mobile-api-klient.test.ts`)
 * sprawdzają tę samą ścieżkę co telefon.
 *
 * Każde żądanie niesie `Authorization: Bearer <token sesji>`, a trasy z danymi
 * firmy `X-Active-Org`. Po 401 telefon odświeża sesję i ponawia raz
 * (token dostępu wygasa co godzinę); koniec sesji dopiero, gdy odświeżenie
 * nie przejdzie. Brak internetu nigdy nie kończy sesji.
 */
import { bladApi, bladTelefonu, type BladApi } from './bledy';
import { MOBILE_ACTIVE_ORG_HEADER, MOBILE_IDEMPOTENCY_HEADER } from './kontrakt';
import { LOGO_CIEMNE_TLO_HEADER } from './kontrakt-biuro';

/** Token dostępu z sesji telefonu albo powód, dla którego go nie ma. */
export type Token = { token: string } | { brak: 'sesja' | 'polaczenie' };

/** Wynik odświeżenia sesji: nowy token, brak sieci albo sesja nie do uratowania. */
export type Odswiezenie = 'ok' | 'polaczenie' | 'koniec';

/** `body`: JSON albo formularz z plikiem (M9); `limitMs`: dłuższy limit czasu dla wgrania pliku. */
export type OpcjePobrania = { method: string; headers: Record<string, string>; body?: string | FormData; limitMs?: number };

export type Zaleznosci = {
  /** `EXPO_PUBLIC_API_URL`, np. `http://localhost:3000`; bez niego API jest niedostępne. */
  adres: string | undefined;
  token: () => Promise<Token>;
  odswiez: () => Promise<Odswiezenie>;
  /** Metoda, nie pole z funkcją: atrapy w testach mogą przyjmować węższe `body` (sam JSON). */
  pobierz(adres: string, opcje: OpcjePobrania): Promise<{
    ok: boolean;
    status: number;
    headers: { get: (nazwa: string) => string | null };
    json: () => Promise<unknown>;
    arrayBuffer?: () => Promise<ArrayBuffer>;
  }>;
};

export type Wynik<T> = { ok: true; dane: T; status: number } | { ok: false; blad: BladApi };

export type OpcjeZapytania = {
  metoda?: 'GET' | 'POST';
  firma?: string | null;
  cialo?: unknown;
  /** Zapis (M8): `Idempotency-Key`, ten sam w każdym ponowieniu tego zapisu. */
  klucz?: string;
  /**
   * Plik (M9, `POST /wydatki/zdjecie`): `multipart/form-data` zamiast JSON. Nagłówek
   * `Content-Type` z granicą części ustawia sam `fetch`, więc klient go nie podaje.
   */
  formularz?: FormData;
  /** Obrazek PNG albo JPG zamiast JSON (Z-047, `GET /biuro/logo`): `dane` to `Obraz`. */
  obraz?: boolean;
  /** Limit czasu tego żądania (wgranie pliku trwa dłużej niż zwykłe 15 s). */
  limitMs?: number;
};

/** `adres`: `data:` z bajtami obrazka. `ciemneTlo`: na białym tle by go nie było widać. */
export type Obraz = { adres: string; ciemneTlo: boolean };

export const BRAK_ADRESU_API = 'Aplikacja nie ma adresu serwera FaktWay (EXPO_PUBLIC_API_URL).';

/**
 * Wynik obietnicy albo `'czas'`, gdy nie zdąży. Bez sieci `supabase-js`
 * ponawia odświeżenie tokenu z odstępami przez 30 s (`getSession`), a ani
 * ekran startowy, ani nota „Bez internetu” nie mogą tyle czekać. Sama
 * obietnica biegnie dalej: udane odświeżenie da znać zdarzeniem `TOKEN_REFRESHED`.
 */
export function przedCzasem<T>(obietnica: PromiseLike<T>, ms: number): Promise<T | 'czas'> {
  let zegar: ReturnType<typeof setTimeout> | undefined;
  const czas = new Promise<'czas'>((gotowe) => {
    zegar = setTimeout(() => gotowe('czas'), ms);
  });
  return Promise.race([Promise.resolve(obietnica), czas]).finally(() => clearTimeout(zegar));
}

/** Ścieżka względem `/api/mobile/v1`, np. `konto`. */
export function adresTrasy(adres: string, sciezka: string): string {
  return `${adres.replace(/\/+$/, '')}/api/mobile/v1/${sciezka.replace(/^\/+/, '')}`;
}

/** Nagłówki żądania do API: token zawsze, firma przy trasach z danymi firmy. */
export function naglowki(token: string, firma?: string | null, zCialem = false, klucz?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    ...(zCialem ? { 'Content-Type': 'application/json' } : {}),
    ...(firma ? { [MOBILE_ACTIVE_ORG_HEADER]: firma } : {}),
    ...(klucz ? { [MOBILE_IDEMPOTENCY_HEADER]: klucz } : {}),
  };
}

/**
 * Wspólna pętla: token, próba, po `sesja` odświeżenie i druga próba.
 * `proba` zwraca wynik albo błąd do sklasyfikowania.
 */
async function zPonowieniem<T>(z: Pick<Zaleznosci, 'token' | 'odswiez'>, proba: (token: string) => Promise<Wynik<T>>): Promise<Wynik<T>> {
  for (let podejscie = 0; podejscie < 2; podejscie++) {
    const t = await z.token();
    if ('brak' in t) return { ok: false, blad: bladTelefonu(t.brak) };
    const wynik = await proba(t.token);
    if (wynik.ok || wynik.blad.rodzaj !== 'sesja' || podejscie > 0) return wynik;
    const odswiezenie = await z.odswiez();
    if (odswiezenie === 'polaczenie') return { ok: false, blad: bladTelefonu('polaczenie') };
    if (odswiezenie === 'koniec') return wynik;
  }
  // Pętla zawsze kończy się w środku; to tylko dla typów.
  return { ok: false, blad: bladTelefonu('sesja') };
}

/** `btoa` przyjmuje tekst po jednym znaku na bajt; kawałkami, bo argumentów funkcji nie może być dowolnie dużo. */
function base64(bajty: Uint8Array): string {
  let tekst = '';
  for (let i = 0; i < bajty.length; i += 8192) tekst += String.fromCharCode(...bajty.subarray(i, i + 8192));
  return btoa(tekst);
}

/** Bajty obrazka jako adres `data:`: token zostaje w nagłówku żądania i nie trafia do adresu, który widzi ekran. */
async function odczytajObraz(odp: Awaited<ReturnType<Zaleznosci['pobierz']>>): Promise<Wynik<Obraz>> {
  const typ = (odp.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase();
  let bajty: Uint8Array;
  try {
    bajty = new Uint8Array((await odp.arrayBuffer?.()) ?? new ArrayBuffer(0));
  } catch {
    // Połączenie zerwane w trakcie pobierania treści.
    return { ok: false, blad: bladTelefonu('polaczenie') };
  }
  if ((typ !== 'image/png' && typ !== 'image/jpeg') || bajty.length === 0) return { ok: false, blad: { ...bladTelefonu('serwer'), status: odp.status } };
  return { ok: true, dane: { adres: `data:${typ};base64,${base64(bajty)}`, ciemneTlo: odp.headers.get(LOGO_CIEMNE_TLO_HEADER) === '1' }, status: odp.status };
}

/** Klient tras `/api/mobile/v1`. */
export function utworzKlienta(z: Zaleznosci) {
  return function zapytaj<T>(sciezka: string, opcje: OpcjeZapytania = {}): Promise<Wynik<T>> {
    const adres = z.adres;
    if (!adres) return Promise.resolve({ ok: false, blad: bladTelefonu('serwer', BRAK_ADRESU_API) });
    const zCialem = opcje.cialo !== undefined && opcje.formularz === undefined;
    return zPonowieniem<T>(z, async (token) => {
      let odp: Awaited<ReturnType<Zaleznosci['pobierz']>>;
      try {
        odp = await z.pobierz(adresTrasy(adres, sciezka), {
          method: opcje.metoda ?? 'GET',
          headers: naglowki(token, opcje.firma, zCialem, opcje.klucz),
          ...(opcje.formularz !== undefined ? { body: opcje.formularz } : zCialem ? { body: JSON.stringify(opcje.cialo) } : {}),
          ...(opcje.limitMs !== undefined ? { limitMs: opcje.limitMs } : {}),
        });
      } catch {
        return { ok: false, blad: bladTelefonu('polaczenie') };
      }
      if (odp.ok && opcje.obraz) return (await odczytajObraz(odp)) as Wynik<T>;
      const cialo = await odp.json().catch(() => null);
      if (odp.ok) return { ok: true, dane: cialo as T, status: odp.status };
      return { ok: false, blad: bladApi(odp.status, cialo, odp.headers.get('Retry-After')) };
    });
  };
}

/** Odpowiedź PostgREST z `@supabase/supabase-js` w kształcie, którego tu potrzebujemy. */
export type OdpowiedzBazy<T> = { data: T | null; error: { message?: string; code?: string } | null; status: number };

/**
 * Błąd odczytu z bazy na ten sam język co API. Bez sieci `supabase-js` daje
 * status 0; wygasły token PostgREST odrzuca 401 (kod `PGRST301`/`PGRST303`).
 */
export function bladBazy(odp: Pick<OdpowiedzBazy<unknown>, 'status' | 'error'>): BladApi {
  if (odp.status === 0) return bladTelefonu('polaczenie');
  if (odp.status === 401) return { ...bladTelefonu('sesja'), status: 401 };
  if (odp.status === 429 || odp.status === 502 || odp.status === 503 || odp.status === 504) return { ...bladTelefonu('ponow'), status: odp.status };
  return { ...bladTelefonu('serwer'), status: odp.status };
}

/**
 * Odczyt z bazy tokenem telefonu (RLS jak na stronie), z tym samym
 * ponowieniem po 401 co API. Token idzie w zapytaniu jawnie: bez niego
 * `supabase-js` wysłałby klucz publiczny, a RLS oddałby pustą listę zamiast błędu.
 */
export function zBazy<T>(z: Pick<Zaleznosci, 'token' | 'odswiez'>, zapytanie: (token: string) => PromiseLike<OdpowiedzBazy<T>>): Promise<Wynik<T>> {
  return zPonowieniem<T>(z, async (token) => {
    let odp: OdpowiedzBazy<T>;
    try {
      odp = await zapytanie(token);
    } catch {
      return { ok: false, blad: bladTelefonu('polaczenie') };
    }
    if (odp.error || odp.data === null) return { ok: false, blad: bladBazy(odp) };
    return { ok: true, dane: odp.data, status: odp.status };
  });
}
