#!/usr/bin/env node
// Hook PreToolUse Claude Code (Skill, CronCreate, ScheduleWakeup): umiejętności
// z listy NA_POLECENIE uruchamia tylko główna rozmowa sesji otwartej tym samym
// poleceniem (`/nazwa` na początku osobnego wiersza pierwszej wiadomości).
// Zastępuje `disable-model-invocation: true`, bo polecenie od innej sesji
// przychodzi jako zwykły tekst i umiejętność musi wczytać model. Polecenie
// wpisane przez człowieka na początku wiadomości nie przechodzi przez narzędzie
// Skill, więc działa w każdej sesji.
//
// Znacznik blokował też harmonogram. CronCreate i ScheduleWakeup z takim
// poleceniem to odmowa (uruchomiłyby umiejętność bez narzędzia Skill), a sesja
// otwarta przez zadanie zaplanowane w aplikacji nie liczy się jako otwarta poleceniem.
//
// Wejście: JSON hooka na stdin. Wyjście: 0 zgoda, 2 i powód na stderr odmowa,
// 1 błąd (przed-umiejetnoscia.sh zamienia go na odmowę).

import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';

/** Tę samą listę zna przed-umiejetnoscia.sh (na wypadek awarii tego pliku). */
export const NA_POLECENIE = ['nastepne-zadanie', 'wzorce'];

/** Nazwa bez argumentów, ukośnika, przedrostka katalogu (`katalog:nazwa`) i wielkich liter. */
const nazwaUmiejetnosci = (skill) => (skill.trim().split(/\s/)[0].split(':').filter(Boolean).pop() ?? '').replace(/^\/+/, '').toLowerCase();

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
function pierwszaWiadomosc(sciezka) {
  for (const wiersz of wiersze(sciezka)) {
    if (wiersz.trim() === '') continue;
    const wpis = JSON.parse(wiersz);
    // isMeta: wpis techniczny aplikacji; isSidechain: rozmowa pomocnika.
    if (wpis?.type !== 'user' || wpis.isMeta || wpis.isSidechain) continue;
    if (wpis.isCompactSummary) return null;
    if (wpis.origin?.kind === 'task-notification') return '';
    const tresc = wpis.message?.content;
    if (typeof tresc === 'string') return tresc;
    return Array.isArray(tresc) ? tresc.map((b) => (b?.type === 'text' ? b.text : '')).join('\n') : null;
  }
  return null;
}

const TLO = 'Background (from the session that started this one):';

/** Wiersze wiadomości bez tego, co dokleja aplikacja, i bez wklejonego cudzego tekstu. */
function wierszeCzlowieka(tresc) {
  const bezBlokow = tresc.replace(/<(system-reminder|pasted_content|scheduled-task)\b[\s\S]*?(?:<\/\1\b[^>]*>|$)/g, '');
  const wszystkie = bezBlokow.split(/\r?\n/);
  const tlo = wszystkie.findIndex((w) => w.includes(TLO));
  if (tlo === -1) return wszystkie;
  // Tło od sesji otwierającej kończy ostatni wiersz „Task:” (tło może cytować cudze); bez niego trwa do końca.
  const zadanie = wszystkie.findLastIndex((w) => w.trim() === 'Task:');
  return [...wszystkie.slice(0, tlo), ...(zadanie > tlo ? wszystkie.slice(zadanie + 1) : [])];
}

/** `/nazwa` na początku wiersza albo ślad polecenia, które Claude Code rozwinął sam. */
function maPolecenie(tresc, nazwa) {
  return wierszeCzlowieka(tresc).some((w) => w.split(/\s/, 1)[0] === `/${nazwa}` || w.startsWith(`<command-name>/${nazwa}</command-name>`));
}

/** Claude Code dopisuje zapis z opóźnieniem, więc brak wiadomości sprawdzamy jeszcze przez sekundę. */
function odczytaj(sciezka) {
  for (let proba = 0; ; proba++) {
    try {
      const tresc = pierwszaWiadomosc(sciezka);
      if (tresc !== null) return tresc;
    } catch {}
    if (proba === 4 || typeof sciezka !== 'string' || !existsSync(sciezka)) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
}

/** @returns {string | null} powód odmowy albo null; nieznany kształt wejścia rzuca błąd */
function powodOdmowy(wejscie) {
  const dane = wejscie?.tool_input ?? {};
  if (typeof wejscie?.tool_name !== 'string') throw new Error('wejście bez tool_name');
  if (wejscie.tool_name !== 'Skill') {
    const slowa = typeof dane.prompt === 'string' ? dane.prompt.trim().toLowerCase().split(/\s+/) : [];
    const zaplanowana = slowa[0]?.startsWith('/') && NA_POLECENIE.find((n) => slowa.some((s) => s.startsWith('/') && nazwaUmiejetnosci(s) === n));
    return zaplanowana ? `/${zaplanowana} nie może być zaplanowane: uruchamia je człowiek albo sesja otwarta tym poleceniem.` : null;
  }
  if (typeof dane.skill !== 'string') throw new Error('wywołanie Skill bez nazwy umiejętności');
  const nazwa = nazwaUmiejetnosci(dane.skill);
  if (!NA_POLECENIE.includes(nazwa)) return null;
  if (wejscie.agent_id) return `/${nazwa} uruchamia tylko główna rozmowa sesji, a to wywołanie jest z pomocnika.`;
  const tresc = odczytaj(wejscie.transcript_path);
  if (tresc === null) return `nie da się odczytać pierwszej wiadomości z zapisu rozmowy, więc nie wiadomo, czy sesję otwarto poleceniem /${nazwa}.`;
  if (maPolecenie(tresc, nazwa)) return null;
  return `pierwsza wiadomość tej sesji nie ma polecenia /${nazwa} na początku osobnego wiersza, a model nie uruchamia tej umiejętności z własnej inicjatywy.`;
}

function glowna() {
  let powod;
  try {
    powod = powodOdmowy(JSON.parse(readFileSync(0, 'utf8')));
  } catch (blad) {
    process.stderr.write(`[FILTR] Hook umiejętności nie rozumie wejścia: ${blad.message}\n`);
    return 1;
  }
  if (powod === null) return 0;
  process.stderr.write(
    `[FILTR] Umiejętność zablokowana: ${powod} Nie odtwarzaj jej z pliku ani z pamięci. Wyjście: człowiek wpisuje polecenie na początku wiadomości albo otwiera nową sesję z poleceniem w osobnym wierszu pierwszej wiadomości (docs/runbooks/filtr.md).\n`,
  );
  return 2;
}

// realpath: CLAUDE_PROJECT_DIR bywa ścieżką z dowiązaniem, a hook nie może wtedy milczeć.
const wywolany = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : '';
if (import.meta.url === pathToFileURL(wywolany).href) process.exitCode = glowna();
