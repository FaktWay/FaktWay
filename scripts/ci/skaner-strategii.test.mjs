// Testy bramki „Skaner strategii” (B7 etapu 0, docs/budowa/etap-0.md). Każdy
// test pokazuje złą zmianę, którą skaner zatrzymuje: słowo z tajnej listy
// w tytule, opisie, commicie, dodanej linii albo nazwie pliku. Raport nigdy
// nie pokazuje samego wzorca.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { czytajListe, listaSkanera, normalizuj, raport, skanuj, SLOWO_PROBNE, zbitka, zForka } from './skaner-strategii.mjs';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/skaner-strategii.yml', import.meta.url), 'utf8');
const LISTA = czytajListe('# komentarz\n\nBiuro Wzorcowe\nplan Sprzedaży Q3\n  \n');

const pr = (zmiany = {}) => ({
  tytul: 'ustawienia(B7): skaner',
  opis: 'Zwykły opis.',
  commity: [{ sha: 'a'.repeat(40), wiadomosc: 'ustawienia(B7): skaner' }],
  pliki: [{ plik: 'lib/a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-stara\n+nowa linia' }],
  ...zmiany,
});

test('lista: puste linie i komentarze pominięte, normalizacja bez wielkości liter i ogonków', () => {
  assert.equal(LISTA.length, 2);
  assert.equal(normalizuj('  PLAN   sprzedaży\tq3 '), 'plan sprzedazy q3');
  assert.deepEqual(czytajListe(''), []);
  assert.deepEqual(czytajListe(undefined), []);
  // Wzorzec to zwykły tekst bez odmiany: „biuro wzorcowe” nie łapie „biura wzorcowego”, więc listę piszemy rdzeniem jednego słowa.
  assert.equal(skanuj(pr({ tytul: 'dla biura wzorcowego' }), czytajListe('wzorcow')).length, 1);
});

test('czysty PR przechodzi', () => {
  assert.deepEqual(skanuj(pr(), LISTA), []);
});

test('słowo z listy w tytule, opisie, commicie, dodanej linii i nazwie pliku zatrzymuje PR', () => {
  const przypadki = [
    [{ tytul: 'dla Biuro Wzorcowe' }, 'tytuł'],
    [{ opis: 'Zrobione pod BIURO   wzorcowe.' }, 'opis'],
    [{ commity: [{ sha: 'b'.repeat(40), wiadomosc: 'x\n\nplan sprzedaży q3' }] }, 'commit bbbbbbb'],
    [{ pliki: [{ plik: 'docs/a.md', status: 'modified', patch: '@@ -1,2 +1,2 @@\n kontekst\n+Plan sprzedazy Q3 na luty' }] }, 'docs/a.md, dodana linia 2'],
    [{ pliki: [{ plik: 'docs/biuro-wzorcowe.md', status: 'added', patch: '+x' }] }, 'nazwa pliku docs/biuro-wzorcowe.md'],
    [{ pliki: [{ plik: 'docs/b.md', status: 'added', tresc: 'linia\nbiuro wzorcowe' }] }, 'docs/b.md, linia 2'],
  ];
  for (const [zmiany, miejsce] of przypadki) {
    const trafienia = skanuj(pr(zmiany), LISTA);
    assert.equal(trafienia.length, 1, JSON.stringify(zmiany));
    assert.equal(trafienia[0].miejsce, miejsce);
  }
});

test('usunięta linia i kontekst nie zatrzymują (usunięcie słowa to dobra zmiana)', () => {
  const patch = '@@ -1,2 +1,1 @@\n-biuro wzorcowe\n plan sprzedaży q3 w kontekście';
  assert.deepEqual(skanuj(pr({ pliki: [{ plik: 'docs/a.md', status: 'modified', patch }] }), LISTA), []);
});

