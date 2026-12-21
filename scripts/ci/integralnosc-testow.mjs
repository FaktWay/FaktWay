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
// Liczenie jest przybliżone (wyrażenia regularne po usunięciu komentarzy
// i treści napisów): test to wywołanie it(…)/test(…) (także .each, .concurrent,
// .skipIf(…)…), asercja to expect(…), expect.soft(…), expectTypeOf(…),
// assert(…), assert.x(…). Plik liczy się „po zmianie” tylko w ścieżce, którą
// coś uruchamia (URUCHAMIANE); wyjście z niej to usunięcie. Czego liczenie nie
// złapie: osłabionej asercji (expect(true).toBe(true)), pustego testu w zamian
// za ważny, `it.skip` (zatrzymuje go eslint, vitest/no-disabled-tests). To
// ocenia Recenzja AI i (trzecia część B5) Stryker. Zakomentowany test obniża
// liczbę, a do tego zatrzymuje go eslint.
//
// Kod wyjścia: 0 dobrze, 1 PR zatrzymany, 2 błąd.
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PLIK_TESTU = /(^|\/)[^/]+\.(?:test|spec)\.(?:ts|tsx|js|mjs|cjs)$/;
// Ścieżki, które naprawdę uruchamiają vitest.config.ts, vitest.rls.config.ts,
// vitest.filtr.config.ts, `pnpm test` (lib/xml) i `node --test` w ci.yml, oraz
// e2e Playwright. Listy uruchomień są w CODEOWNERS i w maszynerii filtra.
// Sumy liczy się osobno dla każdej rodziny: test przeniesiony z vitest do e2e
// (którego PR nie uruchamia) to spadek w vitest.
export const URUCHAMIANE = {
  vitest: /^tests\/.+\.test\.tsx?$/,
  xml: /^lib\/xml\/(?:invoice-calculator|fa3-generator|validator)\.test\.ts$/,
  node: /^(?:scripts\/(?:ci|security)|ops)\/.+\.test\.mjs$/,
  e2e: /^e2e\/.+\.spec\.ts$/,
};
export function rodzina(plik) {
  // Nowa linia w nazwie (git ją dopuszcza) nie może wyprowadzić pliku poza rodzinę.
  const p = String(plik ?? '').replace(/[\r\n\u2028\u2029]/g, ' ');
  return PLIK_TESTU.test(p) ? (Object.entries(URUCHAMIANE).find(([, w]) => w.test(p))?.[0] ?? null) : null;
}
const GALAZ_WZORCOW = 'wzorce/';
// PR z gałęzi wzorce/* zwalnia ze spadku tylko wtedy, gdy zmienia wyłącznie
// testy, dane testów i wzorce (do czasu manifestu księgowej AI z B2). Do tego
// czasu taki PR może usunąć dowolny test z tests/: ostateczna granica to B2.
const TYLKO_WZORCE = /^(?:tests\/|e2e\/|filtr\/przepisy\/)/;

