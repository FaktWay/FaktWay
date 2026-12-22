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
// zdejmuje wtedy `scal` i pisze komentarz z powodem z GitHuba i znacznikiem
// SHA głowy. Po pierwszym wyrzuceniu z powodu technicznego wpisze PR jeszcze
// raz przy komplecie zielonych kontroli; po drugim na tym samym commicie albo
// po innym powodzie (ręczne wyjęcie, nieznany) już nie (bez pętli
// wpis–wyrzucenie): czeka na push albo człowieka.
//
// Anulowana kontrola (#1197): GitHub potrafi wziąć anulowany przebieg za wynik wymaganej
// kontroli mimo nowszego zielonego i odmówić wpisu. Gdy nic nie jest w toku, automat
// pisze o tym w logu i w komentarzu (raz na anulowany przebieg) i idzie do następnego
// PR. Sam nie ponawia: to wymagałoby zapisu Actions, którego nie ma.
//
// STOP (decyzja właściciela z 21.12.2026, docs/runbooks/stop-srodowiska-prob.md):
// gdy plik `STOP` leży na `main` (czerwona noc), automat wpisuje do kolejki tylko
// PR z gałęzi `naprawa/*` (naprawa i usunięcie STOP) i `stop/*` (zapis STOP).
// Reszta czeka z powodem i wchodzi sama po scaleniu naprawy. Błąd odczytu STOP
// to nie „brak STOP”: automat traktuje go jak STOP i kończy kodem 1.
//
// Kod wyjścia: 0 dobrze (także „nic do zrobienia”), 1 błąd API.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { pasujeDoWzorca } from '../filtr/mapa.mjs';
import { MASZYNERIA } from '../filtr/straz.mjs';

export const ETYKIETA_SCAL = 'scal';
const BLOKUJACE_ETYKIETY = ['wstrzymaj', ETYKIETA_SCAL, 'nocny:stop'];
const POZA_AUTOMATEM = ['agent/nocny-', 'renovate/'];
/** Gałęzie, które automat wpisuje także wtedy, gdy na `main` leży `STOP`. */
export const DOZWOLONE_PRZY_STOP = ['naprawa/', 'stop/'];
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
// Budziki automatu: job „Automat scalania: obudź po CI” na końcu ci.yml, job
// „Automat scalania: obudź po recenzji” w recenzja-ai.yml (U12) i job „Automat
// scalania: obudź po pełnym E2E” na końcu e2e-noc.yml. Bywają jeszcze
// w toku, gdy automat, którego obudziły, startuje, a ich porażka nie mówi nic
// o PR. Automat pomija je, ale tylko z ich własnego zdarzenia i pliku.
const BUDZIKI = new Map([
  ['Automat scalania: obudź po CI', 'pull_request:.github/workflows/ci.yml'],
  ['Automat scalania: obudź po recenzji', 'pull_request_target:.github/workflows/recenzja-ai.yml'],
  ['Automat scalania: obudź po pełnym E2E', 'pull_request:.github/workflows/e2e-noc.yml'],
]);

const bezBudzikow = (przebiegi, poSuite) => przebiegi.filter((p) => !(BUDZIKI.has(p.name) && zrodlo(p, poSuite) === BUDZIKI.get(p.name)));

