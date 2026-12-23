#!/usr/bin/env bash
# Pełny vitest na jednym komputerze, w trzech częściach naraz (tak jak w CI):
#
#   bash scripts/dev/pelny-vitest.sh
#
# Czeka w pasie `testy` kolejki (`po-kolei.sh`), wypisuje sumę plików i testów oraz czerwone
# testy z nazwą. Kod 1, gdy choć jedna część jest czerwona albo nie dała wyniku.
# Dzienniki części zostają w `.tmp/` tylko po porażce.
set -uo pipefail

CZESCI=3

if [ "${1:-}" != --w-kolejce ]; then
  tutaj="$(cd "$(dirname "$0")" && pwd)" || exit 2
  exec bash "$tutaj/po-kolei.sh" --pas testy bash "$tutaj/pelny-vitest.sh" --w-kolejce
fi

katalog="$(git rev-parse --show-toplevel)" || exit 2
cd "$katalog" || exit 2
mkdir -p .tmp && wyniki="$(mktemp -d .tmp/pelny-vitest.XXXXXX)" || exit 2

od=$SECONDS
procesy=()
# Sygnał na ten skrypt zatrzymuje części z potomkami, zanim zwolni się pas.
# shellcheck disable=SC2329
zatrzymaj() {
  trap '' TERM INT HUP
  ps -axo pid=,ppid= | awk -v k=$$ '{ r[$1] = $2 } END { t[k]; do { n = 0; for (p in r) if (!(p in t) && (r[p] in t)) { t[p]; print p; n = 1 } } while (n) }' | xargs kill -TERM 2>/dev/null
  wait
  exit 143
}
trap zatrzymaj TERM INT HUP
for nr in $(seq 1 "$CZESCI"); do
  pnpm exec vitest run --shard="$nr/$CZESCI" --reporter=default --reporter=json --outputFile.json="$PWD/$wyniki/$nr.json" >"$wyniki/$nr.log" 2>&1 &
  procesy+=("$!")
done
kody=()
for proces in "${procesy[@]}"; do
  wait "$proces"
  kody+=("$?")
done

node - "$wyniki" "${kody[@]}" <<'JS'
const { readFileSync } = require('node:fs');
const { relative } = require('node:path');
const [wyniki, ...kody] = process.argv.slice(2);
const suma = { pliki: 0, plikiCzerwone: 0, testy: 0, zielone: 0, czerwone: 0 };
const czerwone = [];
const klopoty = [];
let niepelna = false;
kody.forEach((kod, i) => {
  const dziennik = `${wyniki}/${i + 1}.log`;
  let pliki;
  try {
    pliki = JSON.parse(readFileSync(`${wyniki}/${i + 1}.json`, 'utf8')).testResults;
    if (!pliki.length) throw new Error('zero plików');
  } catch {
    niepelna = true;
    klopoty.push(`Część ${i + 1} nie dała wyniku (kod ${kod}): ${dziennik}`);
    return;
  }
  if (kod !== '0') klopoty.push(`Część ${i + 1} skończyła kodem ${kod}: ${dziennik}`);
  for (const plik of pliki) {
    const nazwa = relative(process.cwd(), plik.name);
    const zle = plik.assertionResults.filter((t) => t.status === 'failed');
    suma.pliki += 1;
    suma.testy += plik.assertionResults.length;
    suma.zielone += plik.assertionResults.filter((t) => t.status === 'passed').length;
    suma.czerwone += zle.length;
    if (plik.status === 'failed' || zle.length) suma.plikiCzerwone += 1;
    for (const t of zle) czerwone.push(`${nazwa}: ${t.fullName}`);
    if (plik.status === 'failed' && !zle.length) czerwone.push(`${nazwa}: plik się nie wczytał: ${(plik.message || 'powód w dzienniku').split('\n')[0]}`);
  }
});
if (czerwone.length) console.log(`Czerwone:\n${czerwone.map((c) => `  ${c}`).join('\n')}`);
for (const k of klopoty) console.log(k);
console.log(`Pliki: ${suma.pliki}, czerwone: ${suma.plikiCzerwone}`);
console.log(`Testy: ${suma.testy}, zielone: ${suma.zielone}, czerwone: ${suma.czerwone}, pominięte: ${suma.testy - suma.zielone - suma.czerwone}`);
if (niepelna) console.log('Suma jest niepełna.');
// Nie `process.exit()`: ucina wyjście do potoku, więc przy wielu czerwonych ginęłaby suma.
process.exitCode = czerwone.length || klopoty.length ? 1 : 0;
JS
kod=$?
echo "Czas: $(((SECONDS - od) / 60)) min $(((SECONDS - od) % 60)) s"
[ "$kod" != 0 ] || rm -rf "$wyniki"
exit "$kod"
