#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════
# Kto może wejść na serwery: klucze SSH konta root — TYLKO ODCZYT
# ────────────────────────────────────────────────────────────────
# Etap 0, zadanie A2 (docs/runbooks/odebranie-dostepu.md, krok 3). Jedna
# linia, bez argumentów, z katalogu repo:
#
#   ./scripts/ops/klucze-ssh-serwerow.sh
#
# Dla app-1, ops-1 i db-1 wypisuje odciski kluczy publicznych z
# /root/.ssh/authorized_keys (`ssh-keygen -lf`: długość, odcisk SHA256,
# komentarz, typ) i ostatnie udane logowania SSH z dziennika systemu, z odciskiem
# klucza, którym ktoś wszedł (do porównania z listą kluczy).
# Treść kluczy nie wychodzi z serwera, tylko odciski. Niczego nie zmienia.
#
# Skrypt sam ładuje `.agents/infra.env` (wymagane K, APP, OPS, DB).
set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
MAIN_ROOT=""
COMMON_DIR=$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)
if [ -n "$COMMON_DIR" ]; then
  MAIN_ROOT=$(cd "$COMMON_DIR/.." 2>/dev/null && pwd) || MAIN_ROOT=""
fi

ENV_FILE=""
for candidate in "${FAKTFLOW_INFRA_ENV:-}" "$ROOT/.agents/infra.env" "${MAIN_ROOT:+$MAIN_ROOT/.agents/infra.env}"; do
  if [ -n "$candidate" ] && [ -f "$candidate" ]; then
    ENV_FILE=$candidate
    break
  fi
done
if [ -z "$ENV_FILE" ]; then
  echo "Nie znalazłem .agents/infra.env (plik jest poza gitem)." >&2
  exit 1
fi
# shellcheck source=/dev/null
source "$ENV_FILE"
for v in K APP OPS DB; do
  if [ -z "${!v:-}" ]; then
    echo "Brak zmiennej $v w $ENV_FILE." >&2
    exit 1
  fi
done

kod=0
for para in "app-1:$APP" "ops-1:$OPS" "db-1:$DB"; do
  nazwa=${para%%:*}
  host=${para#*:}
  echo "══ $nazwa"
  if ! ssh -i "$K" -o BatchMode=yes -o ConnectTimeout=10 "root@$host" '
    echo "-- klucze w /root/.ssh/authorized_keys:"
    ssh-keygen -lf /root/.ssh/authorized_keys 2>&1 || echo "(nie da się odczytać)"
    echo "-- ostatnie udane logowania SSH (30 dni):"
    journalctl -u ssh -u sshd --since "30 days ago" --no-pager -o short-iso 2>/dev/null \
      | grep "Accepted publickey" | tail -n 15 | sed -E "s/ port [0-9]+ ssh2:/ ssh2:/"
  '; then
    echo "(brak połączenia z $nazwa)"
    kod=1
  fi
  echo
done

echo "Każdy klucz, którego komentarza albo odcisku nie rozpoznajesz, usuń według"
echo "docs/runbooks/odebranie-dostepu.md, krok 3."
exit $kod
