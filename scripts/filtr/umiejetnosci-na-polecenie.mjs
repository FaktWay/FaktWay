#!/usr/bin/env node
// Hook PreToolUse Claude Code (Skill, CronCreate, ScheduleWakeup): umiejętności
// z listy NA_POLECENIE uruchamia tylko główna rozmowa sesji otwartej tym samym
// poleceniem (`/nazwa` na początku osobnego wiersza pierwszej wiadomości).
// Zastępuje `disable-model-invocation: true`, bo polecenie od innej sesji
// przychodzi jako zwykły tekst i umiejętność musi wczytać model. Polecenie
// wpisane przez człowieka w trakcie rozmowy nie przechodzi przez narzędzie Skill.
//
// Planowanie (CronCreate, ScheduleWakeup) z takim poleceniem jest zawsze
// odmową: zaplanowane polecenie uruchamia umiejętność bez narzędzia Skill,
// a znacznik blokował także to.
//
// Wejście: JSON hooka na stdin. Wyjście: 0 zgoda, 2 i powód na stderr odmowa,
// 1 błąd (przed-umiejetnoscia.sh zamienia go na odmowę).

import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';

/** Tę samą listę zna przed-umiejetnoscia.sh (na wypadek awarii tego pliku). */
export const NA_POLECENIE = ['nastepne-zadanie', 'wzorce'];

/** Nazwa bez ukośnika, bez przedrostka katalogu (`katalog:nazwa`) i bez wielkich liter. */
const nazwaUmiejetnosci = (skill) => (typeof skill === 'string' ? skill.trim().split(':').pop().replace(/^\/+/, '').toLowerCase() : '');

/** Wiersze pliku czytane po kawałku: zapis rozmowy bywa duży, a pierwsza wiadomość jest na początku. */
function* wiersze(sciezka) {
  const plik = openSync(sciezka, 'r');
  try {
    const bufor = Buffer.alloc(65536);
    const dekoder = new StringDecoder('utf8');
    let reszta = '';
    for (let ile = readSync(plik, bufor); ile > 0; ile = readSync(plik, bufor)) {
      const czesci = (reszta + dekoder.write(bufor.subarray(0, ile))).split('\n');
      reszta = czesci.pop();
      yield* czesci;
    }
    if (reszta !== '') yield reszta;
  } finally {
    closeSync(plik);
  }
}

/** Treść pierwszej wiadomości sesji albo null, gdy jej nie ma; nieczytelny zapis rzuca błąd. */
export function pierwszaWiadomosc(sciezka) {
  for (const wiersz of wiersze(sciezka)) {
    if (wiersz.trim() === '') continue;
    const wpis = JSON.parse(wiersz);
    // isMeta: wpis techniczny aplikacji; isSidechain: rozmowa pomocnika.
    if (wpis?.type !== 'user' || wpis.isMeta || wpis.isSidechain) continue;
    if (wpis.isCompactSummary) return null;
    const tresc = wpis.message?.content;
    if (typeof tresc === 'string') return tresc;
    return Array.isArray(tresc) ? tresc.map((b) => (b?.type === 'text' ? b.text : '')).join('\n') : null;
  }
  return null;
}

/** Wiadomość bez tego, co dokleja aplikacja, i bez wklejonego cudzego tekstu. */
function samoPolecenie(tresc) {
  const wynik = [];
  let wTle = false;
  const bezBlokow = tresc
    .replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g, '')
    .replace(/<pasted_content\b[\s\S]*?(?:<\/pasted_content\b[^>]*>|$)/g, '');
  for (const wiersz of bezBlokow.split(/\r?\n/)) {
    // Tło od sesji otwierającej kończy się wierszem „Task:”; bez niego trwa do końca.
    if (wiersz.startsWith('Background (from the session that started this one):')) wTle = true;
    else if (wTle && wiersz.trim() === 'Task:') wTle = false;
    else if (!wTle) wynik.push(wiersz);
  }
  return wynik;
}

export function maPolecenie(tresc, nazwa) {
  return samoPolecenie(tresc).some((wiersz) => wiersz.split(/\s/, 1)[0] === `/${nazwa}`);
}

/** @returns {string | null} powód odmowy albo null */
export function powodOdmowy(wejscie) {
  const dane = wejscie?.tool_input ?? {};
  if (wejscie?.tool_name !== 'Skill') {
    const slowa = typeof dane.prompt === 'string' ? dane.prompt.trim().toLowerCase().split(/\s+/) : [];
    const zaplanowana = slowa[0]?.startsWith('/') && NA_POLECENIE.find((n) => slowa.some((s) => s.startsWith('/') && nazwaUmiejetnosci(s) === n));
    return zaplanowana ? `/${zaplanowana} nie może być zaplanowane: uruchamia je człowiek albo sesja otwarta tym poleceniem.` : null;
  }
  const nazwa = nazwaUmiejetnosci(dane.skill);
  if (!NA_POLECENIE.includes(nazwa)) return null;
  if (wejscie.agent_id) return `/${nazwa} uruchamia tylko główna rozmowa sesji, a to wywołanie jest z pomocnika.`;
  let tresc = null;
  try {
    tresc = pierwszaWiadomosc(wejscie.transcript_path);
  } catch {}
  if (tresc === null) return `nie da się odczytać pierwszej wiadomości z zapisu rozmowy, więc nie wiadomo, czy sesję otwarto poleceniem /${nazwa}.`;
  if (maPolecenie(tresc, nazwa)) return null;
  return `pierwsza wiadomość tej sesji nie ma polecenia /${nazwa} na początku osobnego wiersza, a model nie uruchamia tej umiejętności z własnej inicjatywy.`;
}

function glowna() {
  let wejscie;
  try {
    wejscie = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    process.stderr.write('[FILTR] Hook umiejętności dostał wejście, które nie jest JSON.\n');
    return 1;
  }
  const powod = powodOdmowy(wejscie);
  if (powod === null) return 0;
  process.stderr.write(
    `[FILTR] Umiejętność zablokowana: ${powod} Nie odtwarzaj jej z pliku ani z pamięci. Wyjście: człowiek wpisuje polecenie sam albo otwiera nową sesję z poleceniem w osobnym wierszu pierwszej wiadomości (docs/runbooks/filtr.md).\n`,
  );
  return 2;
}

// realpath: CLAUDE_PROJECT_DIR bywa ścieżką z dowiązaniem, a hook nie może wtedy milczeć.
const wywolany = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : '';
if (import.meta.url === pathToFileURL(wywolany).href) process.exitCode = glowna();
