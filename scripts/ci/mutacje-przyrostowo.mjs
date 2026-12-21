#!/usr/bin/env node
// „Mutacje (pliki pieniędzy)” (B5 etapu 0, docs/budowa/etap-0.md): Stryker
// przyrostowo na PR, który zmienia plik pieniędzy (lista `mutate` ze
// stryker.config.json z GAŁĘZI BAZOWEJ), z zapadką: wynik mutacji takiego pliku
// nie spada poniżej wpisu w scripts/ci/mutacje-zapadka.json z gałęzi bazowej.
// Wynik liczymy jak tabela Strykera: (zabite + przekroczenie czasu) /
// (zabite + przekroczenie czasu + przeżyte + bez pokrycia), w procentach,
// zaokrąglone do 0,01. Podniesienie zapadki po lepszych testach to zmiana
// scripts/ci/** (maszyneria filtra), więc idzie PR z gałęzi ustawienia/*.
//
//   pliki <plik-konfiguracji-z-bazy> <ref-bazy>   zmienione pliki pieniędzy (przecinki) do GITHUB_OUTPUT
//   ocen <mutation.json> <zapadka-z-bazy.json> <pliki>   kod 1 przy spadku albo braku wyniku
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { pasujeDoWzorca } from '../filtr/mapa.mjs';
import { MASZYNERIA } from '../filtr/straz.mjs';

const ZALICZONE = new Set(['Killed', 'Timeout']);
const LICZONE = new Set(['Killed', 'Timeout', 'Survived', 'NoCoverage']);

/** Wynik mutacji w procentach (dwa miejsca) albo null, gdy nie ma liczonych mutantów. */
export function wynikPliku(mutanty) {
  const liczone = mutanty.filter((m) => LICZONE.has(m.status));
  if (liczone.length === 0) return null;
  return Math.round((liczone.filter((m) => ZALICZONE.has(m.status)).length / liczone.length) * 10000) / 100;
}

/**
 * `zmiany`: [{ status: 'A'|'M'|'D'|'R'|…, plik, zrodlo? }] z `git diff --name-status`.
 * Plik z listy usunięty albo przeniesiony wypadłby spod bramki po cichu: błąd.
 */
export function plikiPieniedzy(zmiany, mutate) {
  const lista = new Set(mutate);
  const pliki = [];
  const bledy = [];
  for (const z of zmiany) {
    const zrodlo = z.status.startsWith('R') ? z.zrodlo : z.status === 'D' ? z.plik : null;
    if (zrodlo && lista.has(zrodlo)) {
      bledy.push(`${zrodlo}: plik pieniędzy usunięty albo przeniesiony; przenieś też wpis w stryker.config.json i w zapadce (PR z gałęzi ustawienia/*)`);
    } else if (z.status !== 'D' && lista.has(z.plik)) {
      pliki.push(z.plik);
    }
  }
  return { pliki, bledy };
}

// Komentarz wyłączający mutanty albo kod, który wykrywa aktywny mutant (i np.
// zabija każdy), zrobiłby z bramki atrapę. Dotyczy każdej dodanej linii w PR
// poza maszynerią filtra (ta bramka sama ma te słowa; jej zmianę zatwierdza
// właściciel w „Filtr: straż”).
const STEROWANIE = /Stryker\s+disable|__stryker__|STRYKER_ACTIVE_MUTANT/i;

/** Pliki z dodaną linią sterującą Strykerem, z unified diff całego PR. */
export function sterowanieStrykerem(diff) {
  const bledy = [];
  let plik = null;
  let wHunku = false;
  for (const linia of String(diff).split('\n')) {
    // Nagłówek pliku tylko między „diff --git” a pierwszym „@@” (w hunku „+++” to treść).
    if (linia.startsWith('diff --git ')) {
      wHunku = false;
      plik = null;
    } else if (linia.startsWith('@@')) wHunku = true;
    else if (!wHunku && linia.startsWith('+++ ')) plik = linia.replace(/^\+\+\+ (?:b\/)?/, '');
    else if (wHunku && linia.startsWith('+') && STEROWANIE.test(linia) && !MASZYNERIA.some((w) => pasujeDoWzorca(w, plik ?? ''))) bledy.push(`${plik}: dodana linia steruje Strykerem (wyłączenie mutantów albo wykrycie aktywnego mutanta)`);
  }
  return [...new Set(bledy)];
}

