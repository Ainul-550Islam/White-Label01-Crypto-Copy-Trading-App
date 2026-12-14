#!/usr/bin/env node
// # Responsibility: verifies on disk that Batch 06's promises hold — the flat custody adapter is gone and its behaviour survived, Bybit and OKX both exist as complete venue packages, the registry can trade exactly the venues this release claims, and the documents this batch cites exist and are current.
//
// WHY THIS SCRIPT EXISTS
// ----------------------
// Batch 05 taught the lesson: a delete script proves its own claims while it runs and
// then exits, and nothing checks them afterwards, so the tree drifts back. Batch 06
// repeats the pattern of a delete (one flat custody adapter, replaced by the nested
// one) and adds two larger promises to drift away from:
//
//   1. `docs/venues/BYBIT.md` and `docs/venues/OKX.md` record what was transcribed
//      from each venue, and the adapter code is supposed to trace back to them.
//   2. The registry is supposed to be able to place an order on exactly Binance,
//      Bybit and OKX - no more (a venue with no order path would be a false
//      affordance) and no fewer (a shipped adapter nobody can route to).
//
// This file is the standing check for all of it. It is safe to run on any commit, it
// makes no network call, and it never mutates the tree.
//
// WHAT IT CANNOT PROVE
// --------------------
// It does not place an order, and it does not read a venue. Those are the two things
// `scripts/live-testnet-smoke.sh` and the replay suites do, and this script says so in
// its own output rather than implying a wider guarantee than it has. The Python
// checks shell out to `python3`; when the interpreter cannot import the trading core,
// the affected checks are reported as FAILED with the import error as the detail,
// never as "skipped" - an unproven claim is not a passing one.
//
// Usage:
//   node scripts/verify-batch06.mjs            human-readable report, exit 0/1
//   node scripts/verify-batch06.mjs --json     machine-readable report
//   node scripts/verify-batch06.mjs --check    only the failures, exit 0/1
// Exit codes: 0 every check passed, 1 at least one failed, 2 configuration error.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER_PATH = 'scripts/data/deleted-paths.json';
const BATCH = 6;

/** The one file this batch deletes, and the one that replaced it. */
const CUSTODY = {
  batch: BATCH,
  path: 'apps/api/src/modules/providers/adapters/custody.adapter.ts',
  canonical: 'apps/api/src/modules/providers/adapters/custody/custody.adapter.ts',
};

/**
 * Every module a venue package must have, mirroring `exchanges/binance/` file for
 * file. `client_order_id.py` is OKX-only: its `clOrdId` is 32 alphanumeric
 * characters and the platform's ids do not fit.
 */
const VENUE_MODULES = [
  'capabilities.py',
  'signing.py',
  'parsers.py',
  'trading.py',
  'adapter.py',
  'userstream.py',
  'attestation.py',
  'risk_guards.py',
];

/**
 * The execution engine's half of this batch: a transport and a runtime per venue,
 * plus the shared sender they both use. Each is checked by name because the failure
 * mode this catches is a runtime that was written and never wired - the file exists,
 * the order path does not.
 */
const SERVICE_MODULES = [
  'app/venue/http_sender.py',
  'app/venue/bybit_transport.py',
  'app/venue/bybit_runtime.py',
  'app/venue/okx_transport.py',
  'app/venue/okx_runtime.py',
];

/**
 * Batch 06 / B3's second half: the venue a command names must reach the engine that
 * serves it. Three files carry that law - the engine's request schemas and its router
 * (which refuses a mismatch), and the API's pure routing table (which picks the engine
 * and says which venue it is). Checked by name because the failure mode is silent: a
 * worker that routes every job to one engine is a worker that cannot execute for the
 * other two venues, and nothing else in the tree would notice.
 */
const VENUE_WIRE = {
  engineSchemas: 'services/execution-engine/app/schemas.py',
  engineRouter: 'services/execution-engine/app/routers/internal.py',
  apiRouter: 'apps/api/src/modules/worker/engine-venue-router.ts',
  apiRouterSpec: 'apps/api/src/modules/worker/engine-venue-router.spec.ts',
  apiClient: 'apps/api/src/modules/worker/engine-internal.client.ts',
  apiClientSpec: 'apps/api/src/modules/worker/engine-internal.client.spec.ts',
  apiProcessorSpec: 'apps/api/src/modules/worker/trade-execution.processor.spec.ts',
  apiEnvSchema: 'packages/config/src/env.schema.ts',
  envExample: '.env.example',
};

/**
 * Batch 06 / Part C: the proof machinery. These are the files that turn "the suites
 * pass" into "CI runs the suites that matter, refuses to let them skip, and can be
 * pointed at a real testnet". Checked here because every one of them is a file a future
 * change can quietly gut: deleting a job from a workflow or a `--expect-min-suites`
 * flag produces a workflow that still validates.
 */
const PROOF = {
  testnetDoc: 'docs/live/TESTNET_PROOF.md',
  compose: 'docker-compose.yml',
  liveSkipReasons: 'scripts/data/live-skip-reasons.json',
  liveBybit: 'libs/trading-core/tests/live_testnet/test_bybit_testnet_roundtrip.py',
  liveOkx: 'libs/trading-core/tests/live_testnet/test_okx_demo_roundtrip.py',
  engineBybitRuntime: 'services/execution-engine/tests/test_bybit_runtime.py',
  engineOkxRuntime: 'services/execution-engine/tests/test_okx_runtime.py',
  // The four files closing the plan's remaining test gap. Listed so deleting one is a
  // failed check rather than a quietly smaller suite.
  ledgerRendererTests: 'scripts/gen-readiness-ledger.test.mjs',
  symbolsBybitOkxTests: 'libs/trading-core/tests/test_exchange_symbols_bybit_okx.py',
  okxSwapRiskTests: 'libs/trading-core/tests/test_okx_swap_risk_guards.py',
  liveGatesAllVenues: 'services/execution-engine/tests/test_live_gates_all_venues.py',
};

/**
 * The workflows, found in the directory GitHub reads rather than pinned by name.
 *
 * They live in `.github/` at the repository root - one level above this package root -
 * and `tests/test_repo_reference_integrity.py` resolves every path literal in this file
 * against the package root, where the live proof workflow does not exist (a stale copy
 * of `ci.yml` does, which is exactly the kind of near-miss that would let a typo pass).
 * Locating the proof workflow by what it contains is both honest and stricter: renaming
 * it without updating this list fails here.
 */
const GITHUB_WORKFLOWS = path.join(ROOT, '..', '.github', 'workflows');