export function powodKontroli(wszystkie, statusy, wymagane, runy = []) {
  const poSuite = new Map(runy.map((r) => [r.check_suite_id, r]));
  const przebiegi = bezBudzikow(wszystkie, poSuite);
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

/**
 * Kontrole, których ostatni przebieg jest anulowany, gdy poza nimi wszystko jest zielone
 * i nic nie jest w toku. Inaczej pusta lista: na przebieg w toku automat czeka, a przy
 * czerwonej kontroli potrzebna jest naprawa, nie ponowienie. Obejmuje też kontrole
 * niewymagane: `powodKontroli` od początku wpuszcza PR tylko z kompletem zielonych,
 * więc każda anulowana już wcześniej zatrzymywała PR, tylko bez słowa w PR.
 */
export function anulowaneKontrole(wszystkie, statusy, wymagane, runy = []) {
  const przebiegi = bezBudzikow(wszystkie, new Map(runy.map((r) => [r.check_suite_id, r])));
  const anulowane = [...ostatniePrzebiegi(przebiegi).values()].filter((p) => p.conclusion === 'cancelled');
  // Zgłaszam tylko to, co naprawdę blokuje: PR, który może wejść, nigdy nie trafia na tę listę.
  if (anulowane.length === 0 || powodKontroli(przebiegi, statusy, wymagane, runy) === null) return [];
  const bezNich = przebiegi.map((p) => (anulowane.includes(p) ? { ...p, conclusion: 'success' } : p));
  return powodKontroli(bezNich, statusy, wymagane, runy) === null ? anulowane : [];
}

/** Nazwy anulowanych wymaganych kontroli z odmowy wpisu do kolejki; inna albo mieszana odmowa daje pustą listę. */
export function anulowaneZOdmowy(tekst) {
  const kontrole = [...String(tekst).matchAll(/Required status check "([^"]+)" is (\w+)/g)];
  return kontrole.every((m) => /^cancell?ed$/.test(m[2])) ? kontrole.map((m) => m[1]) : [];
}

const znacznikAnulowanej = (sha, id) => `<!-- automat-scalania: anulowana ${sha} ${id} -->`;

/** Komentarz o anulowanych kontrolach; `kontrole`: [{ id, name, runId }]. */
export function komentarzAnulowanej({ sha, kontrole }) {
  // Nazwa kontroli może pochodzić z workflowu dodanego w PR: bez markdownu i wzmianek.
  const nazwy = kontrole.map((k) => `„${widoczne(k.name).replace(/[`<>@[\]]/g, '?')}”`).join(', ');
  const przebiegi = [...new Set(kontrole.map((k) => k.runId).filter(Number.isInteger))];
  return [
    `Automat scalania: nie wpisuję tego PR do kolejki, bo kontrola jest anulowana: ${nazwy}. Nic nie jest już w toku, więc sama się nie dokończy. To nie jest czerwony wynik: nie ma czego naprawiać w kodzie.`,
    '',
    przebiegi.length > 0
      ? `Ponów ją, bez nowego pushu: ${przebiegi.map((id) => `\`gh run rerun ${id}\``).join(', ')}. Gdy będzie zielona, wpiszę PR sam.`
      : 'Ponów ją przyciskiem Re-run przy tej kontroli, bez nowego pushu. Gdy będzie zielona, wpiszę PR sam.',
    '',
    ...kontrole.map((k) => znacznikAnulowanej(sha, k.id)),
  ].join('\n');
}

/** Powód, dla którego PR nie podlega automatowi, albo null. */
export function powodPR(pr, repo, { stop = false } = {}) {
  if (pr.state !== 'open') return 'PR nie jest otwarty';
  if (pr.draft) return 'szkic';
  if (pr.base?.ref !== 'main') return `baza ${pr.base?.ref}, nie main`;
  if (pr.head?.repo?.full_name !== repo) return 'gałąź z forka';
  const galaz = pr.head?.ref ?? '';
  const poza = POZA_AUTOMATEM.find((prefiks) => galaz.startsWith(prefiks));
  if (poza) return `gałąź ${poza}* poza automatem`;
  if (stop && !DOZWOLONE_PRZY_STOP.some((prefiks) => galaz.startsWith(prefiks))) {
    return 'STOP na main: automat wpisuje tylko naprawa/* i stop/*, ten PR wejdzie po usunięciu STOP';
  }
  const etykiety = (pr.labels ?? []).map((l) => l.name);
  const blokujaca = BLOKUJACE_ETYKIETY.find((e) => etykiety.includes(e));
  if (blokujaca) return `etykieta ${blokujaca}`;
  if (pr.mergeable_state === 'dirty') return 'konflikt z main';
  return null;
}

// ── U9: wyrzucenie z kolejki ───────────────────────────────────────────

/** Ile wyrzuceń na tym samym commicie głowy zatrzymuje ponowny wpis. */
export const NAJWIECEJ_WYRZUCEN = 2;
const POWODY_WYRZUCENIA = {
  failed_checks: 'czerwona kontrola w grupie kolejki (PR razem z main)',
  merge_conflict: 'konflikt z main',
  timed_out: 'kontrole grupy nie skończyły się w czasie',
  manually_removed: 'ktoś wyjął PR z kolejki ręcznie',
  invalid_merge_commit: 'GitHub nie złożył commitu grupy',
};
// Ponowny wpis tylko po znanych powodach technicznych (lista dozwolonych). Każdy inny
// albo nieznany powód (np. ręczne wyjęcie, `manually_removed`) to decyzja człowieka.
const POWODY_TECHNICZNE = new Set(['failed_checks', 'timed_out', 'merge_conflict']);
export const powodTechniczny = (powod) => POWODY_TECHNICZNE.has(String(powod ?? '').toLowerCase());
// Push na PR w kolejce wyjmuje go z kolejki, a `scal` zdejmuje asynchronicznie
// scalanie-etykieta.mjs: automat czeka, zanim uzna wyjście za wyrzucenie bez pushu.
export const ODCZEKAJ_MS = 10 * 60 * 1000;
// Znacznik w komentarzu automatu: SHA głowy i powód (tylko [a-z_]). Licznik wyrzuceń
// to liczba takich komentarzy dla bieżącego SHA, więc push z naprawą go zeruje.
const ZNACZNIK = /<!-- automat-scalania: wyrzucony ([0-9a-f]{40}) ([a-z_]+) -->/g;
const AUTORZY_ZNACZNIKA = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** Węzły `timelineItems` z GraphQL → zdarzenia { typ, kiedy, powod?, etykieta? } (typ: dodany, usuniety, etykieta). */
export function zdarzeniaZOsiCzasu(wezly = []) {
  const wynik = [];
  for (const w of Array.isArray(wezly) ? wezly : []) {
    if (w?.__typename === 'AddedToMergeQueueEvent') wynik.push({ typ: 'dodany', kiedy: w.createdAt });
    else if (w?.__typename === 'RemovedFromMergeQueueEvent') wynik.push({ typ: 'usuniety', kiedy: w.createdAt, powod: String(w.reason ?? '') });
    else if (w?.__typename === 'LabeledEvent') wynik.push({ typ: 'etykieta', kiedy: w.createdAt, etykieta: w.label?.name });
  }
  return wynik.filter((z) => typeof z.kiedy === 'string');
}

/**
 * Czy PR z `scal` wypadł z kolejki bez nowego pushu. Push zawsze zdejmuje `scal`
 * (scripts/ci/scalanie-etykieta.mjs), więc `scal` znaczy: od etykiety pushu nie było.
 * Wyrzucony: nie ma go w kolejce, a ostatnie wyjście z kolejki (inne niż scalenie)
 * jest późniejsze od ostatniego wpisu i ostatniej etykiety `scal` (inaczej to wyścig
 * z „Scalaniem na etykietę”).
 */
export function ocenWyrzucenie({ etykiety = [], wKolejce = false, zdarzenia = [], teraz = null }) {
  const nic = { wyrzucony: false, powod: null, kiedy: null };
  if (!etykiety.includes(ETYKIETA_SCAL) || wKolejce) return nic;
  const ostatni = (warunek) => zdarzenia.filter(warunek).reduce((max, z) => (z.kiedy > max ? z.kiedy : max), '');
  const wyjscie = zdarzenia.filter((z) => z.typ === 'usuniety').sort((x, y) => (x.kiedy < y.kiedy ? -1 : 1)).at(-1);
  if (!wyjscie || wyjscie.powod === 'merged') return nic;
  const pozniej = [ostatni((z) => z.typ === 'dodany'), ostatni((z) => z.typ === 'etykieta' && z.etykieta === ETYKIETA_SCAL)];
  if (pozniej.some((kiedy) => kiedy >= wyjscie.kiedy)) return nic;
  if (teraz && teraz.getTime() - Date.parse(wyjscie.kiedy) < ODCZEKAJ_MS) return nic;
  return { wyrzucony: true, powod: wyjscie.powod, kiedy: wyjscie.kiedy };
}

/**
 * Wyrzucenia dla commitu `sha` ze znaczników w komentarzach automatu. Liczą się tylko
 * komentarze członków repo (PAT automatu to konto właściciela): znacznik w obcym
 * komentarzu niczego nie zmienia. `recznie`: ktoś wyjął PR z kolejki ręcznie.
 */
export function wyrzuceniaZKomentarzy(komentarze = [], sha = '') {
  let razy = 0;
  let recznie = false;
  for (const k of Array.isArray(komentarze) ? komentarze : []) {
    if (!AUTORZY_ZNACZNIKA.has(k?.author_association) || typeof k.body !== 'string') continue;
    for (const [, shaZnacznika, powod] of k.body.matchAll(ZNACZNIK)) {
      if (shaZnacznika !== sha) continue;
      razy++;
      if (!powodTechniczny(powod)) recznie = true;
    }
  }
  return { razy, recznie };
}

/** Komentarz automatu po zdjęciu `scal` z wyrzuconego PR; `razy` liczy to wyrzucenie. */
export function komentarzWyrzucenia({ powod, kiedy, razy, sha, zAutomatu = true, czekaNaStop = false }) {
  const czysty = widoczne(powod).replaceAll('::', ': :');
  const opis = POWODY_WYRZUCENIA[powod] ?? `powód z GitHuba: ${czysty}`;
  let dalej;
  if (!zAutomatu) {
    dalej = 'Ten PR wpisuje do kolejki nie automat, tylko droga z AGENTS.md (scal-pr.sh po zgodzie właściciela, bramka nocy albo właściciel): ponowny wpis tą samą drogą, po naprawie (konflikt z main: scal main do gałęzi).';
  } else if (czekaNaStop && powodTechniczny(powod) && razy < NAJWIECEJ_WYRZUCEN) {
    dalej = 'Na main leży STOP (czerwona noc), więc teraz wpisuję do kolejki tylko naprawa/* i stop/*. Ten PR wpiszę jeszcze raz sam po usunięciu STOP, gdy wszystkie kontrole będą zielone, a konfliktu z main nie będzie.';
  } else if (!powodTechniczny(powod)) {
    dalej = 'To nie jest znany powód techniczny (np. ręczne wyjęcie z kolejki to decyzja człowieka), więc nie wpiszę go ponownie na tym commicie. Ponowny wpis: etykieta `scal` od człowieka albo push z poprawką.';
  } else if (razy >= NAJWIECEJ_WYRZUCEN) {
    dalej = `To już ${razy}. wyrzucenie na tym commicie, więc nie wpiszę go ponownie: potrzebny jest push na tej samej gałęzi z naprawą (konflikt z main: scal main do gałęzi; czerwony test w grupie: napraw go albo zgłoś jako niestabilny).`;
  } else {
    dalej = 'Gdy wszystkie kontrole PR są zielone, a konfliktu z main nie ma, wpiszę go jeszcze raz (jedna ponowna próba, np. po niestabilnym teście). Konflikt z main: scal main do gałęzi.';
  }
  const kodPowodu = /^[a-z_]+$/.test(String(powod).toLowerCase()) ? String(powod).toLowerCase() : 'inny';
  const znacznik = /^[0-9a-f]{40}$/.test(String(sha)) ? `\n\n<!-- automat-scalania: wyrzucony ${sha} ${kodPowodu} -->` : '';
  return [
    `Automat scalania: kolejka wyrzuciła ten PR (${widoczne(kiedy)}) bez nowego pushu: ${opis}. Etykieta \`scal\` zdjęta, żeby PR nie wisiał po cichu.`,
    '',
    dalej,
  ].join('\n') + znacznik;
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
 * Decyzja dla jednego PR: { numer, sha, scal: boolean, powod, anulowane }.
 * `anulowane`: kontrole do ponowienia, gdy tylko one zatrzymują PR (anulowaneKontrole).
 * `kontrole`: { przebiegi, statusy } dla SHA głowy; `wymagane`: nazwy kontroli z rulesetu.
 */