/** Kod bez komentarzy i bez treści napisów (cudzysłowy zostają), mały lekser. */
export function bezKomentarzy(kod) {
  const z = String(kod ?? '');
  let wynik = '';
  // Ostatni znak kodu (bez odstępów): po nim „/” zaczyna wyrażenie regularne, nie dzielenie.
  const przedRegexem = (w) => /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof)\s*$/.test(w.slice(-20));
  for (let i = 0; i < z.length; ) {
    const c = z[i];
    const n = z[i + 1];
    if (c === '/' && n !== '/' && n !== '*' && przedRegexem(wynik)) {
      wynik += '/';
      i++;
      let klasa = false;
      while (i < z.length && z[i] !== '\n' && (klasa || z[i] !== '/')) {
        if (z[i] === '\\') i++;
        else if (z[i] === '[') klasa = true;
        else if (z[i] === ']') klasa = false;
        i++;
      }
      wynik += '/';
      i++;
    } else if (c === '/' && n === '/') {
      while (i < z.length && z[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      const koniec = z.indexOf('*/', i + 2);
      i = koniec === -1 ? z.length : koniec + 2;
      wynik += ' ';
    } else if (c === '"' || c === "'" || c === '`') {
      wynik += c;
      i++;
      while (i < z.length && z[i] !== c) {
        if (z[i] === '\\') i++;
        else if (c !== '`' && z[i] === '\n') break;
        i++;
      }
      wynik += c;
      i++;
    } else {
      wynik += c;
      i++;
    }
  }
  return wynik;
}

/** { testy, asercje } w treści pliku testu. */
export function policz(kod) {
  const czysty = bezKomentarzy(kod);
  const testy = czysty.match(/(?<![\w.$])(?:it|test)(?:\.(?:each|concurrent|sequential|only|fails|todo|skip)|\.(?:skipIf|runIf)\([^)]*\))*\s*[(`<]/g) ?? [];
  const asercje = czysty.match(/(?<![\w.$])(?:expect(?:\.soft)?|expectTypeOf|assert(?:\.\w+)?)\s*[(<]/g) ?? [];
  return { testy: testy.length, asercje: asercje.length };
}

/**
 * @param {{ pliki: {plik: string, status: string, poprzedni?: string, przed?: string | null, po?: string | null}[],
 *   galaz?: string, baza?: string }} dane `baza`: gałąź bazowa PR (domyślnie main) `przed`: treść z punktu rozejścia (pliku poprzedniego przy zmianie nazwy),
 *   `po`: treść z głowy PR; null = nie udało się pobrać.
 */
export function ocen(dane) {
  const bledy = [];
  const wiersze = [];
  if ((dane.baza ?? 'main') !== 'main') bledy.push(`oceniam tylko PR do main, a baza to ${dane.baza} (po zmianie bazy przebieg rusza sam)`);
  const wzorce =
    typeof dane.galaz === 'string' &&
    dane.galaz.startsWith(GALAZ_WZORCOW) &&
    dane.galaz.length > GALAZ_WZORCOW.length &&
    dane.pliki.every((p) => TYLKO_WZORCE.test(p.plik) && (!p.poprzedni || TYLKO_WZORCE.test(p.poprzedni)));
  const suma = {};
  const dodaj = (r, kiedy, w) => {
    suma[r] ??= { przed: { testy: 0, asercje: 0 }, po: { testy: 0, asercje: 0 } };
    suma[r][kiedy].testy += w.testy;
    suma[r][kiedy].asercje += w.asercje;
  };
  for (const p of dane.pliki) {
    const rPrzed = p.status !== 'added' ? rodzina(p.poprzedni ?? p.plik) : null;
    const rPo = p.status !== 'removed' ? rodzina(p.plik) : null;
    const byl = rPrzed !== null;
    const jest = rPo !== null;
    if (!byl && !jest) continue;
    if ((byl && p.przed == null) || (jest && p.po == null)) {
      bledy.push(`${p.plik}: nie udało się pobrać treści, więc nie da się policzyć testów (fail-closed)`);
      continue;
    }
    const przed = byl ? policz(p.przed) : { testy: 0, asercje: 0 };
    const po = jest ? policz(p.po) : { testy: 0, asercje: 0 };
    if (byl) dodaj(rPrzed, 'przed', przed);
    if (jest) dodaj(rPo, 'po', po);
    wiersze.push(`${p.plik}: testy ${przed.testy} → ${po.testy}, asercje ${przed.asercje} → ${po.asercje}`);
  }
  if (!wzorce) {
    for (const [r, { przed, po }] of Object.entries(suma)) {
      if (po.testy < przed.testy) bledy.push(`${r}: liczba testów spada: ${przed.testy} → ${po.testy}`);
      if (po.asercje < przed.asercje) bledy.push(`${r}: liczba asercji spada: ${przed.asercje} → ${po.asercje}`);
    }
  }
  return { ok: bledy.length === 0, bledy, wiersze, suma, wzorce };
}

// Znaki sterujące z nazw plików z PR nie trafiają do logu jako polecenia `::`.
const widoczne = (tekst) => String(tekst).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?');

export function raport(wynik) {
  const linie = [wynik.ok ? 'Integralność testów: dobrze.' : 'Integralność testów: PR ZATRZYMANY.'];
  for (const b of wynik.bledy) linie.push(`- ${widoczne(b)}`);
  if (!wynik.ok) {
    linie.push(
      'Co zrobić: przywróć usunięte testy i asercje albo zastąp je mocniejszymi w tym samym PR (przeniesienie do innego uruchamianego pliku jest w porządku). Usunięcie testu przestarzałego wzorca idzie tylko PR z gałęzi wzorce/*, który zmienia wyłącznie testy i wzorce.',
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
    const byl = p.status !== 'added' && rodzina(poprzedni ?? p.filename) !== null;
    const jest = p.status !== 'removed' && rodzina(p.filename) !== null;
    if (!byl && !jest) {
      wynik.push({ plik: p.filename, status: p.status, poprzedni });
      continue;
    }
    wynik.push({
      plik: p.filename,
      status: p.status,
      poprzedni,
      przed: byl ? await tresc(baza, poprzedni ?? p.filename, rozejscie, token) : undefined,
      po: jest ? await tresc(baza, p.filename, pr.head.sha, token) : undefined,
    });
  }
  const zTegoRepo = pr.head?.repo?.full_name === repo;
  return { pliki: wynik, galaz: zTegoRepo ? pr.head.ref : undefined, baza: pr.base?.ref };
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
    const rada = / 403 /.test(blad.message) ? ' Za dużo plików testów w jednym PR (limit zapytań API): podziel go.' : '';
    console.error(`Integralność testów: błąd: ${blad.message}.${rada}`);
    process.exitCode = 2;
  });
}
