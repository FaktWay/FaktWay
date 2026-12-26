#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════
# Panel biura: stan, włączenie i wyłączenie obu flag globalnych razem
# (`biuroEnabled` i `pytaniaKlientaEnabled`), zadanie Z-160.
# Runbook: docs/runbooks/panel-biura.md. Na produkcji uruchamia go tylko
# właściciel, nigdy agent.
#
#   ./scripts/ops/panel-biura.sh stan
#       obie flagi (kto i kiedy zmienił), killFloAgent, czego brakuje do
#       włączenia i firmy, na które warto spojrzeć; tylko odczyt
#   ./scripts/ops/panel-biura.sh wlacz [--tak]
#       włącza obie flagi w jednej transakcji; bez `--tak` tylko mówi, co by
#       zrobił. Odmawia, gdy w bazie brakuje migracji z repo albo wiersza
#       flagi i gdy włączona jest flaga killFloAgent
#   ./scripts/ops/panel-biura.sh wylacz [--tak]
#       wyłącza obie flagi; nie pyta o warunki, więc działa też w awarii
#   ... --lokalnie
#       lokalna baza (`pnpm db:local`) zamiast produkcji, bez ssh
#       i bez `.agents/infra.env`
#
# Cała logika jest w panel-biura.sql obok. Ten plik sprawdza argumenty,
# ładuje `.agents/infra.env` i podaje SQL do psql w kontenerze Postgresa.
# ════════════════════════════════════════════════════════════════

set -euo pipefail

SKRYPT=./scripts/ops/panel-biura.sh
UZYCIE="Użycie: $SKRYPT stan | wlacz [--tak] | wylacz [--tak]   (lokalna baza: dopisz --lokalnie)
Runbook: docs/runbooks/panel-biura.md"

CMD=${1:-}
case "$CMD" in
  stan | wlacz | wylacz) shift ;;
  *) echo "$UZYCIE" >&2; exit 1 ;;
esac
TAK=0
LOKALNIE=0
for opcja in "$@"; do
  case "$opcja" in
    --tak)
      if [ "$CMD" = stan ]; then echo "stan niczego nie zmienia, więc nie ma opcji --tak." >&2; exit 1; fi
      TAK=1
      ;;
    --lokalnie) LOKALNIE=1 ;;
    *) echo "Nieznana opcja $opcja." >&2; echo "$UZYCIE" >&2; exit 1 ;;
  esac
done

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
GDZIE=""
CEL="PRODUKCJA"
if [ "$LOKALNIE" = 1 ]; then
  GDZIE=" --lokalnie"
  CEL="lokalna"
  # Ta sama nazwa kontenera co w scripts/dev/baza-lokalna.sh.
  KONTENER="supabase_db_$(sed -n 's/^project_id = "\(.*\)"/\1/p' "$ROOT/supabase/config.toml")"
else
  MAIN_ROOT=""
  if command -v git >/dev/null 2>&1; then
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
    echo "Nie znalazłem .agents/infra.env (plik jest poza gitem, AGENTS.md: Infrastruktura)." >&2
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
fi

# Numery migracji z repo, po jednym w wierszu. Produkcja: świeży `main`, bo
# katalog na dysku bywa stary. Lokalna baza: pliki z tego katalogu.
migracje_z_repo() {
  if [ "$LOKALNIE" = 1 ]; then
    ls "$ROOT/supabase/migrations"
  else
    git -C "$ROOT" fetch origin main --quiet && git -C "$ROOT" ls-tree --name-only origin/main supabase/migrations/
  fi | sed -n 's#^\(.*/\)\{0,1\}\([0-9]\{5\}\)_.*\.sql$#\2#p'
}

# SQL ze standardowego wejścia, z opcjami połączenia w $1.
psql_w_kontenerze() {
  if [ "$LOKALNIE" = 1 ]; then
    docker exec -i -e PGCLIENTENCODING=UTF8 -e "PGOPTIONS=$1" "$KONTENER" \
      psql -U postgres -d postgres -X -q -At -v ON_ERROR_STOP=1 -f -
  else
    ssh -i "$K" -o ConnectTimeout=15 -o BatchMode=yes "root@$DB" \
      "docker exec -i -e PGCLIENTENCODING=UTF8 -e 'PGOPTIONS=$1' $PGC psql -U postgres -d postgres -X -q -At -v ON_ERROR_STOP=1 -f -"
  fi
}

