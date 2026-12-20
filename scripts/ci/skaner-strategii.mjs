#!/usr/bin/env node
// „Skaner strategii” (B7 etapu 0, docs/budowa/etap-0.md). Repo jest publiczne,
// więc do niego nie trafiają ceny, nazwy biur, imiona ani plany sprzedaży.
// Tajną listę wzorców wpisuje właściciel w sekret GitHuba STRATEGIA_WZORCE:
// jeden wzorzec w linii, `#` na początku to komentarz. Wzorzec to zwykły tekst
// (nie wyrażenie regularne), porównywany bez wielkości liter, polskich znaków
// i różnic w odstępach.
//
// Skaner czyta przez API tylko DANE z PR: tytuł, opis, wiadomości commitów,
// nazwy plików i dodane linie (plik bez fragmentu: treść z głowy PR). Kodu
// z PR nie pobiera i nie uruchamia. Raport podaje miejsce i numer wzorca,
// nigdy sam wzorzec ani treść z PR, bo log przebiegu jest publiczny.
//
// Kod wyjścia: 0 czysto (albo pusta lista: skaner nieaktywny, ostrzeżenie),
// 1 trafienie albo plik, którego skaner nie widzi, 2 błąd.
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BINARNE = /\.(png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|otf|zip|gz)$/i;

