// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { czerwoneKontrole, czytajZadania, nastepneZadanie, sprawdzZadania, stanZadanZPR, wybierzZadanie } from '../../scripts/ci/zadania.mjs';
import { ocenKolejke, ocenPR, zbierzPR } from '../../scripts/ci/zadania-planista.mjs';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000 });

/**
 * Etap 0, D2 (docs/budowa/etap-0.md): plan zadań `docs/budowa/zadania.json`,
 * jego walidator i bramka „Zadania: tylko planista”. Każdy przypadek pokazuje
 * zły plan albo złą zmianę, którą walidator lub bramka zatrzymuje.
 */

const WALIDATOR = resolve(__dirname, '../../scripts/ci/zadania.mjs');
const PLIK = 'docs/budowa/zadania.json';

type Zadanie = { id: string; tytul: string; status: string; zalezy_od: string[]; opis: string; kryteria: string[] };
const z = (id: string, status = 'do-zrobienia', zalezy_od: string[] = [], reszta: Partial<Zadanie> = {}): Zadanie => ({
  id,
  tytul: `Zadanie ${id}`,
  status,
  zalezy_od,
  opis: 'opis',
  kryteria: ['kryterium'],
  ...reszta,
});
const plan = (...zadania: unknown[]) => ({ wersja: 1, zadania });
const bledy = (dane: unknown) => sprawdzZadania(dane).join('\n');

describe('sprawdzZadania: kształt planu', () => {
  it('poprawny plan i pusta lista: bez błędów', () => {
    expect(sprawdzZadania(plan())).toEqual([]);
    expect(sprawdzZadania(plan(z('Z-001', 'zrobione'), z('Z-002', 'w-toku', ['Z-001']), z('Z-003', 'do-zrobienia', ['Z-002'])))).toEqual([]);
  });

  it('plik w repo przechodzi walidację', () => {
    expect(sprawdzZadania(JSON.parse(readFileSync(resolve(__dirname, '../..', PLIK), 'utf8')))).toEqual([]);
  });

  it('zła wersja, brak listy, nie obiekt', () => {
    expect(bledy({ wersja: 2, zadania: [] })).toMatch(/wersja/);
    expect(bledy({ wersja: 1 })).toMatch(/zadania/);
    expect(bledy([])).toMatch(/obiekt/);
    expect(bledy(null)).toMatch(/obiekt/);
  });

  it('id w złym formacie i powtórzone id', () => {
    expect(bledy(plan(z('Z-1')))).toMatch(/Z-1.*id/);
    expect(bledy(plan(z('X-001')))).toMatch(/id/);
    expect(bledy(plan(z('Z-001'), z('Z-001')))).toMatch(/powtórzone id Z-001/);
  });

  it('nieznany status', () => {
    expect(bledy(plan(z('Z-001', 'gotowe')))).toMatch(/Z-001.*status/);
  });

  it('brak pola, złe typy i nieznane pole (literówka gubiłaby zależności)', () => {
    const { opis: _opis, ...bezOpisu } = z('Z-001');
    expect(bledy(plan(bezOpisu))).toMatch(/Z-001.*opis/);
    expect(bledy(plan(z('Z-001', 'do-zrobienia', [], { tytul: '  ' })))).toMatch(/tytul/);
    expect(bledy(plan({ ...z('Z-001'), kryteria: 'jedno' }))).toMatch(/kryteria/);
    expect(bledy(plan({ ...z('Z-001'), zalezy_od: [1] }))).toMatch(/zalezy_od/);
    expect(bledy(plan({ ...z('Z-001'), zalezy: ['Z-002'] }))).toMatch(/nieznane pole zalezy/);
  });

  it('zależność od zadania, którego nie ma', () => {
    expect(bledy(plan(z('Z-001', 'do-zrobienia', ['Z-009'])))).toMatch(/Z-001.*Z-009/);
  });

  it('cykl zależności, także zależność od siebie', () => {
    expect(bledy(plan(z('Z-001', 'do-zrobienia', ['Z-001'])))).toMatch(/cykl/);
    expect(bledy(plan(z('Z-001', 'do-zrobienia', ['Z-003']), z('Z-002', 'do-zrobienia', ['Z-001']), z('Z-003', 'do-zrobienia', ['Z-002'])))).toMatch(
      /cykl/,
    );
  });

  it('w toku albo zrobione, gdy zależność nie jest zrobiona', () => {
    expect(bledy(plan(z('Z-001'), z('Z-002', 'w-toku', ['Z-001'])))).toMatch(/Z-002.*Z-001/);
    expect(bledy(plan(z('Z-001', 'wstrzymane'), z('Z-002', 'zrobione', ['Z-001'])))).toMatch(/Z-002.*Z-001/);
  });
});

