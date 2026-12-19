#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════
# FZ-042: koszty ze zdjęcia w walucie obcej bez potwierdzonych złotych, które
# liczą się w KPiR (aplikacja odmawia wtedy KPiR, JPK_V7M i kart kosztów).
# TYLKO ODCZYT. Runbook: docs/runbooks/koszt-waluta-bez-zlotych.md.
#
#   ./scripts/ops/koszt-waluta-bez-zlotych.sh                  liczby dla wszystkich firm
#   ./scripts/ops/koszt-waluta-bez-zlotych.sh --lista-firm     do tego lista firm (id i liczby)
#   ./scripts/ops/koszt-waluta-bez-zlotych.sh --firma <uuid> --szczegoly   koszty jednej firmy
#
# Logika jest w koszt-waluta-bez-zlotych.sql obok; ten plik sprawdza argumenty,
# ładuje .agents/infra.env i uruchamia SQL w kontenerze Postgresa w transakcji
# tylko do odczytu (BEGIN READ ONLY w pliku i default_transaction_read_only).
# ════════════════════════════════════════════════════════════════

set -euo pipefail

USAGE="Użycie: ./scripts/ops/koszt-waluta-bez-zlotych.sh [--lista-firm] [--firma <uuid>] [--szczegoly]"
FIRMA=""
FIRMA_PODANA=0
LISTA=0
SZCZEGOLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --firma)
      [ $# -ge 2 ] || { echo "$USAGE" >&2; exit 1; }
      FIRMA=$2
      FIRMA_PODANA=1
      shift 2
      ;;
    --lista-firm)
      LISTA=1
      shift
      ;;
    --szczegoly)
      SZCZEGOLY=1
      shift
      ;;
    *)
      echo "Nieznana opcja $1." >&2
      echo "$USAGE" >&2
      exit 1
      ;;
  esac
done
# Tylko znaki UUID trafiają dalej do powłoki zdalnej; pusta --firma to nie „wszystkie firmy”.
if [ "$FIRMA_PODANA" = 1 ] && ! [[ "$FIRMA" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
  echo "Podaj id firmy (UUID małymi literami)." >&2
  echo "$USAGE" >&2
  exit 1
fi
if [ "$SZCZEGOLY" = 1 ] && [ -z "$FIRMA" ]; then
  echo "Szczegóły (numery i kwoty) tylko dla jednej firmy: dodaj --firma <uuid>." >&2
  echo "$USAGE" >&2
  exit 1
fi

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
MAIN_ROOT=""
if command -v git >/dev/null 2>&1; then
  # Ścieżka bezwzględna: w worktree Git Bash na Windowsie podaje `C:/…`.
  COMMON_DIR=$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)
  if [ -n "$COMMON_DIR" ]; then
    MAIN_ROOT=$(cd "$COMMON_DIR/.." 2>/dev/null && pwd) || MAIN_ROOT=""
  fi
fi

ENV_FILE=""
for candidate in "${FAKTFLOW_INFRA_ENV:-}" "$ROOT/.agents/infra.env" "${MAIN_ROOT:+$MAIN_ROOT/.agents/infra.env}"; do
  if [ -n "$candidate" ] && [ -f "$candidate" ]; then
    ENV_FILE=$candidate
    break
  fi
done
if [ -z "$ENV_FILE" ]; then
  echo "Nie znalazłem .agents/infra.env (plik jest poza gitem, patrz AGENTS.md, sekcja Infrastruktura)." >&2
  exit 1
fi
# shellcheck source=/dev/null
source "$ENV_FILE"
for v in K DB PGC; do
  if [ -z "${!v:-}" ]; then
    echo "Brak zmiennej $v w $ENV_FILE." >&2
    exit 1
  fi
done

SSH=(ssh -i "$K" -o ConnectTimeout=15 -o BatchMode=yes)

REMOTE="/tmp/koszt-waluta-bez-zlotych-$(date +%s)-$$.sql"
if [ "$SZCZEGOLY" = 1 ]; then ZAKRES='ze szczegółami'; elif [ "$LISTA" = 1 ]; then ZAKRES='liczby i lista firm'; else ZAKRES='same liczby'; fi
echo "Koszty w walucie bez potwierdzonych złotych · $([ -n "$FIRMA" ] && echo "firma $FIRMA" || echo 'wszystkie firmy') · $ZAKRES · tylko odczyt"

# Checkout z Windowsa ma CRLF, a wtedy psql nie rozpozna „\if :szczegoly\r”. Wysyłamy kopię z LF.
SQL_FILE=$(mktemp)
trap 'rm -f "$SQL_FILE"' EXIT
tr -d '\r' < "$ROOT/scripts/ops/koszt-waluta-bez-zlotych.sql" > "$SQL_FILE"

scp -q -i "$K" -o ConnectTimeout=15 -o BatchMode=yes "$SQL_FILE" "root@$DB:$REMOTE"
"${SSH[@]}" "root@$DB" \
  "docker cp $REMOTE $PGC:$REMOTE && \
   docker exec -e 'PGOPTIONS=-c statement_timeout=60s -c default_transaction_read_only=on' $PGC psql -U postgres -d postgres -X -q \
     -v ON_ERROR_STOP=1 -v firma=$FIRMA -v lista=$LISTA -v szczegoly=$SZCZEGOLY \
     -f $REMOTE; \
   rc=\$?; rm -f $REMOTE; docker exec $PGC rm -f $REMOTE; exit \$rc"
