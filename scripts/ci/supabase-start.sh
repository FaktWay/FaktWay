#!/usr/bin/env bash
# `supabase start` w CI z zarezerwowanymi portami. Argumenty idą do `supabase start`.
#
# Porty Supabase (54320-54329, `supabase/config.toml`) leżą w zakresie, z którego
# Linux sam bierze porty połączeń wychodzących (32768-60999). Pobieranie obrazów
# otwiera ich dużo, więc jądro potrafi dać 54322 takiemu połączeniu tuż przed
# startem bazy: „failed to bind host port for 0.0.0.0:54322: address already in
# use” (22.12.2026: przebiegi 51104462370 i 51106864080). Zarezerwowanych portów
# jądro samo nie rozdaje, a jawny bind Dockera działa dalej.
#
# Rezerwacja nie zwalnia portu, który połączenie dostało wcześniej: po `pnpm install`
# zamknięte połączenie z npm trzyma 54322 jeszcze 60 s (TIME-WAIT, zadanie 158030249692).
# Dlatego skrypt czeka na wolne porty, najwyżej 70 s, i startuje tak czy inaczej.
#
# Tylko maszyna GitHuba: na komputerze dewelopera skrypt nie rusza ustawień systemu.
set -euo pipefail

PORTY="54320-54329"
FILTR_PORTOW='( sport >= :54320 and sport <= :54329 )'

if [ "$(uname -s)" = Linux ] && [ "${GITHUB_ACTIONS:-}" = true ]; then
  # Zapis zastępuje całą listę, więc dopisujemy do tego, co już jest zarezerwowane.
  obecne="$(cat /proc/sys/net/ipv4/ip_local_reserved_ports 2>/dev/null || true)"
  sudo sysctl -w "net.ipv4.ip_local_reserved_ports=${obecne:+${obecne},}${PORTY}" \
    || echo "::warning::Nie udało się zarezerwować portów ${PORTY}: start bazy może trafić na zajęty port."
  for proba in $(seq 1 35); do
    zajete="$(ss -Htan "${FILTR_PORTOW}" || true)"
    [ -n "${zajete}" ] || break
    [ "${proba}" -gt 1 ] || printf 'Czekam na wolne porty %s (najwyżej 70 s):\n%s\n' "${PORTY}" "${zajete}"
    sleep 2
  done
fi

kod=0
supabase start "$@" || kod=$?
if [ "${kod}" -ne 0 ] && [ "${GITHUB_ACTIONS:-}" = true ]; then
  echo "::group::supabase start: kod ${kod}, co trzyma porty ${PORTY}"
  sudo ss -tanp "${FILTR_PORTOW}" || true
  echo "::endgroup::"
fi
exit "${kod}"
