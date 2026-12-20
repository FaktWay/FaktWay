// Testy kontroli „Wpis księgowej AI” (B2 etapu 0, docs/budowa/etap-0.md).
// Każdy test pokazuje złą zmianę wiedzy prawnej, którą kontrola zatrzymuje:
// zła gałąź, brak wpisu w manifeście, zły skrót, reguła bez dwóch kluczy,
// commit spoza main, brak tokenu. Dane reguł są zmyślone (tylko układ pól).
// Wywołania API idą przez podstawiony fetch, bez sieci.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { WIEDZA } from '../filtr/straz.mjs';
import { CHRONIONE } from './automat-scalania.mjs';
import { czytajManifest, nowePozycje, ocenRegule, SCIEZKA_MANIFESTU, sciezkiWiedzy, sprawdz } from './wpis-ksiegowej.mjs';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/wpis-ksiegowej.yml', import.meta.url), 'utf8');
const CI = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

const REPO = 'FaktWay/FaktWay';
const GLOWA = 'a'.repeat(40);
const COMMIT = 'c'.repeat(40);
const OBCY = 'd'.repeat(40);
const TAJNE = 'NAPIS-KTOREGO-NIE-MA-W-LOGU-7f3e';
const PARAMETR = 'lib/ksiegowosc/parametry/zus-2027.ts';

const regula = (zmiany = {}) => ({
  numer: 'R-0007',
  wersja: 2,
  obszar: 'skladki',
  tytul: `tytuł ${TAJNE}`,
  tresc: `treść ${TAJNE}`,
  przyklady: [{ opis: TAJNE, wejscie_kalkulatora: {}, wynik_kalkulatora: {}, wersja_kalkulatora: '1', wyliczenie: TAJNE }],
  podstawa_prawna: 'art. 1',
  data: '2026-12-01',
  klucz_1: { decyzja: 'zgoda', sesja: 's-1', data: '2026-12-01', uzasadnienie: TAJNE },
  klucz_2: { decyzja: 'zgoda', sesja: 's-2', data: '2026-12-02', uzasadnienie: TAJNE, sprawdzone_kontrprzyklady: [TAJNE] },
  status: 'zatwierdzona',
  zastepuje: null,
  zastapiona_przez: null,
  powod_zmiany: TAJNE,
  karta_zrodlowa: TAJNE,
  obszary_sprawdzianu: [],
  ...zmiany,
});
const bajty = (obiekt) => Buffer.from(JSON.stringify(obiekt, null, 2));
const skrot = (b) => createHash('sha256').update(b).digest('hex');
const wpis = (b, zmiany = {}) => ({ regula: 'R-0007', wersja: 2, commit: COMMIT, sha256: skrot(b), ...zmiany });
const manifest = (pliki) => JSON.stringify({ wersja: 1, pliki });

/** Podstawiony fetch: PR, pliki, manifest z głowy i z main, porównanie i plik reguły w FaktWay/ksiegowa. */
function swiat({
  galaz = 'wzorce/r-0007',
  zRepo = REPO,
  baza = 'main',
  pliki = [{ filename: PARAMETR, status: 'modified' }, { filename: SCIEZKA_MANIFESTU, status: 'modified' }],
  plikReguly = bajty(regula()),
  manifestGlowy,
  manifestMain = null,
  statusPorownania = 'ahead',
  glowa = GLOWA,
} = {}) {
  const pr = { number: 5, changed_files: pliki.length, head: { sha: glowa, ref: galaz, repo: { full_name: zRepo } }, base: { ref: baza } };
  const glowy = manifestGlowy === undefined ? manifest({ [PARAMETR]: [wpis(plikReguly)] }) : manifestGlowy;
  const wywolania = [];
  const odp = (status, cialo) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => cialo,
    text: async () => (typeof cialo === 'string' ? cialo : JSON.stringify(cialo)),
    arrayBuffer: async () => {
      const b = Buffer.isBuffer(cialo) ? cialo : Buffer.from(String(cialo));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
  });
  const fetch = async (url, opcje) => {
    const u = new URL(url);
    const sciezka = u.pathname;
    wywolania.push({ sciezka, auth: opcje?.headers?.Authorization });
    if (sciezka === `/repos/${REPO}/pulls/5`) return odp(200, pr);
    if (sciezka === `/repos/${REPO}/pulls/5/files`) return odp(200, u.searchParams.get('page') === '1' ? pliki : []);
    if (sciezka === `/repos/${REPO}/contents/${SCIEZKA_MANIFESTU}`) {
      const tresc = u.searchParams.get('ref') === GLOWA ? glowy : manifestMain;
      return tresc == null ? odp(404, 'Not Found') : odp(200, tresc);
    }
    if (sciezka.startsWith('/repos/FaktWay/ksiegowa/compare/')) {
      const [od] = sciezka.slice('/repos/FaktWay/ksiegowa/compare/'.length).split('...');
      if (od === OBCY) return odp(200, { status: 'diverged' });
      return odp(200, { status: statusPorownania });
    }
    if (sciezka === '/repos/FaktWay/ksiegowa/contents/rejestr/R-0007-v2.json') {
      return plikReguly == null ? odp(404, 'Not Found') : odp(200, plikReguly);
    }
    return odp(404, `nieznane ${sciezka}`);
  };
  return { fetch, wywolania };
}

