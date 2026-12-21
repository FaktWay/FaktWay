#!/usr/bin/env bash
# Etap 0, B8: zestaw dymny Playwright (`@dymny`) na każdym PR.
# Etap 0, C1: ten sam skrypt z `E2E_ZESTAW=pelny` puszcza co noc cały projekt
# `chromium` (workflow `e2e-noc.yml`), a obok aplikacji także worker pg-boss.
# Bez zmiennej (job „E2E: zestaw dymny”) działa jak dotąd: tylko `@dymny`.
#
# Lokalny Supabase na maszynie GitHuba (jak job RLS, `scripts/ci/rls-local.sh`),
# migracje z repo, build produkcyjny aplikacji wskazujący na ten Supabase,
# `next start` i scenariusze z tagiem `@dymny` w Chromium. Wszystko na
# 127.0.0.1 i localhost: bez sekretów repozytorium, bez produkcji, dane
# testowe fikcyjne (konto i firmę z losowym fikcyjnym NIP-em zakłada sam test).
#
# Kolejność jak w jobie RLS: funkcje `ops.*` z 00100 czytają `pgboss.job`,
# więc schemat pg-boss musi powstać PRZED migracjami.
set -euo pipefail

ZESTAW="${E2E_ZESTAW:-dymny}"
case "${ZESTAW}" in
  dymny | pelny) ;;
  *) echo "::error::E2E_ZESTAW to dymny albo pelny, nie '${ZESTAW}'"; exit 2 ;;
esac
if [ "${ZESTAW}" = "pelny" ]; then
  : "${E2E_WYNIKI_JSON:?E2E_WYNIKI_JSON: bezwzględna ścieżka pliku z wynikami JSON}"
fi

PORT=3100
BASE_URL="http://localhost:${PORT}"
LOG_DIR="${RUNNER_TEMP:-/tmp}"
SERVER_LOG="${LOG_DIR}/e2e-${ZESTAW}-serwer.log"
WORKER_LOG="${LOG_DIR}/e2e-${ZESTAW}-worker.log"
WORKER_PORT=8181

# Przywraca migracje także po nieudanym `supabase start`: wtedy obok kopii
# stoi pusty katalog zastępczy i `mv` wsadziłby kopię do jego środka.
cleanup() {
  if [ -d supabase/migrations.ci ]; then
    rmdir supabase/migrations 2>/dev/null || true
    mv supabase/migrations.ci supabase/migrations
  fi
}
trap cleanup EXIT

mv supabase/migrations supabase/migrations.ci
mkdir -p supabase/migrations
supabase start -x studio,imgproxy,mailpit,inbucket,edge-runtime,logflare,vector,supavisor,realtime,storage-api,postgres-meta
rmdir supabase/migrations
mv supabase/migrations.ci supabase/migrations

DB_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres"
node --input-type=module -e "
import { PgBoss } from 'pg-boss';
const boss = new PgBoss({ connectionString: '${DB_URL}', schema: 'pgboss', schedule: false, supervise: false });
await boss.start();
await boss.stop({ graceful: false, close: true });
console.log('schemat pgboss gotowy');
"
supabase migration up --local

