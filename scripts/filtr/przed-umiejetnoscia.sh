#!/usr/bin/env bash
# Hook PreToolUse Claude Code (Skill, CronCreate, ScheduleWakeup): umiejętności
# uruchamiane tylko w sesji otwartej ich poleceniem. Logika i lista
# w umiejetnosci-na-polecenie.mjs. Awaria hooka (brak node albo skryptu, błąd,
# zły JSON) = odmowa, gdy wejście wymienia pilnowaną umiejętność (także w ścieżce
# katalogu, bo bez node nie da się odczytać pól); inne wywołania przechodzą.
# Przekroczony czas blokuje `onFailure` w .claude/settings.json (Claude Code 2.1.295+).
# Tylko polecenia wbudowane basha przed `node` (działa też bez PATH).
root="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)}"
skrypt="$root/scripts/filtr/umiejetnosci-na-polecenie.mjs"
IFS= read -r -d '' wejscie || true
kod=1
[ -f "$skrypt" ] && { printf '%s' "$wejscie" | node "$skrypt"; kod=$?; }
if [ "$kod" -eq 0 ] || [ "$kod" -eq 2 ]; then exit "$kod"; fi
shopt -s nocasematch
case "$wejscie" in
  *nastepne-zadanie*|*wzorce*) ;;
  *) exit 0 ;;
esac
printf '%s\n' "[FILTR] Umiejętność zablokowana: hook umiejętności nie zadziałał (kod $kod: brak node albo $skrypt, błąd w skrypcie, wejście nie-JSON). Naprawia go sesja ustawiacza na gałęzi ustawienia/*; do tego czasu polecenie wpisuje człowiek. Runbook: docs/runbooks/filtr.md." >&2
exit 2
