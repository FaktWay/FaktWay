#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════
# Start sesji agenta (etap 0, C3): czy wolno brać nowe zadanie
# ────────────────────────────────────────────────────────────────
#   bash scripts/start-sesji.sh            # zwykła sesja
#   bash scripts/start-sesji.sh --naprawa  # sesja naprawy czerwonego środowiska prób
#
# Czerwone środowisko prób zostawia plik `STOP` w katalogu głównym repo na
# `origin/main` (pierwsza linia: powód, dalej link do przebiegu i data). Dopóki
# tam jest, nowe zadania stoją; pracuje tylko sesja naprawy (flaga `--naprawa`
# albo gałąź `naprawa/*`), a jej PR po zielonym zestawie usuwa `STOP`.
# Liczy się świeży `origin/main`, nie kopia lokalna, więc najpierw `git fetch`;
# gdy się nie uda, skrypt odmawia (fail-closed).
#
# Kody wyjścia:
#   0  można pracować (brak STOP albo sesja naprawy)
#   2  nie da się sprawdzić (brak gita, nieudane pobranie, zły argument): traktuj jak stop
#   3  STOP: środowisko prób czerwone, nowe zadania stoją
#
# Runbook: docs/runbooks/stop-srodowiska-prob.md
# D2 rozbuduje ten skrypt o pełny start sesji (docs/budowa/zadania.json);
# kolejne sprawdzenia dopisuj jako osobne funkcje wołane w `main`.
set -uo pipefail

RUNBOOK='docs/runbooks/stop-srodowiska-prob.md'
ZDALNE='origin'
GALAZ='main'
PLIK_STOP='STOP'

KATALOG="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAPRAWA=0

uzycie() {
  echo "Użycie: bash scripts/start-sesji.sh [--naprawa]"
  echo "  --naprawa  sesja naprawy czerwonego środowiska prób (pracuje mimo STOP)"
}

blad() {
  echo "Start sesji: $1" >&2
  echo "Nowego zadania nie zaczynaj, dopóki to sprawdzenie nie przejdzie. Co zrobić: $RUNBOOK" >&2
  exit 2
}

g() { git -C "$KATALOG" "$@"; }

czytaj_argumenty() {
  local arg
  for arg in "$@"; do
    case "$arg" in
      --naprawa) NAPRAWA=1 ;;
      -h|--pomoc|--help) uzycie; exit 0 ;;
      *) uzycie >&2; blad "nieznany argument: $arg" ;;
    esac
  done
}

# Sesja naprawy: flaga albo gałąź `naprawa/<temat>`.
sesja_naprawy() {
  [ "$NAPRAWA" = 1 ] && return 0
  local galaz
  galaz="$(g symbolic-ref --short -q HEAD 2>/dev/null || true)"
  case "$galaz" in naprawa/?*) return 0 ;; esac
  return 1
}

pobierz_main() {
  g rev-parse --git-dir >/dev/null 2>&1 || blad "$KATALOG nie jest repozytorium gita."
  if ! GIT_TERMINAL_PROMPT=0 g fetch --quiet "$ZDALNE" "+refs/heads/$GALAZ:refs/remotes/$ZDALNE/$GALAZ" 2>/dev/null; then
    blad "Nie udało się pobrać $ZDALNE/$GALAZ (sieć albo dostęp do GitHuba). Bez świeżego $GALAZ nie wiadomo, czy środowisko prób jest zielone. Sprawdź połączenie i uruchom skrypt jeszcze raz."
  fi
}

sprawdz_stop() {
  local ref="$ZDALNE/$GALAZ:$PLIK_STOP" tresc powod
  if ! g cat-file -e "$ref" 2>/dev/null; then
    echo "Start sesji: na $ZDALNE/$GALAZ nie ma pliku STOP, środowisko prób nie zgłasza czerwonego. Można brać nowe zadanie."
    return 0
  fi
  tresc="$(g show "$ref" 2>/dev/null | head -n 20)"
  powod="$(printf '%s\n' "$tresc" | head -n 1)"
  [ -n "${powod//[[:space:]]/}" ] || powod='powód nie podany (pusty plik STOP)'

  echo "Środowisko prób jest czerwone: $powod"
  if [ "$(printf '%s\n' "$tresc" | wc -l)" -gt 1 ]; then
    printf '%s\n' "$tresc" | tail -n +2 | sed 's/^/  /'
  fi

  if sesja_naprawy; then
    echo "Sesja naprawy: pracujesz mimo STOP. Napraw przyczynę na gałęzi naprawa/<temat>; ten sam PR usuwa plik STOP, gdy pełny zestaw na środowisku prób jest zielony. Szczegóły: $RUNBOOK"
    return 0
  fi
  echo "Nowe zadania stoją; dozwolona tylko naprawa (bash scripts/start-sesji.sh --naprawa albo gałąź naprawa/<temat>)."
  echo "Plik STOP znika z $ZDALNE/$GALAZ dopiero z PR naprawy po zielonym zestawie. Co zrobić: $RUNBOOK"
  exit 3
}

main() {
  czytaj_argumenty "$@"
  pobierz_main
  sprawdz_stop
}

main "$@"
