import type { Odmowa, PowodOdmowy } from './typy';

/**
 * Odmowy rachunku (I-9): każda ma nazwę dokumentu i wyjście dla klienta oraz
 * ścieżkę operatora. Bez liczb i bez porad (D8, I-15): komunikat mówi, czego
 * brakuje i co uzupełnić, nie co wybrać ani czy zapłacić.
 */
const DOKUMENT = 'Rachunek do umowy zlecenia lub o dzieło';
const PARAMETRY = 'Parametry płacowe: plik roku w lib/kadry/parametry (PR z danymi i podpisem księgowej kadrowej w polu sprawdzila).';
const PROFIL = 'Dane uzupełnia klient w karcie osoby (plan kadr, kroki kartoteki i rachunku); operator widzi powód w lib/kadry/rachunek/odmowy.ts i nie wpisuje danych za klienta.';

const TEKSTY: Readonly<Record<PowodOdmowy, { komunikat: string; operator: string }>> = {
  kadry_wylaczone: {
    komunikat: `${DOKUMENT} jest jeszcze niedostępny dla tej firmy. Moduł kadr i płac włączamy po sprawdzeniu zasad przez księgową kadrową.`,
    operator: 'Wyłącznik kadryEnabled w global_feature_flags (lib/kadry/wylacznik.ts); włącza Bartosz po warunkach z sekcji siódmej planu kadr.',
  },
  brak_roku: {
    komunikat: `${DOKUMENT} nie powstał: nie mamy jeszcze zasad płacowych dla roku, do którego należy ta wypłata. Uzupełnimy je po ogłoszeniu przepisów i sprawdzeniu przez księgową.`,
    operator: PARAMETRY,
  },
  brak_liczby: {
    komunikat: `${DOKUMENT} nie powstał: w zasadach płacowych tego roku brakuje wartości, której nie wolno zgadywać. Po uzupełnieniu przez nas rachunek policzy się sam.`,
    operator: PARAMETRY,
  },
  niesprawdzone: {
    komunikat: `${DOKUMENT} nie powstał: zasady płacowe tego roku czekają na sprawdzenie przez księgową kadrową. Do tego czasu nie pokazujemy kwot.`,
    operator: PARAMETRY,
  },
  nieprawidlowe_dane: {
    komunikat: `${DOKUMENT} nie powstał: kwota albo data w danych jest niepoprawna. Kwotę podaje się w groszach jako liczbę całkowitą większą od zera, a datę jako istniejący dzień.`,
    operator: 'Błąd w danych wejściowych: sprawdź wywołanie rachunku (kwoty całkowite w groszach, daty RRRR-MM-DD); to nie jest brak po stronie klienta.',
  },
  brak_tytulu: {
    komunikat: `${DOKUMENT} nie powstał: brakuje oświadczenia zleceniobiorcy o tytule ubezpieczenia. Uzupełnij je w karcie osoby, a rachunek policzy się od razu.`,
    operator: PROFIL,
  },
  brak_podstawy_innego_tytulu: {
    komunikat: `${DOKUMENT} nie powstał: zleceniobiorca ma inny tytuł ubezpieczenia, ale nie podano podstawy składek z tego tytułu. Uzupełnij ją w karcie osoby na podstawie oświadczenia.`,
    operator: PROFIL,
  },
  brak_decyzji_chorobowe: {
    komunikat: `${DOKUMENT} nie powstał: brakuje decyzji zleceniobiorcy, czy przystępuje do dobrowolnego ubezpieczenia chorobowego. Uzupełnij ją w karcie osoby.`,
    operator: PROFIL,
  },
  brak_ulgi_dla_mlodych: {
    komunikat: `${DOKUMENT} nie powstał: brakuje oświadczenia zleceniobiorcy w sprawie ulgi dla młodych. Uzupełnij je w karcie osoby, także gdy ulga nie przysługuje.`,
    operator: PROFIL,
  },
  brak_rodzaju_kosztow: {
    komunikat: `${DOKUMENT} nie powstał: brakuje rodzaju kosztów uzyskania przychodu z umowy. Wskaż, czy to koszty zwykłe, czy autorskie.`,
    operator: PROFIL,
  },
  brak_informacji_o_pracodawcy: {
    komunikat: `${DOKUMENT} nie powstał: nie wiemy, czy umowa jest zawarta z własnym pracodawcą zleceniobiorcy. Uzupełnij tę informację w karcie umowy.`,
    operator: PROFIL,
  },
  wlasny_pracodawca: {
    komunikat: `${DOKUMENT} nie powstał: umowa z własnym pracodawcą może zmieniać kwalifikację składek i podatku, więc nie podajemy kwoty bez potwierdzenia przez księgową kadrową.`,
    operator: 'Kwalifikacja do potwierdzenia przez księgową kadrową (plan kadr, złoty przypadek siódmy); po decyzji PR z regułą w lib/kadry/rachunek.',
  },
  przychod_do_progu: {
    komunikat: `${DOKUMENT} nie powstał: przy tak niskiej kwocie podatek może być liczony w uproszczonej formie, której ten rachunek nie obejmuje. Kwotę potwierdź z księgową.`,
    operator: 'Próg progPrzychoduZryczaltowanego w lib/kadry/parametry; obsługa zryczałtowanego podatku to osobny krok po decyzji księgowej.',
  },
  limit_kosztow_autorskich: {
    komunikat: `${DOKUMENT} nie powstał: koszty autorskie przekroczyłyby roczny limit, a zasady dla nadwyżki wymagają potwierdzenia przez księgową kadrową.`,
    operator: 'Limit limitKosztowAutorskich w lib/kadry/parametry; zasada dla nadwyżki do potwierdzenia przez księgową, potem PR.',
  },
  limit_ulgi_dla_mlodych: {
    komunikat: `${DOKUMENT} nie powstał: przychód przekroczyłby roczny limit ulgi dla młodych, a podział kwoty na część zwolnioną i opodatkowaną wymaga potwierdzenia przez księgową kadrową.`,
    operator: 'Limit limitUlgiDlaMlodych w lib/kadry/parametry; podział kwoty do potwierdzenia przez księgową, potem PR.',
  },
};

export function odmowa(powod: PowodOdmowy): { ok: false; odmowa: Odmowa } {
  return { ok: false, odmowa: { powod, ...TEKSTY[powod] } };
}