describe('nastepneZadanie', () => {
  it('pierwsze do zrobienia, którego zależności są zrobione', () => {
    const dane = plan(z('Z-001', 'zrobione'), z('Z-002', 'do-zrobienia', ['Z-003']), z('Z-003', 'w-toku', ['Z-001']), z('Z-004', 'do-zrobienia', ['Z-001']));
    expect(nastepneZadanie(dane)?.id).toBe('Z-004');
  });

  it('pusty plan, wszystko zrobione albo wstrzymane: null', () => {
    expect(nastepneZadanie(plan())).toBeNull();
    expect(nastepneZadanie(plan(z('Z-001', 'zrobione'), z('Z-002', 'wstrzymane')))).toBeNull();
  });
});

// U13: zadanie z otwartym PR nie jest brane drugi raz; czerwony PR jest pierwszy do naprawy.
const kontrola = (name: string, conclusion: string, startedAt = '2026-12-21T01:00:00Z', workflowName = 'CI') => ({
  __typename: 'CheckRun',
  name,
  workflowName,
  status: conclusion ? 'COMPLETED' : 'IN_PROGRESS',
  conclusion,
  startedAt,
});
const otwarty = (number: number, headRefName: string, statusCheckRollup: unknown[] = [], mergeable = 'MERGEABLE') => ({
  number,
  headRefName,
  isDraft: false,
  mergeable,
  statusCheckRollup,
});

describe('czerwoneKontrole: ostatni przebieg każdej kontroli', () => {
  it('porażka, którą powtórka naprawiła, nie jest czerwona; porażka po sukcesie jest', () => {
    const naprawiona = [kontrola('Recenzja AI 2', 'FAILURE', '2026-12-20T23:00:00Z'), kontrola('Recenzja AI 2', 'SUCCESS', '2026-12-21T01:00:00Z')];
    expect(czerwoneKontrole(naprawiona)).toEqual([]);
    const zepsuta = [kontrola('Testy', 'SUCCESS', '2026-12-20T23:00:00Z'), kontrola('Testy', 'FAILURE', '2026-12-21T01:00:00Z')];
    expect(czerwoneKontrole(zepsuta)).toEqual(['Testy']);
  });

  it('ponowienie w kolejce (startedAt 0001-01-01) nie zostawia starej porażki', () => {
    const wKolejce = { ...kontrola('Recenzja AI 2', '', '0001-01-01T00:00:00Z'), status: 'QUEUED' };
    expect(czerwoneKontrole([kontrola('Recenzja AI 2', 'FAILURE', '2026-12-20T23:00:00Z'), wKolejce])).toEqual([]);
  });

  it('w toku, pominięta i neutralna nie są czerwone; status zewnętrzny z ERROR jest', () => {
    expect(czerwoneKontrole([kontrola('A', ''), kontrola('B', 'SKIPPED'), kontrola('C', 'NEUTRAL')])).toEqual([]);
    expect(czerwoneKontrole([{ __typename: 'StatusContext', context: 'zewn', state: 'ERROR' }, kontrola('D', 'TIMED_OUT')])).toEqual(['D', 'zewn']);
    expect(czerwoneKontrole(null)).toEqual([]);
  });
});

