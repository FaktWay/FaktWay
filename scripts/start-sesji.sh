#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════
# Start sesji agenta (etap 0, C3 i D2): czy wolno brać nowe zadanie i które
# ────────────────────────────────────────────────────────────────
#   bash scripts/start-sesji.sh            # zwykła sesja
#   bash scripts/start-sesji.sh --naprawa  # sesja naprawy po czerwonym nocnym pełnym zestawie E2E
#
# Czerwony nocny pełny zestaw E2E (GitHub Actions, PR z gałęzi `stop/e2e-noc-…`)
# zostawia plik `STOP` w katalogu głównym repo na
# `origin/main` (pierwsza linia: powód, dalej link do przebiegu i data). Dopóki
# tam jest, nowe zadania stoją; pracuje tylko sesja naprawy (flaga `--naprawa`
# albo gałąź `naprawa/*`), a jej PR po zielonym zestawie usuwa `STOP`.
# Liczy się świeży `origin/main`, nie kopia lokalna, więc najpierw `git fetch`;
# gdy się nie uda, skrypt odmawia (fail-closed).
#
# Gdy STOP nie ma (i to nie sesja naprawy), skrypt pokazuje następne zadanie
# z `origin/main:docs/budowa/zadania.json` (walidator `scripts/ci/zadania.mjs`)
# i mówi, czy na `origin/main` jest już `docs/budowa/postep/<id>.md`. Brak
# pliku planu albo pusta lista: kod 0 i prośba do planisty (gałąź planista/*).
#
# Kody wyjścia:
#   0  można pracować (brak STOP albo sesja naprawy)
#   2  nie da się sprawdzić (brak gita, nieudane pobranie, zły argument,
#      niepoprawny plan zadań na origin/main, brak node): traktuj jak stop
#   3  STOP: nocny pełny zestaw czerwony, nowe zadania stoją
#   Każdy kod inny niż 0 to stop. `--pomoc` (kod 0) tylko wypisuje użycie i niczego nie sprawdza.
#
# Runbook: docs/runbooks/stop-srodowiska-prob.md (plan zadań: docs/budowa/README.md)
# Kolejne sprawdzenia dopisuj jako osobne funkcje wołane w `main`.
set -uo pipefail

RUNBOOK='docs/runbooks/stop-srodowiska-prob.md'
ZDALNE='origin'
GALAZ='main'
PLIK_STOP='STOP'
PLIK_PLANU='docs/budowa/zadania.json'
REF="refs/remotes/$ZDALNE/$GALAZ"

KATALOG="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAPRAWA=0

uzycie() {
  echo "Użycie: bash scripts/start-sesji.sh [--naprawa]"
  echo "  --naprawa  sesja naprawy czerwonego nocnego zestawu (pracuje mimo STOP)"
  echo "  --pomoc    tylko ten opis; niczego nie sprawdza"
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

# Tekst z repo albo z gita na ekran: bez znaków sterujących (ESC, BEL, CR), linie najwyżej 300 znaków.
czysc() { LC_ALL=C tr -d '\000-\010\013-\037\177' | cut -c1-300; }
# Pierwsze 3 niepuste linie komunikatu gita (tam jest „fatal: …”), oczyszczone.
skrot() { printf '%s\n' "$1" | grep -v '^[[:space:]]*$' | head -n 3 | czysc; }

pobierz_main() {
  local wynik
  g rev-parse --git-dir >/dev/null 2>&1 || blad "$KATALOG nie jest repozytorium gita."
  # SSH bez pytania o hasło i bez wiszenia na martwym połączeniu (chyba że sesja ustawiła własne).
  if ! wynik="$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=15}" \
      g fetch --quiet "$ZDALNE" "+refs/heads/$GALAZ:$REF" 2>&1)"; then
    blad "Nie udało się pobrać $ZDALNE/$GALAZ (sieć albo dostęp do GitHuba). Bez świeżego $GALAZ nie wiadomo, czy na nim leży plik STOP. Sprawdź połączenie i uruchom skrypt jeszcze raz.
Git: $(skrot "$wynik")"
  fi
}

