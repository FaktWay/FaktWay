/**
 * Silnik listy płac z umowy o pracę (plan kadr, K10). Czyste funkcje: kwoty
 * w groszach (I-1), parametry wyłącznie z rejestru (I-4), każdy brak danych to
 * odmowa z wyjściem (I-9). Przepisy: z pamięci, do potwierdzenia przez
 * księgową kadrową. Wynik porównuje z drugą, niezależną implementacją test
 * `tests/kadry/place-dwie-implementacje.test.ts`.
 *
 * Kolejność liczenia:
 *  1. składki społeczne pracownika od brutto (emerytalna i rentowa do rocznego
 *     limitu podstawy, chorobowa bez limitu), każda zaokrąglona osobno;
 *  2. zdrowotna od brutto pomniejszonego o składki społeczne;
 *  3. koszty uzyskania (kwota miesięczna z oświadczenia);
 *  4. podstawa zaliczki do pełnych złotych, podatek według skali od sumy
 *     podstawy z roku, pomniejszony o kwotę z informacji podatkowej, zaliczka
 *     do pełnych złotych;
 *  5. netto = brutto minus składki, zdrowotna i zaliczka; potem potrącenia;
 *  6. składki pracodawcy i koszt pracodawcy.
 *
 * Czego lista NIE obejmuje (odmowa zamiast zgadywania): niepełny miesiąc,
 * przełom roku, nieobecności i choroba (czekają na odpowiedź prawnika na
 * pytanie jedenaste), przekroczenie progu podatkowego przy złożonej informacji
 * podatkowej.
 */
import { czyDzien, rokDnia } from '@/lib/kadry/rachunek/data-przychodu';
import { calkowita, doZlotych, procent } from './arytmetyka';
import { odmowa } from './odmowy';
import { ostatniDzienOkresu, pierwszyDzienOkresu } from './okres';
import { brakujacePlace, PARAMETRY_PLAC, type ParametryPlac } from './parametry';
import { zastosujPotracenia } from './potracenia';
import type { Ostrzezenie, PozycjaListy, WejsciePlacy, WynikPozycji } from './typy';

function daneSaPoprawne(w: WejsciePlacy): boolean {
  if (!calkowita(w.wynagrodzenieGr) || w.wynagrodzenieGr === 0) return false;
  if (!calkowita(w.dodatkiGr)) return false;
  const { licznik, mianownik } = w.etat;
  if (!calkowita(licznik) || !calkowita(mianownik) || licznik === 0 || licznik > mianownik) return false;
  const d = w.dotychczas;
  if (![d.podstawaLimituSpolecznychGr, d.podstawaZaliczkiGr, d.przychodZwolnionyGr].every(calkowita)) return false;
  if (!czyDzien(pierwszyDzienOkresu(w.okres))) return false;
  if (!czyDzien(w.dataWyplaty) || !czyDzien(w.umowaOd)) return false;
  if (w.umowaDo !== null && !czyDzien(w.umowaDo)) return false;
  if (w.dataWyplaty < pierwszyDzienOkresu(w.okres)) return false;
  if (w.stopaWypadkowaPb !== null && !calkowita(w.stopaWypadkowaPb)) return false;
  if (w.przychodZPpkPracodawcyGr !== undefined && !calkowita(w.przychodZPpkPracodawcyGr)) return false;
  return w.potracenia.every((p) => calkowita(p.kwotaGr) && p.kwotaGr > 0);
}

function wartosc(parametry: ParametryPlac, sekcja: 'placa' | 'skladki' | 'podatek', klucz: string): number {
  const liczby = parametry[sekcja].liczby as Readonly<Record<string, { wartosc: number | null }>>;
  const w = liczby[klucz]?.wartosc;
  if (w === null || w === undefined) throw new Error(`Brak parametru ${sekcja}.${klucz} mimo kontroli rejestru`);
  return w;
}

