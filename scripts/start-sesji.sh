#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════
# Start sesji agenta (etap 0, C3 i D2): czy wolno brać nowe zadanie i które
# ────────────────────────────────────────────────────────────────
#   bash scripts/start-sesji.sh            # zwykła sesja: podgląd, niczego nie zajmuje
#   bash scripts/start-sesji.sh --zajmij   # budowniczy: zajmuje zadanie (/nastepne-zadanie)
#   bash scripts/start-sesji.sh --zajmij --pomin Z-014  # odkłada to zadanie i bierze następne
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
# i mówi, czy na `origin/main` jest już `docs/budowa/postep/<id>.md`. Zadanie
# z otwartym albo scalonym PR z gałęzi `budowa/<id>-*` (gh) pomija, PR
# z czerwoną kontrolą albo konfliktem pokazuje osobno jako pierwszy do naprawy,
# a przy wypchniętej gałęzi zadania bez PR mówi, żeby na niej kontynuować (U13).
#
# Zajmowanie (dwóch budowniczych naraz): `--zajmij` wypycha na origin commit
# `refs/zajete/<id>` ze znacznikiem tej kopii repo. Pierwsze zajęcie nie ma
# rodzica, odnowienie i przejęcie wygasłego jest dzieckiem poprzedniego, więc
# zwykły `git push` przyjmuje tylko jedną z dwóch sesji, a druga wybiera jeszcze
# raz. Znacznik leży w katalogu gita tej kopii (worktree), dlatego ta sama
# sesja po kompakcie i ponownym starcie dostaje swoje zadanie. Zajęcie wygasa
# po 90 minutach bez znaku życia (`WAZNOSC_ZAJECIA_S` w `scripts/ci/zadania.mjs`).
# Jeden budowniczy to jeden worktree. Ręczne zwolnienie: docs/budowa/README.md.
#
# Brak pliku planu albo pusta lista: kod 0 i prośba do planisty (gałąź planista/*).
# START_SESJI_GH: inne polecenie gh (tylko testy).
#
# Kody wyjścia:
#   0  można pracować (brak STOP albo sesja naprawy)
#   2  nie da się sprawdzić (brak gita, nieudane pobranie, zły argument,
#      niepoprawny plan zadań na origin/main, brak node, brak listy PR z gh):
#      traktuj jak stop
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
ZAJMIJ=0
POMIN=''  # odłożone zadania, w postaci do podpowiedzi: „ --pomin Z-NNN”
OPCJE_WYBORU=()  # dla zadania.mjs: --zajmij, --pomin Z-NNN
PROBY_ZAJECIA=10

uzycie() {
  echo "Użycie: bash scripts/start-sesji.sh [--naprawa] [--zajmij [--pomin Z-NNN]…]"
  echo "  --zajmij   budowniczy: zajmuje następne zadanie, żeby druga sesja go nie dostała"
  echo "  --pomin    z --zajmij: odkłada to zadanie i zajmuje następne"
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
  while [ $# -gt 0 ]; do
    arg="$1"
    shift
    case "$arg" in
      --naprawa) NAPRAWA=1 ;;
      --zajmij) ZAJMIJ=1; OPCJE_WYBORU+=(--zajmij) ;;
      --pomin)
        [[ "${1:-}" =~ ^Z-[0-9]{3,}$ ]] || { uzycie >&2; blad "--pomin potrzebuje id zadania, np. Z-014."; }
        POMIN+=" --pomin $1"
        OPCJE_WYBORU+=(--pomin "$1")
        shift ;;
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

# Git po sieci: SSH bez pytania o hasło i bez wiszenia na martwym połączeniu (chyba że sesja
# ustawiła własne). Dwie sesje w worktree jednego repo dzielą katalog gita i potrafią zderzyć
# się na blokadzie pliku: tylko wtedy druga próba.
g_siec() {
  local i kod wynik
  for i in 1 2 3 4 5; do
    wynik="$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=15}" g "$@" 2>&1)"
    kod=$?
    [ "$kod" -ne 0 ] && [ "$i" -lt 5 ] && grep -qE "\.lock|cannot lock ref|unable to update local ref" <<<"$wynik" || break
    sleep 0.$((RANDOM % 9 + 1))
  done
  printf '%s\n' "$wynik"
  return "$kod"
}