sprawdz_stop() {
  local commit wpis tresc powod
  # Pełna nazwa i SHA: znacznik albo gałąź lokalna `origin/main` nie przesłoni zdalnej.
  commit="$(g rev-parse --verify -q "$REF^{commit}")" || blad "po pobraniu nie ma $REF."
  # Błąd odczytu to nie „brak STOP”: odmowa (kod 2), nie zielone światło.
  wpis="$(g ls-tree --full-tree "$commit" -- "$PLIK_STOP" 2>&1)" \
    || blad "nie da się odczytać drzewa $ZDALNE/$GALAZ: $(skrot "$wpis")"
  if [ -z "$wpis" ]; then
    echo "Start sesji: na $ZDALNE/$GALAZ nie ma pliku STOP (nocny pełny zestaw nie zgłasza czerwonego). Można brać nowe zadanie."
    return 0
  fi
  tresc="$(g cat-file -p "$commit:$PLIK_STOP" 2>/dev/null | head -n 20 | czysc)"
  powod="$(printf '%s\n' "$tresc" | head -n 1)"
  [ -n "${powod//[[:space:]]/}" ] || powod='powód nie podany (pusty albo nieczytelny plik STOP)'

  echo "Nocny pełny zestaw E2E jest czerwony (plik STOP): $powod"
  if [ "$(printf '%s\n' "$tresc" | wc -l)" -gt 1 ]; then
    printf '%s\n' "$tresc" | tail -n +2 | sed 's/^/  /'
  fi

  if sesja_naprawy; then
    echo "Sesja naprawy: pracujesz mimo STOP. Napraw przyczynę na gałęzi naprawa/<temat>; ten sam PR usuwa plik STOP, gdy pełny zestaw jest zielony. Szczegóły: $RUNBOOK"
    return 0
  fi
  echo "Nowe zadania stoją; dozwolona tylko naprawa (bash scripts/start-sesji.sh --naprawa albo gałąź naprawa/<temat>)."
  echo "Plik STOP znika z $ZDALNE/$GALAZ dopiero z PR naprawy po zielonym zestawie. Co zrobić: $RUNBOOK"
  exit 3
}

# Następne zadanie z planu na świeżym origin/main. Plan to dane: walidator z tej
# kopii czyta go ze stdin (JSON.parse), niczego z planu nie wykonuje.
pokaz_zadanie() {
  local commit wpis tresc wynik rodzaj id postep bledy_planu powod
  commit="$(g rev-parse --verify -q "$REF^{commit}")" || blad "po pobraniu nie ma $REF."
  wpis="$(g ls-tree --full-tree "$commit" -- "$PLIK_PLANU" 2>&1)" \
    || blad "nie da się odczytać drzewa $ZDALNE/$GALAZ: $(skrot "$wpis")"
  if [ -z "$wpis" ]; then
    echo "Brak zadań w planie: poproś planistę (gałąź planista/*)"
    return 0
  fi
  command -v node >/dev/null 2>&1 || blad "brak node: bez niego nie da się sprawdzić planu $PLIK_PLANU."
  [ -f "$KATALOG/scripts/ci/zadania.mjs" ] || blad "w tej kopii nie ma scripts/ci/zadania.mjs; zacznij od świeżego $ZDALNE/$GALAZ."
  tresc="$(g cat-file -p "$commit:$PLIK_PLANU" 2>&1)" || blad "nie da się odczytać $PLIK_PLANU: $(skrot "$tresc")"
  # Stderr osobno: ostrzeżenie node na stderr nie psuje pierwszej linii wyniku.
  bledy_planu="$(mktemp)" || blad "nie da się utworzyć pliku tymczasowego."
  if ! wynik="$(printf '%s\n' "$tresc" | node "$KATALOG/scripts/ci/zadania.mjs" --nastepne 2>"$bledy_planu")"; then
    powod="$(head -n 20 "$bledy_planu" | czysc)"
    rm -f "$bledy_planu"
    blad "plan $PLIK_PLANU na $ZDALNE/$GALAZ jest niepoprawny, więc nie wiadomo, które zadanie wziąć. Poprawia go planista (gałąź planista/*).
$powod"
  fi
  rm -f "$bledy_planu"
  rodzaj="$(printf '%s\n' "$wynik" | head -n 1)"
  case "$rodzaj" in
    pusty)
      echo "Brak zadań w planie: poproś planistę (gałąź planista/*)" ;;
    brak)
      echo "W planie nie ma zadania do wzięcia (zrobione, w toku, wstrzymane albo czekają na zależności): poproś planistę (gałąź planista/*)." ;;
    'zadanie Z-'[0-9][0-9][0-9]*)
      id="${rodzaj#zadanie }"
      case "$id" in *[!Z0-9-]*) blad "walidator podał dziwne id zadania." ;; esac
      echo "Następne zadanie z $PLIK_PLANU:"
      printf '%s\n' "$wynik" | tail -n +2 | head -n 40 | czysc | sed 's/^/  /'
      postep="docs/budowa/postep/$id.md"
      wpis="$(g ls-tree --full-tree "$commit" -- "$postep" 2>&1)" \
        || blad "nie da się odczytać drzewa $ZDALNE/$GALAZ: $(skrot "$wpis")"
      if [ -n "$wpis" ]; then
        echo "Na $ZDALNE/$GALAZ jest już $postep: przeczytaj go i kontynuuj od miejsca, w którym skończyła poprzednia sesja."
      else
        echo "Postępu jeszcze nie ma: budowniczy zakłada $postep na gałęzi budowa/$id-<temat>."
      fi ;;
    *)
      blad "walidator planu zwrócił nieoczekiwany wynik." ;;
  esac
}

main() {
  czytaj_argumenty "$@"
  pobierz_main
  sprawdz_stop
  sesja_naprawy || pokaz_zadanie
}

main "$@"
