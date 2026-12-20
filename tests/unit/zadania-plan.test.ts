// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { czytajZadania, nastepneZadanie, sprawdzZadania } from '../../scripts/ci/zadania.mjs';
import { ocenKolejke, ocenPR, zbierzPR } from '../../scripts/ci/zadania-planista.mjs';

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
