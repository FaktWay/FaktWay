import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { czytajWynik, decyzja, glowna, trescStop } from '../../scripts/ci/e2e-noc-stop.mjs';

/**
 * Etap 0, C1 i C3: czerwona noc otwiera PR z plikiem STOP, zielona niczego nie
 * zapisuje, a ponowienie nie zakłada drugiego PR. GitHub tylko przez atrapę.
 */
const REPO = 'FaktWay/FaktWay';
const TERAZ = new Date('2026-12-21T00:40:00Z');
const CZERWONY = {
  status: 'czerwony',
  failed: ['[chromium] tests/01-auth.spec.ts › Logowanie › test 1', '[chromium] tests/08-analizy.spec.ts › pusty stan'],
  total: 120,
  sha: 'abc1234def5678',
  run_url: 'https://github.com/FaktWay/FaktWay/actions/runs/42',
};

type Wywolanie = { sciezka: string; metoda: string; pola: Record<string, string> };

function atrapa({ stopNaMain = false, otwarte = [] as unknown[], galazJest = false, plikNaGalezi = false, padaPr = false } = {}) {
  const wywolania: Wywolanie[] = [];
  const api = async (sciezka: string, { metoda = 'GET', pola = {}, dopusc404 = false }: { metoda?: string; pola?: Record<string, string>; dopusc404?: boolean } = {}) => {
    wywolania.push({ sciezka, metoda, pola });
    const brak = () => {
      if (dopusc404) return null;
      throw new Error('HTTP 404');
    };
    if (sciezka === `repos/${REPO}/contents/STOP?ref=main`) return stopNaMain ? { content: '' } : brak();
    if (sciezka.startsWith(`repos/${REPO}/pulls?state=open`)) return sciezka.includes('page=1') ? otwarte : [];
    if (sciezka === `repos/${REPO}/git/ref/heads/main`) return { object: { sha: 'mainsha' } };
    if (sciezka.startsWith(`repos/${REPO}/git/ref/heads/stop/`)) return galazJest ? { object: { sha: 'x' } } : brak();
    if (sciezka.startsWith(`repos/${REPO}/contents/STOP?ref=stop`)) return plikNaGalezi ? { content: '' } : brak();
    if (metoda === 'POST' && sciezka.endsWith('/pulls')) {
      if (padaPr) throw new Error('GitHub API repos/x/pulls: HTTP 403');
      return { number: 777 };
    }
    if (metoda !== 'GET') return {};
    throw new Error(`nieznana ścieżka ${sciezka}`);
  };
  return { api, wywolania, zapisy: () => wywolania.filter((w) => w.metoda !== 'GET') };
}

function plikWyniku(wynik: unknown) {
  const plik = join(mkdtempSync(join(tmpdir(), 'e2e-noc-stop-')), 'e2e-noc-wynik.json');
  writeFileSync(plik, JSON.stringify(wynik));
  return plik;
}

const uruchom = (wynik: unknown, opcje: Parameters<typeof atrapa>[0] = {}, argv: string[] = []) => {
  const a = atrapa(opcje);
  const wypisane: string[] = [];
  const wynikGlownej = glowna([plikWyniku(wynik), ...argv], { api: a.api, env: { GH_TOKEN: 'ghp_atrapa', GITHUB_REPOSITORY: REPO }, teraz: TERAZ, wypisz: (t: string) => wypisane.push(t) });
  return { ...a, wypisane, wynik: wynikGlownej };
};

