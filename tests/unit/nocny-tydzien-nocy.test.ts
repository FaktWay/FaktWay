import { describe, expect, it, vi } from 'vitest';

import {
  MAKS_MINUT,
  dataWarszawy,
  noceTygodnia,
  sprawdzPrzydzial,
  sprawdzTydzien,
  tydzienWarszawy,
} from '@/scripts/nocny/tydzien-nocy.mjs';

/**
 * Limit nocy nocnego zespołu (D5 etapu 0, docs/runbooks/nocny-zespol.md, „Powrót nocy (D5)”):
 * najwyżej 3 noce w tygodniu od poniedziałku do niedzieli czasu polskiego i przydział minut
 * mieszczący się w 20 % tygodnia. GitHub przez atrapę.
 */

const REPO = 'FaktWay/FaktWay';

describe('czas polski, nie UTC', () => {
  it('niedziela 23:30 UTC zimą to już poniedziałek w Warszawie (nowy tydzień)', () => {
    expect(dataWarszawy('2026-12-20T23:30:00Z')).toBe('2026-12-21');
    expect(tydzienWarszawy(new Date('2026-12-20T23:30:00Z'))).toEqual({ dzis: '2026-12-21', od: '2026-12-21', do: '2026-12-27' });
  });

  it('latem noc z poniedziałku o 01:00 to niedziela 23:00 UTC, a tydzień i tak jest nowy', () => {
    expect(tydzienWarszawy(new Date('2027-06-27T23:00:00Z'))).toEqual({ dzis: '2027-06-28', od: '2027-06-28', do: '2027-07-04' });
    // Niedziela 22:59 w Warszawie (20:59 UTC) to jeszcze stary tydzień.
    expect(tydzienWarszawy(new Date('2027-06-27T20:59:00Z')).od).toBe('2027-06-21');
  });

  it('zła data to błąd, nie pominięta noc', () => {
    expect(() => dataWarszawy('wczoraj')).toThrow('zła data');
    expect(() => dataWarszawy(undefined)).toThrow('zła data');
  });
});

describe('przydział minut (20 % tygodnia)', () => {
  it('3 noce razy przydział razy 2,4 % na godzinę mieszczą się w 20 %', () => {
    expect(MAKS_MINUT).toBe(166);
    expect((3 * MAKS_MINUT * 2.4) / 60).toBeLessThanOrEqual(20);
    expect((3 * (MAKS_MINUT + 1) * 2.4) / 60).toBeGreaterThan(20);
    expect(sprawdzPrzydzial({ NOCNY_LIMIT_MINUT: '166' })).toMatchObject({ ok: true, minuty: 166 });
    expect(sprawdzPrzydzial({ NOCNY_LIMIT_MINUT: '167' }).ok).toBe(false);
  });

  it.each([undefined, '', ' ', '0', '-5', '150.5', '1e3'])('brak albo zła wartość %j to odmowa', (wartosc) => {
    expect(sprawdzPrzydzial(wartosc === undefined ? {} : { NOCNY_LIMIT_MINUT: wartosc }).ok).toBe(false);
  });
});