eval "$(supabase status -o env)"
# Klucze lokalnego stosu z `supabase status` (nie produkcyjne). Adres
# i klucz publiczny wchodzą do builda (NEXT_PUBLIC_*), więc build idzie po
# starcie Supabase.
export NEXT_PUBLIC_SUPABASE_URL="${API_URL}"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="${ANON_KEY:-${PUBLISHABLE_KEY:-}}"
export SUPABASE_SERVICE_ROLE_KEY="${SERVICE_ROLE_KEY:-${SECRET_KEY:-}}"
export SUPABASE_JWT_SECRET="${JWT_SECRET:-}"
export DATABASE_URL="${DB_URL}"
export NEXT_PUBLIC_APP_URL="${BASE_URL}"
export NEXT_PUBLIC_APP_ENV="development"
# Jawny znacznik środowiska nie-produkcyjnego (`lib/security/environment.ts`).
export APP_ENV="test"
export KSEF_ENV="test"
# Klucz jednorazowy na ten przebieg: nic nie jest nim jeszcze zaszyfrowane.
KSEF_CREDENTIALS_ENCRYPTION_KEY="$(openssl rand -base64 32)"
export KSEF_CREDENTIALS_ENCRYPTION_KEY
# Build produkcyjny ma NODE_ENV=production, a Turnstile bez klucza wtedy
# odmawia. Test logowania omija go nagłówkiem `x-turnstile-bypass`, który
# działa tylko z LOAD_TEST_MODE i znacznikiem nie-produkcji (SEC-1).
export LOAD_TEST_MODE="true"
export E2E_MOCK_KSEF=1 E2E_MOCK_ANTHROPIC=1 E2E_MOCK_RESEND=1 E2E_MOCK_GUS=1
# Limity prób w pamięci serwera (bez Redisa), jak w `playwright.config.ts`.
export UPSTASH_REDIS_REST_URL="" UPSTASH_REDIS_REST_TOKEN=""
if [ "${ZESTAW}" = "pelny" ]; then
  # Testy wiedzą, że serwer to build produkcyjny pod http (`e2e/helpers/test-data.ts`).
  # Tylko pełny zestaw: wymagana kontrola dymna nie pomija przez to żadnego testu.
  export E2E_BUILD_PRODUKCYJNY=1
  # Pełny zestaw loguje, rejestruje i resetuje hasło formularzem, a bramkę
  # Turnstile omija nagłówek tylko przy logowaniu. Publiczne klucze testowe
  # Cloudflare z dokumentacji (nie sekrety): widżet zawsze daje token, a
  # siteverify na challenges.cloudflare.com zawsze go przyjmuje. Zestaw dymny
  # zostaje bez nich, żeby wymagana kontrola nie zależała od Cloudflare.
  export NEXT_PUBLIC_TURNSTILE_SITE_KEY="1x00000000000000000000AA"
  export TURNSTILE_SECRET_KEY="1x0000000000000000000000000000000AA"
fi
if [ "${ZESTAW}" = "pelny" ]; then
  # Redis jak na produkcji: redis:7.2 z nakładką SRH (API zgodne z Upstash).
  # Bez niego limitery 2FA i hasła odmawiają (fail-closed, `lib/cache/redis.ts`):
  # reset hasła, kod TOTP, kreator KSeF. Świeży dla przebiegu, tylko 127.0.0.1;
  # maszyna GitHuba znika po jobie, więc kontenerów nie sprzątamy.
  SRH_TOKEN="$(openssl rand -hex 24)"
  docker network create e2e-redis >/dev/null
  docker run -d --name e2e-redis --network e2e-redis \
    redis:7.2@sha256:6a8e28edea75d4d5e9c98447447cc6c69f5ddb451f79177b10d76e877a6bdee5 >/dev/null
  docker run -d --name e2e-srh --network e2e-redis -p 127.0.0.1:8079:80 \
    -e SRH_MODE=env -e SRH_TOKEN="${SRH_TOKEN}" -e SRH_CONNECTION_STRING=redis://e2e-redis:6379 \
    hiett/serverless-redis-http:0.0.10@sha256:65128347949bca511e448fd7238780d624573d74c22b79155a7563db19e9b678 >/dev/null
  export UPSTASH_REDIS_REST_URL="http://127.0.0.1:8079" UPSTASH_REDIS_REST_TOKEN="${SRH_TOKEN}"
  for _ in $(seq 1 30); do
    if curl -fsS -X POST -H "Authorization: Bearer ${SRH_TOKEN}" -H "Content-Type: application/json" -d '["PING"]' "${UPSTASH_REDIS_REST_URL}" 2>/dev/null | grep -q PONG; then break; fi
    sleep 1
  done
  curl -fsS -X POST -H "Authorization: Bearer ${SRH_TOKEN}" -H "Content-Type: application/json" -d '["PING"]' "${UPSTASH_REDIS_REST_URL}" | grep -q PONG \
    || { echo "::error::Redis (SRH) nie odpowiada"; docker logs e2e-srh 2>&1 | tail -n 50; exit 1; }
