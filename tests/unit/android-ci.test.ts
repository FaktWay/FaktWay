import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { kodTotp } from '@/scripts/ci/android-dane.mjs';
import { wezlyZXml } from '@/scripts/ci/android-telefon.mjs';

/**
 * M12b: aplikacja na Androida budowana i sprawdzana w GitHub Actions
 * (docs/runbooks/android-apk.md). Test pilnuje granic workflowu: ręczny, bez
 * sekretów, bez EAS i bez akcji, których repo jeszcze nie używa.
 */
const WORKFLOW = '.github/workflows/android.yml';
const workflow = readFileSync(WORKFLOW, 'utf8');
const kod = workflow.replace(/^\s*#.*$/gm, '');
const akcje = (tresc: string) => [...tresc.matchAll(/uses:\s*(\S+@[0-9a-f]{40})/g)].map((m) => m[1]);

describe('workflow „Aplikacja na Androida”', () => {
  it('rusza ręcznie, a w PR tylko przy zmianie samego workflowu i jego skryptów', () => {
    const on = kod.slice(kod.indexOf('\non:'), kod.indexOf('\npermissions:'));
    expect(on).toContain('workflow_dispatch:');
    expect(on).not.toMatch(/schedule:|push:|merge_group:|pull_request_target:/);
    const sciezki = [...on.matchAll(/^\s*- '?([^'\n]+)'?$/gm)].map((m) => m[1]);
    expect(sciezki.length).toBeGreaterThan(0);
    expect(sciezki.every((s) => s === WORKFLOW || s.startsWith('scripts/ci/android-'))).toBe(true);
  });

  it('bez sekretów, tylko odczyt repo, bez Expo EAS', () => {
    expect(kod).not.toMatch(/secrets\.|environment:/);
    expect(kod).toMatch(/permissions:\n {2}contents: read\n/);
    const skrypty = readdirSync('scripts/ci').filter((n) => n.startsWith('android-')).map((n) => readFileSync(`scripts/ci/${n}`, 'utf8'));
    expect([kod, ...skrypty].join('\n')).not.toMatch(/\beas (build|submit|login)|EXPO_TOKEN/);
  });

  it('używa tylko akcji przypiętych już w innych workflowach', () => {
    const znane = new Set(
      readdirSync('.github/workflows')
        .filter((n) => n.endsWith('.yml') && `.github/workflows/${n}` !== WORKFLOW)
        .flatMap((n) => akcje(readFileSync(`.github/workflows/${n}`, 'utf8'))),
    );
    expect(akcje(workflow).filter((a) => !znane.has(a))).toEqual([]);
  });

  it('APK i zrzuty mają krótki termin ważności', () => {
    const dni = [...kod.matchAll(/retention-days:\s*(\d+)/g)].map((m) => Number(m[1]));
    expect(dni.length).toBe((kod.match(/upload-artifact@/g) ?? []).length);
    expect(Math.max(...dni)).toBeLessThanOrEqual(14);
  });
});

describe('skrypty Androida', () => {
  it('serwer i emulator odmawiają poza maszyną GitHuba', () => {
    for (const skrypt of ['scripts/ci/android-serwer.sh', 'scripts/ci/android-emulator.sh']) {
      let kodWyjscia = 0;
      try {
        execFileSync('bash', [skrypt], { env: { ...process.env, GITHUB_ACTIONS: '' }, stdio: 'pipe' });
      } catch (blad) {
        kodWyjscia = (blad as { status: number }).status;
      }
      expect(kodWyjscia).toBe(2);
    }
  });

  it('kod 2FA zgodny z przykładami RFC 6238 (SHA-1, ostatnie 6 cyfr)', () => {
    // Sekret z RFC: ASCII „12345678901234567890”.
    const sekret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(kodTotp(sekret, 59_000)).toBe('287082');
    expect(kodTotp(sekret, 1_111_111_109_000)).toBe('081804');
    expect(kodTotp(sekret, 1_234_567_890_000)).toBe('005924');
  });

  it('czyta drzewo dostępności: napisy, encje, stany i środek węzła', () => {
    const xml =
      '<hierarchy rotation="0"><node index="0" text="" content-desc="Nowa faktura &amp; szkic" class="android.widget.Button" package="pl.faktway.app" clickable="true" selected="false" checked="false" focused="false" password="false" bounds="[10,20][110,80]"><node text="Zapłacona&#10;dziś" content-desc="" class="android.widget.TextView" package="pl.faktway.app" clickable="false" bounds="[12,22][60,40]" /></node></hierarchy>';
    const [przycisk, napis] = wezlyZXml(xml);
    expect(przycisk).toMatchObject({ opis: 'Nowa faktura & szkic', klasa: 'Button', klikalny: true, x: 60, y: 50 });
    expect(napis).toMatchObject({ tekst: 'Zapłacona\ndziś', klikalny: false });
  });
});
