/**
 * Kiedy naprawdę ruszają przypomnienia o terminach, „rozliczenie za poprzedni miesiąc jest wyliczone” i poranny przebieg
 * pytań od biura (Z-164). `jobs-registry.test.ts` pilnuje, że zadania są w spisie, ale przepuściłby przypomnienia raz
 * w miesiącu. Dni i godziny liczy tu ten sam `cron-parser`, z którego korzysta pg-boss, a nie porównanie napisów.
 */
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CRON_JOBS } from '@/lib/jobs/queues';

type Parser = { CronExpressionParser: { parse(cron: string, o: { currentDate: Date; tz: string }): { next(): { toDate(): Date } } } };
/** Paczka pg-boss: strona sama jej nie instaluje, więc szukamy jej tam, gdzie szuka jej pg-boss. */
const { CronExpressionParser } = createRequire(realpathSync(join(process.cwd(), 'node_modules/pg-boss/package.json')))('cron-parser') as Parser;

const czas = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Warsaw', dateStyle: 'short', timeStyle: 'short' });

/** Wszystkie starty zadania od `od` do `doChwili` jako „RRRR-MM-DD GG:MM” w Polsce. */
function starty(kolejka: string, od: string, doChwili: string): string[] {
  const wpisy = CRON_JOBS.filter((c) => c.queue === kolejka);
  expect(wpisy).toHaveLength(1);
  // Bez strefy pg-boss liczy w UTC.
  const harmonogram = CronExpressionParser.parse(wpisy[0]!.cron, { currentDate: new Date(od), tz: wpisy[0]!.tz ?? 'UTC' });
  const wynik: string[] = [];
  for (let start = harmonogram.next().toDate(); start < new Date(doChwili); start = harmonogram.next().toDate()) wynik.push(czas.format(start));
  return wynik;
}

/** Każdy dzień 2027 roku, RRRR-MM-DD. W tym roku zegar zmienia się 28 marca i 31 października. */
const DNI_2027 = Array.from({ length: 365 }, (_, i) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10));
const rok2027 = (kolejka: string) => starty(kolejka, '2026-12-31T23:00:00Z', '2027-12-31T23:00:00Z');

describe('dni i godziny przebiegów w Polsce, cały 2027 rok', () => {
  it('przypomnienia o terminach: codziennie o 8:00, także po zmianie czasu', () => {
    expect(rok2027('cron.ksiegowosc-terminy')).toEqual(DNI_2027.map((d) => `${d} 08:00`));
  });

  it('rozliczenie za poprzedni miesiąc: 1., 2. i 3. dnia każdego miesiąca o 7:00', () => {
    expect(rok2027('cron.ksiegowosc-miesiac')).toEqual(DNI_2027.filter((d) => ['01', '02', '03'].includes(d.slice(8))).map((d) => `${d} 07:00`));
  });

  // `cron.flo-tick` woła `runFloTick`, a on na końcu `powiadomRanoOPytaniach` (`flo-pytania-rano.test.ts`).
  it('poranny przebieg pytań od biura: codziennie o 7:30', () => {
    expect(rok2027('cron.flo-tick')).toEqual(DNI_2027.map((d) => `${d} 07:30`));
  });
});
