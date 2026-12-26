/**
 * Dane prawdziwego konta (etap M7; plan aplikacji 4.3, „Stan po M6”).
 *
 * - Konto i firmy z `GET /api/mobile/v1/konto`. Firma: ostatnio wybrana na tym
 *   telefonie, gdy nadal jest dostęp, inaczej `aktywnaFirma` z serwera.
 * - Faktury wystawione i skrzynka KSeF wprost z bazy (RLS, `x-active-org`,
 *   `lib/dane/zapytania.ts`), podmienione w stanie ekranów (`PodmienStan`).
 * - Najpierw pokazujemy dane z poprzedniego otwarcia (`lib/dane/pamiec-plikow.ts`),
 *   świeże dociągamy w tle. Bez internetu zostają te z pamięci z datą.
 * - `POST /api/mobile/v1/sesja` raz na sesję, po pełnym logowaniu (wpis w
 *   historii logowań i mail o nowym urządzeniu, jak na stronie).
 * - Od M8 szybka faktura (`POST /faktury`, z kluczem zapisu) i wysyłka szkicu
 *   (`POST /faktury/{id}/wysylka`). Nowa faktura od razu stoi na liście, a
 *   wysłane z telefonu odświeżamy co kilka sekund, aż KSeF przyjmie albo odrzuci
 *   (wibracja „sukces” albo „błąd”, ZASADY-DESIGNU.md, sekcja 7).
 * - Od M10b wybór firmy w Więcej zapisuje się też na serwerze (`POST /firma`),
 *   więc strona otwiera tę samą firmę.
 * - Od M10a zapłata i jej cofnięcie (`POST /faktury/{id}/zaplata`, `/zaplata/cofnij`):
 *   wiersz zmienia się od razu, pasek „Cofnij”, odmowa serwera przywraca stan
 *   i mówi dlaczego. `zapytaj` w kontekście konta daje innym ekranom (należności,
 *   przypomnienie, PDF, skrzynka) API w wybranej firmie z tymi samymi reakcjami
 *   na koniec sesji, kod 2FA i utratę firmy.
 * - Od M9 wydatki z bazy (lista Kosztów) i wydatek ze zdjęcia: wgranie
 *   (`POST /wydatki/zdjecie`, z kluczem na zdjęcie), stan odczytu
 *   (`GET /wydatki/odczyt/{id}`) i opis kosztu (`POST /wydatki/{id}/zatwierdzenie`).
 *   Wpis ręczny, usunięcie i opis kosztu z KSeF zostają na faktway.pl.
 *
 * Dane należą do jednego konta: zmiana konta albo wylogowanie zeruje je w
 * pamięci od razu (przy rysowaniu, zanim cokolwiek się pokaże), a pobrania
 * zaczęte wcześniej przepadają (`pokolenie`). Pliki czyści sesja przy
 * wylogowaniu (`stan/sesja.tsx`).
 *
 * Na danych przykładowych (bez adresu bazy) ten dostawca nic nie robi.
 */
