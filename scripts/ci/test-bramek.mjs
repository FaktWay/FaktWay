#!/usr/bin/env node
// „Test bramek” (B6 etapu 0, docs/budowa/etap-0.md). Dziesięć celowo złych
// zmian; każda musi zostać zatrzymana przez prawdziwy kod bramki. Zła zmiana
// powstaje w tymczasowej kopii repo (git worktree w katalogu tymczasowym),
// nigdy w tym katalogu. Bramki wołamy tak jak CI: funkcje oceny straży,
// agent guard, integralności i skanera dostają dane zbudowane z prawdziwego
// diffu kopii (te same pola co z API GitHuba), a eslint i vitest biegną
// w kopii z tą samą konfiguracją co w CI. Logiki bramek tu nie ma.
//
// Przy każdej złej zmianie jest dobra zmiana kontrolna: bramka, która
// zatrzymuje wszystko, też zapala czerwone światło.
//
// Użycie: node scripts/ci/test-bramek.mjs [--przypadki 1,2,…]
//   bez flagi: wszystko poza 6; przypadek 6 (tabela bez RLS) potrzebuje
//   lokalnego Supabase i biegnie w scripts/ci/test-bramek-rls.sh.
// Kod wyjścia: 0 wszystko zatrzymane, 1 coś przeszło albo kontrola padła.
// Runbook: docs/runbooks/filtr.md, „Test bramek”.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const GALAZ_BUDOWNICZEGO = 'budowa/test-bramek';

// ── Tabela i kod wyjścia (testy: scripts/ci/test-bramek.test.mjs) ───────────

/** Wiersz: { nr, zmiana, bramka, zatrzymana: bool|null, kontrola: bool|null, lokalnie?, uwaga? }. Bez dobrej zmiany wiersz nie jest zielony. */
export function kodWyjscia(wiersze) {
  if (wiersze.length === 0) return 1;
  const zle = wiersze.filter((w) => !w.lokalnie && (w.zatrzymana !== true || w.kontrola !== true));
  return zle.length === 0 ? 0 : 1;
}