fi

pnpm build

# Własna grupa procesów (`setsid`): sprzątanie zatrzymuje `pnpm` razem z `next`.
setsid pnpm start --port "${PORT}" >"${SERVER_LOG}" 2>&1 &
SERVER_PID=$!
WORKER_PID=""
zatrzymaj() {
  if [ -n "${WORKER_PID}" ]; then kill -- "-${WORKER_PID}" 2>/dev/null || true; fi
  kill -- "-${SERVER_PID}" 2>/dev/null || true
  cleanup
}
trap zatrzymaj EXIT

for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "${BASE_URL}/login"; then break; fi
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    echo "::error::Serwer aplikacji nie wstał"; tail -n 100 "${SERVER_LOG}"; exit 1
  fi
  sleep 2
done
curl -fsS -o /dev/null "${BASE_URL}/login" || { echo "::error::/login nie odpowiada"; tail -n 100 "${SERVER_LOG}"; exit 1; }

if [ "${ZESTAW}" = "pelny" ]; then
  # Worker jak drugi kontener na produkcji (ten sam CMD, NODE_ENV=production)
  # na tej samej lokalnej bazie. Bez cronów: harmonogram (kopie, skrzynka KSeF,
  # retencja) mieszałby w danych testów; joby zlecone przez aplikację bierze.
  NODE_ENV=production WORKER_HEALTH_PORT="${WORKER_PORT}" WORKER_DISABLE_SCHEDULES=true \
    setsid pnpm worker:dev >"${WORKER_LOG}" 2>&1 &
  WORKER_PID=$!
  for _ in $(seq 1 60); do
    if curl -fsS -o /dev/null "http://127.0.0.1:${WORKER_PORT}/health"; then break; fi
    if ! kill -0 "${WORKER_PID}" 2>/dev/null; then
      echo "::error::Worker pg-boss nie wstał"; tail -n 100 "${WORKER_LOG}"; exit 1
    fi
    sleep 2
  done
  curl -fsS "http://127.0.0.1:${WORKER_PORT}/health" || { echo "::error::Worker nie odpowiada na /health"; tail -n 100 "${WORKER_LOG}"; exit 1; }
  echo
fi

# Bez ponowień: test, który przechodzi dopiero za drugim razem, ma być
# czerwony, a nie po cichu zielony.
status=0
if [ "${ZESTAW}" = "pelny" ]; then
  # Cały projekt `chromium` (z zależnością `setup`), bez filtra tagów. Wynik
  # JSON czyta potem `scripts/ci/e2e-noc-wynik.mjs`.
  mkdir -p "$(dirname "${E2E_WYNIKI_JSON}")"
  E2E_SKIP_WEBSERVER=1 E2E_BASE_URL="${BASE_URL}" PLAYWRIGHT_JSON_OUTPUT_FILE="${E2E_WYNIKI_JSON}" \
    pnpm exec playwright test --project=chromium --retries=0 --reporter=list,json || status=$?
else
  E2E_SKIP_WEBSERVER=1 E2E_BASE_URL="${BASE_URL}" \
    pnpm exec playwright test --project=chromium --grep @dymny --retries=0 --reporter=list || status=$?
fi

if [ "${status}" -ne 0 ]; then
  echo "::group::Log serwera aplikacji (ostatnie 200 linii)"
  tail -n 200 "${SERVER_LOG}"
  echo "::endgroup::"
  if [ -n "${WORKER_PID}" ]; then
    echo "::group::Log workera pg-boss (ostatnie 200 linii)"
    tail -n 200 "${WORKER_LOG}"
    echo "::endgroup::"
  fi
fi
exit "${status}"
