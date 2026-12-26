import { z } from 'zod';

import { shiftMonth } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';

/** Ekran „Dane demo”: nazwa biura (Z-040, ten sam schemat w formularzu i w akcji) i reset danych (Z-055). */

/** Biuro, które zakłada skrypt i przywraca reset. Inne biuro ze znacznikiem demo resetu nie ma. */
export const BIURO_DEMO_ID = '0de00000-0000-4000-8000-000000000001';

/** Zakres, w którym firmy demo mają profil i składki; z rdzeniem resetu (`lib/demo/biuro/dokumenty.ts`) porównuje go test. */
const PIERWSZY_MIESIAC_DEMO = '2026-04';
const OSTATNI_MIESIAC_DEMO = '2027-03';

/** Miesiące, na które można przywrócić dane demo: zakończone według Europe/Warsaw, od najnowszego. Pierwszy jest domyślny na ekranie i w skrypcie. */
export function miesiaceDemo(teraz: Date = new Date()): string[] {
  const zakonczony = shiftMonth(todayInWarsaw(teraz).slice(0, 7), -1);
  const miesiace: string[] = [];
  let miesiac = zakonczony < OSTATNI_MIESIAC_DEMO ? zakonczony : OSTATNI_MIESIAC_DEMO;
  for (; miesiac >= PIERWSZY_MIESIAC_DEMO; miesiac = shiftMonth(miesiac, -1)) miesiace.push(miesiac);
  return miesiace;
}

const MIN = 2;
const MAX = 60;

/** Znaki sterujące i niewidoczne sterowanie tekstem (np. odwrócenie kierunku pisma). */
const STERUJACE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export const daneDemoSchema = z.object({
  nazwa: z.string('Wpisz nazwę biura.').superRefine((wpisana, ctx) => {
    const blad = (message: string) => ctx.addIssue({ code: 'custom', message });
    const nazwa = wpisana.trim();
    const dlugosc = [...nazwa].length;
    if (dlugosc === 0) blad('Wpisz nazwę biura.');
    else if (STERUJACE.test(nazwa)) blad('Nazwa zawiera niedozwolone znaki. Wpisz ją ręcznie w jednym wierszu.');
    else if (dlugosc < MIN || dlugosc > MAX) blad(`Nazwa musi mieć od ${MIN} do ${MAX} znaków.`);
    // Baza wymaga litery albo cyfry (`biura_nazwa_check`, 00243).
    else if (!/[\p{L}\p{N}]/u.test(nazwa)) blad('Nazwa musi zawierać literę albo cyfrę.');
  }).transform((nazwa) => nazwa.trim()),
});

export const EKRAN_NIEDOSTEPNY = 'Ekran „Dane demo” jest niedostępny. Odśwież stronę.';