test('plik bez fragmentu i bez treści (nie binarny) zatrzymuje PR: skaner go nie widzi', () => {
  const trafienia = skanuj(pr({ pliki: [{ plik: 'docs/duzy.md', status: 'modified' }] }), LISTA);
  assert.equal(trafienia.length, 1);
  assert.match(trafienia[0].miejsce, /docs\/duzy\.md/);
  assert.equal(trafienia[0].wzorzec, null);
  assert.deepEqual(skanuj(pr({ pliki: [{ plik: 'public/logo.png', status: 'added' }, { plik: 'docs/stary.md', status: 'removed' }] }), LISTA), []);
});

test('raport nie zdradza wzorca ani treści z PR, tylko miejsce i numer wzorca', () => {
  const tekst = raport(skanuj(pr({ opis: 'Zrobione pod biuro wzorcowe, tajne', tytul: 'plan sprzedaży q3' }), LISTA));
  assert.doesNotMatch(tekst, /wzorcow|sprzeda.y q3|tajne\b/i);
  assert.match(tekst, /tytuł: wzorzec nr 2/);
  assert.match(tekst, /opis: wzorzec nr 1/);
});

test('B7 po drugim czytelniku: PR z forka nie jest skanowany (wynik zdradzałby listę)', () => {
  const z = (glowa) => ({ repository: { full_name: 'FaktWay/FaktWay' }, pull_request: { head: { repo: glowa && { full_name: glowa } } } });
  assert.equal(zForka(z('FaktWay/FaktWay')), false);
  assert.equal(zForka(z('obcy/FaktWay')), true);
  assert.equal(zForka(z(null)), true);
});

test('B7 po drugim czytelniku: wzorzec złamany na dwie linie, z interpunkcją, markdownem albo znakiem zerowej szerokości', () => {
  const przypadki = [
    ['@@ -0,0 +1,2 @@\n+dla Biuro\n+Wzorcowe i dalej', 'docs/a.md, dodana linia 1'],
    ['@@ -0,0 +1,1 @@\n+to **Biuro** Wzorcowe', 'docs/a.md, dodana linia 1'],
    ['@@ -0,0 +1,1 @@\n+to Biuro-Wzorcowe', 'docs/a.md, dodana linia 1'],
    ['@@ -0,0 +1,1 @@\n+to BiuroWzorcowe', 'docs/a.md, dodana linia 1'],
    ['@@ -0,0 +1,1 @@\n+to Biu\u200bro Wzorcowe', 'docs/a.md, dodana linia 1'],
  ];
  for (const [patch, miejsce] of przypadki) {
    const t = skanuj(pr({ pliki: [{ plik: 'docs/a.md', status: 'added', patch }] }), LISTA);
    assert.equal(t.length, 1, patch);
    assert.equal(t[0].miejsce, miejsce);
  }
  const tresc = skanuj(pr({ pliki: [{ plik: 'docs/b.md', status: 'added', tresc: 'x\nplan sprzedaży\nQ3' }] }), LISTA);
  assert.equal(tresc[0].miejsce, 'docs/b.md, linia 2');
});

test('B7 po drugim czytelniku: dokumenty biurowe, PDF i archiwa skaner traktuje jak niewidoczne; obrazy i fonty pomija', () => {
  for (const plik of ['docs/cennik.xlsx', 'docs/umowa.docx', 'docs/a.pdf', 'docs/a.zip', 'docs/a.odt']) {
    const t = skanuj(pr({ pliki: [{ plik, status: 'added', patch: '+x' }] }), LISTA);
    assert.equal(t.length, 1, plik);
    assert.match(t[0].miejsce, /skaner nie widzi/);
  }
  assert.deepEqual(skanuj(pr({ pliki: [{ plik: 'public/a.png', status: 'added' }, { plik: 'public/f.woff2', status: 'added' }, { plik: 'docs/a.pdf', status: 'removed' }] }), LISTA), []);
  const svg = skanuj(pr({ pliki: [{ plik: 'docs/schemat.svg', status: 'added', patch: '@@ -0,0 +1,1 @@\n+<text>Biuro Wzorcowe</text>' }] }), LISTA);
  assert.equal(svg[0]?.miejsce, 'docs/schemat.svg, dodana linia 1', 'SVG to tekst: skanowany');
});

