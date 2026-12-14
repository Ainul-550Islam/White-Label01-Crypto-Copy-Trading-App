#!/usr/bin/env bash
# Run the database-gated specs against a disposable PostgreSQL (and Redis, for one of them).
#
# Why this exists: every DB-gated spec in apps/api guards itself with
#   (adminUrl && rlsUrl ? describe : describe.skip)
# so with no database configured they all report as *skipped* and a green suite says nothing
# about them. 35 spec files hide behind BATCH02_TEST_DATABASE_URL and 3 more behind
# BATCH02_TEST_REDIS === '1'. This script is what makes them run.
#
# One more suite gated itself out of every run and was therefore never executed anywhere:
# apps/api/src/modules/auth/account-recovery-mailer-tls.spec.ts needs a TLS certificate
# (BATCH02_SMTP_TEST_CERT / BATCH02_SMTP_TEST_KEY). It is not a database suite, but it belongs
# here for the same reason the others do - it is invisible in the default `jest` run - so this
# script mints an ephemeral self-signed certificate, trusts it through NODE_EXTRA_CA_CERTS
# (the mailer pins tls.rejectUnauthorized=true and must keep doing so, so the *harness* has to
# supply a trust anchor rather than the client loosening verification) and runs it.
#
# It provisions nothing permanent: the database it uses is dropped and re-created on every run
# (DESTRUCTIVE by design - never point it at anything you care about).
#
#   ./scripts/db-gates.sh                  # (re)create, migrate, enable RLS, run all DB suites
#   ./scripts/db-gates.sh --keep           # same, but do not drop the database first
#   ./scripts/db-gates.sh --only <regex>   # run a subset by jest testPathPattern
#   ./scripts/db-gates.sh --provision-only # create/migrate/enable RLS and stop, no jest
#
# Requirements: PostgreSQL reachable as a superuser (psql), redis-server for the queue suite.
# Roles: the RLS spec surface uses the literal role name `batch02_rls` (three specs REVOKE/GRANT
# against it), and that role must be NOSUPERUSER NOBYPASSRLS or RLS does not apply to it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API="$ROOT/apps/api"

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
PASSWORD="${WLC_DB_PASSWORD:-wlct}"
ADMIN_ROLE="${WLC_DB_ADMIN_ROLE:-wlct_super}"
RLS_ROLE="batch02_rls"
DB="${WLC_DB_NAME:-wlct_test}"
REDIS_PORT="${WLC_REDIS_PORT:-6379}"

KEEP=0
ONLY=""
PROVISION_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1; shift ;;
    --only) ONLY="${2:?--only needs a pattern}"; shift 2 ;;
    --provision-only) PROVISION_ONLY=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

admin_url="postgresql://${ADMIN_ROLE}:${PASSWORD}@${PGHOST}:${PGPORT}/${DB}?schema=public"
rls_url="postgresql://${RLS_ROLE}:${PASSWORD}@${PGHOST}:${PGPORT}/${DB}?schema=public"

super() { PGPASSWORD="$PASSWORD" psql -h "$PGHOST" -p "$PGPORT" -U "$ADMIN_ROLE" "$@"; }

echo "== roles and database"
if ! super -d postgres -tAc "select 1 from pg_roles where rolname='${RLS_ROLE}'" | grep -q 1; then
  echo "   creating role ${RLS_ROLE} (NOSUPERUSER NOBYPASSRLS - mandatory: a superuser bypasses RLS)"
  super -d postgres -c "CREATE ROLE \"${RLS_ROLE}\" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${PASSWORD}'"
fi
if [ "$KEEP" -eq 0 ]; then
  echo "   dropping and re-creating ${DB} (destructive by design)"
  super -d postgres -c "DROP DATABASE IF EXISTS \"${DB}\""
  super -d postgres -c "CREATE DATABASE \"${DB}\" OWNER \"${ADMIN_ROLE}\""
fi

echo "== migrate from empty"
# NOTE: `export A=... B="$A"` in one statement expands $A before the assignment, which leaves
# DIRECT_DATABASE_URL empty and makes Prisma fail with "nonempty direct URL". Two statements.
export DATABASE_URL="$admin_url"
export DIRECT_DATABASE_URL="$admin_url"
(cd "$API" && npx prisma migrate deploy)

echo "== grant the RLS role, then apply the DBA enablement step"
super -d "$DB" -q -c "GRANT USAGE ON SCHEMA public TO \"${RLS_ROLE}\"" \
                 -c "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO \"${RLS_ROLE}\"" \
                 -c "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO \"${RLS_ROLE}\""
# Six specs assert relrowsecurity/relforcerowsecurity; migrations deliberately do NOT enable RLS
# ("enabling before every write path adopts withTenantRls() turns defence into outage").
super -d "$DB" -f "$API/prisma/rls/enable.sql"
echo "   tables with RLS enabled: $(super -d "$DB" -tAc "select count(*) from pg_class where relrowsecurity and relkind='r'")"

