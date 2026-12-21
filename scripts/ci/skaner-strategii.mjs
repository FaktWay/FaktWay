#!/usr/bin/env node
// „Skaner strategii” (B7 etapu 0, docs/budowa/etap-0.md). Repo jest publiczne,
// więc do niego nie trafiają ceny, nazwy biur, imiona ani plany sprzedaży.
// Tajną listę wzorców wpisuje właściciel w sekret GitHuba STRATEGIA_WZORCE:
// jeden wzorzec w linii, `#` na początku to komentarz. Wzorzec to zwykły tekst
// (nie wyrażenie regularne), porównywany bez wielkości liter, polskich znaków
// i różnic w odstępach. Porównanie idzie bez spacji, więc krótki wpis trafia
// też na styku słów: wpisy mają co najmniej 5 znaków i nie są gołą liczbą.
// Odmiany skaner nie zna: wpisuj rdzeń jednego słowa.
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

// Obrazy i fonty nie niosą tekstu: pomijane. PDF, dokumenty biurowe i archiwa
// niosą tekst, którego skaner nie przeczyta: zatrzymują PR (fail-closed).
const POMIJANE = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf)$/i;
const NIECZYTELNE = /\.(pdf|docx?|xlsx?|pptx?|od[tsp]|zip|gz|tgz|7z|rar)$/i;

/**
 * Tekst do porównania: bez wielkości liter, ogonków, znaków niewidocznych,
 * interpunkcji i odstępów (zostają litery i cyfry). „**Biuro**-Wzorcowe”,
 * „Biuro\u200bWzorcowe” i „biuro wzorcowe” dają to samo.
 */
export function zbitka(tekst) {
  return normalizuj(tekst).replace(/ /g, '');
}

export function normalizuj(tekst) {
  return String(tekst ?? '')
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'L')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Słowo próbne dla testu bramek (B6 etapu 0): skaner zatrzymuje je zawsze,
// także przy pustym sekrecie, więc test i comiesięczne sprawdzenie nie muszą
// znać tajnej listy. Nic nie znaczy, więc jego jawność nie szkodzi. Zapisane
// wspak, bo skaner porównuje tekst bez interpunkcji: słowo wprost w tym pliku
// zatrzymywałoby każdy PR, który go zmienia.
export const SLOWO_PROBNE = [...'kemarbkeranak'].reverse().join('');