describe('zapis STOP: decyzja', () => {
  it('zielony, STOP już na main albo otwarty PR stop/*: nic', () => {
    expect(decyzja({ wynik: { status: 'zielony' }, stopNaMain: false, otwartePrStop: [] }).akcja).toBe('nic');
    expect(decyzja({ wynik: CZERWONY, stopNaMain: true, otwartePrStop: [] })).toEqual({ akcja: 'nic', powod: 'STOP już leży na main' });
    expect(decyzja({ wynik: CZERWONY, stopNaMain: false, otwartePrStop: [12] }).powod).toContain('#12');
  });

  it('czerwony bez STOP i bez PR: zakłada; brak podsumowania liczy się jak czerwony', () => {
    expect(decyzja({ wynik: CZERWONY, stopNaMain: false, otwartePrStop: [] }).akcja).toBe('utworz');
    const brak = czytajWynik('/nie/ma/takiego/pliku.json', { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '9' });
    expect(brak).toMatchObject({ status: 'czerwony', run_url: 'https://github.com/FaktWay/FaktWay/actions/runs/9' });
    expect(decyzja({ wynik: brak, stopNaMain: false, otwartePrStop: [] }).akcja).toBe('utworz');
    // Brak artefaktu przy zielonym jobie testów to nie czerwona noc.
    expect(czytajWynik('/nie/ma/takiego/pliku.json', { WYNIK_TESTOW: 'success' }).status).toBe('zielony');
    expect(czytajWynik('/nie/ma/takiego/pliku.json', { WYNIK_TESTOW: 'failure' }).status).toBe('czerwony');
  });

  it('katalog pobranego artefaktu: najpłytszy e2e-noc-wynik.json, z test-results/ albo bez', () => {
    const katalog = mkdtempSync(join(tmpdir(), 'e2e-noc-artefakt-'));
    mkdirSync(join(katalog, 'e2e-noc', 'test-results', 'x'), { recursive: true });
    writeFileSync(join(katalog, 'e2e-noc', 'test-results', 'x', 'e2e-noc-wynik.json'), JSON.stringify({ status: 'zielony' }));
    writeFileSync(join(katalog, 'e2e-noc', 'e2e-noc-wynik.json'), JSON.stringify(CZERWONY));
    expect(czytajWynik(katalog)).toEqual(CZERWONY);
    const plaski = mkdtempSync(join(tmpdir(), 'e2e-noc-artefakt-'));
    writeFileSync(join(plaski, 'e2e-noc-wynik.json'), JSON.stringify({ status: 'zielony' }));
    expect(czytajWynik(plaski)).toEqual({ status: 'zielony' });
    // JSON bez obiektu (null, lista) to brak podsumowania, nie TypeError.
    const zly = mkdtempSync(join(tmpdir(), 'e2e-noc-zly-'));
    writeFileSync(join(zly, 'e2e-noc-wynik.json'), 'null');
    expect(czytajWynik(zly)).toMatchObject({ status: 'czerwony' });
    expect(czytajWynik(mkdtempSync(join(tmpdir(), 'e2e-noc-pusty-')))).toMatchObject({ status: 'czerwony', powod: expect.stringContaining('brak podsumowania') });
  });
});

describe('zapis STOP: treść pliku', () => {
  it('powód w pierwszej linii, link, data, testy przycięte, co robić; najwyżej 20 linii po 300 znaków', () => {
    const failed = Array.from({ length: 14 }, (_, i) => `[chromium] test ${i} ${'x'.repeat(400)}\u0007`);
    const tresc = trescStop({ wynik: { ...CZERWONY, failed }, data: '2026-12-21' });
    const linie = tresc.trimEnd().split('\n');
    expect(linie[0]).toBe('Pełny zestaw E2E w nocy czerwony na main abc1234: 14 z 120 testów');
    expect(linie[1]).toBe('Przebieg: https://github.com/FaktWay/FaktWay/actions/runs/42');
    expect(linie[2]).toBe('Data: 2026-12-21');
    expect(tresc).toContain('- i 4 więcej');
    expect(tresc).toContain('bash scripts/start-sesji.sh --naprawa');
    expect(tresc).toContain('git rm STOP');
    expect(linie.length).toBeLessThanOrEqual(20);
    for (const l of linie) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(300);
    // Bajty, nie znaki: start-sesji.sh tnie przez LC_ALL=C cut -c1-300.
    const polskie = trescStop({ wynik: { ...CZERWONY, failed: ['ąę › '.repeat(200)] }, data: '2026-12-21' });
    for (const l of polskie.split('\n')) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(300);
    const emoji = trescStop({ wynik: { ...CZERWONY, failed: ['😀'.repeat(200)] }, data: '2026-12-21' });
    for (const l of emoji.split('\n')) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(300);
    expect(tresc).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
    expect(tresc).not.toMatch(/—/);
  });

  it('bez listy testów pierwsza linia podaje powód', () => {
    const tresc = trescStop({ wynik: { status: 'czerwony', failed: [], total: 0, sha: '', powod: 'brak wyników Playwrighta' }, data: '2026-12-21' });
    expect(tresc.split('\n')[0]).toBe('Pełny zestaw E2E w nocy czerwony na main nieznany commit: brak wyników Playwrighta');
  });
});

