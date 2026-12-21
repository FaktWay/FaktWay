#!/usr/bin/env bash
# Hook PreToolUse Claude Code: ścieżki maszynerii i wiedzy tylko z gałęzi
# ustawienia/* i wzorce/* (etap 0, D3). Logika w sciezki-chronione.mjs.
#   przed-edycja.sh          Edit, Write, MultiEdit, NotebookEdit: awaria hooka
#                            (brak node albo skryptu, błąd, zły JSON) = odmowa;
#   przed-edycja.sh --bash   Bash: awaria hooka = zgoda, żeby dało się naprawić
#                            zepsuty hook poleceniem.
# Tylko polecenia wbudowane basha przed `node` (działa też bez PATH).
root="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)}"
skrypt="$root/scripts/filtr/sciezki-chronione.mjs"
IFS= read -r -d '' wejscie || true
kod=1
[ -f "$skrypt" ] && { printf '%s' "$wejscie" | node "$skrypt"; kod=$?; }
if [ "$kod" -eq 0 ] || [ "$kod" -eq 2 ]; then exit "$kod"; fi
[ "${1:-}" = "--bash" ] && exit 0
printf '%s\n' "[FILTR] Edycja zablokowana: hook ścieżek chronionych nie zadziałał (kod $kod: brak node albo $skrypt, błąd w skrypcie albo w straz.mjs, wejście nie-JSON). Napraw go w sesji ustawiacza na gałęzi ustawienia/* poleceniem Bash (Bash ten hook przepuszcza przy awarii). Runbook: docs/runbooks/filtr.md, „Ścieżki maszynerii i wiedzy w sesji”." >&2
exit 2
