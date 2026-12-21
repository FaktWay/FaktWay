#!/usr/bin/env node
// Etap 0, C1: krótkie podsumowanie nocnego pełnego zestawu E2E.
//
// Czyta wynik JSON Playwrighta i zapisuje `e2e-noc-wynik.json`:
// { status, failed, total, sha, run_url, powod? }. Plik czytają następne kroki
// (zapis `STOP`, raport dnia z adnotacji), więc status jest „zielony” tylko wtedy, gdy krok
// z testami przeszedł, testy w ogóle biegły i żaden nie padł. Brak wyników
// (padł start Supabase, build, serwer, worker) to „czerwony” z powodem.
//
// Użycie: node scripts/ci/e2e-noc-wynik.mjs <wyniki.json> <e2e-noc-wynik.json>
// Zmienne: E2E_KROK (wynik kroku z testami: success, failure, cancelled),
// GITHUB_SHA, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID.
// Kod wyjścia 1 przy wyniku innym niż „zielony”.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Testy (spec razem z projektem) z drzewa zestawów raportu JSON. */
function* testy(suite, sciezka = []) {
  const tytul = suite.title ? [...sciezka, suite.title] : sciezka;
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      yield { tytul: [...tytul, spec.title].join(' › '), projekt: test.projectName ?? '', status: test.status };
    }
  }
  for (const dziecko of suite.suites ?? []) yield* testy(dziecko, tytul);
}

/**
 * @param {unknown} raport wynik reportera JSON albo null, gdy pliku nie ma
 * @param {string} krok wynik kroku z testami w Actions
 */
export function podsumuj(raport, krok) {
  if (!raport || typeof raport !== 'object') {
    return { status: 'czerwony', failed: [], total: 0, powod: `brak wyników Playwrighta (krok: ${krok || 'nieznany'})` };
  }
  const wszystkie = (raport.suites ?? []).flatMap((suite) => [...testy(suite)]);
  // `flaky` nie powinno wystąpić przy --retries=0; gdyby wystąpiło, to też błąd.
  const failed = wszystkie
    .filter((t) => t.status === 'unexpected' || t.status === 'flaky')
    .map((t) => (t.projekt ? `[${t.projekt}] ${t.tytul}` : t.tytul));
  const bledy = (raport.errors ?? []).length;
  const wynik = { status: 'zielony', failed, total: wszystkie.length };
  if (failed.length > 0) return { ...wynik, status: 'czerwony' };
  if (bledy > 0) return { ...wynik, status: 'czerwony', powod: `${bledy} błędów poza testami (konfiguracja, setup)` };
  if (wszystkie.length === 0) return { ...wynik, status: 'czerwony', powod: 'zestaw nie znalazł żadnego testu' };
  if (wszystkie.every((t) => t.status === 'skipped')) {
    return { ...wynik, status: 'czerwony', powod: 'wszystkie testy pominięte' };
  }
  if (krok !== 'success') return { ...wynik, status: 'czerwony', powod: `krok z testami: ${krok || 'nieznany'}` };
  return wynik;
}

/**
 * Adnotacja przebiegu z samymi liczbami: raport dnia czyta ją przez API
 * (check-runs/<job>/annotations), bez pobierania artefaktu. Tytułów testów
 * w niej nie ma (te są w artefakcie i w pliku STOP).
 */
export function adnotacja(wynik) {
  const liczby = { status: wynik.status, failed: (wynik.failed ?? []).length, total: Number(wynik.total) || 0 };
  return `::notice title=e2e-noc-wynik::${JSON.stringify(liczby)}`;
}

function main([wejscie, wyjscie]) {
  if (!wejscie || !wyjscie) {
    console.error('Użycie: node scripts/ci/e2e-noc-wynik.mjs <wyniki.json> <e2e-noc-wynik.json>');
    process.exit(2);
  }
  let raport = null;
  if (existsSync(wejscie)) {
    try {
      raport = JSON.parse(readFileSync(wejscie, 'utf8'));
    } catch {
      raport = null;
    }
  }
  const env = process.env;
  const run_url =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : '';
  const wynik = { ...podsumuj(raport, env.E2E_KROK ?? ''), sha: env.GITHUB_SHA ?? '', run_url };
  mkdirSync(dirname(wyjscie), { recursive: true });
  writeFileSync(wyjscie, `${JSON.stringify(wynik, null, 2)}\n`);
  console.log(`E2E noc: ${wynik.status}, ${wynik.failed.length} czerwonych z ${wynik.total}`);
  for (const tytul of wynik.failed) console.log(`  - ${tytul}`);
  if (wynik.powod) console.log(`  powód: ${wynik.powod}`);
  if (process.env.GITHUB_ACTIONS) console.log(adnotacja(wynik));
  // Czerwony wynik to czerwony krok, także gdy sam Playwright skończył kodem 0.
  if (wynik.status !== 'zielony') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
