import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { adnotacja, podsumuj } from '../../scripts/ci/e2e-noc-wynik.mjs';
import { JOB_TESTOW, JOB_ZAPISU_STOP } from '../../scripts/nocny/raport-dnia.mjs';

/**
 * Etap 0, C1: pełny zestaw Playwright co noc w GitHub Actions, na świeżej
 * lokalnej bazie, z aplikacją i workerem. Workflow nie może po cichu stracić
 * harmonogramu, zacząć używać sekretów ani ponawiać testów, a zestaw dymny na
 * PR ma dalej biec tylko ze scenariuszami `@dymny`.
 */
const root = process.cwd();
const workflow = readFileSync(join(root, '.github/workflows/e2e-noc.yml'), 'utf8').replace(/\r\n/g, '\n');
// Job z testami (bez sekretów), job zapisu STOP (C3) i budzik automatu scalania osobno.
const jobPelny = workflow.slice(workflow.indexOf('\n  pelny:\n'), workflow.indexOf('\n  stop:\n'));
const jobStop = workflow.slice(workflow.indexOf('\n  stop:\n'), workflow.indexOf('\n  automat-po-e2e:\n'));
const jobBudzik = workflow.slice(workflow.indexOf('\n  automat-po-e2e:\n'));
const script = readFileSync(join(root, 'scripts/ci/e2e-dymny.sh'), 'utf8');
const fixtures = readFileSync(join(root, 'e2e/fixtures.ts'), 'utf8');
const authHelper = readFileSync(join(root, 'e2e/helpers/auth.ts'), 'utf8');

/** Gałąź skryptu dla danego zestawu: od `if` pełnego do `else`, potem do `fi`. */
function wywolaniePlaywrighta(): { pelny: string; dymny: string } {
  const start = script.lastIndexOf('if [ "${ZESTAW}" = "pelny" ]; then', script.indexOf('playwright test'));
  const elseAt = script.indexOf('\nelse\n', start);
  const fiAt = script.indexOf('\nfi\n', elseAt);
  return { pelny: script.slice(start, elseAt), dymny: script.slice(elseAt, fiAt) };
}

