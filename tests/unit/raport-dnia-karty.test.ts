// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { policzKarty } from '@/scripts/nocny/karty-ksiegowej.mjs';
import { zbierz, zbudujRaport } from '@/scripts/nocny/raport-dnia.mjs';

/**
 * U8: sekcja „Karty” raportu dnia. Dawniej zawsze „brak dostępu do repo kart”.
 * Teraz osobny job w środowisku `ksiegowa` (sekret KSIEGOWA_ODCZYT_TOKEN, tylko
 * main, tylko odczyt) liczy karty w FaktWay/ksiegowa i oddaje raportowi same
 * liczby. Treść ani nazwy kart nie trafiają do raportu ani do publicznego logu.
 * Repo kart tylko przez atrapę.
 */

const WORKFLOW = readFileSync(resolve(__dirname, '../../.github/workflows/raport-dnia.yml'), 'utf8');
const SKRYPT = resolve(__dirname, '../../scripts/nocny/karty-ksiegowej.mjs');
const TERAZ = new Date('2026-12-21T06:05:00Z');
const TAJNA_NAZWA = '003-terminy-zaplaty-vat-tajne.md';

type Wpis = { name: string; type: string };
/** Atrapa API GitHuba dla repo kart: katalog → lista wpisów, null → 404. */
function atrapa(katalogi: Record<string, Wpis[] | null>, repoDostepne = true) {
  const zapytania: string[] = [];
  const ks = async (sciezka: string) => {
    zapytania.push(sciezka);
    if (sciezka === '/repos/FaktWay/ksiegowa') return repoDostepne ? { full_name: 'FaktWay/ksiegowa' } : null;
    const m = /^\/repos\/FaktWay\/ksiegowa\/contents\/(.+)\?ref=main$/.exec(sciezka);
    if (!m) throw new Error(`nieoczekiwane zapytanie ${sciezka}`);
    return katalogi[m[1]] ?? null;
  };
  return { ks, zapytania };
}
const plik = (name: string): Wpis => ({ name, type: 'file' });

describe('policzKarty: liczby z FaktWay/ksiegowa (U8)', () => {
  it('liczy karty w do-sprawdzenia i zatwierdzone, bez README i plików ukrytych', async () => {
    const { ks, zapytania } = atrapa({
      'karty/do-sprawdzenia': [plik(TAJNA_NAZWA), plik('022-g14.md'), plik('README.md'), plik('.gitkeep')],
      'karty/zatwierdzone': [plik('010-stawki-2027.md'), { name: '011-skladki', type: 'dir' }],
    });
    expect(await policzKarty({ ks })).toEqual({ czekaNaKsiegowa: 2, zatwierdzone: 2 });
    expect(zapytania.every((z) => z.endsWith('?ref=main') || z === '/repos/FaktWay/ksiegowa')).toBe(true);
  });

  it('pusty katalog (brak w gicie, 404): zero, nie błąd', async () => {
    const { ks } = atrapa({ 'karty/do-sprawdzenia': [plik('a.md')], 'karty/zatwierdzone': null });
    expect(await policzKarty({ ks })).toEqual({ czekaNaKsiegowa: 1, zatwierdzone: 0 });
  });

  it('brak dostępu do repo (404 na repo): null, nie zera (bez fałszywego „0 czeka”)', async () => {
    const { ks } = atrapa({}, false);
    expect(await policzKarty({ ks })).toBeNull();
  });

  it('katalog, który nie jest listą (plik zamiast katalogu): błąd, nie liczba', async () => {
    const ks = async (sciezka: string) => (sciezka === '/repos/FaktWay/ksiegowa' ? {} : { name: 'x', type: 'file' });
    await expect(policzKarty({ ks })).rejects.toThrow(/karty\/do-sprawdzenia/);
  });
});