export function decyzja(pr, repo, kontrole, wymagane) {
  const komplet = [...new Set([...wymagane, ...ZAWSZE_WYMAGANE])];
  const { razy = 0, recznie = false } = kontrole.wyrzucenia ?? {};
  const powodWyrzucen = recznie
    ? 'wyjęty z kolejki ręcznie na tym commicie: wpisze go człowiek (etykieta scal) albo push'
    : razy >= NAJWIECEJ_WYRZUCEN
      ? `kolejka wyrzuciła PR ${razy} razy na tym commicie: czeka na push z naprawą`
      : null;
  const pozaKontrolami =
    powodPR(pr, repo, { stop: kontrole.stop === true }) ??
    powodWyrzucen ??
    powodZmian(kontrole.pliki ?? [], kontrole.recenzje ?? []);
  const dane = [kontrole.przebiegi, kontrole.statusy, komplet, kontrole.runy ?? []];
  const powod = pozaKontrolami ?? powodKontroli(...dane);
  const anulowane = pozaKontrolami ? [] : anulowaneKontrole(...dane);
  return { numer: pr.number, sha: pr.head?.sha, scal: powod === null, powod: powod ?? 'komplet zielonych kontroli', anulowane };
}

// ── GitHub API ───────────────────────────────────────────────────────────