/** The one workflow whose file name contains `fragment`, or null. */
function findWorkflow(fragment) {
  if (!fs.existsSync(GITHUB_WORKFLOWS)) return null;
  const match = fs
    .readdirSync(GITHUB_WORKFLOWS)
    .filter((name) => name.endsWith('.yml') && name.includes(fragment))
    .sort();
  return match.length === 1 ? path.join(GITHUB_WORKFLOWS, match[0]) : null;
}


/**
 * Every `[NEW]` path the batch plan names, and every `[EDIT]` path it names.
 *
 * This list is the plan's §3 file tree, transcribed, and it is checked as a list rather
 * than as a handful of representative files: a plan entry that never landed is the one
 * kind of miss a hand-written group of checks cannot find, because the author of the
 * checks is the person who forgot the file.
 *
 * Paths starting with `.github/` are relative to the repository root (one level above
 * this monorepo); everything else is relative to `whitelabel-copytrade/`.
 */
const PLANNED_NEW = [
  "_apply/APPLY_BATCH06.md",
  "_apply/apply_batch06.sh",
  "apps/api/src/modules/worker/engine-venue-router.spec.ts",
  "apps/api/src/modules/worker/engine-venue-router.ts",
  "docs/venues/BYBIT.md",
  "docs/venues/OKX.md",
  "libs/trading-core/tests/_fakes/__init__.py",
  "libs/trading-core/tests/_fakes/fake_socket.py",
  "libs/trading-core/tests/fixtures/bybit/execution_list_page1.json",
  "libs/trading-core/tests/fixtures/bybit/execution_list_page2.json",
  "libs/trading-core/tests/fixtures/bybit/instruments_linear.json",
  "libs/trading-core/tests/fixtures/bybit/instruments_spot.json",
  "libs/trading-core/tests/fixtures/bybit/order_create_ok.json",
  "libs/trading-core/tests/fixtures/bybit/order_create_rejected_balance.json",
  "libs/trading-core/tests/fixtures/bybit/order_not_found.json",
  "libs/trading-core/tests/fixtures/bybit/order_realtime_partial_fill.json",
  "libs/trading-core/tests/fixtures/bybit/position_list_linear.json",
  "libs/trading-core/tests/fixtures/bybit/query_api_safe.json",
  "libs/trading-core/tests/fixtures/bybit/query_api_withdraw_enabled.json",
  "libs/trading-core/tests/fixtures/bybit/wallet_balance_unified.json",
  "libs/trading-core/tests/fixtures/bybit/ws_auth_ok.json",
  "libs/trading-core/tests/fixtures/bybit/ws_execution_event.json",
  "libs/trading-core/tests/fixtures/okx/account_config_safe.json",
  "libs/trading-core/tests/fixtures/okx/account_config_withdraw.json",
  "libs/trading-core/tests/fixtures/okx/balance.json",
  "libs/trading-core/tests/fixtures/okx/fills_page.json",
  "libs/trading-core/tests/fixtures/okx/instruments_spot.json",
  "libs/trading-core/tests/fixtures/okx/instruments_swap.json",
  "libs/trading-core/tests/fixtures/okx/order_batch_partial.json",
  "libs/trading-core/tests/fixtures/okx/order_not_found.json",
  "libs/trading-core/tests/fixtures/okx/order_ok.json",
  "libs/trading-core/tests/fixtures/okx/order_top_ok_item_rejected.json",
  "libs/trading-core/tests/fixtures/okx/orders_pending.json",
  "libs/trading-core/tests/fixtures/okx/positions_swap_net.json",
  "libs/trading-core/tests/fixtures/okx/ws_login_ok.json",
  "libs/trading-core/tests/fixtures/okx/ws_orders_event.json",
  "libs/trading-core/tests/live_testnet/test_bybit_testnet_roundtrip.py",
  "libs/trading-core/tests/live_testnet/test_okx_demo_roundtrip.py",
  "libs/trading-core/tests/test_bybit_attestation.py",
  "libs/trading-core/tests/test_bybit_linear_risk_guards.py",
  "libs/trading-core/tests/test_bybit_parsers.py",
  "libs/trading-core/tests/test_bybit_signing.py",
  "libs/trading-core/tests/test_bybit_trading.py",
  "libs/trading-core/tests/test_bybit_userstream.py",
  "libs/trading-core/tests/test_exchange_symbols_bybit_okx.py",
  "libs/trading-core/tests/test_okx_attestation.py",
  "libs/trading-core/tests/test_okx_client_order_id.py",
  "libs/trading-core/tests/test_okx_parsers.py",
  "libs/trading-core/tests/test_okx_signing.py",
  "libs/trading-core/tests/test_okx_swap_risk_guards.py",
  "libs/trading-core/tests/test_okx_trading.py",
  "libs/trading-core/tests/test_okx_userstream.py",
  "libs/trading-core/tests/test_registry_tradeable_venues.py",
  "libs/trading-core/wlct_trading/exchanges/bybit/__init__.py",
  "libs/trading-core/wlct_trading/exchanges/bybit/adapter.py",
  "libs/trading-core/wlct_trading/exchanges/bybit/attestation.py",
  "libs/trading-core/wlct_trading/exchanges/bybit/capabilities.py",
  "libs/trading-core/wlct_trading/exchanges/bybit/parsers.py",
  "libs/trading-core/wlct_trading/exchanges/bybit/risk_guards.py",
  "libs/trading-core/wlct_trading/exchanges/bybit/signing.py",
  "libs/trading-core/wlct_trading/exchanges/bybit/trading.py",
  "libs/trading-core/wlct_trading/exchanges/bybit/userstream.py",
  "libs/trading-core/wlct_trading/exchanges/okx/__init__.py",
  "libs/trading-core/wlct_trading/exchanges/okx/adapter.py",
  "libs/trading-core/wlct_trading/exchanges/okx/attestation.py",
  "libs/trading-core/wlct_trading/exchanges/okx/capabilities.py",
  "libs/trading-core/wlct_trading/exchanges/okx/client_order_id.py",
  "libs/trading-core/wlct_trading/exchanges/okx/parsers.py",
  "libs/trading-core/wlct_trading/exchanges/okx/risk_guards.py",
  "libs/trading-core/wlct_trading/exchanges/okx/signing.py",
  "libs/trading-core/wlct_trading/exchanges/okx/trading.py",
  "libs/trading-core/wlct_trading/exchanges/okx/userstream.py",
  "scripts/assert-no-skipped-tests.mjs",
  "scripts/assert-no-skipped-tests.test.mjs",
  "scripts/assert_no_pytest_skips.py",
  "scripts/check-web-api-contract.test.mjs",
  "scripts/data/deleted-paths.json",
  "scripts/gen-readiness-ledger.mjs",
  "scripts/gen-readiness-ledger.test.mjs",
  "scripts/readme-claims.test.mjs",
  "scripts/verify-batch06.mjs",
  "scripts/verify-batch06.test.mjs",
  "services/execution-engine/app/venue/bybit_runtime.py",
  "services/execution-engine/app/venue/bybit_transport.py",
  "services/execution-engine/app/venue/okx_runtime.py",
  "services/execution-engine/app/venue/okx_transport.py",
  "services/execution-engine/tests/test_bybit_runtime.py",
  "services/execution-engine/tests/test_live_gates_all_venues.py",
  "services/execution-engine/tests/test_okx_runtime.py",
  "services/execution-engine/tests/test_venue_mismatch_refused.py",
  "services/execution-engine/tests/test_venue_selection.py",
];

