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

const ZALICZONE = new Set(['Killed', 'Timeout']);
const LICZONE = new Set(['Killed', 'Timeout', 'Survived', 'NoCoverage']);

/** Wynik mutacji w procentach (dwa miejsca) albo null, gdy nie ma liczonych mutantów. */
export function wynikPliku(mutanty) {
  const liczone = mutanty.filter((m) => LICZONE.has(m.status));
  if (liczone.length === 0) return null;
  return Math.round((liczone.filter((m) => ZALICZONE.has(m.status)).length / liczone.length) * 10000) / 100;
}

export function plikiPieniedzy(zmienione, mutate) {
  const lista = new Set(mutate);
  return zmienione.filter((p) => lista.has(p));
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
    wiersze.push(`${plik}: zapadka ${prog ?? 'brak'}, teraz ${wynik ?? 'brak'}`);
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
    const zmienione = execFileSync('git', ['diff', '--name-only', '--diff-filter=AMR', `${baza}...HEAD`], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    const pliki = plikiPieniedzy(zmienione, mutate);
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
      ...(wynik.ok ? [] : ['Co zrobić: dopisz testy, które zabiją przeżyte mutanty (lista w raporcie Strykera w logu), albo uprość zmieniony kod.']),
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