/** Błąd odpowiedzi GitHub API z kodem HTTP (`status`). */
export class BladApi extends Error {
  constructor(status, metoda, sciezka) {
    super(`GitHub API ${status} ${metoda} ${sciezka}`);
    this.status = status;
  }
}

export async function gh(sciezka, token, { metoda = 'GET', cialo } = {}) {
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
  if (!res.ok) throw new BladApi(res.status, metoda, sciezka);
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
  timelineItems(last: 100, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT, LABELED_EVENT]) {
    nodes { __typename
      ... on AddedToMergeQueueEvent { createdAt }
      ... on RemovedFromMergeQueueEvent { createdAt reason }
      ... on LabeledEvent { createdAt label { name } }
    } } } } }`;

/** Stan kolejki i oś czasu PR (U9). */
async function osCzasu(pr, token) {
  const dane = await graphql(token, OS_CZASU, { id: pr.node_id });
  return { wKolejce: Boolean(dane.node?.mergeQueueEntry), zdarzenia: zdarzeniaZOsiCzasu(dane.node?.timelineItems?.nodes) };
}

/** U9: PR z `scal` wyrzucony z kolejki bez pushu: zdejmuje etykietę, potem pisze komentarz. Zwraca linię logu albo null. */
async function sprzatnijWyrzucony(krotki, repo, czytaj, pisz, stop) {
  const etykiety = (krotki.labels ?? []).map((l) => l.name);
  if (!etykiety.includes(ETYKIETA_SCAL)) return null;
  const { wKolejce, zdarzenia } = await osCzasu(krotki, czytaj);
  const w = ocenWyrzucenie({ etykiety, wKolejce, zdarzenia, teraz: new Date() });
  if (!w.wyrzucony) return null;
  if (!pisz) return `#${krotki.number}: wyrzucony z kolejki (${w.powod}), ale brak sekretu AUTOMAT_SCALANIA_TOKEN: scal zostaje`;
  const sha = krotki.head?.sha ?? '';
  const komentarze = await strony(`/repos/${repo}/issues/${krotki.number}/comments`, czytaj);
  const razy = wyrzuceniaZKomentarzy(komentarze, sha).razy + 1;
  // Czy automat sam wpisze PR ponownie: te same warunki co przy wpisie, bez etykiety `scal`.
  const bezScal = { ...krotki, labels: (krotki.labels ?? []).filter((l) => l.name !== ETYKIETA_SCAL) };
  // Bez STOP: STOP tylko odkłada ponowny wpis, nie zmienia tego, kto wpisuje PR.
  const poza = powodPR(bezScal, repo);
  const pliki = poza ? [] : await strony(`/repos/${repo}/pulls/${krotki.number}/files`, czytaj);
  const zAutomatu = !poza && !powodZmian(pliki, []);
  const czekaNaStop = zAutomatu && powodPR(bezScal, repo, { stop }) !== null;
  // Najpierw etykieta: gdy komentarz się nie uda, następny przebieg go nie powieli (PR bez `scal`).
  await gh(`/repos/${repo}/issues/${krotki.number}/labels/${ETYKIETA_SCAL}`, pisz, { metoda: 'DELETE' });
  await gh(`/repos/${repo}/issues/${krotki.number}/comments`, pisz, { metoda: 'POST', cialo: { body: komentarzWyrzucenia({ ...w, razy, sha, zAutomatu, czekaNaStop }) } });
  return `#${krotki.number}: wyrzucony z kolejki (${w.powod}, ${razy}. raz na tym commicie): zdjęta etykieta scal, komentarz z powodem`;
}