const uruchom = (opcje = {}, { tokenKsiegowej = 'tk', glowa = GLOWA } = {}) => {
  const s = swiat(opcje);
  return sprawdz({ repo: REPO, numer: 5, glowa, token: 'tp', tokenKsiegowej, fetch: s.fetch }).then((w) => ({ ...w, tekst: w.linie.join('\n'), wywolania: s.wywolania }));
};

test('manifest leży na liście WIEDZA (zmienia go tylko gałąź wzorce/*)', () => {
  assert.ok(WIEDZA.includes('filtr/wzorce/**'));
});

test('dopasowanie plików: nazwa, poprzednia nazwa przy przeniesieniu i usunięcie', () => {
  assert.deepEqual(sciezkiWiedzy([{ filename: 'lib/a.ts', status: 'modified' }]), []);
  assert.deepEqual(sciezkiWiedzy([{ filename: 'lib/a.ts', previous_filename: PARAMETR, status: 'renamed' }]), [PARAMETR]);
  assert.deepEqual(sciezkiWiedzy([{ filename: 'filtr/przepisy/vat.json', status: 'removed' }]), ['filtr/przepisy/vat.json']);
});

test('brak plików WIEDZA: nie dotyczy, sukces bez tokenu i bez zapytań do FaktWay/ksiegowa', async () => {
  const w = await uruchom({ galaz: 'claude/x', pliki: [{ filename: 'lib/a.ts', status: 'modified' }] }, { tokenKsiegowej: '' });
  assert.equal(w.ok, true);
  assert.match(w.tekst, /nie dotyczy/);
  assert.ok(w.wywolania.every((x) => !x.sciezka.includes('ksiegowa')));
});

test('poprawny wpis: sukces, w logu tylko numer, wersja i wynik', async () => {
  const w = await uruchom();
  assert.equal(w.ok, true, w.tekst);
  assert.match(w.tekst, /R-0007 v2 \(commit ccccccc\): zatwierdzona, dwa klucze, skrót zgodny/);
  assert.ok(w.wywolania.filter((x) => x.sciezka.includes('ksiegowa')).every((x) => x.auth === 'Bearer tk'), 'token księgowej tylko do FaktWay/ksiegowa');
  assert.ok(w.wywolania.filter((x) => !x.sciezka.includes('ksiegowa')).every((x) => x.auth === 'Bearer tp'));
});

test('WIEDZA z gałęzi innej niż wzorce/* albo z forka: porażka', async () => {
  for (const opcje of [{ galaz: 'claude/x' }, { galaz: 'ustawienia/x' }, { galaz: 'wzorce/' }, { galaz: 'wzorce/x', zRepo: 'obcy/FaktWay' }]) {
    const w = await uruchom(opcje);
    assert.equal(w.ok, false, JSON.stringify(opcje));
    assert.match(w.tekst, /gałęzi wzorce\/\*/);
  }
});

test('przeniesienie albo usunięcie pliku WIEDZA też wymaga gałęzi wzorce/* i wpisu', async () => {
  const przeniesienie = [{ filename: 'lib/inne/zus.ts', previous_filename: PARAMETR, status: 'renamed' }];
  assert.equal((await uruchom({ galaz: 'claude/x', pliki: przeniesienie })).ok, false);
  const usuniecie = [{ filename: 'filtr/przepisy/vat.json', status: 'removed' }];
  const w = await uruchom({ pliki: usuniecie });
  assert.equal(w.ok, false);
  assert.match(w.tekst, /filtr\/przepisy\/vat\.json/);
});

test('plik WIEDZA bez nowego wpisu w manifeście (także gdy wpis jest już w main): porażka z listą plików', async () => {
  const b = bajty(regula());
  const bezWpisu = await uruchom({ manifestGlowy: manifest({}) });
  assert.equal(bezWpisu.ok, false);
  assert.match(bezWpisu.tekst, /bez nowego wpisu[^\n]*\n[^\n]*zus-2027\.ts/);
  const staryWpis = manifest({ [PARAMETR]: [wpis(b)] });
  const w = await uruchom({ manifestGlowy: staryWpis, manifestMain: staryWpis, pliki: [{ filename: PARAMETR, status: 'modified' }] });
  assert.equal(w.ok, false);
  assert.match(w.tekst, /bez nowego wpisu/);
});

