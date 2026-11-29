import { brakujaceKadry, type ParametryKadr } from '@/lib/kadry/parametry';
import { czyDzien, rokDnia } from '@/lib/kadry/rachunek/data-przychodu';
import type { Rachunek, TytulZlecenia, TypUmowy } from '@/lib/kadry/rachunek/typy';
import { brakujaceSkladkiZus, type ParametryZus } from './parametry';

/**
 * Deklaracja ZUS za miesiąc (plan kadr i płac, K5): RCA (kwoty na ubezpieczonego)
 * i DRA (sumy dla płatnika) z ZATWIERDZONYCH rachunków do umów zlecenia.
 * Czyste funkcje, bez bazy; baza i plik są w `plik.ts` i `kedu.ts`.
 *
 * - Składki ubezpieczonego i zdrowotna to kwoty z rachunków K3 (potrącone
 *   przy wypłacie); składki płatnika liczone od sumy podstawy osoby w miesiącu
 *   stopami z rejestru, każda zaokrąglona do grosza (od połowy w górę).
 * - Korekta z datą w innym miesiącu niż pierwotny rachunek: odmowa. Rachunek z
 *   emerytalną lub rentową ograniczoną rocznym limitem podstawy (K3): odmowa.
 * - Miesiąc składkowy = miesiąc przychodu rachunku. Rachunek korygujący
 *   zastępuje pierwotny (I-6): pierwotny nie wchodzi do sum.
 * - Zakres: tylko zlecenie z jedynym tytułem. Rachunek bez składek (dzieło,
 *   uczeń lub student) jest pominięty jawnie; inny tytuł ze składkami to
 *   odmowa (I-3, I-9): kodu tytułu nie zgadujemy.
 * - Suma kontrolna (I-7): część ubezpieczonych liczona dwiema drogami (po rachunkach
 *   i po RCA) i porównana, składki płatnika tylko z RCA (jedna droga); rachunek, w którym netto nie zgadza się ze składnikami, blokuje.
 * Teksty bez cyfr i bez porad (D8, I-15).
 */

export type RodzajDeklaracji = 'zasadnicza' | 'korygujaca';

export type PowodOdmowyZus =
  | 'kadry_wylaczone'
  | 'zle_dane_wejscia'
  | 'brak_parametrow_roku'
  | 'brak_liczby'
  | 'niesprawdzone_skladki'
  | 'parametry_kadr_niepotwierdzone'
  | 'brak_rachunkow'
  | 'tytul_nieobslugiwany'
  | 'rachunek_niespojny'
  | 'suma_niezgodna'
  | 'brak_schematu'
  | 'niesprawdzony_schemat'
  | 'brak_pesel'
  | 'za_duzo_rachunkow'
  | 'limit_podstawy'
  | 'korekta_inny_miesiac'
  | 'dane_platnika'
  | 'blad_bazy'
  | 'brak_klucza';

export interface OdmowaZus {
  powod: PowodOdmowyZus;
  /** Dla klienta: nazwa dokumentu i co zrobić. */
  komunikat: string;
  /** Dla operatora: gdzie to uzupełnić. */
  operator: string;
}

export interface RachunekZatwierdzony {
  rachunekId: string;
  osobaId: string;
  korygujeId: string | null;
  /** RRRR-MM-DD */
  dataPrzychodu: string;
  typUmowy: TypUmowy;
  tytul: TytulZlecenia | null;
  wynik: Rachunek;
}

export interface SkladkiUbezpieczonego {
  emerytalnaGr: number;
  rentowaGr: number;
  chorobowaGr: number;
  zdrowotnaGr: number;
}

export interface SkladkiPlatnika {
  emerytalnaGr: number;
  rentowaGr: number;
  wypadkowaGr: number;
  funduszPracyGr: number;
  fgspGr: number;
}

export interface SkladkiOsoby {
  osobaId: string;
  podstawaSpolecznaGr: number;
  podstawaZdrowotnejGr: number;
  ubezpieczony: SkladkiUbezpieczonego;
  platnik: SkladkiPlatnika;
  rachunki: string[];
}

export interface Dra {
  liczbaUbezpieczonych: number;
  ubezpieczeniGr: number;
  platnikGr: number;
  doZaplatyGr: number;
}

export interface Deklaracja {
  /** RRRR-MM */
  okres: string;
  rodzaj: RodzajDeklaracji;
  rca: SkladkiOsoby[];
  dra: Dra;
  pominiete: { rachunekId: string; powod: 'bez_skladek' }[];
}