describe('liczenie nocy', () => {
  const tydzien = { dzis: '2026-12-23', od: '2026-12-21', do: '2026-12-27' };

  function api({ komentarze = [], prs = [] }: { komentarze?: unknown[]; prs?: unknown[][] } = {}) {
    return vi.fn(async (sciezka: string) => {
      if (sciezka.startsWith(`repos/${REPO}/issues?`)) return [{ number: 810 }];
      if (sciezka.startsWith(`repos/${REPO}/issues/810/comments?`)) return komentarze;
      const strona = Number(/[?&]page=(\d+)/.exec(sciezka)?.[1]);
      if (sciezka.startsWith(`repos/${REPO}/pulls?`)) return prs[strona - 1] ?? [];
      throw new Error(`nieoczekiwane: ${sciezka}`);
    });
  }
  const pr = (created_at: string, ref = 'agent/nocny-2026-12-21-n01', repo = REPO) => ({ created_at, head: { ref, repo: { full_name: repo } } });

  it('liczy dni z dziennika („## Noc”) i z PR nocy, każdy dzień raz', async () => {
    const komentarze = [
      { created_at: '2026-12-21T00:05:00Z', author_association: 'MEMBER', body: '## Noc 2026-12-21: start' },
      { created_at: '2026-12-21T02:30:00Z', author_association: 'MEMBER', body: '## Noc 2026-12-21 (konto właściciela)' },
      // Poranna kalibracja właściciela to nie noc.
      { created_at: '2026-12-21T08:00:00Z', author_association: 'MEMBER', body: 'Kalibracja: noc 2026-12-21 zużyła 6 % tygodnia' },
    ];
    const noce = await noceTygodnia({ api: api({ komentarze, prs: [[pr('2026-12-22T01:00:00Z'), pr('2026-12-21T01:00:00Z')]] }), repo: REPO, dziennik: 810, tydzien });
    expect(noce).toEqual(['2026-12-21', '2026-12-22']);
  });

  it('wpis „## Noc” od kogoś spoza współpracowników się nie liczy (obcy nie zablokuje tygodnia)', async () => {
    const komentarze = [
      { created_at: '2026-12-21T00:05:00Z', author_association: 'NONE', body: '## Noc 2026-12-21: start' },
      { created_at: '2026-12-22T00:05:00Z', author_association: 'CONTRIBUTOR', body: '## Noc 2026-12-22' },
      { created_at: '2026-12-22T00:06:00Z', body: '## Noc 2026-12-22' },
    ];
    expect(await noceTygodnia({ api: api({ komentarze }), repo: REPO, dziennik: 810, tydzien })).toEqual([]);
  });

  it('PR z forka albo z innej gałęzi się nie liczy (obcy nie zatrzyma nocy)', async () => {
    const prs = [[pr('2026-12-22T01:00:00Z', 'agent/nocny-x', 'obcy/repo'), pr('2026-12-22T01:00:00Z', 'claude/x')]];
    expect(await noceTygodnia({ api: api({ prs }), repo: REPO, dziennik: 810, tydzien })).toEqual([]);
  });

  it('PR czyta od najnowszych do pierwszego sprzed poniedziałku (w czasie polskim)', async () => {
    const pelna = Array.from({ length: 100 }, () => pr('2026-12-22T10:00:00Z', 'claude/dzien'));
    // Niedziela 20.12 23:30 UTC to poniedziałek 21.12 w Warszawie: ta noc się liczy.
    const druga = [pr('2026-12-20T23:30:00Z'), pr('2026-12-20T12:00:00Z')];
    const atrapa = api({ prs: [pelna, druga, [pr('2026-12-01T01:00:00Z')]] });
    expect(await noceTygodnia({ api: atrapa, repo: REPO, dziennik: 810, tydzien })).toEqual(['2026-12-21']);
    expect(atrapa.mock.calls.filter((c) => c[0].startsWith(`repos/${REPO}/pulls?`))).toHaveLength(2);
  });

  it('PR bez daty albo odpowiedź, która nie jest listą: błąd, nie zero nocy', async () => {
    await expect(noceTygodnia({ api: api({ prs: [[{ head: { ref: 'agent/nocny-x' } }]] }), repo: REPO, dziennik: 810, tydzien })).rejects.toThrow('zła data');
    const zepsute = vi.fn(async () => ({ message: 'Bad credentials' }));
    await expect(noceTygodnia({ api: zepsute, repo: REPO, dziennik: 810, tydzien })).rejects.toThrow('nocy nie da się policzyć');
  });

  it('sprawdzTydzien: dzisiejsza noc nie liczy się do limitu, chyba że to nowy start', async () => {
    const komentarze = [
      { created_at: '2026-12-21T00:05:00Z', author_association: 'MEMBER', body: '## Noc 2026-12-21: start' },
      { created_at: '2026-12-22T00:05:00Z', author_association: 'MEMBER', body: '## Noc 2026-12-22: start' },
      { created_at: '2026-12-23T00:05:00Z', author_association: 'MEMBER', body: '## Noc 2026-12-23: start' },
    ];
    const teraz = new Date('2026-12-23T01:30:00Z');
    const env = { NOCNY_LIMIT_MINUT: '150' };
    await expect(sprawdzTydzien({ api: api({ komentarze }), repo: REPO, teraz, env })).resolves.toMatchObject({ dozwolona: true, dziennik: 810 });
    await expect(sprawdzTydzien({ api: api({ komentarze }), repo: REPO, teraz, env, start: true })).resolves.toMatchObject({ dozwolona: false });
    const czwartek = new Date('2026-12-24T00:30:00Z');
    const wynik = await sprawdzTydzien({ api: api({ komentarze }), repo: REPO, teraz: czwartek, env });
    expect(wynik).toMatchObject({ dozwolona: false, noce: ['2026-12-21', '2026-12-22', '2026-12-23'] });
  });

  it('bez przydziału minut nie pyta GitHuba i odmawia', async () => {
    const atrapa = api();
    await expect(sprawdzTydzien({ api: atrapa, repo: REPO, teraz: new Date('2026-12-23T00:30:00Z'), env: {} })).resolves.toMatchObject({ dozwolona: false });
    expect(atrapa).not.toHaveBeenCalled();
  });
});
