import type { Sekcja } from '@/lib/ksiegowosc/parametry/typy';

export type { Liczba, Sekcja, Sprawdzenie } from '@/lib/ksiegowosc/parametry/typy';

/**
 * Parametry listy płac dla umowy o pracę (plan kadr, K10, inwariant I-4).
 * Zasady jak w parametrach K3: każda liczba ma źródło i datę odczytu, każda
 * sekcja ma pole `sprawdzila` (księgowa kadrowa); `null` = silnik nie liczy.
 * Kwoty w groszach, stopy i limity w punktach bazowych (1 pb = 0,01 %).
 */
export type KluczPlacyListy = 'minimalneWynagrodzenie';

export type KluczSkladekListy =
  | 'emerytalnaPracownik'
  | 'rentowaPracownik'
  | 'chorobowaPracownik'
  | 'zdrowotna'
  | 'limitPodstawyRocznej'
  | 'emerytalnaPracodawca'
  | 'rentowaPracodawca'
  | 'funduszPracy'
  | 'fgsp';

export type KluczPodatkuListy =
  | 'stawkaDoProgu'
  | 'stawkaPonadProg'
  | 'prog'
  | 'kosztyPracowniczeZwykle'
  | 'kosztyPracowniczePodwyzszone'
  | 'kwotaZmniejszajacaMiesieczna'
  | 'limitUlgiDlaMlodych';

export type KluczPotracen = 'limitAlimenty' | 'limitInne' | 'limitKary' | 'kwotaWolna';

export interface ParametryPlac {
  rok: number;
  placa: Sekcja<KluczPlacyListy>;
  skladki: Sekcja<KluczSkladekListy>;
  podatek: Sekcja<KluczPodatkuListy>;
  /** Sekcja liczona tylko wtedy, gdy lista ma potrącenia. */
  potracenia: Sekcja<KluczPotracen>;
}

export type NazwaSekcjiPlac = Exclude<keyof ParametryPlac, 'rok'>;
