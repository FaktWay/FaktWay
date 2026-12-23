import { z } from 'zod';

/** Nazwa biura z ekranu „Dane demo” (Z-040); ten sam schemat w formularzu i w akcji. */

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
