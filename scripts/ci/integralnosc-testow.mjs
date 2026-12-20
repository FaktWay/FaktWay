#!/usr/bin/env node
// „Integralność testów” (B5 etapu 0, docs/budowa/etap-0.md). Liczba testów
// i asercji w zmienionych plikach testów nie może spaść, a usunięcie pliku
// testu przechodzi tylko z gałęzi wzorce/* w tym repo. Pilnuje, żeby
// budowniczy nie „naprawił” czerwonego testu przez jego wycięcie.
//
// Workflow .github/workflows/integralnosc-testow.yml (pull_request_target)
// uruchamia ten skrypt z GAŁĘZI BAZOWEJ. Kod z PR nie jest pobierany ani
// uruchamiany: skrypt czyta przez API listę plików i treść plików testów
// z punktu rozejścia i z głowy PR (dane, nie wykonanie).
//
// Liczenie jest przybliżone (wyrażenia regularne po usunięciu komentarzy):
// test to wywołanie it(…)/test(…) (także .each, .concurrent, .skipIf(…)…),
// asercja to expect(…), expect.soft(…), expectTypeOf(…), assert(…), assert.x(…).
// Zakomentowany test zatrzymuje eslint (vitest/no-commented-out-tests).
//
// Kod wyjścia: 0 dobrze, 1 PR zatrzymany, 2 błąd.
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PLIK_TESTU = /(^|\/)[^/]+\.test\.(?:ts|tsx|js|mjs|cjs)$/;
const GALAZ_WZORCOW = 'wzorce/';

export function bezKomentarzy(kod) {
  return String(kod ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

/** { testy, asercje } w treści pliku testu. */
export function policz(kod) {
  const czysty = bezKomentarzy(kod);
  const testy = czysty.match(/(?<![\w.$])(?:it|test)(?:\.(?:each|concurrent|sequential|only|fails|todo|skip)(?:<[^()]*?>)?|\.(?:skipIf|runIf)\([^)]*\))*\s*[(`]/g) ?? [];
  const asercje = czysty.match(/(?<![\w.$])(?:expect(?:\.soft)?|expectTypeOf|assert(?:\.\w+)?)\s*\(/g) ?? [];
  return { testy: testy.length, asercje: asercje.length };
}

/**
 * @param {{ pliki: {plik: string, status: string, poprzedni?: string, przed?: string | null, po?: string | null}[],
 *   galaz?: string }} dane `przed`: treść z punktu rozejścia (pliku poprzedniego przy zmianie nazwy),
 *   `po`: treść z głowy PR; null = nie udało się pobrać.
 */
export function ocen(dane) {
  const bledy = [];
  const wiersze = [];
  const wzorce = typeof dane.galaz === 'string' && dane.galaz.startsWith(GALAZ_WZORCOW) && dane.galaz.length > GALAZ_WZORCOW.length;
  const suma = { przed: { testy: 0, asercje: 0 }, po: { testy: 0, asercje: 0 } };
  for (const p of dane.pliki) {
    const byl = p.status !== 'added' && PLIK_TESTU.test(p.poprzedni ?? p.plik);
    const jest = p.status !== 'removed' && PLIK_TESTU.test(p.plik);
    if (!byl && !jest) continue;
    if ((byl && p.przed == null) || (jest && p.po == null)) {
      bledy.push(`${p.plik}: nie udało się pobrać treści, więc nie da się policzyć testów (fail-closed)`);
      continue;
    }
    const przed = byl ? policz(p.przed) : { testy: 0, asercje: 0 };
    const po = jest ? policz(p.po) : { testy: 0, asercje: 0 };
    for (const k of ['testy', 'asercje']) {
      suma.przed[k] += przed[k];
      suma.po[k] += po[k];
    }
    wiersze.push(`${p.plik}: testy ${przed.testy} → ${po.testy}, asercje ${przed.asercje} → ${po.asercje}`);
    if (byl && !jest && !wzorce) bledy.push(`${p.poprzedni ?? p.plik}: plik testu usunięty (wolno tylko w PR z gałęzi wzorce/*)`);
  }
  if (!wzorce) {
    if (suma.po.testy < suma.przed.testy) bledy.push(`liczba testów spada: ${suma.przed.testy} → ${suma.po.testy}`);
    if (suma.po.asercje < suma.przed.asercje) bledy.push(`liczba asercji spada: ${suma.przed.asercje} → ${suma.po.asercje}`);
  }
  return { ok: bledy.length === 0, bledy, wiersze, suma, wzorce };
}

// Znaki sterujące z nazw plików z PR nie trafiają do logu jako polecenia `::`.
const widoczne = (tekst) => String(tekst).replace(/[\u0000-\u001f\u007f]/g, '?');

export function raport(wynik) {
  const linie = [wynik.ok ? 'Integralność testów: dobrze.' : 'Integralność testów: PR ZATRZYMANY.'];
  for (const b of wynik.bledy) linie.push(`- ${widoczne(b)}`);
  if (!wynik.ok) {
    linie.push(
      'Co zrobić: przywróć usunięte testy i asercje albo zastąp je mocniejszymi w tym samym PR. Usunięcie testu (np. przestarzałego wzorca) idzie tylko PR z gałęzi wzorce/*.',
    );
  }
  if (wynik.wiersze.length) linie.push('', 'Zmienione pliki testów:', ...wynik.wiersze.map((w) => `  ${widoczne(w)}`));
  return linie.join('\n');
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

const tresc = (baza, plik, sha, token) =>
  gh(`${baza}/contents/${plik.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`, token, { surowe: true }).catch(() => null);

async function zbierzDane(repo, numer, token) {
  const baza = `/repos/${repo}`;
  const pr = await gh(`${baza}/pulls/${numer}`, token);
  const pliki = await wszystkieStrony(`${baza}/pulls/${numer}/files`, token);
  if (pr.changed_files > pliki.length) throw new Error(`API obcięło listę plików (${pliki.length} z ${pr.changed_files}); podziel PR`);
  const porownanie = await gh(`${baza}/compare/${pr.base.sha}...${pr.head.sha}?per_page=1`, token);
  const rozejscie = porownanie.merge_base_commit?.sha;
  if (!rozejscie) throw new Error('brak punktu rozejścia PR z main');
  const wynik = [];
  for (const p of pliki) {
    const poprzedni = p.previous_filename;
    const byl = p.status !== 'added' && PLIK_TESTU.test(poprzedni ?? p.filename);
    const jest = p.status !== 'removed' && PLIK_TESTU.test(p.filename);
    if (!byl && !jest) continue;
    wynik.push({
      plik: p.filename,
      status: p.status,
      poprzedni,
      przed: byl ? await tresc(baza, poprzedni ?? p.filename, rozejscie, token) : undefined,
      po: jest ? await tresc(baza, p.filename, pr.head.sha, token) : undefined,
    });
  }
  const zTegoRepo = pr.head?.repo?.full_name === repo;
  return { pliki: wynik, galaz: zTegoRepo ? pr.head.ref : undefined };
}

async function main() {
  const zdarzenie = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const numer = zdarzenie.pull_request?.number;
  if (!numer) throw new Error('brak numeru PR w zdarzeniu');
  const wynik = ocen(await zbierzDane(zdarzenie.repository.full_name, numer, process.env.GITHUB_TOKEN));
  const tekst = raport(wynik);
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
  if (!wynik.ok) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Integralność testów: błąd: ${blad.message}`);
    process.exitCode = 2;
  });
}