# uruchom <zapis> <cel> <warunki> <firmy>: drukuje odpowiedź i ustawia WYNIK.
# Kod 1, gdy baza nie odpowiedziała do końca (brak linii `@@wynik:`).
WYNIK=""
uruchom() {
  local opcje="-c statement_timeout=30s" wydruk
  if [ "$1" = 0 ]; then opcje="$opcje -c default_transaction_read_only=on"; fi
  wydruk=$({
    printf '\\set %s %s\n' zapis "$1" cel "$2" warunki "$3" firmy "$4"
    printf "\\\\set migracje '%s'\n" "$MIGRACJE"
    # Checkout z Windowsa ma CRLF, a psql nie rozpozna wtedy `\if`.
    tr -d '\r' < "$ROOT/scripts/ops/panel-biura.sql"
  } | psql_w_kontenerze "$opcje") || return 1
  WYNIK=$(printf '%s\n' "$wydruk" | sed -n 's/^@@wynik:\([a-z-]*\)$/\1/p' | tail -n 1)
  printf '%s\n' "$wydruk" | sed '/^@@wynik:/d'
  [ -n "$WYNIK" ]
}

BAZA_MILCZY="Baza nie odpowiedziała (powód wyżej). Niczego nie zmieniłem."
NIE_WIADOMO="Nie wiem, czy zmiana się zapisała (powód wyżej). Sprawdź: $SKRYPT stan$GDZIE"
MIGRACJE=""

if [ "$CMD" != wylacz ]; then
  # Pusta lista to dla SQL-a „nie wiadomo”: stan działa dalej, a włączenie odmawia.
  if MIGRACJE=$(migracje_z_repo | sort | tr '\n' ' '); then MIGRACJE=${MIGRACJE% }; else MIGRACJE=""; fi
fi

echo "Baza: $CEL"
case "$CMD" in
  stan)
    uruchom 0 true 1 1 || { echo "$BAZA_MILCZY" >&2; exit 1; }
    ;;
  wlacz)
    uruchom 0 true 1 1 || { echo "$BAZA_MILCZY" >&2; exit 1; }
    echo
    case "$WYNIK" in
      bez-zmian) echo "Obie flagi są już włączone. Niczego nie zmieniłem."; exit 0 ;;
      gotowe) ;;
      *) echo "Nie włączam: najpierw usuń braki wypisane wyżej. Niczego nie zmieniłem." >&2; exit 1 ;;
    esac
    if [ "$TAK" = 0 ]; then
      echo "Niczego nie zmieniłem. Obie flagi włączy razem: $SKRYPT wlacz --tak$GDZIE"
      exit 0
    fi
    # Warunki jeszcze raz, w tej samej transakcji co zmiana.
    uruchom 1 true 1 0 || { echo "$NIE_WIADOMO" >&2; exit 1; }
    echo
    case "$WYNIK" in
      zapisane) echo "Włączone. Panel pojawi się najpóźniej po minucie." ;;
      bez-zmian) echo "Obie flagi są już włączone. Niczego nie zmieniłem." ;;
      *) echo "Nie włączam: warunki zmieniły się przed chwilą, braki są wyżej. Niczego nie zmieniłem." >&2; exit 1 ;;
    esac
    ;;
  wylacz)
    if [ "$TAK" = 0 ]; then
      uruchom 0 false 0 0 || { echo "$BAZA_MILCZY" >&2; exit 1; }
      echo
      if [ "$WYNIK" = bez-zmian ]; then
        echo "Obie flagi są już wyłączone. Niczego nie zmieniłem."
      else
        echo "Niczego nie zmieniłem. Obie flagi wyłączy razem: $SKRYPT wylacz --tak$GDZIE"
      fi
      exit 0
    fi
    uruchom 1 false 0 0 || { echo "$NIE_WIADOMO" >&2; exit 1; }
    echo
    if [ "$WYNIK" = zapisane ]; then
      echo "Wyłączone. Kwoty i pytania od biura znikają klientom od razu, a panel biura najpóźniej po minucie."
    else
      echo "Obie flagi są już wyłączone. Niczego nie zmieniłem."
    fi
    ;;
esac
