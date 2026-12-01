import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { pathZBashemZGita } from '../helpers/bash-z-gita';

const GIT = 'C:\\Program Files\\Git';
const WSL = 'C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps';
const pliki = new Set([`${GIT}\\usr\\bin\\bash.exe`, `${GIT}\\bin\\bash.exe`, `${WSL}\\bash.exe`]);
const istnieje = (plik: string) => pliki.has(plik);

describe('bash w testach na Windowsie', () => {
  it('przed launcherem WSL stawia katalogi Git for Windows', () => {
    const path = `${GIT}\\cmd;${WSL}`;
    expect(pathZBashemZGita(path, GIT, istnieje)).toBe(`${GIT}\\mingw64\\bin;${GIT}\\usr\\bin;${path}`);
  });

  it.each([`${GIT}\\usr\\bin;${WSL}`, `${GIT.toLowerCase()}\\bin\\;${WSL}`])(
    'nie rusza PATH, gdy pierwszy bash jest już z gita: %s',
    (path) => {
      const bezRoznicyWielkosci = (plik: string) =>
        [...pliki].some((p) => p.toLowerCase() === plik.toLowerCase());
      expect(pathZBashemZGita(path, GIT, bezRoznicyWielkosci)).toBe(path);
    },
  );

  it('nie rusza PATH, gdy git nie ma basha', () => {
    expect(pathZBashemZGita(WSL, 'C:\\MinGit', istnieje)).toBe(WSL);
  });

  // Prawdziwa ścieżka: na Windowsie z PowerShella bez tests/setup.ts byłby tu Linux (WSL).
  it.runIf(process.platform === 'win32')('spawnSync("bash") uruchamia Git Basha', () => {
    const r = spawnSync('bash', ['-c', 'uname -s'], { encoding: 'utf8' });
    expect(r.stdout, r.stderr).toMatch(/^(MINGW|MSYS)/);
  });
});