export function normalizuj(tekst) {
  return String(tekst ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'L')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Wzorce z sekretu: bez pustych linii i komentarzy, już znormalizowane. */
export function czytajListe(tekst) {
  return String(tekst ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map(normalizuj)
    .filter(Boolean);
}

/** Numer pierwszego pasującego wzorca (od 1) albo 0. */
function numerWzorca(tekst, lista) {
  const n = normalizuj(tekst);
  if (!n) return 0;
  return lista.findIndex((w) => n.includes(w)) + 1;
}

/** Dodane linie z fragmentu zmiany z numerem linii w nowym pliku. */
function dodaneLinie(patch) {
  const wynik = [];
  let nr = 0;
  for (const linia of patch.split('\n')) {
    const naglowek = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(linia);
    if (naglowek) {
      nr = Number(naglowek[1]);
      continue;
    }
    if (linia.startsWith('+')) wynik.push([nr++, linia.slice(1)]);
    else if (!linia.startsWith('-') && !linia.startsWith('\\')) nr++;
  }
  return wynik;
}

/**
 * @param {{ tytul: string, opis: string, commity: {sha: string, wiadomosc: string}[],
 *   pliki: {plik: string, status: string, patch?: string, tresc?: string}[] }} dane
 * @param {string[]} lista wzorce z czytajListe
 * @returns {{miejsce: string, wzorzec: number | null}[] | null} null: pusta lista (skaner nieaktywny)
 */
export function skanuj(dane, lista) {
  if (lista.length === 0) return null;
  const trafienia = [];
  const sprawdz = (miejsce, tekst) => {
    const nr = numerWzorca(tekst, lista);
    if (nr) trafienia.push({ miejsce, wzorzec: nr });
    return nr > 0;
  };
  sprawdz('tytuł', dane.tytul);
  sprawdz('opis', dane.opis);
  for (const c of dane.commity ?? []) sprawdz(`commit ${String(c.sha).slice(0, 7)}`, c.wiadomosc);
  for (const p of dane.pliki ?? []) {
    sprawdz(`nazwa pliku ${p.plik}`, p.plik.replace(/[-_./]+/g, ' '));
    if (p.status === 'removed') continue;
    if (typeof p.patch === 'string') {
      for (const [nr, linia] of dodaneLinie(p.patch)) if (sprawdz(`${p.plik}, dodana linia ${nr}`, linia)) break;
    } else if (typeof p.tresc === 'string') {
      const linie = p.tresc.split('\n');
      for (let i = 0; i < linie.length; i++) if (sprawdz(`${p.plik}, linia ${i + 1}`, linie[i])) break;
    } else if (!BINARNE.test(p.plik)) {
      trafienia.push({ miejsce: `${p.plik}: skaner nie widzi zmiany (GitHub nie podał fragmentu ani treści)`, wzorzec: null });
    }
  }
  return trafienia;
}

export function raport(trafienia) {
  if (trafienia === null) {
    return 'Skaner strategii NIEAKTYWNY: sekret STRATEGIA_WZORCE jest pusty albo go nie ma. Właściciel wpisuje listę w Settings → Secrets and variables → Actions.';
  }
  if (trafienia.length === 0) return 'Skaner strategii: czysto.';
  const linie = trafienia.map((t) => `- ${t.miejsce}${t.wzorzec ? `: wzorzec nr ${t.wzorzec}` : ''}`);
  return [
    'Skaner strategii: PR ZATRZYMANY. Repo jest publiczne, a w PR jest tekst z tajnej listy (ceny, nazwy biur, imiona, plany sprzedaży).',
    ...linie,
    'Co zrobić: usuń ten tekst z PR (tytuł, opis, commity albo pliki). W commicie: nowy commit nie wystarczy, potrzebny nowy PR z czystą historią. Numer wzorca pokazuje właścicielowi, który wpis listy pasuje.',
  ].join('\n');
}

// ── GitHub API ───────────────────────────────────────────────────────────

async function gh(sciezka, token, { surowe = false } = {}) {
  const res = await fetch(`https://api.github.com${sciezka}`, {
    headers: {
      Accept: surowe ? 'application/vnd.github.raw' : 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (surowe && res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub API ${res.status} ${sciezka}`);
  return surowe ? res.text() : res.json();
}

async function wszystkieStrony(sciezka, token) {
  const wynik = [];
  for (let strona = 1; ; strona++) {
    const czesc = await gh(`${sciezka}${sciezka.includes('?') ? '&' : '?'}per_page=100&page=${strona}`, token);
    wynik.push(...czesc);
    if (czesc.length < 100) return wynik;
  }
}

async function zbierzDane(repo, numer, token) {
  const baza = `/repos/${repo}`;
  const pr = await gh(`${baza}/pulls/${numer}`, token);
  const [plikiApi, commity] = await Promise.all([
    wszystkieStrony(`${baza}/pulls/${numer}/files`, token),
    wszystkieStrony(`${baza}/pulls/${numer}/commits`, token),
  ]);
  const pliki = [];
  for (const p of plikiApi) {
    const wpis = { plik: p.filename, status: p.status, patch: p.patch };
    if (typeof p.patch !== 'string' && p.status !== 'removed' && !BINARNE.test(p.filename)) {
      const tresc = await gh(`${baza}/contents/${p.filename.split('/').map(encodeURIComponent).join('/')}?ref=${pr.head.sha}`, token, { surowe: true }).catch(() => null);
      if (typeof tresc === 'string') wpis.tresc = tresc;
    }
    pliki.push(wpis);
  }
  return {
    tytul: pr.title ?? '',
    opis: pr.body ?? '',
    commity: commity.map((c) => ({ sha: c.sha, wiadomosc: c.commit?.message ?? '' })),
    pliki,
  };
}

async function main() {
  const zdarzenie = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const numer = zdarzenie.pull_request?.number;
  if (!numer) throw new Error('brak numeru PR w zdarzeniu');
  const lista = czytajListe(process.env.STRATEGIA_WZORCE);
  const trafienia = lista.length === 0 ? null : skanuj(await zbierzDane(zdarzenie.repository.full_name, numer, process.env.GITHUB_TOKEN), lista);
  const tekst = raport(trafienia);
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
  if (trafienia === null) console.log('::warning::Skaner strategii nieaktywny: brak listy w sekrecie STRATEGIA_WZORCE.');
  if (trafienia && trafienia.length > 0) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Skaner strategii: błąd: ${blad.message}`);
    process.exitCode = 2;
  });
}
