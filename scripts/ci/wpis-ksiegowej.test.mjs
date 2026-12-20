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
  regulaNaMain = plikReguly,
  nastepnaNaMain = null,
  dostepDoKsiegowej = true,
  zmienPoPlikach = false,
  zmienionePliki = pliki.length,
} = {}) {
  const pr = { number: 5, changed_files: zmienionePliki, head: { sha: glowa, ref: galaz, repo: { full_name: zRepo } }, base: { ref: baza } };
  let odczytyPR = 0;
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
    if (sciezka === `/repos/${REPO}/pulls/5`) {
      odczytyPR++;
      return odp(200, zmienPoPlikach && odczytyPR > 1 ? { ...pr, head: { ...pr.head, sha: 'f'.repeat(40) } } : pr);
    }
    if (sciezka === `/repos/${REPO}/pulls/5/files`) {
      const strona = Number(u.searchParams.get('page'));
      return odp(200, pliki.slice((strona - 1) * 100, strona * 100));
    }
    if (sciezka === '/repos/FaktWay/ksiegowa') return dostepDoKsiegowej ? odp(200, { private: true }) : odp(404, 'Not Found');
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
      const tresc = u.searchParams.get('ref') === 'main' ? regulaNaMain : plikReguly;
      return tresc == null ? odp(404, 'Not Found') : odp(200, tresc);
    }
    if (sciezka === '/repos/FaktWay/ksiegowa/contents/rejestr/R-0007-v3.json' && u.searchParams.get('ref') === 'main') {
      return nastepnaNaMain == null ? odp(404, 'Not Found') : odp(200, nastepnaNaMain);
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

test('sam manifest bez nowych wpisów (inny układ tekstu): dobrze, nic do sprawdzenia w FaktWay/ksiegowa', async () => {
  const b = bajty(regula());
  const pliki = { [PARAMETR]: [wpis(b)] };
  const w = await uruchom({
    pliki: [{ filename: SCIEZKA_MANIFESTU, status: 'modified' }],
    manifestGlowy: JSON.stringify({ wersja: 1, pliki }, null, 2),
    manifestMain: manifest(pliki),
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

// ── Po drugim czytelniku ────────────────────────────────────────────────

test('ponowne użycie reguły z main: inny commit, inna ścieżka, usunięcie i ponowne dodanie: porażka', async () => {
  const b = bajty(regula());
  const zMain = manifest({ [PARAMETR]: [wpis(b)] });
  const INNA = 'lib/ksiegowosc/parametry/pit-2027.ts';
  const przypadki = [
    ['inny commit', manifest({ [PARAMETR]: [wpis(b), wpis(b, { commit: 'e'.repeat(40) })] }), [{ filename: PARAMETR, status: 'modified' }]],
    ['inna ścieżka', manifest({ [PARAMETR]: [wpis(b)], [INNA]: [wpis(b)] }), [{ filename: INNA, status: 'modified' }]],
  ];
  for (const [opis, manifestGlowy, zmiany] of przypadki) {
    const w = await uruchom({ manifestMain: zMain, manifestGlowy, pliki: [...zmiany, { filename: SCIEZKA_MANIFESTU, status: 'modified' }] });
    assert.equal(w.ok, false, opis);
    assert.match(w.tekst, /R-0007 v2 już użyta/, opis);
  }
  const usuniecie = await uruchom({ manifestMain: zMain, manifestGlowy: manifest({}), pliki: [{ filename: SCIEZKA_MANIFESTU, status: 'modified' }] });
  assert.equal(usuniecie.ok, false, 'usunięcie wpisu z manifestu');
  assert.match(usuniecie.tekst, /tylko do dopisywania/);
});

test('reguła zmieniona albo zastąpiona na main FaktWay/ksiegowa po przypiętym commicie: porażka', async () => {
  const zmieniona = await uruchom({ regulaNaMain: bajty(regula({ zastapiona_przez: 'R-0007-v3' })) });
  assert.equal(zmieniona.ok, false);
  assert.match(zmieniona.tekst, /na main FaktWay\/ksiegowa plik reguły jest inny/);
  assert.equal((await uruchom({ regulaNaMain: null })).ok, false, 'plik usunięty z main');
  const nastepna = await uruchom({ nastepnaNaMain: bajty(regula({ wersja: 3 })) });
  assert.equal(nastepna.ok, false);
  assert.match(nastepna.tekst, /nowsza wersja v3/);
});

test('token bez dostępu do FaktWay/ksiegowa: porażka z odesłaniem do tokenu, nie „commit nieosiągalny”', async () => {
  const w = await uruchom({ dostepDoKsiegowej: false });
  assert.equal(w.ok, false);
  assert.match(w.tekst, /token nie widzi FaktWay\/ksiegowa/);
  assert.doesNotMatch(w.tekst, /nieosiągalny/);
});

test('sesje różne tylko wielkością liter albo znakiem niewidocznym: ta sama sesja', () => {
  for (const sesja of ['S-1', 's-1\u200b', ' s-1 ']) {
    const b = bajty(regula({ klucz_2: { decyzja: 'zgoda', sesja } }));
    assert.match(ocenRegule(wpis(b), { osiagalny: true, bajty: b }).wiersz, /ta sama sesja/, JSON.stringify(sesja));
  }
});

test('stronicowanie listy plików, obcięta lista i zmiana głowy po pobraniu plików', async () => {
  const duzo = [...Array.from({ length: 150 }, (_, i) => ({ filename: `lib/a${i}.ts`, status: 'modified' })), { filename: PARAMETR, status: 'modified' }, { filename: SCIEZKA_MANIFESTU, status: 'modified' }];
  const w = await uruchom({ pliki: duzo });
  assert.equal(w.ok, true, w.tekst);
  assert.ok(w.wywolania.some((x) => x.sciezka.endsWith('/files')));
  const uciete = await uruchom({ pliki: [{ filename: 'lib/a.ts', status: 'modified' }], zmienionePliki: 3001 });
  assert.equal(uciete.ok, false);
  assert.match(uciete.tekst, /obcięło listę plików/);
  const zmiana = await uruchom({ zmienPoPlikach: true, galaz: 'claude/x', pliki: [{ filename: 'lib/a.ts', status: 'modified' }] });
  assert.equal(zmiana.ok, false, 'nawet „nie dotyczy” wymaga stałej głowy');
  assert.match(zmiana.tekst, /zmieniła się w trakcie/);
});

test('commit równy main (identical) i kopia pliku wiedzy (copied)', async () => {
  assert.equal((await uruchom({ statusPorownania: 'identical' })).ok, true);
  const kopia = [{ filename: 'lib/ksiegowosc/parametry/kopia.ts', previous_filename: PARAMETR, status: 'copied' }, { filename: SCIEZKA_MANIFESTU, status: 'modified' }];
  const w = await uruchom({ pliki: kopia });
  assert.equal(w.ok, false, 'kopia bez wpisu dla nowej ścieżki');
  assert.match(w.tekst, /kopia\.ts/);
});

test('przeniesienie między dwiema ścieżkami wiedzy: wpis potrzebny dla obu', async () => {
  const NOWA = 'lib/ksiegowosc/parametry/zus-nowe.ts';
  const pliki = [{ filename: NOWA, previous_filename: PARAMETR, status: 'renamed' }, { filename: SCIEZKA_MANIFESTU, status: 'modified' }];
  const b = bajty(regula());
  const tylkoNowa = await uruchom({ pliki, manifestGlowy: manifest({ [NOWA]: [wpis(b)] }) });
  assert.equal(tylkoNowa.ok, false);
  assert.match(tylkoNowa.tekst, /zus-2027\.ts/);
  assert.equal((await uruchom({ pliki, manifestGlowy: manifest({ [NOWA]: [wpis(b)], [PARAMETR]: [wpis(b)] }) })).ok, true);
});

test('błąd sieci i odpowiedź porównania, która nie jest JSON: wyjątek bez treści', async () => {
  const s = swiat();
  const zSiecia = async (url, opcje) => {
    if (url.includes('/compare/')) return { ok: true, status: 200, json: async () => JSON.parse(`{${TAJNE}`) };
    return s.fetch(url, opcje);
  };
  await assert.rejects(sprawdz({ repo: REPO, numer: 5, glowa: GLOWA, token: 'tp', tokenKsiegowej: 'tk', fetch: zSiecia }), (blad) => !blad.message.includes(TAJNE));
  const bezSieci = async (url, opcje) => (url.includes('/ksiegowa') ? Promise.reject(new TypeError('fetch failed')) : s.fetch(url, opcje));
  await assert.rejects(sprawdz({ repo: REPO, numer: 5, glowa: GLOWA, token: 'tp', tokenKsiegowej: 'tk', fetch: bezSieci }), /fetch failed/);
});

test('manifest: klucze z prototypu, ścieżki spoza repo, rozmiar i limit błędów', async () => {
  for (const sciezka of ['constructor', '/etc/x', 'lib/../x', '']) {
    assert.ok(czytajManifest(manifest({ [sciezka]: [] })).bledy.length > 0, sciezka);
  }
  const b = bajty(regula());
  const w = await uruchom({ manifestMain: manifest({ [PARAMETR]: [wpis(b, { regula: 'R-0001' })] }), manifestGlowy: manifest({ [PARAMETR]: [wpis(b, { regula: 'R-0001' }), wpis(b)] }) });
  assert.equal(w.ok, true, `ścieżka zwykła z wpisem z main: ${w.tekst}`);
  const duzo = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`lib/x${i}.ts`, [{ regula: 'zle' }]]));
  const bledy = czytajManifest(manifest(duzo)).bledy;
  assert.ok(bledy.length <= 21, String(bledy.length));
  assert.match(bledy.at(-1), /i jeszcze \d+/);
  assert.match(czytajManifest('x'.repeat(1_100_000)).bledy[0], /za duży/);
});

test('workflow: tylko PR do main, w kolejce zadanie pominięte', () => {
  assert.match(WORKFLOW, /branches: \[main\]/);
  assert.match(WORKFLOW, /if: github\.event_name != 'merge_group'/);
});
