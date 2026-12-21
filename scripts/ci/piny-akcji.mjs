#!/usr/bin/env node
// Kontrola „Piny akcji” (job `piny-akcji` w .github/workflows/ci.yml). Każda
// zewnętrzna akcja w workflowach jest przypięta do pełnego SHA z komentarzem
// tagu (`uses: owner/repo@<40 hex> # v7.0.1`). GitHub rozwiązuje `owner/repo@SHA`
// także dla commitu, który istnieje tylko w forku („impostor commit”), więc sam
// SHA niczego nie dowodzi. Kontrola sprawdza przez API (`compare/<tag>...<sha>`),
// że przypięty SHA jest commitem tagu z komentarza w repo akcji: dla pełnej
// wersji (v7.0.1) dokładnie tym commitem (`identical`), dla ruchomego tagu (v4)
// także jego przodkiem (`behind`), bo taki tag przesuwa się na nowsze wydania.
// Commit spoza historii tagu, nowszy albo starszy niż pełna wersja, nieznany
// tag, pin bez komentarza i nierozpoznana linia `uses:` zatrzymują PR.
// Skanuje workflowy i lokalne akcje złożone (.github/actions/**/action.yml).
//
//   GITHUB_TOKEN=… node scripts/ci/piny-akcji.mjs
//
// Kod wyjścia: 0 wszystkie piny zgodne, 1 pin niezgodny albo błąd API.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KATALOG_REPO = fileURLToPath(new URL('../../', import.meta.url));
// Każde wystąpienie klucza `uses:` (lista, mapa, forma {uses: …}) musi dać się rozpoznać:
// nierozpoznana linia to błąd, nie pominięcie (bez furtki fail-open).
const KLUCZ_USES = /(?:^\s*-?\s*|[{,]\s*)uses\s*:\s*/;
const WARTOSC = /^(?:"([^"]*)"|'([^']*)'|([^\s,}#'"]+))/;
const KOMENTARZ = /#\s*(\S+)/;
const SHA = /^[0-9a-f]{40}$/;
const TAG = /^v?\d+(?:\.\d+){0,2}(?:[-.][\w.]+)?$/;
// Pełna wersja (X.Y.Z): SHA ma być dokładnie commitem tagu. Ruchomy tag (v4, v4.6): także przodek.
const TAG_DOKLADNY = /^v?\d+\.\d+\.\d+/;
const widoczne = (t) => String(t).replace(/[\u0000-\u001f\u007f]/g, '?');

/** Pliki z akcjami: workflowy i lokalne akcje złożone, ścieżki względem repo. */
export function plikiDoSprawdzenia(katalog = KATALOG_REPO) {
  const wynik = [];
  const workflowy = join(katalog, '.github/workflows');
  if (existsSync(workflowy)) for (const n of readdirSync(workflowy)) if (/\.ya?ml$/.test(n)) wynik.push(`.github/workflows/${n}`);
  const akcje = join(katalog, '.github/actions');
  const przejdz = (wzgledna) => {
    for (const w of readdirSync(join(katalog, wzgledna), { withFileTypes: true })) {
      const sciezka = `${wzgledna}/${w.name}`;
      if (w.isDirectory()) przejdz(sciezka);
      else if (/^action\.ya?ml$/.test(w.name)) wynik.push(sciezka);
    }
  };
  if (existsSync(akcje)) przejdz('.github/actions');
  return wynik.sort();
}

/**
 * Piny z treści plików: [{ repo, sha, tag, plik }] bez powtórzeń trójki
 * (repo, sha, tag). Błędy formatu dopisuje do `bledy`.
 * @param {{ plik: string, tresc: string }[]} pliki
 * @param {string[]} [bledy]
 */
export function zbierzPiny(pliki, bledy = []) {
  const wynik = new Map();
  for (const { plik, tresc } of pliki) {
    tresc.split('\n').forEach((linia, i) => {
      const klucz = KLUCZ_USES.exec(linia);
      if (!klucz) return;
      const gdzie = `${plik}:${i + 1}`;
      const reszta = linia.slice(klucz.index + klucz[0].length);
      const w = WARTOSC.exec(reszta);
      const cel = w ? (w[1] ?? w[2] ?? w[3]) : '';
      if (!cel || cel.includes('${{')) return void bledy.push(`${gdzie}: nierozpoznana linia uses (${widoczne(linia.trim()).slice(0, 120)})`);
      if (cel.startsWith('./') || cel.startsWith('docker://')) return;
      const [sciezka, ref] = cel.split('@');
      const repo = sciezka.split('/').slice(0, 2).join('/');
      if (!ref || !SHA.test(ref)) return void bledy.push(`${gdzie}: akcja ${widoczne(cel)} nie jest przypięta do SHA`);
      const tag = KOMENTARZ.exec(reszta.slice(w[0].length))?.[1];
      if (!tag || !TAG.test(tag)) return void bledy.push(`${gdzie}: pin ${widoczne(repo)}@${ref.slice(0, 12)} bez komentarza z tagiem (# vX.Y.Z)`);
      const id = `${repo}@${ref}@${tag}`;
      if (!wynik.has(id)) wynik.set(id, { repo, sha: ref, tag, plik: gdzie });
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
  if (stan === 'identical') return null;
  if (stan === 'behind' && !TAG_DOKLADNY.test(pin.tag)) return null;
  if (stan === 'behind') return `${pin.plik}: ${pin.repo}@${pin.sha.slice(0, 12)} to nie commit tagu ${pin.tag}, tylko starszy commit z jego historii; komentarz musi podawać wersję przypiętego commitu`;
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
  const pliki = plikiDoSprawdzenia().map((plik) => ({ plik, tresc: readFileSync(join(KATALOG_REPO, plik), 'utf8') }));
  const bledy = [];
  const piny = zbierzPiny(pliki, bledy);
  bledy.push(...(await sprawdzPiny(piny, klient(token))));
  if (bledy.length > 0) {
    console.log(`Piny akcji: ${bledy.length} niezgodnych:\n- ${bledy.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Piny akcji: ${piny.length} różnych pinów w ${pliki.length} plikach, każdy SHA zgodny z tagiem z komentarza w repo akcji.`);
  for (const p of piny) console.log(`- ${p.repo}@${p.sha} # ${p.tag}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Piny akcji: błąd: ${blad.message}`);
    process.exitCode = 1;
  });
}