describe('raport dnia: sekcja Karty z liczb joba `karty` (U8)', () => {
  const tylkoKarty = async (env: Record<string, string>) => {
    const wyniki = await zbierz({ api: async () => [], repo: 'FaktWay/FaktWay', env, teraz: TERAZ });
    return zbudujRaport({ teraz: TERAZ, wyniki });
  };

  it('liczby z joba: „Karty: 2 czeka na księgową AI, 1 zatwierdzonych dla strażnika wzorców”', async () => {
    const tekst = await tylkoKarty({ KARTY_CZEKA: '2', KARTY_ZATWIERDZONE: '1' });
    expect(tekst).toContain('Karty: 2 czeka na księgową AI, 1 zatwierdzonych dla strażnika wzorców');
  });

  it('brak albo nie-liczba (job nie ruszył, wstrzyknięty tekst): „brak dostępu”, bez cudzego tekstu', async () => {
    expect(await tylkoKarty({})).toContain('Karty: brak dostępu do repo kart');
    const zly = await tylkoKarty({ KARTY_CZEKA: '2; rm -rf', KARTY_ZATWIERDZONE: '1' });
    expect(zly).toContain('Karty: brak dostępu do repo kart');
    expect(zly).not.toContain('rm -rf');
  });
});

describe('karty-ksiegowej.mjs z wiersza poleceń i workflow (U8)', () => {
  it('bez tokenu: wyjścia puste i kod 0 (raport pokaże „brak dostępu”)', () => {
    const katalog = mkdtempSync(join(tmpdir(), 'karty-'));
    const wyjscie = join(katalog, 'out');
    writeFileSync(wyjscie, '');
    const r = spawnSync('node', [SKRYPT], { encoding: 'utf8', env: { ...process.env, KSIEGOWA_TOKEN: '', GITHUB_OUTPUT: wyjscie } });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(wyjscie, 'utf8')).toBe('');
    expect(r.stdout).toMatch(/brak tokenu/);
  });

  it('job `karty`: środowisko ksiegowa, tylko poza PR, bez checkoutu kodu PR, wyjścia to same liczby', () => {
    const start = WORKFLOW.indexOf('\n  karty:\n');
    expect(start).toBeGreaterThan(-1);
    const job = WORKFLOW.slice(start, WORKFLOW.indexOf('\n  raport:\n'));
    expect(job).toContain('environment: ksiegowa');
    expect(job).toMatch(/if: github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'\n/);
    // Checkout bez obcego refu i bez instalacji paczek: sekret widzi tylko skrypt z main.
    expect(job).not.toMatch(/^\s+ref:/m);
    expect(job).not.toMatch(/pnpm install|npm ci|npm install|yarn/);
    expect(job).toContain('persist-credentials: false');
    expect(job).toContain('KSIEGOWA_TOKEN: ${{ secrets.KSIEGOWA_ODCZYT_TOKEN }}');
    expect(job).toContain('node scripts/nocny/karty-ksiegowej.mjs');
    expect(job).toMatch(/czeka: \$\{\{ steps\.\w+\.outputs\.czeka \}\}/);
    expect(job).toMatch(/zatwierdzone: \$\{\{ steps\.\w+\.outputs\.zatwierdzone \}\}/);
  });

  it('job `raport`: liczby z `needs.karty`, raport idzie także, gdy karty padną; sekret kart tylko w jobie kart', () => {
    const raport = WORKFLOW.slice(WORKFLOW.indexOf('\n  raport:\n'));
    expect(raport).toContain('needs: karty');
    expect(raport).toContain('if: ${{ !cancelled() }}');
    expect(raport).not.toContain('always()');
    expect(raport).toContain('KARTY_CZEKA: ${{ needs.karty.outputs.czeka }}');
    expect(raport).toContain('KARTY_ZATWIERDZONE: ${{ needs.karty.outputs.zatwierdzone }}');
    expect(WORKFLOW.match(/secrets\.KSIEGOWA_ODCZYT_TOKEN/g)?.length).toBe(1);
    expect(raport).not.toContain('environment: ksiegowa');
  });
});
