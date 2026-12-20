#!/usr/bin/env node
// „Automat scalania” (B4 etapu 0, docs/budowa/etap-0.md). Co 10 minut
// (harmonogram; zdarzenia check_suite i workflow_run nie są na liście polityki
// Actions) przegląda otwarte PR do `main` i każdy, który ma komplet zielonych
// kontroli, wpisuje do kolejki scalania i oznacza etykietą `scal`. Agent nie
// nadaje już `scal` sam.
//
// Kto się kwalifikuje: PR otwarty, nie szkic, baza `main`, gałąź z TEGO repo
// (nie fork), bez konfliktu, bez `wstrzymaj`, `scal` i `nocny:stop`, poza
// gałęziami `agent/nocny-*` (ma je bramka nocy) i `renovate/*` (PR botów tylko
// na polecenie właściciela).
//
// Komplet zielonych kontroli: na SHA głowy liczy się OSTATNI przebieg każdej
// kontroli (po nazwie), nie ogólny stan PR. Stary czerwony przebieg sprzed
// etykiet zgody nie blokuje, gdy nowszy przebieg tej samej kontroli jest
// zielony (tak stał #1104: auto-merge GitHuba patrzy na ogólny stan). Każdy
// ostatni przebieg skończony i `success`, `skipped` albo `neutral`; każda
// kontrola wymagana z rulesetu `main` i z ZAWSZE_WYMAGANE obecna i `success`; statusy commitów
// (stare API) bez `failure`, `error` i `pending`.
//
// Tożsamość: wpis do kolejki i etykieta idą z wąskiego tokenu właściciela
// (sekret AUTOMAT_SCALANIA_TOKEN: fine-grained PAT tylko na to repo albo token
// aplikacji GitHub). Wpis zrobiony `GITHUB_TOKEN` nie uruchamia kontroli grupy
// (docs/runbooks/scalanie-pr.md, „Dlaczego PR nie wchodził do kolejki”). Bez
// sekretu automat tylko wypisuje, co by zrobił.
//
// Kod wyjścia: 0 dobrze (także „nic do zrobienia”), 1 błąd API.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ETYKIETA_SCAL = 'scal';
const BLOKUJACE_ETYKIETY = ['wstrzymaj', ETYKIETA_SCAL, 'nocny:stop'];
const POZA_AUTOMATEM = ['agent/nocny-', 'renovate/'];
const ZIELONE = new Set(['success', 'skipped', 'neutral']);
// Wymagane przez automat zawsze, także gdy ruleset ich nie wymaga: bez nich PR
// sprzed B3 (np. z otwartą uwagą człowieka) miałby „komplet zielonych”.
export const ZAWSZE_WYMAGANE = ['Recenzja AI 1', 'Recenzja AI 2'];
export const widoczne = (tekst) => String(tekst).replace(/[\u0000-\u001f\u007f]/g, '?');

/** Ostatni przebieg każdej kontroli po nazwie (najnowszy start, potem najwyższe id). */
export function ostatniePrzebiegi(przebiegi) {
  const wynik = new Map();
  for (const p of przebiegi) {
    const byl = wynik.get(p.name);
    const nowszy = !byl || (p.started_at ?? '') > (byl.started_at ?? '') || ((p.started_at ?? '') === (byl.started_at ?? '') && p.id > byl.id);
    if (nowszy) wynik.set(p.name, p);
  }
  return wynik;
}

/** Powód, dla którego kontrole nie są kompletnie zielone, albo null. */
export function powodKontroli(przebiegi, statusy, wymagane) {
  const ostatnie = ostatniePrzebiegi(przebiegi);
  for (const [nazwa, p] of ostatnie) {
    if (p.status !== 'completed') return `kontrola w toku: ${nazwa}`;
    if (!ZIELONE.has(p.conclusion)) return `kontrola nie jest zielona: ${nazwa} (${p.conclusion})`;
  }
  for (const nazwa of wymagane) {
    const p = ostatnie.get(nazwa);
    if (!p) return `brak wymaganej kontroli: ${nazwa}`;
    if (p.conclusion !== 'success') return `wymagana kontrola nie jest zaliczona: ${nazwa} (${p.conclusion})`;
  }
  for (const s of statusy) {
    if (s.state !== 'success') return `status commitu: ${s.context} (${s.state})`;
  }
  return null;
}

