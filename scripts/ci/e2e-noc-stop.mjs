#!/usr/bin/env node
// Etap 0, C1 i C3: czerwona noc zapisuje `STOP` (docs/runbooks/e2e-noc.md,
// docs/runbooks/stop-srodowiska-prob.md).
//
// Czyta `e2e-noc-wynik.json` nocnego pełnego zestawu. Gdy wynik jest czerwony,
// `STOP` nie leży jeszcze na main i nie ma otwartego PR z gałęzi `stop/…`,
// zakłada gałąź `stop/e2e-noc-RRRR-MM-DD-<przebieg>` od main z plikiem `STOP` i otwiera
// PR do main. Automat scalania wpisze go do kolejki, gdy kontrole są zielone.
// Ponowienie niczego nie dubluje: istniejąca gałąź i plik na niej zostają,
// otwarty PR zatrzymuje kolejny.
//
// Workflow (.github/workflows/e2e-noc.yml, job „Zapis STOP”) daje token
// w GH_TOKEN: w nocy PAT właściciela (AUTOMAT_SCALANIA_TOKEN, bo PR otwarty
// tokenem Actions nie dostaje kontroli), na PR tylko token do odczytu i --sucho.
// Błąd przy zakładaniu PR to kod 1 (czerwony job, widać go w raporcie dnia).
//
// Użycie: node scripts/ci/e2e-noc-stop.mjs <e2e-noc-wynik.json albo katalog artefaktu> [--sucho] [--repo właściciel/nazwa]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { utworzApi, wszystkieStrony } from '../nocny/bramka-scalenia.mjs';

export const PREFIKS_GALEZI = 'stop/';
const NAJWYZEJ_TESTOW = 10;
// start-sesji.sh tnie linię na 300 bajtów (LC_ALL=C), a polska litera i „›” mają 2 i 3 bajty.
const DLUGOSC_LINII = 90;