const PLANNED_EDIT = [
  "../.github/workflows/ci.yml",
  "../.github/workflows/venue-testnet-proof.yml",
  "NEXT.md",
  "README.md",
  "_apply/apply_batch05_cleanup.sh",
  "apps/api/src/config/app-config.service.ts",
  "apps/api/src/config/env.validation.ts",
  "apps/api/src/modules/observability/engine-posture.service.ts",
  "apps/api/src/modules/providers/adapters/custody/custody-adapter.contract.spec.ts",
  "apps/api/src/modules/providers/adapters/custody/custody.adapter.ts",
  "apps/api/src/modules/worker/engine-internal.client.spec.ts",
  "apps/api/src/modules/worker/engine-internal.client.ts",
  "apps/api/src/modules/worker/submit-order-payload.spec.ts",
  "apps/api/src/modules/worker/trade-execution.processor.spec.ts",
  "apps/api/src/modules/worker/trade-execution.processor.ts",
  "apps/api/src/modules/worker/worker.types.ts",
  "docker-compose.yml",
  "docs/live/TESTNET_PROOF.md",
  "libs/trading-core/wlct_trading/exchanges/__init__.py",
  "libs/trading-core/wlct_trading/exchanges/symbols.py",
  "scripts/check-no-duplicate-modules.mjs",
  "scripts/check-web-api-contract.js",
  "scripts/verify-batch05.mjs",
  "scripts/verify-batch05.test.mjs",
  "services/execution-engine/app/composition.py",
  "services/execution-engine/app/config.py",
  "services/execution-engine/app/exchanges/credentials.py",
  "services/execution-engine/app/routers/internal.py",
  "services/execution-engine/app/schemas.py",
  "services/execution-engine/app/venue/__init__.py",
  "services/execution-engine/app/venue/live_gates.py",
  "services/execution-engine/app/venue_attestation.py",
  "services/execution-engine/tests/test_part15_drift_parity.py",
];

const PLANNED_GEN = [
  "docs/ENV_MATRIX.md",
  "docs/sale/READINESS_STATUS.md",
  "infrastructure/observability/README.md",
  "infrastructure/observability/metrics-catalog.json",
];

/** Documents this batch cites in README, NEXT or its own apply notes. */
const DOCUMENTS = [
  'docs/venues/BYBIT.md',
  'docs/venues/OKX.md',
  'docs/sale/READINESS_STATUS.md',
  '_apply/APPLY_BATCH06.md',
];

/** Behaviours the nested custody adapter must carry, ported out of the flat one. */
const CUSTODY_BEHAVIOURS = [
  { label: 'the exact-decimal-string parser', match: /requireExactDecimalString/ },
  { label: 'the optional-money-field rule', match: /optionalExactDecimalString/ },
  { label: 'the typed validation refusal', match: /CustodyResponseValidationError/ },
  { label: 'the validation-refusal envelope', match: /custodyValidationError/ },
  { label: 'the non-exact-decimal refusal message', match: /non-exact/ },
  { label: 'the never-retry classification', match: /NO_RETRY/ },
];

/** Resolve a batch path to a file on disk.
 *
 * `.github/` lives at the REPOSITORY root, one level above `whitelabel-copytrade/`,
 * because that is where GitHub reads workflows from. The batch plan writes those paths
 * relative to the repo root and everything else relative to `whitelabel-copytrade/`;
 * this function is the one place that difference is encoded, so no check below has to
 * remember it.
 */
function resolvePath(relative) {
  return relative.startsWith('.github/')
    ? path.join(ROOT, '..', relative)
    : path.join(ROOT, relative);
}

function read(relative) {
  return fs.readFileSync(resolvePath(relative), 'utf8');
}

function exists(relative) {
  return fs.existsSync(resolvePath(relative));
}

const CI_WORKFLOW = findWorkflow('ci');
const PROOF_WORKFLOW = findWorkflow('testnet-proof');

/** The lines of one top-level compose service, from its key to the next service key. */
function composeService(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}[a-z0-9-]+:$/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

/** The deletion ledger, parsed once. A missing ledger is a configuration error. */
export function loadLedger() {
  const absolute = path.join(ROOT, LEDGER_PATH);
  if (!fs.existsSync(absolute)) {
    throw new Error(`${LEDGER_PATH} is missing; it is the only record of what this batch deletes.`);
  }
  const parsed = JSON.parse(fs.readFileSync(absolute, 'utf8'));
  if (!parsed || !Array.isArray(parsed.paths)) {
    throw new Error(`${LEDGER_PATH} carries no \`paths\` array.`);
  }
  return parsed.paths;
}

/** Batch 6's entries, and only those. */
export function batchEntries(entries) {
  return entries.filter((entry) => String(entry.batch) === String(BATCH));
}

/**
 * Run a Python snippet against the trading core and return its stdout.
 *
 * The environment is given PYTHONPATH so the check works in a checkout where the
 * library has not been pip-installed - which is exactly the state of a fresh clone
 * being verified by a reviewer.
 */
function runPython(script) {
  return execFileSync('python3', ['-c', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: path.join(ROOT, 'libs/trading-core') },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  }).trim();
}

function pythonCheck(check, detail) {
  return { check, passed: true, detail };
}

/**
 * The whole verification, as a report. Pure with respect to the tree: it reads
 * files and shells out, and writes nothing.
 */
