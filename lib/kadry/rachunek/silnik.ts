/**
 * Silnik rachunku do umowy zlecenia i o dzieło (plan kadr, K3). Czyste
 * funkcje: kwoty w groszach (I-1), parametry wyłącznie z rejestru (I-4),
 * każdy brak danych to odmowa z wyjściem (I-9). Przepisy: z pamięci, do
 * potwierdzenia przez księgową kadrową (plan, sekcja 11). Wynik porównuje
 * z drugą, niezależną implementacją test `tests/kadry/dwie-implementacje.test.ts`.
 *
 * Kolejność liczenia:
 *  1. składki społeczne ubezpieczonego (emerytalna i rentowa do rocznego limitu
 *     podstawy, chorobowa dobrowolna bez limitu), każda zaokrąglona osobno;
 *  2. zdrowotna od przychodu pomniejszonego o składki społeczne;
 *  3. koszty uzyskania od przychodu pomniejszonego o składki społeczne;
 *  4. podstawa zaliczki zaokrąglona do pełnych złotych, zaliczka według skali
 *     (stawka do progu i ponad próg od sumy podstawy z roku), zaokrąglona do
 *     pełnych złotych;
 *  5. netto = przychód minus składki, zdrowotna i zaliczka.
 */
import { brakujaceKadry, PARAMETRY_KADR, type ParametryKadr } from '@/lib/kadry/parametry';
import { czyDzien, dataPrzychodu, rokDnia } from './data-przychodu';
import { odmowa } from './odmowy';
import type { Ostrzezenie, Rachunek, WejscieRachunku, WynikRachunku } from './typy';

const GROSZE_W_ZLOTYM = 100;
const PB = 10_000;
const MINUT_W_GODZINIE = 60;

/** Zaokrągla ułamek licznik/mianownik do całości, połowa w górę (liczby nieujemne). */
function zaokraglij(licznik: number, mianownik: number): number {
  return Math.floor((licznik * 2 + mianownik) / (mianownik * 2));
}

/** Kwota razy stopa w punktach bazowych, do grosza. */
function procent(kwotaGr: number, stopaPb: number): number {
  return zaokraglij(kwotaGr * stopaPb, PB);
}

/** Do pełnych złotych, połowa złotego w górę; wynik w groszach. */
function doZlotych(kwotaGr: number): number {
  return zaokraglij(kwotaGr, GROSZE_W_ZLOTYM) * GROSZE_W_ZLOTYM;
}

