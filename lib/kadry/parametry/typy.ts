import type { Sekcja } from '@/lib/ksiegowosc/parametry/typy';

export type { Liczba, Sekcja, Sprawdzenie } from '@/lib/ksiegowosc/parametry/typy';

/**
 * Parametry płacowe roku dla rachunku do umowy zlecenia i o dzieło
 * (plan `docs/koordynacja/PLAN-KADRY-I-PLACE.md`, inwariant I-4, krok K3).
 *
 * Zasady jak w parametrach księgowości: każda LICZBA ma źródło i datę odczytu,
 * każda SEKCJA ma pole `sprawdzila` (księgowa kadrowa). Dopóki jest `null`,
 * silnik nie liczy kwot dla klienta. Jednostki: kwoty w groszach, stopy
 * w punktach bazowych (1 pb = 0,01 %).
 */

export type KluczPlacy = 'minimalneWynagrodzenie' | 'stawkaGodzinowaMinimalna';

export type KluczSkladek =
  | 'emerytalnaPracownik'
  | 'rentowaPracownik'
  | 'chorobowaPracownik'
  | 'zdrowotna'
  | 'limitPodstawyRocznej';

export type KluczPodatku =
  | 'stawkaDoProgu'
  | 'stawkaPonadProg'
  | 'prog'
  | 'kosztyZwykle'
  | 'kosztyAutorskie'
  | 'limitKosztowAutorskich'
  | 'progPrzychoduZryczaltowanego'
  | 'limitUlgiDlaMlodych';

export interface ParametryKadr {
  rok: number;
  placa: Sekcja<KluczPlacy>;
  skladki: Sekcja<KluczSkladek>;
  podatek: Sekcja<KluczPodatku>;
}

export type NazwaSekcjiKadr = Exclude<keyof ParametryKadr, 'rok'>;
