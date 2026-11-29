import type { OdmowaPpk, PowodOdmowyPpk } from './typy';

/**
 * Odmowy PPK (I-9): każda ma nazwę dokumentu i wyjście dla klienta oraz
 * ścieżkę operatora. Bez liczb i bez porad (D8, I-15).
 */
const DOKUMENT = 'Wpłaty PPK';
const PARAMETRY = 'Parametry PPK: plik roku w lib/kadry/ppk/parametry (PR z danymi i podpisem księgowej kadrowej w polu sprawdzila).';
const KARTOTEKA = 'Dane uzupełnia klient w kartotece pracownika (tabela kadry_ppk_deklaracje); operator nie wpisuje decyzji za klienta, powód widać w lib/kadry/ppk/odmowy.ts.';
const KSIEGOWA = 'Do rozstrzygnięcia przez księgową kadrową (plan kadr, sekcja jedenasta); po decyzji PR z regułą w lib/kadry/ppk.';

const TEKSTY: Readonly<Record<PowodOdmowyPpk, { komunikat: string; operator: string }>> = {
  kadry_wylaczone: {
    komunikat: `${DOKUMENT} nie zostały policzone: moduł kadr i płac jest jeszcze niedostępny dla tej firmy. Włączamy go po sprawdzeniu zasad przez księgową kadrową.`,
    operator: 'Wyłącznik kadryEnabled w global_feature_flags (lib/kadry/wylacznik.ts); włącza Bartosz po warunkach z sekcji siódmej planu kadr.',
  },
  brak_roku: {
    komunikat: `${DOKUMENT} nie zostały policzone: nie mamy jeszcze zasad PPK dla roku, którego dotyczy wypłata. Uzupełnimy je po sprawdzeniu przez księgową.`,
    operator: PARAMETRY,
  },
  brak_liczby: {
    komunikat: `${DOKUMENT} nie zostały policzone: w zasadach PPK tego roku brakuje wartości, której nie wolno zgadywać. Po uzupełnieniu przez nas lista policzy się sama.`,
    operator: PARAMETRY,
  },
  niesprawdzone: {
    komunikat: `${DOKUMENT} nie zostały policzone: zasady PPK czekają na sprawdzenie przez księgową kadrową. Do tego czasu nie pokazujemy kwot.`,
    operator: PARAMETRY,
  },
  brak_deklaracji: {
    komunikat: `${DOKUMENT} nie zostały policzone: dla pracownika nie zapisano decyzji o PPK. Uzupełnij w kartotece pracownika, czy jest zapisany, zrezygnował albo nie jest objęty programem.`,
    operator: KARTOTEKA,
  },
  brak_daty_przystapienia: {
    komunikat: `${DOKUMENT} nie zostały policzone: brakuje daty, od której naliczamy wpłaty PPK pracownika. Uzupełnij ją w kartotece pracownika.`,
    operator: KARTOTEKA,
  },
  brak_daty_rezygnacji: {
    komunikat: `${DOKUMENT} nie zostały policzone: pracownik ma status rezygnacji z PPK bez daty jej złożenia. Uzupełnij datę z deklaracji rezygnacji w kartotece pracownika.`,
    operator: KARTOTEKA,
  },
  nieprawidlowe_dane_ppk: {
    komunikat: `${DOKUMENT} nie zostały policzone: data albo kwota w danych PPK jest niepoprawna. Daty podaje się jako istniejący dzień, a kwoty w groszach jako liczby całkowite.`,
    operator: 'Błąd w danych wejściowych: sprawdź deklarację PPK w kartotece i wywołanie listy; to nie jest brak po stronie klienta.',
  },
  stawka_poza_zakresem: {
    komunikat: `${DOKUMENT} nie zostały policzone: stopa wpłaty dodatkowej albo obniżonej jest poza zakresem dozwolonym przepisami. Popraw deklarację PPK pracownika w kartotece.`,
    operator: 'Granice stóp z rejestru lib/kadry/ppk/parametry; jeśli deklaracja jest poprawna, a rejestr błędny, PR z poprawką i podpisem księgowej.',
  },
  obnizona_ponad_prog: {
    komunikat: `${DOKUMENT} nie zostały policzone: pracownik ma obniżoną wpłatę, a jego wynagrodzenie w tym okresie przekracza próg, do którego obniżenie przysługuje. Usuń obniżenie w kartotece albo skonsultuj się z księgową kadrową.`,
    operator: KSIEGOWA,
  },
  ppk_z_potraceniami: {
    komunikat: `${DOKUMENT} nie zostały policzone: pracownik ma na liście potrącenia, a kolejność wpłaty PPK i potrąceń wymaga potwierdzenia przez księgową kadrową. Do tego czasu nie liczymy takiej listy.`,
    operator: KSIEGOWA,
  },
  ppk_z_ulga_dla_mlodych: {
    komunikat: `${DOKUMENT} nie zostały policzone: pracownik korzysta z ulgi dla młodych, a podatkowe traktowanie wpłaty pracodawcy w takim przypadku wymaga potwierdzenia przez księgową kadrową.`,
    operator: KSIEGOWA,
  },
  ppk_ponad_wyplate: {
    komunikat: `${DOKUMENT} nie zostały policzone: wpłata pracownika na PPK przekroczyłaby kwotę do wypłaty. Sprawdź dane listy i deklarację PPK w kartotece pracownika.`,
    operator: KARTOTEKA,
  },
};

export function odmowaPpk(powod: PowodOdmowyPpk): { ok: false; odmowa: OdmowaPpk } {
  return { ok: false, odmowa: { powod, ...TEKSTY[powod] } };
}