describe('CI: pełny zestaw E2E w nocy', () => {
  it('workflow biegnie co noc, ręcznie i na PR zmieniającym sam zestaw', () => {
    expect(workflow).toMatch(/^name: 'E2E: pełny zestaw \(noc\)'\n/m);
    expect(workflow).toMatch(/^ {2}schedule:\n {4}# .*\n(?: {4}# .*\n)* {4}- cron: '17 0 \* \* \*'\n/m);
    expect(workflow).toMatch(/^ {2}workflow_dispatch:\n/m);
    expect(workflow).toMatch(/^ {2}pull_request:\n {4}paths:\n/m);
    expect(workflow).toContain('- scripts/ci/e2e-dymny.sh');
    expect(workflow).toContain('- scripts/ci/e2e-noc-stop.mjs');
    expect(workflow).toContain("- 'e2e/**'");
    expect(workflow).toContain('- playwright.config.ts');
  });

  it('VIES, biała lista i NBP z zaślepek: tylko pełny zestaw, przed buildem, więc także aplikacja i worker', () => {
    const start = script.indexOf('export E2E_BUILD_PRODUKCYJNY=1');
    const pelny = script.slice(start, script.indexOf('\nfi\n', start));
    expect(pelny).toMatch(/^ {2}export USLUGI_ZEWNETRZNE=zaslepki$/m);
    expect(script.match(/export USLUGI_ZEWNETRZNE/g)).toHaveLength(1);
    expect(start).toBeLessThan(script.indexOf('\npnpm build'));
  });

  it('bez sekretów i bez produkcji, tylko odczyt repozytorium', () => {
    expect(jobPelny.length).toBeGreaterThan(100);
    expect(jobPelny).not.toMatch(/secrets\.|faktway\.pl|faktflow\.pl|environment:/);
    expect(workflow).not.toMatch(/faktway\.pl|faktflow\.pl|environment:/);
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n/m);
    // Jedyny zapis w całym pliku: budzik automatu (`actions: write`), osobny job bez kodu z repo.
    expect(workflow.match(/^\s+[\w-]+: write\s*$/gm)?.map((w) => w.trim())).toEqual(['actions: write']);
    expect(jobPelny).not.toMatch(/: write/);
    expect(jobStop).not.toMatch(/: write/);
    expect(script).not.toMatch(/secrets\.|faktway\.pl|faktflow\.pl/);
    // Każda akcja przypięta do SHA.
    for (const uses of workflow.match(/uses: \S+/g) ?? []) expect(uses).toMatch(/@[0-9a-f]{40}$/);
  });

  it('krok uruchamia skrypt dymny w trybie pełnym, a podsumowanie i artefakt powstają zawsze', () => {
    expect(workflow).toContain('run: scripts/ci/e2e-dymny.sh');
    expect(workflow).toContain('E2E_ZESTAW: pelny');
    expect(workflow).toContain('node scripts/ci/e2e-noc-wynik.mjs');
    expect(jobPelny.match(/if: always\(\)/g)).toHaveLength(2);
    expect(workflow).toContain('retention-days: 14');
    expect(jobPelny).not.toContain('continue-on-error');
  });

  it('zapis STOP: osobny job po testach, sekret tylko w jednym kroku, nigdy na PR i tylko na main', () => {
    expect(jobStop).toContain('needs: pelny');
    // Raport dnia szuka jobów po nazwie: nazwy w workflowie i w raporcie muszą być te same.
    expect(jobPelny).toContain(`\n    name: '${JOB_TESTOW}'\n`);
    expect(jobStop).toContain(`\n    name: '${JOB_ZAPISU_STOP}'\n`);
    expect(jobStop).toMatch(/\n {4}if: \$\{\{ !cancelled\(\) && \(github\.event_name == 'pull_request' \|\| github\.ref == 'refs\/heads\/main'\) \}\}\n/);
    // Jedyny sekret całego workflowu, w jednym kroku, który nie biegnie na PR.
    expect(workflow.match(/secrets\.\w+/g)).toEqual(['secrets.AUTOMAT_SCALANIA_TOKEN']);
    const krokZapisu = jobStop.slice(jobStop.lastIndexOf('- name:', jobStop.indexOf('secrets.')));
    expect(krokZapisu).toMatch(/^- name: Zapis STOP \(noc\)\n {8}if: github\.event_name != 'pull_request'\n/);
    expect(krokZapisu).toContain('run: node scripts/ci/e2e-noc-stop.mjs pobrane\n');
    // Na PR tylko podgląd bez zapisu, z tokenem Actions do odczytu.
    expect(jobStop).toMatch(/if: github\.event_name == 'pull_request'\n {8}env:\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\n {10}WYNIK_TESTOW: \$\{\{ needs\.pelny\.result \}\}\n {8}run: node scripts\/ci\/e2e-noc-stop\.mjs pobrane --sucho\n/);
    // Job z tokenem nie instaluje zależności ani nie uruchamia aplikacji.
    expect(jobStop).not.toMatch(/pnpm|e2e-dymny|cache:/);
    expect(jobStop).toContain('persist-credentials: false');
    // Brak artefaktu nie przerywa joba: skrypt liczy brak podsumowania jako czerwony.
    expect(workflow.match(/continue-on-error: true/g)).toHaveLength(1);
    expect(jobStop).toMatch(/uses: actions\/download-artifact@[0-9a-f]{40} # v4\.3\.0\n {8}continue-on-error: true\n/);
  });

  it('na PR budzi automat scalania po ostatnim jobie (#1172 czekał zielony na harmonogram)', () => {
    expect(workflow.indexOf('\n  automat-po-e2e:\n')).toBeGreaterThan(workflow.indexOf('\n  stop:\n'));
    expect(jobBudzik).toContain("\n    name: 'Automat scalania: obudź po pełnym E2E'\n");
    // Czeka na każdy inny job tego workflowu: inaczej automat zobaczy kontrolę w toku.
    const joby = [...workflow.slice(workflow.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z][\w-]*):\n/gm)].map((m) => m[1]).filter((id) => id !== 'automat-po-e2e');
    expect(joby).toEqual(['pelny', 'stop']);
    expect(jobBudzik).toContain(`\n    needs: [${joby.join(', ')}]\n`);
    expect(jobBudzik).toContain("\n    if: always() && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository\n");
    expect(jobBudzik).toMatch(/\n {4}permissions:\n {6}actions: write\n {4}steps:\n/);
    expect(jobBudzik).not.toMatch(/secrets\.|uses:/);
    // Porażka budzenia nie barwi PR na czerwono.
    expect(jobBudzik).toContain('run: gh workflow run automat-scalania.yml --repo "${{ github.repository }}" --ref main || echo "::warning::');
  });

  it('skrypt: pełny zestaw to cały chromium bez ponowień i bez filtra tagów, z wynikiem JSON', () => {
    const { pelny, dymny } = wywolaniePlaywrighta();
    expect(pelny).toContain('playwright test --project=chromium --retries=0 --reporter=list,json');
    expect(pelny).not.toContain('--grep');
    expect(pelny).toContain('PLAYWRIGHT_JSON_OUTPUT_FILE="${E2E_WYNIKI_JSON}"');
    // Zestaw dymny na PR bez zmian: tylko @dymny.
    expect(dymny).toContain('playwright test --project=chromium --grep @dymny --retries=0 --reporter=list');
    expect(script).toContain('ZESTAW="${E2E_ZESTAW:-dymny}"');
  });

  it('skrypt: w trybie pełnym startuje worker pg-boss, czeka na /health i sprząta go jak serwer', () => {
    expect(script).toMatch(/setsid pnpm worker:dev >"\$\{WORKER_LOG\}" 2>&1 &/);
    expect(script).toContain('WORKER_DISABLE_SCHEDULES=true');
    // NODE_ENV=production jak w Dockerfile; atrapy E2E_MOCK_* trzyma jawny znacznik nie-produkcji.
    expect(script).toContain('NODE_ENV=production WORKER_HEALTH_PORT=');
    expect(script).toContain('export APP_ENV="test"');
    expect(script).toContain('http://127.0.0.1:${WORKER_PORT}/health');
    expect(script).toContain('kill -- "-${WORKER_PID}"');
    // Worker po serwerze aplikacji, testy po workerze.
    expect(script.indexOf('pnpm worker:dev')).toBeGreaterThan(script.indexOf('pnpm start --port'));
    expect(script.indexOf('pnpm worker:dev')).toBeLessThan(script.indexOf('playwright test'));
  });

  it('Turnstile: publiczne klucze testowe Cloudflare tylko w trybie pełnym', () => {
    const at = script.indexOf('export NEXT_PUBLIC_TURNSTILE_SITE_KEY=');
    const blok = script.lastIndexOf('if [ "${ZESTAW}" = "pelny" ]; then', at);
    expect(blok).toBeGreaterThan(-1);
    expect(script.slice(blok, script.indexOf('export TURNSTILE_SECRET_KEY='))).not.toMatch(/\nfi\n/);
    expect(script).toContain('export NEXT_PUBLIC_TURNSTILE_SITE_KEY="1x00000000000000000000AA"');
    expect(script).toContain('export TURNSTILE_SECRET_KEY="1x0000000000000000000000000000000AA"');
    // Klucze wchodzą do builda (NEXT_PUBLIC_*), więc stoją przed nim.
    expect(script.indexOf('NEXT_PUBLIC_TURNSTILE_SITE_KEY')).toBeLessThan(script.indexOf('pnpm build'));
    expect(script.match(/TURNSTILE_SECRET_KEY=/g)).toHaveLength(1);
  });

  it('Redis z nakładką SRH jak na produkcji, tylko w trybie pełnym i tylko na 127.0.0.1', () => {
    const start = script.indexOf('docker network create e2e-redis');
    expect(start).toBeGreaterThan(-1);
    expect(script.lastIndexOf('if [ "${ZESTAW}" = "pelny" ]; then', start)).toBeGreaterThan(script.indexOf('UPSTASH_REDIS_REST_URL="" UPSTASH_REDIS_REST_TOKEN=""'));
    expect(script).toContain('redis:7.2');
    expect(script).toContain('hiett/serverless-redis-http:0.0.10');
    expect(script).toContain('-p 127.0.0.1:8079:80');
    // Redis przed startem aplikacji i workera, żeby oba go dostały.
    expect(start).toBeLessThan(script.indexOf('pnpm start --port'));
  });

  it('znacznik buildu produkcyjnego tylko w trybie pełnym (dymny niczego przez niego nie pomija)', () => {
    const at = script.indexOf('export E2E_BUILD_PRODUKCYJNY=1');
    expect(at).toBeGreaterThan(-1);
    expect(script.match(/E2E_BUILD_PRODUKCYJNY=1/g)).toHaveLength(1);
    const blok = script.lastIndexOf('if [ "${ZESTAW}" = "pelny" ]; then', at);
    expect(blok).toBeGreaterThan(-1);
    expect(script.slice(blok, at)).not.toMatch(/\nfi\n/);
  });

  it('wstrzyknięta sesja idzie do ciasteczek @supabase/ssr, nie do localStorage', () => {
    expect(authHelper).toContain("import { createServerClient } from '@supabase/ssr';");
    expect(authHelper).toContain('context.addCookies(');
    expect(authHelper).not.toContain('localStorage.setItem');
    expect(fixtures.match(/injectSupabaseSession\(context, \w+\.userId, baseURL\)/g)).toHaveLength(2);
  });

  it('dane testowe: firmy z fixtures dostają zmyślony NIP, nie losowe 10 cyfr', () => {
    expect(fixtures).toContain('fictionalNip()');
    expect(fixtures).not.toContain('Math.random');
  });
});

