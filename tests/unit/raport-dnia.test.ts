import { describe, expect, it } from 'vitest';

import {
  czasNaRaport,
  czasZCronu,
  glowna,
  godzinaWarszawy,
  powodPostoju,
  sekcjaNoc,
  sekcjaPytania,
  sekcjaSentry,
  sekcjaSrodowisko,
  sekcjaStoi,
  sekcjaWeszlo,
  zbierz,
  zbudujRaport,
} from '@/scripts/nocny/raport-dnia.mjs';

/**
 * Raport dnia o 7:00 na Telegram (docs/runbooks/raport-dnia.md, zadanie D4
 * z docs/budowa/etap-0.md). GitHub, Sentry i Telegram tylko przez atrapy.
 */

const REPO = 'FaktWay/FaktWay';
const TERAZ = new Date('2026-12-20T06:05:00Z');
const GH_TOKEN = 'ghs_FakeGithubToken0123456789abcdef';
const SENTRY_TOKEN = 'sntrys_FakeSentryToken0123456789';
const TG_TOKEN = '123456789:AAFake_token-for-tests_0123456789';

const zielony = (name: string, id = 1) => ({ id, name, status: 'completed', conclusion: 'success' });
const czerwony = (name: string, id = 1) => ({ id, name, status: 'completed', conclusion: 'failure' });

type Pr = {
  number: number;
  title: string;
  draft?: boolean;
  labels?: { name: string }[];
  head?: { sha: string };
  mergeable?: boolean | null;
  mergeable_state?: string;
  merged_at?: string | null;
  updated_at?: string;
};

function atrapaApi(dane: {
  zamkniete?: Pr[];
  otwarte?: Pr[];
  przebiegi?: Record<number, unknown[]>;
  recenzje?: Record<number, unknown[]>;
  komentarze?: Record<number, unknown[]>;
  stop?: string | null;
  pytania?: unknown[];
  padaja?: RegExp;
  noc?: { przebiegi: unknown[]; joby?: Record<number, unknown[]>; adnotacje?: Record<number, unknown[]> };
}) {
  return async (sciezka: string, opcje: { dopusc404?: boolean } = {}) => {
    if (dane.padaja?.test(sciezka)) throw new Error(`GitHub API ${sciezka.split('?')[0]}: HTTP 502 token ${GH_TOKEN}`);
    if (sciezka.startsWith(`repos/${REPO}/pulls?state=closed`)) {
      const strona = Number(/[?&]page=(\d+)/.exec(sciezka)?.[1] ?? 1);
      return (dane.zamkniete ?? []).slice((strona - 1) * 100, strona * 100);
    }
    if (sciezka.startsWith(`repos/${REPO}/pulls?state=open`)) return sciezka.includes('page=1') ? (dane.otwarte ?? []) : [];
    const pr = /pulls\/(\d+)(\/reviews)?/.exec(sciezka);
    if (pr) {
      const numer = Number(pr[1]);
      if (pr[2]) return dane.recenzje?.[numer] ?? [];
      return (dane.otwarte ?? []).find((p) => p.number === numer);
    }
    const komentarze = /issues\/(\d+)\/comments/.exec(sciezka);
    if (komentarze) return dane.komentarze?.[Number(komentarze[1])] ?? [];
    const sha = /commits\/(\w+)\/check-runs/.exec(sciezka);
    if (sha) {
      const strona = Number(/[?&]page=(\d+)/.exec(sciezka)?.[1] ?? 1);
      return { check_runs: (dane.przebiegi?.[Number(sha[1].replace('sha', ''))] ?? []).slice((strona - 1) * 100, strona * 100) };
    }
    if (sciezka.includes('/contents/STOP')) {
      if (dane.stop == null) {
        if (opcje.dopusc404) return null;
        throw new Error('HTTP 404');
      }
      return { content: Buffer.from(dane.stop).toString('base64'), encoding: 'base64' };
    }
    if (sciezka.includes('/issues?')) return dane.pytania ?? [];
    if (dane.noc && sciezka.startsWith(`repos/${REPO}/actions/workflows/e2e-noc.yml/runs?`)) return { workflow_runs: dane.noc.przebiegi };
    const run = /actions\/runs\/(\d+)\/jobs/.exec(sciezka);
    if (dane.noc && run) return { jobs: dane.noc.joby?.[Number(run[1])] ?? [] };
    const adn = /check-runs\/(\d+)\/annotations/.exec(sciezka);
    if (dane.noc && adn) return dane.noc.adnotacje?.[Number(adn[1])] ?? [];
    throw new Error(`nieznana ścieżka ${sciezka}`);
  };
}

