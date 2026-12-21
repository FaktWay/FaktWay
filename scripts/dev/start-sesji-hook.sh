#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════
# Start sesji z hooka SessionStart (etap 0, D2 i C3)
# ────────────────────────────────────────────────────────────────
# Claude Code uruchamia ten skrypt na starcie i przy wznowieniu sesji
# (`.claude/settings.json`), a jego wyjście trafia do kontekstu sesji. Dzięki
# temu każda sesja w repo od razu wie, czy na `origin/main` leży plik `STOP`
# i jakie jest następne zadanie z planu, zanim weźmie się do pracy.
#
# Sprawdzenie robi `scripts/start-sesji.sh` (kody: 0 dalej, 2 nie da się
# sprawdzić, 3 STOP). Hook SessionStart nie zatrzymuje sesji, więc ten skrypt
# zawsze kończy się kodem 0 i mówi wynik tekstem; `/nastepne-zadanie`
# i `/naprawa` i tak uruchamiają `start-sesji.sh` jeszcze raz przed pracą.
#
# START_SESJI_SKRYPT: inna ścieżka skryptu startowego (tylko testy).
# Runbook: docs/runbooks/stop-srodowiska-prob.md
set -uo pipefail

KATALOG="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SKRYPT="${START_SESJI_SKRYPT:-$KATALOG/scripts/start-sesji.sh}"
LINIE=40

# Gałąź bez skryptu startowego (starsza niż etap 0): nic do powiedzenia.
[ -f "$SKRYPT" ] || exit 0

wyjscie="$(bash "$SKRYPT" 2>&1)"
kod=$?
wyjscie="$(printf '%s\n' "$wyjscie" | head -n "$LINIE")"

case "$kod" in
  0)
    echo "Start sesji (bash scripts/start-sesji.sh):"
    ;;
  3)
    echo "Start sesji (bash scripts/start-sesji.sh): STOP na origin/main. Nowego zadania nie bierz; wolno tylko naprawić przyczynę (/naprawa)."
    ;;
  *)
    echo "Start sesji (bash scripts/start-sesji.sh, kod $kod): sprawdzenie się nie udało. Nowego zadania nie bierz, dopóki nie przejdzie."
    ;;
esac
printf '%s\n' "$wyjscie"
exit 0