/** Powód, dla którego PR nie podlega automatowi, albo null. */
export function powodPR(pr, repo) {
  if (pr.state !== 'open') return 'PR nie jest otwarty';
  if (pr.draft) return 'szkic';
  if (pr.base?.ref !== 'main') return `baza ${pr.base?.ref}, nie main`;
  if (pr.head?.repo?.full_name !== repo) return 'gałąź z forka';
  const galaz = pr.head?.ref ?? '';
  const poza = POZA_AUTOMATEM.find((prefiks) => galaz.startsWith(prefiks));
  if (poza) return `gałąź ${poza}* poza automatem`;
  const etykiety = (pr.labels ?? []).map((l) => l.name);
  const blokujaca = BLOKUJACE_ETYKIETY.find((e) => etykiety.includes(e));
  if (blokujaca) return `etykieta ${blokujaca}`;
  if (pr.mergeable_state === 'dirty') return 'konflikt z main';
  return null;
}

/**
 * Decyzja dla jednego PR: { numer, sha, scal: boolean, powod }.
 * `kontrole`: { przebiegi, statusy } dla SHA głowy; `wymagane`: nazwy kontroli z rulesetu.
 */
export function decyzja(pr, repo, kontrole, wymagane) {
  const komplet = [...new Set([...wymagane, ...ZAWSZE_WYMAGANE])];
  const powod = powodPR(pr, repo) ?? powodKontroli(kontrole.przebiegi, kontrole.statusy, komplet);
  return { numer: pr.number, sha: pr.head?.sha, scal: powod === null, powod: powod ?? 'komplet zielonych kontroli' };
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

async function strony(sciezka, token, klucz) {
  const wynik = [];
  for (let strona = 1; ; strona++) {
    const czesc = await gh(`${sciezka}${sciezka.includes('?') ? '&' : '?'}per_page=100&page=${strona}`, token);
    const lista = klucz ? czesc[klucz] : czesc;
    wynik.push(...lista);
    if (lista.length < 100) return wynik;
  }
}

async function wymaganeKontrole(repo, token) {
  const reguly = await gh(`/repos/${repo}/rules/branches/main`, token);
  return reguly.filter((r) => r.type === 'required_status_checks').flatMap((r) => r.parameters.required_status_checks.map((c) => c.context));
}

async function wpiszDoKolejki(pr, token) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: 'mutation($id: ID!, $sha: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $sha}) { mergeQueueEntry { state } } }',
      variables: { id: pr.node_id, sha: pr.head.sha },
    }),
  });
  const dane = await res.json().catch(() => ({}));
  if (!res.ok || dane.errors) throw new Error(`wpis do kolejki PR #${pr.number} odrzucony: ${(dane.errors ?? []).map((e) => e.message).join('; ') || res.status}`);
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const czytaj = process.env.GITHUB_TOKEN;
  const pisz = process.env.AUTOMAT_SCALANIA_TOKEN;
  const wymagane = await wymaganeKontrole(repo, czytaj);
  const otwarte = await strony(`/repos/${repo}/pulls?state=open&base=main`, czytaj);
  const linie = [];
  for (const krotki of otwarte) {
    // mergeable_state jest tylko w pojedynczym PR.
    const pr = await gh(`/repos/${repo}/pulls/${krotki.number}`, czytaj);
    const wstepny = powodPR(pr, repo);
    if (wstepny) {
      linie.push(`#${pr.number}: pomijam (${wstepny})`);
      continue;
    }
    const [przebiegi, statusy] = await Promise.all([
      strony(`/repos/${repo}/commits/${pr.head.sha}/check-runs`, czytaj, 'check_runs'),
      gh(`/repos/${repo}/commits/${pr.head.sha}/status`, czytaj).then((s) => s.statuses ?? []),
    ]);
    const d = decyzja(pr, repo, { przebiegi, statusy }, wymagane);
    if (!d.scal) {
      linie.push(`#${pr.number}: czeka (${d.powod})`);
      continue;
    }
    if (!pisz) {
      linie.push(`#${pr.number}: GOTOWY, ale brak sekretu AUTOMAT_SCALANIA_TOKEN: nic nie robię`);
      continue;
    }
    try {
      await wpiszDoKolejki(pr, pisz);
      await gh(`/repos/${repo}/issues/${pr.number}/labels`, pisz, { metoda: 'POST', cialo: { labels: [ETYKIETA_SCAL] } });
      linie.push(`#${pr.number}: wpisany do kolejki, etykieta scal (${d.sha.slice(0, 7)})`);
    } catch (blad) {
      linie.push(`#${pr.number}: BŁĄD: ${blad.message}`);
      process.exitCode = 1;
    }
  }
  // Nazwy kontroli mogą pochodzić z workflowu dodanego w PR: bez znaków sterujących w logu.
  const tekst = [`Automat scalania: ${otwarte.length} otwartych PR do main.`, ...linie.map(widoczne)].join('\n');
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Automat scalania: błąd: ${blad.message}`);
    process.exitCode = 1;
  });
}
