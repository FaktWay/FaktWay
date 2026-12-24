/**
 * Słowa i stany zakupu powyżej 10 000 zł (Z-106). Bez zależności serwerowych, bo czytają je też karta
 * przy koszcie i (w następnym PR) ekran eksportu. Które koszty czekają, liczy `srodek-trwaly-dane.ts`.
 */

import { formatIsoDatePl } from '@/lib/format/iso-date';

export const DECYZJE = ['zwykly_koszt', 'srodek_trwaly'] as const;
export type Decyzja = (typeof DECYZJE)[number];
export type StanZakupu = 'czeka' | Decyzja;

/** Początek powodu: po nim zadanie i historia eksportu rozpoznają odmowę (następny PR). */
export const ODMOWA_SRODKA_TRWALEGO = 'Zakup powyżej 10 000 zł: ';

/** Powód braku (bez trybu rozkazującego, NZ-TRESC-04). */
export function powodSrodkaTrwalego(k: { data: string; dokument: string }, zBiurem: boolean): string {
  return (
    `${ODMOWA_SRODKA_TRWALEGO}koszt ${k.dokument} z ${formatIsoDatePl(k.data)} czeka na decyzję, czy to środek trwały, więc kwot za ten okres teraz nie liczymy. ` +
    'Zwykły koszt wejdzie do KPiR w całości. Środka trwałego nie będzie w kosztach: odpisów FaktWay nie liczy, dodaje się je wpisem ręcznym w KPiR. ' +
    (zBiurem ? 'Decyduje biuro rachunkowe.' : 'Decyduje właściciel albo administrator firmy, przy tym koszcie na stronie faktway.pl.')
  );
}

/** `moze`: kto decyduje, mówi baza (00268), ta sama reguła co przy zapisie. */
export interface DecyzjaPrzyKoszcie {
  stan: StanZakupu;
  /** Kwota brutto z ekranu: baza odmawia, gdy koszt ma już inną. */
  brutto: number;
  maBiuro: boolean;
  moze: boolean;
}
