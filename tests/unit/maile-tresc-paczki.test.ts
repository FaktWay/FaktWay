import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import { imageEnv, workerCmd } from '../helpers/worker-cmd';

/**
 * Nadpisania w `pnpm-workspace.yaml` wymuszają `domutils` 4 (tylko ESM) pod `htmlparser2` 8 i 10,
 * które chcą wersji 3. Zły dobór pada dopiero przy wysyłce maila, a Vitest ma własny loader i tego
 * nie widzi. Dlatego mail idzie w osobnym procesie Node, z flagami workera, na prawdziwych paczkach.
 * Wzorce powstały na paczkach sprzed nadpisania (`domutils` 3.2.2). Zmiana wzorca = zmienił się mail
 * do klienta: obejrzyj go, zanim zapiszesz nowy.
 */

const root = process.cwd();
const cmd = workerCmd(root);
const flagi = cmd.slice(1, cmd.indexOf('lib/jobs/worker.ts'));
const env = imageEnv({
  RESEND_API_KEY: 're_test_klucz',
  RESEND_DEV_TO_OVERRIDE: '',
  NEXT_PUBLIC_APP_URL: 'https://example.test',
  NEXT_PUBLIC_SUPABASE_URL: 'https://baza.example.test',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test',
  SUPABASE_SERVICE_ROLE_KEY: 'test',
});

interface Mail {
  html: string;
  tekst: string;
  tekstZComponents: string;
}
let mail: Mail;

beforeAll(() => {
  const wyjscie = execFileSync(process.execPath, [...flagi, 'tests/fixtures/maile-sonda.ts'], { cwd: root, encoding: 'utf8', env, timeout: 110_000 });
  const linia = wyjscie.split('\n').find((l) => l.startsWith('SONDA_MAIL '));
  if (!linia) throw new Error(`Sonda nie wypisała maila: ${wyjscie}`);
  mail = JSON.parse(linia.slice('SONDA_MAIL '.length)) as Mail;
}, 120_000);

describe('mail z lib/email/send.ts na prawdziwych paczkach', () => {
  it('HTML wysłany do Resend jest taki jak we wzorcu', async () => {
    await expect(`${mail.html}\n`).toMatchFileSnapshot('./__snapshots__/mail-faktura-przyjeta.html');
  });

  it('wersja tekstowa z obu kopii @react-email/render jest taka jak we wzorcu', async () => {
    await expect(`${mail.tekst}\n`).toMatchFileSnapshot('./__snapshots__/mail-faktura-przyjeta.txt');
    await expect(`${mail.tekstZComponents}\n`).toMatchFileSnapshot('./__snapshots__/mail-faktura-przyjeta-components.txt');
  });

  it('czysty Node: obie wersje html-to-text ładują się przez import i require', async () => {
    const wyjscie = execFileSync(process.execPath, [join('tests', 'fixtures', 'html-na-tekst.mjs')], { cwd: root, encoding: 'utf8', env, input: mail.html, timeout: 30_000 });
    const { render, components } = JSON.parse(wyjscie) as Record<string, { require: string; import: string }>;
    await expect(`${render!.require}\n`).toMatchFileSnapshot('./__snapshots__/mail-html-na-tekst.txt');
    expect([render!.import, components!.require, components!.import]).toEqual([render!.require, render!.require, render!.require]);
  }, 40_000);

  it('CI puszcza ten test na dokładnie tej wersji Node, na której działa strona i worker', () => {
    // `require()` paczki ESM działa bez flagi dopiero od 22.12. Inna wersja w obrazie niż w CI = ten test nic nie mówi o produkcji.
    const obrazy = [...readFileSync(join(root, 'Dockerfile'), 'utf8').matchAll(/^FROM node:(\S+?)-slim/gm)].map((m) => m[1]!);
    const ci = [...readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8').matchAll(/node-version: (\S+)/g)].map((m) => m[1]!);
    expect(obrazy.length).toBeGreaterThanOrEqual(2);
    expect(ci.length).toBeGreaterThan(0);
    const wersje = new Set([...obrazy, ...ci]);
    expect(wersje.size, [...wersje].join(', ')).toBe(1);
    const [glowna, poboczna] = obrazy[0]!.split('.').map(Number);
    expect(glowna! * 1000 + poboczna!).toBeGreaterThanOrEqual(22_012);
  });
});