const otwartyPr = (number: number, reszta: Partial<Pr> = {}): Pr => ({
  number,
  title: `PR ${number}`,
  draft: false,
  labels: [],
  head: { sha: `sha${number}` },
  mergeable: true,
  mergeable_state: 'blocked',
  ...reszta,
});

describe('bramka godziny (7:00 w Warszawie)', () => {
  it('zimą (CET, UTC+1) wysyła o 06:00 UTC, a o 05:00 UTC nie', () => {
    expect(godzinaWarszawy(new Date('2026-12-20T06:00:00Z'))).toBe(7);
    expect(czasNaRaport(new Date('2026-12-20T06:07:00Z'))).toBe(true);
    expect(czasNaRaport(new Date('2026-12-20T05:07:00Z'))).toBe(false);
  });

  it('latem (CEST, UTC+2) wysyła o 05:00 UTC, a o 06:00 UTC nie', () => {
    expect(godzinaWarszawy(new Date('2026-07-15T05:00:00Z'))).toBe(7);
    expect(czasNaRaport(new Date('2026-07-15T05:20:00Z'))).toBe(true);
    expect(czasNaRaport(new Date('2026-07-15T06:20:00Z'))).toBe(false);
  });

  it('w dniu zmiany czasu (29.03.2026) liczy już czas letni', () => {
    expect(czasNaRaport(new Date('2026-03-29T05:00:00Z'))).toBe(true);
    expect(czasNaRaport(new Date('2026-03-29T06:00:00Z'))).toBe(false);
  });
});

describe('bramka godziny: opóźniony cron nie wysyła drugi raz', () => {
  it('chwila z crona to dzisiejsza godzina z harmonogramu w UTC', () => {
    expect(czasZCronu('0 5 * * *', new Date('2026-12-20T06:40:00Z'))?.toISOString()).toBe('2026-12-20T05:00:00.000Z');
    expect(czasZCronu('zly cron', new Date('2026-12-20T06:40:00Z'))).toBeNull();
  });

  it('zimą cron 05:00 UTC opóźniony do 7:40 w Warszawie nie wysyła, cron 06:00 UTC wysyła', async () => {
    const wyslane: string[] = [];
    const uruchom = (cron: string) =>
      glowna([], {
        env: { NOCNY_TELEGRAM_TOKEN: TG_TOKEN, TELEGRAM_CHAT_IDS: '1', ZAPLANOWANY_CRON: cron },
        teraz: new Date('2026-12-20T06:40:00Z'),
        api: atrapaApi({}),
        wypisz: () => {},
        bledy: () => {},
        wyslijTelegram: async (_argv: string[], { wejscie }: { wejscie: string }) => {
          wyslane.push(wejscie);
          return 0;
        },
      });
    expect(await uruchom('0 5 * * *')).toBe(0);
    expect(wyslane).toHaveLength(0);
    expect(await uruchom('0 6 * * *')).toBe(0);
    expect(wyslane).toHaveLength(1);
  });
});

describe('bramka z crona: lato i dzień zmiany czasu 25.10', () => {
  async function wysylki(cron: string, teraz: string) {
    let ile = 0;
    await glowna([], {
      env: { NOCNY_TELEGRAM_TOKEN: TG_TOKEN, TELEGRAM_CHAT_IDS: '1', ZAPLANOWANY_CRON: cron },
      teraz: new Date(teraz),
      api: atrapaApi({}),
      wypisz: () => {},
      bledy: () => {},
      wyslijTelegram: async () => {
        ile++;
        return 0;
      },
    });
    return ile;
  }

  it('latem wysyła cron 05:07 UTC (także opóźniony), a cron 06:07 UTC nie', async () => {
    expect(await wysylki('7 5 * * *', '2026-07-15T06:20:00Z')).toBe(1);
    expect(await wysylki('7 6 * * *', '2026-07-15T06:20:00Z')).toBe(0);
  });

  it('25.10.2026 (powrót do czasu zimowego) wysyła już tylko cron 06:07 UTC', async () => {
    expect(await wysylki('7 5 * * *', '2026-10-25T05:30:00Z')).toBe(0);
    expect(await wysylki('7 6 * * *', '2026-10-25T06:30:00Z')).toBe(1);
  });

  it('dzień przed zmianą (24.10.2026) jeszcze czas letni', async () => {
    expect(await wysylki('7 5 * * *', '2026-10-24T05:30:00Z')).toBe(1);
    expect(await wysylki('7 6 * * *', '2026-10-24T06:30:00Z')).toBe(0);
  });
});

