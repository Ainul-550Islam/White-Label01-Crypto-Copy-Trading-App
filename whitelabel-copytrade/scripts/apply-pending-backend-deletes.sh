#!/usr/bin/env bash
# # Removes the files that Batches 01, 03, 05 and 06 meant to delete and that are still in the tree: eighteen backend files, the old custody adapter, and the one admin-web file that stops `next build`.
#
# A ZIP overlay adds and replaces files; it cannot delete them. These deletions therefore never reached main, and
# two repository specs fail while the files exist (exchanges/venue-providers.spec.ts "the duplicate venues/ tree is
# gone", exchanges/no-duplicate-provider-classes.spec.ts).
#
#   apps/api/src/modules/exchanges/venues/*                  byte-identical copies of exchanges/providers/*
#   apps/api/src/modules/auth/step-up/{controller,service,module,dto}
#                                                            the dead stack; the live one is auth/step-up-auth.*
#                                                            plus step-up.guard.ts / require-step-up.decorator.ts,
#                                                            which stay
#   apps/api/src/modules/auth/account-recovery.adapters.ts   replaced by account-recovery-runtime.module.ts
#   apps/api/prisma/rls/batch02_mandatory_rls.json           moved to src/infrastructure/prisma/fixtures/
#   apps/api/src/modules/providers/adapters/custody.adapter.ts
#                                                            replaced by providers/adapters/custody/custody.adapter.ts
#   apps/admin-web/src/middleware.ts                         Next.js refuses an app that has both middleware.ts and proxy.ts;
#                                                            proxy.ts is the request entrypoint
#   services/execution-engine/app/{submission,placement,security,secret_fetcher,credentials}.py
#                                                            superseded by app/orders/*, the app/security/ package
#                                                            and app/exchanges/credentials.py
#
# Every deletion is guarded: the script refuses to run if anything outside the deletion set still imports a file,
# or if the file that replaces one is missing. Nothing in .github/ and no other frontend file is touched.
#
# Usage: bash scripts/apply-pending-backend-deletes.sh
# Safe to run from any directory, safe to run twice, works inside or outside a git work tree.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}/.."

fail() {
  echo "apply-pending-backend-deletes: $*" >&2
  exit 1
}

[[ -d apps/api && -d services/execution-engine ]] || fail "expected apps/api and services/execution-engine under $(pwd)"

declare -a TARGETS=(
  "apps/api/src/modules/exchanges/venues/bybit.provider.ts"
  "apps/api/src/modules/exchanges/venues/okx.provider.ts"
  "apps/api/src/modules/exchanges/venues/kraken.provider.ts"
  "apps/api/src/modules/exchanges/venues/coinbase.provider.ts"
  "apps/api/src/modules/exchanges/venues/venue-providers.spec.ts"
  "apps/api/src/modules/auth/step-up/step-up.controller.ts"
  "apps/api/src/modules/auth/step-up/step-up.service.ts"
  "apps/api/src/modules/auth/step-up/step-up.module.ts"
  "apps/api/src/modules/auth/step-up/step-up.controller.spec.ts"
  "apps/api/src/modules/auth/step-up/step-up.service.spec.ts"
  "apps/api/src/modules/auth/step-up/dto/verify-step-up.dto.ts"
  "apps/api/src/modules/auth/account-recovery.adapters.ts"
  "apps/api/prisma/rls/batch02_mandatory_rls.json"
  "apps/api/src/modules/providers/adapters/custody.adapter.ts"
  "apps/admin-web/src/middleware.ts"
  "services/execution-engine/app/submission.py"
  "services/execution-engine/app/placement.py"
  "services/execution-engine/app/security.py"
  "services/execution-engine/app/secret_fetcher.py"
  "services/execution-engine/app/credentials.py"
)

# --- replacements must exist before the old copies go -------------------------
declare -a REPLACEMENTS=(
  "apps/api/src/modules/exchanges/providers/bybit.provider.ts"
  "apps/api/src/modules/exchanges/providers/okx.provider.ts"
  "apps/api/src/modules/exchanges/providers/kraken.provider.ts"
  "apps/api/src/modules/exchanges/providers/coinbase.provider.ts"
  "apps/api/src/modules/exchanges/providers/venue-providers.spec.ts"
  "apps/api/src/modules/auth/step-up-auth.service.ts"
  "apps/api/src/modules/auth/step-up/step-up.guard.ts"
  "apps/api/src/modules/auth/account-recovery-runtime.module.ts"
  "apps/api/src/infrastructure/prisma/fixtures/batch02_mandatory_rls.json"
  "apps/api/src/modules/providers/adapters/custody/custody.adapter.ts"
  "apps/admin-web/src/proxy.ts"
  "services/execution-engine/app/orders/submission.py"
  "services/execution-engine/app/orders/placement.py"
  "services/execution-engine/app/security/__init__.py"
  "services/execution-engine/app/exchanges/credentials.py"
)
for replacement in "${REPLACEMENTS[@]}"; do
  [[ -f "$replacement" ]] || fail "$replacement is missing; refusing to delete the files it replaces"