echo "== redis"
redis-cli -p "$REDIS_PORT" ping >/dev/null 2>&1 || {
  echo   "   starting redis-server on ${REDIS_PORT}"
  redis-server --daemonize yes --port "$REDIS_PORT" >/dev/null
  sleep 1
}

export BATCH02_TEST_DATABASE_URL="$admin_url"
export BATCH02_TEST_RLS_DATABASE_URL="$rls_url"

if [ "$PROVISION_ONLY" -eq 1 ]; then
  echo "== provisioned ${DB} (migrated, RLS enabled, ${RLS_ROLE} granted); no tests requested"
  exit 0
fi

# BATCH02_TEST_REDIS is overloaded: '1' opts three suites in, while audit-export-queue-db.spec.ts
# reads it as a PORT (Number(redis)). Run both values, or one half of the surface silently skips.
mapfile -t flag_specs < <(cd "$API" && grep -rlE "BATCH02_TEST_REDIS === '1'" src --include=*.spec.ts | sed 's|^src/|src/|')
mapfile -t all_specs < <(cd "$API" && grep -rl "BATCH02_TEST_DATABASE_URL" src --include=*.spec.ts)
declare -A is_flag=()
for f in "${flag_specs[@]:-}"; do [ -n "$f" ] && is_flag["$f"]=1; done
port_specs=()
for f in "${all_specs[@]}"; do [ -z "${is_flag[$f]:-}" ] && port_specs+=("$f"); done

run() { # run(label, redi-value, files...)
  local label="$1" redis_value="$2"; shift 2
  local files=("$@")
  [ ${#files[@]} -eq 0 ] && return 0
  echo "== jest: ${label} (BATCH02_TEST_REDIS=${redis_value}, ${#files[@]} files, in batches of 5)"
  local failures=0
  local i
  for ((i = 0; i < ${#files[@]}; i += 5)); do
    local batch=("${files[@]:i:5}")
    if ! (cd "$API" && BATCH02_TEST_REDIS="$redis_value" NODE_OPTIONS=--max-old-space-size=3072 \
          npx jest --runInBand --silent "${batch[@]}"); then
      failures=$((failures + 1))
    fi
  done
  return "$failures"
}

status=0

# The SMTP-over-TLS suite: never executed before, because nothing provisioned a certificate.
# The certificate is generated per run and thrown away; the CA reaches Node through
# NODE_EXTRA_CA_CERTS, so the assertion stays "a real TLS handshake against a trusted cert".
tls_spec="src/modules/auth/account-recovery-mailer-tls.spec.ts"
if [ -n "$ONLY" ]; then
  case "$tls_spec" in *"$ONLY"*) run_tls=1 ;; *) run_tls=0 ;; esac
else
  run_tls=1
fi
if [ "$run_tls" -eq 1 ]; then
  echo "== jest: recovery SMTP over TLS (ephemeral self-signed certificate)"
  tls_status=0
  certdir="$(mktemp -d)"
  if ! command -v openssl >/dev/null 2>&1; then
    echo "   openssl is not installed - the TLS suite cannot be provisioned, and a skip is a failure" >&2
    tls_status=1
  elif ! openssl req -x509 -newkey rsa:2048 -nodes -keyout "$certdir/key.pem" -out "$certdir/cert.pem" \
        -days 2 -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" >/dev/null 2>&1; then
    echo "   openssl could not mint the test certificate - the TLS suite did not run" >&2
    tls_status=1
  elif ! (cd "$API" && BATCH02_SMTP_TEST_CERT="$certdir/cert.pem" BATCH02_SMTP_TEST_KEY="$certdir/key.pem" \
          NODE_EXTRA_CA_CERTS="$certdir/cert.pem" NODE_OPTIONS=--max-old-space-size=3072 \
          npx jest --runInBand --silent "$tls_spec"); then
    tls_status=1
  fi
  rm -rf "$certdir"
  [ "$tls_status" -eq 0 ] || status=1
fi

if [ -n "$ONLY" ]; then
  (cd "$API" && BATCH02_TEST_REDIS="$REDIS_PORT" npx jest --runInBand "$ONLY") || status=1
else
  run "port-valued redis" "$REDIS_PORT" "${port_specs[@]}" || status=1
  run "flag-valued redis" "1" "${flag_specs[@]:-}" || status=1
fi

echo
if [ "$status" -eq 0 ]; then
  echo "DB gates: every database-gated spec passed (and the SMTP-over-TLS suite ran against a real handshake)."
else
  echo "DB gates: at least one batch failed - see the jest output above."
fi
exit "$status"
