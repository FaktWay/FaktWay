/**
 * Słowa i stany zakupu powyżej 10 000 zł (Z-106). Bez zależności serwerowych, bo czytają je też karta
 * przy koszcie i ekran eksportu. Które koszty czekają, liczy `srodek-trwaly-dane.ts`.
 */

import { formatIsoDatePl } from '@/lib/format/iso-date';

export const DECYZJE = ['zwykly_koszt', 'srodek_trwaly'] as const;
export type Decyzja = (typeof DECYZJE)[number];
export type StanZakupu = 'czeka' | Decyzja;

/** Początek powodu: po nim zadanie i historia eksportu rozpoznają odmowę. */
export const ODMOWA_SRODKA_TRWALEGO = 'Zakup powyżej 10 000 zł: ';

/** Art. 22d ust. 1 ustawy o PIT: do 10 000 zł włącznie wydatek może być od razu kosztem. */
export const PROG_GR = 1_000_000;

/** Sam zakup czeka tylko powyżej progu, więc czekający koszt do 10 000 zł brutto to korekta. */
export const korektaCeny = (bruttoGr: number | null): boolean => (bruttoGr ?? Infinity) <= PROG_GR;

/** Powód braku (bez trybu rozkazującego, NZ-TRESC-04). */
export function powodSrodkaTrwalego(k: { data: string; dokument: string; korekta?: boolean }, zBiurem: boolean): string {
  const dokument = `${k.dokument} z ${formatIsoDatePl(k.data)}`;
  return (
    ODMOWA_SRODKA_TRWALEGO +
    (k.korekta
      ? `korekta ${dokument} może dotyczyć zakupu od tego samego sprzedawcy, który czeka na decyzję albo jest środkiem trwałym, więc kwot za ten okres teraz nie liczymy. ` +
        'Korekta zwykłego kosztu wejdzie do KPiR w całości, a korekty środka trwałego nie będzie w kosztach. '
      : `koszt ${dokument} czeka na decyzję, czy to środek trwały, więc kwot za ten okres teraz nie liczymy. ` +
        'Zwykły koszt wejdzie do KPiR w całości. Środka trwałego nie będzie w kosztach: odpisów FaktWay nie liczy, dodaje się je wpisem ręcznym w KPiR. ') +
    (zBiurem ? 'Decyduje biuro rachunkowe.' : 'Decyduje właściciel albo administrator firmy, przy tym koszcie na stronie faktway.pl.')
  );
}

/** `moze`: kto decyduje, mówi baza (00268), ta sama reguła co przy zapisie. */
export interface DecyzjaPrzyKoszcie {
  stan: StanZakupu;
  /** Korekta ceny innego zakupu, a nie sam zakup powyżej progu. */
  korekta: boolean;
  /** Kwota brutto z ekranu: baza odmawia, gdy koszt ma już inną. */
  brutto: number;
  maBiuro: boolean;
  moze: boolean;
}
