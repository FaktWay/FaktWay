#!/usr/bin/env node
// Hook PreToolUse Claude Code (Edit, Write, MultiEdit, NotebookEdit, Bash):
// sesja budowniczego nie zmienia ścieżek z list MASZYNERIA i WIEDZA, które zna
// „Filtr: straż” (etap 0, D3; docs/budowa/etap-0.md). Maszynerię zmienia tylko
// sesja na gałęzi `ustawienia/*`, wiedzę tylko na `wzorce/*`, tak samo jak
// straż przyjmuje zgody (GALAZ_ZGODY w straz.mjs, gdy już tam jest).
//
// Listy i prefiksy gałęzi czyta z straz.mjs: jedno źródło prawdy.
// Gałąź to gałąź repozytorium, w którym leży plik (git w jego katalogu; przy
// rebase z head-name). Obowiązuje tylko w repozytorium projektu (ten sam
// --git-common-dir, więc także inne worktree). Gałęzi nie da się ustalić:
// odmowa. Pliki ignorowane przez git są wolne, poza .claude/settings.local.json.
//
// Bash sprawdza tylko oczywiste zapisy (przekierowania, tee, sed -i, cp, mv,
// rm, git checkout/restore, także katalogi nadrzędne) względem katalogu sesji;
// `cd` w poleceniu, skrypty, interpretery i dowiązania nie są widoczne. To
// warstwa ostrzegawcza: prawdziwą bramką jest „Filtr: straż” w CI.
//
// Wejście: JSON hooka na stdin. Wyjście: 0 zgoda, 2 i powód na stderr odmowa,
// 1 błąd (przed-edycja.sh zamienia go na odmowę edycji).

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { pasujeDoWzorca } from './mapa.mjs';
import * as straz from './straz.mjs';

const GALAZ_ZGODY = straz.GALAZ_ZGODY ?? {};
export const LISTY = [
  { nazwa: 'maszynerii', lista: 'MASZYNERIA', wzorce: straz.MASZYNERIA, prefiks: GALAZ_ZGODY[straz.ZGODA_FILTRA] ?? 'ustawienia/' },
  { nazwa: 'wiedzy', lista: 'WIEDZA', wzorce: straz.WIEDZA, prefiks: GALAZ_ZGODY[straz.ZGODA_WIEDZY] ?? 'wzorce/' },
];