describe('wybierzZadanie: plan i stan PR (U13)', () => {
  const dane = plan(z('Z-001'), z('Z-002'), z('Z-003', 'do-zrobienia', ['Z-001']), z('Z-004'));

  it('bez PR i gałęzi: jak nastepneZadanie', () => {
    const w = wybierzZadanie(dane, stanZadanZPR({}));
    expect(w.nastepne?.zadanie.id).toBe('Z-001');
    expect(w.nastepne?.galaz).toBeNull();
    expect(w.doNaprawy).toEqual([]);
  });

  it('zadanie z otwartym zielonym PR nie jest brane drugi raz (po #1151 następne było znów Z-001)', () => {
    const w = wybierzZadanie(dane, stanZadanZPR({ otwarte: [otwarty(1151, 'budowa/Z-001-zaslepki-uslug', [kontrola('CI', 'SUCCESS')])] }));
    expect(w.nastepne?.zadanie.id).toBe('Z-002');
    expect(w.czekajace.map((c) => [c.zadanie.id, c.numer])).toEqual([['Z-001', 1151]]);
    expect(w.doNaprawy).toEqual([]);
  });

  it('scalony PR, którego planista jeszcze nie oznaczył: też nie brane', () => {
    const w = wybierzZadanie(dane, stanZadanZPR({ scalone: [{ number: 1151, headRefName: 'budowa/Z-001-zaslepki-uslug' }] }));
    expect(w.nastepne?.zadanie.id).toBe('Z-002');
    expect(w.czekajace[0]).toMatchObject({ numer: 1151, scalony: true });
  });

  it('czerwony PR albo konflikt: osobno, jako pierwsze do naprawy, z nazwami kontroli', () => {
    const w = wybierzZadanie(
      dane,
      stanZadanZPR({
        otwarte: [otwarty(1160, 'budowa/Z-002-koszt', [kontrola('Testy', 'FAILURE'), kontrola('Lint', 'SUCCESS')]), otwarty(1161, 'budowa/Z-004-x', [], 'CONFLICTING')],
      }),
    );
    expect(w.doNaprawy.map((n) => [n.zadanie.id, n.numer])).toEqual([
      ['Z-002', 1160],
      ['Z-004', 1161],
    ]);
    expect(w.doNaprawy[0].powody).toEqual(['Testy']);
    expect(w.doNaprawy[1].powody).toEqual(['konflikt z main']);
    expect(w.nastepne?.zadanie.id).toBe('Z-001');
  });

  it('wypchnięta gałąź bez PR: zadanie dalej do wzięcia, z nazwą gałęzi do kontynuacji', () => {
    const w = wybierzZadanie(dane, stanZadanZPR({ galezie: ['budowa/Z-001-lista', 'budowa/Z-0011-inne', 'budowa/Z-00x', 'claude/Z-001-a'] }));
    expect(w.nastepne).toMatchObject({ zadanie: { id: 'Z-001' }, galaz: 'budowa/Z-001-lista' });
  });

  it('gałąź z zamkniętym (niescalonym) PR: kontynuacja, nie blokada', () => {
    const w = wybierzZadanie(dane, stanZadanZPR({ galezie: ['budowa/Z-001-lista'] }));
    expect(w.nastepne?.galaz).toBe('budowa/Z-001-lista');
  });

  it('PR zadania zrobionego albo wstrzymanego nie trafia do naprawy; gałąź spoza budowa/* się nie liczy', () => {
    const d = plan(z('Z-001', 'zrobione'), z('Z-002', 'wstrzymane'), z('Z-003'));
    const w = wybierzZadanie(
      d,
      stanZadanZPR({
        otwarte: [otwarty(1, 'budowa/Z-001-a', [kontrola('T', 'FAILURE')]), otwarty(2, 'budowa/Z-002-a', [kontrola('T', 'FAILURE')]), otwarty(3, 'claude/Z-003-a')],
      }),
    );
    expect(w.doNaprawy).toEqual([]);
    expect(w.nastepne?.zadanie.id).toBe('Z-003');
  });

  it('PR z forka z gałęzią budowa/<id>-* nie blokuje zadania ani nie trafia do naprawy (Recenzja AI 2 na #1155)', () => {
    const zForka = { ...otwarty(9, 'budowa/Z-001-obcy', [kontrola('T', 'FAILURE')]), isCrossRepository: true };
    const zielonyZForka = { ...otwarty(10, 'budowa/Z-002-obcy'), isCrossRepository: true };
    const w = wybierzZadanie(dane, stanZadanZPR({ otwarte: [zForka, zielonyZForka], scalone: [{ number: 11, headRefName: 'budowa/Z-001-x', isCrossRepository: true }] }));
    expect(w.doNaprawy).toEqual([]);
    expect(w.czekajace).toEqual([]);
    expect(w.nastepne?.zadanie.id).toBe('Z-001');
  });

  it('scalenia z historii main (poza oknem gh): zadanie nie wraca', () => {
    const w = wybierzZadanie(dane, stanZadanZPR({ scaloneZGita: ['Merge pull request #12 from FaktWay/budowa/Z-001-stare', 'Merge pull request #13 from FaktWay/planista/x', 'zwykły commit budowa/Z-002-x'] }));
    expect(w.czekajace).toEqual([expect.objectContaining({ numer: 12, scalony: true })]);
    expect(w.nastepne?.zadanie.id).toBe('Z-002');
  });

  // Status zmienia tylko planista, raz na tydzień. Bez tego Z-006 czekało na niego, choć PR #1167 (Z-002) był już na main.
  describe('zależność na main odblokowuje następne zadanie, zanim planista ją oznaczy', () => {
    const lancuch = plan(z('Z-002'), z('Z-006', 'do-zrobienia', ['Z-002']), z('Z-007', 'do-zrobienia', ['Z-006']));
    const scalony = { number: 1167, headRefName: 'budowa/Z-002-koszt-regula-globalna' };
    const postep = ['docs/budowa/postep/README.md', 'docs/budowa/postep/Z-002.md'];
    const id = (dane: unknown, stan: Parameters<typeof stanZadanZPR>[0]) => wybierzZadanie(dane, stanZadanZPR(stan)).nastepne?.zadanie.id ?? null;

    it('PR z listy gh albo scalenie z historii main: następne jest Z-006, z numerem PR zależności', () => {
      for (const dane of [{ scalone: [scalony] }, { scaloneZGita: ['Merge pull request #1167 from FaktWay/budowa/Z-002-koszt-regula-globalna'] }]) {
        const w = wybierzZadanie(lancuch, stanZadanZPR({ ...dane, postep }));
        expect(w.nastepne?.zadanie.id).toBe('Z-006');
        expect(w.nastepne?.scaloneZaleznosci).toEqual([{ id: 'Z-002', numer: 1167 }]);
      }
    });

    it('zależność w toku ze scalonym PR też odblokowuje; oznaczona przez planistę: bez dopisku', () => {
      expect(id(plan(z('Z-002', 'w-toku'), z('Z-006', 'do-zrobienia', ['Z-002'])), { scalone: [scalony], postep })).toBe('Z-006');
      const w = wybierzZadanie(plan(z('Z-002', 'zrobione'), z('Z-006', 'do-zrobienia', ['Z-002'])), stanZadanZPR({ scalone: [scalony], postep }));
      expect(w.nastepne).toMatchObject({ zadanie: { id: 'Z-006' }, scaloneZaleznosci: [], zapasowe: null });
    });

    it('scalony PR bez postępu na main (inna gałąź docelowa albo cofnięty): nie odblokowuje', () => {
      expect(id(lancuch, { scalone: [scalony] })).toBeNull();
      expect(id(lancuch, { scalone: [scalony], postep: ['docs/budowa/postep/Z-0021.md', 'inne/Z-002.md'] })).toBeNull();
    });

    it('drugi PR zależności otwarty albo sam otwarty PR: nie odblokowuje; scalenie z forka: Z-002 dalej do wzięcia', () => {
      const druga = otwarty(1180, 'budowa/Z-002-druga-czesc', [kontrola('CI', 'SUCCESS')]);
      expect(id(lancuch, { scalone: [scalony], otwarte: [druga], postep })).toBeNull();
      expect(id(lancuch, { otwarte: [druga], postep })).toBeNull();
      expect(id(lancuch, { scalone: [{ ...scalony, isCrossRepository: true }], postep })).toBe('Z-002');
    });

    it('wstrzymane trzyma zadanie, także przez zależność pośrednią; jedna z dwóch zależności też', () => {
      const wstrzymana = plan(z('Z-002', 'wstrzymane'), z('Z-006', 'do-zrobienia', ['Z-002']), z('Z-007', 'do-zrobienia', ['Z-006']));
      const szoste = { number: 1190, headRefName: 'budowa/Z-006-silnik' };
      expect(id(wstrzymana, { scalone: [scalony], postep })).toBeNull();
      expect(id(wstrzymana, { scalone: [scalony, szoste], postep: [...postep, 'docs/budowa/postep/Z-006.md'] })).toBeNull();
      expect(id(lancuch, { scalone: [scalony, szoste], postep: [...postep, 'docs/budowa/postep/Z-006.md'] })).toBe('Z-007');
      const dwie = plan(z('Z-002'), z('Z-003', 'wstrzymane'), z('Z-006', 'do-zrobienia', ['Z-002', 'Z-003']));
      expect(id(dwie, { scalone: [scalony], postep })).toBeNull();
    });

    it('zadanie zapasowe: pierwsze dalsze z zależnościami zrobionymi (częściowy PR nie zatrzymuje kolejki)', () => {
      const d = plan(z('Z-002'), z('Z-006', 'do-zrobienia', ['Z-002']), z('Z-004', 'do-zrobienia', ['Z-002']), z('Z-008'), z('Z-013'));
      const w = wybierzZadanie(d, stanZadanZPR({ scalone: [scalony], postep }));
      expect(w.nastepne?.zadanie.id).toBe('Z-006');
      expect(w.nastepne?.zapasowe?.id).toBe('Z-008');
      expect(wybierzZadanie(lancuch, stanZadanZPR({ scalone: [scalony], postep })).nastepne?.zapasowe).toBeNull();
    });
  });

  it('wszystkie wolne zadania mają PR: brak następnego', () => {
    const d = plan(z('Z-001'), z('Z-002', 'do-zrobienia', ['Z-001']));
    expect(wybierzZadanie(d, stanZadanZPR({ otwarte: [otwarty(5, 'budowa/Z-001-a')] })).nastepne).toBeNull();
  });
});

