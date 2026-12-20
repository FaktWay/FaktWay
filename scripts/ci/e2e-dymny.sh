#!/usr/bin/env bash
# Etap 0, B8: zestaw dymny Playwright (`@dymny`) na każdym PR.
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

PORT=3100
BASE_URL="http://localhost:${PORT}"
LOG_DIR="${RUNNER_TEMP:-/tmp}"
SERVER_LOG="${LOG_DIR}/e2e-dymny-serwer.log"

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

pnpm build

# Własna grupa procesów (`setsid`): sprzątanie zatrzymuje `pnpm` razem z `next`.
setsid pnpm start --port "${PORT}" >"${SERVER_LOG}" 2>&1 &
SERVER_PID=$!
trap 'kill -- "-${SERVER_PID}" 2>/dev/null || true; cleanup' EXIT

for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "${BASE_URL}/login"; then break; fi
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    echo "::error::Serwer aplikacji nie wstał"; tail -n 100 "${SERVER_LOG}"; exit 1
  fi
  sleep 2
done
curl -fsS -o /dev/null "${BASE_URL}/login" || { echo "::error::/login nie odpowiada"; tail -n 100 "${SERVER_LOG}"; exit 1; }

# Bez ponowień: test, który przechodzi dopiero za drugim razem, ma być
# czerwony, a nie po cichu zielony.
status=0
E2E_SKIP_WEBSERVER=1 E2E_BASE_URL="${BASE_URL}" \
  pnpm exec playwright test --project=chromium --grep @dymny --retries=0 --reporter=list || status=$?

if [ "${status}" -ne 0 ]; then
  echo "::group::Log serwera aplikacji (ostatnie 200 linii)"
  tail -n 200 "${SERVER_LOG}"
  echo "::endgroup::"
fi
exit "${status}"