/**
 * Czy `STOP` leży na `main`: { stop, blad }. Plik jest (200): STOP. 404: GitHub
 * odpowiada tak też wtedy, gdy token nie ma dostępu do treści repo, więc brak
 * STOP liczy się dopiero po udanym kontrolnym odczycie `AGENTS.md` z `main`
 * (plik, który zawsze jest). Każdy inny błąd, także kontrolnego odczytu: STOP
 * z opisem błędu (fail-closed: bez odczytu nie wiadomo, czy wolno).
 * `pobierz` jak `gh` (domyślnie `gh`, które woła globalne `fetch`).
 */
export async function stopNaMain(repo, token, pobierz = gh) {
  try {
    await pobierz(`/repos/${repo}/contents/STOP?ref=main`, token);
    return { stop: true, blad: null };
  } catch (blad) {
    if (!(blad instanceof BladApi) || blad.status !== 404) return { stop: true, blad: blad.message };
  }
  try {
    await pobierz(`/repos/${repo}/contents/AGENTS.md?ref=main`, token);
    return { stop: false, blad: null };
  } catch (blad) {
    return { stop: true, blad: `kontrolny odczyt AGENTS.md: ${blad.message}` };
  }
}

async function wpiszDoKolejki(pr, token) {
  await graphql(
    token,
    'mutation($id: ID!, $sha: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $sha}) { mergeQueueEntry { state } } }',
    { id: pr.node_id, sha: pr.head.sha },
  );
}

