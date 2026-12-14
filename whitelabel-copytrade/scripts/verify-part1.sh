#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# Verifies the Part 1 deliverable.
#
# Every check is non-destructive and read-only.
#
# A skipped check is a failed check. The script used to count skips separately
# and exit 0 as long as nothing *failed*, so a machine without the Python 3.11
# service dependencies reported "passed=24 failed=0 skipped=2" and returned 0 -
# two suites had not run, and the exit code said the deliverable was verified.
# Now a skip makes the run red and names the check that did not run. Set
# WLCT_VERIFY_ALLOW_SKIPS=1 only when you have read the skip lines and accept
# that the deliverable is partially unverified; the summary then says so.
# -----------------------------------------------------------------------------
set -Eeuo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

PASS=0
FAIL=0
SKIP=0

pass() { printf '\033[0;32m  pass\033[0m %s\n' "$*"; PASS=$((PASS + 1)); }
fail() { printf '\033[0;31m  FAIL\033[0m %s\n' "$*"; FAIL=$((FAIL + 1)); }
skip() { printf '\033[0;33m  skip\033[0m %s\n' "$*"; SKIP=$((SKIP + 1)); }
section() { printf '\n\033[1m%s\033[0m\n' "$*"; }

API_URL="${API_URL:-http://localhost:4000}"

section 'Repository layout'
for path in \
  apps/api apps/admin-web apps/mobile \
  services/trading-engine services/market-data services/notification-service \
  packages/shared-types packages/config packages/validation packages/utils \
  infrastructure/docker infrastructure/database docs scripts \
  .env.example docker-compose.yml README.md package.json
do
  if [[ -e "$path" ]]; then pass "$path exists"; else fail "$path is missing"; fi
done

section 'Secret hygiene'
# `git check-ignore` only works inside an initialised repository. A freshly
# unpacked copy of this monorepo has no .git directory yet, so fall back to
# reading .gitignore directly rather than reporting a false failure.
if [[ ! -f .env ]]; then
  skip '.env not present'
elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if git check-ignore -q .env; then
    pass '.env is git-ignored'
  else
    fail '.env is NOT git-ignored'
  fi
elif grep -qx '\.env' .gitignore 2>/dev/null; then
  pass '.env is listed in .gitignore (repository not initialised yet)'
else
  fail '.env is NOT listed in .gitignore'
fi

if grep -rEn "(secret|password|api[_-]?key)\s*[:=]\s*['\"][A-Za-z0-9/+_-]{16,}" \
     --include='*.ts' --include='*.tsx' --include='*.py' --include='*.dart' \
     apps packages services 2>/dev/null \
   | grep -vE "(process\.env|getenv|String\.fromEnvironment|Settings|\.env|example|placeholder|test-internal)" \
   | head -5 | grep -q .
then
  fail 'a hardcoded-looking credential was found in source'
else
  pass 'no hardcoded credentials detected in source'
fi

section 'Type checking'
# The workspace tsc batch needs more heap than node's conservative default on a
# modest runner (it aborted with FatalProcessOutOfMemory at the default on a 2GB
# box). Raise the ceiling unless the operator already chose a value - NODE_OPTIONS
# is honoured by every tsc child npm spawns below.
#
# 1536 was enough for two workspaces; the batch now covers five (api, admin-web,
# web, notification-service and tests/e2e) and 1536 aborts with the same OOM,
# which `fail`s this script as "TypeScript typecheck failed" when the code is
# fine. 3072 is the value the api build already needs (see native-stack.sh).
# The ceiling is added only when NODE_OPTIONS has none: testing "is NODE_OPTIONS set" was wrong,
# because an environment that sets any other flag (`--use-openssl-ca` is common) then kept the
# default heap and this script reported a real OOM as "TypeScript typecheck failed".
case " ${NODE_OPTIONS:-} " in
  *--max-old-space-size*) ;;
  *) export NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=3072" ;;
esac
if npm run --silent typecheck >/tmp/wlct-typecheck.log 2>&1; then
  pass 'TypeScript typecheck (api + admin-web)'