describe('zapis STOP: przebieg z atrapą GitHuba', () => {
  it('czerwony: gałąź stop/e2e-noc-RRRR-MM-DD od main, plik STOP na niej i PR do main', async () => {
    const r = uruchom(CZERWONY);
    expect(await r.wynik).toMatchObject({ akcja: 'utworz', galaz: 'stop/e2e-noc-2026-12-21', numer: 777 });
    const [ref, plik, pr] = r.zapisy();
    expect(ref).toEqual({ sciezka: `repos/${REPO}/git/refs`, metoda: 'POST', pola: { ref: 'refs/heads/stop/e2e-noc-2026-12-21', sha: 'mainsha' } });
    expect(plik.metoda).toBe('PUT');
    expect(plik.pola.branch).toBe('stop/e2e-noc-2026-12-21');
    expect(Buffer.from(plik.pola.content, 'base64').toString('utf8')).toContain('czerwony na main abc1234');
    expect(pr.pola).toMatchObject({ head: 'stop/e2e-noc-2026-12-21', base: 'main' });
    // Link w PR z tego przebiegu (zmienne GitHuba), nie z artefaktu.
    const zEnv = atrapa();
    await glowna([plikWyniku({ ...CZERWONY, run_url: 'https://zly.example/x' })], {
      api: zEnv.api,
      env: { GH_TOKEN: 'ghp_atrapa', GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '99' },
      teraz: TERAZ,
      wypisz: () => {},
    });
    expect(zEnv.zapisy().at(-1)?.pola.body).toContain('https://github.com/FaktWay/FaktWay/actions/runs/99');
    expect(zEnv.zapisy().at(-1)?.pola.body).not.toContain('zly.example');
    // Z numerem przebiegu gałąź ma go w nazwie (ponowienie tego przebiegu: ta sama gałąź).
    expect(zEnv.zapisy()[0].pola.ref).toBe('refs/heads/stop/e2e-noc-2026-12-21-99');
    expect(r.zapisy()).toHaveLength(3);
  });

  it('zielony, STOP na main albo otwarty PR stop/*: żadnego zapisu', async () => {
    const przypadki: [unknown, Parameters<typeof atrapa>[0]][] = [
      [{ ...CZERWONY, status: 'zielony', failed: [] }, {}],
      [CZERWONY, { stopNaMain: true }],
      [CZERWONY, { otwarte: [{ number: 5, head: { ref: 'stop/e2e-noc-2026-12-20', repo: { full_name: REPO } } }] }],
    ];
    for (const [wynik, opcje] of przypadki) {
      const r = uruchom(wynik, opcje);
      expect((await r.wynik).akcja).toBe('nic');
      expect(r.zapisy()).toEqual([]);
    }
  });

  it('PR stop/* z forka albo gałąź spoza stop/ nie zatrzymuje zapisu', async () => {
    const otwarte = [
      { number: 6, head: { ref: 'stop/x', repo: { full_name: 'obcy/FaktWay' } } },
      { number: 7, head: { ref: 'naprawa/stop', repo: { full_name: REPO } } },
    ];
    expect((await uruchom(CZERWONY, { otwarte }).wynik).akcja).toBe('utworz');
  });

  it('ponowienie: istniejąca gałąź i plik na niej zostają, idzie tylko PR', async () => {
    const r = uruchom(CZERWONY, { galazJest: true, plikNaGalezi: true });
    await r.wynik;
    expect(r.zapisy().map((w) => `${w.metoda} ${w.sciezka}`)).toEqual([`POST repos/${REPO}/pulls`]);
  });

  it('--sucho: decyzja i treść na ekran, bez żadnego zapisu, także bez tokenu', async () => {
    const a = atrapa();
    const wypisane: string[] = [];
    const wynik = await glowna([plikWyniku(CZERWONY), '--sucho'], { api: a.api, env: { GITHUB_REPOSITORY: REPO }, teraz: TERAZ, wypisz: (t: string) => wypisane.push(t) });
    expect(wynik.akcja).toBe('utworz');
    expect(a.zapisy()).toEqual([]);
    expect(wypisane.join('\n')).toContain('podgląd, bez zapisu');
  });

  it('błąd przy otwieraniu PR albo brak tokenu: wyjątek (czerwony job), nie cisza', async () => {
    await expect(uruchom(CZERWONY, { padaPr: true }).wynik).rejects.toThrow(/HTTP 403/);
    // Artefakt „zielony” przy czerwonym jobie testów: czerwona noc, STOP idzie.
    const sprzeczny = atrapa();
    const wynikSprzeczny = await glowna([plikWyniku({ ...CZERWONY, status: 'zielony', failed: [] })], {
      api: sprzeczny.api,
      env: { GH_TOKEN: 'ghp_atrapa', GITHUB_REPOSITORY: REPO, WYNIK_TESTOW: 'failure' },
      teraz: TERAZ,
      wypisz: () => {},
    });
    expect(wynikSprzeczny.akcja).toBe('utworz');
    // Zielona noc bez tokenu i bez API: nic, bez błędu.
    const zielona = atrapa();
    await expect(glowna([plikWyniku({ ...CZERWONY, status: 'zielony' })], { api: zielona.api, env: {}, teraz: TERAZ, wypisz: () => {} })).resolves.toMatchObject({ akcja: 'nic' });
    expect(zielona.wywolania).toEqual([]);
    const a = atrapa();
    await expect(glowna([plikWyniku(CZERWONY)], { api: a.api, env: {}, teraz: TERAZ, wypisz: () => {} })).rejects.toThrow(/AUTOMAT_SCALANIA_TOKEN/);
    expect(a.wywolania).toEqual([]);
  });
});