test('B7 po drugim czytelniku: obcięta lista plików albo commitów z API zatrzymuje PR', () => {
  const t = skanuj(pr({ obciete: ['pliki: 3000 z 3200'] }), LISTA);
  assert.equal(t.length, 1);
  assert.match(t[0].miejsce, /3000 z 3200/);
});

test('B7 po drugim czytelniku: nazwa gałęzi jest skanowana, a znaki sterujące w nazwie pliku nie trafiają do logu', () => {
  assert.equal(skanuj(pr({ galaz: 'claude/biuro-wzorcowe' }), LISTA)[0].miejsce, 'nazwa gałęzi');
  const t = skanuj(pr({ pliki: [{ plik: 'docs/x\n::warning::biuro wzorcowe.md', status: 'added', patch: '+x' }] }), LISTA);
  assert.doesNotMatch(raport(t), /\n::warning::/);
});

test('pusta lista: skaner nieaktywny (zwraca null), nie udaje zielonej oceny', () => {
  assert.equal(skanuj(pr(), []), null);
});

test('workflow: pull_request_target z edycją opisu, kod z bazy, sekret tylko w zmiennej środowiska', () => {
  assert.match(WORKFLOW, /pull_request_target:\n\s+types: \[opened, synchronize, reopened, edited, ready_for_review\]/);
  assert.match(WORKFLOW, /merge_group:/);
  assert.match(WORKFLOW, /name: Skaner strategii/);
  assert.doesNotMatch(WORKFLOW, /ref: \$\{\{ github\.event\.pull_request\.head/);
  assert.match(WORKFLOW, /STRATEGIA_WZORCE: \$\{\{ secrets\.STRATEGIA_WZORCE \}\}/);
  assert.equal((WORKFLOW.match(/secrets\./g) ?? []).length, 1, 'sekret użyty tylko raz');
});

test('B6: słowo próbne zatrzymuje PR także przy pustym sekrecie, a sekret dalej działa obok niego', () => {
  const opis = `Próba bramek: ${SLOWO_PROBNE} w opisie.`;
  const przyPustym = skanuj(pr({ opis }), listaSkanera(''));
  assert.equal(przyPustym.length, 1);
  assert.equal(przyPustym[0].miejsce, 'opis');
  assert.deepEqual(skanuj(pr(), listaSkanera('')), []);
  const zSekretem = listaSkanera('Biuro Wzorcowe');
  assert.equal(skanuj(pr({ tytul: 'biuro wzorcowe' }), zSekretem).length, 1);
  assert.equal(skanuj(pr({ opis }), zSekretem).length, 1);
});

test('B6: kod skanera i testu nie zawiera słowa próbnego wprost (inaczej każdy PR z tymi plikami by stanął)', () => {
  assert.ok(SLOWO_PROBNE.length >= 5);
  for (const plik of ['./skaner-strategii.mjs', './skaner-strategii.test.mjs']) {
    const tresc = readFileSync(new URL(plik, import.meta.url), 'utf8');
    const linie = tresc.split('\n');
    // Skaner łączy też pary sąsiednich linii, więc sprawdzamy pary.
    linie.forEach((linia, i) => {
      const para = `${linia}\n${linie[i + 1] ?? ''}`;
      assert.ok(!zbitka(para).includes(zbitka(SLOWO_PROBNE)), `${plik}, linia ${i + 1}: ${linia}`);
    });
  }
});

test('B6: raport podpisuje słowo próbne zamiast numeru z tajnej listy', () => {
  const lista = listaSkanera('Biuro Wzorcowe');
  const tekst = raport(skanuj(pr({ opis: SLOWO_PROBNE, tytul: 'biuro wzorcowe' }), lista), { numerProbny: lista.length });
  assert.match(tekst, /opis: słowo próbne testu bramek/);
  assert.match(tekst, /tytuł: wzorzec nr 1/);
});
