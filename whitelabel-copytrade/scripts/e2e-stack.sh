#!/usr/bin/env bash
# # Responsibility: brings the E2E overlay of the stack up, waits until every service the journey needs answers, and tears it down.
#
# `up` builds and starts the stack with both compose files, then waits (scripts/wait-for-stack.mjs).
# When a service never becomes ready it prints the last 80 log lines of that service and exits
# non-zero - a suite that starts against a half-started stack fails for a reason unrelated to the code.
# `down --volumes` wipes the data; without the flag the volumes survive, which is what makes a second
# run fast. Nothing here touches the default stack: every command names both files explicitly.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.e2e.yml)
ENV_FILE="${E2E_ENV_FILE:-.env.e2e}"
TIMEOUT="${E2E_WAIT_TIMEOUT:-240}"

usage() {
  cat <<'USAGE'
usage: scripts/e2e-stack.sh <command>

  up              render .env.e2e if needed, build and start the overlay, wait for readiness
  down [--volumes] stop the overlay; with --volumes also delete its data
  logs [service]  follow the overlay's logs
  wait            wait for readiness only
  psql-ro         open psql as the read-only role the assertions use
USAGE
}

command="${1:-}"
shift || true

case "$command" in
  up)
    if [ ! -f "$ENV_FILE" ]; then
      node scripts/gen-e2e-env.mjs --profile e2e --out "$ENV_FILE" || exit 1
    fi
    # The services read `.env` through `env_file:` and compose fails the whole project when that file
    # is absent, which it is in a fresh clone: `up` used to stop at "env file .env not found" before
    # validating anything. The overlay's rendered environment is the right content for it, so a missing
    # `.env` is filled from the file this run just rendered, and an existing one is never touched.
    if [ ! -f .env ]; then
      cp "$ENV_FILE" .env || exit 1
    fi
    "${COMPOSE[@]}" --env-file "$ENV_FILE" up -d --build || exit 1
    exec node scripts/wait-for-stack.mjs --timeout "$TIMEOUT"
    ;;
  wait)
    exec node scripts/wait-for-stack.mjs --timeout "$TIMEOUT"
    ;;
  down)
    if [ "${1:-}" = "--volumes" ]; then
      exec "${COMPOSE[@]}" --env-file "$ENV_FILE" down --volumes --remove-orphans
    fi
    exec "${COMPOSE[@]}" --env-file "$ENV_FILE" down --remove-orphans
    ;;
  logs)
    if [ -n "${1:-}" ]; then
      exec "${COMPOSE[@]}" --env-file "$ENV_FILE" logs -f "$1"
    fi
    exec "${COMPOSE[@]}" --env-file "$ENV_FILE" logs -f
    ;;
  psql-ro)
    exec "${COMPOSE[@]}" --env-file "$ENV_FILE" exec -T postgres \
      psql -U wlct_readonly -d "${POSTGRES_DB:-copytrade}" "$@"
    ;;
  *)
    usage
    exit 2
    ;;
esac
