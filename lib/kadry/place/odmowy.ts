import type { OdmowaListy, PowodOdmowyListy } from './typy';

/**
 * Odmowy listy płac (I-9): każda ma nazwę dokumentu i wyjście dla klienta oraz
 * ścieżkę operatora. Bez liczb i bez porad (D8, I-15).
 */
const DOKUMENT = 'Lista płac';
const PARAMETRY = 'Parametry płacowe: plik roku w lib/kadry/place/parametry (PR z danymi i podpisem księgowej kadrowej w polu sprawdzila).';
const KARTOTEKA = 'Dane uzupełnia klient w kartotece pracownika (tabela kadry_pracownicy); operator nie wpisuje oświadczeń za klienta, powód widać w lib/kadry/place/odmowy.ts.';
const KSIEGOWA = 'Do rozstrzygnięcia przez księgową kadrową (plan kadr, sekcja jedenasta); po decyzji PR z regułą w lib/kadry/place.';

const TEKSTY: Readonly<Record<PowodOdmowyListy, { komunikat: string; operator: string }>> = {
  kadry_wylaczone: {
    komunikat: `${DOKUMENT} jest jeszcze niedostępna dla tej firmy. Moduł kadr i płac włączamy po sprawdzeniu zasad przez księgową kadrową.`,
    operator: 'Wyłącznik kadryEnabled w global_feature_flags (lib/kadry/wylacznik.ts); włącza Bartosz po warunkach z sekcji siódmej planu kadr.',
  },
  brak_roku: {
    komunikat: `${DOKUMENT} nie powstała: nie mamy jeszcze zasad płacowych dla roku, którego dotyczy ta wypłata. Uzupełnimy je po ogłoszeniu przepisów i sprawdzeniu przez księgową.`,
    operator: PARAMETRY,
  },
  brak_liczby: {
    komunikat: `${DOKUMENT} nie powstała: w zasadach płacowych tego roku brakuje wartości, której nie wolno zgadywać. Po uzupełnieniu przez nas lista policzy się sama.`,
    operator: PARAMETRY,
  },
  niesprawdzone: {
    komunikat: `${DOKUMENT} nie powstała: zasady płacowe tego roku czekają na sprawdzenie przez księgową kadrową. Do tego czasu nie pokazujemy kwot.`,
    operator: PARAMETRY,
  },
  potracenia_brak_liczby: {
    komunikat: `${DOKUMENT} nie powstała: pracownik ma potrącenia, a w zasadach potrąceń tego roku brakuje wartości, której nie wolno zgadywać. Po uzupełnieniu przez nas lista policzy się sama.`,
    operator: PARAMETRY,
  },
  potracenia_niesprawdzone: {
    komunikat: `${DOKUMENT} nie powstała: pracownik ma potrącenia, a zasady potrąceń czekają na sprawdzenie przez księgową kadrową. Do tego czasu nie liczymy listy z potrąceniami.`,
    operator: PARAMETRY,
  },
  nieprawidlowe_dane: {
    komunikat: `${DOKUMENT} nie powstała: kwota, wymiar etatu, okres albo data w danych jest niepoprawna. Kwoty podaje się w groszach jako liczby całkowite, okres jako rok i miesiąc, a datę jako istniejący dzień.`,
    operator: 'Błąd w danych wejściowych: sprawdź umowę w kartotece i wywołanie listy (kwoty całkowite w groszach, okres RRRR-MM, daty RRRR-MM-DD); to nie jest brak po stronie klienta.',
  },
  brak_oswiadczenia_o_kosztach: {
    komunikat: `${DOKUMENT} nie powstała: brakuje oświadczenia pracownika o kosztach uzyskania przychodu. Uzupełnij je w kartotece pracownika.`,
    operator: KARTOTEKA,
  },
  brak_informacji_podatkowej: {
    komunikat: `${DOKUMENT} nie powstała: brakuje informacji, czy pracownik złożył informację podatkową do zmniejszenia zaliczki. Uzupełnij ją w kartotece pracownika, także gdy nie złożył.`,
    operator: KARTOTEKA,
  },
  brak_ulgi_dla_mlodych: {
    komunikat: `${DOKUMENT} nie powstała: brakuje oświadczenia pracownika w sprawie ulgi dla młodych. Uzupełnij je w kartotece pracownika, także gdy ulga nie przysługuje.`,
    operator: KARTOTEKA,
  },
  brak_stopy_wypadkowej: {
    komunikat: `${DOKUMENT} nie powstała: nie podano stopy składki wypadkowej firmy. Wpisz ją przy tworzeniu listy według zawiadomienia z ZUS.`,
    operator: 'Stopa wynika z zawiadomienia ZUS dla płatnika; klient wpisuje ją w liście (kolumna stopa_wypadkowa_pb), operator jej nie zgaduje i nie wpisuje bez dokumentu (runbook: poproś klienta o zawiadomienie).',
  },
  ponizej_minimalnej: {
    komunikat: `${DOKUMENT} nie powstała: wynagrodzenie zasadnicze z umowy jest niższe od minimalnego wynagrodzenia za pracę dla tego wymiaru etatu. Popraw umowę w kartotece pracownika.`,
    operator: 'Płaca minimalna z rejestru lib/kadry/place/parametry; jeśli umowa jest poprawna, a rejestr błędny, PR z poprawką i podpisem księgowej.',
  },
  niepelny_miesiac: {
    komunikat: `${DOKUMENT} nie powstała: umowa pracownika nie obejmuje całego miesiąca (początek, koniec albo brak umowy w tym okresie). Wynagrodzenie za niepełny miesiąc wymaga potwierdzenia przez księgową kadrową.`,
    operator: KSIEGOWA,
  },
  przelom_roku: {
    komunikat: `${DOKUMENT} nie powstała: wypłata przypada w innym roku niż okres, za który jest wynagrodzenie. Zasady dla przełomu roku wymagają potwierdzenia przez księgową kadrową.`,
    operator: KSIEGOWA,
  },
  prog_przy_zmniejszeniu_zaliczki: {
    komunikat: `${DOKUMENT} nie powstała: podstawa zaliczki przekracza próg podatkowy, a pracownik ma złożoną informację podatkową. Rozliczenie kwoty zmniejszającej po przekroczeniu progu wymaga potwierdzenia przez księgową kadrową.`,
    operator: KSIEGOWA,
  },
  limit_ulgi_dla_mlodych: {
    komunikat: `${DOKUMENT} nie powstała: przychód przekroczyłby roczny limit ulgi dla młodych, a podział kwoty na część zwolnioną i opodatkowaną wymaga potwierdzenia przez księgową kadrową.`,
    operator: 'Limit limitUlgiDlaMlodych w lib/kadry/place/parametry; podział kwoty do potwierdzenia przez księgową, potem PR.',
  },
};

export function odmowa(powod: PowodOdmowyListy): { ok: false; odmowa: OdmowaListy } {
  return { ok: false, odmowa: { powod, ...TEKSTY[powod] } };
}
