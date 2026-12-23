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
# Na macOS przed startem polecenia pilnuje miejsca na dysku: gdy jest go mało, usuwa
# `.next/cache` własnej kopii roboczej (build go odtworzy), a gdy to nie wystarcza, odmawia.
# Cudzych kopii nie rusza.
#
# Kod wyjścia: taki jak polecenia; 2 to złe użycie albo brak repo lub narzędzia; 3 to brak miejsca.
set -uo pipefail

SPRZATAJ_PONIZEJ_GB=12
ODMOW_PONIZEJ_GB=6

[ $# -gt 0 ] || { echo "Użycie: bash scripts/dev/po-kolei.sh <polecenie> [argumenty]" >&2; exit 2; }
# Wywołanie w środku zajęcia nie czeka samo na siebie. Zmienna to PID trzymającego skryptu:
# usługa, która go przeżyła i ją odziedziczyła, staje w kolejce jak każdy.
if [[ "${PO_KOLEI:-}" =~ ^[0-9]+$ ]] && ps -o args= -p "$PO_KOLEI" 2>/dev/null | grep -q 'po-kolei\.sh'; then exec "$@"; fi

katalog="$(git rev-parse --path-format=absolute --git-common-dir)" || exit 2
blokada="$katalog/ciezkie-polecenie.lock"
if command -v lockf >/dev/null 2>&1; then
  # Forma z deskryptorem, bez polecenia: `man lockf` na macOS 26, sprawdzona testem na Macu.
  # Czekający śpi i próbuje co sekundę: `lockf -s 9` (także z `-t 60`) nie śpi, tylko kręci
  # się w kółko i zabiera cały rdzeń temu, kto ma blokadę (macOS 26.6, zmierzone 23.12.2026).
  sprobuj=(lockf -s -t 0 9)
  zaczekaj=(sleep 1)
  zajeta=75
elif command -v flock >/dev/null 2>&1; then
  # `flock 9` śpi w jądrze. Próba po nim tylko potwierdza blokadę, którą już mamy.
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
wynik=$?
if [ "$wynik" = "$zajeta" ]; then
  # W pliku blokady jest ostatni właściciel, tylko do tego komunikatu.
  echo "Czekam na swoją kolej. Teraz działa: $(head -n 1 "$blokada" | cut -c1-300)" >&2
fi
while [ "$wynik" = "$zajeta" ]; do
  # W tle i z `wait`, żeby sygnał przerwał czekanie od razu.
  "${zaczekaj[@]}" &
  trap 'kill $! 2>/dev/null; exit 143' TERM INT HUP
  wait $! || exit 2
  odmowa="$("${sprobuj[@]}" 2>&1)"
  wynik=$?
done
if [ "$wynik" != 0 ]; then
  echo "Nie da się założyć blokady: $odmowa" >&2
  exit 2
fi
printf '%s, od %s: %s\n' "$PWD" "$(date +%H:%M)" "$*" >"$blokada"

# Wolne miejsce w kB; pusto, gdy nie da się odczytać albo to nie macOS.
wolne_kb() {
  [ "$(uname 2>/dev/null)" = Darwin ] || return 0
  df -Pk . 2>/dev/null | awk 'NR == 2 && $4 ~ /^[0-9]+$/ { print $4 }'
}
# 5505024 kB to „5,2 GB”, w dół, żeby 5,99 nie wyszło jako 6.
gb() { echo "$(($1 / 1048576)),$(($1 % 1048576 * 10 / 1048576)) GB"; }

wolne="$(wolne_kb)"
if [ -n "$wolne" ] && [ "$wolne" -lt $((SPRZATAJ_PONIZEJ_GB * 1048576)) ]; then
  kopia="$(git rev-parse --show-toplevel 2>/dev/null)"
  # Dowiązanie mogłoby prowadzić do cudzej kopii.
  if [ -n "$kopia" ] && [ ! -L "$kopia/.next" ] && [ ! -L "$kopia/.next/cache" ] && [ -d "$kopia/.next/cache" ]; then
    if rm -rf "$kopia/.next/cache"; then
      echo "Na dysku było tylko $(gb "$wolne"), więc usunąłem $kopia/.next/cache (build go odtworzy)." >&2
    fi
    wolne="$(wolne_kb)"
  fi
  if [ -n "$wolne" ] && [ "$wolne" -lt $((ODMOW_PONIZEJ_GB * 1048576)) ]; then
    # Liczenie folderów trwa: kolejka idzie dalej bez tego skryptu.
    exec 9>&-
    echo "Nie zaczynam: na dysku jest $(gb "$wolne"), a potrzeba co najmniej $ODMOW_PONIZEJ_GB GB. Miejsce zajmują foldery .next w kopiach roboczych, największe:" >&2
    git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r inna; do
      if [ -d "$inna/.next" ]; then du -sk "$inna/.next" 2>/dev/null; fi
    done | sort -rn | head -n 5 | while IFS=$'\t' read -r kb folder; do
      echo "  $(gb "$kb")  $(basename "$(dirname "$folder")")" >&2
    done
    exit 3
  fi
fi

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