export function ocen(raport, zapadka, pliki) {
  const bledy = [];
  const wiersze = [];
  for (const plik of pliki) {
    const prog = zapadka?.pliki?.[plik];
    const wynik = wynikPliku(raport?.files?.[plik]?.mutants ?? []);
    if (typeof prog !== 'number') bledy.push(`${plik}: brak wpisu w zapadce (scripts/ci/mutacje-zapadka.json na main)`);
    else if (wynik === null) bledy.push(`${plik}: Stryker nie dał wyniku (brak mutantów w raporcie)`);
    else if (wynik < prog) bledy.push(`${plik}: wynik mutacji spada: ${prog} → ${wynik}`);
    const wyzej = typeof prog === 'number' && wynik !== null && wynik > prog ? ` (wyżej o ${Math.round((wynik - prog) * 100) / 100}: podnieś zapadkę w osobnym PR z gałęzi ustawienia/*)` : '';
    wiersze.push(`${plik}: zapadka ${prog ?? 'brak'}, teraz ${wynik ?? 'brak'}${wyzej}`);
  }
  return { ok: bledy.length === 0, bledy, wiersze };
}

function wyjscie(nazwa, wartosc) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${nazwa}=${wartosc}\n`);
}

function main() {
  const [tryb, ...arg] = process.argv.slice(2);
  if (tryb === 'pliki') {
    const [konfiguracja, baza] = arg;
    const mutate = JSON.parse(readFileSync(konfiguracja, 'utf8')).mutate ?? [];
    const zmiany = execFileSync('git', ['diff', '--name-status', '-M', `${baza}...HEAD`], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [status, a, b] = l.split('\t');
        return status.startsWith('R') || status.startsWith('C') ? { status, zrodlo: a, plik: b } : { status, plik: a };
      });
    const { pliki, bledy } = plikiPieniedzy(zmiany, mutate);
    bledy.push(...sterowanieStrykerem(execFileSync('git', ['diff', '-M', `${baza}...HEAD`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })));
    if (bledy.length) {
      console.log(['Mutacje: PR ZATRZYMANY.', ...bledy.map((b) => `- ${b}`)].join('\n'));
      process.exitCode = 1;
      return;
    }
    console.log(pliki.length ? `Pliki pieniędzy w PR: ${pliki.join(', ')}` : 'PR nie zmienia plików pieniędzy: mutacje nie dotyczą.');
    wyjscie('pliki', pliki.join(','));
    return;
  }
  if (tryb === 'ocen') {
    const [raport, zapadka, pliki] = arg;
    const wynik = ocen(JSON.parse(readFileSync(raport, 'utf8')), JSON.parse(readFileSync(zapadka, 'utf8')), pliki.split(',').filter(Boolean));
    const tekst = [
      wynik.ok ? 'Mutacje: wynik nie spadł.' : 'Mutacje: PR ZATRZYMANY.',
      ...wynik.bledy.map((b) => `- ${b}`),
      ...(wynik.ok
        ? []
        : [
            'Co zrobić: dopisz testy, które zabiją przeżyte mutanty (lista w raporcie Strykera w logu), albo uprość zmieniony kod. Spadek uzasadniony (usunięty dobrze przetestowany kod, mutant równoważny): obniż zapadkę w osobnym PR z gałęzi ustawienia/* z uzasadnieniem; zatwierdza go właściciel etykietą zgoda:zmiana-filtra.',
          ]),
      '',
      ...wynik.wiersze,
    ].join('\n');
    console.log(tekst);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
    if (!wynik.ok) process.exitCode = 1;
    return;
  }
  console.error('Użycie: mutacje-przyrostowo.mjs pliki <stryker.config.json> <ref> | ocen <mutation.json> <zapadka.json> <pliki>');
  process.exitCode = 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