describe('e2e-noc-wynik: podsumowanie', () => {
  const raport = (statusy: string[], errors: unknown[] = []) => ({
    errors,
    suites: [
      {
        title: 'tests/01-auth.spec.ts',
        specs: [],
        suites: [
          {
            title: 'Logowanie',
            specs: statusy.map((status, i) => ({ title: `test ${i}`, tests: [{ projectName: 'chromium', status }] })),
          },
        ],
      },
    ],
  });

  it('zielony tylko przy udanym kroku, testach i braku porażek', () => {
    expect(podsumuj(raport(['expected', 'skipped']), 'success')).toEqual({ status: 'zielony', failed: [], total: 2 });
  });

  it('czerwony z tytułami testów, które padły', () => {
    const wynik = podsumuj(raport(['expected', 'unexpected', 'flaky']), 'failure');
    expect(wynik.status).toBe('czerwony');
    expect(wynik.total).toBe(3);
    expect(wynik.failed).toEqual([
      '[chromium] tests/01-auth.spec.ts › Logowanie › test 1',
      '[chromium] tests/01-auth.spec.ts › Logowanie › test 2',
    ]);
  });

  it('adnotacja dla raportu dnia: status i liczby w jednej linii, bez tytułów testów', () => {
    const wynik = podsumuj(raport(['expected', 'unexpected']), 'failure');
    expect(adnotacja(wynik)).toBe('::notice title=e2e-noc-wynik::{"status":"czerwony","failed":1,"total":2}');
    expect(adnotacja({ status: 'zielony', failed: [], total: 5 })).toBe('::notice title=e2e-noc-wynik::{"status":"zielony","failed":0,"total":5}');
  });

  it('skrypt w Actions: zielony wynik kończy kodem 0 i wypisuje adnotację, którą czyta raport dnia', () => {
    const katalog = mkdtempSync(join(tmpdir(), 'e2e-noc-wynik-'));
    writeFileSync(join(katalog, 'wyniki.json'), JSON.stringify(raport(['expected', 'expected'])));
    const wyjscie = execFileSync(process.execPath, ['scripts/ci/e2e-noc-wynik.mjs', join(katalog, 'wyniki.json'), join(katalog, 'e2e-noc-wynik.json')], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: 'true', E2E_KROK: 'success' },
    });
    expect(wyjscie).toContain('::notice title=e2e-noc-wynik::{"status":"zielony","failed":0,"total":2}');
    expect(JSON.parse(readFileSync(join(katalog, 'e2e-noc-wynik.json'), 'utf8'))).toMatchObject({ status: 'zielony', total: 2 });
  });

  it('czerwony bez wyników, bez testów, z błędem poza testami albo przy nieudanym kroku', () => {
    expect(podsumuj(null, 'failure')).toMatchObject({ status: 'czerwony', total: 0 });
    expect(podsumuj(raport([]), 'success')).toMatchObject({ status: 'czerwony', powod: expect.any(String) });
    expect(podsumuj(raport(['expected'], [{ message: 'x' }]), 'success')).toMatchObject({ status: 'czerwony' });
    expect(podsumuj(raport(['expected']), 'cancelled')).toMatchObject({ status: 'czerwony' });
    expect(podsumuj(raport(['skipped', 'skipped']), 'success')).toMatchObject({ status: 'czerwony', powod: 'wszystkie testy pominięte' });
  });
});