/** Pozycja listy dla jednego pracownika na zadanym rejestrze (domyślnie produkcyjnym, który bez podpisu księgowej nie liczy). */
export function policzPozycje(
  w: WejsciePlacy,
  rejestr: Readonly<Record<number, ParametryPlac>> = PARAMETRY_PLAC,
): WynikPozycji {
  if (!daneSaPoprawne(w)) return odmowa('nieprawidlowe_dane');

  const rok = rokDnia(pierwszyDzienOkresu(w.okres));
  if (rokDnia(w.dataWyplaty) !== rok) return odmowa('przelom_roku');
  const brak = brakujacePlace(rejestr, rok, w.potracenia.length > 0);
  if (brak) return odmowa(brak.powod);
  const parametry = rejestr[rok];
  const p = (sekcja: 'placa' | 'skladki' | 'podatek', klucz: string) => wartosc(parametry, sekcja, klucz);

  if (w.koszty === null) return odmowa('brak_oswiadczenia_o_kosztach');
  if (w.pit2Zlozony === null) return odmowa('brak_informacji_podatkowej');
  if (w.ulgaDlaMlodych === null) return odmowa('brak_ulgi_dla_mlodych');
  if (w.stopaWypadkowaPb === null) return odmowa('brak_stopy_wypadkowej');

  const pelnyMiesiac =
    w.umowaOd <= pierwszyDzienOkresu(w.okres) &&
    (w.umowaDo === null || w.umowaDo >= ostatniDzienOkresu(w.okres));
  if (!pelnyMiesiac) return odmowa('niepelny_miesiac');

  // Płaca minimalna proporcjonalnie do etatu, porównanie na iloczynach (bez zaokrągleń).
  if (w.wynagrodzenieGr * w.etat.mianownik < p('placa', 'minimalneWynagrodzenie') * w.etat.licznik) {
    return odmowa('ponizej_minimalnej');
  }

  const bruttoGr = w.wynagrodzenieGr + w.dodatkiGr;

  // 1. Składki społeczne pracownika.
  const miejsceWLimicie = Math.max(0, p('skladki', 'limitPodstawyRocznej') - w.dotychczas.podstawaLimituSpolecznychGr);
  const podstawaSpolecznaGr = Math.min(bruttoGr, miejsceWLimicie);
  const emerytalnaPracownikGr = procent(podstawaSpolecznaGr, p('skladki', 'emerytalnaPracownik'));
  const rentowaPracownikGr = procent(podstawaSpolecznaGr, p('skladki', 'rentowaPracownik'));
  const chorobowaPracownikGr = procent(bruttoGr, p('skladki', 'chorobowaPracownik'));
  const spoleczneGr = emerytalnaPracownikGr + rentowaPracownikGr + chorobowaPracownikGr;

  // 2. Zdrowotna.
  const podstawaZdrowotnejGr = bruttoGr - spoleczneGr;
  const zdrowotnaGr = procent(podstawaZdrowotnejGr, p('skladki', 'zdrowotna'));

  // 3. Koszty uzyskania.
  const kosztyGr = p('podatek', w.koszty === 'podwyzszone' ? 'kosztyPracowniczePodwyzszone' : 'kosztyPracowniczeZwykle');

  // 4. Podstawa zaliczki i zaliczka.
  // Wpłata PPK pracodawcy jest przychodem pracownika (K12): podstawa zaliczki rośnie, składki i zdrowotna bez zmian.
  const przychodZPpkGr = w.przychodZPpkPracodawcyGr ?? 0;
  const podstawaZaliczkiGr = doZlotych(Math.max(0, podstawaZdrowotnejGr + przychodZPpkGr - kosztyGr));
  let zaliczkaGr = 0;
  let zwolnionyZPitGr = 0;
  if (w.ulgaDlaMlodych) {
    if (w.dotychczas.przychodZwolnionyGr + bruttoGr > p('podatek', 'limitUlgiDlaMlodych')) return odmowa('limit_ulgi_dla_mlodych');
    zwolnionyZPitGr = bruttoGr;
  } else {
    const prog = p('podatek', 'prog');
    const nizej = Math.min(podstawaZaliczkiGr, Math.max(0, prog - w.dotychczas.podstawaZaliczkiGr));
    const wyzej = podstawaZaliczkiGr - nizej;
    if (w.pit2Zlozony && wyzej > 0) return odmowa('prog_przy_zmniejszeniu_zaliczki');
    let podatekGr = procent(nizej, p('podatek', 'stawkaDoProgu')) + procent(wyzej, p('podatek', 'stawkaPonadProg'));
    if (w.pit2Zlozony) podatekGr = Math.max(0, podatekGr - p('podatek', 'kwotaZmniejszajacaMiesieczna'));
    zaliczkaGr = doZlotych(podatekGr);
  }

  // 5. Netto i potrącenia.
  const nettoGr = bruttoGr - spoleczneGr - zdrowotnaGr - zaliczkaGr;
  const { pozycje: potracenia, razemGr: potraconeRazemGr } = zastosujPotracenia(nettoGr, w.potracenia, parametry, w.etat);

  // 6. Pracodawca.
  const emerytalnaGr = procent(podstawaSpolecznaGr, p('skladki', 'emerytalnaPracodawca'));
  const rentowaGr = procent(podstawaSpolecznaGr, p('skladki', 'rentowaPracodawca'));
  const wypadkowaGr = procent(bruttoGr, w.stopaWypadkowaPb);
  const funduszPracyGr = procent(bruttoGr, p('skladki', 'funduszPracy'));
  const fgspGr = procent(bruttoGr, p('skladki', 'fgsp'));
  const razemGr = emerytalnaGr + rentowaGr + wypadkowaGr + funduszPracyGr + fgspGr;

  const ostrzezenia: Ostrzezenie[] = [
    {
      kod: 'fp_fgsp_bez_sprawdzenia_wieku',
      tekst: 'Składki na Fundusz Pracy i FGŚP policzone bez sprawdzenia wieku pracownika, bo kartoteka nie ma tej informacji. Sprawdź zwolnienia przed zatwierdzeniem listy.',
    },
  ];

  const pozycja: PozycjaListy = {
    okres: w.okres,
    rok,
    bruttoGr,
    podstawaSpolecznaGr,
    emerytalnaPracownikGr,
    rentowaPracownikGr,
    chorobowaPracownikGr,
    podstawaZdrowotnejGr,
    zdrowotnaGr,
    kosztyGr,
    podstawaZaliczkiGr,
    zaliczkaGr,
    zwolnionyZPitGr,
    nettoGr,
    potracenia,
    potraconeRazemGr,
    doWyplatyGr: nettoGr - potraconeRazemGr,
    pracodawca: { emerytalnaGr, rentowaGr, wypadkowaGr, funduszPracyGr, fgspGr, razemGr },
    kosztPracodawcyGr: bruttoGr + razemGr,
    ostrzezenia,
  };
  return { ok: true, pozycja };
}