import * as Haptics from 'expo-haptics';
import { createContext, use, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';

import type { Faktura, FakturaKosztowa, Koszt } from '@/dane-przykladowe';
import { naStronie, wydatekNaStronie } from '@/komponenty/na-stronie';
import { bladFirmyZapisu } from '@/lib/faktura/wystawienie';
import {
  MOBILE_EXPENSE_FILE_FIELD,
  type FirmaKonta,
  type FirmaZapisanaOdpowiedz,
  type KontoOdpowiedz,
  type OdczytWydatkuOdpowiedz,
  type PodpowiedzFakturyOdpowiedz,
  type SesjaOdpowiedz,
  type WgranieWydatkuOdpowiedz,
  type UsuniecieSzkicuOdpowiedz,
  type WystawienieOdpowiedz,
  type WysylkaSzkicuOdpowiedz,
  type ZaplataOdpowiedz,
  type ZmianaFakturyOdpowiedz,
  type ZatwierdzenieWydatkuOdpowiedz,
} from '@/lib/api/kontrakt';
import { zapytajApi } from '@/lib/api/polaczenie';
import { bladTelefonu, bezDlugichMyslnikow, type BladApi } from '@/lib/api/bledy';
import type { OpcjeZapytania, Wynik } from '@/lib/api/rdzen';
import { dzienWarszawa, statusZBazy } from '@/lib/dane/mapowanie';
import { pamiec } from '@/lib/dane/pamiec-plikow';
import { pobierzFaktury, pobierzSkrzynke, pobierzWydatek, pobierzWydatki } from '@/lib/dane/zapytania';
import { daneTokenu } from '@/lib/logowanie/token';
import { oznaczNieaktualne } from '@/lib/odczyty';
import { supabase, ustawienia } from '@/lib/supabase';
import { doczytajWydatek } from '@/lib/wydatek/doczytanie';
import { SCIEZKA_PODSUMOWANIA } from '@/lib/wydatek/podsumowanie';
import { bladFirmyWydatku, listaPoZatwierdzeniu, odswiezPoBledzieZatwierdzenia, stanOdczytuZOdpowiedzi, uwagaPoZapisie, zadanieZatwierdzenia } from '@/lib/wydatek/zatwierdzenie';
import { PodmienStan, type Stan, type StanDanych, type WynikWgrania, type WynikZapisu } from '@/stan/faktury';
import { useSesja } from '@/stan/sesja';

type Lista<T> = { lista: T[]; pelna: boolean };

type Pobranie = { stan: StanDanych['stan']; blad?: string; bezSieci: boolean };

type Dane = {
  konto?: KontoOdpowiedz;
  /** `undefined`: jeszcze nie wiadomo; `null`: konto bez firmy. */
  firmaId?: string | null;
  faktury?: Lista<Faktura>;
  skrzynka?: Lista<FakturaKosztowa>;
  wydatki?: Lista<Koszt>;
  /** Ostatnie pobranie wydatków się nie udało (faktury mogły przyjść): zdanie dla listy Kosztów. */
  wydatkiBlad?: string;
  zapisano?: string;
  pobranie: Pobranie;
};

const PUSTE: Dane = { pobranie: { stan: 'ladowanie', bezSieci: false } };

const PUSTA_LISTA = { lista: [], pelna: true };

/** Powrót do aplikacji po tylu minutach pobiera dane od nowa. */
const SWIEZE_MS = 2 * 60 * 1000;

/** Bez internetu próbujemy znowu co tyle, dopóki aplikacja jest na wierzchu. */
const PONOW_BEZ_SIECI_MS = 30 * 1000;

/** Faktura wysłana z telefonu: status z bazy co tyle, aż KSeF przyjmie albo odrzuci. */
const STATUS_KSEF_CO_MS = 3000;
/** Najwyżej tyle sprawdzeń (około 3 minuty); potem status odświeży pociągnięcie listy. */
const STATUS_KSEF_PROB = 60;

/** Wgranie zdjęcia kosztu: do 7 MB w słabej sieci; serwer czyta ciało najwyżej 120 s. */
const LIMIT_WGRANIA_MS = 120 * 1000;

const KLUCZ_SESJI_ZAPISANEJ = 'sesja-zapisana';
const kluczFirmy = (uzytkownik: string) => `firma.${uzytkownik}`;

/** Firma z ostatniego wyboru na tym telefonie, gdy nadal jest na liście; inaczej ta od serwera. */
function wybierzFirme(konto: KontoOdpowiedz, zapamietana: string | null): string | null {
  return konto.firmy.find((f) => f.id === zapamietana)?.id ?? konto.aktywnaFirma;
}

export type KontoFirmy = {
  konto?: KontoOdpowiedz;
  firma?: FirmaKonta;
  wybierzFirme: (id: string) => void;
  /**
   * API w wybranej firmie (M10a) z reakcjami jak przy pobieraniu: koniec sesji
   * wylogowuje, `mfa_required` prosi o kod, utrata firmy odświeża konto. Błąd
   * wraca do ekranu ze zdaniem dla klienta.
   */
  zapytaj: <T>(sciezka: string, opcje?: OpcjeFirmy) => Promise<Wynik<T>>;
  /** M10c, część 2b: stan konta (`dwaEtapy`) z serwera po włączeniu albo wyłączeniu 2FA, bez przeładowania firm i faktur. */
  odswiezKonto: () => Promise<void>;
};

/**
 * `firmaEkranu`: zapis dla firmy, w której otwarto ekran (przypomnienie, zapłata).
 * Gdy wybrana firma zmieniła się w międzyczasie, telefon odmawia bez żądania, jak
 * `bladFirmyZapisu` przy fakturze (M8) i `expectedTenantId` na stronie (UX-01).
 */
export type OpcjeFirmy = Omit<OpcjeZapytania, 'firma'> & {
  firmaEkranu?: string | null;
  /** Trasa konta bez firmy (`org: 'none'`, np. usunięcie konta, M10b): bez `X-Active-Org` i bez wymogu wybranej firmy. */
  bezFirmy?: boolean;
};

export const INNA_FIRMA_EKRANU = 'Ten ekran był otwarty w innej firmie niż wybrana teraz. Zamknij go i otwórz od nowa w wybranej firmie.';

/** Podpowiedź do pustego formularza faktury (M8): numer, dziś, zwolnienie z VAT; `gotowe` po odpowiedzi serwera. */
export type PodpowiedzFaktury = {
  gotowe: boolean;
  numer?: string;
  dzis?: string;
  zwolnienieVat: boolean;
  /** Seria numeracji (krok 2.5), z której pochodzi `numer`; `null`: numeracja jak dotąd. */
  seria?: { id: string; podglad: string } | null;
  /** M8b: wysyłka tego rodzaju do KSeF wstrzymana także na stronie (zdanie strony); formularz proponuje szkic. */
  wysylkaWstrzymana?: string;
};

/** Rodzaj dokumentu w podpowiedzi (M8b, `?rodzaj=`): numer z serii tego dokumentu. */
export type RodzajPodpowiedzi = 'vat' | 'zaliczka' | 'rozliczenie' | 'korekta';

/**
 * `GET /faktury/podpowiedz` dla wybranej firmy, raz na otwarcie formularza.
 * Na danych przykładowych i bez sieci: `gotowe` bez numeru (klient wpisze go sam).
 */
export function usePodpowiedzFaktury(rodzaj: RodzajPodpowiedzi = 'vat'): PodpowiedzFaktury {
  const kontekst = use(Kontekst);
  const firma = kontekst?.firma?.id;
  // Dane przykładowe (bez kontekstu konta): od razu gotowe. Prawdziwe konto czeka na firmę z `GET /konto`.
  const [podpowiedz, setPodpowiedz] = useState<PodpowiedzFaktury>({ gotowe: kontekst === null, zwolnienieVat: false });
  useEffect(() => {
    if (!firma) return;
    let biezace = true;
    void zapytajApi<PodpowiedzFakturyOdpowiedz>(rodzaj === 'vat' ? 'faktury/podpowiedz' : `faktury/podpowiedz?rodzaj=${rodzaj}`, { firma }).then((w) => {
      if (!biezace) return;
      setPodpowiedz(
        w.ok
          ? {
              gotowe: true,
              numer: w.dane.numer ?? undefined,
              dzis: w.dane.dzis,
              zwolnienieVat: w.dane.zwolnienieVat,
              seria: w.dane.seria && w.dane.numer ? { id: w.dane.seria, podglad: w.dane.numer } : null,
              ...(w.dane.wysylkaWstrzymana ? { wysylkaWstrzymana: bezDlugichMyslnikow(w.dane.wysylkaWstrzymana) } : {}),
            }
          : { gotowe: true, zwolnienieVat: false },
      );
    });
    return () => {
      biezace = false;
    };
  }, [firma, rodzaj]);
  return podpowiedz;
}

const Kontekst = createContext<KontoFirmy | null>(null);

/** Konto i firma z `GET /konto`; `null` na danych przykładowych. */
export function useKontoFirmy(): KontoFirmy | null {
  return use(Kontekst);
}

/** Nazwa firmy do blokady i karty konta: z bazy albo z danych przykładowych. */
export function useNazwaFirmy(): string {
  const k = use(Kontekst);
  const { konto } = useSesja();
  return k?.firma?.nazwa ?? konto?.firma ?? '';
}

export function DaneKonta({ children }: { children: ReactNode }) {
  // `supabase` jest stałą modułu, więc ten warunek nie zmienia się w trakcie działania.
  if (!supabase) return children;
  return <DaneZBazy>{children}</DaneZBazy>;
}

/** Wpis logowania raz na sesję; nieudany (np. bez sieci) ponawia następne pobranie. */
async function zapiszLogowanie(): Promise<void> {
  if (!supabase) return;
  const { data } = await supabase.auth.getSession();
  const sesja = daneTokenu(data.session?.access_token).sesja;
  if (!sesja) return;
  if ((await ustawienia.wczytaj(KLUCZ_SESJI_ZAPISANEJ).catch(() => null)) === sesja) return;
  const w = await zapytajApi<SesjaOdpowiedz>('sesja', { metoda: 'POST' });
  if (w.ok) await ustawienia.zapisz(KLUCZ_SESJI_ZAPISANEJ, sesja).catch(() => undefined);
}

type ZPamieci = {
  konto?: KontoOdpowiedz;
  firma?: string | null;
  faktury?: { dane: Lista<Faktura>; zapisano: string };
  skrzynka?: { dane: Lista<FakturaKosztowa>; zapisano: string };
  wydatki?: { dane: Lista<Koszt>; zapisano: string };
};

/** Konto, wybrana firma i jej dane z poprzedniego otwarcia (bez sieci). */
async function odczytajPamiec(u: string): Promise<ZPamieci> {
  const [konto, zapamietana] = await Promise.all([pamiec.czytaj<KontoOdpowiedz>('konto', u, null), ustawienia.wczytaj(kluczFirmy(u)).catch(() => null)]);
  if (!konto) return {};
  const firma = wybierzFirme(konto.dane, zapamietana);
  if (!firma) return { konto: konto.dane, firma };
  const [faktury, skrzynka, wydatki] = await Promise.all([
    pamiec.czytaj<Lista<Faktura>>('faktury', u, firma),
    pamiec.czytaj<Lista<FakturaKosztowa>>('skrzynka', u, firma),
    pamiec.czytaj<Lista<Koszt>>('wydatki', u, firma),
  ]);
  return { konto: konto.dane, firma, faktury, skrzynka, wydatki };
}

function DaneZBazy({ children }: { children: ReactNode }) {
  const { stan: stanSesji, konto: kontoSesji, wyloguj, wymagajKodu } = useSesja();
  // Propozycja Face ID przychodzi po pełnym logowaniu: dane mogą się już ładować.
  const uzytkownik = stanSesji === 'aktywna' || stanSesji === 'propozycja' ? kontoSesji?.id : undefined;

  const [dane, setDane] = useState<Dane>(PUSTE);
  const [wlasciciel, setWlasciciel] = useState(uzytkownik);
  // Inne konto albo wylogowanie: dane poprzedniego znikają przy tym samym rysowaniu.
  if (wlasciciel !== uzytkownik) {
    setWlasciciel(uzytkownik);
    setDane(PUSTE);
  }

  const pokolenie = useRef(0);
  /** Wybrana firma w chwili zapisu (zapisy porównują ją z firmą ekranu). */
  const firmaTeraz = useRef<string | null | undefined>(undefined);
  /** Takt sprawdzania statusu KSeF: zegar uzbraja się od nowa także wtedy, gdy pobranie się nie udało. */
  const [takt, setTakt] = useState(0);
  const ostatnioUdane = useRef(0);
  const firmaPokazana = useRef<string | null | undefined>(undefined);
  /** Faktury wysłane z telefonu w tej sesji, których wynik w KSeF śledzimy. */
  const sledzone = useRef(new Map<string, number>());

  const obsluzBlad = (b: BladApi) => {
    // Odświeżenie sesji już się nie udało (`lib/api/rdzen.ts`): koniec sesji na tym telefonie.
    if (b.rodzaj === 'sesja') return wyloguj();
    if (b.rodzaj === 'kod') return wymagajKodu();
    setDane((d) => ({ ...d, pobranie: { stan: d.faktury ? 'gotowe' : 'blad', blad: b.komunikat, bezSieci: b.rodzaj === 'polaczenie' } }));
  };

  /** Konto, firma, potem faktury i skrzynka; wynik tylko, jeśli w międzyczasie nic nie zaczęło się od nowa. */
  const laduj = async (u: string, wybrana?: string): Promise<void> => {
    const moje = ++pokolenie.current;
    const epoka = pamiec.epoka();
    const aktualne = () => pokolenie.current === moje;

    const k = await zapytajApi<KontoOdpowiedz>('konto');
    if (!aktualne()) return;
    if (!k.ok) return obsluzBlad(k.blad);
    setDane((d) => ({ ...d, konto: k.dane }));
    void pamiec.zapisz('konto', u, null, k.dane, epoka);
    void zapiszLogowanie().catch(() => undefined);

    const zapamietana = wybrana ?? (await ustawienia.wczytaj(kluczFirmy(u)).catch(() => null));
    if (!aktualne()) return;
    const firma = wybierzFirme(k.dane, zapamietana);
    // Wybór z Więcej zostaje na telefonie dopiero, gdy serwer potwierdził firmę na liście konta.
    if (wybrana && firma === wybrana) {
      void ustawienia.zapisz(kluczFirmy(u), wybrana).catch(() => undefined);
      // Ta sama firma przy następnym otwarciu strony (M10b, `last_active_tenant_id`). Nieudany zapis
      // nie zmienia wyboru na telefonie, więc wynik pomijamy; ponowienie zapisuje to samo.
      void zapytajApi<FirmaZapisanaOdpowiedz>('firma', { metoda: 'POST', firma: wybrana }).catch(() => undefined);
    }
    if (!firma) {
      firmaPokazana.current = null;
      ostatnioUdane.current = Date.now();
      setDane((d) => ({ ...d, firmaId: null, faktury: PUSTA_LISTA, skrzynka: PUSTA_LISTA, wydatki: PUSTA_LISTA, zapisano: undefined, pobranie: { stan: 'gotowe', bezSieci: false } }));
      return;
    }

    // Inna firma niż na ekranie: najpierw jej dane z pamięci, nigdy dane poprzedniej.
    if (firmaPokazana.current !== firma) {
      const [f, s, w] = await Promise.all([
        pamiec.czytaj<Lista<Faktura>>('faktury', u, firma),
        pamiec.czytaj<Lista<FakturaKosztowa>>('skrzynka', u, firma),
        pamiec.czytaj<Lista<Koszt>>('wydatki', u, firma),
      ]);
      if (!aktualne()) return;
      firmaPokazana.current = firma;
      setDane((d) => ({ ...d, firmaId: firma, faktury: f?.dane, skrzynka: s?.dane, wydatki: w?.dane, zapisano: f?.zapisano, pobranie: { ...d.pobranie, stan: f ? 'gotowe' : 'ladowanie' } }));
    }

    const [f, s, w] = await Promise.all([pobierzFaktury(firma), pobierzSkrzynke(firma), pobierzWydatki(firma)]);
    if (!aktualne()) return;
    const teraz = new Date().toISOString();
    setDane((d) => ({
      ...d,
      faktury: f.ok ? f.dane : d.faktury,
      skrzynka: s.ok ? s.dane : d.skrzynka,
      wydatki: w.ok ? w.dane : d.wydatki,
      wydatkiBlad: w.ok ? undefined : w.blad.komunikat,
      zapisano: f.ok && s.ok ? teraz : d.zapisano,
    }));
    if (f.ok) void pamiec.zapisz('faktury', u, firma, f.dane, epoka);
    if (s.ok) void pamiec.zapisz('skrzynka', u, firma, s.dane, epoka);
    if (w.ok) void pamiec.zapisz('wydatki', u, firma, w.dane, epoka);
    // Wydatki (M9) nie psują stanu faktur i skrzynki: zostają z poprzedniego pobrania, lista Kosztów ma własny pusty stan.
    const blad = !f.ok ? f.blad : !s.ok ? s.blad : !w.ok && (w.blad.rodzaj === 'sesja' || w.blad.rodzaj === 'kod') ? w.blad : undefined;
    if (blad) return obsluzBlad(blad);
    ostatnioUdane.current = Date.now();
    setDane((d) => ({ ...d, pobranie: { stan: 'gotowe', bezSieci: false } }));
  };

  // Start konta: dane z poprzedniego otwarcia od razu, potem z serwera.
  const poOdczycie = useEffectEvent((u: string, z: ZPamieci) => {
    if (z.konto) {
      if (z.firma) firmaPokazana.current = z.firma;
      setDane((d) => ({
        ...d,
        konto: z.konto,
        ...(z.firma
          ? { firmaId: z.firma, faktury: z.faktury?.dane, skrzynka: z.skrzynka?.dane, wydatki: z.wydatki?.dane, zapisano: z.faktury?.zapisano, pobranie: z.faktury ? { stan: 'gotowe', bezSieci: false } : d.pobranie }
          : {}),
      }));
    }
    void laduj(u);
  });

  useEffect(() => {
    if (!uzytkownik) return;
    firmaPokazana.current = undefined;
    ostatnioUdane.current = 0;
    let biezace = true;
    void odczytajPamiec(uzytkownik).then((z) => {
      if (biezace) poOdczycie(uzytkownik, z);
    });
    return () => {
      biezace = false;
      // Pobrania tego konta już nic nie zapiszą na ekranie.
      pokolenie.current += 1;
    };
  }, [uzytkownik]);

  // Powrót z tła: świeże dane, gdy ostatnie pobranie było dawno albo się nie udało.
  const poPowrocie = useEffectEvent(() => {
    if (!uzytkownik) return;
    const p = dane.pobranie;
    if (p.stan === 'blad' || p.bezSieci || Date.now() - ostatnioUdane.current > SWIEZE_MS) void laduj(uzytkownik);
  });
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') poPowrocie();
    });
    return () => sub.remove();
  }, []);

  // Sieć wróciła: po starcie bez sieci odświeżenie tokenu daje znać pierwsze; co 30 s próbujemy też sami.
  const poOdswiezeniuTokenu = useEffectEvent(() => {
    if (uzytkownik && (dane.pobranie.bezSieci || dane.pobranie.stan === 'blad')) void laduj(uzytkownik);
  });
  useEffect(() => {
    if (!supabase) return;
    const { data } = supabase.auth.onAuthStateChange((zdarzenie) => {
      // Poza blokadą `supabase-js`: wołanie klienta wewnątrz słuchacza czeka na samo siebie.
      if (zdarzenie === 'TOKEN_REFRESHED') setTimeout(() => poOdswiezeniuTokenu(), 0);
    });
    return () => data.subscription.unsubscribe();
  }, []);
  const bezSieci = dane.pobranie.bezSieci;
  useEffect(() => {
    if (!bezSieci) return;
    const zegar = setInterval(() => {
      if (AppState.currentState === 'active') poOdswiezeniuTokenu();
    }, PONOW_BEZ_SIECI_MS);
    return () => clearInterval(zegar);
  }, [bezSieci]);

  /** Sama lista faktur wybranej firmy (po zapisie i przy śledzeniu statusu KSeF). */
  const odswiezFaktury = async (): Promise<void> => {
    const firma = firmaPokazana.current;
    if (!uzytkownik || !firma) return;
    const moje = pokolenie.current;
    const epoka = pamiec.epoka();
    const f = await pobierzFaktury(firma);
    if (pokolenie.current !== moje || firmaPokazana.current !== firma || !f.ok) return;
    setDane((d) => ({ ...d, faktury: f.dane }));
    void pamiec.zapisz('faktury', uzytkownik, firma, f.dane, epoka);
  };

  // Wynik KSeF faktur wysłanych z telefonu: co kilka sekund, póki są w drodze.
  const sprawdzWysylane = useEffectEvent(() => {
    const lista = dane.faktury?.lista ?? [];
    let wDrodze = false;
    for (const [id, proby] of sledzone.current) {
      const f = lista.find((x) => x.id === id);
      if (f && f.statusKsef !== 'wysylanie') {
        sledzone.current.delete(id);
        if (f.statusKsef === 'przyjeta') void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        else if (f.statusKsef === 'odrzucona' || f.statusKsef === 'blad') void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        continue;
      }
      if (proby >= STATUS_KSEF_PROB) {
        sledzone.current.delete(id);
        continue;
      }
      sledzone.current.set(id, proby + 1);
      wDrodze = true;
    }
    if (wDrodze) void odswiezFaktury().finally(() => setTakt((t) => t + 1));
  });
  const fakturyTeraz = dane.faktury;
  useEffect(() => {
    if (sledzone.current.size === 0) return;
    const zegar = setTimeout(() => sprawdzWysylane(), STATUS_KSEF_CO_MS);
    return () => clearTimeout(zegar);
  }, [fakturyTeraz, takt]);

  /** Sama lista wydatków wybranej firmy (po odczycie zdjęcia i po opisie kosztu). */
  const odswiezWydatki = async (): Promise<void> => {
    const firma = firmaPokazana.current;
    if (!uzytkownik || !firma) return;
    // Zapis kosztu zmienia też sumy miesiąca nad listą (Z-143): otwarty ekran zapyta o nie od nowa.
    if (dane.konto) oznaczNieaktualne(dane.konto.konto.id, firma, (sciezka) => sciezka === SCIEZKA_PODSUMOWANIA);
    const moje = pokolenie.current;
    const epoka = pamiec.epoka();
    const w = await pobierzWydatki(firma);
    if (pokolenie.current !== moje || firmaPokazana.current !== firma || !w.ok) return;
    setDane((d) => ({ ...d, wydatki: w.dane }));
    void pamiec.zapisz('wydatki', uzytkownik, firma, w.dane, epoka);
  };

  /** Błąd sesji z zapisu: te same reakcje co przy pobieraniu; zdanie wraca do formularza. */
  const bladZapisu = (b: BladApi, bezOdpowiedzi?: string): Extract<WynikZapisu, { ok: false }> => {
    // Brak odpowiedzi (sieć, limit 15 s): zapis mógł dojść do serwera; ponowienie z tym samym kluczem go nie zdubluje.
    if (b.rodzaj === 'polaczenie' && bezOdpowiedzi) return { ok: false, komunikat: bezOdpowiedzi };
    if (b.rodzaj === 'sesja') wyloguj();
    else if (b.rodzaj === 'kod') wymagajKodu();
    // Firma bez dostępu: konto i lista firm od nowa, jak przy pobieraniu.
    else if (b.rodzaj === 'firma' && uzytkownik) void laduj(uzytkownik);
    return { ok: false, komunikat: b.komunikat, ...(b.pole ? { pole: b.pole } : {}) };
  };

  /** Faktura z serwera od razu na liście (szczegół ją widzi), potem lista od nowa w tle. */
  const pokazZapisana = (f: Faktura, zapisana: { id: string; numer: string; ksefStatus: string }) => {
    const statusKsef = statusZBazy(zapisana.ksefStatus);
    setDane((d) => {
      const lista = (d.faktury?.lista ?? []).filter((x) => x.id !== zapisana.id);
      const stara = d.faktury?.lista.find((x) => x.id === zapisana.id);
      return { ...d, faktury: { lista: [{ ...(stara ?? f), id: zapisana.id, numer: zapisana.numer, statusKsef }, ...lista], pelna: d.faktury?.pelna ?? true } };
    });
    if (statusKsef === 'wysylanie') sledzone.current.set(zapisana.id, 0);
    void odswiezFaktury();
  };

  const odswiez = async () => {
    if (!uzytkownik) return;
    setDane((d) => (d.pobranie.stan === 'blad' ? { ...d, pobranie: { stan: 'ladowanie', bezSieci: false } } : d));
    await laduj(uzytkownik);
  };

  const firmaWybrana = dane.firmaId;
  // Efekt układu, nie zwykły: zwykłe efekty dzieci (pobranie w ekranie zakładki otwartej linkiem przy
  // zimnym starcie) biegną przed efektami tego dostawcy i widziałyby jeszcze `null` („Nie masz już
  // dostępu do tej firmy”). Efekty układu całego drzewa kończą się przed pierwszym zwykłym efektem.
  useLayoutEffect(() => {
    firmaTeraz.current = firmaWybrana;
  }, [firmaWybrana]);

  /** API w wybranej firmie; reakcje na sesję, 2FA i firmę jak przy zapisach (`bladZapisu`). */
  const zapytaj = async <T,>(sciezka: string, opcje: OpcjeFirmy = {}): Promise<Wynik<T>> => {
    const { firmaEkranu, bezFirmy, ...reszta } = opcje;
    if (bezFirmy) {
      // Konto bez firmy też musi móc się usunąć: bez nagłówka firmy, te same reakcje na sesję i 2FA.
      const w = await zapytajApi<T>(sciezka, reszta);
      if (!w.ok) bladZapisu(w.blad);
      return w;
    }
    // Firma z chwili wywołania, nie z rysowania, w którym powstała ta funkcja (ponowienie z paska „Cofnij”).
    const teraz = firmaTeraz.current;
    if (!teraz) return { ok: false, blad: bladTelefonu('firma') };
    if (firmaEkranu !== undefined && firmaEkranu !== teraz) return { ok: false, blad: { rodzaj: 'odmowa', status: 0, komunikat: INNA_FIRMA_EKRANU } };
    const w = await zapytajApi<T>(sciezka, { ...reszta, firma: teraz });
    if (!w.ok) bladZapisu(w.blad);
    return w;
  };

  /** Zapłata w liście faktur od razu (przed odpowiedzią serwera i przy jej cofnięciu). */
  const ustawZaplate = (id: string, zaplacona: boolean) =>
    setDane((d) => (d.faktury ? { ...d, faktury: { ...d.faktury, lista: d.faktury.lista.map((x) => (x.id === id ? { ...x, zaplacona } : x)) } } : d));

  const kontoFirmy: KontoFirmy = {
    konto: dane.konto,
    firma: dane.konto?.firmy.find((f) => f.id === dane.firmaId),
    wybierzFirme: (id) => {
      if (!uzytkownik || id === dane.firmaId) return;
      setDane((d) => ({ ...d, pobranie: { stan: 'ladowanie', bezSieci: false } }));
      void laduj(uzytkownik, id);
    },
    zapytaj,
    // M10c, część 2b.
    odswiezKonto: async () => {
      // Przez `zapytaj`: odmowa `mfa_required` otwiera ekran kodu, a koniec sesji wylogowuje, jak przy zapisach.
      const k = await zapytaj<KontoOdpowiedz>('konto', { bezFirmy: true });
      if (k.ok) setDane((d) => ({ ...d, konto: k.dane }));
    },
  };

  const stanDanych: StanDanych = {
    zrodlo: 'baza',
    stan: dane.pobranie.stan,
    blad: dane.pobranie.blad,
    zapisano: dane.zapisano,
    bezSieci: dane.pobranie.bezSieci,
    fakturyPelne: dane.faktury?.pelna ?? true,
    skrzynkaPelna: dane.skrzynka?.pelna ?? true,
    wydatkiPelne: dane.wydatki?.pelna ?? true,
    wydatkiBlad: dane.wydatkiBlad,
    odswiez,
  };

  /**
   * Zapłata przez API (M10a): wiersz od razu, potem serwer. Ponowienie i drugie
   * dotknięcie są bezpieczne (`juzBylo`). Odmowa przywraca stan i mówi dlaczego.
   */
  const zmienZaplate = async (wyzej: Stan, f: Faktura, zaplacona: boolean, firmaEkranu: string | null | undefined, poZmianie?: () => void): Promise<void> => {
    // Inna firma niż przy dotknięciu (np. „Cofnij” po zmianie firmy): bez zmiany w liście i bez żądania.
    if (firmaEkranu !== firmaTeraz.current) {
      wyzej.pokazCofnij({ tekst: INNA_FIRMA_EKRANU, przycisk: 'OK', akcja: () => undefined });
      return;
    }
    ustawZaplate(f.id, zaplacona);
    const w = await zapytaj<ZaplataOdpowiedz>(zaplacona ? `faktury/${f.id}/zaplata` : `faktury/${f.id}/zaplata/cofnij`, { metoda: 'POST', firmaEkranu });
    if (!w.ok) {
      ustawZaplate(f.id, !zaplacona);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      // Odmowa z powodu roli albo stanu faktury: ponowienie nic nie da, więc tylko zdanie serwera.
      const ponowienieNicNieDa = w.blad.kod === 'forbidden' || w.blad.kod === 'payment_refused';
      if (w.blad.rodzaj !== 'sesja' && w.blad.rodzaj !== 'kod') {
        wyzej.pokazCofnij({
          tekst: w.blad.komunikat,
          przycisk: ponowienieNicNieDa ? 'OK' : 'Ponów',
          akcja: ponowienieNicNieDa ? () => undefined : () => void zmienZaplate(wyzej, f, zaplacona, firmaEkranu, poZmianie),
        });
      }
      return;
    }
    poZmianie?.();
    void odswiezFaktury();
  };

  // Wystawienie i wysyłka szkicu przez API (M8), zapłata (M10a), rodzaje, ponowienie, szkic (M8b); reszta zapisów na stronie.
  const zmiana = (wyzej: Stan): Stan => ({
    ...wyzej,
    dzis: dzienWarszawa(),
    dane: stanDanych,
    faktury: dane.faktury?.lista ?? [],
    skrzynka: dane.skrzynka?.lista ?? [],
    przelaczZaplate: (f) => {
      const zaplacona = !f.zaplacona;
      const firmaEkranu = dane.firmaId;
      // Wibracja „sukces” dopiero po zapisie na serwerze; odmowa daje ostrzeżenie (ZASADY-DESIGNU.md, sekcja 7).
      void zmienZaplate(wyzej, f, zaplacona, firmaEkranu, () => {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        wyzej.pokazCofnij({
          tekst: zaplacona ? `Zapłacona: ${f.numer}` : `Bez zapłaty: ${f.numer}`,
          akcja: () => void zmienZaplate(wyzej, { ...f, zaplacona }, f.zaplacona, firmaEkranu),
        });
      });
    },
    dodajFakture: async (f, wyslij, naKoncie) => {
      const firma = dane.firmaId;
      if (!naKoncie || !firma) {
        naStronie('wystawienie');
        return { ok: false, komunikat: 'Tę fakturę wystawisz na faktway.pl.' };
      }
      // Druga warstwa za formularzem: firma z otwarcia formularza musi być firmą, do której idzie żądanie.
      const zlaFirma = bladFirmyZapisu(naKoncie.firma, firma);
      if (zlaFirma) return { ok: false, komunikat: zlaFirma };
      const w = await zapytajApi<WystawienieOdpowiedz>('faktury', {
        metoda: 'POST',
        firma,
        klucz: naKoncie.klucz,
        // M8b: zaliczka, rozliczenie i korekta tą samą trasą, z kluczem rodzaju.
        cialo: naKoncie.tresc ? { wyslij, ...naKoncie.tresc } : { wyslij, faktura: naKoncie.faktura },
      });
      if (!w.ok)
        return bladZapisu(
          w.blad,
          'Nie wiemy, czy faktura się zapisała: brak odpowiedzi serwera. Sprawdź internet i dotknij jeszcze raz; ten sam formularz nie wystawi drugiej faktury.',
        );
      // Stawka bez procentu („zw”, „oo”, „np”) od razu z opisem, nie jako 0% modelu formularza.
      const linie = naKoncie.faktura?.lines ?? [];
      const zOpisem = { ...f, pozycje: f.pozycje.map((p, i) => (linie[i] && !/^\d+$/.test(linie[i].vatRate) ? { ...p, stawkaOpis: linie[i].vatRate } : p)) };
      pokazZapisana(zOpisem, w.dane.faktura);
      // „Nie zlecono” to zawsze uwaga, także bez zdania serwera: nigdy fałszywe „Wysyłamy do KSeF”.
      const wysylka = w.dane.wysylka;
      const uwaga = wysylka && !wysylka.zlecona ? bezDlugichMyslnikow(wysylka.blad ?? 'Faktura nie poszła do KSeF. Sprawdź jej stan na liście faktur.') : undefined;
      return { ok: true, id: w.dane.faktura.id, ...(uwaga ? { uwaga } : {}) };
    },
    zastapFakture: (id) => naStronie('edycja', id),
    wyslijDoKsef: async (id) => {
      const firma = dane.firmaId;
      const f = dane.faktury?.lista.find((x) => x.id === id);
      // M8b: błąd wysyłki to „Wyślij ponownie” jak na stronie (zasady i odmowy liczy serwer).
      if (firma && f && f.statusKsef === 'blad') {
        const w = await zapytajApi<ZmianaFakturyOdpowiedz>(`faktury/${id}/ponowienie`, { metoda: 'POST', firma });
        if (!w.ok)
          return bladZapisu(w.blad, 'Nie wiemy, czy wysyłka została zlecona: brak odpowiedzi serwera. Odśwież listę; ponowne dotknięcie nie wyśle faktury drugi raz.');
        pokazZapisana({ ...f, blad: undefined }, w.dane.faktura);
        return { ok: true, id };
      }
      // Odrzucona: najpierw „Wróć do szkicu” (jak na stronie), potem wysyłka szkicu.
      if (!firma || !f || f.statusKsef !== 'robocza') {
        naStronie('wysylka', id);
        return { ok: false, komunikat: 'Tę fakturę wyślesz ponownie na faktway.pl.' };
      }
      const w = await zapytajApi<WysylkaSzkicuOdpowiedz>(`faktury/${id}/wysylka`, { metoda: 'POST', firma });
      if (!w.ok)
        return bladZapisu(w.blad, 'Nie wiemy, czy wysyłka została zlecona: brak odpowiedzi serwera. Odśwież listę; jeśli faktura jest nadal szkicem, wyślij ją jeszcze raz.');
      pokazZapisana(f, w.dane.faktura);
      return { ok: true, id };
    },
    // M8b: „Wróć do szkicu” i usunięcie szkicu przez API, tymi samymi funkcjami co przyciski strony.
    wrocDoSzkicu: async (id) => {
      const firma = dane.firmaId;
      if (!firma) return { ok: false, komunikat: 'Wybierz firmę w Więcej i spróbuj ponownie.' };
      const w = await zapytajApi<ZmianaFakturyOdpowiedz>(`faktury/${id}/szkic`, { metoda: 'POST', firma });
      if (!w.ok) return bladZapisu(w.blad, 'Nie wiemy, czy faktura wróciła do szkicu: brak odpowiedzi serwera. Odśwież listę faktur.');
      setDane((d) => (d.faktury ? { ...d, faktury: { ...d.faktury, lista: d.faktury.lista.map((x) => (x.id === id ? { ...x, statusKsef: 'robocza', blad: undefined } : x)) } } : d));
      void odswiezFaktury();
      return { ok: true, id };
    },
    usunSzkic: async (id) => {
      const firma = dane.firmaId;
      if (!firma) return { ok: false, komunikat: 'Wybierz firmę w Więcej i spróbuj ponownie.' };
      const w = await zapytajApi<UsuniecieSzkicuOdpowiedz>(`faktury/${id}/usuniecie`, { metoda: 'POST', firma });
      if (!w.ok) return bladZapisu(w.blad, 'Nie wiemy, czy szkic został usunięty: brak odpowiedzi serwera. Odśwież listę faktur.');
      setDane((d) => (d.faktury ? { ...d, faktury: { ...d.faktury, lista: d.faktury.lista.filter((x) => x.id !== id) } } : d));
      void odswiezFaktury();
      return { ok: true, id };
    },
    // Wydatki (M9): lista z bazy; wpis ręczny i usunięcie na stronie do M10.
    koszty: dane.wydatki?.lista ?? [],
    zapiszKoszt: () => {
      wydatekNaStronie();
      return '';
    },
    usunKoszt: (id) => wydatekNaStronie(id),
    wgrajDokument: async (plik, klucz, firmaEkranu): Promise<WynikWgrania> => {
      const firma = dane.firmaId;
      if (!firma) return { ok: false, komunikat: 'Wybierz firmę w Więcej i spróbuj ponownie.', ponow: false };
      // Arkusz otwarty w innej firmie: zdjęcie nie trafi do firmy, której klient nie wybrał.
      const zlaFirma = bladFirmyWydatku(firmaEkranu, firma);
      if (zlaFirma) return { ok: false, komunikat: zlaFirma, ponow: false };
      const formularz = new FormData();
      // React Native wysyła plik z dysku po `uri` (bez czytania go do pamięci JS).
      formularz.append(MOBILE_EXPENSE_FILE_FIELD, { uri: plik.uri, name: plik.nazwa, type: plik.typ } as unknown as Blob);
      const w = await zapytajApi<WgranieWydatkuOdpowiedz>('wydatki/zdjecie', { metoda: 'POST', firma, klucz, formularz, limitMs: LIMIT_WGRANIA_MS });
      if (w.ok) return { ok: true, odczytId: w.dane.odczyt.id };
      // Sieć, przerwa, 503 i niedokończone wgranie: ponowienie z tym samym kluczem jest bezpieczne.
      return { ok: false, komunikat: bladZapisu(w.blad).komunikat, ponow: w.blad.rodzaj === 'ponow' || w.blad.rodzaj === 'polaczenie' };
    },
    stanOdczytu: async (odczytId, firmaEkranu) => {
      // Odczyt należy do firmy, w której wgrano zdjęcie, nawet gdy klient przełączył firmę w trakcie.
      const firma = firmaEkranu ?? dane.firmaId;
      // Bez firmy (lista firm od nowa) nie ma o co pytać: koniec czekania, wydatek będzie na liście.
      if (!firma) return { stan: 'brak' };
      const w = await zapytajApi<OdczytWydatkuOdpowiedz>(`wydatki/odczyt/${encodeURIComponent(odczytId)}`, { firma });
      if (w.ok) return stanOdczytuZOdpowiedzi(w.dane.odczyt);
      if (w.blad.kod === 'not_found') return { stan: 'brak' };
      if (w.blad.rodzaj === 'sesja' || w.blad.rodzaj === 'kod' || w.blad.rodzaj === 'firma') {
        bladZapisu(w.blad);
        return { stan: 'sesja' };
      }
      // Sieć albo 503: stan nieznany, pytamy dalej (zdjęcie nie idzie drugi raz).
      return { stan: 'nieznany' };
    },
    odswiezWydatki,
    doczytajKoszt: (id, firma) =>
      doczytajWydatek(id, firma, { pobierz: pobierzWydatek, firmaTeraz: () => firmaTeraz.current, poBledzie: (b) => void bladZapisu(b) }),
    zatwierdzKoszt: async (k, f, firmaEkranu, waluta) => {
      const firma = dane.firmaId;
      if (!firma) return { ok: false, komunikat: 'Wybierz firmę w Więcej i spróbuj ponownie.' };
      const zlaFirma = bladFirmyWydatku(firmaEkranu, firma);
      if (zlaFirma) return { ok: false, komunikat: zlaFirma };
      if (k.zrodlo === 'ksef') {
        wydatekNaStronie(k.id);
        return { ok: false, komunikat: 'Wydatek z KSeF opiszesz na faktway.pl.' };
      }
      // Waluta z ekranu (z chwili otwarcia, jak pola), nie z `k`: lista
      // odświeżona w tle może mieć już koszt w złotych, a pola są sprzed tego
      // zapisu. Potwierdzenie złotych w treści pozwala serwerowi to rozpoznać.
      const { sciezka, opcje } = zadanieZatwierdzenia(k.id, f, waluta, firma);
      const w = await zapytajApi<ZatwierdzenieWydatkuOdpowiedz>(sciezka, opcje);
      if (!w.ok) {
        // Koszt na serwerze mógł się zmienić (409, brak odpowiedzi, 5xx): lista
        // od nowa, żeby ponownie otwarty ekran miał zapisany stan.
        if (odswiezPoBledzieZatwierdzenia(w.blad)) void odswiezWydatki();
        return bladZapisu(w.blad);
      }
      // Od razu na liście (bez kropki „do opisania”), potem lista z bazy w tle.
      const { opisany, wKpir } = w.dane.wydatek;
      setDane((d) => (d.wydatki ? { ...d, wydatki: { ...d.wydatki, lista: listaPoZatwierdzeniu(d.wydatki.lista, k.id, { opisany, wKpir }) } } : d));
      void odswiezWydatki();
      const uwaga = uwagaPoZapisie(opisany, waluta, f);
      return { ok: true, id: k.id, ...(uwaga ? { uwaga } : {}) };
    },
  });

  return (
    <Kontekst value={kontoFirmy}>
      <PodmienStan zmiana={zmiana}>{children}</PodmienStan>
    </Kontekst>
  );
}
