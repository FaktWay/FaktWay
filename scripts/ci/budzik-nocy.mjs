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
// Drugi dispatch: przebieg `workflow_dispatch` na `main` utworzony w ostatnich
// 10 minutach (w dowolnym stanie, także anulowany) wstrzymuje budzik, żeby dwa
// budziki tuż po sobie (dwa pushe) nie uruchomiły dwóch nocy. Gdy po dispatchu
// nowy przebieg nie pokaże się w ciągu minuty, skrypt kończy się kodem 1.
//
// Kod nie pobiera kodu z PR i nie dostaje sekretów: tylko token Actions
// z `actions: write` (odczyt przebiegów i `workflow_dispatch`).
//
// Kod wyjścia: 0 dobrze (także „noc świeża”), 1 błąd API.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const WORKFLOW_NOCY = 'e2e-noc.yml';
export const LIMIT_GODZIN = 24;
export const SWIEZY_DISPATCH_MS = 10 * 60 * 1000;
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
  const swiezy = przebiegi.find(
    (p) => p?.head_branch === 'main' && p.event === 'workflow_dispatch' && terazMs - Date.parse(p.created_at) < SWIEZY_DISPATCH_MS,
  );
  if (swiezy) {
    return { uruchom: false, powod: `ręczny przebieg nocy #${swiezy.run_number ?? swiezy.id} z ${swiezy.created_at} ma mniej niż 10 minut`, ostatni: swiezy };
  }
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

/**
 * Jeden przebieg budzika: { kod, linie }. `pobierzPrzebiegi()` daje `workflow_runs`
 * nocy na `main`, `uruchomNoc()` robi `workflow_dispatch`, `czekaj(ms)` czeka
 * (w testach atrapy). Kod 1, gdy po dispatchu przebieg się nie pokazał.
 */
export async function budzik({ pobierzPrzebiegi, uruchomNoc, czekaj, teraz = () => Date.now(), tylkoOdczyt = false, proby = 12, odstepMs = 5_000 }) {
  const d = ocenBudzik({ przebiegi: await pobierzPrzebiegi(), teraz: teraz() });
  const linie = [`Budzik nocy: ${d.powod}.`];
  if (!d.uruchom) return { kod: 0, linie: [...linie, 'Noc świeża: nic nie robię.'] };
  if (tylkoOdczyt) return { kod: 0, linie: [...linie, 'Tryb --sprawdz: nic nie uruchamiam.'] };
  const przed = teraz();
  await uruchomNoc();
  // Następny budzik (concurrency bez anulowania) ma już widzieć nowy przebieg,
  // inaczej uruchomiłby noc drugi raz. GitHub tworzy go zwykle w kilka sekund.
  for (let proba = 0; proba < proby; proba++) {
    await czekaj(odstepMs);
    const widac = (await pobierzPrzebiegi()).some(
      (p) => p?.head_branch === 'main' && p.event === 'workflow_dispatch' && Date.parse(p.created_at) >= przed - 60_000,
    );
    if (widac) return { kod: 0, linie: [...linie, 'Uruchomiłem noc na main.'] };
  }
  return {
    kod: 1,
    linie: [...linie, `Uruchomiłem noc na main, ale przebieg nie pokazał się w ${Math.round((proby * odstepMs) / 1000)} s: sprawdź Actions („E2E: pełny zestaw (noc)”).`],
  };
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!repo || !token) throw new Error('brak GITHUB_REPOSITORY albo GITHUB_TOKEN');
  const { kod, linie } = await budzik({
    pobierzPrzebiegi: () => przebiegiNocy(repo, token),
    uruchomNoc: () => gh(`/repos/${repo}/actions/workflows/${WORKFLOW_NOCY}/dispatches`, token, { metoda: 'POST', cialo: { ref: 'main' } }),
    czekaj: (ms) => new Promise((r) => setTimeout(r, ms)),
    tylkoOdczyt: process.argv.includes('--sprawdz'),
  });
  const tekst = linie.join('\n');
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
  process.exitCode = kod;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Budzik nocy: błąd: ${blad.message}`);
    process.exitCode = 1;
  });
}