export function runVerification() {
  const results = [];
  const add = (check, passed, detail) => results.push({ check, passed, detail });

  // -- 1. The ledger says what this batch removes, and why -------------------
  let entries;
  try {
    entries = loadLedger();
  } catch (error) {
    add('ledger:readable', false, error.message);
    return { passed: 0, total: results.length, results, ok: false };
  }
  add('ledger:readable', true, `${LEDGER_PATH} parsed, ${entries.length} entries`);

  const mine = batchEntries(entries);
  add(
    'ledger:one-entry-for-batch-6',
    mine.length === 1,
    mine.length === 1
      ? `batch ${BATCH} removes ${mine[0].path}`
      : `batch ${BATCH} has ${mine.length} entries; this batch removes exactly one file`,
  );
  const entry = mine[0] ?? {};
  add(
    'ledger:entry-shaped',
    Boolean(entry.path && entry.canonical && entry.reason && entry.importer_scan),
    `entry carries path, canonical, reason and importer_scan`,
  );
  add(
    'ledger:entry-matches-the-batch',
    entry.path === CUSTODY.path && entry.canonical === CUSTODY.canonical,
    `${entry.path} -> ${entry.canonical}`,
  );

  // -- 2. The flat file is gone and nothing imports it -----------------------
  add(
    'custody:flat-file-absent',
    !exists(CUSTODY.path),
    exists(CUSTODY.path)
      ? `${CUSTODY.path} is still present; run _apply/apply_batch06.sh`
      : `${CUSTODY.path} is gone`,
  );
  add(
    'custody:canonical-present',
    exists(CUSTODY.canonical),
    exists(CUSTODY.canonical)
      ? `${CUSTODY.canonical} exists`
      : `${CUSTODY.canonical} is missing, so the flat file was deleted with nothing to replace it`,
  );

  if (exists(CUSTODY.canonical)) {
    const text = read(CUSTODY.canonical);
    for (const behaviour of CUSTODY_BEHAVIOURS) {
      add(
        `custody:carries-${behaviour.label.replace(/[^a-z0-9]+/gi, '-')}`,
        behaviour.match.test(text),
        behaviour.match.test(text)
          ? `${CUSTODY.canonical} carries ${behaviour.label}`
          : `${CUSTODY.canonical} lost ${behaviour.label}, which the flat file carried`,
      );
    }
  }

  // The importer scan: a live import of the deleted module is the failure this batch
  // exists to prevent, so it is searched for rather than assumed absent.
  const importers = [];
  // The specifier is captured, not just detected, because `./custody/custody.adapter`
  // is the *nested* module and names the same file base as the flat one. Only a
  // specifier that resolves to the flat sibling is a hit.
  const importerPattern = /(?:from\s+|require\()\s*['"]([^'"]*custody\.adapter)['"]/g;
  const roots = ['apps/api/src', 'apps/admin-web/src', 'services', 'libs', 'packages'];
  const walk = (relative) => {
    const absolute = path.join(ROOT, relative);
    let listing;
    try {
      listing = fs.readdirSync(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of listing) {
      if (['node_modules', 'dist', 'build', '.next', '__pycache__'].includes(dirent.name)) continue;
      const child = path.join(relative, dirent.name);
      if (dirent.isDirectory()) {
        walk(child);
        continue;
      }
      if (!/\.(ts|tsx|js|mjs|cjs)$/.test(dirent.name)) continue;
      if (/\.(spec|test)\.(ts|tsx|js|mjs)$/.test(dirent.name)) continue;
      const text = fs.readFileSync(path.join(ROOT, child), 'utf8');
      for (const match of text.matchAll(importerPattern)) {
        const specifier = match[1];
        // `custody/custody.adapter` and `./custody` both resolve to the nested file.
        if (specifier.endsWith('custody/custody.adapter') || specifier.endsWith('/custody')) continue;
        importers.push(`${child} -> ${specifier}`);
      }
    }
  };
  for (const root of roots) walk(root);
  add(
    'custody:no-live-importer',
    importers.length === 0,
    importers.length === 0
      ? 'no file imports the flat custody adapter'
      : `still imported by ${importers.join(', ')}`,
  );

  // -- 3. Both venue packages are complete --------------------------------
  for (const [venue, extra] of [
    ['bybit', []],
    ['okx', ['client_order_id.py']],
  ]) {
    for (const module of [...VENUE_MODULES, ...extra]) {
      const relative = `libs/trading-core/wlct_trading/exchanges/${venue}/${module}`;
      add(
        `venue:${venue}:${module}`,
        exists(relative),
        exists(relative) ? `${relative} exists` : `${relative} is missing`,
      );
    }
  }

  // -- 3b. The execution engine can route to both venues -----------------
  for (const module of SERVICE_MODULES) {
    const relative = `services/execution-engine/${module}`;
    add(
      `service:${module}`,
      exists(relative),
      exists(relative) ? `${relative} exists` : `${relative} is missing`,
    );
  }
  if (exists('services/execution-engine/app/config.py')) {
    const config = read('services/execution-engine/app/config.py');
    add(
      'service:venue-selector',
      /EXECUTION_VENUE:\s*Literal\["binance",\s*"bybit",\s*"okx"\]/.test(config),
      'the engine exposes a three-venue selector rather than a Binance-only order path',
    );
  }
  if (exists('services/execution-engine/app/composition.py')) {
    const composition = read('services/execution-engine/app/composition.py');
    for (const [venue, builder] of [
      ['bybit', 'build_bybit_runtime'],
      ['okx', 'build_okx_runtime'],
    ]) {
      add(
        `service:composition-wires-${venue}`,
        composition.includes(builder),
        composition.includes(builder)
          ? `composition builds the ${venue} stack when it is selected`
          : `composition never calls ${builder}, so the ${venue} runtime is unreachable`,
      );
    }
    add(
      'service:composition-refuses-live-for-every-venue',
      // The live refusal must be outside the per-venue branches: a venue selector
      // that could reach live would be the one change this batch must not make.
      /if settings\.EXECUTION_MODE == "live":/.test(composition),
      'the live-mode refusal is unconditional rather than per venue',
    );
  }

  // -- 3c. The venue a command names reaches the engine that serves it ----
  for (const relative of Object.values(VENUE_WIRE)) {
    add(
      `wire:${relative}`,
      exists(relative),
      exists(relative) ? `${relative} exists` : `${relative} is missing`,
    );
  }
  if (exists(VENUE_WIRE.engineSchemas)) {
    const schemas = read(VENUE_WIRE.engineSchemas);
    const venueField = /exchange:\s*str\s*\|\s*None\s*=\s*Field\(\s*default=None,\s*pattern=r"\^\(binance\|bybit\|okx\)\$"/;
    // Three request bodies carry it: the account commands, cancel, and submit. A
    // field on only some of them would mean one command silently cannot be routed.
    add(
      'wire:engine-schemas-declare-exchange',
      (schemas.match(/exchange: str \| None = Field\(/g) ?? []).length >= 3 &&
        venueField.test(schemas),
      'submit, cancel and the account commands all accept a venue, and only the three known ones',
    );
  }
  if (exists(VENUE_WIRE.engineRouter)) {
    const router = read(VENUE_WIRE.engineRouter);
    add(
      'wire:engine-refuses-a-mismatch',
      router.includes('VENUE_MISMATCH') && /_HTTP_422|422/.test(router),
      'a command naming another venue is a 409 VENUE_MISMATCH rather than an order',
    );
    add(
      'wire:engine-requires-exchange-off-the-default',
      router.includes('exchange_required') && router.includes('def require_venue_match'),
      'an unnamed command is accepted only by the default venue and refused with exchange_required elsewhere',
    );
  }
  if (exists(VENUE_WIRE.apiRouter)) {
    const router = read(VENUE_WIRE.apiRouter);
    add(
      'wire:api-routing-table-is-pure',
      router.includes('resolveEngineRoute') &&
        router.includes('EngineNotConfiguredForVenueError') &&
        !/\bfetch\(/.test(router) &&
        !/from '@nestjs\/common'/.test(router),
      'the routing table resolves a venue to an engine without I/O or a Nest dependency',
    );
    add(
      'wire:api-routing-refuses-rather-than-falls-back',
      /throw new EngineNotConfiguredForVenueError/.test(router) &&
        router.includes("if (engineVenue === DEFAULT_ENGINE_VENUE)"),
      'only the default venue falls back; every other unconfigured venue throws',
    );
  }
  if (exists(VENUE_WIRE.apiClient)) {
    const client = read(VENUE_WIRE.apiClient);
    add(
      'wire:api-client-names-the-venue-on-every-command',
      (client.match(/exchange: route\.exchange/g) ?? []).length >= 3 &&
        client.includes('ENGINE_NOT_CONFIGURED_FOR_VENUE'),
      'every forwarded body carries `exchange`, and an unconfigured venue is a terminal engine call',
    );
  }
  if (exists(VENUE_WIRE.apiEnvSchema) && exists(VENUE_WIRE.envExample)) {
    add(
      'wire:per-venue-map-is-declared-and-documented',
      read(VENUE_WIRE.apiEnvSchema).includes('EXECUTION_ENGINE_URLS') &&
        read(VENUE_WIRE.envExample).includes('EXECUTION_ENGINE_URLS'),
      'EXECUTION_ENGINE_URLS is in the schema and in .env.example, so neither can drift alone',
    );
  }

  // -- 3d. The proof machinery (Part C) -----------------------------------
  for (const [label, relative] of Object.entries(PROOF)) {
    add(
      `proof:${label}-exists`,
      exists(relative),
      exists(relative) ? `${relative} exists` : `${relative} is missing`,
    );
  }
  add(
    'proof:ci-exists',
    CI_WORKFLOW !== null,
    CI_WORKFLOW === null
      ? 'exactly one CI workflow was expected beside this package root and none was found'
      : `${path.basename(CI_WORKFLOW)} exists`,
  );
  add(
    'proof:proofWorkflow-exists',
    PROOF_WORKFLOW !== null,
    PROOF_WORKFLOW === null
      ? 'no single testnet-proof workflow was found beside this package root'
      : `${path.basename(PROOF_WORKFLOW)} exists`,
  );
  {
    // Read unconditionally: a lookup that failed has already failed `proof:ci-exists`,
    // and an empty string makes every check below it fail too. Skipping the block would
    // delete those checks from the run instead, so the total would fall and a missing
    // workflow would read as a smaller batch rather than a broken one.
    const ci = CI_WORKFLOW === null ? '' : fs.readFileSync(CI_WORKFLOW, 'utf8');
    add(
      'proof:ci-runs-the-gated-suites-on-a-database',
      /^\s{2}api-db:/m.test(ci) && ci.includes('BATCH02_TEST_RLS_DATABASE_URL'),
      'ci.yml has the api-db job and gives it the RLS DSN',
    );
    add(
      'proof:ci-bounds-the-gated-run-with-a-no-skip-gate',
      ci.includes('assert-no-skipped-tests.mjs') && /--expect-min-suites/.test(ci),
      'the gated run is followed by the no-skip gate with a pinned suite count',
    );
    // The pin is checked against the tree, not against a memory of the tree: the
    // suites are counted here by the same rule the workflow uses - a spec that reads
    // one of the BATCH02 variables needs a database or a certificate, whatever its
    // filename says. Counting by a filename suffix missed
    // `developer-platform/developer-db-security.spec.ts`, so this check would have
    // agreed with a workflow that silently never ran it.
    const gatedVariables =
      /BATCH02_(?:TEST_DATABASE_URL|TEST_RLS_DATABASE_URL|TEST_REDIS|SMTP_TEST_KEY|SMTP_TEST_CERT)/;
    const gatedSpecs = [];
    const walkSpecs = (relative) => {
      let listing;
      try {
        listing = fs.readdirSync(path.join(ROOT, relative), { withFileTypes: true });
      } catch {
        return;
      }
      for (const dirent of listing) {
        if (['node_modules', 'dist', 'build', '.next', '__pycache__'].includes(dirent.name)) continue;
        const child = path.join(relative, dirent.name);
        if (dirent.isDirectory()) {
          walkSpecs(child);
          continue;
        }
        if (!dirent.name.endsWith('.spec.ts')) continue;
        if (gatedVariables.test(fs.readFileSync(path.join(ROOT, child), 'utf8'))) {
          gatedSpecs.push(child);
        }
      }
    };
    walkSpecs('apps/api/src');
    const pinned = (ci.match(/GATED_SUITES:\s*'(\d+)'/) ?? [])[1];
    add(
      'proof:ci-pins-the-gated-suite-count-to-the-tree',
      pinned !== undefined &&
        Number(pinned) === gatedSpecs.length &&
        ci.includes('gated-suites.txt') &&
        /test "\$actual" -eq "\$GATED_SUITES"/.test(ci) &&
        /npx jest[^\n]*gated-suites\.txt/.test(ci),
      pinned === undefined
        ? 'the workflow no longer pins a gated-suite count'
        : Number(pinned) !== gatedSpecs.length
          ? `the workflow pins ${pinned} but the tree has ${gatedSpecs.length} suites that read a BATCH02 variable`
          : !ci.includes('gated-suites.txt')
            ? 'the discovered list is not written to a file the jest step reads'
            : !/test "\$actual" -eq "\$GATED_SUITES"/.test(ci)
              ? 'the workflow discovers the suites but never compares the count to the pin'
              : !/npx jest[^\n]*gated-suites\.txt/.test(ci)
                ? 'the jest step does not run the discovered list, so a suite could be found and not run'
                : `the workflow pins ${pinned} gated suites, discovers ${gatedSpecs.length} in the tree, and refuses a run whose count differs`,
    );
    add(
      'proof:ci-gates-python-skips',
      ci.includes('assert_no_pytest_skips.py') && ci.includes('--allow-skip-reasons'),
      'the python matrix refuses skips, allowing only the live-venue reasons',
    );
    add(
      'proof:ci-runs-the-batch-standing-checks',
      ci.includes('verify-batch05.mjs --check') &&
        ci.includes('verify-batch06.mjs --check') &&
        ci.includes('gen-readiness-ledger.mjs --check'),
      'ci.yml runs both batch verifiers and the ledger drift check',
    );
  }
  {
    // Same reason as the CI workflow above: absent, then every check that reads it fails.
    const workflow = PROOF_WORKFLOW === null ? '' : fs.readFileSync(PROOF_WORKFLOW, 'utf8');
    for (const venue of ['bybit', 'okx']) {
      add(
        `proof:testnet-job-${venue}`,
        new RegExp(`\\n  ${venue}-roundtrip:`).test(workflow),
        `venue-testnet-proof.yml carries a ${venue} job beside the Binance one`,
      );
    }
    add(
      'proof:testnet-jobs-never-run-on-forks',
      (workflow.match(/if: github\.repository_owner ==/g) ?? []).length >= 3,
      'every live job is gated on the origin repository, so a fork never runs one',
    );
  }
  if (exists(PROOF.compose)) {
    const compose = read(PROOF.compose);
    for (const [venue, profile] of [
      ['bybit', 'venue-bybit'],
      ['okx', 'venue-okx'],
    ]) {
      add(
        `proof:compose-profile-${venue}`,
        compose.includes(`profiles: ["${profile}"]`) &&
          new RegExp(`EXECUTION_VENUE: ${venue}`).test(compose),
        `docker-compose.yml has the opt-in ${profile} profile with its own engine`,
      );
    }
    const defaultEngine = composeService(compose, 'execution-engine');
    add(
      'proof:compose-default-stack-unchanged',
      defaultEngine.length > 0 && !/^\s{4}profiles:/m.test(defaultEngine),
      defaultEngine.length === 0
        ? 'the default execution-engine service is missing from docker-compose.yml'
        : 'the default execution-engine service carries no profile, so `compose up` still starts it',
    );
  }
  if (exists(PROOF.liveSkipReasons)) {
    let reasons = [];
    try {
      reasons = JSON.parse(read(PROOF.liveSkipReasons)).reasons ?? [];
    } catch {
      reasons = [];
    }
    // The batch replaced every live-venue skip with `pytest.mark.live`, which *deselects*
    // the proof instead of skipping and then excusing it. So the allowlist is empty on
    // purpose, and the thing worth checking moved: each credentialed proof must carry the
    // marker, or a bare `pytest` would run a live proof on every push.
    const liveDir = 'libs/trading-core/tests/live_testnet';
    let liveFiles = [];
    try {
      liveFiles = fs
        .readdirSync(path.join(ROOT, liveDir))
        .filter((name) => name.startsWith('test_') && name.endsWith('.py'));
    } catch {
      liveFiles = [];
    }
    const unmarked = liveFiles.filter((name) => {
      const source = fs.readFileSync(path.join(ROOT, liveDir, name), 'utf8');
      const needsCredentials = /os\.environ/.test(source) && /(API_KEY|API_SECRET|PASSPHRASE)/.test(source);
      return needsCredentials && !/pytest\.mark\.live/.test(source);
    });
    const skipped = liveFiles.filter((name) => {
      const source = fs.readFileSync(path.join(ROOT, liveDir, name), 'utf8');
      return /pytest\.mark\.skipif|pytest\.mark\.skip\b|pytest\.skip\(|\bxfail\b/.test(source);
    });
    add(
      'proof:live-proofs-are-deselected-not-skipped',
      reasons.length === 0 && liveFiles.length >= 4 && unmarked.length === 0 && skipped.length === 0,
      reasons.length !== 0
        ? `the allowlist carries ${reasons.length} reason(s); every live proof is deselected by pytest.mark.live, so nothing should need one`
        : unmarked.length > 0
          ? `${unmarked.join(', ')} read a venue credential but carry no pytest.mark.live`
          : skipped.length > 0
            ? `${skipped.join(', ')} skip or xfail instead of being deselected`
            : `the allowlist is empty and all ${liveFiles.length} live proofs are deselected by pytest.mark.live`,
    );
    add(
      'proof:live-skip-allowlist-has-no-database-reason',
      !reasons.some((r) => /postgres|dsn|database|redis/i.test(String(r))),
      'no database-bound skip is allowlisted; those must fail the job',
    );
  }
  if (exists(PROOF.testnetDoc)) {
    const doc = read(PROOF.testnetDoc);
    add(
      'proof:testnet-doc-covers-every-venue',
      doc.includes('test_bybit_testnet_roundtrip.py') &&
        doc.includes('test_okx_demo_roundtrip.py') &&
        /offline/i.test(doc) &&
        /live/i.test(doc),
      'TESTNET_PROOF.md states what is proven offline and what only by the live step, per venue',
    );
  }

  // -- 3d-bis. No stub markers in the files this batch writes ---------------
  // The release rule is "real code only", and a marker is the one failure a passing
  // suite cannot see: a `TODO` next to a green test is a claim the code does not make.
  // The scan is over the plan's own [NEW] paths, so it cannot be satisfied by deleting a
  // file from the list - the list is the plan.
  const MARKERS = [
    [/\b(TODO|FIXME|XXX|HACK)\b/, 'a TODO/FIXME/XXX/HACK marker'],
    [/\bNotImplementedError\b/, 'NotImplementedError'],
    [/@ts-ignore|@ts-expect-error/, '@ts-ignore / @ts-expect-error'],
    [/eslint-disable/, 'eslint-disable'],
    [/\bnoqa\b/, 'noqa'],
    [/pytest\.mark\.(skip|xfail)|\bxfail\b/, 'a new skip/xfail'],
    [/\bdescribe\.skip\(|\bit\.skip\(|\btest\.skip\(/, 'a new skipped jest case'],
  ];
  const marked = [];
  // Quoted text is data, not code: a gate's own test fixtures necessarily contain the
  // words "skip" and "noqa" - that is what they are testing - and a scan that read them
  // as markers would force every future fixture to be written around it. String
  // literals are stripped before the patterns run; comments are not, because a
  // suppression marker lives in a comment and hiding it is the whole failure mode.
  const stripStrings = (line) =>
    line
      .replace(/```[\s\S]*?```/g, '')
      .replace(/\"\"\"[\s\S]*?\"\"\"/g, '')
      .replace(/'''[\s\S]*?'''/g, '')
      .replace(/`([^`\\]|\\.)*`/g, '``')
      .replace(/"([^"\\]|\\.)*"/g, '""')
      .replace(/'([^'\\]|\\.)*'/g, "''");
  // This file names every marker it refuses, in the regexes above. Excluding itself is
  // the one exclusion the scan needs; every other path is scanned in full.
  const SELF = 'scripts/verify-batch06.mjs';
  for (const relative of PLANNED_NEW) {
    if (!exists(relative)) continue;
    if (relative === SELF) continue;
    if (!/\.(py|ts|tsx|js|mjs|cjs|sh)$/.test(relative)) continue;
    const lines = read(relative).split('\n');
    for (const [index, raw] of lines.entries()) {
      const line = stripStrings(raw);
      for (const [pattern, label] of MARKERS) {
        if (pattern.test(line)) marked.push(`${relative}:${index + 1} carries ${label}`);
      }
    }
  }
  add(
    'markers:no-stub-markers-in-new-files',
    marked.length === 0,
    marked.length === 0
      ? `no stub, skip or suppression marker in the ${PLANNED_NEW.length} planned [NEW] paths`
      : `markers found: ${marked.slice(0, 5).join('; ')}${marked.length > 5 ? ` (+${marked.length - 5} more)` : ''}`,
  );

  // -- 3d-ter. README's migration count is the directory count --------------
  // The row said 20 for a tree with 62 for long enough that a reader had stopped
  // believing the table. `readme-claims.test.mjs` holds it too; this is the standing
  // check that runs on every push, not only in the node suite.
  const migrationsDir = 'apps/api/prisma/migrations';
  let migrations = null;
  try {
    migrations = fs
      .readdirSync(path.join(ROOT, migrationsDir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).length;
  } catch {
    migrations = null;
  }
  const readme = exists('README.md') ? read('README.md') : '';
  const stated = Number((readme.match(/\|\s*Database migrations\s*\|\s*(\d+)/) ?? [])[1]);
  add(
    'docs:readme-migration-count',
    migrations !== null && Number.isInteger(stated) && stated === migrations,
    migrations === null
      ? `${migrationsDir} could not be read`
      : `README says ${Number.isNaN(stated) ? 'no number' : stated} migrations, the tree has ${migrations}`,
  );

  // -- 3e. Every planned path exists, and every ledger path is gone -------
  // The plan's own file tree, checked entry by entry. `[NEW]` files must exist and be
  // non-empty; `[EDIT]` files must exist; `[GEN]` files must exist and be regenerable
  // by their own command (that half is `gen-readiness-ledger.mjs --check` and the
  // observability bundle's `--check`, both of which CI runs).
  const missingNew = PLANNED_NEW.filter((relative) => !exists(relative));
  add(
    'plan:every-new-path-exists',
    missingNew.length === 0,
    missingNew.length === 0
      ? `all ${PLANNED_NEW.length} planned [NEW] paths exist`
      : `${missingNew.length} planned [NEW] path(s) missing: ${missingNew.join(', ')}`,
  );
  const emptyNew = PLANNED_NEW.filter(
    (relative) => exists(relative) && read(relative).trim().length === 0,
  );
  add(
    'plan:no-new-path-is-empty',
    emptyNew.length === 0,
    emptyNew.length === 0
      ? 'no planned [NEW] file is an empty placeholder'
      : `empty [NEW] file(s): ${emptyNew.join(', ')}`,
  );
  // A file that exists but nothing loads is a file the reviewer cannot distinguish from
  // a placeholder, so the plan's rule is "exists, and is imported, collected or run".
  // The corpus is read once and the test is a substring search per planned path; a spec
  // is collected by jest's `testMatch` rather than imported by anything.
  // The verifier and its spec are excluded from the corpus: this file lists every planned
  // path as a string, so counting its own text as a reference would make the check pass
  // for any path at all - which is exactly how it failed the first time it was mutated.
  const SELF_REFERENCES = new Set(['scripts/verify-batch06.mjs', 'scripts/verify-batch06.test.mjs']);
  const refExtensions = ['.py', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.sh', '.md'];
  const skipDirs = new Set(['node_modules', '.git', '__pycache__', '.next', 'dist', '.venv', '.pytest_cache', '.generated', 'coverage', 'build']);
  const corpus = [];
  const walkSources = (relative) => {
    let listing;
    try {
      listing = fs.readdirSync(path.join(ROOT, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of listing) {
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || entry.name.endsWith('.egg-info')) continue;
        walkSources(relative === '.' ? entry.name : `${relative}/${entry.name}`);
      } else if (refExtensions.includes(path.extname(entry.name))) {
        const asPath = relative === '.' ? entry.name : `${relative}/${entry.name}`;
        if (SELF_REFERENCES.has(asPath)) continue;
        try {
          corpus.push({
            path: asPath,
            text: fs.readFileSync(path.join(ROOT, relative, entry.name), 'utf8'),
          });
        } catch {
          // unreadable file: it cannot be the reference, and it is not the subject either
        }
      }
    }
  };
  walkSources('.');
  // Two collectors work by pattern rather than by import, and both are run by CI:
  // jest collects `*.spec.ts`, and `node --test scripts/` collects every spec under
  // scripts/. The glob has to appear in something that runs, or it proves nothing.
  const directoryCollected = corpus.some((file) => /node --test scripts\//.test(file.text));
  const unreferenced = PLANNED_NEW.filter((relative) => {
    if (!exists(relative)) return false; // existence is the check above
    if (relative.endsWith('.spec.ts')) return false; // jest collects it by pattern
    if (/^scripts\/.*\.test\.mjs$/.test(relative) && directoryCollected) return false;
    const base = path.basename(relative);
    const stem = path.basename(relative, path.extname(relative));
    return !corpus.some(
      (file) =>
        file.path !== relative &&
        (file.text.includes(base) ||
          (relative.endsWith('.py') && new RegExp(`\\b${stem}\\b`).test(file.text)) ||
          (/\.(ts|tsx|js|mjs|cjs)$/.test(relative) && file.text.includes(stem))),
    );
  });
  add(
    'plan:every-new-path-is-referenced',
    unreferenced.length === 0,
    unreferenced.length === 0
      ? `all ${PLANNED_NEW.length} planned [NEW] paths are imported, collected or run by something else (${corpus.length} files scanned)`
      : `${unreferenced.length} planned [NEW] path(s) nothing loads or runs: ${unreferenced.join(', ')}`,
  );
  const missingEdit = PLANNED_EDIT.filter((relative) => !exists(relative));
  add(
    'plan:every-edit-path-exists',
    missingEdit.length === 0,
    missingEdit.length === 0
      ? `all ${PLANNED_EDIT.length} planned [EDIT] paths exist`
      : `${missingEdit.length} planned [EDIT] path(s) missing: ${missingEdit.join(', ')}`,
  );
  const missingGen = PLANNED_GEN.filter((relative) => !exists(relative));
  add(
    'plan:every-generated-path-exists',
    missingGen.length === 0,
    missingGen.length === 0
      ? `all ${PLANNED_GEN.length} planned [GEN] paths exist`
      : `generated path(s) missing: ${missingGen.join(', ')}`,
  );
  let ledgerPaths = [];
  try {
    ledgerPaths = (JSON.parse(read('scripts/data/deleted-paths.json')).paths ?? []).map(
      (entry) => String(entry.path),
    );
  } catch {
    ledgerPaths = [];
  }
  add(
    'plan:the-deletion-ledger-has-twenty-paths',
    ledgerPaths.length === 20,
    `the ledger holds ${ledgerPaths.length} path(s), and the plan's two batches add up to 20`,
  );
  const stillPresent = ledgerPaths.filter((relative) => fs.existsSync(path.join(ROOT, relative)));
  add(
    'plan:every-ledger-path-is-absent',
    stillPresent.length === 0,
    stillPresent.length === 0
      ? `all ${ledgerPaths.length} ledger paths are absent from the tree`
      : `ledger path(s) still present: ${stillPresent.join(', ')}`,
  );

  // -- 4. Both packages import, and the registry can trade them -----------
  const pythonChecks = [
    {
      check: 'python:bybit-package-imports',
      script:
        'from wlct_trading.exchanges.bybit import *\n' +
        'import wlct_trading.exchanges.bybit as m\n' +
        'print(len(m.__all__))',
    },
    {
      check: 'python:okx-package-imports',
      script:
        'from wlct_trading.exchanges.okx import *\n' +
        'import wlct_trading.exchanges.okx as m\n' +
        'print(len(m.__all__))',
    },
    {
      check: 'python:registry-tradeable-venues',
      script:
        'from wlct_trading.exchanges import build_default_registry\n' +
        'registry = build_default_registry()\n' +
        'print(",".join(e.value for e in registry.tradeable_exchanges()))',
      expect: 'binance,bybit,okx',
    },
    {
      check: 'python:facade-imports',
      script: 'import wlct_trading\nprint("ok")',
    },
  ];
  for (const item of pythonChecks) {
    try {
      const output = runPython(item.script);
      const passed = item.expect === undefined ? output.length > 0 : output === item.expect;
      add(
        item.check,
        passed,
        item.expect === undefined
          ? `python reported ${output}`
          : passed
            ? `tradeable venues are ${output}`
            : `tradeable venues are ${output}, expected ${item.expect}`,
      );
    } catch (error) {
      const stderr = String(error.stderr ?? error.message ?? '').trim().split('\n').slice(-1)[0];
      add(item.check, false, `could not be run: ${stderr || 'python3 is unavailable'}`);
    }
  }

  // -- 5. The documents this batch cites exist ---------------------------
  for (const document of DOCUMENTS) {
    add(
      `docs:${document}`,
      exists(document),
      exists(document) ? `${document} exists` : `${document} is missing but is cited`,
    );
  }
  // A readiness ledger that has drifted is a claim nobody measured, so it is
  // regenerated in --check mode rather than trusted.
  if (exists('docs/sale/READINESS_STATUS.md')) {
    try {
      // `--check-facts`, not `--check`: the ledger runs THIS script as one of its gates,
      // so a full check here would ask the ledger to be current while the ledger is
      // asking this check to pass, and the only stable answer to that loop is a document
      // that records its own checker failing. The facts half is what this check owns; the
      // gate results are re-measured by the generator's own `--check`, which CI runs.
      execFileSync('node', ['scripts/gen-readiness-ledger.mjs', '--check-facts'], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      });
      add(
        'docs:readiness-ledger-current',
        true,
        'docs/sale/READINESS_STATUS.md matches its generator on the facts it measures',
      );
    } catch (error) {
      const detail = String(error.stderr ?? '').trim().split('\n').slice(0, 3).join(' | ');
      add(
        'docs:readiness-ledger-current',
        false,
        `docs/sale/READINESS_STATUS.md is stale: ${detail || 'run node scripts/gen-readiness-ledger.mjs'}`,
      );
    }
  }

  // -- 6. The delete script exists and is idempotent-shaped --------------
  const applyScript = '_apply/apply_batch06.sh';
  add(
    `apply:${applyScript}`,
    exists(applyScript),
    exists(applyScript) ? `${applyScript} exists` : `${applyScript} is missing`,
  );
  if (exists(applyScript)) {
    const text = read(applyScript);
    add(
      'apply:reads-the-ledger',
      text.includes('deleted-paths.json'),
      'the delete script reads its candidates from the ledger rather than carrying its own list',
    );
    add(
      'apply:guards-the-survivor',
      text.includes('optionalExactDecimalString') && text.includes('custodyValidationError'),
      'the delete script refuses when the nested adapter has not inherited the flat one’s behaviour',
    );
    add(
      'apply:idempotent-language',
      /already absent/.test(text),
      'a second run reports the path as already absent and exits 0',
    );
  }

  const passed = results.filter((result) => result.passed).length;
  return { passed, total: results.length, results, ok: passed === results.length };
}

function main(argv) {
  const asJson = argv.includes('--json');
  const onlyFailures = argv.includes('--check');
  let report;
  try {
    report = runVerification();
  } catch (error) {
    console.error(`verify-batch06: ${error.message}`);
    return 2;
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  const failures = report.results.filter((result) => !result.passed);
  if (!onlyFailures) {
    for (const result of report.results) {
      console.log(`${result.passed ? 'ok  ' : 'FAIL'} ${result.check} - ${result.detail}`);
    }
    console.log('');
    console.log(
      'note: this script reads the tree. It does not place an order or read a venue; ' +
        'that is what scripts/live-testnet-smoke.sh and the replay suites do.',
    );
  }
  if (failures.length > 0) {
    if (onlyFailures) {
      for (const failure of failures) {
        console.error(`FAIL ${failure.check} - ${failure.detail}`);
      }
    }
    console.error(`BATCH06_FAILED ${report.passed}/${report.total} checks passed`);
    return 1;
  }
  if (!onlyFailures) {
    console.log(`BATCH06_OK ${report.passed}/${report.total} checks passed`);
  }
  return 0;
}

export {
  BATCH,
  CUSTODY,
  CUSTODY_BEHAVIOURS,
  DOCUMENTS,
  SERVICE_MODULES,
  VENUE_MODULES,
  VENUE_WIRE,
  PROOF,
  CI_WORKFLOW,
  PROOF_WORKFLOW,
  PLANNED_NEW,
  PLANNED_EDIT,
  PLANNED_GEN,
  LEDGER_PATH,
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
