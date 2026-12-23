import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CHRONIONE, powodKontroli } from '@/scripts/ci/automat-scalania.mjs';
import { czytajManifest, ocenRegule, SCIEZKA_MANIFESTU } from '@/scripts/ci/wpis-ksiegowej.mjs';

/**
 * Kto porównuje `commit` i `sha256` z manifestu reguł: `ocenRegule`, funkcja
 * kontroli „Wpis księgowej AI”. Test bierze prawdziwe wpisy manifestu, a pliki
 * reguł zmyśla (rejestr jest prywatny), więc sprawdza porównanie, nie treść.
 */
interface Wpis {
  regula: string;
  wersja: number;
  commit: string;
  sha256: string;
}

const odczyt = czytajManifest(readFileSync(join(__dirname, '..', '..', SCIEZKA_MANIFESTU), 'utf8')) as {
  manifest: { pliki: Record<string, Wpis[]> } | null;
  bledy: string[];
};
const wpisy = Object.entries(odczyt.manifest?.pliki ?? {}).flatMap(([plik, lista]) =>
  lista.map((wpis) => ({ nazwa: `${wpis.regula}-v${wpis.wersja} przy ${plik}`, wpis })),
);

const skrot = (bajty: Buffer) => createHash('sha256').update(bajty).digest('hex');

/** Zmyślony plik reguły o numerze i wersji z wpisu. */
const plikReguly = (wpis: Wpis, zmiany: Record<string, unknown> = {}) =>
  Buffer.from(
    JSON.stringify({
      numer: wpis.regula,
      wersja: wpis.wersja,
      status: 'zatwierdzona',
      klucz_1: { decyzja: 'zgoda', sesja: 'sesja-a' },
      klucz_2: { decyzja: 'zgoda', sesja: 'sesja-b' },
      zastapiona_przez: null,
      ...zmiany,
    }),
  );

const ocen = (wpis: Wpis, bajty: Buffer, osiagalny = true) => ocenRegule(wpis, { osiagalny, bajty, naMain: bajty });

describe('wpisy manifestu reguł w kontroli „Wpis księgowej AI”', () => {
  it('manifest jest poprawny i ma wpisy', () => {
    expect(odczyt.bledy).toEqual([]);
    expect(wpisy.length).toBeGreaterThan(0);
  });

  it.each(wpisy)('$nazwa: przechodzi tylko plik o skrócie z wpisu', ({ wpis }) => {
    const bajty = plikReguly(wpis);
    expect(ocen({ ...wpis, sha256: skrot(bajty) }, bajty).ok).toBe(true);
    // Skrót z prawdziwego manifestu nie pasuje do zmyślonego pliku.
    const inny = ocen(wpis, bajty);
    expect(inny.ok).toBe(false);
    expect(inny.wiersz).toContain('skrót niezgodny z manifestem');
  });

  it.each(wpisy)('$nazwa: odmowa przy commicie spoza main, innym statusie i jednej sesji w obu kluczach', ({ wpis }) => {
    const zmiany = (z: Record<string, unknown>, osiagalny = true) => {
      const bajty = plikReguly(wpis, z);
      return ocen({ ...wpis, sha256: skrot(bajty) }, bajty, osiagalny);
    };
    const odmowy: [{ ok: boolean; wiersz: string }, string][] = [
      [zmiany({}, false), 'commit nieosiągalny z main'],
      [zmiany({ status: 'w-trakcie' }), 'status: w-trakcie'],
      [zmiany({ klucz_2: { decyzja: 'zgoda', sesja: ' SESJA-A ' } }), 'oba klucze to ta sama sesja'],
    ];
    for (const [wynik, powod] of odmowy) {
      expect(wynik.ok, powod).toBe(false);
      expect(wynik.wiersz).toContain(powod);
    }
  });
});

/**
 * Listę wymaganych kontroli trzyma ruleset `main` na GitHubie, nie repo. Automat
 * scalania zatrzymuje jednak PR przy tej kontroli niezależnie od tamtej listy
 * (tu pusta): gdy jest czerwona, w toku albo przyszła z innego workflowu.
 */
describe('automat scalania a kontrola „Wpis księgowej AI”', () => {
  const NAZWA = 'Wpis księgowej AI';
  const przebieg = (zmiany = {}) => ({ id: 1, name: NAZWA, status: 'completed', conclusion: 'success', started_at: '2026-12-23T10:00:00Z', check_suite: { id: 7 }, ...zmiany });
  const run = (path: string) => [{ check_suite_id: 7, event: 'pull_request_target', path }];
  const powod = (zmiany = {}, path: string = CHRONIONE[NAZWA]) => powodKontroli([przebieg(zmiany)], [], [], run(path));

  it('zielona z właściwego workflowu nie blokuje', () => {
    expect(powod()).toBeNull();
  });

  it('czerwona, w toku i podrobiona zatrzymują scalanie', () => {
    expect(powod({ conclusion: 'failure' })).toBe(`kontrola nie jest zielona: ${NAZWA} (failure)`);
    expect(powod({ status: 'in_progress', conclusion: null })).toBe(`kontrola w toku: ${NAZWA}`);
    expect(powod({}, '.github/workflows/inny.yml')).toContain(`kontrola ${NAZWA} spoza ${CHRONIONE[NAZWA]}`);
  });

  it('gdy ruleset jej wymaga, jej brak też zatrzymuje', () => {
    expect(powodKontroli([], [], [NAZWA])).toBe(`brak wymaganej kontroli: ${NAZWA}`);
  });
});