function calkowita(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function daneSaPoprawne(w: WejscieRachunku): boolean {
  if (!calkowita(w.przychodGr) || w.przychodGr === 0) return false;
  const d = w.dotychczas;
  if (![d.podstawaLimituSpolecznychGr, d.kosztyAutorskieGr, d.podstawaZaliczkiGr, d.przychodZwolnionyGr].every(calkowita)) return false;
  if (w.podstawaInnegoTytuluGr !== null && !calkowita(w.podstawaInnegoTytuluGr)) return false;
  if (w.minuty !== undefined && w.minuty !== null && (!calkowita(w.minuty) || w.minuty === 0)) return false;
  if (!czyDzien(w.dataWyplaty)) return false;
  if (w.dataPostawieniaDoDyspozycji !== null && !czyDzien(w.dataPostawieniaDoDyspozycji)) return false;
  return true;
}

interface Skladniki {
  podstawaSpolecznaGr: number;
  zdrowotna: boolean;
  chorobowePrawo: boolean;
}

/** I-3: tytuł wynika z oświadczeń; brak danych zwraca powód odmowy zamiast tytułu domyślnego. */
function wyznaczTytul(w: WejscieRachunku, minimalneGr: number): Skladniki | { powod: 'brak_tytulu' | 'brak_podstawy_innego_tytulu' } {
  if (w.typUmowy === 'dzielo') return { podstawaSpolecznaGr: 0, zdrowotna: false, chorobowePrawo: false };
  switch (w.tytul) {
    case 'jedyny':
      return { podstawaSpolecznaGr: w.przychodGr, zdrowotna: true, chorobowePrawo: true };
    case 'uczen_student':
      return { podstawaSpolecznaGr: 0, zdrowotna: false, chorobowePrawo: false };
    case 'emeryt_rencista':
      return { podstawaSpolecznaGr: 0, zdrowotna: true, chorobowePrawo: false };
    case 'inny_tytul': {
      if (w.podstawaInnegoTytuluGr === null) return { powod: 'brak_podstawy_innego_tytulu' };
      const inna = w.podstawaInnegoTytuluGr;
      if (inna >= minimalneGr) return { podstawaSpolecznaGr: 0, zdrowotna: true, chorobowePrawo: false };
      return { podstawaSpolecznaGr: Math.min(w.przychodGr, minimalneGr - inna), zdrowotna: true, chorobowePrawo: true };
    }
    default:
      return { powod: 'brak_tytulu' };
  }
}

function wartosc(parametry: ParametryKadr, sekcja: 'placa' | 'skladki' | 'podatek', klucz: string): number {
  const liczby = parametry[sekcja].liczby as Readonly<Record<string, { wartosc: number | null }>>;
  const w = liczby[klucz]?.wartosc;
  if (w === null || w === undefined) throw new Error(`Brak parametru ${sekcja}.${klucz} mimo kontroli rejestru`);
  return w;
}

/** Rachunek na zadanym rejestrze (domyślnie produkcyjnym, który bez podpisu księgowej nie liczy). */
export function policzRachunek(
  w: WejscieRachunku,
  rejestr: Readonly<Record<number, ParametryKadr>> = PARAMETRY_KADR,
): WynikRachunku {
  if (!daneSaPoprawne(w)) return odmowa('nieprawidlowe_dane');

  const dzienPrzychodu = dataPrzychodu(w.dataWyplaty, w.dataPostawieniaDoDyspozycji);
  const rok = rokDnia(dzienPrzychodu);
  const brak = brakujaceKadry(rejestr, rok);
  if (brak) return odmowa(brak.powod);
  const parametry = rejestr[rok];
  const p = (sekcja: 'placa' | 'skladki' | 'podatek', klucz: string) => wartosc(parametry, sekcja, klucz);

  if (w.naRzeczWlasnegoPracodawcy === null) return odmowa('brak_informacji_o_pracodawcy');
  if (w.naRzeczWlasnegoPracodawcy) return odmowa('wlasny_pracodawca');
  if (w.koszty === null) return odmowa('brak_rodzaju_kosztow');
  if (w.ulgaDlaMlodych === null) return odmowa('brak_ulgi_dla_mlodych');

  const tytul = wyznaczTytul(w, p('placa', 'minimalneWynagrodzenie'));
  if ('powod' in tytul) return odmowa(tytul.powod);
  if (tytul.chorobowePrawo && w.chorobowe === null) return odmowa('brak_decyzji_chorobowe');

  if (w.przychodGr <= p('podatek', 'progPrzychoduZryczaltowanego')) return odmowa('przychod_do_progu');

  // 1. Składki społeczne ubezpieczonego.
  const limitMiejsca = Math.max(0, p('skladki', 'limitPodstawyRocznej') - w.dotychczas.podstawaLimituSpolecznychGr);
  const podstawaEmerytalnoRentowa = Math.min(tytul.podstawaSpolecznaGr, limitMiejsca);
  const emerytalnaGr = procent(podstawaEmerytalnoRentowa, p('skladki', 'emerytalnaPracownik'));
  const rentowaGr = procent(podstawaEmerytalnoRentowa, p('skladki', 'rentowaPracownik'));
  const chorobowaGr =
    tytul.chorobowePrawo && w.chorobowe === true ? procent(tytul.podstawaSpolecznaGr, p('skladki', 'chorobowaPracownik')) : 0;
  const spoleczneGr = emerytalnaGr + rentowaGr + chorobowaGr;

  // 2. Zdrowotna.
  const podstawaZdrowotnejGr = w.przychodGr - spoleczneGr;
  const zdrowotnaGr = tytul.zdrowotna ? procent(podstawaZdrowotnejGr, p('skladki', 'zdrowotna')) : 0;

  // 3. Koszty uzyskania.
  const autorskie = w.koszty === 'autorskie';
  const kosztyGr = procent(podstawaZdrowotnejGr, p('podatek', autorskie ? 'kosztyAutorskie' : 'kosztyZwykle'));
  if (autorskie && w.dotychczas.kosztyAutorskieGr + kosztyGr > p('podatek', 'limitKosztowAutorskich')) {
    return odmowa('limit_kosztow_autorskich');
  }

  // 4. Podstawa zaliczki i zaliczka.
  const podstawaZaliczkiGr = doZlotych(Math.max(0, podstawaZdrowotnejGr - kosztyGr));
  let zaliczkaGr = 0;
  let zwolnionyZPitGr = 0;
  if (w.ulgaDlaMlodych) {
    if (w.dotychczas.przychodZwolnionyGr + w.przychodGr > p('podatek', 'limitUlgiDlaMlodych')) {
      return odmowa('limit_ulgi_dla_mlodych');
    }
    zwolnionyZPitGr = w.przychodGr;
  } else {
    const prog = p('podatek', 'prog');
    const nizej = Math.min(podstawaZaliczkiGr, Math.max(0, prog - w.dotychczas.podstawaZaliczkiGr));
    const wyzej = podstawaZaliczkiGr - nizej;
    zaliczkaGr = doZlotych(procent(nizej, p('podatek', 'stawkaDoProgu')) + procent(wyzej, p('podatek', 'stawkaPonadProg')));
  }

  const ostrzezenia: Ostrzezenie[] = [];
  if (
    w.typUmowy === 'zlecenie' &&
    typeof w.minuty === 'number' &&
    w.przychodGr * MINUT_W_GODZINIE < p('placa', 'stawkaGodzinowaMinimalna') * w.minuty
  ) {
    ostrzezenia.push({
      kod: 'ponizej_stawki_godzinowej',
      tekst: 'Kwota z umowy wychodzi poniżej minimalnej stawki godzinowej dla zlecenia przy podanej liczbie godzin. To ostrzeżenie, rachunek został policzony.',
    });
  }

  const rachunek: Rachunek = {
    rok,
    dataPrzychodu: dzienPrzychodu,
    przychodGr: w.przychodGr,
    podstawaSpolecznaGr: tytul.podstawaSpolecznaGr,
    emerytalnaGr,
    rentowaGr,
    chorobowaGr,
    podstawaZdrowotnejGr,
    zdrowotnaGr,
    kosztyGr,
    podstawaZaliczkiGr,
    zaliczkaGr,
    zwolnionyZPitGr,
    nettoGr: w.przychodGr - spoleczneGr - zdrowotnaGr - zaliczkaGr,
    ostrzezenia,
  };
  return { ok: true, rachunek };
}
