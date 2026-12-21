// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Etap 0 (`docs/budowa/etap-0.md`, D1 i D5): projekt ma jednego właściciela
 * i automat. Codex i drugie konto odeszły, a etykiet zgody agent nie nadaje:
 * wypisuje, których PR potrzebuje, a nadaje je właściciel po ostatnim pushu
 * i po drugim czytelniku. Szablon PR i instrukcja nocnego zespołu to teksty,
 * które agent czyta przy każdym PR i każdej nocy, więc nie mogą mówić inaczej.
 */

const KATALOG = path.resolve(__dirname, '../..');
const PLIKI = ['.github/pull_request_template.md', 'docs/runbooks/nocny-zespol.md'];

// Bez względu na wielkość liter: także stara ścieżka rejestru migracji
// (`docs/koordynacja/CLAUDE-DO-...`), zamrożonego od 00207; numer daje skrypt.
const ZAKAZANE = ['Codex', 'masloigor', 'Igor'];

// Zdanie, w którym autor PR albo agent nadaje (dodaje) etykiety zgody.
// „Nadaje je właściciel” i „sesja nie nadaje” przechodzą.
const AUTOR_NADAJE = [
  /\b(?:nadaj|dodaj)\w*\s+(?:je\s+|ją\s+)?(?:autor|agent)/i,
  /\b(?:autor|agent)\w*(?:\s+PR)?(?:\s+\([^)]*\))?\s+(?:sam\s+|sama\s+)?(?:nadaj|dodaj)\w*/i,
];

function czytaj(plik: string): string {
  return fs.readFileSync(path.join(KATALOG, plik), 'utf8');
}

/** Zdania (po kropce), w których jest mowa o zgodach, z jedną spacją zamiast łamań. */
function zdaniaOZgodach(tekst: string): string[] {
  return tekst
    .replace(/\s+/g, ' ')
    .split(/(?<=[.;])\s+/)
    .filter((zdanie) => /zgod/i.test(zdanie));
}

function zdaniaAutorNadaje(tekst: string): string[] {
  return zdaniaOZgodach(tekst).filter((zdanie) => AUTOR_NADAJE.some((wzor) => wzor.test(zdanie)));
}

describe('wzorzec „autor nadaje zgody”', () => {
  it('łapie stare brzmienie szablonu i jego warianty', () => {
    expect(zdaniaAutorNadaje('Etykiety zgoda:* nadaje autor PR po ostatnim pushu.')).toHaveLength(1);
    expect(zdaniaAutorNadaje('Agent nadaje etykiety zgoda:* po drugim czytelniku.')).toHaveLength(1);
    expect(zdaniaAutorNadaje('Autor PR sam dodaje etykietę zgoda:zmiana-filtra.')).toHaveLength(1);
  });

  it('przepuszcza właściciela i zakaz', () => {
    expect(
      zdaniaAutorNadaje(
        'Agent wypisuje w opisie PR, których etykiet zgoda:* PR potrzebuje; nadaje je tylko właściciel.',
      ),
    ).toHaveLength(0);
    expect(zdaniaAutorNadaje('Nocna sesja nie nadaje etykiet zgoda:*.')).toHaveLength(0);
  });
});

describe.each(PLIKI)('%s: tekst dla jednej osoby i automatu', (plik) => {
  const tekst = czytaj(plik);

  it.each(ZAKAZANE)('nie wspomina „%s”', (slowo) => {
    const linie = tekst
      .split('\n')
      .map((linia, i) => `${i + 1}: ${linia}`)
      .filter((linia) => linia.toLowerCase().includes(slowo.toLowerCase()));
    expect(linie).toEqual([]);
  });

  it('nie każe autorowi PR ani agentowi nadawać etykiet zgody', () => {
    expect(zdaniaAutorNadaje(tekst)).toEqual([]);
  });
});