pobierz_main() {
  local wynik
  g rev-parse --git-dir >/dev/null 2>&1 || blad "$KATALOG nie jest repozytorium gita."
  if ! wynik="$(g_siec fetch --quiet "$ZDALNE" "+refs/heads/$GALAZ:$REF")"; then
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
  local commit wpis tresc wynik rodzaj id postep powod tymczasowy galaz_zadania do_zajecia trzyma proba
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
  TYMCZASOWY="$(mktemp -d)" || blad "nie da się utworzyć katalogu tymczasowego."
  tymczasowy="$TYMCZASOWY"
  # Sprzątanie także po `blad` (exit). Jedyna pułapka EXIT w skrypcie; zmienna
  # globalna w apostrofach, więc znaki ścieżki nie łamią polecenia pułapki.
  trap 'rm -rf "$TYMCZASOWY"' EXIT
  zbierz_stan_pr "$tymczasowy" "$commit"
  # Wybór i zajęcie w pętli: gdy inna sesja była szybsza, stan zajęć czytamy od nowa.
  for proba in $(seq 1 "$PROBY_ZAJECIA"); do
    zbierz_zajecia "$tymczasowy" "$commit"
    # Stderr osobno: ostrzeżenie node na stderr nie psuje pierwszej linii wyniku.
    if ! wynik="$(printf '%s\n' "$tresc" | node "$KATALOG/scripts/ci/zadania.mjs" --nastepne \
        --otwarte "$tymczasowy/otwarte.json" --scalone "$tymczasowy/scalone.json" --galezie "$tymczasowy/galezie.txt" \
        --scalone-git "$tymczasowy/scalone-git.txt" --postep "$tymczasowy/postep.txt" \
        --zajecia "$tymczasowy/zajecia.txt" --zywe-galezie "$tymczasowy/zywe-galezie.txt" --kopia "$(znacznik_kopii)" \
        ${OPCJE_WYBORU[@]+"${OPCJE_WYBORU[@]}"} \
        2>"$tymczasowy/bledy")"; then
      powod="$(head -n 20 "$tymczasowy/bledy" | czysc)"
      blad "plan $PLIK_PLANU na $ZDALNE/$GALAZ albo stan PR zadań jest niepoprawny, więc nie wiadomo, które zadanie wziąć. Zły plan poprawia planista (gałąź planista/*).
$powod"
    fi
    do_zajecia="$(printf '%s\n' "$wynik" | sed -n 3p)"
    trzyma="${do_zajecia%% *}"
    do_zajecia="${do_zajecia#* }"
    [ "$ZAJMIJ" = 1 ] && [ "$do_zajecia" != - ] || break
    zajmij "$tymczasowy" "$do_zajecia" && break
    [ "$proba" -lt "$PROBY_ZAJECIA" ] || blad "$PROBY_ZAJECIA razy z rzędu inna sesja zajęła zadanie szybciej. Uruchom skrypt jeszcze raz."
  done
  rodzaj="$(printf '%s\n' "$wynik" | sed -n 1p)"
  galaz_zadania="$(printf '%s\n' "$wynik" | sed -n 2p)"
  galaz_zadania="${galaz_zadania#galaz }"
  if [ "$ZAJMIJ" = 1 ] && [ "$do_zajecia" != - ]; then
    echo "Zajęte dla tej sesji: $do_zajecia. Inna sesja go nie dostanie, dopóki pracujesz: zajęcie odnawia każdy świeży commit wypchnięty na gałąź zadania i ponowny start, a wygasa po 90 minutach ciszy."
  fi
  # Tekst walidatora (sekcja do naprawy, PR w toku, następne zadanie), oczyszczony.
  printf '%s\n' "$wynik" | tail -n +4 | head -n 40 | czysc
  case "$rodzaj" in
    pusty)
      echo "Brak zadań w planie: poproś planistę (gałąź planista/*)" ;;
    brak)
      echo "W planie nie ma zadania do wzięcia (zrobione, w toku, zajęte, z PR, wstrzymane albo czekają na zależności): poproś planistę (gałąź planista/*)." ;;
    'naprawa Z-'[0-9]*|'dopilnuj Z-'[0-9]*)
      case "$galaz_zadania" in
        "budowa/${rodzaj#* }"*[!A-Za-z0-9._/-]*) blad "walidator podał dziwną nazwę gałęzi zadania." ;;
        "budowa/${rodzaj#* }"*) echo "Pracuj na gałęzi tego PR ($(jak_przejsc "$galaz_zadania"))." ;;
        *) blad "walidator podał gałąź innego zadania." ;;
      esac
      case "$rodzaj" in naprawa*)
        echo "Gdy czerwona jest tylko kontrola, która czeka na zgodę właściciela (zgoda:*): bash scripts/start-sesji.sh --zajmij$POMIN --pomin ${rodzaj#* }" ;;
      esac ;;
    'zadanie Z-'[0-9][0-9][0-9]*)
      id="${rodzaj#zadanie }"
      case "$id" in *[!Z0-9-]*) blad "walidator podał dziwne id zadania." ;; esac
      postep="docs/budowa/postep/$id.md"
      wpis="$(g ls-tree --full-tree "$commit" -- "$postep" 2>&1)" \
        || blad "nie da się odczytać drzewa $ZDALNE/$GALAZ: $(skrot "$wpis")"
      if [ -n "$wpis" ]; then
        echo "Na $ZDALNE/$GALAZ jest już $postep: przeczytaj go i kontynuuj od miejsca, w którym skończyła poprzednia sesja."
      else
        echo "Postępu jeszcze nie ma: budowniczy zakłada $postep na gałęzi budowa/$id-<temat>."
      fi
      case "$galaz_zadania" in
        -|'') ;;
        "budowa/$id"*[!A-Za-z0-9._/-]*) blad "walidator podał dziwną nazwę gałęzi zadania." ;;
        "budowa/$id"*)
          echo "Na $ZDALNE jest już gałąź $galaz_zadania bez otwartego PR: pracuj na niej ($(jak_przejsc "$galaz_zadania")), bez drugiej gałęzi." ;;
        *) blad "walidator podał gałąź innego zadania." ;;
      esac
      # `do_zajecia` to zadanie tej sesji; przy własnym PR jest inne niż następne z planu.
      if [ "$ZAJMIJ" = 0 ] && [ "$trzyma $do_zajecia" = "moje $id" ]; then
        echo "Zadanie $id trzyma ta sesja (ta kopia repo)."
      elif [ "$ZAJMIJ" = 0 ] && [ "$trzyma $do_zajecia" = "wygaslo $id" ]; then
        echo "Zajęcie $id tej sesji wygasło, ale nikt zadania nie przejął. Odnów je przed dalszą pracą: bash scripts/start-sesji.sh --zajmij"
      elif [ "$ZAJMIJ" = 0 ]; then
        echo "To podgląd, zadanie nie jest zajęte. Budowniczy zajmuje je przed pracą: bash scripts/start-sesji.sh --zajmij"
      fi ;;
    *)
      blad "walidator planu zwrócił nieoczekiwany wynik." ;;
  esac
}