test('brak manifestu albo zły układ manifestu: porażka', async () => {
  for (const manifestGlowy of [null, '{', JSON.stringify({ wersja: 2, pliki: {} }), manifest({ [PARAMETR]: [{ regula: 'R-7', wersja: 2, commit: COMMIT, sha256: 'x' }] }), manifest({ [PARAMETR]: [wpis(bajty(regula()), { commit: 'c'.repeat(7) })] })]) {
    const w = await uruchom({ manifestGlowy });
    assert.equal(w.ok, false, String(manifestGlowy));
    assert.match(w.tekst, /manifest/i);
  }
});

test('skrót niezgodny z manifestem: porażka', async () => {
  const w = await uruchom({ manifestGlowy: manifest({ [PARAMETR]: [wpis(bajty(regula()), { sha256: 'e'.repeat(64) })] }) });
  assert.equal(w.ok, false);
  assert.match(w.tekst, /R-0007 v2[^\n]*skrót niezgodny/);
});

test('reguła, która się nie liczy: porażka', async () => {
  const przypadki = [
    [{ status: 'w-trakcie' }, /status: w-trakcie/],
    [{ status: 'nie-rozstrzygam' }, /status: nie-rozstrzygam/],
    [{ status: 'zastapiona' }, /status: zastapiona/],
    [{ klucz_2: { decyzja: 'sprzeciw', sesja: 's-2' } }, /klucz 2: sprzeciw/],
    [{ klucz_2: { decyzja: 'oczekuje', sesja: 's-2' } }, /klucz 2: oczekuje/],
    [{ klucz_1: { decyzja: 'oczekuje', sesja: 's-1' } }, /klucz 1: oczekuje/],
    [{ klucz_2: { decyzja: 'zgoda', sesja: 's-1' } }, /ta sama sesja/],
    [{ klucz_1: { decyzja: 'zgoda', sesja: '' } }, /brak sesji/],
    [{ klucz_2: undefined }, /klucz 2: brak/],
    [{ zastapiona_przez: 'R-0007-v3' }, /zastąpiona/],
    [{ numer: 'R-0008' }, /numer albo wersja/],
    [{ wersja: 3 }, /numer albo wersja/],
  ];
  for (const [zmiany, oczekiwany] of przypadki) {
    const b = bajty(regula(zmiany));
    const w = await uruchom({ plikReguly: b });
    assert.equal(w.ok, false, JSON.stringify(zmiany));
    assert.match(w.tekst, oczekiwany);
    assert.doesNotMatch(w.tekst, /R-0007-v3/, 'wartość zastapiona_przez nie trafia do logu');
  }
});

test('nieznana wartość statusu albo decyzji nie trafia do logu', () => {
  const b = bajty(regula({ status: TAJNE, klucz_2: { decyzja: TAJNE, sesja: 's-2' } }));
  const w = ocenRegule(wpis(b), { osiagalny: true, bajty: b });
  assert.equal(w.ok, false);
  assert.match(w.wiersz, /status: nieznany/);
  assert.match(w.wiersz, /klucz 2: nieznana/);
  assert.ok(!w.wiersz.includes(TAJNE));
});

test('commit spoza main FaktWay/ksiegowa albo brak pliku przy commicie: porażka', async () => {
  for (const statusPorownania of ['behind', 'diverged']) {
    const w = await uruchom({ statusPorownania });
    assert.equal(w.ok, false, statusPorownania);
    assert.match(w.tekst, /nieosiągalny z main/);
  }
  const brak = await uruchom({ plikReguly: null, manifestGlowy: manifest({ [PARAMETR]: [wpis(Buffer.from('x'))] }) });
  assert.equal(brak.ok, false);
  assert.match(brak.tekst, /brak pliku rejestr\/R-0007-v2\.json/);
});

test('kilka reguł przy pliku: każda nowa musi się liczyć', async () => {
  const b = bajty(regula());
  const w = await uruchom({ manifestGlowy: manifest({ [PARAMETR]: [wpis(b), wpis(b, { commit: OBCY })] }) });
  assert.equal(w.ok, false);
  assert.match(w.tekst, /R-0007 v2 \(commit ccccccc\): zatwierdzona/);
  assert.match(w.tekst, /R-0007 v2 \(commit ddddddd\): [^\n]*nieosiągalny z main/);
});

