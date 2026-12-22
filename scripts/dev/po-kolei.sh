#!/usr/bin/env bash
# Ciężkie polecenia z wielu sesji na jednym komputerze po kolei:
#
#   bash scripts/dev/po-kolei.sh pnpm build
#   bash scripts/dev/po-kolei.sh bash -c 'polecenie 1 && polecenie 2'   # jedno zajęcie
#
# Dwa buildy naraz nie mieszczą się w 16 GB pamięci, a lokalna baza i serwer E2E są
# jedne dla wszystkich worktree. Blokada leży we wspólnym katalogu gita. Trzyma ją jądro
# (`lockf` na macOS, `flock` na Linuksie), więc znika razem z procesem, także zabitym.
# Usługi zostawione w tle (Colima, kontenery) blokady nie dziedziczą.
# Zatrzymany skrypt zatrzymuje też polecenie.
#
# Kod wyjścia: taki jak polecenia; 2 to złe użycie albo brak repo lub narzędzia.
set -uo pipefail

[ $# -gt 0 ] || { echo "Użycie: bash scripts/dev/po-kolei.sh <polecenie> [argumenty]" >&2; exit 2; }
# Wywołanie w środku zajęcia nie czeka samo na siebie.
[ "${PO_KOLEI:-}" != 1 ] || exec "$@"

katalog="$(git rev-parse --path-format=absolute --git-common-dir)" || exit 2
blokada="$katalog/ciezkie-polecenie.lock"
if command -v lockf >/dev/null 2>&1; then
  sprawdz=(lockf -k -s -t 0 "$blokada")
  zajmij=(lockf -k "$blokada")
elif command -v flock >/dev/null 2>&1; then
  sprawdz=(flock -n "$blokada")
  zajmij=(flock -o "$blokada")
else
  echo "Brak lockf i flock: nie da się pilnować kolejki." >&2
  exit 2
fi

# W pliku blokady jest ostatni właściciel, tylko do tego komunikatu.
"${sprawdz[@]}" true || echo "Czekam na swoją kolej. Teraz działa: $(head -n 1 "$blokada" 2>/dev/null | cut -c1-300)" >&2

export PO_KOLEI=1
# Opis zapisuje dopiero ten, kto dostał blokadę.
# shellcheck disable=SC2016
"${zajmij[@]}" bash -c 'printf "%s, od %s: %s\n" "$PWD" "$(date +%H:%M)" "${*:2}" >"$1"; shift; exec "$@"' _ "$blokada" "$@" <&0 &
straznik=$!

# Zatrzymanie skryptu (limit czasu, Ctrl+C) idzie do polecenia i jego potomków. Strażnik blokady
# zostaje, dopóki polecenie nie skończy; gdy dopiero czeka w kolejce, kończy sam.
# shellcheck disable=SC2329
potomkowie() { local p; for p in $(pgrep -P "$1"); do potomkowie "$p"; echo "$p"; done; }
# shellcheck disable=SC2329
zatrzymaj() {
  local lista
  lista="$(potomkowie "$straznik")"
  # shellcheck disable=SC2086
  kill -TERM ${lista:-$straznik} 2>/dev/null
}
trap zatrzymaj TERM INT HUP
wait "$straznik"
kod=$?
# Sygnał przerywa `wait`: czekamy dalej na prawdziwy koniec.
while kill -0 "$straznik" 2>/dev/null; do wait "$straznik"; kod=$?; done
exit "$kod"