# Polecenie przejścia na gałąź zadania. Gałąź otwarta w innym worktree (sesja, która padła)
# nie da się przełączyć drugi raz: wtedy praca na odłączonym HEAD.
jak_przejsc() {
  local tu inne
  tu="$(g rev-parse --show-toplevel)"
  inne="$(g worktree list --porcelain | awk -v b="branch refs/heads/$1" -v tu="worktree $tu" '/^worktree /{w=$0} $0==b && w!=tu{print; exit}')"
  if [ -z "$inne" ]; then
    echo "git switch $1"
  else
    echo "gałąź jest otwarta w innym worktree, więc: git fetch $ZDALNE $1 && git switch --detach FETCH_HEAD, a wypychasz przez git push $ZDALNE HEAD:refs/heads/$1"
  fi
}

# U13: PR i gałęzie budowniczego. Status w planie zmienia tylko planista, więc
# bez tego zadanie z otwartym PR wyszłoby jako następne drugi raz. Fail-closed:
# bez listy PR nie wiadomo, czy zadanie nie jest już w toku.
zbierz_stan_pr() {
  local katalog="$1" commit="$2" gh_bin wynik
  gh_bin="${START_SESJI_GH:-gh}"
  if ! wynik="$(g_siec ls-remote --heads "$ZDALNE" 'refs/heads/budowa/*')"; then
    blad "nie da się odczytać gałęzi budowa/* z $ZDALNE: $(skrot "$wynik")"
  fi
  printf '%s\n' "$wynik" | sed -n 's#^[0-9a-f]*[[:space:]]*refs/heads/##p' >"$katalog/galezie.txt"
  command -v "$gh_bin" >/dev/null 2>&1 || blad "brak gh: bez listy PR nie wiadomo, które zadanie ma już PR. Zainstaluj i zaloguj gh (gh auth login)."
  # gh w katalogu tej kopii: repo z jej origin, nie z katalogu, z którego ktoś uruchomił skrypt.
  # Scalenia z historii main: pełne, bez okna gh (tematy „Merge pull request #N from …/budowa/…”).
  wynik="$(g log --format=%s "$commit" 2>&1)" || blad "nie da się odczytać historii $ZDALNE/$GALAZ: $(skrot "$wynik")"
  printf '%s\n' "$wynik" | grep '^Merge pull request #[0-9]* from [^/ ]*/budowa/' >"$katalog/scalone-git.txt" || true
  # Postęp zadań na main: dowód, że scalony PR zależności naprawdę tam jest (nie w innej gałęzi, nie cofnięty).
  wynik="$(g ls-tree --full-tree --name-only "$commit" -- docs/budowa/postep/ 2>&1)" \
    || blad "nie da się odczytać postępu zadań z $ZDALNE/$GALAZ: $(skrot "$wynik")"
  printf '%s\n' "$wynik" >"$katalog/postep.txt"
  # isCrossRepository: PR z forka z gałęzią budowa/* nie blokuje zadania i nie trafia do naprawy.
  if ! (cd "$KATALOG" && "$gh_bin" pr list --state open --limit 300 --json number,headRefName,isCrossRepository,mergeable,statusCheckRollup \
      >"$katalog/otwarte.json" 2>"$katalog/gh-bledy"); then
    blad "nie da się pobrać otwartych PR (gh pr list): $(skrot "$(cat "$katalog/gh-bledy")")"
  fi
  # Scalone: lekkie pola, szerokie okno (scalony PR, którego planista długo nie oznaczył).
  if ! (cd "$KATALOG" && "$gh_bin" pr list --state merged --limit 1000 --json number,headRefName,isCrossRepository \
      >"$katalog/scalone.json" 2>"$katalog/gh-bledy"); then
    blad "nie da się pobrać scalonych PR (gh pr list): $(skrot "$(cat "$katalog/gh-bledy")")"
  fi
}