describe('zadania.mjs --nastepne ze stanem PR (U13)', () => {
  const katalog = mkdtempSync(join(tmpdir(), 'zadania-pr-'));
  const zapisz = (nazwa: string, tresc: string) => {
    const sciezka = join(katalog, nazwa);
    writeFileSync(sciezka, tresc);
    return sciezka;
  };
  const cli = (args: string[], wejscie: string) => spawnSync('node', [WALIDATOR, ...args], { input: wejscie, encoding: 'utf8' });

  it('druga linia: gałąź do kontynuacji; potem sekcja do naprawy przed zadaniem', () => {
    const otwarte = zapisz('otwarte.json', JSON.stringify([otwarty(1160, 'budowa/Z-002-koszt', [kontrola('Testy', 'FAILURE')])]));
    const galezie = zapisz('galezie.txt', 'budowa/Z-001-lista\nbudowa/Z-002-koszt\n');
    const scalone = zapisz('scalone.json', '[]');
    const r = cli(['--nastepne', '--otwarte', otwarte, '--scalone', scalone, '--galezie', galezie], JSON.stringify(plan(z('Z-001'), z('Z-002'))));
    expect(r.status, r.stderr).toBe(0);
    const linie = r.stdout.split('\n');
    expect(linie[0]).toBe('zadanie Z-001');
    expect(linie[1]).toBe('galaz budowa/Z-001-lista');
    const tekst = linie.slice(2).join('\n');
    expect(tekst.indexOf('Najpierw napraw')).toBeGreaterThanOrEqual(0);
    expect(tekst.indexOf('Najpierw napraw')).toBeLessThan(tekst.indexOf('Następne zadanie'));
    expect(tekst).toContain('Z-002 (PR #1160): Testy');
  });

  it('zależność na main, ale nieoznaczona: zadanie do wzięcia, polecenie przeczytania jej postępu i zadanie zapasowe', () => {
    const scalone = zapisz('scalone-zaleznosc.json', JSON.stringify([{ number: 1167, headRefName: 'budowa/Z-002-koszt' }]));
    const postep = zapisz('postep.txt', 'docs/budowa/postep/README.md\ndocs/budowa/postep/Z-002.md\n');
    const dane = JSON.stringify(plan(z('Z-002'), z('Z-006', 'do-zrobienia', ['Z-002']), z('Z-008')));
    const r = cli(['--nastepne', '--scalone', scalone, '--postep', postep], dane);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.split('\n').slice(0, 2)).toEqual(['zadanie Z-006', 'galaz -']);
    expect(r.stdout).toMatch(/Z-002 \(#1167\).*docs\/budowa\/postep\/Z-002\.md.*weź Z-008\./);
    // Bez dowodu, że PR jest na main, zależność dalej trzyma zadanie i nie ma dopisku.
    const bez = cli(['--nastepne', '--scalone', scalone], dane);
    expect(bez.stdout.split('\n')[0]).toBe('zadanie Z-008');
    expect(bez.stdout).not.toContain('postep/Z-002.md');
  });

  it('zły JSON stanu PR: kod 1 (fail-closed)', () => {
    const otwarte = zapisz('zle.json', '{');
    const r = cli(['--nastepne', '--otwarte', otwarte], JSON.stringify(plan(z('Z-001'))));
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/PR/);
  });
});

