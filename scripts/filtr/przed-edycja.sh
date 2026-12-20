#!/usr/bin/env bash
# Hook PreToolUse Claude Code (Edit, Write, MultiEdit, NotebookEdit, Bash):
# ścieżki maszynerii i wiedzy tylko z gałęzi ustawienia/* i wzorce/*
# (etap 0, D3). Logika w sciezki-chronione.mjs.
root="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null)}"
[ -f "$root/scripts/filtr/sciezki-chronione.mjs" ] || exit 0
exec node "$root/scripts/filtr/sciezki-chronione.mjs"