# Losowy znacznik tej kopii repo. Leży w jej katalogu gita (osobnym dla każdego
# worktree), więc zostaje po kompakcie i ponownym starcie sesji. Zakłada go tylko `--zajmij`.
znacznik_kopii() {
  local plik
  plik="$(g rev-parse --absolute-git-dir)/faktway-kopia"
  if [ "$ZAJMIJ" = 1 ] && [ ! -s "$plik" ]; then
    LC_ALL=C od -An -N16 -tx1 /dev/urandom | tr -d ' \n' 2>/dev/null >"$plik"
  fi
  cat "$plik" 2>/dev/null || true
}

# Zajęcia i ostatnie commity gałęzi zadań z origin. Obiekty pobieramy bez zapisywania refów
# (`--refmap=`, bez FETCH_HEAD): sesje w worktree jednego repo nie wchodzą sobie w drogę.
zbierz_zajecia() {
  local katalog="$1" commit="$2" wynik sha ref id linia
  local -a refy
  for _ in 1 2 3; do
    wynik="$(g_siec ls-remote "$ZDALNE" 'refs/zajete/*' 'refs/heads/budowa/*')" \
      || blad "nie da się odczytać zajętych zadań z $ZDALNE: $(skrot "$wynik")"
    printf '%s\n' "$wynik" | grep -E '^[0-9a-f]{40,}[[:space:]]+refs/(zajete/Z-[0-9]{3,}|heads/budowa/.+)$' >"$katalog/refy.txt" || true
    refy=()
    while read -r _ ref; do refy+=("$ref"); done <"$katalog/refy.txt"
    [ ${#refy[@]} -eq 0 ] && break
    wynik="$(g_siec fetch --quiet --no-tags --no-write-fetch-head --refmap= "$ZDALNE" "${refy[@]}")" && break
    wynik="blad:$wynik"  # ref zniknął między odczytem a pobraniem: jeszcze raz od listy
  done
  case "$wynik" in blad:*) blad "nie da się pobrać zajętych zadań z $ZDALNE: $(skrot "${wynik#blad:}")" ;; esac
  : >"$katalog/zajecia.txt"
  : >"$katalog/zywe-galezie.txt"
  while read -r sha ref; do
    case "$ref" in
      refs/zajete/*)
        id="${ref#refs/zajete/}"
        linia="$(g show -s --format='%(trailers:key=Kopia,valueonly,separator=%x2C) %ct' "$sha" 2>/dev/null)" || blad "nie da się odczytać zajęcia $id."
        [[ "$linia" =~ ^[0-9a-f]+\ [0-9]+$ ]] || blad "zajęcie $id na $ZDALNE jest nieczytelne. Zwolnij je: git push $ZDALNE :$ref"
        echo "$id $linia" >>"$katalog/zajecia.txt" ;;
      *)
        # Gałąź bez własnych commitów nie jest znakiem życia.
        g merge-base --is-ancestor "$sha" "$commit" 2>/dev/null && continue
        echo "${ref#refs/heads/} $(g show -s --format=%ct "$sha" 2>/dev/null)" >>"$katalog/zywe-galezie.txt" ;;
    esac
  done <"$katalog/refy.txt"
}

# Zajmuje zadanie na origin. Kod 1: inna sesja była szybsza (wybierz jeszcze raz).
zajmij() {
  local katalog="$1" id="$2" ref="refs/zajete/$2" bylo jest drzewo nowy wynik kopia
  [[ "$id" =~ ^Z-[0-9]{3,}$ ]] || blad "walidator podał dziwne id zadania."
  # Zajęcie bez znacznika byłoby niczyje i nieczytelne dla innych sesji.
  kopia="$(znacznik_kopii)"
  [[ "$kopia" =~ ^[0-9a-f]{32}$ ]] || blad "nie da się zapisać znacznika tej kopii repo (plik faktway-kopia w $(g rev-parse --absolute-git-dir))."
  bylo="$(sed -n "s#^\([0-9a-f]*\)[[:space:]]*$ref\$#\1#p" "$katalog/refy.txt")"
  drzewo="$(g mktree </dev/null)" || blad "nie da się zapisać zajęcia zadania."
  nowy="$(GIT_AUTHOR_NAME=start-sesji GIT_AUTHOR_EMAIL=start-sesji@localhost \
    GIT_COMMITTER_NAME=start-sesji GIT_COMMITTER_EMAIL=start-sesji@localhost \
    g commit-tree "$drzewo" ${bylo:+-p "$bylo"} -m "Zajęte: $id" -m "Kopia: $kopia")" \
    || blad "nie da się zapisać zajęcia zadania."
  wynik="$(g_siec push --quiet "$ZDALNE" "$nowy:$ref")" && return 0
  # Odmowa: wyścig (ref się zmienił) to jeszcze jedna próba, wszystko inne to stop.
  jest="$(g_siec ls-remote "$ZDALNE" "$ref")" || blad "nie da się zająć zadania $id: $(skrot "$jest")"
  jest="$(sed -n "s#^\([0-9a-f]\{40,\}\)[[:space:]]*$ref\$#\1#p" <<<"$jest")"
  [ "$jest" = "$nowy" ] && return 0
  [ "$jest" != "$bylo" ] || blad "nie da się zająć zadania $id: $(skrot "$wynik")"
  return 1
}

main() {
  czytaj_argumenty "$@"
  [ "$ZAJMIJ" = 1 ] || [ -z "$POMIN" ] || blad "--pomin działa tylko z --zajmij."
  if [ "$ZAJMIJ" = 1 ] && sesja_naprawy; then
    blad "sesja naprawy nie bierze zadań z planu: uruchom skrypt bez --zajmij."
  fi
  pobierz_main
  sprawdz_stop
  sesja_naprawy || pokaz_zadanie
}

main "$@"
