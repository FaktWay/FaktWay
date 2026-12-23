#!/usr/bin/env bash
# Lokalny serwer testowy dla aplikacji na emulatorze Androida (M12b): Supabase
# z migracjami z repo, Redis z nakładką SRH i build produkcyjny strony na
# localhost:3100. Ustawienia jak w `scripts/ci/e2e-dymny.sh`: bez sekretów repo,
# bez produkcji, dane fikcyjne. Po starcie skrypt kończy pracę, a serwer działa
# dalej do końca joba (maszyna GitHuba znika, więc nic nie sprzątamy).
# Tylko CI: na komputerze dewelopera skrypt odmawia.
set -euo pipefail

if [ "${GITHUB_ACTIONS:-}" != "true" ]; then
  echo "android-serwer.sh działa tylko na maszynie GitHuba (.github/workflows/android.yml)" >&2
  exit 2
fi

PORT=3100
APP_URL="http://localhost:${PORT}"
SERVER_LOG="${RUNNER_TEMP:-/tmp}/android-serwer.log"

# Schemat pg-boss musi powstać PRZED migracjami (`ops.*` z 00100), jak w e2e-dymny.sh.
mv supabase/migrations supabase/migrations.ci
mkdir -p supabase/migrations
kod=0
bash scripts/ci/supabase-start.sh -x studio,imgproxy,mailpit,inbucket,edge-runtime,logflare,vector,supavisor,realtime,storage-api,postgres-meta || kod=$?
rmdir supabase/migrations
mv supabase/migrations.ci supabase/migrations
[ "${kod}" -eq 0 ] || exit "${kod}"

export DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres"
node --input-type=module -e "
import { PgBoss } from 'pg-boss';
const boss = new PgBoss({ connectionString: process.env.DATABASE_URL, schema: 'pgboss', schedule: false, supervise: false });
await boss.start();
await boss.stop({ graceful: false, close: true });
"
supabase migration up --local

eval "$(supabase status -o env)"
# Pakiet Hermes trzyma napisy ASCII wprost, więc klucz widać w pliku APK.
if [ "$(unzip -p "${APK_DIR:?APK_DIR: katalog z APK}/faktway-emulator.apk" assets/index.android.bundle | grep -acF "${ANON_KEY:?}" || true)" = 0 ]; then
  echo "::error::Klucz publiczny lokalnego Supabase jest inny niż wbudowany w APK (inna wersja Supabase CLI w obu jobach?)"
  exit 1
fi

export NEXT_PUBLIC_SUPABASE_URL="${API_URL}"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="${ANON_KEY}"
export SUPABASE_SERVICE_ROLE_KEY="${SERVICE_ROLE_KEY}"
export SUPABASE_JWT_SECRET="${JWT_SECRET:-}"
export NEXT_PUBLIC_APP_URL="${APP_URL}" NEXT_PUBLIC_APP_ENV="development"
export APP_ENV="test" KSEF_ENV="test" LOAD_TEST_MODE="true"
export E2E_MOCK_KSEF=1 E2E_MOCK_ANTHROPIC=1 E2E_MOCK_RESEND=1 E2E_MOCK_GUS=1 USLUGI_ZEWNETRZNE=zaslepki
KSEF_CREDENTIALS_ENCRYPTION_KEY="$(openssl rand -base64 32)"
export KSEF_CREDENTIALS_ENCRYPTION_KEY

# Logowanie z telefonu bez Redisa odmawia (`lib/api/mobile/logowanie.ts`), więc Redis jak w pełnym E2E.
SRH_TOKEN="$(openssl rand -hex 24)"
docker network create e2e-redis >/dev/null
docker run -d --name e2e-redis --network e2e-redis \
  redis:7.2@sha256:6a8e28edea75d4d5e9c98447447cc6c69f5ddb451f79177b10d76e877a6bdee5 >/dev/null
docker run -d --name e2e-srh --network e2e-redis -p 127.0.0.1:8079:80 \
  -e SRH_MODE=env -e SRH_TOKEN="${SRH_TOKEN}" -e SRH_CONNECTION_STRING=redis://e2e-redis:6379 \
  hiett/serverless-redis-http:0.0.10@sha256:65128347949bca511e448fd7238780d624573d74c22b79155a7563db19e9b678 >/dev/null
export UPSTASH_REDIS_REST_URL="http://127.0.0.1:8079" UPSTASH_REDIS_REST_TOKEN="${SRH_TOKEN}"

pnpm build
setsid nohup pnpm start --port "${PORT}" >"${SERVER_LOG}" 2>&1 </dev/null &
for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "${APP_URL}/login"; then break; fi
  sleep 2
done
curl -fsS -o /dev/null "${APP_URL}/login" || { echo "::error::Serwer aplikacji nie wstał"; tail -n 100 "${SERVER_LOG}"; exit 1; }

# Konto i dane dla obchodu; adres i hasło tylko w pliku tego przebiegu.
node scripts/ci/android-dane.mjs "${RUNNER_TEMP:-/tmp}/android-konto.json"
echo "Serwer testowy działa: ${APP_URL}"
