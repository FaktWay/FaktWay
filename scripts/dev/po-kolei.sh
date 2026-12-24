#!/usr/bin/env bash
# Ciężkie polecenia z wielu sesji na jednym komputerze po kolei:
#
#   bash scripts/dev/po-kolei.sh pnpm build
#   bash scripts/dev/po-kolei.sh bash -c 'polecenie 1 && polecenie 2'   # jedno zajęcie
#   bash scripts/dev/po-kolei.sh --pas baza <polecenie>    # lokalna baza, testy RLS, E2E
#   bash scripts/dev/po-kolei.sh --pas build pnpm build
#   bash scripts/dev/po-kolei.sh --pas testy <polecenie>   # najwyżej dwa naraz
#
# Dwa buildy naraz nie mieszczą się w 16 GB pamięci, a lokalna baza i serwer E2E są
# jedne dla wszystkich worktree. Pasy nie przeszkadzają sobie nawzajem. Bez `--pas`
# polecenie jest samo: zbiera po kolei wszystkie pasy, a zebranych już nie oddaje, więc inni
# czekają także na nie. Dlatego podawaj pas; lokalny E2E (baza, port i serwer) idzie w `baza`.
# Blokady leżą we wspólnym katalogu gita. Trzyma je jądro
# (`lockf` na macOS, `flock` na Linuksie), więc znikają razem ze skryptem, także zabitym.
# Usługi zostawione w tle (Colima, kontenery) ich nie dziedziczą.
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

opis() {
  cat <<'KONIEC'
Użycie: bash scripts/dev/po-kolei.sh --pas baza|build|testy <polecenie> [argumenty]

Puszcza ciężkie polecenie, gdy zwolni się jego pas. Różne pasy sobie nie przeszkadzają.

  baza    lokalna baza, testy RLS, test w przeglądarce
  build   pnpm build, budowanie aplikacji w Xcode
  testy   testy i git push (najwyżej dwa naraz)

Przykłady:
  bash scripts/dev/po-kolei.sh --pas baza pnpm test:e2e <plik>
  bash scripts/dev/po-kolei.sh --pas build pnpm build
  bash scripts/dev/po-kolei.sh --pas testy git push
  bash scripts/dev/po-kolei.sh --pas baza bash -c '<postaw bazę> && <testy>'

Bez --pas polecenie zbiera wszystkie pasy i wstrzymuje innych: podawaj pas.
KONIEC
}
zle_uzycie() { { echo "$1"; opis; } >&2; exit 2; }
pas=wszystkie
if [ "${1:-}" = --pas ]; then
  case "${2:-}" in
    baza | build | testy) pas="$2" ;;
    *) zle_uzycie "Zła nazwa pasa: --pas ${2:-}" ;;
  esac
  shift 2
fi
# Opcja przed poleceniem nie może wejść do kolejki: 24.12.2026 zrobiło to samo `--help`
# i zebrało wszystkie pasy. Opcje po nazwie polecenia należą do niego.
case "${1:-}" in
  --help | -h) opis; exit 0 ;;
  '') zle_uzycie "Brak polecenia." ;;
  -*) zle_uzycie "Nieznana opcja: $1" ;;
esac

# Wywołanie w środku zajęcia nie czeka samo na siebie. Zmienna to PID trzymającego skryptu:
# usługa, która go przeżyła i ją odziedziczyła, staje w kolejce jak każdy.
if [[ "${PO_KOLEI:-}" =~ ^[0-9]+$ ]] && ps -o args= -p "$PO_KOLEI" 2>/dev/null | grep -q 'po-kolei\.sh'; then
  # Stara wersja skryptu nie podaje pasa: była sama wobec wszystkiego.
  mam="${PO_KOLEI_PAS:-wszystkie}"
  if [ "$mam" = wszystkie ] || [ "$mam" = "$pas" ]; then exec "$@"; fi
  # Dobieranie pasa w środku groziłoby zakleszczeniem, a bez niego ktoś podmieniłby np. bazę.
  echo "To polecenie działa już w kolejce (pas $mam) i nie może w środku wziąć innego ($pas). Zajmij kolejkę raz, bez --pas, na całość." >&2
  exit 2
fi

katalog="$(git rev-parse --path-format=absolute --git-common-dir)" || exit 2
if command -v lockf >/dev/null 2>&1; then
  # Forma z deskryptorem, bez polecenia: `man lockf` na macOS 26, sprawdzona testem na Macu.
  # Czekający śpi i próbuje co sekundę: `lockf -s 9` (także z `-t 60`) nie śpi, tylko kręci
  # się w kółko i zabiera cały rdzeń temu, kto ma blokadę (macOS 26.6, zmierzone 23.12.2026).
  sprobuj=(lockf -s -t 0)
  zajeta=75
elif command -v flock >/dev/null 2>&1; then
  sprobuj=(flock -n)
  zajeta=1
else
  echo "Brak lockf i flock: nie da się pilnować kolejki." >&2
  exit 2
