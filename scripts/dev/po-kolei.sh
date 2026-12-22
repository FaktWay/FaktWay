#!/usr/bin/env bash
# Ciężkie polecenia z wielu sesji na jednym komputerze po kolei:
#
#   bash scripts/dev/po-kolei.sh pnpm build
#   bash scripts/dev/po-kolei.sh bash -c 'polecenie 1 && polecenie 2'   # jedno zajęcie
#
# Dwa buildy naraz nie mieszczą się w 16 GB pamięci, a lokalna baza i serwer E2E są
# jedne dla wszystkich worktree. Blokada leży we wspólnym katalogu gita. Trzyma ją jądro
# (`lockf` na macOS, `flock` na Linuksie), więc znika razem ze skryptem, także zabitym.
# Usługi zostawione w tle (Colima, kontenery) blokady nie dziedziczą.
# Zatrzymany skrypt (TERM, INT, HUP) zatrzymuje też polecenie. SIGKILL na sam skrypt,
# bez jego grupy procesów, zostawia polecenie bez blokady: tego nie da się obsłużyć.
#
# Kod wyjścia: taki jak polecenia; 2 to złe użycie albo brak repo lub narzędzia.
set -uo pipefail

[ $# -gt 0 ] || { echo "Użycie: bash scripts/dev/po-kolei.sh <polecenie> [argumenty]" >&2; exit 2; }
# Wywołanie w środku zajęcia nie czeka samo na siebie. Zmienna to PID trzymającego skryptu:
# usługa, która go przeżyła i ją odziedziczyła, staje w kolejce jak każdy.
if [[ "${PO_KOLEI:-}" =~ ^[0-9]+$ ]] && ps -o args= -p "$PO_KOLEI" 2>/dev/null | grep -q 'po-kolei\.sh'; then exec "$@"; fi

katalog="$(git rev-parse --path-format=absolute --git-common-dir)" || exit 2
blokada="$katalog/ciezkie-polecenie.lock"
if command -v lockf >/dev/null 2>&1; then
  # Forma z deskryptorem, bez polecenia: `man lockf` na macOS 26, sprawdzona testem na Macu.
  sprobuj=(lockf -s -t 0 9)
  zaczekaj=(lockf -s 9)
  zajeta=75
elif command -v flock >/dev/null 2>&1; then
  sprobuj=(flock -n 9)
  zaczekaj=(flock 9)
  zajeta=1
else
  echo "Brak lockf i flock: nie da się pilnować kolejki." >&2
  exit 2
fi

# Blokadę trzyma ten skrypt przez deskryptor 9. Polecenie go nie dostaje.
exec 9>>"$blokada" || exit 2
odmowa="$("${sprobuj[@]}" 2>&1)"
case $? in
  0) ;;
  "$zajeta")
    # W pliku blokady jest ostatni właściciel, tylko do tego komunikatu.
    echo "Czekam na swoją kolej. Teraz działa: $(head -n 1 "$blokada" | cut -c1-300)" >&2
    "${zaczekaj[@]}" &
    trap 'kill $! 2>/dev/null; exit 143' TERM INT HUP
    wait $! || exit 2 ;;
  *)
    echo "Nie da się założyć blokady: $odmowa" >&2
    exit 2 ;;
esac
printf '%s, od %s: %s\n' "$PWD" "$(date +%H:%M)" "$*" >"$blokada"

# Wszyscy potomkowie procesu $1, jednym odczytem listy procesów.
potomkowie() {
  ps -axo pid=,ppid= | awk -v k="$1" '{ r[$1] = $2 } END { t[k]; do { n = 0; for (p in r) if (!(p in t) && (r[p] in t)) { t[p]; print p; n = 1 } } while (n) }'
}
# Zatrzymanie skryptu (limit czasu, Ctrl+C) zatrzymuje polecenie razem z potomkami.
stop=0
# shellcheck disable=SC2086,SC2329
zatrzymaj() { stop=1; lista="$lista $(potomkowie "$praca")"; kill -TERM "$praca" $lista 2>/dev/null; }
lista=""
export PO_KOLEI=$$
"$@" 9>&- <&0 &
praca=$!
trap zatrzymaj TERM INT HUP
while kill -0 "$praca" 2>/dev/null; do
  [ "$stop" = 1 ] || lista="$(potomkowie "$praca")"
  sleep 1 9>&- & wait $!
done
wait "$praca"
kod=$?
[ "$stop" = 1 ] || exit "$kod"
# Po sygnale blokada zostaje, dopóki potomkowie sprzątają (najwyżej minutę).
for _ in $(seq 1 120); do
  # shellcheck disable=SC2086
  ps -o pid= -p "$(echo $lista | tr ' ' ',')" >/dev/null 2>&1 || break
  sleep 0.5 9>&-
done
exit 143
