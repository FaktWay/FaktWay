#!/usr/bin/env node
// „Budzik nocy” (U14, decyzja właściciela z 21.12.2026: sposób b). Harmonogram
// GitHuba spóźnia się o godziny albo przepada: „E2E: pełny zestaw (noc)” ma
// cron 00:17 UTC, a pierwsza noc ruszyła o 05:32. Ten skrypt patrzy na ostatni
// przebieg nocy na `main` i, gdy ma ponad 24 godziny (albo nie ma żadnego),
// uruchamia go (`workflow_dispatch` na `main`). Workflow
// `.github/workflows/budzik-nocy.yml` woła skrypt po każdym pushu do `main`
// i z własnego harmonogramu, więc noc nie zależy od jednego crona.
//
// Co liczy się jako „ostatnia noc”: przebieg `e2e-noc.yml` na gałęzi `main`
// ze zdarzenia `schedule` albo `workflow_dispatch`, który trwa (w kolejce, w
// toku) albo skończył się wynikiem (`success`, `failure`, `timed_out`).
// Anulowany albo niewystartowany (`cancelled`, `startup_failure`, `skipped`)
// noc nie zastępuje. Przebiegi z PR (`pull_request`) też nie: biegną na kodzie
// z PR, a nie na `main`.
//
// Kod nie pobiera kodu z PR i nie dostaje sekretów: tylko token Actions
// z `actions: write` (odczyt przebiegów i `workflow_dispatch`).
//
// Kod wyjścia: 0 dobrze (także „noc świeża”), 1 błąd API.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const WORKFLOW_NOCY = 'e2e-noc.yml';
export const LIMIT_GODZIN = 24;
const ZDARZENIA_NOCY = new Set(['schedule', 'workflow_dispatch']);
const WYNIKI_NOCY = new Set(['success', 'failure', 'timed_out']);

/** Czy przebieg liczy się jako noc na `main` (trwa albo skończył się wynikiem). */
export function toNoc(przebieg) {
  if (przebieg?.head_branch !== 'main') return false;
  if (!ZDARZENIA_NOCY.has(przebieg.event)) return false;
  if (przebieg.status !== 'completed') return true;
  return WYNIKI_NOCY.has(przebieg.conclusion);
}

/**
 * Decyzja budzika: { uruchom: boolean, powod, ostatni }.
 * `przebiegi`: lista `workflow_runs` z API; `teraz`: Date albo milisekundy.
 */
export function ocenBudzik({ przebiegi = [], teraz = Date.now(), limitGodzin = LIMIT_GODZIN }) {
  const noce = przebiegi
    .filter(toNoc)
    .map((p) => ({ p, czas: Date.parse(p.created_at) }))
    .filter(({ czas }) => Number.isFinite(czas))
    .sort((a, b) => b.czas - a.czas);
  const terazMs = typeof teraz === 'number' ? teraz : teraz.getTime();
  if (noce.length === 0) return { uruchom: true, powod: 'brak przebiegu nocy na main', ostatni: null };
  const { p, czas } = noce[0];
  const godzin = (terazMs - czas) / 3_600_000;
  const opis = `#${p.run_number ?? p.id} z ${p.created_at} (${p.event}, ${p.status === 'completed' ? p.conclusion : p.status})`;
  if (godzin > limitGodzin) {
    return { uruchom: true, powod: `ostatnia noc ${opis} ma ${godzin.toFixed(1)} h, ponad ${limitGodzin} h`, ostatni: p };
  }
  return { uruchom: false, powod: `ostatnia noc ${opis} ma ${godzin.toFixed(1)} h`, ostatni: p };
}

// ── GitHub API ───────────────────────────────────────────────────────────

async function gh(sciezka, token, { metoda = 'GET', cialo } = {}) {
  const res = await fetch(`https://api.github.com${sciezka}`, {
    method: metoda,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(cialo ? { 'Content-Type': 'application/json' } : {}),
    },
    body: cialo ? JSON.stringify(cialo) : undefined,
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status} ${metoda} ${sciezka}`);
  return res.status === 204 ? null : res.json();
}

async function przebiegiNocy(repo, token) {
  const wynik = [];
  for (const zdarzenie of ZDARZENIA_NOCY) {
    const czesc = await gh(`/repos/${repo}/actions/workflows/${WORKFLOW_NOCY}/runs?branch=main&event=${zdarzenie}&per_page=20`, token);
    wynik.push(...(czesc.workflow_runs ?? []));
  }
  return wynik;
}

const czekaj = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!repo || !token) throw new Error('brak GITHUB_REPOSITORY albo GITHUB_TOKEN');
  const tylkoOdczyt = process.argv.includes('--sprawdz');
  const d = ocenBudzik({ przebiegi: await przebiegiNocy(repo, token) });
  const linie = [`Budzik nocy: ${d.powod}.`];
  if (d.uruchom && tylkoOdczyt) {
    linie.push('Tryb --sprawdz: nic nie uruchamiam.');
  } else if (d.uruchom) {
    const przed = Date.now();
    await gh(`/repos/${repo}/actions/workflows/${WORKFLOW_NOCY}/dispatches`, token, { metoda: 'POST', cialo: { ref: 'main' } });
    // Następny budzik (concurrency bez anulowania) ma już widzieć nowy przebieg,
    // inaczej uruchomiłby noc drugi raz. GitHub tworzy go zwykle w kilka sekund.
    let widac = false;
    for (let proba = 0; proba < 12 && !widac; proba++) {
      await czekaj(5_000);
      const noce = (await przebiegiNocy(repo, token)).filter(toNoc);
      widac = noce.some((p) => p.event === 'workflow_dispatch' && Date.parse(p.created_at) >= przed - 60_000);
    }
    linie.push(widac ? 'Uruchomiłem noc na main.' : 'Uruchomiłem noc na main; przebieg jeszcze się nie pokazał.');
  } else {
    linie.push('Noc świeża: nic nie robię.');
  }
  const tekst = linie.join('\n');
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Budzik nocy: błąd: ${blad.message}`);
    process.exitCode = 1;
  });
}
