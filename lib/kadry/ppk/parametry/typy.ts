import type { Sekcja } from '@/lib/ksiegowosc/parametry/typy';

export type { Liczba, Sekcja, Sprawdzenie } from '@/lib/ksiegowosc/parametry/typy';

/**
 * Parametry PPK (plan kadr, K12, inwariant I-4). Zasady jak w parametrach listy
 * płac: każda liczba ma źródło i datę odczytu, sekcja ma pole `sprawdzila`
 * (księgowa kadrowa), a `null` znaczy, że silnik nie liczy. Stopy w punktach
 * bazowych (1 pb = 0,01 %), dzień przelewu jako dzień miesiąca.
 */
export type KluczPpk =
  | 'wplataPodstawowaPracodawcy'
  | 'wplataPodstawowaPracownika'
  | 'wplataDodatkowaPracodawcyMax'
  | 'wplataDodatkowaPracownikaMax'
  | 'wplataObnizonaPracownikaMin'
  | 'progObnizeniaWPlacieMinimalnej'
  | 'terminPrzelewuDzien';

export interface ParametryPpk {
  rok: number;
  ppk: Sekcja<KluczPpk>;
}
