#!/usr/bin/env bash
# Chromium do testów Playwright w CI: samo pobranie przeglądarki, bez apt.
#
# `playwright install --with-deps` ściągał przez apt 22 pakiety: czcionki i nowsze wersje
# bibliotek, które obraz ubuntu-24.04 już ma. 22.12.2026 serwer pakietów podawał
# 22,7 MB przez 21 min 39 s i zestaw dymny dobił do limitu 25 minut (#1177, job 157843996890).
#
# Pobranie trwa kilka sekund, więc po 2 minutach je ucinamy i próbujemy od nowa.
# Gdyby nowy obraz nie miał którejś biblioteki, `ldd` ją wskaże i dopiero wtedy idzie apt.
set -euo pipefail

LIMIT_S=120
PROBY=3

for proba in $(seq 1 "${PROBY}"); do
  timeout -k 10 "${LIMIT_S}" pnpm exec playwright install chromium && break
  if [ "${proba}" -eq "${PROBY}" ]; then
    echo "::error::Chromium się nie pobrało: ${PROBY} próby po najwyżej ${LIMIT_S} s."
    exit 1
  fi
  echo "::warning::Pobranie Chromium, próba ${proba} z ${PROBY}, nieudane albo dłuższe niż ${LIMIT_S} s. Próbuję od nowa."
  sleep 5
done

katalog="${PLAYWRIGHT_BROWSERS_PATH:-${HOME}/.cache/ms-playwright}"
brakuje=""
znalezione=0
while IFS= read -r program; do
  znalezione=$((znalezione + 1))
  brakuje+="$({ ldd "${program}" 2>/dev/null || true; } | awk '/not found/ { print $1 }')"$'\n'
done < <(find "${katalog}" -type f \( -name chrome -o -name chrome-headless-shell -o -name headless_shell \))
[ "${znalezione}" -gt 0 ] || echo "::warning::Nie znalazłem programu Chromium w ${katalog}, więc nie sprawdziłem jego bibliotek."
brakuje="$(sort -u <<<"${brakuje}" | sed '/^$/d' | tr '\n' ' ')"
if [ -n "${brakuje}" ]; then
  echo "::warning::Obraz nie ma bibliotek dla Chromium: ${brakuje}. Dokładam je przez apt."
  timeout -k 10 600 pnpm exec playwright install-deps chromium
fi