/**
 * Anulowana kontrola zatrzymuje PR: komentarz (raz na anulowany przebieg) i linia logu.
 * `stan`: { przebiegi, runy, komentarze } z ocenJeden.
 */
async function zglosAnulowane(pr, repo, pisz, anulowane, stan) {
  const { sha } = pr.head;
  const kontrole = anulowane.map((p) => ({ id: p.id, name: p.name, runId: stan.runy.find((r) => r.check_suite_id === p.check_suite?.id)?.id }));
  const znane = stan.komentarze.filter((k) => AUTORZY_ZNACZNIKA.has(k?.author_association) && typeof k.body === 'string').map((k) => k.body);
  const nowe = kontrole.some((k) => !znane.some((tekst) => tekst.includes(znacznikAnulowanej(sha, k.id))));
  if (nowe && pisz) await gh(`/repos/${repo}/issues/${pr.number}/comments`, pisz, { metoda: 'POST', cialo: { body: komentarzAnulowanej({ sha, kontrole }) } });
  const ponow = [...new Set(kontrole.map((k) => k.runId).filter(Number.isInteger))].map((id) => `gh run rerun ${id}`).join(', ');
  const nazwy = kontrole.map((k) => `„${widoczne(k.name).replaceAll('::', ': :')}”`).join(', ');
  return `#${pr.number}: anulowana kontrola ${nazwy}, nic nie jest w toku, PR nie wejdzie do kolejki bez ponowienia (${ponow || 'Re-run w GitHubie'})${nowe && pisz ? ', komentarz w PR' : ''}`;
}