/** Pełna lista skanera: wzorce z sekretu i na końcu słowo próbne. */
export function listaSkanera(sekret) {
  return [...czytajListe(sekret), normalizuj(SLOWO_PROBNE)];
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

/** PR z forka: skaner go nie ocenia, bo sam wynik zdradzałby tajną listę. */
export function zForka(zdarzenie) {
  const glowa = zdarzenie?.pull_request?.head?.repo?.full_name;
  return !glowa || glowa !== zdarzenie?.repository?.full_name;
}

// Znaki sterujące z PR (np. nowa linia w nazwie pliku) nie trafiają do logu jako polecenia `::`.
const widoczne = (tekst) => String(tekst).replace(/[\u0000-\u001f\u007f]/g, '?');

/** Numer pierwszego pasującego wzorca (od 1) albo 0. */
function numerWzorca(tekst, lista) {
  const z = zbitka(tekst);
  if (!z) return 0;
  return lista.findIndex((w) => z.includes(w.replace(/ /g, ''))) + 1;
}

/** Dodane linie z fragmentu zmiany: [numer linii w nowym pliku, treść, czy następna dodana linia jest tuż za nią]. */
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

/** Linie z numerem: najpierw każda osobno, potem pary sąsiednich (wzorzec złamany na dwie linie). */
function sprawdzLinie(linie, miejsce, sprawdz) {
  for (const [nr, tekst] of linie) if (sprawdz(miejsce(nr), tekst)) return;
  for (let i = 0; i + 1 < linie.length; i++) {
    const [nr, tekst] = linie[i];
    if (linie[i + 1][0] === nr + 1 && sprawdz(miejsce(nr), `${tekst} ${linie[i + 1][1]}`)) return;
  }
}

/**
 * @param {{ tytul: string, opis: string, galaz?: string, commity: {sha: string, wiadomosc: string}[],
 *   pliki: {plik: string, status: string, patch?: string, tresc?: string}[], obciete?: string[] }} dane
 * @param {string[]} lista wzorce z czytajListe
 * @returns {{miejsce: string, wzorzec: number | null}[] | null} null: pusta lista (skaner nieaktywny)
 */
export function skanuj(dane, lista) {
  if (lista.length === 0) return null;
  const trafienia = [];
  const sprawdz = (miejsce, tekst) => {
    const nr = numerWzorca(tekst, lista);
    if (nr) trafienia.push({ miejsce: widoczne(miejsce), wzorzec: nr });
    return nr > 0;
  };
  const niewidoczne = (miejsce) => trafienia.push({ miejsce: widoczne(miejsce), wzorzec: null });
  for (const o of dane.obciete ?? []) niewidoczne(`API GitHuba obcięło listę (${o}): skaner nie widzi całego PR`);
  sprawdz('tytuł', dane.tytul);
  sprawdz('opis', dane.opis);
  if (dane.galaz) sprawdz('nazwa gałęzi', dane.galaz);
  for (const c of dane.commity ?? []) sprawdz(`commit ${String(c.sha).slice(0, 7)}`, c.wiadomosc);
  for (const p of dane.pliki ?? []) {
    sprawdz(`nazwa pliku ${p.plik}`, p.plik);
    if (p.status === 'removed' || POMIJANE.test(p.plik)) continue;
    if (NIECZYTELNE.test(p.plik)) {
      niewidoczne(`${p.plik}: skaner nie widzi zmiany (PDF, dokument biurowy albo archiwum)`);
    } else if (typeof p.patch === 'string') {
      sprawdzLinie(dodaneLinie(p.patch), (nr) => `${p.plik}, dodana linia ${nr}`, sprawdz);
    } else if (typeof p.tresc === 'string') {
      sprawdzLinie(p.tresc.split('\n').map((t, i) => [i + 1, t]), (nr) => `${p.plik}, linia ${nr}`, sprawdz);
    } else {
      niewidoczne(`${p.plik}: skaner nie widzi zmiany (GitHub nie podał fragmentu ani treści)`);
    }
  }
  return trafienia;
}

export function raport(trafienia, { numerProbny = 0 } = {}) {
  if (trafienia === null) {
    return 'Skaner strategii NIEAKTYWNY: sekret STRATEGIA_WZORCE jest pusty albo go nie ma. Właściciel wpisuje listę w Settings → Secrets and variables → Actions.';
  }
  if (trafienia.length === 0) return 'Skaner strategii: czysto.';
  const opisz = (nr) => (nr === numerProbny ? ': słowo próbne testu bramek (nie z tajnej listy)' : `: wzorzec nr ${nr}`);
  const linie = trafienia.map((t) => `- ${t.miejsce}${t.wzorzec ? opisz(t.wzorzec) : ''}`);
  return [
    'Skaner strategii: PR ZATRZYMANY. Repo jest publiczne, a w PR jest tekst z tajnej listy albo coś, czego skaner nie widzi.',
    ...linie,
    'Co zrobić: usuń ten tekst z PR (tytuł, opis, gałąź, commity albo pliki). W commicie: nowy commit nie wystarczy, potrzebny nowy PR z czystą historią. Plik, którego skaner nie widzi: podziel PR albo zamień plik na tekst. Numer wzorca pokazuje właścicielowi, który wpis listy pasuje.',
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
    if (typeof p.patch !== 'string' && p.status !== 'removed' && !POMIJANE.test(p.filename) && !NIECZYTELNE.test(p.filename)) {
      const tresc = await gh(`${baza}/contents/${p.filename.split('/').map(encodeURIComponent).join('/')}?ref=${pr.head.sha}`, token, { surowe: true }).catch(() => null);
      if (typeof tresc === 'string') wpis.tresc = tresc;
    }
    pliki.push(wpis);
  }
  const obciete = [];
  if (pr.changed_files > plikiApi.length) obciete.push(`pliki: ${plikiApi.length} z ${pr.changed_files}`);
  if (pr.commits > commity.length) obciete.push(`commity: ${commity.length} z ${pr.commits}`);
  return {
    tytul: pr.title ?? '',
    opis: pr.body ?? '',
    galaz: pr.head?.ref ?? '',
    obciete,
    commity: commity.map((c) => ({ sha: c.sha, wiadomosc: c.commit?.message ?? '' })),
    pliki,
  };
}

async function main() {
  const zdarzenie = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const numer = zdarzenie.pull_request?.number;
  if (!numer) throw new Error('brak numeru PR w zdarzeniu');
  if (zForka(zdarzenie)) {
    console.log('Skaner strategii: PR z forka nie jest skanowany (wynik zdradzałby tajną listę). Przenieś zmianę na gałąź w tym repo.');
    process.exitCode = 1;
    return;
  }
  // Słowo próbne działa zawsze; pusty sekret to dalej ostrzeżenie, bo wtedy
  // skaner nie chroni prawdziwej listy.
  const pustySekret = czytajListe(process.env.STRATEGIA_WZORCE).length === 0;
  const lista = listaSkanera(process.env.STRATEGIA_WZORCE);
  const trafienia = skanuj(await zbierzDane(zdarzenie.repository.full_name, numer, process.env.GITHUB_TOKEN), lista);
  const tekst = raport(trafienia, { numerProbny: lista.length });
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
  if (pustySekret) console.log('::warning::Skaner strategii bez tajnej listy: sekret STRATEGIA_WZORCE jest pusty, sprawdzam tylko słowo próbne.');
  if (trafienia && trafienia.length > 0) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Skaner strategii: błąd: ${blad.message}`);
    process.exitCode = 2;
  });
}
