#!/usr/bin/env node
// Kontrola „Piny akcji” (job `piny-akcji` w .github/workflows/ci.yml). Każda
// zewnętrzna akcja w workflowach jest przypięta do pełnego SHA z komentarzem
// tagu (`uses: owner/repo@<40 hex> # v7.0.1`). GitHub rozwiązuje `owner/repo@SHA`
// także dla commitu, który istnieje tylko w forku („impostor commit”), więc sam
// SHA niczego nie dowodzi. Kontrola sprawdza przez API, że przypięty SHA jest
// tym samym commitem co tag z komentarza w repo akcji albo jego przodkiem
// (`compare/<tag>...<sha>`: `identical` albo `behind`). Przodek, bo tagi główne
// (`v4`) przesuwają się na nowsze wydania. Commit spoza historii tagu,
// nowszy niż tag, nieznany tag albo pin bez komentarza zatrzymuje PR.
//
//   GITHUB_TOKEN=… node scripts/ci/piny-akcji.mjs
//
// Kod wyjścia: 0 wszystkie piny zgodne, 1 pin niezgodny albo błąd API.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KATALOG = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));
const USES = /^\s*-?\s*uses:\s*(\S+?)(?:\s+#\s*(\S+))?\s*$/;
const SHA = /^[0-9a-f]{40}$/;
const TAG = /^v?\d+(?:\.\d+){0,2}(?:[-.][\w.]+)?$/;
const ZGODNE = new Set(['identical', 'behind']);
const widoczne = (t) => String(t).replace(/[\u0000-\u001f\u007f]/g, '?');

/**
 * Piny z treści workflowów: [{ repo, sha, tag, plik }] bez powtórzeń trójki
 * (repo, sha, tag). Błędy formatu dopisuje do `bledy`.
 * @param {{ plik: string, tresc: string }[]} pliki
 * @param {string[]} [bledy]
 */
export function zbierzPiny(pliki, bledy = []) {
  const wynik = new Map();
  for (const { plik, tresc } of pliki) {
    tresc.split('\n').forEach((linia, i) => {
      const m = USES.exec(linia);
      if (!m) return;
      const [, cel, tag] = m;
      if (cel.startsWith('./') || cel.startsWith('docker://')) return;
      const [sciezka, ref] = cel.split('@');
      const repo = sciezka.split('/').slice(0, 2).join('/');
      const gdzie = `${plik}:${i + 1}`;
      if (!ref || !SHA.test(ref)) return void bledy.push(`${gdzie}: akcja ${widoczne(cel)} nie jest przypięta do SHA`);
      if (!tag || !TAG.test(tag)) return void bledy.push(`${gdzie}: pin ${widoczne(repo)}@${ref.slice(0, 12)} bez komentarza z tagiem (# vX.Y.Z)`);
      const klucz = `${repo}@${ref}@${tag}`;
      if (!wynik.has(klucz)) wynik.set(klucz, { repo, sha: ref, tag, plik: gdzie });
    });
  }
  return [...wynik.values()];
}

/**
 * Błąd pinu albo null. `api(sciezka)`: JSON z GitHuba albo null przy 404.
 * @param {{ repo: string, sha: string, tag: string, plik: string }} pin
 * @param {(sciezka: string) => Promise<any>} api
 */
export async function sprawdzPin(pin, api) {
  const odp = await api(`/repos/${pin.repo}/compare/${encodeURIComponent(pin.tag)}...${pin.sha}`);
  if (odp === null) return `${pin.plik}: w ${pin.repo} nie ma tagu ${pin.tag} albo commitu ${pin.sha.slice(0, 12)}`;
  const stan = String(odp?.status ?? '');
  if (ZGODNE.has(stan)) return null;
  return `${pin.plik}: ${pin.repo}@${pin.sha.slice(0, 12)} nie należy do historii tagu ${pin.tag} (stan: ${widoczne(stan)}); przypnij SHA tagu z oficjalnego repo akcji`;
}

/** Wszystkie piny po kolei; lista błędów. */
export async function sprawdzPiny(piny, api) {
  const bledy = [];
  for (const pin of piny) {
    const blad = await sprawdzPin(pin, api);
    if (blad) bledy.push(blad);
  }
  return bledy;
}

function klient(token) {
  return async (sciezka) => {
    const odpowiedz = await fetch(`https://api.github.com${sciezka}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(20_000),
    });
    if (odpowiedz.status === 404) return null;
    if (!odpowiedz.ok) throw new Error(`GitHub API ${odpowiedz.status}: ${sciezka}`);
    return odpowiedz.json();
  };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('brak GITHUB_TOKEN');
  const pliki = readdirSync(KATALOG)
    .filter((n) => /\.ya?ml$/.test(n))
    .sort()
    .map((n) => ({ plik: `.github/workflows/${n}`, tresc: readFileSync(join(KATALOG, n), 'utf8') }));
  const bledy = [];
  const piny = zbierzPiny(pliki, bledy);
  bledy.push(...(await sprawdzPiny(piny, klient(token))));
  if (bledy.length > 0) {
    console.log(`Piny akcji: ${bledy.length} niezgodnych:\n- ${bledy.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Piny akcji: ${piny.length} różnych pinów w ${pliki.length} workflowach, każdy SHA w historii swojego tagu w repo akcji.`);
  for (const p of piny) console.log(`- ${p.repo}@${p.sha} # ${p.tag}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Piny akcji: błąd: ${blad.message}`);
    process.exitCode = 1;
  });
}