async function ocenJeden(numer, repo, czytaj, wymagane, stop) {
  const pr = await gh(`/repos/${repo}/pulls/${numer}`, czytaj);
  const sha = pr.head.sha;
  const [przebiegi, statusy, runy, pliki, recenzje, komentarze] = await Promise.all([
    strony(`/repos/${repo}/commits/${sha}/check-runs`, czytaj, 'check_runs'),
    gh(`/repos/${repo}/commits/${sha}/status`, czytaj).then((s) => s.statuses ?? []),
    strony(`/repos/${repo}/actions/runs?head_sha=${sha}`, czytaj, 'workflow_runs'),
    strony(`/repos/${repo}/pulls/${numer}/files`, czytaj),
    strony(`/repos/${repo}/pulls/${numer}/reviews`, czytaj),
    strony(`/repos/${repo}/issues/${numer}/comments`, czytaj),
  ]);
  const wyrzucenia = wyrzuceniaZKomentarzy(komentarze, sha);
  return { pr, d: decyzja(pr, repo, { przebiegi, statusy, runy, pliki, recenzje, wyrzucenia, stop }, wymagane), stan: { przebiegi, runy, komentarze } };
}

export async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const czytaj = process.env.GITHUB_TOKEN;
  const pisz = process.env.AUTOMAT_SCALANIA_TOKEN;
  const wymagane = await wymaganeKontrole(repo, czytaj);
  const otwarte = await strony(`/repos/${repo}/pulls?state=open&base=main`, czytaj);
  const linie = [];
  const { stop, blad: bladStop } = await stopNaMain(repo, czytaj);
  if (bladStop) {
    linie.push(`Nie wiem, czy STOP leży na main (${bladStop}): traktuję jak STOP, wpisuję tylko naprawa/* i stop/*.`);
    process.exitCode = 1;
  } else if (stop) {
    linie.push('STOP leży na main: wpisuję tylko naprawa/* i stop/*.');
  }
  for (const krotki of otwarte) {
    // U9: najpierw PR z `scal`, który kolejka wyrzuciła bez pushu (każda gałąź, także nocna).
    try {
      const sprzatanie = await sprzatnijWyrzucony(krotki, repo, czytaj, pisz, stop);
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
    const wstepny = powodPR(krotki, repo, { stop });
    if (wstepny) {
      linie.push(`#${krotki.number}: pomijam (${wstepny})`);
      continue;
    }
    try {
      const { pr, d, stan } = await ocenJeden(krotki.number, repo, czytaj, wymagane, stop);
      if (!d.scal) {
        linie.push(d.anulowane.length > 0 ? await zglosAnulowane(pr, repo, pisz, d.anulowane, stan) : `#${pr.number}: czeka (${d.powod})`);
        continue;
      }
      if (!pisz) {
        linie.push(`#${pr.number}: GOTOWY, ale brak sekretu AUTOMAT_SCALANIA_TOKEN: nic nie robię`);
        continue;
      }
      // Ponowny wpis po wyrzuceniu też dostaje `scal`: bez etykiety drugiego wyrzucenia
      // nie dałoby się rozpoznać (ocenWyrzucenie), a licznik po SHA by nie urósł.
      if (!(await wKolejce(pr, czytaj))) {
        try {
          await wpiszDoKolejki(pr, pisz);
        } catch (blad) {
          // GitHub liczy anulowany przebieg mimo nowszego zielonego (#1197). Inna odmowa to dalej błąd.
          const nazwy = anulowaneZOdmowy(blad.message);
          if (nazwy.length === 0) throw blad;
          // Odmowa wymienia jedną kontrolę, a w #1197 anulowane były dwie: zgłaszam wszystkie wymagane naraz.
          // Ponowienie starszego przebiegu jest bezpieczne: kontrole czytają PR z API w chwili biegu,
          // nie z zapisu zdarzenia (tests/unit/anulowana-wymagana-kontrola.test.ts).
          const doPonowienia = new Set([...nazwy, ...wymagane, ...ZAWSZE_WYMAGANE]);
          const anulowane = stan.przebiegi.filter((p) => doPonowienia.has(p.name) && p.conclusion === 'cancelled');
          linie.push(
            anulowane.length > 0
              ? await zglosAnulowane(pr, repo, pisz, anulowane, stan)
              : `#${pr.number}: GitHub odmówił wpisu przez anulowaną kontrolę (${nazwy.join(', ')}), której nie ma już na liście przebiegów: spróbuję w następnym przebiegu`,
          );
          continue;
        }
      }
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