else
  fail "TypeScript typecheck failed (see /tmp/wlct-typecheck.log)"
fi

section 'Python services'
# The service images pin CPython 3.11 (infrastructure/docker/{trading-engine,market-data}.Dockerfile).
# On a newer host interpreter the trading-engine suite cannot even import: asyncpg 0.29 has no cp313
# wheel and does not compile against 3.13, and this section reported that as a `skip` - which reads as
# "not applicable" rather than "the suite could not start". WLCT_PYTHON points the section at the
# production interpreter (e.g. a 3.11 venv) instead of leaving the reader to guess.
PYTHON="${WLCT_PYTHON:-python3}"
if command -v "$PYTHON" >/dev/null 2>&1; then
  for service in trading-engine market-data; do
    if (cd "services/$service" && "$PYTHON" -m pytest -q >/tmp/wlct-$service.log 2>&1); then
      pass "$service tests ($PYTHON)"
    else
      # This used to be a `skip`, which read as "not applicable" for what is either a real test failure or a
      # missing dependency. Either way the suite did not pass, so it is a failure - with both causes named.
      fail "$service tests did not pass with $PYTHON (missing requirements-dev.txt or a failing test; see /tmp/wlct-$service.log)"
    fi
  done
else
  skip "python interpreter not found: $PYTHON"
fi

section 'Gated test suites'
# `jest` reports a spec that gates itself on an environment variable as *skipped*, so a green jest run says
# nothing about the 36 API suites that wait for a database, a Redis port or a TLS certificate. Every one of
# them must be provided for by scripts/db-gates.sh or it runs nowhere - which is exactly what happened to the
# SMTP-over-TLS suite until it was found. This check is cheap and it is the only thing standing between a
# suite and permanent invisibility.
if node scripts/check-gated-suite-coverage.mjs >/tmp/wlct-gated-suites.log 2>&1; then
  pass "every self-gating spec is provided for ($(grep -o 'gated spec suites: [0-9]*' /tmp/wlct-gated-suites.log | grep -o '[0-9]*$') suites, none orphaned)"
else
  fail "a self-gating spec is not provided for by scripts/db-gates.sh, so it is skipped in every run (see /tmp/wlct-gated-suites.log)"
fi

section 'Running API'
if curl --fail --silent --max-time 3 "$API_URL/health" >/dev/null 2>&1; then
  pass "GET $API_URL/health"

  if curl --fail --silent --max-time 5 "$API_URL/health/ready" >/dev/null 2>&1; then
    pass "GET $API_URL/health/ready (Postgres + Redis reachable)"
  else
    fail "GET $API_URL/health/ready returned non-2xx"
  fi

  code="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 "$API_URL/api/v1/users")"
  if [[ "$code" == '401' ]]; then
    pass 'protected route rejects an anonymous request (401)'
  else
    fail "protected route returned $code, expected 401"
  fi
else
  skip "API not running at $API_URL"
fi

printf '\n\033[1mSummary\033[0m  passed=%s failed=%s skipped=%s\n' "$PASS" "$FAIL" "$SKIP"

if [[ "$SKIP" -gt 0 ]]; then
  if [[ "${WLCT_VERIFY_ALLOW_SKIPS:-0}" == '1' ]]; then
    printf '\033[0;33m  %s check(s) did not run (WLCT_VERIFY_ALLOW_SKIPS=1): the deliverable is partially unverified.\033[0m\n' "$SKIP"
  else
    printf '\033[0;31m  %s check(s) did not run - a skipped check is a failed check. Install what it needs (for the\033[0m\n' "$SKIP"
    printf '\033[0;31m  Python services: WLCT_PYTHON=/path/to/python3.11, or bash /home/user/python-gate.sh), or re-run\033[0m\n'
    printf '\033[0;31m  with WLCT_VERIFY_ALLOW_SKIPS=1 and say plainly that those checks did not run.\033[0m\n'
  fi
fi

[[ "$FAIL" -eq 0 ]] && { [[ "$SKIP" -eq 0 ]] || [[ "${WLCT_VERIFY_ALLOW_SKIPS:-0}" == '1' ]]; }
