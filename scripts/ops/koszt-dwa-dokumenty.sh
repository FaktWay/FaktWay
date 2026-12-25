#!/usr/bin/env bash
# Z-077: zapisuje za klienta odpowiedź „dwa różne dokumenty” o dwóch podobnych kosztach (ZAPIS na produkcji,
# tylko odpowiedź i ślad w audycie; kosztów nie zmienia). Dla firmy bez modułu księgowości, po zgłoszeniu w Pomocy.
# Runbook: docs/runbooks/koszt-dwa-razy.md.
#
#   ./scripts/ops/koszt-dwa-dokumenty.sh --firma <uuid> --osoba <uuid> --zgloszenie <numer> <koszt 1> <koszt 2>
set -euo pipefail

USAGE="Użycie: ./scripts/ops/koszt-dwa-dokumenty.sh --firma <uuid> --osoba <uuid> --zgloszenie <numer> <koszt 1> <koszt 2>"
if [ $# -ne 8 ] || [ "$1" != --firma ] || [ "$3" != --osoba ] || [ "$5" != --zgloszenie ]; then echo "$USAGE" >&2; exit 1; fi
# Tylko znaki UUID i numer zgłoszenia z Pomocy trafiają dalej do powłoki zdalnej.
[[ "$6" =~ ^[A-Za-z0-9-]{1,64}$ ]] || { echo "Numer zgłoszenia to same litery, cyfry i kreski. $USAGE" >&2; exit 1; }
for id in "$2" "$4" "$7" "$8"; do
  [[ "$id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "„$id” to nie UUID małymi literami. $USAGE" >&2; exit 1; }
done

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
MAIN_ROOT=$(cd "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
ENV_FILE=""
for kandydat in "${FAKTFLOW_INFRA_ENV:-}" "$ROOT/.agents/infra.env" "$MAIN_ROOT/.agents/infra.env"; do
  if [ -n "$kandydat" ] && [ -f "$kandydat" ]; then ENV_FILE=$kandydat; break; fi
done
[ -n "$ENV_FILE" ] || { echo "Nie znalazłem .agents/infra.env (plik jest poza gitem, patrz AGENTS.md, sekcja Infrastruktura)." >&2; exit 1; }
# shellcheck source=/dev/null
source "$ENV_FILE"
for v in K DB PGC; do [ -n "${!v:-}" ] || { echo "Brak zmiennej $v w $ENV_FILE." >&2; exit 1; }; done

wynik=$(tr -d '\r' < "$ROOT/scripts/ops/koszt-dwa-dokumenty.sql" | ssh -i "$K" -o ConnectTimeout=15 -o BatchMode=yes "root@$DB" \
  "docker exec -i $PGC psql -U postgres -d postgres -X -q -At -v firma=$2 -v osoba=$4 -v a=$7 -v b=$8 -v zgloszenie=$6")
echo "$wynik"
# Odmowa niczego nie zapisała, więc kod wyjścia inny niż 0.
[[ "$wynik" != ODMOWA* ]] || exit 2