done

# --- import audit -------------------------------------------------------------
# audit <extended-regex> <label> <grep -r roots...>: every hit that does not come from a file this script is
# deleting is a live importer.
audit() {
  local pattern="$1" label="$2"
  shift 2
  local hits target
  hits="$(grep -rnE "$pattern" "$@" --include='*.ts' --include='*.tsx' --include='*.py' 2>/dev/null || true)"
  for target in "${TARGETS[@]}"; do
    hits="$(printf '%s\n' "$hits" | grep -vF "${target}:" || true)"
  done
  hits="$(printf '%s\n' "$hits" | sed '/^$/d')"
  if [[ -n "$hits" ]]; then
    printf '%s\n' "$hits" >&2
    fail "$label is still imported; refusing to delete it"
  fi
}

audit "from ['\"][^'\"]*venues/(bybit|okx|kraken|coinbase)\\.provider" 'a venues/ provider' apps/api/src apps/api/test
audit "from ['\"][^'\"]*(step-up\\.(controller|service|module)|verify-step-up\\.dto)['\"]" 'the dead step-up stack' apps/api/src apps/api/test
audit "from ['\"][^'\"]*/middleware['\"]" 'admin-web middleware.ts' apps/admin-web/src
audit "account-recovery\\.adapters" 'account-recovery.adapters' apps/api/src apps/api/test
audit "adapters/custody\\.adapter['\"]" 'the old providers/adapters/custody.adapter.ts' apps/api/src apps/api/test
# A sibling import of the old file: '../custody.adapter' from a sub-directory, './custody.adapter' from adapters/ itself.
# (A './custody.adapter' inside adapters/custody/ is the canonical file and is not matched here.)
audit "from ['\"]\\.\\./custody\\.adapter['\"]" 'the old providers/adapters/custody.adapter.ts' apps/api/src/modules/providers/adapters/compliance apps/api/src/modules/providers/adapters/exchange apps/api/src/modules/providers/adapters/kyc apps/api/src/modules/providers/adapters/notification apps/api/src/modules/providers/adapters/payment apps/api/src/modules/providers/adapters/payout apps/api/src/modules/providers/adapters/custody
if hits="$(grep -nE "from ['\"]\\./custody\\.adapter['\"]" apps/api/src/modules/providers/adapters/*.ts 2>/dev/null | grep -v '/custody\.adapter\.ts:' || true)" && [[ -n "$hits" ]]; then
  printf '%s\n' "$hits" >&2
  fail 'the old providers/adapters/custody.adapter.ts is still imported; refusing to delete it'
fi

# Python: absolute imports anywhere in the service. `app.security` is not audited: app/security/ is a package, so
# the module file app/security.py is shadowed and cannot be imported at all.
ENGINE="services/execution-engine"
audit "from app\\.(submission|placement|secret_fetcher|credentials) import|import app\\.(submission|placement|secret_fetcher|credentials)\\b|from app import (submission|placement|secret_fetcher|credentials)\\b" \
  'a top-level execution-engine module' "$ENGINE/app" "$ENGINE/tests"
# Python: relative imports from the modules that sit directly in app/ (app/exchanges has its own credentials.py).
if hits="$(grep -nE "from \\.(submission|placement|secret_fetcher|credentials) import|from \\. import (submission|placement|secret_fetcher|credentials)\\b" "$ENGINE"/app/*.py 2>/dev/null \
  | grep -vE "/(submission|placement|secret_fetcher|credentials|security)\\.py:" || true)" && [[ -n "$hits" ]]; then
  printf '%s\n' "$hits" >&2
  fail 'a top-level execution-engine module is still imported relatively; refusing to delete it'
fi

# --- deletions ----------------------------------------------------------------
in_git=0
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then in_git=1; fi

removed=0
for target in "${TARGETS[@]}"; do
  if [[ ! -e "$target" ]]; then
    echo "skip (already gone): $target"
    continue
  fi
  if [[ "$in_git" -eq 1 ]] && git ls-files --error-unmatch -- "$target" >/dev/null 2>&1; then
    git rm -q -- "$target"
  else
    rm -f -- "$target"
  fi
  echo "deleted: $target"
  removed=$((removed + 1))
done

for dir in apps/api/src/modules/exchanges/venues apps/api/src/modules/auth/step-up/dto; do
  if [[ -d "$dir" ]] && rmdir "$dir" 2>/dev/null; then
    echo "removed empty directory: $dir"
  fi
done

echo "apply-pending-backend-deletes: ${removed} file(s) removed."