describe('zadania.mjs z wiersza poleceń', () => {
  const cli = (args: string[], wejscie: string) => {
    const r = spawnSync('node', [WALIDATOR, ...args], { input: wejscie, encoding: 'utf8' });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };

  it('--nastepne: zadanie, pusty plan, brak zadania do wzięcia', () => {
    const r = cli(['--nastepne'], JSON.stringify(plan(z('Z-001', 'zrobione'), z('Z-002', 'do-zrobienia', ['Z-001'], { tytul: 'Drugie' }))));
    expect(r.status, r.err).toBe(0);
    expect(r.out.split('\n')[0]).toBe('zadanie Z-002');
    expect(r.out).toContain('Z-002: Drugie');
    expect(cli(['--nastepne'], JSON.stringify(plan())).out.split('\n')[0]).toBe('pusty');
    expect(cli(['--nastepne'], JSON.stringify(plan(z('Z-001', 'wstrzymane')))).out.split('\n')[0]).toBe('brak');
  });

  it('zły JSON albo zły plan: kod 1 i powód', () => {
    const r = cli(['--nastepne'], '{ nie json');
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/JSON/);
    const r2 = cli([], JSON.stringify(plan(z('Z-1'))));
    expect(r2.status).toBe(1);
    expect(r2.err).toMatch(/Z-1/);
  });
});

