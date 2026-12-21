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
// Pochodzenie: workflow dodany w PR (zdarzenie pull_request, kod z PR) może
// wystawić kontrolę o nazwie bramki. Dlatego bramki z CHRONIONE liczą się tylko
// z `pull_request_target` i swojego pliku workflowu z main, a ta sama nazwa
// z dwóch różnych workflowów zatrzymuje PR. PR, który zmienia maszynerię filtra
// (MASZYNERIA ze straży: workflowy, skrypty CI, hooki), automat pomija: scala go
// agent drogą z AGENTS.md po zgodzie właściciela. Pomija też PR z prośbą
// o zmiany (CHANGES_REQUESTED).
//
// Tożsamość: wpis do kolejki i etykieta idą z fine-grained PAT właściciela tylko
// na to repo (sekret AUTOMAT_SCALANIA_TOKEN). Nie token aplikacji: wygasa po
// godzinie, a etykietę `scal` od `<app>[bot]` „Scalanie na etykietę” odrzuca
// (nadawca spoza filtr/zgody.json) i wyjmuje PR z kolejki. Wpis zrobiony
// `GITHUB_TOKEN` nie uruchamia kontroli grupy (docs/runbooks/scalanie-pr.md,
// „Dlaczego PR nie wchodził do kolejki”). Bez sekretu automat tylko wypisuje,
// co by zrobił.
//
// U9: PR wyrzucony z kolejki bez nowego pushu (niestabilny test, konflikt
// z main) miał dawniej `scal` na zawsze i automat go pomijał. Teraz automat
// zdejmuje wtedy `scal` i pisze komentarz z powodem z GitHuba. Po pierwszym
// wyrzuceniu wpisze PR jeszcze raz przy komplecie zielonych kontroli; po
// drugim od ostatniego pushu już nie (bez pętli wpis–wyrzucenie): czeka na push.
//
// Kod wyjścia: 0 dobrze (także „nic do zrobienia”), 1 błąd API.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { pasujeDoWzorca } from '../filtr/mapa.mjs';
import { MASZYNERIA } from '../filtr/straz.mjs';

export const ETYKIETA_SCAL = 'scal';
const BLOKUJACE_ETYKIETY = ['wstrzymaj', ETYKIETA_SCAL, 'nocny:stop'];
const POZA_AUTOMATEM = ['agent/nocny-', 'renovate/'];
const ZIELONE = new Set(['success', 'skipped', 'neutral']);
// Wymagane przez automat zawsze, także gdy ruleset ich nie wymaga: bez nich PR
// sprzed B3 (np. z otwartą uwagą człowieka) miałby „komplet zielonych”.
export const ZAWSZE_WYMAGANE = ['Recenzja AI 1', 'Recenzja AI 2'];
/** Bramki z pull_request_target: nazwa kontroli → jedyny plik workflowu, z którego się liczy. */
export const CHRONIONE = {
  'Agent guard': '.github/workflows/agent-guard.yml',
  'Filtr: straż': '.github/workflows/filtr-straz.yml',
  'Recenzja AI 1': '.github/workflows/recenzja-ai.yml',
  'Recenzja AI 2': '.github/workflows/recenzja-ai.yml',
  'Skaner strategii': '.github/workflows/skaner-strategii.yml',
  'Integralność testów': '.github/workflows/integralnosc-testow.yml',
  'Wpis księgowej AI': '.github/workflows/wpis-ksiegowej.yml',
};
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

/** Źródło przebiegu: „zdarzenie:plik” workflowu z /actions/runs albo „app:slug” spoza Actions. */
function zrodlo(p, poSuite) {
  const run = poSuite.get(p.check_suite?.id);
  if (run) return `${run.event}:${run.path}`;
  return p.app?.slug && p.app.slug !== 'github-actions' ? `app:${p.app.slug}` : 'nieznane';
}

/**
 * Powód, dla którego kontrole nie są kompletnie zielone, albo null.
 * `runy`: przebiegi workflowów dla SHA głowy ({ check_suite_id, event, path }).
 */
// Budzik automatu na końcu ci.yml (job „Automat scalania: obudź po CI”): bywa
// jeszcze w toku, gdy automat, którego obudził, startuje, a jego porażka nie
// mówi nic o PR. Automat pomija go, ale tylko z pull_request w ci.yml.
const BUDZIK = 'Automat scalania: obudź po CI';
const ZRODLO_BUDZIKA = 'pull_request:.github/workflows/ci.yml';

