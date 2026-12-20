#!/usr/bin/env node
// Bramka „Zadania: tylko planista” (D2 etapu 0, docs/budowa/README.md).
// Plan `docs/budowa/zadania.json` zmienia tylko PR z gałęzi `planista/*`
// w tym repo (nie z forka), a nowa treść planu musi przejść walidator
// `scripts/ci/zadania.mjs`.
//
// Uruchamia ją `.github/workflows/zadania-planista.yml` (pull_request_target)
// z gałęzi bazowej. Z PR czyta przez API tylko DANE: listę plików i treść
// planu z głowy PR. Kodu z PR nie pobiera i nie uruchamia.
// Kod wyjścia: 0 przechodzi, 1 zatrzymuje, 2 błąd (też zatrzymuje).
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { czytajZadania } from './zadania.mjs';

export const PLIK_PLANU = 'docs/budowa/zadania.json';
const GALAZ_PLANISTY = /^planista\/.+/;

/**
 * @param {{ galaz: string, zForka: boolean, pliki: string[], trescZadan: string | null }} pr
 *   pliki: nazwy zmienionych plików (przy zmianie nazwy także stara nazwa);
 *   trescZadan: plan z głowy PR albo null, gdy PR go usuwa.
 * @returns {{ ok: boolean, powod: string }}
 */
export function ocenPR({ galaz, zForka, pliki, trescZadan }) {
  if (!pliki.includes(PLIK_PLANU)) return { ok: true, powod: `PR nie zmienia ${PLIK_PLANU}.` };
  if (zForka) return { ok: false, powod: `${PLIK_PLANU} zmienia PR z forka. Plan zmienia tylko gałąź planista/* w tym repo.` };
  if (!GALAZ_PLANISTY.test(galaz ?? '')) {
    return {
      ok: false,
      powod: `${PLIK_PLANU} zmienia gałąź ${JSON.stringify(galaz)}. Plan zmienia tylko gałąź planista/<temat>: usuń zmianę planu z tego PR i poproś planistę.`,
    };
  }
  if (trescZadan === null) return { ok: false, powod: `PR usuwa ${PLIK_PLANU}. Plan bez zadań to pusta lista "zadania": [].` };
  const { bledy } = czytajZadania(trescZadan);
  if (bledy.length > 0) return { ok: false, powod: `${PLIK_PLANU} niepoprawny:\n${bledy.map((b) => `- ${b}`).join('\n')}` };
  return { ok: true, powod: `${PLIK_PLANU} zmienia gałąź planisty, plan poprawny.` };
}

// ── GitHub API ───────────────────────────────────────────────────────────

async function gh(sciezka, token, surowe = false) {
  const res = await fetch(`https://api.github.com${sciezka}`, {
    headers: {
      Accept: surowe ? 'application/vnd.github.raw' : 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status} ${sciezka}`);
  return surowe ? res.text() : res.json();
}

async function main() {
  const zdarzenie = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const pr = zdarzenie.pull_request;
  if (!pr?.number) throw new Error('brak numeru PR w zdarzeniu');
  const repo = zdarzenie.repository.full_name;
  const token = process.env.GITHUB_TOKEN;
  const plikiApi = [];
  for (let strona = 1; ; strona++) {
    const czesc = await gh(`/repos/${repo}/pulls/${pr.number}/files?per_page=100&page=${strona}`, token);
    plikiApi.push(...czesc);
    if (czesc.length < 100) break;
  }
  // Lista obcięta przez API: bramka nie widzi całego PR, więc zatrzymuje.
  if (plikiApi.length < (pr.changed_files ?? 0)) throw new Error(`API podało ${plikiApi.length} z ${pr.changed_files} plików`);
  const pliki = plikiApi.flatMap((p) => [p.filename, p.previous_filename].filter(Boolean));
  const wpis = plikiApi.find((p) => p.filename === PLIK_PLANU);
  const zForka = !pr.head?.repo?.full_name || pr.head.repo.full_name !== repo;
  // Treść planu z głowy PR to dane: tylko JSON.parse, nigdy wykonanie.
  const trescZadan =
    wpis && wpis.status !== 'removed' && !zForka ? await gh(`/repos/${repo}/contents/${PLIK_PLANU}?ref=${pr.head.sha}`, token, true) : null;
  const wynik = ocenPR({ galaz: pr.head?.ref ?? '', zForka, pliki, trescZadan });
  const tekst = `Zadania: tylko planista: ${wynik.ok ? 'przechodzi' : 'ZATRZYMANY'}. ${wynik.powod}`.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '?');
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
  if (!wynik.ok) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Zadania: tylko planista: błąd: ${blad.message}`);
    process.exitCode = 2;
  });
}