describe('sekcje', () => {
  it('co weszło: numer i tytuł, najwyżej 8, potem „i N więcej”', () => {
    const prs = Array.from({ length: 11 }, (_, i) => ({ number: 100 + i, title: `Zmiana ${i}` }));
    const tekst = sekcjaWeszlo(prs);
    expect(tekst).toContain('Co weszło (24 h): 11');
    expect(tekst).toContain('#100 Zmiana 0');
    expect(tekst).toContain('#107 Zmiana 7');
    expect(tekst).not.toContain('#108');
    expect(tekst).toContain('i 3 więcej');
    expect(sekcjaWeszlo([])).toBe('Co weszło (24 h): nic');
  });

  it('co weszło: długi tytuł jest ucięty', () => {
    const tekst = sekcjaWeszlo([{ number: 1, title: 'x'.repeat(200) }]);
    expect(tekst.split('\n')[1].length).toBeLessThan(80);
  });

  it('powód postoju: wstrzymaj, konflikt, poprawki, czerwone, zgody, w toku, gotowe', () => {
    const ok = [zielony('Vitest')];
    expect(powodPostoju({ pr: otwartyPr(1, { labels: [{ name: 'wstrzymaj' }] }), przebiegi: ok, recenzje: [] }).rodzaj).toBe('wstrzymane');
    expect(powodPostoju({ pr: otwartyPr(2, { mergeable: false, mergeable_state: 'dirty' }), przebiegi: ok, recenzje: [] }).rodzaj).toBe('konflikt');
    expect(
      powodPostoju({ pr: otwartyPr(3), przebiegi: ok, recenzje: [{ user: { login: 'a' }, state: 'CHANGES_REQUESTED', id: 1 }] }).rodzaj,
    ).toBe('poprawki');
    // Późniejsza akceptacja tej samej osoby zdejmuje prośbę o poprawki.
    expect(
      powodPostoju({
        pr: otwartyPr(3),
        przebiegi: ok,
        recenzje: [
          { user: { login: 'a' }, state: 'CHANGES_REQUESTED', id: 1 },
          { user: { login: 'a' }, state: 'APPROVED', id: 2 },
        ],
      }).rodzaj,
    ).toBe('gotowe');
    const czerwone = powodPostoju({ pr: otwartyPr(4), przebiegi: [czerwony('Next build'), czerwony('Filtr: straż')], recenzje: [] });
    expect(czerwone).toEqual({ numer: 4, rodzaj: 'czerwone', kontrole: ['Next build'] });
    expect(powodPostoju({ pr: otwartyPr(5), przebiegi: [czerwony('Filtr: straż'), czerwony('Agent guard'), zielony('Vitest')], recenzje: [] }).rodzaj).toBe('zgody');
    expect(powodPostoju({ pr: otwartyPr(6), przebiegi: [{ id: 1, name: 'Vitest', status: 'in_progress', conclusion: null }], recenzje: [] }).rodzaj).toBe('w toku');
    expect(powodPostoju({ pr: otwartyPr(7), przebiegi: ok, recenzje: [] }).rodzaj).toBe('gotowe');
    // Bez żadnego przebiegu PR nie jest „zielony”: kontrole jeszcze nie ruszyły.
    expect(powodPostoju({ pr: otwartyPr(9), przebiegi: [], recenzje: [] }).rodzaj).toBe('nie ruszyły');
  });

  it('powód postoju: liczy się najnowszy przebieg kontroli (ponowienie zielone)', () => {
    const przebiegi = [czerwony('Next build', 1), zielony('Next build', 2)];
    expect(powodPostoju({ pr: otwartyPr(8), przebiegi, recenzje: [] }).rodzaj).toBe('gotowe');
  });

  // 22.12.2026: PR po wyrzuceniu z kolejki miał w raporcie „zielone, czekają na scalenie”.
  const SHA_GLOWY = 'a'.repeat(40);
  const znacznik = (sha: string, powod = 'failed_checks', autor = 'OWNER') => ({
    author_association: autor,
    body: `Automat scalania: kolejka wyrzuciła ten PR.\n\n<!-- automat-scalania: wyrzucony ${sha} ${powod} -->`,
  });

  it('powód postoju: zielony PR, który wypadł z kolejki na tym commicie i nie wrócił', () => {
    const ocen = (komentarze: unknown[], zmiany: Partial<Pr> = {}, przebiegi = [zielony('Vitest')]) =>
      powodPostoju({ pr: otwartyPr(1, { head: { sha: SHA_GLOWY }, ...zmiany }), przebiegi, recenzje: [], komentarze });
    expect(ocen([znacznik(SHA_GLOWY), znacznik(SHA_GLOWY)])).toEqual({ numer: 1, rodzaj: 'wyrzucone', razy: 2 });
    // Maszyneria (automat jej nie wpisuje ponownie) i ręczne wyjęcie: wystarcza jedno wyrzucenie.
    expect(ocen([znacznik(SHA_GLOWY, 'manually_removed')])).toEqual({ numer: 1, rodzaj: 'wyrzucone', razy: 1 });
    // Push z poprawką (inne SHA), obcy komentarz albo `scal` z powrotem na PR: to już nie jest wyrzucenie.
    expect(ocen([znacznik('b'.repeat(40))]).rodzaj).toBe('gotowe');
    expect(ocen([znacznik(SHA_GLOWY, 'failed_checks', 'NONE')]).rodzaj).toBe('gotowe');
    expect(ocen([znacznik(SHA_GLOWY)], { labels: [{ name: 'scal' }] }).rodzaj).toBe('gotowe');
    // Czerwona kontrola na samym PR mówi więcej niż wyrzucenie.
    expect(ocen([znacznik(SHA_GLOWY)], {}, [czerwony('Next build')]).rodzaj).toBe('czerwone');
  });

  it('raport czyta komentarze PR i osobno wypisuje wyrzucone z kolejki', async () => {
    const otwarte = [otwartyPr(400, { head: { sha: SHA_GLOWY } }), otwartyPr(401)];
    const przebiegi = { 401: [zielony('Vitest')] };
    const api = atrapaApi({ otwarte, przebiegi, komentarze: { 400: [znacznik(SHA_GLOWY), znacznik(SHA_GLOWY)] } });
    const zGlowa = async (sciezka: string, opcje?: { dopusc404?: boolean }) =>
      sciezka.includes(`commits/${SHA_GLOWY}/check-runs`) ? { check_runs: [zielony('Vitest')] } : api(sciezka, opcje);
    const tekst = zbudujRaport({ teraz: TERAZ, wyniki: await zbierz({ api: zGlowa, repo: REPO, env: {}, teraz: TERAZ }) });
    expect(tekst).toContain('wypadły z kolejki scalania i nie wróciły (powód w komentarzu PR): #400');
    expect(tekst).toContain('zielone, czekają na scalenie: #401');
  });

  it('co stoi: grupy według powodu, prostym językiem', () => {
    const tekst = sekcjaStoi([
      { numer: 1, rodzaj: 'zgody' },
      { numer: 2, rodzaj: 'zgody' },
      { numer: 3, rodzaj: 'czerwone', kontrole: ['Next build', 'Vitest (część 1/3)', 'CodeQL'] },
      { numer: 4, rodzaj: 'konflikt' },
      { numer: 5, rodzaj: 'wstrzymane' },
    ]);
    expect(tekst).toContain('Co stoi: 5');
    expect(tekst).toContain('czerwone tylko kontrole zgód (straż, Agent guard): #1, #2');
    expect(tekst).not.toContain('brak etykiet zgody');
    expect(sekcjaStoi([{ numer: 6, rodzaj: 'nie ruszyły' }])).toContain('kontrole jeszcze nie ruszyły: #6');
    expect(tekst).toContain('czerwone kontrole „Next build”: #3');
    expect(tekst).toContain('konflikt z main: #4');
    expect(tekst).toContain('wstrzymane etykietą: #5');
    expect(sekcjaStoi([])).toBe('Co stoi: nic');
    expect(sekcjaStoi([{ numer: 1, rodzaj: 'gotowe' }], 55)).toContain('Co stoi: 55 (sprawdzone 1)');
    const wieleCzerwonych = sekcjaStoi(
      ['A', 'A', 'B', 'C', 'D', 'E'].map((kontrola, i) => ({ numer: 10 + i, rodzaj: 'czerwone', kontrole: [kontrola] })),
    );
    expect(wieleCzerwonych).toContain('czerwone kontrole „A”: #10, #11');
    expect(wieleCzerwonych).toContain('czerwone kontrole, inne: #14, #15');
  });

  it('STOP na main: nie albo pierwsza linia pliku', () => {
    expect(sekcjaSrodowisko(null)).toBe('STOP na main: nie');
    expect(sekcjaSrodowisko('\nczerwone: testy dymne padły\nszczegóły')).toBe('STOP na main: tak, czerwone: testy dymne padły');
  });

  it('nocny pełny zestaw: brak, w toku, zielony i czerwony z liczbami, bez liczb z wyniku joba, błąd zapisu STOP, PR stop', () => {
    const url = 'https://github.com/FaktWay/FaktWay/actions/runs/42';
    const gotowy = { status: 'completed', html_url: url };
    expect(sekcjaNoc({ przebieg: null, prStop: [] })).toBe('Nocny pełny zestaw E2E: brak przebiegu w 24 h');
    expect(sekcjaNoc({ przebieg: { status: 'in_progress', html_url: url }, prStop: [] })).toBe(`Nocny pełny zestaw E2E: w toku, ${url}`);
    expect(sekcjaNoc({ przebieg: gotowy, wynik: { status: 'zielony', failed: 0, total: 120 }, prStop: [] })).toBe(`Nocny pełny zestaw E2E: zielony, 120 testów, ${url}`);
    expect(sekcjaNoc({ przebieg: gotowy, wynik: { status: 'czerwony', failed: 3, total: 120 }, prStop: [] })).toBe(`Nocny pełny zestaw E2E: czerwony, 3 z 120 testów, ${url}`);
    expect(sekcjaNoc({ przebieg: gotowy, wynik: { status: 'czerwony', failed: 0, total: 0 }, prStop: [] })).toBe(`Nocny pełny zestaw E2E: czerwony, testy nie ruszyły, ${url}`);
    expect(sekcjaNoc({ przebieg: gotowy, wynik: null, zestaw: 'success', prStop: [] })).toBe(`Nocny pełny zestaw E2E: zielony, ${url}`);
    expect(sekcjaNoc({ przebieg: gotowy, wynik: null, zestaw: 'failure', prStop: [] })).toBe(`Nocny pełny zestaw E2E: czerwony, ${url}`);
    const zBledem = sekcjaNoc({ przebieg: gotowy, wynik: { status: 'czerwony', failed: 1, total: 9 }, zapisStop: 'failure', prStop: [] });
    expect(zBledem).toContain('\nZapis STOP: błąd, PR z plikiem STOP nie powstał (szczegóły w przebiegu)');
    expect(sekcjaNoc({ przebieg: gotowy, wynik: { status: 'czerwony', failed: 1, total: 9 }, zapisStop: 'success', prStop: [801] })).toContain('\nPR zapisu STOP czeka: #801');
  });

  it('Sentry: bez konfiguracji brak dostępu, z danymi liczba i 3 tytuły', () => {
    expect(sekcjaSentry(null)).toBe('Nowe błędy z Sentry: brak dostępu (sekret do dodania)');
    expect(sekcjaSentry([])).toBe('Nowe błędy z Sentry: brak');
    const tekst = sekcjaSentry([
      { title: 'A', count: '2' },
      { title: 'B', count: '50' },
      { title: 'C', count: '7' },
      { title: 'D', count: '1' },
    ]);
    expect(tekst).toBe('Nowe błędy z Sentry: 4\nB (50 razy)\nC (7 razy)\nA (2 razy)');
  });

  it('pytania do właściciela: issue z etykietą question i PR czekające tylko na zgody', () => {
    const tekst = sekcjaPytania({
      pytania: [
        { number: 9, title: 'Czy włączyć X?' },
        { number: 12, title: 'PR z pytaniem', pull_request: { url: 'x' } },
      ],
      oceny: [
        { numer: 1, rodzaj: 'zgody' },
        { numer: 2, rodzaj: 'czerwone', kontrole: ['Vitest'] },
      ],
    });
    expect(tekst).toContain('#9 Czy włączyć X?');
    expect(tekst).toContain('sprawdź, czy czekają na Twoje etykiety: #1');
    expect(tekst).not.toContain('nadaj etykiety');
    // PR z etykietą question osobno, nie jako issue z tytułem.
    expect(tekst).not.toContain('#12 PR z pytaniem');
    expect(tekst).toContain('PR z pytaniem: #12');
    expect(tekst).not.toContain('#2');
    expect(sekcjaPytania({ pytania: [], oceny: [] })).toBe('Pytania do właściciela: brak');
  });
});