const dataWarszawy = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Jedna linia zwykłego tekstu: bez znaków sterujących, najwyżej `ile` znaków. */
export function linia(tekst, ile = DLUGOSC_LINII) {
  const czysty = String(tekst ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return czysty.length > ile ? `${czysty.slice(0, ile - 1).trimEnd()}…` : czysty;
}

/** @returns {{ akcja: 'nic' | 'utworz', powod: string }} */
export function decyzja({ wynik, stopNaMain, otwartePrStop }) {
  if (wynik?.status === 'zielony') return { akcja: 'nic', powod: 'pełny zestaw zielony' };
  if (stopNaMain) return { akcja: 'nic', powod: 'STOP już leży na main' };
  if (otwartePrStop.length > 0) return { akcja: 'nic', powod: `otwarty PR zapisu STOP: ${otwartePrStop.map((n) => `#${n}`).join(', ')}` };
  return { akcja: 'utworz', powod: 'pełny zestaw czerwony, STOP jeszcze nie ma' };
}

export function trescStop({ wynik, data }) {
  const failed = Array.isArray(wynik.failed) ? wynik.failed : [];
  const sha = linia(wynik.sha ?? '', 40).slice(0, 7) || 'nieznany commit';
  const ile = failed.length > 0 ? `${failed.length} z ${Number(wynik.total) || 0} testów` : linia(wynik.powod || 'powód nieznany', 80);
  const linie = [
    `Pełny zestaw E2E w nocy czerwony na main ${sha}: ${ile}`,
    `Przebieg: ${linia(wynik.run_url || 'brak linku')}`,
    `Data: ${data}`,
  ];
  if (failed.length > 0) {
    linie.push('Czerwone testy:', ...failed.slice(0, NAJWYZEJ_TESTOW).map((t) => `- ${linia(t)}`));
    if (failed.length > NAJWYZEJ_TESTOW) linie.push(`- i ${failed.length - NAJWYZEJ_TESTOW} więcej (lista w przebiegu)`);
  }
  linie.push(
    'Co robić: sesja naprawy na gałęzi naprawa/<temat>, start: bash scripts/start-sesji.sh --naprawa.',
    'PR naprawy usuwa ten plik (git rm STOP), gdy pełny zestaw jest znów zielony; link do zielonego przebiegu w opisie PR.',
    'Pełny zestaw na gałęzi naprawy: gh workflow run e2e-noc.yml --repo FaktWay/FaktWay --ref naprawa/<temat>',
  );
  // start-sesji.sh tnie bajty, nie znaki: każda linia najwyżej 300 bajtów UTF-8 (także z emoji).
  const wBajtach = linie.map((l) => {
    const znaki = Array.from(l);
    while (Buffer.byteLength(znaki.join('')) > 300) znaki.splice(-2, 2, '…');
    return znaki.join('');
  });
  return `${wBajtach.join('\n')}\n`;
}

/**
 * Podsumowanie z pliku albo z katalogu pobranego artefaktu. Artefakt trzyma
 * ścieżki od wspólnego katalogu wgranych plików, więc plik leży w nim
 * na różnej głębokości (z `test-results/` albo bez): bierze najpłytszy.
 */
const adresPrzebiegu = (env) =>
  env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    : '';

export function czytajWynik(sciezka, env = {}) {
  try {
    let plik = sciezka;
    if (existsSync(sciezka) && statSync(sciezka).isDirectory()) {
      const znalezione = readdirSync(sciezka, { recursive: true })
        .map(String)
        .filter((p) => basename(p) === 'e2e-noc-wynik.json')
        .sort((a, b) => a.split(sep).length - b.split(sep).length);
      plik = znalezione.length > 0 ? join(sciezka, znalezione[0]) : '';
    }
    const dane = plik && existsSync(plik) ? JSON.parse(readFileSync(plik, 'utf8')) : null;
    if (dane && typeof dane === 'object' && !Array.isArray(dane)) return dane;
  } catch {
    // Zły JSON to też brak podsumowania.
  }
  const run_url = adresPrzebiegu(env);
  // Brak artefaktu przy zielonym jobie testów (np. błąd pobrania) to nie czerwona noc.
  if (env.WYNIK_TESTOW === 'success') return { status: 'zielony', failed: [], total: 0, sha: env.GITHUB_SHA ?? '', run_url };
  return { status: 'czerwony', failed: [], total: 0, sha: env.GITHUB_SHA ?? '', run_url, powod: 'brak podsumowania e2e-noc-wynik.json (job z testami nie dokończył)' };
}

/**
 * @param {string[]} argv
 * @param {{ api?: (sciezka: string, opcje?: { metoda?: string, pola?: Record<string, string>, dopusc404?: boolean }) => Promise<any>,
 *   env?: Record<string, string | undefined>, teraz?: Date, wypisz?: (tekst: string) => void }} [zaleznosci]
 */
export async function glowna(argv, { api = utworzApi(), env = process.env, teraz = new Date(), wypisz = console.log } = {}) {
  const sucho = argv.includes('--sucho');
  const indeksRepo = argv.indexOf('--repo');
  const repo = indeksRepo >= 0 ? argv[indeksRepo + 1] : env.GITHUB_REPOSITORY || 'FaktWay/FaktWay';
  const plik = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--repo');
  if (!plik) throw new Error('Użycie: node scripts/ci/e2e-noc-stop.mjs <e2e-noc-wynik.json> [--sucho]');
  const wynik = czytajWynik(plik, env);
  // Link do przebiegu z tego joba, nie z artefaktu, który pisał job uruchamiający kod z paczek.
  wynik.run_url = adresPrzebiegu(env) || wynik.run_url;
  // Czerwony job testów to czerwona noc, cokolwiek mówi artefakt (pisał go job z kodem z paczek).
  if (wynik.status === 'zielony' && env.WYNIK_TESTOW && env.WYNIK_TESTOW !== 'success') {
    Object.assign(wynik, { status: 'czerwony', powod: `job testów: ${linia(env.WYNIK_TESTOW, 20)}, a podsumowanie mówi „zielony”` });
  }
  if (wynik.status === 'zielony') {
    wypisz('Zapis STOP: nic do zrobienia (pełny zestaw zielony).');
    return { akcja: 'nic', powod: 'pełny zestaw zielony' };
  }
  if (!sucho && !String(env.GH_TOKEN ?? '').trim()) throw new Error('Brak tokenu w GH_TOKEN (sekret AUTOMAT_SCALANIA_TOKEN): STOP nie zapisany.');
  const stopNaMain = (await api(`repos/${repo}/contents/STOP?ref=main`, { dopusc404: true })) !== null;
  const otwartePrStop = (await wszystkieStrony(api, `repos/${repo}/pulls?state=open&base=main`))
    .filter((pr) => pr.head?.ref?.startsWith(PREFIKS_GALEZI) && pr.head?.repo?.full_name === repo)
    .map((pr) => pr.number);
  const { akcja, powod } = decyzja({ wynik, stopNaMain, otwartePrStop });
  const data = dataWarszawy.format(teraz);
  // Numer przebiegu w nazwie: ponowienie tego przebiegu trafia w tę samą gałąź, a nowa noc w nową,
  // także gdy gałąź z wcześniejszego, już scalonego STOP została (POST /pulls dałby 422).
  const przebieg = /^\d+$/.test(env.GITHUB_RUN_ID ?? '') ? `-${env.GITHUB_RUN_ID}` : '';
  const galaz = `${PREFIKS_GALEZI}e2e-noc-${data}${przebieg}`;
  if (akcja === 'nic') {
    wypisz(`Zapis STOP: nic do zrobienia (${powod}).`);
    return { akcja, powod };
  }
  const tresc = trescStop({ wynik, data });
  if (sucho) {
    wypisz(`Zapis STOP (podgląd, bez zapisu): założyłbym gałąź ${galaz} z plikiem STOP i PR do main.\n${tresc}`);
    return { akcja, powod, galaz };
  }

  const main = await api(`repos/${repo}/git/ref/heads/main`);
  if (!(await api(`repos/${repo}/git/ref/heads/${galaz}`, { dopusc404: true }))) {
    await api(`repos/${repo}/git/refs`, { metoda: 'POST', pola: { ref: `refs/heads/${galaz}`, sha: main.object.sha } });
  }
  if (!(await api(`repos/${repo}/contents/STOP?ref=${encodeURIComponent(galaz)}`, { dopusc404: true }))) {
    await api(`repos/${repo}/contents/STOP`, {
      metoda: 'PUT',
      pola: { message: `stop: czerwony pełny zestaw E2E w nocy ${data}`, content: Buffer.from(tresc).toString('base64'), branch: galaz },
    });
  }
  const pr = await api(`repos/${repo}/pulls`, {
    metoda: 'POST',
    pola: {
      title: `STOP: czerwony pełny zestaw E2E w nocy ${data}`,
      head: galaz,
      base: 'main',
      body: [
        'Nocny pełny zestaw E2E jest czerwony. Ten PR tylko dodaje plik `STOP` (C3, docs/runbooks/stop-srodowiska-prob.md):',
        'po scaleniu sesje nie biorą nowych zadań, pracuje tylko sesja naprawy (`bash scripts/start-sesji.sh --naprawa`).',
        '',
        `Przebieg: ${linia(wynik.run_url || 'brak linku')}`,
        '',
        'PR otworzył job „Zapis STOP” (scripts/ci/e2e-noc-stop.mjs). Automat scalania wpisze go do kolejki, gdy kontrole są zielone.',
      ].join('\n'),
    },
  });
  wypisz(`Zapis STOP: otwarty PR #${pr?.number} z gałęzi ${galaz}.`);
  return { akcja, powod, galaz, numer: pr?.number };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  glowna(process.argv.slice(2)).catch((blad) => {
    console.error(`::error::Zapis STOP nie powiódł się: ${linia(blad instanceof Error ? blad.message : String(blad), 300)}`);
    process.exitCode = 1;
  });
}