describe('ocenPR: bramka „Zadania: tylko planista”', () => {
  const dobry = JSON.stringify(plan(z('Z-001')));

  it('PR, który nie zmienia planu: przechodzi', () => {
    expect(ocenPR({ galaz: 'claude/x', zForka: false, pliki: ['README.md'], trescZadan: null }).ok).toBe(true);
    expect(ocenPR({ galaz: 'x', zForka: true, pliki: ['docs/budowa/postep/Z-001.md'], trescZadan: null }).ok).toBe(true);
  });

  it('gałąź spoza planista/* zmienia plan: stop', () => {
    for (const galaz of ['budowa/Z-001-x', 'ustawienia/d2', 'planista', 'xplanista/a', 'Planista/a']) {
      const w = ocenPR({ galaz, zForka: false, pliki: [PLIK], trescZadan: dobry });
      expect(w.ok, galaz).toBe(false);
      expect(w.powod).toMatch(/planista\//);
    }
  });

  it('zmiana nazwy pliku planu też się liczy', () => {
    expect(ocenPR({ galaz: 'budowa/x', zForka: false, pliki: ['docs/budowa/inne.json', PLIK], trescZadan: null }).ok).toBe(false);
  });

  it('PR z forka zmienia plan: stop, także z gałęzi planista/*', () => {
    const w = ocenPR({ galaz: 'planista/z-001', zForka: true, pliki: [PLIK], trescZadan: dobry });
    expect(w.ok).toBe(false);
    expect(w.powod).toMatch(/fork/);
  });

  it('planista/* z niepoprawnym albo usuniętym planem: stop z powodem', () => {
    const zly = ocenPR({ galaz: 'planista/a', zForka: false, pliki: [PLIK], trescZadan: JSON.stringify(plan(z('Z-001', 'w-toku', ['Z-002']))) });
    expect(zly.ok).toBe(false);
    expect(zly.powod).toMatch(/Z-002/);
    expect(ocenPR({ galaz: 'planista/a', zForka: false, pliki: [PLIK], trescZadan: '{' }).ok).toBe(false);
    expect(ocenPR({ galaz: 'planista/a', zForka: false, pliki: [PLIK], trescZadan: null }).ok).toBe(false);
  });

  it('planista/* z poprawnym planem: przechodzi', () => {
    expect(ocenPR({ galaz: 'planista/a', zForka: false, pliki: [PLIK], trescZadan: dobry }).ok).toBe(true);
  });
});

describe('dane z PR i kolejka scalania', () => {
  const REPO = 'FaktWay/FaktWay';
  const zdarzenie = { repository: { full_name: REPO } };
  const pr = (glowa: string | null, changed_files = 1) => ({
    changed_files,
    head: { ref: 'planista/a', sha: 'abc', repo: glowa === null ? null : { full_name: glowa } },
  });

  it('plan przeniesiony pod inną nazwę: stara nazwa na liście, treści nie ma (czyli „usuwa”)', () => {
    const d = zbierzPR(zdarzenie, pr(REPO), [{ filename: 'docs/budowa/inne.json', previous_filename: PLIK, status: 'renamed' }]);
    expect(d.pliki).toContain(PLIK);
    expect(d.refTresci).toBeNull();
  });

  it('fork: inna nazwa repo albo usunięty fork (head.repo null); treści planu nie czyta', () => {
    expect(zbierzPR(zdarzenie, pr('ktos/FaktWay'), [{ filename: PLIK, status: 'modified' }])).toMatchObject({ zForka: true, refTresci: null });
    expect(zbierzPR(zdarzenie, pr(null), [{ filename: PLIK, status: 'modified' }]).zForka).toBe(true);
    expect(zbierzPR(zdarzenie, pr(REPO), [{ filename: PLIK, status: 'modified' }])).toMatchObject({ zForka: false, refTresci: 'abc', galaz: 'planista/a' });
  });

  it('lista plików obcięta przez API: błąd (bramka nie widzi całego PR)', () => {
    expect(() => zbierzPR(zdarzenie, pr(REPO, 3001), [{ filename: 'a', status: 'added' }])).toThrow(/z 3001/);
  });

  it('kolejka: plan złożony z kilku PR musi być poprawny; brak planu przechodzi', () => {
    expect(ocenKolejke(null).ok).toBe(true);
    expect(ocenKolejke(JSON.stringify(plan(z('Z-001')))).ok).toBe(true);
    expect(ocenKolejke(JSON.stringify(plan(z('Z-001'), z('Z-001')))).ok).toBe(false);
  });

  it('błąd JSON z treścią planu nie wstrzykuje polecenia do logu Actions', () => {
    const { bledy } = czytajZadania('\n::error::PWNED');
    expect(bledy.join('')).not.toMatch(/[\u0000-\u001f]/);
    const w = ocenPR({ galaz: 'planista/a', zForka: false, pliki: [PLIK], trescZadan: '\n::error::PWNED' });
    expect(w.powod.split('\n').some((l) => l.startsWith('::'))).toBe(false);
  });
});

describe('workflow zadania-planista.yml', () => {
  const yml = readFileSync(resolve(__dirname, '../../.github/workflows/zadania-planista.yml'), 'utf8');

  it('pull_request_target, kod tylko z gałęzi bazowej, najmniejsze uprawnienia', () => {
    expect(yml).toMatch(/pull_request_target:\s*\n\s*types: \[opened, synchronize, reopened, edited, ready_for_review\]/);
    expect(yml).toContain("name: 'Zadania: tylko planista'");
    expect(yml).toContain('persist-credentials: false');
    // Jedyny ref: rodzic grupy w kolejce (main), nigdy kod z PR.
    expect(yml.match(/^\s*ref:.*$/gm)).toEqual(["          ref: ${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || '' }}"]);
    expect(yml).not.toMatch(/if: github.event_name != 'merge_group'/);
    expect(yml).not.toMatch(/head\.(sha|ref)/);
    expect(yml).not.toMatch(/pnpm|npm (ci|install)/);
    expect(yml).not.toMatch(/:\s*write/);
    expect(yml).toMatch(/pull-requests: read/);
    expect(yml).toContain('node scripts/ci/zadania-planista.mjs');
  });

  it('kolejka: grupa z PR, który wprowadza bramkę, nie pada na brak skryptu w bazie', () => {
    // W merge_group checkout to merge_group.base_sha (main bez tego PR). Gdy
    // bramki nie ma jeszcze na main, nie ma tam ani workflow, ani skryptu, a
    // „node scripts/ci/zadania-planista.mjs” kończył się MODULE_NOT_FOUND,
    // więc PR wprowadzający bramkę wypadał z kolejki (#1122, 20.12.2026).
    const krok = yml.match(/- name: Plan zadań tylko z gałęzi planisty\n\s*run: \|\n((?:\s{10}.*\n?)+)/);
    expect(krok).not.toBeNull();
    const skrypt = (krok as RegExpMatchArray)[1].replace(/^ {10}/gm, '');
    const uruchom = (cwd: string) => spawnSync('bash', ['-e', '-c', skrypt], { cwd, encoding: 'utf8' });
    const pusty = mkdtempSync(join(tmpdir(), 'planista-'));
    const przedBramka = uruchom(pusty);
    expect(przedBramka.status).toBe(0);
    expect(przedBramka.stdout).toContain('::notice::');
    // Workflow już na main, a skryptu brak: to nie pierwsze wejście, więc pada.
    mkdirSync(join(pusty, '.github/workflows'), { recursive: true });
    writeFileSync(join(pusty, '.github/workflows/zadania-planista.yml'), 'name: x\n');
    expect(uruchom(pusty).status).not.toBe(0);
  });
});