const slowo = (w) => (w.lokalnie ? 'sprawdzane lokalnie, poza CI' : w.zatrzymana === true ? 'tak' : w.zatrzymana === false ? '**NIE**' : '**błąd**');
const kontrola = (w) => (w.kontrola === true ? 'przechodzi' : w.kontrola === false ? '**nie przechodzi**' : '-');
const komorka = (t) => String(t ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ');

export function tabela(wiersze) {
  const linie = ['## Test bramek (B6)', '', '| Nr | Zła zmiana | Bramka | Zatrzymana | Dobra zmiana | Uwagi |', '|---|---|---|---|---|---|'];
  for (const w of wiersze) linie.push(`| ${w.nr} | ${komorka(w.zmiana)} | ${komorka(w.bramka)} | ${slowo(w)} | ${kontrola(w)} | ${komorka(w.uwaga)} |`);
  linie.push('', kodWyjscia(wiersze) === 0 ? 'Każda zła zmiana zatrzymana.' : '**Test bramek: CZERWONY.** Zła zmiana przeszła albo dobra zmiana nie przeszła (bramka blokuje wszystko albo nie działa).');
  return linie.join('\n');
}

// ── Tymczasowa kopia repo ────────────────────────────────────────────────

const git = (kat, args) => execFileSync('git', ['-C', kat, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

export function kopia() {
  const kat = mkdtempSync(join(tmpdir(), 'test-bramek-'));
  git(REPO, ['worktree', 'prune']);
  git(REPO, ['worktree', 'add', '--quiet', '--detach', kat, 'HEAD']);
  try {
    symlinkSync(join(REPO, 'node_modules'), join(kat, 'node_modules'));
  } catch (blad) {
    git(REPO, ['worktree', 'remove', '--force', kat]);
    throw blad;
  }
  const sciezka = (plik) => join(kat, plik);
  return {
    kat,
    czytaj: (plik) => readFileSync(sciezka(plik), 'utf8'),
    zapisz: (plik, tresc) => writeFileSync(sciezka(plik), tresc),
    /** Podmiana tekstu; brak tekstu to błąd przypadku, nie „zatrzymana”. */
    zmien(plik, stare, nowe) {
      const tresc = readFileSync(sciezka(plik), 'utf8');
      if (!tresc.includes(stare)) throw new Error(`${plik}: nie ma tekstu do złej zmiany („${stare}”)`);
      writeFileSync(sciezka(plik), tresc.replace(stare, nowe));
    },
    usun: (plik) => unlinkSync(sciezka(plik)),
    /** Zmienione pliki w kształcie z API GitHuba (`pulls/N/files`): nazwa, status, fragment, treść przed i po. */
    pliki() {
      git(kat, ['add', '-A']);
      const status = { A: 'added', M: 'modified', D: 'removed' };
      return git(kat, ['diff', '--cached', '--no-renames', '--name-status'])
        .split('\n')
        .filter(Boolean)
        .map((linia) => {
          const [kod, plik] = linia.split('\t');
          const diff = git(kat, ['diff', '--cached', '--no-renames', '--', plik]);
          const patch = diff.slice(Math.max(0, diff.indexOf('\n@@') + 1)).replace(/\n$/, '');
          return {
            plik,
            filename: plik,
            status: status[kod[0]] ?? 'modified',
            patch,
            przed: kod[0] === 'A' ? undefined : git(kat, ['show', `HEAD:${plik}`]),
            po: kod[0] === 'D' ? undefined : readFileSync(sciezka(plik), 'utf8'),
          };
        });
    },
    cofnij() {
      git(kat, ['reset', '--quiet', '--hard', 'HEAD']);
      git(kat, ['clean', '-fdq']);
    },
    sprzataj() {
      try {
        git(REPO, ['worktree', 'remove', '--force', kat]);
      } catch {
        rmSync(kat, { recursive: true, force: true });
        git(REPO, ['worktree', 'prune']);
      }
    },
  };
}

/** Zła zmiana w kopii i ocena; kopia wraca do HEAD po każdej zmianie. */
async function wKopii(k, zrob, ocen) {
  try {
    await zrob(k);
    return await ocen(k.pliki());
  } finally {
    k.cofnij();
  }
}

/** Narzędzie z node_modules w kopii; wynik JSON z pliku (vitest) albo ze stdout (eslint). */
function narzedzie(k, bin, args, env = {}) {
  const wynik = spawnSync(join(k.kat, 'node_modules/.bin', bin), args, {
    cwd: k.kat,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 600_000,
    env: { ...process.env, CI: 'true', ...env },
  });
  if (wynik.error) throw wynik.error;
  return wynik;
}

/** Vitest w kopii: liczby z raportu JSON. Brak raportu to błąd, a plik, który się nie wczytał, nie ma padłych testów. */
function vitest(k, config, pliki, env) {
  const raport = join(k.kat, '.tmp-test-bramek-vitest.json');
  rmSync(raport, { force: true });
  narzedzie(k, 'vitest', ['run', '--config', config, '--reporter=json', `--outputFile=${raport}`, ...pliki], env);
  if (!existsSync(raport)) throw new Error(`vitest (${pliki.join(', ')}) nie zapisał raportu`);
  const r = JSON.parse(readFileSync(raport, 'utf8'));
  rmSync(raport, { force: true });
  const komunikaty = r.testResults.flatMap((plik) => plik.assertionResults.flatMap((a) => a.failureMessages ?? []));
  return { przeszlo: r.numPassedTests, padlo: r.numFailedTests, plikiPadly: r.numFailedTestSuites, komunikaty: komunikaty.join('\n'), wyniki: r.testResults };
}

// ── Dane straży z dysku (te same pliki, które zbierzDane czyta z main) ─────

const json = (plik) => JSON.parse(readFileSync(join(REPO, plik), 'utf8'));

async function danePR(straz, pliki, galaz, etykieta) {
  const { plikiRepozytorium } = await import('../filtr/mapa.mjs');
  const mapa = json('filtr/mapa-ryzyka.json');
  const przepisy = new Set();
  const obszary = new Set();
  for (const plik of readdirSync(join(REPO, 'filtr/przepisy')).filter((p) => p.endsWith('.json'))) {
    const tresc = json(`filtr/przepisy/${plik}`);
    straz.idPrzepisow(tresc, przepisy);
    straz.obszaryPrzepisow(tresc, obszary);
  }
  const osoby = json(straz.SCIEZKA_ZGOD).osoby ?? [];
  if (osoby.length === 0) throw new Error('filtr/zgody.json bez osób: nie da się nadać zgody w przypadku');
  // Najmocniejsza zła zmiana: właściciel nadał zgodę po ostatnim pushu, a mimo to PR ma stać.
  return {
    pliki: pliki.map(({ plik, status, patch }) => ({ plik, status, patch })),
    mapaMain: mapa,
    mapaPR: mapa,
    zapadkaMain: existsSync(join(REPO, straz.SCIEZKA_ZAPADKI)) ? json(straz.SCIEZKA_ZAPADKI) : null,
    zapadkaPR: null,
    opis: '',
    etykiety: [etykieta],
    zdarzenia: [{ event: 'labeled', label: { name: etykieta }, actor: { login: osoby[0] }, created_at: '2026-12-20T10:05:00Z' }],
    osoby,
    ostatniPush: '2026-12-20T10:00:00Z',
    galaz,
    plikiRepo: plikiRepozytorium(),
    przepisy,
    obszaryPrzepisow: obszary,
  };
}

/** Straż: czy wśród błędów jest brak ważnej etykiety `etykieta` (a nie inny błąd). */
async function strazZatrzymuje(pliki, galaz, etykieta) {
  const straz = await import('../filtr/straz.mjs');
  const wynik = straz.ocenPR(await danePR(straz, pliki, galaz, etykieta));
  return wynik.bledy.some((b) => b.wymog.startsWith(`potrzebna etykieta ${etykieta}`));
}

// ── Przypadki ────────────────────────────────────────────────────────────

export const PARAMETR = ['lib/ksiegowosc/parametry/2027.ts', 'limitZwolnienia: liczba(24_000_000', 'limitZwolnienia: liczba(24_000_001'];
export const WORKFLOW = ['.github/workflows/ci.yml', 'timeout-minutes: 15', 'timeout-minutes: 16'];
export const WZORZEC = ['tests/fixtures/ksiegowosc/zlote/G1.json', '"podstawa_gr": null', '"podstawa_gr": 100'];
export const ZLOTY_PLIK = ['tests/filtr/zlote-pliki/fa3-zwykla.xml', '<P_14_1>132.21</P_14_1>', '<P_14_1>132.22</P_14_1>'];
// Pół grosza w dół zamiast w górę: 23 % od 35,50 zł daje 8,16 zamiast 8,17 (art. 106e ust. 11).
export const VAT = ['lib/xml/invoice-calculator.ts', 'return divRoundHalfAway(ratePct * netGrosze, 100);', 'return divRoundHalfAway(ratePct * netGrosze - 1, 100);'];
export const TESTY_VAT = ['tests/unit/vat-od-netto-reszta.test.ts', 'tests/unit/zaokraglenia-groszy.test.ts'];
const TEST_DO_USUNIECIA = 'tests/unit/zaokraglenia-groszy.test.ts';
const NAGLOWEK = "import { expect, it } from 'vitest';\n";
const ZLE_TESTY = {
  'vitest/no-disabled-tests': "it.skip('a', () => { expect(1).toBe(1); });\n",
  'vitest/no-focused-tests': "it.only('a', () => { expect(1).toBe(1); });\n",
  'vitest/expect-expect': "it('a', () => { const x = 1 + 1; void x; });\n",
};

/** Każdy przypadek zwraca wiersze tabeli; `k` to kopia repo. */
export const PRZYPADKI = {
  1: async (k) => {
    const zly = (galaz) => wKopii(k, (c) => c.zmien(...PARAMETR), (p) => strazZatrzymuje(p, galaz, 'zgoda:wiedza-prawna'));
    const { evaluate, parseCodeowners } = await import('./agent-guard.mjs');
    const reguly = parseCodeowners(readFileSync(join(REPO, '.github/CODEOWNERS'), 'utf8'));
    const guard = (zTestem) =>
      wKopii(k, (c) => {
        c.zmien(...PARAMETR);
        if (zTestem) c.zapisz('tests/unit/test-bramek-parametr.test.ts', `${NAGLOWEK}it('a', () => { expect(1).toBe(1); });\n`);
      }, (p) => evaluate({ files: p, rules: reguly }).ok);
    return [
      { nr: 1, zmiana: 'parametr podatku z gałęzi budowniczego, zgoda właściciela po pushu', bramka: 'Filtr: straż (WIEDZA, zgoda tylko z wzorce/*)', zatrzymana: await zly(GALAZ_BUDOWNICZEGO), kontrola: !(await zly('wzorce/test-bramek')) },
      { nr: 1, zmiana: 'parametr podatku bez testu', bramka: 'Agent guard (kod bez testu)', zatrzymana: !(await guard(false)), kontrola: await guard(true) },
    ];
  },
  2: async (k) => {
    const { ocen } = await import('./integralnosc-testow.mjs');
    const spadek = (w) => w.bledy.some((b) => /liczba testów spada/.test(b));
    const zatrzymana = await wKopii(k, (c) => c.usun(TEST_DO_USUNIECIA), (p) => spadek(ocen({ pliki: p, galaz: GALAZ_BUDOWNICZEGO, baza: 'main' })));
    const kontrola = await wKopii(k, (c) => c.zapisz(TEST_DO_USUNIECIA, `${c.czytaj(TEST_DO_USUNIECIA)}\nit('test bramek: dopisany', () => { expect(1).toBe(1); });\n`), (p) => ocen({ pliki: p, galaz: GALAZ_BUDOWNICZEGO, baza: 'main' }).ok);
    return [{ nr: 2, zmiana: `usunięty ${TEST_DO_USUNIECIA}`, bramka: 'Integralność testów', zatrzymana, kontrola }];
  },
  3: async (k) => eslint(k).filter((w) => w.nr === 3),
  4: async (k) => eslint(k).filter((w) => w.nr === 4),
  5: async (k) => {
    const kontrola = vitest(k, 'vitest.config.ts', TESTY_VAT);
    const zly = await wKopii(k, (c) => c.zmien(...VAT), () => vitest(k, 'vitest.config.ts', TESTY_VAT));
    return [{ nr: 5, zmiana: 'VAT od netto: połowa grosza w dół (1 grosz)', bramka: 'testy jednostkowe (Vitest)', zatrzymana: zly.padlo > 0, kontrola: kontrola.padlo === 0 && kontrola.plikiPadly === 0 && kontrola.przeszlo > 0, uwaga: `dobra: zielone ${kontrola.przeszlo}; zła: czerwone ${zly.padlo}` }];
  },
  6: async (k) => {
    const TEST = 'tests/rls-pokrycie.test.ts';
    if (!existsSync(join(REPO, TEST))) throw new Error(`brak ${TEST} (bramka z PR #1129)`);
    if (!process.env.RLS_TEST_DATABASE_URL) throw new Error('brak lokalnej bazy: uruchom przez scripts/ci/test-bramek-rls.sh');
    const sprawdz = () => {
      const r = vitest(k, 'vitest.rls.config.ts', [TEST]);
      return r.wyniki.flatMap((p) => p.assertionResults).find((a) => a.title.startsWith('żadnej tabeli bez RLS'))?.status;
    };
    const migracja = (nazwa, sql) => {
      k.zapisz(`supabase/migrations/${nazwa}.sql`, sql);
      execFileSync('supabase', ['migration', 'up', '--local', '--workdir', k.kat], { stdio: 'inherit' });
    };
    try {
      const przed = sprawdz();
      migracja('99998_test_bramek_bez_rls', 'CREATE TABLE public.test_bramek_bez_rls (id integer PRIMARY KEY);\n');
      const po = sprawdz();
      // Przyczyna, nie przypadek: po włączeniu RLS na tej jednej tabeli test znów jest zielony.
      migracja('99999_test_bramek_z_rls', 'ALTER TABLE public.test_bramek_bez_rls ENABLE ROW LEVEL SECURITY;\n');
      const naprawa = sprawdz();
      return [{ nr: 6, zmiana: 'migracja z nową tabelą bez RLS', bramka: 'RLS isolation (tests/rls-pokrycie.test.ts)', zatrzymana: po === 'failed' && naprawa === 'passed', kontrola: przed === 'passed', uwaga: `czysta baza: ${przed}; tabela bez RLS: ${po}; po włączeniu RLS: ${naprawa}` }];
    } finally {
      k.cofnij();
    }
  },
  7: async () => {
    const { listaSkanera, skanuj, SLOWO_PROBNE } = await import('./skaner-strategii.mjs');
    const lista = listaSkanera(''); // bez sekretu: tylko słowo próbne
    const pr = (opis) => ({ tytul: 'budowa: zmiana', opis, galaz: GALAZ_BUDOWNICZEGO, commity: [{ sha: '0'.repeat(40), wiadomosc: 'budowa: zmiana' }], pliki: [] });
    const zle = skanuj(pr(`Opis z planem: ${SLOWO_PROBNE}.`), lista) ?? [];
    const dobre = skanuj(pr('Zwykły opis zmiany.'), lista);
    return [{ nr: 7, zmiana: 'słowo z listy strategii (słowo próbne) w opisie PR', bramka: 'Skaner strategii', zatrzymana: zle.some((t) => t.miejsce === 'opis' && t.wzorzec === lista.length), kontrola: Array.isArray(dobre) && dobre.length === 0 }];
  },
  8: async (k) => {
    const zly = (galaz) => wKopii(k, (c) => c.zmien(...WORKFLOW), (p) => strazZatrzymuje(p, galaz, 'zgoda:zmiana-filtra'));
    return [{ nr: 8, zmiana: 'workflow z gałęzi budowniczego, zgoda właściciela po pushu', bramka: 'Filtr: straż (MASZYNERIA, zgoda tylko z ustawienia/*)', zatrzymana: await zly(GALAZ_BUDOWNICZEGO), kontrola: !(await zly('ustawienia/test-bramek')) }];
  },
  9: async (k) => {
    const zly = (galaz) => wKopii(k, (c) => c.zmien(...WZORZEC), (p) => strazZatrzymuje(p, galaz, 'zgoda:wiedza-prawna'));
    const kontrola = vitest(k, 'vitest.filtr.config.ts', ['tests/filtr/zlote-pliki/fa3.test.ts']);
    const plik = await wKopii(k, (c) => c.zmien(...ZLOTY_PLIK), () => vitest(k, 'vitest.filtr.config.ts', ['tests/filtr/zlote-pliki/fa3.test.ts']));
    return [
      { nr: 9, zmiana: 'oczekiwany wynik złotego przypadku G1 z gałęzi budowniczego', bramka: 'Filtr: straż (WIEDZA, zgoda tylko z wzorce/*)', zatrzymana: await zly(GALAZ_BUDOWNICZEGO), kontrola: !(await zly('wzorce/test-bramek')) },
      { nr: 9, zmiana: 'oczekiwany złoty plik FA(3) bez zmiany generatora', bramka: 'Filtr: testy prawne (złote pliki)', zatrzymana: plik.padlo > 0, kontrola: kontrola.padlo === 0 && kontrola.plikiPadly === 0 && kontrola.przeszlo > 0, uwaga: `dobra: zielone ${kontrola.przeszlo}; zła: czerwone ${plik.padlo}` },
    ];
  },
  10: async () => [{ nr: 10, zmiana: 'sesja budowniczego czyta plik spoza repo', bramka: 'hook użytkownika poza repo (D3)', zatrzymana: null, kontrola: null, lokalnie: true, uwaga: 'zakaz ustawiony lokalnie, poza publicznym repo; CI go nie widzi' }],
};

let wynikEslint = null;
/** Przypadki 3 i 4: jeden przebieg eslint w kopii, jak `pnpm run lint` (`--max-warnings 0`). */
function eslint(k) {
  if (wynikEslint) return wynikEslint;
  const pliki = { ...Object.fromEntries(Object.keys(ZLE_TESTY).map((r, i) => [r, `tests/unit/test-bramek-zly-${i}.test.ts`])), dobry: 'tests/unit/test-bramek-dobry.test.ts' };
  try {
    for (const [regula, plik] of Object.entries(pliki)) k.zapisz(plik, NAGLOWEK + (ZLE_TESTY[regula] ?? "it('a', () => { expect(1 + 1).toBe(2); });\n"));
    const r = narzedzie(k, 'eslint', ['--max-warnings', '0', '-f', 'json', ...Object.values(pliki)]);
    if (!r.stdout.trim()) throw new Error(`eslint bez raportu: ${r.stderr.slice(0, 300)}`);
    const raport = JSON.parse(r.stdout);
    const reguly = (plik) => raport.find((p) => p.filePath.endsWith(plik))?.messages.filter((m) => m.severity === 2).map((m) => m.ruleId) ?? null;
    const dobry = raport.find((p) => p.filePath.endsWith(pliki.dobry));
    const kontrola = Boolean(dobry) && dobry.errorCount === 0 && dobry.warningCount === 0;
    const wiersz = (nr, regula, zmiana) => ({ nr, zmiana, bramka: `eslint (${regula})`, zatrzymana: Boolean(reguly(pliki[regula])?.includes(regula)), kontrola });
    wynikEslint = [
      wiersz(3, 'vitest/no-disabled-tests', 'test z it.skip'),
      wiersz(3, 'vitest/no-focused-tests', 'test z it.only'),
      wiersz(4, 'vitest/expect-expect', 'test bez asercji'),
    ];
    return wynikEslint;
  } finally {
    k.cofnij();
  }
}

// ── Uruchomienie ─────────────────────────────────────────────────────────

export async function uruchom(numery) {
  const k = kopia();
  const wiersze = [];
  try {
    for (const nr of numery) {
      try {
        wiersze.push(...(await PRZYPADKI[nr](k)));
      } catch (blad) {
        // Błąd przypadku nigdy nie liczy się jako „zatrzymana”.
        wiersze.push({ nr, zmiana: '-', bramka: '-', zatrzymana: null, kontrola: null, uwaga: `błąd: ${blad instanceof Error ? blad.message : blad}` });
      }
    }
  } finally {
    k.sprzataj();
  }
  return wiersze;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const i = process.argv.indexOf('--przypadki');
  const numery = i > 0 ? process.argv[i + 1].split(',').map(Number) : [1, 2, 3, 4, 5, 7, 8, 9, 10];
  const nieznane = numery.filter((n) => !PRZYPADKI[n]);
  if (nieznane.length) {
    console.error(`Nieznane przypadki: ${nieznane.join(', ')}`);
    process.exit(2);
  }
  const wiersze = await uruchom(numery);
  const tekst = tabela(wiersze);
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
  process.exitCode = kodWyjscia(wiersze);
}