export type WynikDeklaracji = { ok: true; deklaracja: Deklaracja } | { ok: false; odmowa: OdmowaZus };

export interface WejscieDeklaracji {
  okres: string;
  rodzaj: RodzajDeklaracji;
  /** Wszystkie ZATWIERDZONE rachunki roku okresu (pierwotne i korygujące). */
  rachunki: readonly RachunekZatwierdzony[];
}

const DOKUMENT = 'Deklaracja DRA i RCA';
const PB = 10_000;

const OPERATOR_PARAMETRY =
  'Operator: lib/kadry/zus/parametry.ts, PR z wartościami roku po porównaniu z e-Płatnikiem i podpisem księgowej kadrowej (pole sprawdzila).';
const TEKSTY: Record<PowodOdmowyZus, { komunikat: string; operator: string }> = {
  kadry_wylaczone: {
    komunikat: `${DOKUMENT} nie powstała: moduł kadr i płac nie jest u Ciebie włączony.`,
    operator: 'Wiersz kadryEnabled w global_feature_flags (lib/kadry/wylacznik.ts); włącza operator po spełnieniu bramy dla klientów (plan kadr, sekcja o wyłączniku).',
  },
  zle_dane_wejscia: {
    komunikat: `${DOKUMENT} nie powstała: wybierz miesiąc i rodzaj deklaracji (zasadnicza albo korygująca).`,
    operator: 'Okres RRRR-MM i rodzaj z formularza; błąd po stronie wywołania, nie danych klienta.',
  },
  brak_parametrow_roku: {
    komunikat: `${DOKUMENT} nie powstała: dla tego roku nie mamy jeszcze zasad składek płatnika.`,
    operator: OPERATOR_PARAMETRY,
  },
  brak_liczby: {
    komunikat: `${DOKUMENT} nie powstała: brakuje zasad składek płatnika za ten rok, wpisz deklarację w e-Płatniku ręcznie.`,
    operator: OPERATOR_PARAMETRY,
  },
  niesprawdzone_skladki: {
    komunikat: `${DOKUMENT} nie powstała: zasady składek płatnika czekają na potwierdzenie przez księgową kadrową, wpisz deklarację w e-Płatniku ręcznie.`,
    operator: OPERATOR_PARAMETRY,
  },
  parametry_kadr_niepotwierdzone: {
    komunikat: `${DOKUMENT} nie powstała: zasady płacowe roku czekają na potwierdzenie przez księgową kadrową.`,
    operator: 'Operator: lib/kadry/parametry/RRRR.ts (rachunek), podpis księgowej w polu sprawdzila każdej sekcji.',
  },
  brak_rachunkow: {
    komunikat: `${DOKUMENT} nie powstała: w wybranym miesiącu nie ma zatwierdzonych rachunków ze składkami. Zatwierdź rachunki albo wybierz inny miesiąc.`,
    operator: 'Tabela kadry_rachunki (status zatwierdzony, data_przychodu w miesiącu); miesiąc składkowy to miesiąc przychodu.',
  },
  tytul_nieobslugiwany: {
    komunikat: `${DOKUMENT} nie powstała: w tym miesiącu jest rachunek z tytułem ubezpieczenia, którego plik jeszcze nie obejmuje. Wpisz tę deklarację w e-Płatniku ręcznie.`,
    operator: 'Rozszerzenie zakresu (inny tytuł, emeryt, rencista) wymaga kodów tytułów i decyzji księgowej; PR do lib/kadry/zus.',
  },
  rachunek_niespojny: {
    komunikat: `${DOKUMENT} nie powstała: jeden z rachunków tego miesiąca ma kwoty, które do siebie nie pasują. Nie wpisuj ich ręcznie, napisz do wsparcia FaktWay.`,
    operator: 'Wiersz kadry_rachunki (service_role, odczyt): netto różne od przychodu minus składki, zdrowotna i zaliczka albo kwota nie jest liczbą całkowitą groszy. Przyczyną bywa ręczna zmiana wiersza.',
  },
  suma_niezgodna: {
    komunikat: `${DOKUMENT} nie powstała: sumy kontrolne nie zgadzają się z rachunkami. Nie wpisuj ich ręcznie, napisz do wsparcia FaktWay.`,
    operator: 'Błąd agregacji w lib/kadry/zus/deklaracja.ts (suma po rachunkach różna od sumy po RCA); zgłoś z miesiącem i firmą, bez danych osobowych.',
  },
  brak_schematu: {
    komunikat: `${DOKUMENT} jest policzona, ale plik dla e-Płatnika jeszcze nie jest dostępny. Przepisz kwoty do e-Płatnika ręcznie.`,
    operator: 'Schemat pliku ZUS (XSD) nie jest w repo: lib/kadry/zus/parametry.ts, pole kedu (przestrzeń nazw, wersja, kod tytułu).',
  },
  niesprawdzony_schemat: {
    komunikat: `${DOKUMENT} jest policzona, ale plik dla e-Płatnika czeka na sprawdzenie wczytaniem na koncie płatnika. Przepisz kwoty do e-Płatnika ręcznie.`,
    operator: 'Porównanie pliku z e-Płatnikiem robi człowiek (plan kadr, sekcja o tym, co czeka na ludzi); potem PR z podpisem w kedu.sprawdzila.',
  },
  brak_pesel: {
    komunikat: `${DOKUMENT} nie powstała: zleceniobiorca w tym miesiącu nie ma numeru PESEL w karcie. Uzupełnij kartę albo wpisz tę deklarację w e-Płatniku ręcznie.`,
    operator: 'Cudzoziemiec z samym dokumentem wymaga innego pola w pliku; poza zakresem tego kroku.',
  },
  za_duzo_rachunkow: {
    komunikat: `${DOKUMENT} nie powstała: w tym roku jest zbyt wiele rachunków do jednoczesnego przetworzenia. Napisz do wsparcia FaktWay.`,
    operator: 'LIMIT_RACHUNKOW_ROKU w lib/kadry/zus/parametry.ts; zapytanie po miesiącu zamiast po roku.',
  },
  limit_podstawy: {
    komunikat: `${DOKUMENT} nie powstała: u jednego ze zleceniobiorców składki emerytalna i rentowa zostały ograniczone rocznym limitem podstawy, a plik jeszcze tego nie obsługuje. Wpisz tę deklarację w e-Płatniku ręcznie.`,
    operator: 'Rachunek K3 ma emerytalną albo rentową niższą niż wynika z pełnej podstawy (limit roczny, silnik.ts); wyznaczenie podstawy emerytalno-rentowej do RCA wymaga decyzji księgowej, PR do lib/kadry/zus/deklaracja.ts.',
  },
  korekta_inny_miesiac: {
    komunikat: `${DOKUMENT} nie powstała: rachunek korygujący ma datę przychodu w innym miesiącu niż poprawiany rachunek, a plik jeszcze nie obsługuje takiej korekty. Wpisz deklarację w e-Płatniku ręcznie albo popraw rachunek z datą z tego samego miesiąca.`,
    operator: 'Miesiąc składkowy to miesiąc przychodu; korekta z przeniesieniem miesiąca wymaga deklaracji korygującej za miesiąc pierwotny i decyzji księgowej; poza zakresem K5.',
  },
  dane_platnika: {
    komunikat: `${DOKUMENT} nie powstała: brakuje danych firmy albo NIP ma zły format. Wpisz w ustawieniach firmy nazwę i NIP jako same cyfry, bez myślników i bez prefiksu kraju.`,
    operator: 'Tabela tenants: kolumny nip i name.',
  },
  blad_bazy: {
    komunikat: `${DOKUMENT} nie powstała: nie udało się odczytać danych. Spróbuj ponownie za chwilę.`,
    operator: 'Sprawdź błąd w logach aplikacji i tabele kadry_rachunki, kadry_osoby, tenants (service_role), runbook docs/runbooks/wdrozenie-produkcji.md.',
  },
  brak_klucza: {
    komunikat: `${DOKUMENT} nie powstała: nie możemy teraz bezpiecznie odczytać danych zleceniobiorców. Spróbuj później albo napisz do wsparcia FaktWay.`,
    operator: 'Klucz KADRY_DANE_OSOBOWE_KEY (docs/runbooks/rotacja-kluczy.md).',
  },
};

