#!/usr/bin/env bash
# Test bramek (B6 etapu 0), przypadek 6: nowa tabela bez RLS. Ta sama baza co
# w jobie „RLS isolation” (scripts/ci/rls-local.sh): Supabase bez migracji,
# schemat pg-boss, migracje z repo. Potem scripts/ci/test-bramek.mjs sprawdza
# tests/rls-pokrycie.test.ts najpierw na czystej bazie (musi przejść), potem
# z migracją tabeli bez RLS w tymczasowej kopii repo (musi paść), a po
# migracji włączającej RLS na tej tabeli znów przejść.
# Wszystko lokalnie (127.0.0.1), bez sekretów.
set -euo pipefail

# Tylko na maszynie GitHuba: lokalnie skrypt przestawiłby supabase/migrations
# i zostawił tabelę bez RLS w bazie deweloperskiej.
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "test-bramek-rls.sh biegnie tylko w GitHub Actions" >&2; exit 2; }

cleanup() { [ -d supabase/migrations.ci ] && mv supabase/migrations.ci supabase/migrations || true; }
trap cleanup EXIT

mv supabase/migrations supabase/migrations.ci
mkdir -p supabase/migrations
bash scripts/ci/supabase-start.sh -x studio,imgproxy,mailpit,inbucket,edge-runtime,logflare,vector,supavisor,realtime,storage-api,postgres-meta
rmdir supabase/migrations
mv supabase/migrations.ci supabase/migrations

DB_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres"
node --input-type=module -e "
import { PgBoss } from 'pg-boss';
const boss = new PgBoss({ connectionString: '${DB_URL}', schema: 'pgboss', schedule: false, supervise: false });
await boss.start();
await boss.stop({ graceful: false, close: true });
"

supabase migration up --local

eval "$(supabase status -o env)"
export RLS_TEST_SUPABASE_URL="${API_URL}"
export RLS_TEST_SUPABASE_ANON_KEY="${ANON_KEY:-${PUBLISHABLE_KEY:-}}"
export RLS_TEST_SUPABASE_SERVICE_ROLE_KEY="${SERVICE_ROLE_KEY:-${SECRET_KEY:-}}"
export RLS_TEST_ALLOW_DESTRUCTIVE="isolated-local-database"
export RLS_TEST_DATABASE_URL="${DB_URL}"
unset NEXT_PUBLIC_SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY

node scripts/ci/test-bramek.mjs --przypadki 6
