/**
 * Windows: `bash` w testach to bash z Git for Windows, także gdy Vitest rusza
 * z PowerShella, cmd albo IDE. Tam pierwszy `bash` z PATH to launcher WSL
 * (`WindowsApps\bash.exe`): inny system plików, ścieżka `C:\…\skrypt.sh` bez
 * ukośników i kod 127. W Git Bashu (hak przed pushem), na Linuksie i macOS nic
 * się nie zmienia.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

/**
 * PATH, w którym pierwszy `bash.exe` pochodzi z instalacji gita `katalogGita`.
 * Dokłada też `usr\bin` z coreutils, bo bash uruchomiony spoza Git Basha sam
 * go nie dodaje. Gdy pierwszy `bash.exe` już jest z tego gita albo git nie ma
 * basha (np. MinGit), oddaje PATH bez zmian.
 */
export function pathZBashemZGita(
  path: string,
  katalogGita: string,
  istnieje: (plik: string) => boolean = existsSync,
): string {
  const usrBin = win32.join(katalogGita, 'usr', 'bin');
  if (!istnieje(win32.join(usrBin, 'bash.exe'))) return path;

  const pierwszy = path.split(';').find((k) => k !== '' && istnieje(win32.join(k, 'bash.exe')));
  const wGicie = `${win32.normalize(katalogGita).toLowerCase()}\\`;
  if (pierwszy && win32.normalize(pierwszy).toLowerCase().startsWith(wGicie)) return path;

  return [win32.join(katalogGita, 'mingw64', 'bin'), usrBin, path].join(';');
}

export function ustawBashZGita(): void {
  if (process.platform !== 'win32') return;
  let execPath: string;
  try {
    execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  } catch {
    console.warn('Testy ze skryptami bash wymagają Git for Windows, a `git` nie ma w PATH.');
    return;
  }
  // `<git>/mingw64/libexec/git-core` → `<git>`.
  process.env.PATH = pathZBashemZGita(process.env.PATH ?? '', win32.resolve(execPath, '..', '..', '..'));
}