export function odmowaZus(powod: PowodOdmowyZus): OdmowaZus {
  return { powod, ...TEKSTY[powod] };
}

const DZIEN_PIERWSZY = `-${'1'.padStart(2, '0')}`;
const WZORZEC_OKRESU = 'RRRR-MM';

/** Okres składkowy RRRR-MM z prawdziwego miesiąca kalendarza. */
export function czyOkres(okres: string): boolean {
  return okres.length === WZORZEC_OKRESU.length && czyDzien(`${okres}${DZIEN_PIERWSZY}`);
}

export function rokOkresu(okres: string): number {
  return rokDnia(`${okres}${DZIEN_PIERWSZY}`);
}

function calkowita(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

/** Zaokrąglenie do grosza od połowy w górę, na liczbach całkowitych (bez błędu zmiennoprzecinkowego). */
function procent(podstawaGr: number, stopaPb: number): number {
  return Math.floor((2 * podstawaGr * stopaPb + PB) / (2 * PB));
}

export function rachunekSpojny(r: Rachunek): boolean {
  const pola = [r.przychodGr, r.emerytalnaGr, r.rentowaGr, r.chorobowaGr, r.zdrowotnaGr, r.zaliczkaGr, r.podstawaSpolecznaGr, r.podstawaZdrowotnejGr];
  if (!pola.every(calkowita)) return false;
  if (!Number.isSafeInteger(r.nettoGr)) return false;
  return r.nettoGr === r.przychodGr - r.emerytalnaGr - r.rentowaGr - r.chorobowaGr - r.zdrowotnaGr - r.zaliczkaGr;
}

function sumaUbezpieczonego(r: Rachunek): number {
  return r.emerytalnaGr + r.rentowaGr + r.chorobowaGr + r.zdrowotnaGr;
}

function sumaOsoby(o: SkladkiOsoby): { ubezpieczony: number; platnik: number } {
  const u = o.ubezpieczony;
  const p = o.platnik;
  return {
    ubezpieczony: u.emerytalnaGr + u.rentowaGr + u.chorobowaGr + u.zdrowotnaGr,
    platnik: p.emerytalnaGr + p.rentowaGr + p.wypadkowaGr + p.funduszPracyGr + p.fgspGr,
  };
}

/**
 * I-7: drugi rachunek sum z gotowych RCA. Zwraca odmowę, gdy DRA różni się od
 * sumy po ubezpieczonych co do grosza w którymkolwiek ze składników.
 */
export function sprawdzSumy(d: Deklaracja): OdmowaZus | null {
  let ubezpieczeni = 0;
  let platnik = 0;
  for (const o of d.rca) {
    const s = sumaOsoby(o);
    ubezpieczeni += s.ubezpieczony;
    platnik += s.platnik;
  }
  const zgodne =
    d.dra.liczbaUbezpieczonych === d.rca.length &&
    d.dra.ubezpieczeniGr === ubezpieczeni &&
    d.dra.platnikGr === platnik &&
    d.dra.doZaplatyGr === ubezpieczeni + platnik;
  return zgodne ? null : odmowaZus('suma_niezgodna');
}

export function przygotujDeklaracje(
  wejscie: WejscieDeklaracji,
  rejestrZus: Readonly<Record<number, ParametryZus>>,
  rejestrKadr: Readonly<Record<number, ParametryKadr>>,
): WynikDeklaracji {
  const { okres, rodzaj } = wejscie;
  if (!czyOkres(okres) || (rodzaj !== 'zasadnicza' && rodzaj !== 'korygujaca')) {
    return { ok: false, odmowa: odmowaZus('zle_dane_wejscia') };
  }
  const rok = rokOkresu(okres);

  const brakZus = brakujaceSkladkiZus(rejestrZus, rok);
  if (brakZus) {
    const powod: PowodOdmowyZus = brakZus === 'brak_roku' ? 'brak_parametrow_roku' : (brakZus as 'brak_liczby' | 'niesprawdzone_skladki');
    return { ok: false, odmowa: odmowaZus(powod) };
  }
  if (brakujaceKadry(rejestrKadr, rok)) {
    return { ok: false, odmowa: odmowaZus('parametry_kadr_niepotwierdzone') };
  }
  const zus = rejestrZus[rok];
  const stopy = zus.platnik.liczby;
  const skladkiKadr = rejestrKadr[rok].skladki.liczby;
  const stopaEmerytalnaPracownik = skladkiKadr.emerytalnaPracownik.wartosc as number;
  const stopaRentowaPracownik = skladkiKadr.rentowaPracownik.wartosc as number;
  const minimalneGr = rejestrKadr[rok].placa.liczby.minimalneWynagrodzenie.wartosc as number;

  // Korekta w innym miesiącu niż pierwotny rachunek przeniosłaby osobę między miesiącami: odmowa.
  const poId = new Map(wejscie.rachunki.map((r) => [r.rachunekId, r]));
  for (const r of wejscie.rachunki) {
    const pierwotny = r.korygujeId ? poId.get(r.korygujeId) : undefined;
    if (!pierwotny) continue;
    const m = (d: string) => d.slice(0, okres.length);
    if (m(r.dataPrzychodu) !== m(pierwotny.dataPrzychodu) && (m(r.dataPrzychodu) === okres || m(pierwotny.dataPrzychodu) === okres)) {
      return { ok: false, odmowa: odmowaZus('korekta_inny_miesiac') };
    }
  }

  const zastapione = new Set(wejscie.rachunki.map((r) => r.korygujeId).filter((id): id is string => id !== null));
  const wOkresie = wejscie.rachunki.filter((r) => r.dataPrzychodu.slice(0, okres.length) === okres && !zastapione.has(r.rachunekId));
  if (wOkresie.length === 0) return { ok: false, odmowa: odmowaZus('brak_rachunkow') };

  const pominiete: Deklaracja['pominiete'] = [];
  const doRca: RachunekZatwierdzony[] = [];
  for (const r of wOkresie) {
    if (!rachunekSpojny(r.wynik)) return { ok: false, odmowa: odmowaZus('rachunek_niespojny') };
    if (sumaUbezpieczonego(r.wynik) === 0) {
      pominiete.push({ rachunekId: r.rachunekId, powod: 'bez_skladek' });
      continue;
    }
    if (r.typUmowy !== 'zlecenie' || r.tytul !== 'jedyny') {
      return { ok: false, odmowa: odmowaZus('tytul_nieobslugiwany') };
    }
    // Silnik K3 ogranicza emerytalną i rentową rocznym limitem, a w rachunku jest pełna podstawa:
    // gdy kwoty odbiegają od stopy z pełnej podstawy, składek płatnika nie liczymy (fail-closed).
    if (
      r.wynik.emerytalnaGr !== procent(r.wynik.podstawaSpolecznaGr, stopaEmerytalnaPracownik) ||
      r.wynik.rentowaGr !== procent(r.wynik.podstawaSpolecznaGr, stopaRentowaPracownik)
    ) {
      return { ok: false, odmowa: odmowaZus('limit_podstawy') };
    }
    doRca.push(r);
  }
  if (doRca.length === 0) return { ok: false, odmowa: odmowaZus('brak_rachunkow') };

  const poOsobach = new Map<string, RachunekZatwierdzony[]>();
  for (const r of doRca) poOsobach.set(r.osobaId, [...(poOsobach.get(r.osobaId) ?? []), r]);

  const rca: SkladkiOsoby[] = [];
  for (const [osobaId, lista] of poOsobach) {
    const podstawaSpolecznaGr = lista.reduce((s, r) => s + r.wynik.podstawaSpolecznaGr, 0);
    const podstawaZdrowotnejGr = lista.reduce((s, r) => s + r.wynik.podstawaZdrowotnejGr, 0);
    const naFundusze = podstawaSpolecznaGr >= minimalneGr;
    rca.push({
      osobaId,
      podstawaSpolecznaGr,
      podstawaZdrowotnejGr,
      ubezpieczony: {
        emerytalnaGr: lista.reduce((s, r) => s + r.wynik.emerytalnaGr, 0),
        rentowaGr: lista.reduce((s, r) => s + r.wynik.rentowaGr, 0),
        chorobowaGr: lista.reduce((s, r) => s + r.wynik.chorobowaGr, 0),
        zdrowotnaGr: lista.reduce((s, r) => s + r.wynik.zdrowotnaGr, 0),
      },
      platnik: {
        emerytalnaGr: procent(podstawaSpolecznaGr, stopy.emerytalnaPlatnik.wartosc as number),
        rentowaGr: procent(podstawaSpolecznaGr, stopy.rentowaPlatnik.wartosc as number),
        wypadkowaGr: procent(podstawaSpolecznaGr, stopy.wypadkowa.wartosc as number),
        funduszPracyGr: naFundusze ? procent(podstawaSpolecznaGr, stopy.funduszPracy.wartosc as number) : 0,
        fgspGr: naFundusze ? procent(podstawaSpolecznaGr, stopy.fgsp.wartosc as number) : 0,
      },
      rachunki: lista.map((r) => r.rachunekId),
    });
  }

  // Pierwsza droga sum: bezpośrednio po rachunkach (bez pośrednictwa RCA).
  const ubezpieczeniGr = doRca.reduce((s, r) => s + sumaUbezpieczonego(r.wynik), 0);
  const platnikGr = rca.reduce((s, o) => s + sumaOsoby(o).platnik, 0);
  const deklaracja: Deklaracja = {
    okres,
    rodzaj,
    rca,
    dra: { liczbaUbezpieczonych: rca.length, ubezpieczeniGr, platnikGr, doZaplatyGr: ubezpieczeniGr + platnikGr },
    pominiete,
  };
  const niezgodna = sprawdzSumy(deklaracja);
  if (niezgodna) return { ok: false, odmowa: niezgodna };
  return { ok: true, deklaracja };
}
