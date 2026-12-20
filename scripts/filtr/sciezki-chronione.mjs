#!/usr/bin/env node
// Hook PreToolUse Claude Code (Edit, Write, MultiEdit, NotebookEdit, Bash):
// sesja budowniczego nie zmienia ścieżek z list MASZYNERIA i WIEDZA, które zna
// „Filtr: straż” (etap 0, D3; docs/budowa/etap-0.md). Maszynerię zmienia tylko
// sesja na gałęzi `ustawienia/*`, wiedzę tylko na `wzorce/*`, tak samo jak
// straż przyjmuje zgody (GALAZ_ZGODY w straz.mjs, gdy już tam jest).
//
// Listy i prefiksy gałęzi czyta z straz.mjs: jedno źródło prawdy.
// Gałąź to gałąź repozytorium, w którym leży plik (git w jego katalogu).
// Gałęzi nie da się ustalić (odłączony HEAD, katalog bez gita): odmowa.
//
// Bash sprawdza tylko oczywiste zapisy (przekierowania, tee, sed -i, cp, mv,
// rm, git checkout/restore) względem katalogu sesji; `cd` w poleceniu, skrypty
// i interpretery nie są widoczne. To warstwa ostrzegawcza: prawdziwą bramką
// jest „Filtr: straż” w CI.
//
// Wejście: JSON hooka na stdin. Wyjście: kod 2 i powód na stderr = odmowa.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { pasujeDoWzorca } from './mapa.mjs';
import * as straz from './straz.mjs';

const GALAZ_ZGODY = straz.GALAZ_ZGODY ?? {};
export const LISTY = [
  { nazwa: 'maszynerii', lista: 'MASZYNERIA', wzorce: straz.MASZYNERIA, prefiks: GALAZ_ZGODY[straz.ZGODA_FILTRA] ?? 'ustawienia/' },
  { nazwa: 'wiedzy', lista: 'WIEDZA', wzorce: straz.WIEDZA, prefiks: GALAZ_ZGODY[straz.ZGODA_WIEDZY] ?? 'wzorce/' },
];

/** Listy, do których należy ścieżka względna (bez rozróżniania wielkości liter; katalog liczy się jak jego zawartość). */
export function listyDlaSciezki(wzgledna) {
  const s = wzgledna.split(sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  return LISTY.filter((l) => l.wzorce.some((w) => [s, `${s}/_`].some((p) => pasujeDoWzorca(w.toLowerCase(), p))));
}

// ---------------------------------------------------------------------------
// Bash: cele zapisu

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
    if (z === "'" || z === '"') {
      const koniec = polecenie.indexOf(z, i + 1);
      const j = koniec === -1 ? polecenie.length : koniec;
      const tresc = polecenie.slice(i + 1, j);
      slowo = (slowo ?? '') + (z === '"' ? tresc.replace(/\\(["\\$`])/g, '$1') : tresc);
      i = j;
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
    while (a.length > 0 && a[0].startsWith('-')) a.splice(0, ['-C', '-c'].includes(a[0]) ? 2 : 1);
    const podpolecenie = a.shift();
    if (['checkout', 'restore', 'rm', 'mv'].includes(podpolecenie ?? '')) {
      const kreski = a.indexOf('--');
      return zwykle(kreski === -1 ? a : a.slice(kreski + 1));
    }
  }
  return [];
}

/** Ścieżki, do których polecenie oczywiście pisze (best-effort, bez `/dev/*`). */
export function celeZapisuBash(polecenie) {
  if (typeof polecenie !== 'string') return [];
  const cele = [];
  let argumenty = [];
  for (const s of [...slowa(polecenie), null]) {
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

/** Ścieżka bez dowiązań: najbliższy istniejący przodek przez realpath, reszta dopisana. */
function prawdziwa(sciezka) {
  let przodek = sciezka;
  while (!existsSync(przodek) && dirname(przodek) !== przodek) przodek = dirname(przodek);
  return join(realpathSync(przodek), relative(przodek, sciezka));
}

/** @returns {{ odmowa: false } | { odmowa: true, powod: string }} */
export function ocenSciezke(sciezka, { cwd, projekt }) {
  const pelna = prawdziwa(resolve(cwd ?? projekt ?? process.cwd(), sciezka));
  let katalog = pelna;
  while (!existsSync(katalog) && dirname(katalog) !== katalog) katalog = dirname(katalog);
  if (existsSync(katalog) && !statSync(katalog).isDirectory()) katalog = dirname(katalog);
  const top = git(katalog, 'rev-parse', '--show-toplevel');
  const korzen = top ?? (projekt || cwd ? prawdziwa(resolve(projekt || cwd)) : null);
  if (!korzen) return { odmowa: false };
  const wzgledna = relative(korzen, pelna);
  if (wzgledna === '' || wzgledna.startsWith('..') || isAbsolute(wzgledna)) return { odmowa: false };
  const listy = listyDlaSciezki(wzgledna);
  if (listy.length === 0) return { odmowa: false };
  const galaz = top ? git(korzen, 'symbolic-ref', '-q', '--short', 'HEAD') : null;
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

export function ocenWejscie(wejscie, projekt) {
  const dane = wejscie?.tool_input ?? {};
  const cwd = typeof wejscie?.cwd === 'string' && wejscie.cwd !== '' ? wejscie.cwd : projekt;
  const sciezki = wejscie?.tool_name === 'Bash' ? celeZapisuBash(dane.command) : [dane.file_path ?? dane.notebook_path];
  for (const sciezka of sciezki.filter((s) => typeof s === 'string' && s !== '')) {
    const wynik = ocenSciezke(sciezka, { cwd, projekt });
    if (wynik.odmowa) return wynik;
  }
  return { odmowa: false };
}

function glowna() {
  let wejscie;
  try {
    wejscie = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return 0;
  }
  const wynik = ocenWejscie(wejscie, process.env.CLAUDE_PROJECT_DIR || undefined);
  if (!wynik.odmowa) return 0;
  process.stderr.write(`[FILTR] Zmiana zablokowana: ${wynik.powod} Prawdziwą bramką jest „Filtr: straż” w CI (docs/runbooks/filtr.md).\n`);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = glowna();