export function powodKontroli(wszystkie, statusy, wymagane, runy = []) {
  const poSuite = new Map(runy.map((r) => [r.check_suite_id, r]));
  const przebiegi = wszystkie.filter((p) => !(p.name === BUDZIK && zrodlo(p, poSuite) === ZRODLO_BUDZIKA));
  const zrodlaNazwy = new Map();
  for (const p of przebiegi) {
    if (!zrodlaNazwy.has(p.name)) zrodlaNazwy.set(p.name, new Set());
    zrodlaNazwy.get(p.name).add(zrodlo(p, poSuite));
  }
  for (const [nazwa, zrodla] of zrodlaNazwy) {
    const oczekiwane = CHRONIONE[nazwa] && `pull_request_target:${CHRONIONE[nazwa]}`;
    if (oczekiwane && [...zrodla].some((z) => z !== oczekiwane)) return `kontrola ${nazwa} spoza ${CHRONIONE[nazwa]} (pull_request_target)`;
    if (zrodla.size > 1) return `kontrola ${nazwa} z dwóch workflowów`;
  }
  const wToku = przebiegi.find((p) => p.status !== 'completed');
  if (wToku) return `kontrola w toku: ${wToku.name}`;
  const ostatnie = ostatniePrzebiegi(przebiegi);
  for (const [nazwa, p] of ostatnie) {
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

// ── U9: wyrzucenie z kolejki ───────────────────────────────────────────

/** Ile wyrzuceń od ostatniego pushu zatrzymuje ponowny wpis. */
export const NAJWIECEJ_WYRZUCEN = 2;
const POWODY_WYRZUCENIA = {
  failed_checks: 'czerwona kontrola w grupie kolejki (PR razem z main)',
  merge_conflict: 'konflikt z main',
  timed_out: 'kontrole grupy nie skończyły się w czasie',
  manually_removed: 'ktoś wyjął PR z kolejki ręcznie',
  invalid_merge_commit: 'GitHub nie złożył commitu grupy',
};

/** Węzły `timelineItems` z GraphQL → zdarzenia { typ, kiedy, powod?, etykieta? } (typ: dodany, usuniety, etykieta, push). */
export function zdarzeniaZOsiCzasu(wezly = []) {
  const wynik = [];
  for (const w of Array.isArray(wezly) ? wezly : []) {
    if (w?.__typename === 'AddedToMergeQueueEvent') wynik.push({ typ: 'dodany', kiedy: w.createdAt });
    else if (w?.__typename === 'RemovedFromMergeQueueEvent') wynik.push({ typ: 'usuniety', kiedy: w.createdAt, powod: String(w.reason ?? '') });
    else if (w?.__typename === 'LabeledEvent') wynik.push({ typ: 'etykieta', kiedy: w.createdAt, etykieta: w.label?.name });
    else if (w?.__typename === 'PullRequestCommit') wynik.push({ typ: 'push', kiedy: w.commit?.committedDate });
    else if (w?.__typename === 'HeadRefForcePushedEvent') wynik.push({ typ: 'push', kiedy: w.createdAt });
  }
  return wynik.filter((z) => typeof z.kiedy === 'string');
}

/**
 * Czy PR z `scal` wypadł z kolejki bez nowego pushu: nie ma go w kolejce, a ostatnie
 * wyjście z kolejki (inne niż scalenie) jest późniejsze od ostatniego wpisu i ostatniej
 * etykiety `scal` (inaczej to wyścig z „Scalaniem na etykietę”). `razy`: wyrzucenia od
 * ostatniego pushu, także bez etykiety (do decyzji o ponownym wpisie).
 */
export function ocenWyrzucenie({ etykiety = [], wKolejce = false, zdarzenia = [] }) {
  const ostatni = (typ, warunek = () => true) =>
    zdarzenia.filter((z) => z.typ === typ && warunek(z)).reduce((max, z) => (z.kiedy > max ? z.kiedy : max), '');
  const push = ostatni('push');
  const wyrzucenia = zdarzenia.filter((z) => z.typ === 'usuniety' && z.powod !== 'merged');
  const razy = wyrzucenia.filter((z) => z.kiedy > push).length;
  const nic = { wyrzucony: false, powod: null, kiedy: null, razy };
  if (!etykiety.includes(ETYKIETA_SCAL) || wKolejce) return nic;
  const wyjscie = zdarzenia.filter((z) => z.typ === 'usuniety').sort((a, b) => (a.kiedy < b.kiedy ? -1 : 1)).at(-1);
  if (!wyjscie || wyjscie.powod === 'merged') return nic;
  const pozniej = [ostatni('dodany'), ostatni('etykieta', (z) => z.etykieta === ETYKIETA_SCAL), push];
  if (pozniej.some((kiedy) => kiedy >= wyjscie.kiedy)) return nic;
  return { wyrzucony: true, powod: wyjscie.powod, kiedy: wyjscie.kiedy, razy };
}

/** Komentarz automatu przy zdjęciu `scal` z wyrzuconego PR. */
export function komentarzWyrzucenia({ powod, kiedy, razy, zAutomatu = true }) {
  const czysty = widoczne(powod).replaceAll('::', ': :');
  const opis = POWODY_WYRZUCENIA[powod] ?? `powód z GitHuba: ${czysty}`;
  const dalej = !zAutomatu
    ? 'Ten PR wpisuje do kolejki nie automat, tylko droga z AGENTS.md (scal-pr.sh po zgodzie właściciela, bramka nocy albo właściciel): ponowny wpis tą samą drogą, po naprawie (konflikt z main: scal main do gałęzi).'
    : razy >= NAJWIECEJ_WYRZUCEN
      ? `To już ${razy}. wyrzucenie od ostatniego pushu, więc nie wpiszę go ponownie: potrzebny jest push na tej samej gałęzi z naprawą (konflikt z main: scal main do gałęzi; czerwony test w grupie: napraw go albo zgłoś jako niestabilny).`
      : 'Gdy wszystkie kontrole PR są zielone, a konfliktu z main nie ma, wpiszę go jeszcze raz (jedna ponowna próba, np. po niestabilnym teście). Konflikt z main: scal main do gałęzi.';
  return [
    `Automat scalania: kolejka wyrzuciła ten PR (${widoczne(kiedy)}) bez nowego pushu: ${opis}. Zdejmuję etykietę \`scal\`, żeby PR nie wisiał po cichu.`,
    '',
    dalej,
  ].join('\n');
}

/** Powód z listy plików i recenzji PR (maszyneria, prośba o zmiany) albo null. */
export function powodZmian(pliki, recenzje) {
  const maszyneria = pliki.find((p) => [p.filename, p.previous_filename].some((n) => n && MASZYNERIA.some((w) => pasujeDoWzorca(w, n))));
  if (maszyneria) return `maszyneria filtra (${maszyneria.filename}): scala agent drogą z AGENTS.md`;
  const ostatnia = new Map();
  for (const r of recenzje) if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) ostatnia.set(r.user?.login, r.state);
  if ([...ostatnia.values()].includes('CHANGES_REQUESTED')) return 'prośba o zmiany w recenzji';
  return null;
}

/**
 * Decyzja dla jednego PR: { numer, sha, scal: boolean, powod }.
 * `kontrole`: { przebiegi, statusy } dla SHA głowy; `wymagane`: nazwy kontroli z rulesetu.
 */
export function decyzja(pr, repo, kontrole, wymagane) {
  const komplet = [...new Set([...wymagane, ...ZAWSZE_WYMAGANE])];
  const wyrzucenia = kontrole.wyrzucenia ?? 0;
  const powod =
    powodPR(pr, repo) ??
    (wyrzucenia >= NAJWIECEJ_WYRZUCEN ? `kolejka wyrzuciła PR ${wyrzucenia} razy od ostatniego pushu: czeka na push z naprawą` : null) ??
    powodZmian(kontrole.pliki ?? [], kontrole.recenzje ?? []) ??
    powodKontroli(kontrole.przebiegi, kontrole.statusy, komplet, kontrole.runy ?? []);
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

async function graphql(token, query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const dane = await res.json().catch(() => ({}));
  if (!res.ok || dane.errors) throw new Error(`GraphQL: ${(dane.errors ?? []).map((e) => e.message).join('; ') || res.status}`);
  return dane.data;
}

async function wKolejce(pr, token) {
  const dane = await graphql(token, 'query($id: ID!) { node(id: $id) { ... on PullRequest { mergeQueueEntry { id } } } }', { id: pr.node_id });
  return Boolean(dane.node?.mergeQueueEntry);
}

const OS_CZASU = `query($id: ID!) { node(id: $id) { ... on PullRequest {
  mergeQueueEntry { id }
  timelineItems(last: 100, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT, LABELED_EVENT, PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT]) {
    nodes { __typename
      ... on AddedToMergeQueueEvent { createdAt }
      ... on RemovedFromMergeQueueEvent { createdAt reason }
      ... on LabeledEvent { createdAt label { name } }
      ... on PullRequestCommit { commit { committedDate } }
      ... on HeadRefForcePushedEvent { createdAt }
    } } } } }`;

/** Stan kolejki i oś czasu PR (U9). */
async function osCzasu(pr, token) {
  const dane = await graphql(token, OS_CZASU, { id: pr.node_id });
  return { wKolejce: Boolean(dane.node?.mergeQueueEntry), zdarzenia: zdarzeniaZOsiCzasu(dane.node?.timelineItems?.nodes) };
}

/** U9: PR z `scal` wyrzucony z kolejki bez pushu: zdejmuje etykietę i pisze komentarz. Zwraca linię logu albo null. */
async function sprzatnijWyrzucony(krotki, repo, czytaj, pisz) {
  const etykiety = (krotki.labels ?? []).map((l) => l.name);
  if (!etykiety.includes(ETYKIETA_SCAL)) return null;
  const { wKolejce, zdarzenia } = await osCzasu(krotki, czytaj);
  const w = ocenWyrzucenie({ etykiety, wKolejce, zdarzenia });
  if (!w.wyrzucony) return null;
  if (!pisz) return `#${krotki.number}: wyrzucony z kolejki (${w.powod}), ale brak sekretu AUTOMAT_SCALANIA_TOKEN: scal zostaje`;
  // Czy automat sam wpisze PR ponownie: te same warunki co przy wpisie, bez etykiety `scal`.
  const bezScal = { ...krotki, labels: (krotki.labels ?? []).filter((l) => l.name !== ETYKIETA_SCAL) };
  const pliki = powodPR(bezScal, repo) ? [] : await strony(`/repos/${repo}/pulls/${krotki.number}/files`, czytaj);
  const zAutomatu = !powodPR(bezScal, repo) && !powodZmian(pliki, []);
  await gh(`/repos/${repo}/issues/${krotki.number}/comments`, pisz, { metoda: 'POST', cialo: { body: komentarzWyrzucenia({ ...w, zAutomatu }) } });
  await gh(`/repos/${repo}/issues/${krotki.number}/labels/${ETYKIETA_SCAL}`, pisz, { metoda: 'DELETE' });
  return `#${krotki.number}: wyrzucony z kolejki (${w.powod}, ${w.razy}. raz od pushu): zdjęta etykieta scal, komentarz z powodem`;
}

async function wpiszDoKolejki(pr, token) {
  await graphql(
    token,
    'mutation($id: ID!, $sha: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $sha}) { mergeQueueEntry { state } } }',
    { id: pr.node_id, sha: pr.head.sha },
  );
}

async function ocenJeden(numer, repo, czytaj, wymagane) {
  const pr = await gh(`/repos/${repo}/pulls/${numer}`, czytaj);
  const sha = pr.head.sha;
  const [przebiegi, statusy, runy, pliki, recenzje, os] = await Promise.all([
    strony(`/repos/${repo}/commits/${sha}/check-runs`, czytaj, 'check_runs'),
    gh(`/repos/${repo}/commits/${sha}/status`, czytaj).then((s) => s.statuses ?? []),
    strony(`/repos/${repo}/actions/runs?head_sha=${sha}`, czytaj, 'workflow_runs'),
    strony(`/repos/${repo}/pulls/${numer}/files`, czytaj),
    strony(`/repos/${repo}/pulls/${numer}/reviews`, czytaj),
    osCzasu(pr, czytaj),
  ]);
  const { razy: wyrzucenia } = ocenWyrzucenie({ zdarzenia: os.zdarzenia });
  return { pr, d: decyzja(pr, repo, { przebiegi, statusy, runy, pliki, recenzje, wyrzucenia }, wymagane) };
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const czytaj = process.env.GITHUB_TOKEN;
  const pisz = process.env.AUTOMAT_SCALANIA_TOKEN;
  const wymagane = await wymaganeKontrole(repo, czytaj);
  const otwarte = await strony(`/repos/${repo}/pulls?state=open&base=main`, czytaj);
  const linie = [];
  for (const krotki of otwarte) {
    // U9: najpierw PR z `scal`, który kolejka wyrzuciła bez pushu (każda gałąź, także nocna).
    try {
      const sprzatanie = await sprzatnijWyrzucony(krotki, repo, czytaj, pisz);
      if (sprzatanie) {
        linie.push(sprzatanie);
        continue;
      }
    } catch (blad) {
      linie.push(`#${krotki.number}: BŁĄD przy sprawdzaniu wyrzucenia z kolejki: ${blad.message}`);
      process.exitCode = 1;
      continue;
    }
    // Wstępnie na liście (bez mergeable_state); pełny odczyt tylko dla kandydatów.
    const wstepny = powodPR(krotki, repo);
    if (wstepny) {
      linie.push(`#${krotki.number}: pomijam (${wstepny})`);
      continue;
    }
    try {
      const { pr, d } = await ocenJeden(krotki.number, repo, czytaj, wymagane);
      if (!d.scal) {
        linie.push(`#${pr.number}: czeka (${d.powod})`);
        continue;
      }
      if (!pisz) {
        linie.push(`#${pr.number}: GOTOWY, ale brak sekretu AUTOMAT_SCALANIA_TOKEN: nic nie robię`);
        continue;
      }
      if (!(await wKolejce(pr, czytaj))) await wpiszDoKolejki(pr, pisz);
      await gh(`/repos/${repo}/issues/${pr.number}/labels`, pisz, { metoda: 'POST', cialo: { labels: [ETYKIETA_SCAL] } });
      linie.push(`#${pr.number}: w kolejce, etykieta scal (${d.sha.slice(0, 7)})`);
    } catch (blad) {
      linie.push(`#${krotki.number}: BŁĄD: ${blad.message}`);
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