const normalna = (wzgledna) => wzgledna.split(sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();

/** Listy, do których należy ścieżka względna (bez rozróżniania wielkości liter; katalog liczy się jak jego zawartość). */
export function listyDlaSciezki(wzgledna) {
  const s = normalna(wzgledna);
  return LISTY.filter((l) => l.wzorce.some((w) => [s, `${s}/_`].some((p) => pasujeDoWzorca(w.toLowerCase(), p))));
}

/** Listy z wzorcem albo chronionym podkatalogiem na dysku pod katalogiem (Bash: `rm -rf scripts`). */
function listyPodKatalogiem(wzgledna, pelna) {
  const s = normalna(wzgledna);
  const podkatalogi = [];
  for (const kolejka = [pelna]; kolejka.length > 0 && podkatalogi.length < 5000; ) {
    const katalog = kolejka.shift();
    let wpisy = [];
    try {
      wpisy = readdirSync(katalog, { withFileTypes: true });
    } catch {}
    for (const w of wpisy) {
      if (!w.isDirectory() || w.name === 'node_modules' || w.name === '.git') continue;
      podkatalogi.push(join(katalog, w.name));
      kolejka.push(join(katalog, w.name));
    }
  }
  const pod = podkatalogi.map((k) => join(wzgledna, relative(pelna, k)));
  return LISTY.filter((l) => l.wzorce.some((w) => w.toLowerCase().startsWith(`${s}/`)) || pod.some((k) => listyDlaSciezki(k).includes(l)));
}

// ---------------------------------------------------------------------------
// Bash: cele zapisu

/** Polecenie bez treści here-doc (linie między `<<TAG` a linią `TAG`). */
function bezHeredoc(polecenie) {
  const wynik = [];
  const czekajace = [];
  let pominiete = [];
  for (const linia of polecenie.split('\n')) {
    if (czekajace.length > 0) {
      const { tag, taby } = czekajace[0];
      pominiete.push(linia);
      if ((taby ? linia.replace(/^\t+/, '') : linia) === tag) {
        czekajace.shift();
        if (czekajace.length === 0) pominiete = [];
      }
      continue;
    }
    wynik.push(linia);
    for (const m of linia.matchAll(/(?<!<)<<(?!<)(-?)\s*(['"]?)([\w.-]+)\2/g)) czekajace.push({ tag: m[3], taby: m[1] === '-' });
  }
  // Tag się nie pojawił (np. `$((1<<2))`): to nie here-doc, linie wracają do sprawdzenia.
  return [...wynik, ...pominiete].join('\n');
}

/** Słowa polecenia; przekierowania jako { cel }, separatory jako null. */
function slowa(polecenie) {
  const wynik = [];
  let slowo = null;
  let przekierowanie = false;
  const zamknij = () => {
    if (slowo === null) return;
    wynik.push(przekierowanie ? { cel: slowo } : slowo);
    slowo = null;
    przekierowanie = false;
  };
  for (let i = 0; i < polecenie.length; i++) {
    const z = polecenie[i];
    if (z === "'") {
      const koniec = polecenie.indexOf(z, i + 1);
      const j = koniec === -1 ? polecenie.length : koniec;
      slowo = (slowo ?? '') + polecenie.slice(i + 1, j);
      i = j;
    } else if (z === '"') {
      let tresc = '';
      for (i++; i < polecenie.length && polecenie[i] !== '"'; i++) {
        if (polecenie[i] === '\\' && /["\\$`]/.test(polecenie[i + 1] ?? '')) i++;
        tresc += polecenie[i];
      }
      slowo = (slowo ?? '') + tresc;
    } else if (z === '\\') {
      slowo = (slowo ?? '') + (polecenie[++i] ?? '');
    } else if (z === '>' || (z === '&' && polecenie[i + 1] === '>')) {
      if (slowo !== null && !/^\d+$/.test(slowo)) zamknij();
      slowo = null;
      i += z === '&' ? 1 : 0;
      while (polecenie[i + 1] === '>' || polecenie[i + 1] === '|') i++;
      if (polecenie[i + 1] === '&') {
        // 2>&1: kopia deskryptora, nie plik.
        i++;
        while (/[\d-]/.test(polecenie[i + 1] ?? '')) i++;
        continue;
      }
      przekierowanie = true;
    } else if (/[;&|\n()]/.test(z)) {
      zamknij();
      wynik.push(null);
    } else if (/\s/.test(z)) {
      if (!przekierowanie || slowo !== null) zamknij();
    } else {
      slowo = (slowo ?? '') + z;
    }
  }
  zamknij();
  return wynik;
}

const WSZYSTKIE = new Set(['tee', 'mv', 'rm', 'rmdir', 'touch', 'truncate']);
const OSTATNI = new Set(['cp', 'install', 'ln', 'rsync']);

function celePolecenia(argumenty) {
  const a = [...argumenty];
  while (a.length > 0 && (/^\w+=/.test(a[0]) || ['sudo', 'command', 'env', 'exec'].includes(a[0]))) a.shift();
  const nazwa = (a.shift() ?? '').split('/').pop();
  const zwykle = (lista) => lista.filter((x) => x !== '' && !x.startsWith('-'));
  if (WSZYSTKIE.has(nazwa)) return zwykle(a);
  if (OSTATNI.has(nazwa)) return zwykle(a).slice(-1);
  if ((nazwa === 'sed' || nazwa === 'perl') && a.some((x) => /^-[^-]*i|^--in-place/.test(x))) return zwykle(a);
  if (nazwa === 'git') {
    let katalog = '';
    while (a.length > 0 && a[0].startsWith('-')) {
      if (a[0] === '-C') katalog = join(katalog, a[1] ?? '');
      a.splice(0, ['-C', '-c'].includes(a[0]) ? 2 : 1);
    }
    const podpolecenie = a.shift();
    if (['checkout', 'restore', 'rm', 'mv'].includes(podpolecenie ?? '')) {
      const kreski = a.indexOf('--');
      return zwykle(kreski === -1 ? a : a.slice(kreski + 1)).map((c) => (katalog && !isAbsolute(c) ? join(katalog, c) : c));
    }
  }
  return [];
}

/** Ścieżki, do których polecenie oczywiście pisze (best-effort, bez `/dev/*`). */
export function celeZapisuBash(polecenie) {
  if (typeof polecenie !== 'string') return [];
  const cele = [];
  let argumenty = [];
  for (const s of [...slowa(bezHeredoc(polecenie)), null]) {
    if (s === null) {
      cele.push(...celePolecenia(argumenty));
      argumenty = [];
    } else if (typeof s === 'object') {
      cele.push(s.cel);
    } else {
      argumenty.push(s);
    }
  }
  return cele.filter((c) => c !== '' && !c.startsWith('/dev/'));
}

// ---------------------------------------------------------------------------
// Ocena ścieżki

const bezZmiennychGita = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

function git(katalog, ...args) {
  try {
    return execFileSync('git', ['-C', katalog, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: bezZmiennychGita() }).trim() || null;
  } catch {
    return null;
  }
}

const gitUdany = (katalog, ...args) => spawnSync('git', ['-C', katalog, ...args], { stdio: 'ignore', env: bezZmiennychGita() }).status === 0;

/** Ścieżka bez dowiązań i z wielkością liter z dysku: najbliższy istniejący przodek przez realpath, reszta dopisana. */
function prawdziwa(sciezka) {
  let przodek = sciezka;
  while (!existsSync(przodek) && dirname(przodek) !== przodek) przodek = dirname(przodek);
  return join(realpathSync.native(przodek), relative(przodek, sciezka));
}

function istniejacyKatalog(sciezka) {
  let katalog = sciezka;
  while (!existsSync(katalog) && dirname(katalog) !== katalog) katalog = dirname(katalog);
  return katalog;
}

const wspolnyGit = (katalog) => {
  const d = git(katalog, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return d && existsSync(d) ? realpathSync.native(d) : null;
};

/** Gałąź HEAD; przy rebase (odłączony HEAD) gałąź z rebase-merge/head-name albo rebase-apply/head-name. */
function galazRepo(korzen) {
  const galaz = git(korzen, 'symbolic-ref', '-q', '--short', 'HEAD');
  if (galaz) return galaz;
  const katalogGita = git(korzen, 'rev-parse', '--absolute-git-dir');
  for (const plik of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
    const sciezka = katalogGita && join(katalogGita, plik);
    if (sciezka && existsSync(sciezka)) return readFileSync(sciezka, 'utf8').trim().replace(/^refs\/heads\//, '') || null;
  }
  return null;
}

function odmowa(listy, galaz, wzgledna) {
  const zla = listy.filter((l) => !(galaz && galaz.startsWith(l.prefiks) && galaz.length > l.prefiks.length));
  if (zla.length === 0) return { odmowa: false };
  const co = zla.map((l) => `${l.nazwa} (lista ${l.lista} w scripts/filtr/straz.mjs)`).join(' i ');
  const gdzie = zla.map((l) => `${l.prefiks}*`).join(' albo ');
  const stan = galaz ? `Ta sesja jest na gałęzi ${galaz}.` : 'Nie da się ustalić gałęzi (odłączony HEAD albo katalog bez gita), więc zmiana jest zablokowana.';
  return {
    odmowa: true,
    powod: `${wzgledna.split(sep).join('/')} to ścieżka ${co}; zmień ją w osobnej sesji ustawiacza na gałęzi ${gdzie}. ${stan}`,
  };
}

/** @returns {{ odmowa: false } | { odmowa: true, powod: string }} */
export function ocenSciezke(sciezka, { cwd, projekt, bash = false }) {
  const pelna = prawdziwa(resolve(cwd ?? projekt ?? process.cwd(), sciezka));
  const zrodlo = projekt || cwd;
  const projektowy = zrodlo && existsSync(zrodlo) ? wspolnyGit(zrodlo) : null;
  const katalogBash = bash && existsSync(pelna) && statSync(pelna).isDirectory();
  // Bash na korzeniu repo projektu (`rm -rf .`, `git checkout main -- .`, worktree): wszystkie listy.
  const topCelu = katalogBash ? git(pelna, 'rev-parse', '--show-toplevel') : null;
  if (topCelu && realpathSync.native(topCelu) === pelna) {
    if (projektowy && projektowy !== wspolnyGit(pelna)) return { odmowa: false };
    return odmowa(LISTY, galazRepo(pelna), relative(prawdziwa(resolve(cwd ?? pelna)), pelna) || '.');
  }
  // Git od katalogu nadrzędnego pliku.
  const top = git(istniejacyKatalog(dirname(pelna)), 'rev-parse', '--show-toplevel');
  if (top && projektowy && projektowy !== wspolnyGit(top)) return { odmowa: false };
  const korzen = top ? realpathSync.native(top) : zrodlo ? prawdziwa(resolve(zrodlo)) : null;
  if (!korzen) return { odmowa: false };
  const wzgledna = relative(korzen, pelna);
  if (wzgledna.startsWith('..') || isAbsolute(wzgledna)) return { odmowa: false };
  if (wzgledna === '') return bash ? odmowa(LISTY, null, '.') : { odmowa: false };
  // Plik ignorowany przez git nie trafi do PR; settings.local.json może wyłączyć hooki, więc zostaje chroniony.
  if (top && normalna(wzgledna) !== '.claude/settings.local.json' && gitUdany(korzen, 'check-ignore', '-q', '--', wzgledna)) return { odmowa: false };
  const listy = [...new Set([...listyDlaSciezki(wzgledna), ...(katalogBash ? listyPodKatalogiem(wzgledna, pelna) : [])])];
  if (listy.length === 0) return { odmowa: false };
  return odmowa(listy, top ? galazRepo(korzen) : null, wzgledna);
}

/** Bash: ~, $HOME, $PWD, $CLAUDE_PROJECT_DIR (także w klamrach). */
function rozwin(sciezka, { cwd, projekt }) {
  const wartosci = { HOME: homedir(), PWD: cwd ?? '', CLAUDE_PROJECT_DIR: projekt ?? '' };
  return sciezka
    .replace(/^~(?=\/|$)/, homedir())
    .replace(/\$(?:\{(HOME|PWD|CLAUDE_PROJECT_DIR)\}|(HOME|PWD|CLAUDE_PROJECT_DIR)(?!\w))/g, (_, a, b) => wartosci[a ?? b]);
}

export function ocenWejscie(wejscie, projekt) {
  const dane = wejscie?.tool_input ?? {};
  const cwd = typeof wejscie?.cwd === 'string' && wejscie.cwd !== '' ? wejscie.cwd : projekt;
  const bash = wejscie?.tool_name === 'Bash';
  const sciezki = bash ? celeZapisuBash(dane.command).map((c) => rozwin(c, { cwd, projekt })) : [dane.file_path ?? dane.notebook_path];
  for (const sciezka of sciezki.filter((s) => typeof s === 'string' && s !== '')) {
    const wynik = ocenSciezke(sciezka, { cwd, projekt, bash });
    if (wynik.odmowa) return wynik;
  }
  return { odmowa: false };
}

function glowna() {
  let wejscie;
  try {
    wejscie = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    process.stderr.write('[FILTR] Hook ścieżek chronionych dostał wejście, które nie jest JSON.\n');
    return 1;
  }
  const wynik = ocenWejscie(wejscie, process.env.CLAUDE_PROJECT_DIR || undefined);
  if (!wynik.odmowa) return 0;
  process.stderr.write(`[FILTR] Zmiana zablokowana: ${wynik.powod} Prawdziwą bramką jest „Filtr: straż” w CI (docs/runbooks/filtr.md).\n`);
  return 2;
}

// realpath: CLAUDE_PROJECT_DIR bywa ścieżką z dowiązaniem (/tmp na macOS), a hook nie może wtedy milczeć.
const wywolany = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : '';
if (import.meta.url === pathToFileURL(wywolany).href) process.exitCode = glowna();