test('brak tokenu przy zmianie WIEDZA: porażka z poleceniem dla właściciela', async () => {
  const w = await uruchom({}, { tokenKsiegowej: '' });
  assert.equal(w.ok, false);
  assert.match(w.tekst, /KSIEGOWA_ODCZYT_TOKEN/);
  assert.ok(w.wywolania.every((x) => !x.sciezka.includes('ksiegowa')));
});

test('głowa PR zmieniona w trakcie albo baza inna niż main: porażka', async () => {
  assert.equal((await uruchom({ glowa: 'b'.repeat(40) })).ok, false);
  assert.equal((await uruchom({ baza: 'inna' })).ok, false);
});

test('log nie zawiera treści reguły ani treści odpowiedzi API, także gdy plik nie jest JSON', async () => {
  const zepsuty = Buffer.from(`{"tresc": "${TAJNE}" zepsute`);
  for (const opcje of [{}, { plikReguly: bajty(regula({ status: 'w-trakcie' })) }, { plikReguly: zepsuty, manifestGlowy: manifest({ [PARAMETR]: [wpis(zepsuty)] }) }]) {
    const w = await uruchom(opcje);
    assert.ok(!w.tekst.includes(TAJNE), w.tekst);
    assert.ok(!w.tekst.includes('art. 1'));
  }
  const nieJson = await uruchom({ plikReguly: zepsuty, manifestGlowy: manifest({ [PARAMETR]: [wpis(zepsuty)] }) });
  assert.match(nieJson.tekst, /nie jest poprawnym JSON/);
});

test('manifest: nowe pozycje to te, których nie ma w main', () => {
  const b = bajty(regula());
  const glowa = czytajManifest(manifest({ [PARAMETR]: [wpis(b), wpis(b, { commit: OBCY })] })).manifest;
  const main = czytajManifest(manifest({ [PARAMETR]: [wpis(b)] })).manifest;
  assert.deepEqual(nowePozycje(glowa, main).map((p) => p.commit), [OBCY]);
});

test('workflow: pull_request_target, kod z main, sekret tylko w kroku skryptu, środowisko ksiegowa', () => {
  assert.match(WORKFLOW, /pull_request_target:\n\s+types: \[opened, synchronize, reopened, edited, ready_for_review\]/);
  assert.match(WORKFLOW, /name: Wpis księgowej AI/);
  assert.match(WORKFLOW, /merge_group:/);
  assert.match(WORKFLOW, /environment: ksiegowa/);
  assert.match(WORKFLOW, /persist-credentials: false/);
  assert.doesNotMatch(WORKFLOW, /ref: \$\{\{ github\.event\.pull_request\.head/);
  assert.doesNotMatch(WORKFLOW, /pnpm install|npm (?:ci|install)/);
  assert.equal(WORKFLOW.match(/secrets\./g)?.length, 1);
  assert.match(WORKFLOW, /KSIEGOWA_TOKEN: \$\{\{ secrets\.KSIEGOWA_ODCZYT_TOKEN \}\}/);
  for (const uses of WORKFLOW.match(/uses: \S+/g) ?? []) assert.match(uses, /@[0-9a-f]{40}$/, uses);
  assert.equal(CHRONIONE['Wpis księgowej AI'], '.github/workflows/wpis-ksiegowej.yml');
  assert.match(CI, /node --test scripts\/ci\/wpis-ksiegowej\.test\.mjs/);
});

test('sam manifest bez nowych wpisów (usunięty wpis): dobrze, nic do sprawdzenia w FaktWay/ksiegowa', async () => {
  const b = bajty(regula());
  const w = await uruchom({
    pliki: [{ filename: SCIEZKA_MANIFESTU, status: 'modified' }],
    manifestGlowy: manifest({}),
    manifestMain: manifest({ [PARAMETR]: [wpis(b)] }),
  });
  assert.equal(w.ok, true, w.tekst);
  assert.ok(w.wywolania.every((x) => !x.sciezka.includes('ksiegowa')));
});

test('błąd API FaktWay/ksiegowa: wyjątek bez treści odpowiedzi', async () => {
  const s = swiat();
  const fetch = async (url, opcje) =>
    url.includes('/ksiegowa/') ? { ok: false, status: 500, json: async () => ({ message: TAJNE }), text: async () => TAJNE } : s.fetch(url, opcje);
  await assert.rejects(sprawdz({ repo: REPO, numer: 5, glowa: GLOWA, token: 'tp', tokenKsiegowej: 'tk', fetch }), (blad) => {
    assert.match(blad.message, /GitHub API 500/);
    assert.ok(!blad.message.includes(TAJNE));
    return true;
  });
});
