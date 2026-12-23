// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * U6: `scripts/ops/kolejka-scalania.sh` ostrzega, gdy z rulesetu `main`
 * zniknie wymagana Recenzja AI (1 albo 2). Bez niej kolejka scaliłaby PR bez
 * recenzji, a automat scalania wymaga jej sam (ZAWSZE_WYMAGANE), więc rozjazd
 * łatwo przeoczyć. Prawdziwy skrypt, atrapa gh (GitHub tylko przez atrapę).
 */

const SKRYPT = resolve(__dirname, '../../scripts/ops/kolejka-scalania.sh');
let dir = '';

const ruleset = (konteksty: string[]) =>
  JSON.stringify({
    id: 7,
    name: 'main - ochrona podstawowa',
    target: 'branch',
    enforcement: 'active',
    rules: [
      { type: 'merge_queue', parameters: {} },
      {
        type: 'required_status_checks',
        parameters: { strict_required_status_checks_policy: false, required_status_checks: konteksty.map((context) => ({ context, integration_id: 15368 })) },
      },
    ],
  });

function uruchom(konteksty: string[], argumenty: string[] = ['--sprawdz']) {
  const bin = join(dir, 'bin');
  writeFileSync(join(dir, 'ruleset.json'), ruleset(konteksty));
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
case "$*" in
  "api repos/FaktWay/FaktWay/rulesets --jq"*) echo 7 ;;
  "api repos/FaktWay/FaktWay/rulesets/7") cat "${join(dir, 'ruleset.json')}" ;;
  "secret list"*) printf 'SCAL_TOKEN\\t2026-12-01\\n' ;;
  *) echo "atrapa gh: $*" >&2; exit 9 ;;
esac
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  const r = spawnSync('bash', [SKRYPT, ...argumenty], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kolejka-'));
  spawnSync('mkdir', ['-p', join(dir, 'bin')]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('kolejka-scalania.sh: ostrzeżenie o brakującej Recenzji AI (U6)', () => {
  it('obie recenzje w rulesecie: bez ostrzeżenia', () => {
    const r = uruchom(['Agent guard', 'Recenzja AI 1', 'Recenzja AI 2']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('UWAGA');
  });

  it('brak Recenzji AI 2: ostrzeżenie z nazwą kontroli i skutkiem', () => {
    const r = uruchom(['Agent guard', 'Recenzja AI 1']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('UWAGA: ruleset nie wymaga kontroli „Recenzja AI 2”');
    expect(r.out).not.toContain('„Recenzja AI 1”');
  });

  it('brak obu: dwa ostrzeżenia', () => {
    const r = uruchom(['Agent guard']);
    expect(r.out.match(/UWAGA: ruleset nie wymaga kontroli/g)?.length).toBe(2);
  });
});