fi

# Blokady trzyma ten skrypt przez deskryptory 6-9. Polecenie ich nie dostaje. Plik pasa
# `baza` to jedyna blokada wersji sprzed pasów, więc kopie robocze z nią też nie wejdą
# nikomu w bazę. Pasów build i testy tamta wersja nie widzi, dopóki kopia nie wciągnie `main`.
plik() {
  case "$1" in
    6) echo "$katalog/ciezkie-polecenie.lock" ;;
    7) echo "$katalog/ciezkie-build.lock" ;;
    8) echo "$katalog/ciezkie-testy-1.lock" ;;
    9) echo "$katalog/ciezkie-testy-2.lock" ;;
  esac
}
exec 6>>"$(plik 6)" 7>>"$(plik 7)" 8>>"$(plik 8)" 9>>"$(plik 9)" || exit 2
# Nie `$!`: przed pierwszym czekaniem nie jest ustawione, a `set -u` zamieniłby sygnał w błąd.
czekanie=""
trap '[ -z "$czekanie" ] || kill "$czekanie" 2>/dev/null; exit 143' TERM INT HUP

# zajmij <pas> <deskryptor>...: czeka, aż zwolni się pierwszy z podanych.
zajmij() {
  local nazwa="$1" fd odmowa wynik powiedziane=0
  shift
  while :; do
    for fd in "$@"; do
      odmowa="$("${sprobuj[@]}" "$fd" 2>&1)"
      wynik=$?
      if [ "$wynik" = 0 ]; then
        printf '%s, od %s: %s\n' "$PWD" "$(date +%H:%M)" "$polecenie" >"$(plik "$fd")"
        return
      fi
      if [ "$wynik" != "$zajeta" ]; then
        echo "Nie da się założyć blokady: $odmowa" >&2
        exit 2
      fi
    done
    if [ "$powiedziane" = 0 ]; then
      # W pliku blokady jest ostatni właściciel, tylko do tego komunikatu.
      echo "Czekam na swoją kolej (pas $nazwa). Zajmuje go: $(for fd in "$@"; do head -n 1 "$(plik "$fd")" | cut -c1-300; done)" >&2
      powiedziane=1
    fi
    # W tle i z `wait`, żeby sygnał przerwał czekanie od razu.
    sleep 1 &
    czekanie=$!
    wait "$czekanie" || exit 2
    czekanie=""
  done
}
polecenie="$*"
case "$pas" in
  baza) zajmij baza 6 ;;
  build) zajmij build 7 ;;
  testy) zajmij testy 8 9 ;;
  # Zawsze w tej samej kolejności, a pojedynczy pas nie dobiera następnych: nikt się nie zakleszczy.
  wszystkie) zajmij baza 6; zajmij build 7; zajmij testy 8; zajmij testy 9 ;;
esac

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
  # `.next/cache` należy do buildu: z innego pasa sprzątamy tylko, gdy żaden nie trwa (próba bez
  # czekania; pas buildu puszczamy zaraz po sprzątaniu). Dowiązanie mogłoby prowadzić do cudzej kopii.
  if { [ "$pas" = build ] || [ "$pas" = wszystkie ] || "${sprobuj[@]}" 7 2>/dev/null; } && [ -n "$kopia" ] && [ ! -L "$kopia/.next" ] && [ ! -L "$kopia/.next/cache" ] && [ -d "$kopia/.next/cache" ]; then
    if rm -rf "$kopia/.next/cache"; then
      echo "Na dysku było tylko $(gb "$wolne"), więc usunąłem $kopia/.next/cache (build go odtworzy)." >&2
    fi
    wolne="$(wolne_kb)"
  fi
  case "$pas" in baza | testy) exec 7>&- ;; esac
  if [ -n "$wolne" ] && [ "$wolne" -lt $((ODMOW_PONIZEJ_GB * 1048576)) ]; then
    # Liczenie folderów trwa: kolejka idzie dalej bez tego skryptu.
    exec 6>&- 7>&- 8>&- 9>&-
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
export PO_KOLEI=$$ PO_KOLEI_PAS="$pas"
"$@" 6>&- 7>&- 8>&- 9>&- <&0 &
praca=$!
trap zatrzymaj TERM INT HUP
while kill -0 "$praca" 2>/dev/null; do
  [ "$stop" = 1 ] || lista="$(potomkowie "$praca")"
  sleep 1 6>&- 7>&- 8>&- 9>&- & wait $!
done
wait "$praca"
kod=$?
[ "$stop" = 1 ] || exit "$kod"
# Po sygnale blokada zostaje, dopóki potomkowie sprzątają (najwyżej minutę).
for _ in $(seq 1 120); do
  # shellcheck disable=SC2086
  ps -o pid= -p "$(echo $lista | tr ' ' ',')" >/dev/null 2>&1 || break
  sleep 0.5 6>&- 7>&- 8>&- 9>&-
done
exit 143