describe('raport w całości', () => {
  it('awaria jednego źródła daje „brak danych”, reszta raportu zostaje', () => {
    const tekst = zbudujRaport({
      teraz: TERAZ,
      wyniki: {
        weszlo: { ok: false, powod: 'GitHub API: HTTP 502' },
        stoi: { ok: true, dane: { oceny: [], wszystkich: 0 } },
        srodowisko: { ok: true, dane: null },
        sentry: { ok: true, dane: null },
        limit: { ok: true, dane: null },
        karty: { ok: true, dane: null },
        pytania: { ok: true, dane: [] },
      },
    });
    expect(tekst.split('\n')[0]).toBe('FaktWay, raport dnia 2026-12-20');
    expect(tekst).toContain('Co weszło (24 h): brak danych: GitHub API: HTTP 502');
    expect(tekst).toContain('Co stoi: nic');
    expect(tekst).toContain('Zużycie limitu: brak danych');
    expect(tekst).toContain('Karty: brak dostępu do repo kart');
    expect(tekst).not.toMatch(/—/);
  });

  it('zbiera dane z atrapy API i mieści się w 1500 znakach', async () => {
    const otwarte = Array.from({ length: 20 }, (_, i) => otwartyPr(200 + i, { title: `Długi tytuł zmiany numer ${i} `.repeat(3) }));
    const przebiegi = Object.fromEntries(otwarte.map((p, i) => [p.number, i % 2 ? [czerwony('Filtr: straż')] : [czerwony('Next build')]]));
    const zamkniete = Array.from({ length: 15 }, (_, i) => ({
      number: 100 + i,
      title: `Scalona zmiana ${i} `.repeat(4),
      merged_at: i < 12 ? '2026-12-19T20:00:00Z' : i < 14 ? null : '2026-12-10T10:00:00Z',
    }));
    const wyniki = await zbierz({ api: atrapaApi({ otwarte, przebiegi, zamkniete, stop: null }), repo: REPO, env: {}, teraz: TERAZ });
    expect(wyniki.weszlo).toMatchObject({ ok: true });
    const tekst = zbudujRaport({ teraz: TERAZ, wyniki });
    expect(tekst).toContain('Co weszło (24 h): 12');
    expect(tekst).toContain('i 4 więcej');
    expect(tekst).toContain('Co stoi: 20');
    expect(tekst.length).toBeLessThan(1500);
  });

  it('błąd jednego źródła w zbierz nie zabija innych i nie wypisuje tokenów', async () => {
    const env = { GH_TOKEN, SENTRY_AUTH_TOKEN: SENTRY_TOKEN, SENTRY_ORG: 'org', SENTRY_PROJECT: 'proj', NOCNY_TELEGRAM_TOKEN: TG_TOKEN, TELEGRAM_CHAT_IDS: '1' };
    const fetch = async () => {
      throw new Error(`connect failed Bearer ${SENTRY_TOKEN}`);
    };
    const wypisane: string[] = [];
    const wyslane: string[] = [];
    const kod = await glowna(['--zawsze'], {
      env,
      teraz: TERAZ,
      api: atrapaApi({ padaja: /state=closed/ }),
      fetch,
      wypisz: (t: string) => wypisane.push(t),
      bledy: (t: string) => wypisane.push(t),
      wyslijTelegram: async (_argv: string[], { wejscie }: { wejscie: string }) => {
        wyslane.push(wejscie);
        return 0;
      },
    });
    expect(kod).toBe(0);
    const tekst = wyslane.join('\n');
    expect(tekst).toContain('Co weszło (24 h): brak danych');
    expect(tekst).toContain('Nowe błędy z Sentry: brak danych');
    expect(tekst).toContain('Co stoi: nic');
    for (const token of [GH_TOKEN, SENTRY_TOKEN, TG_TOKEN]) {
      expect(tekst).not.toContain(token);
      expect(wypisane.join('\n')).not.toContain(token);
    }
  });

  it('nocny zestaw z API: ostatni przebieg z nocy albo ręczny w 24 h, liczby z adnotacji, PR stop/*', async () => {
    const przebiegi = [
      { id: 5, event: 'pull_request', status: 'completed', created_at: '2026-12-20T03:00:00Z', html_url: 'u5' },
      { id: 4, event: 'schedule', status: 'completed', created_at: '2026-12-20T00:17:00Z', html_url: 'u4' },
      { id: 3, event: 'schedule', status: 'completed', created_at: '2026-12-19T00:17:00Z', html_url: 'u3' },
    ];
    const joby = { 4: [{ id: 40, name: 'E2E: pełny zestaw (noc)', conclusion: 'failure' }, { id: 41, name: 'Zapis STOP', conclusion: 'success' }] };
    const adnotacje = { 40: [{ title: 'inna', message: 'x' }, { title: 'e2e-noc-wynik', message: '{"status":"czerwony","failed":2,"total":118}' }] };
    const otwarte = [otwartyPr(801, { head: { sha: 'sha801' } }), { ...otwartyPr(802), head: { sha: 'sha802', ref: 'stop/e2e-noc-2026-12-20', repo: { full_name: REPO } } },
      { ...otwartyPr(803), head: { sha: 'sha803', ref: 'stop/z-forka', repo: { full_name: 'obcy/FaktWay' } } },
    ];
    const wyniki = await zbierz({ api: atrapaApi({ noc: { przebiegi, joby, adnotacje }, otwarte, stop: 'Pełny zestaw E2E w nocy czerwony' }), repo: REPO, env: {}, teraz: TERAZ });
    const tekst = zbudujRaport({ teraz: TERAZ, wyniki });
    expect(tekst).toContain('Nocny pełny zestaw E2E: czerwony, 2 z 118 testów, u4\nPR zapisu STOP czeka: #802\nSTOP na main: tak, Pełny zestaw E2E w nocy czerwony');

    const stare = await zbierz({ api: atrapaApi({ noc: { przebiegi: przebiegi.slice(2) } }), repo: REPO, env: {}, teraz: TERAZ });
    expect(zbudujRaport({ teraz: TERAZ, wyniki: stare })).toContain('Nocny pełny zestaw E2E: brak przebiegu w 24 h\nSTOP na main: nie');
  });

  it('co weszło: czyta kolejne strony, dopóki zamknięte PR są z ostatniej doby', async () => {
    const zamkniete = Array.from({ length: 150 }, (_, i) => ({
      number: 1000 - i,
      title: `PR ${i}`,
      updated_at: '2026-12-20T05:00:00Z',
      merged_at: i >= 120 ? '2026-12-19T12:00:00Z' : null,
    }));
    const wyniki = await zbierz({ api: atrapaApi({ zamkniete }), repo: REPO, env: {}, teraz: TERAZ });
    expect(wyniki.weszlo).toMatchObject({ ok: true });
    expect((wyniki.weszlo as { dane: unknown[] }).dane).toHaveLength(30);
  });

  it('Sentry: adres z SENTRY_URL, token w nagłówku, problemy w raporcie; zły status daje „brak danych”', async () => {
    const zapytania: { url: string; auth: string }[] = [];
    const env = { SENTRY_AUTH_TOKEN: SENTRY_TOKEN, SENTRY_ORG: 'org', SENTRY_PROJECT: 'proj', SENTRY_URL: 'https://de.sentry.io/' };
    const fetch = async (url: string, opcje: { headers: Record<string, string> }) => {
      zapytania.push({ url, auth: opcje.headers.Authorization });
      return { ok: true, status: 200, json: async () => [{ title: 'TypeError: x is undefined', count: '12' }] };
    };
    const wyniki = await zbierz({ api: atrapaApi({}), repo: REPO, env, fetch, teraz: TERAZ });
    expect(zapytania[0].url).toMatch(/^https:\/\/de\.sentry\.io\/api\/0\/projects\/org\/proj\/issues\/\?/);
    expect(decodeURIComponent(zapytania[0].url.replace(/\+/g, ' '))).toContain('firstSeen:-24h');
    expect(zapytania[0].auth).toBe(`Bearer ${SENTRY_TOKEN}`);
    const tekst = zbudujRaport({ teraz: TERAZ, wyniki });
    expect(tekst).toContain('Nowe błędy z Sentry: 1\nTypeError: x is undefined (12 razy)');
    expect(tekst).not.toContain(SENTRY_TOKEN);

    const odmowa = async () => ({ ok: false, status: 401, json: async () => ({}) });
    const zle = await zbierz({ api: atrapaApi({}), repo: REPO, env, fetch: odmowa, teraz: TERAZ });
    expect(zbudujRaport({ teraz: TERAZ, wyniki: zle })).toContain('Nowe błędy z Sentry: brak danych: Sentry HTTP 401');
  });

  it('--podglad: raport na ekran przez telegram.mjs --podglad, także poza 7:00 i z sekretami', async () => {
    const wywolania: string[][] = [];
    const kod = await glowna(['--podglad'], {
      env: { NOCNY_TELEGRAM_TOKEN: TG_TOKEN, TELEGRAM_CHAT_IDS: '1' },
      teraz: new Date('2026-12-20T11:00:00Z'),
      api: atrapaApi({}),
      wypisz: () => {},
      bledy: () => {},
      wyslijTelegram: async (argv: string[], { wejscie }: { wejscie: string }) => {
        wywolania.push(argv);
        expect(wejscie).toContain('FaktWay, raport dnia 2026-12-20');
        return 0;
      },
    });
    expect(kod).toBe(0);
    expect(wywolania).toEqual([['--podglad']]);
  });

  it('kontrole PR czytane wszystkimi stronami: czerwona kontrola na drugiej stronie', async () => {
    const przebiegi = { 300: [...Array.from({ length: 100 }, (_, i) => zielony(`K${i}`, i + 1)), czerwony('Next build', 500)] };
    const wyniki = await zbierz({ api: atrapaApi({ otwarte: [otwartyPr(300)], przebiegi }), repo: REPO, env: {}, teraz: TERAZ });
    expect((wyniki.stoi as { dane: { oceny: unknown[] } }).dane.oceny).toEqual([{ numer: 300, rodzaj: 'czerwone', kontrole: ['Next build'] }]);
  });

  it('okno „co weszło” kończy się w chwili z harmonogramu, nie w chwili opóźnionego startu', async () => {
    const zamkniete = [
      { number: 1, title: 'po chwili z harmonogramu', merged_at: '2026-12-20T06:30:00Z', updated_at: '2026-12-20T06:30:00Z' },
      { number: 2, title: 'w oknie', merged_at: '2026-12-19T06:10:00Z', updated_at: '2026-12-19T06:10:00Z' },
      { number: 3, title: 'przed oknem', merged_at: '2026-12-19T06:00:00Z', updated_at: '2026-12-19T06:00:00Z' },
    ];
    const wyslane: string[] = [];
    await glowna([], {
      env: { NOCNY_TELEGRAM_TOKEN: TG_TOKEN, TELEGRAM_CHAT_IDS: '1', ZAPLANOWANY_CRON: '7 6 * * *' },
      teraz: new Date('2026-12-20T07:30:00Z'),
      api: atrapaApi({ zamkniete }),
      wypisz: () => {},
      bledy: () => {},
      wyslijTelegram: async (_argv: string[], { wejscie }: { wejscie: string }) => {
        wyslane.push(wejscie);
        return 0;
      },
    });
    expect(wyslane).toHaveLength(1);
    expect(wyslane[0]).toContain('Co weszło (24 h): 1\n#2 w oknie');
  });

  it('poza 7:00 bez --zawsze nic nie wysyła', async () => {
    const wyslane: string[] = [];
    const kod = await glowna([], {
      env: { NOCNY_TELEGRAM_TOKEN: TG_TOKEN, TELEGRAM_CHAT_IDS: '1' },
      teraz: new Date('2026-12-20T05:00:00Z'),
      api: atrapaApi({}),
      wypisz: () => {},
      bledy: () => {},
      wyslijTelegram: async (_argv: string[], { wejscie }: { wejscie: string }) => {
        wyslane.push(wejscie);
        return 0;
      },
    });
    expect(kod).toBe(0);
    expect(wyslane).toHaveLength(0);
  });

  it('bez sekretów Telegrama: podgląd w dzienniku, ostrzeżenie i kod 0', async () => {
    const wywolania: string[][] = [];
    const wypisane: string[] = [];
    const kod = await glowna(['--zawsze'], {
      env: { GITHUB_ACTIONS: 'true' },
      teraz: TERAZ,
      api: atrapaApi({}),
      wypisz: (t: string) => wypisane.push(t),
      bledy: (t: string) => wypisane.push(t),
      wyslijTelegram: async (argv: string[]) => {
        wywolania.push(argv);
        return 0;
      },
    });
    expect(kod).toBe(0);
    expect(wywolania).toEqual([['--podglad']]);
    expect(wypisane.join('\n')).toContain('::warning::');
  });
});
