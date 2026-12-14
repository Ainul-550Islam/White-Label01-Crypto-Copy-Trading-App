#!/usr/bin/env node
// # Responsibility: regenerates (or, with --check, verifies) docs/sale/READINESS_STATUS.md from facts measured in this tree, so a readiness claim cannot be hand-edited into existence.
//
// WHY THIS FILE EXISTS
// --------------------
// README.md and NEXT.md both cite `docs/sale/READINESS_STATUS.md` as the place where
// the platform's honest readiness state is recorded, and until now no file produced
// it and no file existed. A document that a sales conversation quotes has to be
// generated from measurements, or it becomes the one artefact in the repository that
// is allowed to be wrong in the direction the seller prefers.
//
// THE CONTRACT
// ------------
//   node scripts/gen-readiness-ledger.mjs           rewrite the ledger
//   node scripts/gen-readiness-ledger.mjs --check   exit 1 and show the first difference
//                                                   when the ledger is stale; re-runs the
//                                                   gates, so a stale result cannot survive
//   node scripts/gen-readiness-ledger.mjs --check-facts
//                                                   same, without re-running the gates:
//                                                   for callers that are themselves a
//                                                   gate, and would otherwise recurse
//   node scripts/gen-readiness-ledger.mjs --reuse-evidence
//                                                   re-render with the recorded run
//                                                   instead of measuring again (used by
//                                                   the apply script)
//   node scripts/gen-readiness-ledger.mjs --json    print the measured facts
//
// WHAT IT MEASURES, AND WHAT IT REFUSES TO
// ----------------------------------------
// Every number below is read from the tree at run time:
//
//   * the venues the trading core registers for order placement, asked of the
//     registry itself rather than of a list in this file;
//   * the migration count, from `apps/api/prisma/migrations/`;
//   * the RLS pin, from the drift-parity test that holds it;
//   * which venue documents and proof documents exist.
//
// It refuses to write a percentage. A readiness percentage is a claim about the
// future wearing the clothes of a measurement, and the one thing this ledger must not
// do is flatter the release. Where a capability is not proven, the row says
// `unproven` and names the command that would prove it.
//
// Exit codes: 0 in sync (or rewritten), 1 stale under --check, 2 configuration error.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = 'docs/sale/READINESS_STATUS.md';

/** Read a file relative to the repository root, or `null` when it is absent. */
function readOrNull(relative) {
  const target = path.join(ROOT, relative);
  try {
    return fs.readFileSync(target, 'utf8');
  } catch {
    return null;
  }
}

/** Count the directories under a path: one migration, one directory. */
function countDirectories(relative) {
  const target = path.join(ROOT, relative);
  try {
    return fs
      .readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).length;
  } catch {
    return null;
  }
}

/**
 * Ask the trading core which venues it can place an order on.
 *
 * Asked of Python rather than parsed out of a file, because the registry is the
 * single source of truth and a copy of its answer in this generator would be the
 * first thing to drift. A missing interpreter is reported as `null` - the ledger
 * then says `unknown` for that row, which is what an unmeasured fact is.
 */
function tradeableVenues() {
  const script = [
    'import json',
    'from wlct_trading.exchanges import build_default_registry',
    'registry = build_default_registry()',
    'print(json.dumps({',
    '    "tradeable": [e.value for e in registry.tradeable_exchanges()],',
    '    "supported": [e.value for e in registry.supported_exchanges()],',
    '}))',
  ].join('\n');
  try {
    const raw = execFileSync('python3', ['-c', script], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: path.join(ROOT, 'libs/trading-core') },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
    });
    return JSON.parse(raw.trim());
  } catch {
    return null;
  }
}

/** The RLS row count the drift-parity test pins, read from the test itself. */
function rlsPin() {
  const text = readOrNull(
    'services/execution-engine/tests/test_part15_drift_parity.py',
  );
  if (!text) return null;
  // The pin is written as `assert len(covered_tables(ENABLE)) == 205` beside a comment
  // that explains why 205 and not 204. Reading the literal keeps this generator from
  // ever being the second place the number lives.
  const match = text.match(/assert len\(covered_tables\(ENABLE\)\) == (\d+)/);
  return match ? Number(match[1]) : null;
}

/**
 * The gates this release is measured by, each with the command that runs it.
 *
 * These are commands, not claims: a reader can run any of them. `proven` is left
 * with the gate whose evidence is a recorded run rather than a local test, and the
 * ledger says so in the row rather than in a footnote.
 */
const GATES = [
  {
    gate: 'Lint ratchet (no cell above the baseline, no errors)',
    command: 'npm run lint:ratchet',
    // The ratchet is the only gate that reports a *trend*: it compares ESLint's own message counts with
    // `apps/api/lint-baseline.json` cell by cell, so the document carries the measured total rather than a
    // number typed into a table.
    runs: [{ bin: 'npm', args: ['run', '-s', 'lint:ratchet'] }],
  },
  {
    gate: 'Tenant isolation matrix coverage',
    command: 'node scripts/check-isolation-matrix-coverage.mjs',
    runs: [{ bin: 'node', args: ['scripts/check-isolation-matrix-coverage.mjs'] }],
  },
  {
    gate: 'Sale documents name only paths that exist',
    command: 'node scripts/check-sale-docs.mjs',
    runs: [{ bin: 'node', args: ['scripts/check-sale-docs.mjs'] }],
  },
  {
    gate: 'Deletion ledger is applied and complete',
    command: 'node scripts/verify-batch05.mjs --check && node scripts/verify-batch06.mjs --check',
    runs: [
      { bin: 'node', args: ['scripts/verify-batch05.mjs', '--check'] },
      { bin: 'node', args: ['scripts/verify-batch06.mjs', '--check'] },
    ],
  },
  {
    gate: 'Web/API contract parity',
    command: 'npm run check:web-api-contract',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:web-api-contract'] }],
  },
  {
    gate: 'Route authorization coverage',
    command: 'npm run check:route-authorization',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:route-authorization'] }],
  },
  {
    gate: 'Step-up protected paths',
    command: 'npm run check:step-up-paths',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:step-up-paths'] }],
  },
  {
    gate: 'No duplicate modules',
    command: 'npm run check:no-duplicate-modules',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:no-duplicate-modules'] }],
  },
  {
    gate: 'Next.js entrypoints resolve',
    command: 'npm run check:next-entrypoints',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:next-entrypoints'] }],
  },
  {
    gate: 'Module wiring (Nest DI graph)',
    command: 'npm run check:api-di',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:api-di'] }],
  },
  {
    gate: 'No raw SQL literals outside Prisma',
    command: 'npm run check:prisma-literals',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:prisma-literals'] }],
  },
  {
    gate: 'OpenAPI document is current',
    command: 'npm run check:openapi-drift',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:openapi-drift'] }],
  },
  {
    gate: 'No NUL bytes in the tree',
    command: 'npm run check:no-nul-bytes',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:no-nul-bytes'] }],
  },
  {
    gate: 'UI copy leaks',
    command: 'npm run check:ui-copy-leaks',
    runs: [{ bin: 'npm', args: ['run', '-s', 'check:ui-copy-leaks'] }],
  },
  {
    gate: 'Gap scanner agrees with the documents',
    command: 'npm run gap-status:check',
    runs: [{ bin: 'npm', args: ['run', '-s', 'gap-status:check'] }],
  },
  {
    gate: 'Tailwind production output contains the utilities in use',
    command: 'npm run check:tailwind-output',
    // Reads apps/web/.next/static, which only `npx next build` produces. It is a gate,
    // not a cheap guard: recording it as PASS from a tree with no build would be a row
    // that says the CSS was checked when nothing was checked.
    reason: 'needs a Next.js build (npx next build) before it can read .next/static',
  },
  {
    gate: 'Deployed API task environment matches the apps/api schema',
    command: 'node scripts/check-terraform-api-env.mjs',
    runs: [{ bin: 'node', args: ['scripts/check-terraform-api-env.mjs'] }],
  },
  {
    gate: 'Deployed environment names match each service schema',
    command: 'node scripts/check-terraform-services-env.mjs',
    runs: [{ bin: 'node', args: ['scripts/check-terraform-services-env.mjs'] }],
  },
  {
    gate: 'Observability bundle regenerates byte-identically',
    command: 'cd libs/trading-core && python scripts/gen_observability_bundle.py --check',
    runs: [
      { bin: 'python3', args: ['scripts/gen_observability_bundle.py', '--check'], cwd: 'libs/trading-core' },
    ],
  },
  {
    gate: 'Bybit order path against recorded venue bytes (offline)',
    command:
      'cd libs/trading-core && python -m pytest -q tests/test_bybit_trading.py tests/test_bybit_userstream.py tests/test_bybit_parsers.py',
    runs: [
      {
        bin: 'python3',
        args: [
          '-m',
          'pytest',
          '-q',
          'tests/test_bybit_trading.py',
          'tests/test_bybit_userstream.py',
          'tests/test_bybit_parsers.py',
        ],
        cwd: 'libs/trading-core',
      },
    ],
  },
  {
    gate: 'OKX order path against recorded venue bytes (offline)',
    command:
      'cd libs/trading-core && python -m pytest -q tests/test_okx_trading.py tests/test_okx_userstream.py tests/test_okx_parsers.py',
    runs: [
      {
        bin: 'python3',
        args: [
          '-m',
          'pytest',
          '-q',
          'tests/test_okx_trading.py',
          'tests/test_okx_userstream.py',
          'tests/test_okx_parsers.py',
        ],
        cwd: 'libs/trading-core',
      },
    ],
  },
  {
    gate: 'Trading core unit suite (offline, no venue)',
    command: 'cd libs/trading-core && python -m pytest -q',
    reason: 'a minutes-long suite, not a cheap guard; the CI python matrix runs it on every push',
  },
  {
    gate: 'Execution engine unit suite (offline, no venue)',
    command: 'cd services/execution-engine && python -m pytest -q',
    reason: 'a suite, not a cheap guard; the CI python matrix runs it on every push',
  },
  {
    // The label used to read "no skips permitted", which this command cannot deliver:
    // two specs under custody/ are DB-bound and call `describe.skip` unless
    // BATCH02_TEST_DATABASE_URL and BATCH02_TEST_RLS_DATABASE_URL are set. Naming the
    // skip instead of promising there is none is the difference between a gate and a
    // slogan.
    gate: 'API custody suites (offline subset; two DB-bound specs skip without a DSN)',
    command:
      'cd apps/api && npx jest --ci --testPathPattern custody    # set BATCH02_TEST_DATABASE_URL + BATCH02_TEST_RLS_DATABASE_URL to run the two RLS specs',
    reason: 'a jest suite, not a cheap guard; the CI api-db job runs it with both DSNs',
  },
  {
    gate: 'No pytest suite is skipped',
    // The arguments are part of the command: `assert_no_pytest_skips.py` requires a
    // report, so a bare invocation exits 2 and proves nothing. This is the shape the
    // release actually runs - the whole trading-core suite, from the library root,
    // with a floor that makes a collapsed collection fail.
    command:
      'cd libs/trading-core && python ../../scripts/assert_no_pytest_skips.py --pytest-args tests --expect-min-passed 2300',
    reason: 'runs the whole trading-core suite; the CI python matrix owns it',
  },
  {
    gate: 'No execution-engine pytest suite is skipped',
    command:
      'cd services/execution-engine && python ../../scripts/assert_no_pytest_skips.py --pytest-args tests --expect-min-passed 650',
    reason: 'runs the whole execution-engine suite; the CI python matrix owns it',
  },
  {
    // Green only on a runner that has both DSNs: the two DB-bound custody specs are
    // the only skips in the API suite, and this gate exists precisely to refuse them.
    gate: 'No jest suite is skipped (needs both BATCH02 DSNs)',
    command: 'node scripts/assert-no-skipped-tests.mjs --expect-min-suites 36',
    reason: 'needs a jest --json report from a runner with Postgres 16 and Redis 7',
  },
  {
    gate: 'Live testnet round trip (opt-in, needs a testnet key pair)',
    command: 'scripts/live-testnet-smoke.sh',
    reason: 'places a real order on a venue testnet; opt-in, and never run by a generator',
  },
];

/** Venue rows: what is implemented, and what has evidence behind it. */
function venueRows() {
  const bybitDoc = readOrNull('docs/venues/BYBIT.md') !== null;
  const okxDoc = readOrNull('docs/venues/OKX.md') !== null;
  const proofDoc = readOrNull('docs/live/TESTNET_PROOF.md') !== null;
  return [
    {
      venue: 'Binance Spot',
      marketData: 'implemented, unit-tested',
      orderEntry: 'implemented, unit-tested',
      privateStream: 'implemented, unit-tested',
      attestation: 'implemented, unit-tested',
      guards: 'implemented, unit-tested',
      venueDoc: 'see docs/SSO.md and the adapter module',
    },
    {
      venue: 'Bybit (spot + USDT perpetual)',
      marketData: 'implemented, unit-tested',
      orderEntry: 'implemented, unit-tested',
      privateStream: 'implemented, unit-tested',
      attestation: 'implemented, unit-tested',
      guards: 'implemented, unit-tested',
      venueDoc: venueDocument('BYBIT', bybitDoc),
    },
    {
      venue: 'OKX (spot + USDT perpetual)',
      marketData: 'implemented, unit-tested',
      orderEntry: 'implemented, unit-tested',
      privateStream: 'implemented, unit-tested',
      attestation: 'implemented, unit-tested',
      guards: 'implemented, unit-tested',
      venueDoc: venueDocument('OKX', okxDoc),
    },
  ].map((row) => ({
    ...row,
    liveProof: proofDoc
      ? 'wire contract proven offline; live run is opt-in (docs/live/TESTNET_PROOF.md)'
      : 'unproven — no proof document exists',
  }));
}

function venueDocument(venue, exists) {
  // One document per venue. Until this took the venue name it answered with both
  // paths for both rows, which read as "Bybit is recorded in the OKX document" -
  // the kind of small untruth that makes a reader stop trusting the columns.
  return exists ? `docs/venues/${venue}.md` : 'missing';
}

/**
 * The gaps. Written by hand on purpose: a gap that a script found is a gap the
 * script can rationalise away, and this list is the one place the release admits
 * what it does not do.
 */
const GAPS = [
  '`EXECUTION_MODE=live` is refused by the engine, for every venue. Real-money trading is not available in this release, by design.',
  'The execution engine trades one venue per deployment (`EXECUTION_VENUE`). Multi-venue routing within one process, and a per-tenant venue choice, are not implemented.',
  'Two API specs under `apps/api/src/modules/custody/` are forced-RLS database proofs and skip without `BATCH02_TEST_DATABASE_URL` and `BATCH02_TEST_RLS_DATABASE_URL`. They are skipped, not absent: the jest skip gate refuses the API suite on a runner without those DSNs, which is why that gate is listed with its precondition rather than as a bare pass.',
  'Only spot and USDT-margined perpetuals are implemented. Options, inverse perpetuals, expiry futures, margin and lending are absent.',
  'Hedge (long/short) position mode is refused rather than implemented, on every venue.',
  'Batch order submission is declared as a capability and unused: the OMS submits one order per client order id so each submission has exactly one reconciliation record.',
  'The admin console reports venue capabilities from the registry; it does not yet edit them.',
  'Copy-trading follower-side risk limits are enforced by the risk engine, but their configuration UI is read-only.',
];

function fact(value, fallback = 'unknown') {
  return value === null || value === undefined ? fallback : String(value);
}

/** Collect every measured fact. Exported so a test can assert the ledger's shape. */
/**
 * The venues the execution ENGINE can be configured for, read from the settings
 * literal rather than from prose.
 *
 * This is a different fact from "venues able to place an order", which is the trading
 * core's registry. A venue can be tradeable in the library and unwired in the service -
 * an adapter nobody routes to - and the two numbers disagreeing is exactly the drift
 * this row exists to make visible.
 */
function executionVenues() {
  const config = readOrNull('services/execution-engine/app/config.py');
  if (config === null) return null;
  const match = config.match(/EXECUTION_VENUE:\s*Literal\[([^\]]+)\]/);
  if (!match) return null;
  return [...match[1].matchAll(/"([a-z]+)"/g)].map((entry) => entry[1]);
}

/**
 * Run one gate and return what it said.
 *
 * A gate is recorded by running it, not by reading about it: the row carries the exit
 * status, the UTC stamp of the run and the commit it ran on, so a reader can tell a gate
 * that passed here from a gate that passed sometime. A command whose binary is absent is
 * `NOT RUN` with the missing tool named - never `PASS`, and never a failure of the code.
 */
function runGate(gate) {
  if (!Array.isArray(gate.runs) || gate.runs.length === 0) {
    return { status: 'NOT RUN', detail: gate.reason ?? 'no cheap command to run', recorded: false };
  }
  for (const step of gate.runs) {
    const cwd = step.cwd === undefined ? ROOT : path.join(ROOT, step.cwd);
    try {
      execFileSync(step.bin, step.args, { cwd, stdio: 'pipe', timeout: 600_000 });
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { status: 'NOT RUN', detail: `tooling absent: ${step.bin}`, recorded: false };
      }
      if (error.signal !== undefined && error.signal !== null) {
        return { status: 'FAIL', detail: `killed by ${error.signal}`, recorded: true };
      }
      const stderr = (error.stderr ?? '').toString().trim().split('\n')[0] ?? '';
      const status = error.status === undefined ? 'FAIL' : `FAIL (exit ${error.status})`;
      return { status, detail: stderr.slice(0, 160), recorded: true };
    }
  }
  return { status: 'PASS', detail: '', recorded: true };
}

/** Every gate's result for this run, with one stamp and one commit for the whole table. */
export function measureGates(gates = GATES) {
  const measuredAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  let commit = 'unknown';
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, stdio: 'pipe' })
      .toString()
      .trim();
  } catch {
    // A tree with no git history (an exported tarball) still renders; the column says so.
  }
  return { measuredAt, commit, results: gates.map((gate) => ({ gate: gate.gate, ...runGate(gate) })) };
}

export function collectFacts() {
  const venues = tradeableVenues();
  return {
    generatedBy: 'node scripts/gen-readiness-ledger.mjs',
    migrations: countDirectories('apps/api/prisma/migrations'),
    rlsCoveredTables: rlsPin(),
    tradeableVenues: venues ? venues.tradeable : null,
    supportedVenues: venues ? venues.supported : null,
    executionVenues: executionVenues(),
    venueRows: venueRows(),
    gates: GATES,
    gaps: GAPS,
  };
}

/** Render the ledger. Pure: the same facts always produce the same bytes. */
export function render(facts, evidence) {
  const lines = [];
  lines.push('# Readiness status');
  lines.push('');
  lines.push(
    `Generated by \`${facts.generatedBy}\`. Do not edit this file by hand: run the generator, so a`,
  );
  lines.push(
    'number in this document is always a number some command in this tree produced.',
  );
  lines.push('');
  lines.push('## What this document is');
  lines.push('');
  lines.push(
    'A record of what this release implements, what it has evidence for, and what it',
  );
  lines.push(
    'deliberately does not do. It contains no readiness percentage, because a percentage',
  );
  lines.push(
    'is a claim about a future wearing the clothes of a measurement. Where something is',
  );
  lines.push('not proven, the row says so and names the command that would prove it.');
  lines.push('');
  lines.push('## Facts measured in this tree');
  lines.push('');
  lines.push('| Fact | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Database migrations | ${fact(facts.migrations)} |`);
  lines.push(`| Tables covered by RLS (pinned by the drift-parity test) | ${fact(facts.rlsCoveredTables)} |`);
  lines.push(
    `| Venues able to place an order | ${
      facts.tradeableVenues === null ? '`unknown` (the trading core could not be imported here)' : facts.tradeableVenues.join(', ') || 'none'
    } |`,
  );
  lines.push(
    `| Venues with a registered adapter | ${
      facts.supportedVenues === null ? '`unknown`' : facts.supportedVenues.join(', ') || 'none'
    } |`,
  );
  lines.push(
    `| Venues the execution engine can be configured for | ${
      facts.executionVenues === null ? '`unknown` (no selector in this tree)' : facts.executionVenues.join(', ') || 'none'
    } |`,
  );
  lines.push('');
  lines.push('## Venue readiness');
  lines.push('');
  lines.push('| Venue | Market data | Order entry | Private stream | Attestation | Risk guards | Venue record | Live proof |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of facts.venueRows) {
    lines.push(
      `| ${row.venue} | ${row.marketData} | ${row.orderEntry} | ${row.privateStream} | ${row.attestation} | ${row.guards} | ${row.venueDoc} | ${row.liveProof} |`,
    );
  }
  lines.push('');
  lines.push('## The gates, their last measured result');
  lines.push('');
  lines.push(
    `This table was recorded at ${evidence.measuredAt} on commit \`${evidence.commit}\` by`,
  );
  lines.push(
    '`node scripts/gen-readiness-ledger.mjs`, which ran every row that carries a command and',
  );
  lines.push(
    'could be run here. `PASS` and `FAIL` are the exit status of that run; `NOT RUN` names',
  );
  lines.push(
    'why the row was not executed, and is not a pass - a gate nobody ran proves nothing.',
  );
  lines.push('A stale row cannot survive: `--check` re-runs the rows and diffs the table.');
  lines.push('');
  lines.push('| Gate | Command | Last result | Measured (UTC) | Commit |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const gate of facts.gates) {
    const result = evidence.results.find((entry) => entry.gate === gate.gate) ?? {
      status: 'NOT RUN',
      detail: 'no recorded result',
    };
    const rendered =
      result.status === 'PASS' || result.status.startsWith('FAIL')
        ? result.status
        : `NOT RUN (${result.detail})`;
    const stamp = result.status === 'PASS' || result.status.startsWith('FAIL') ? evidence.measuredAt : '-';
    const commit = result.status === 'PASS' || result.status.startsWith('FAIL') ? evidence.commit : '-';
    lines.push(`| ${gate.gate} | \`${gate.command}\` | ${rendered} | ${stamp} | ${commit} |`);
  }
  lines.push('');
  lines.push('## Known gaps');
  lines.push('');
  for (const gap of facts.gaps) {
    lines.push(`- ${gap}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * The first line at which two renderings disagree, for an actionable --check.
 */
export function firstDifference(expected, actual) {
  const expectedLines = expected.split('\n');
  const actualLines = actual.split('\n');
  const limit = Math.max(expectedLines.length, actualLines.length);
  for (let index = 0; index < limit; index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      return {
        line: index + 1,
        expected: expectedLines[index] ?? '(end of file)',
        actual: actualLines[index] ?? '(end of file)',
      };
    }
  }
  return null;
}

/**
 * The stamp and commit a document was recorded with, so `--check` can re-run the gates
 * without pretending the clock stood still. Read from the table itself; a document with
 * no stamp is treated as stale, which is what it is.
 */
export function recordedEvidence(document) {
  const stamp = document.match(/recorded at (\d{4}-\d{2}-\d{2}T[\d:]+Z) on commit `([^`]+)`/);
  if (stamp === null) return null;
  const results = [];
  for (const line of document.split('\n')) {
    const cells = line.split('|').map((cell) => cell.trim());
    if (cells.length < 6 || cells[1] === 'Gate' || /^-+$/.test(cells[1])) continue;
    const gate = cells[1];
    const result = cells[3];
    if (result === 'PASS') results.push({ gate, status: 'PASS' });
    else if (result.startsWith('FAIL')) results.push({ gate, status: result });
    else results.push({ gate, status: 'NOT RUN', detail: result.replace(/^NOT RUN \((.*)\)$/, '$1') });
  }
  return { measuredAt: stamp[1], commit: stamp[2], results };
}

function main(argv) {
  const check = argv.includes('--check') || argv.includes('--check-facts');
  // `--check-facts` compares the document's measured facts without re-running the gates.
  // It exists because one of the gates is `verify-batch06.mjs`, whose own check asks
  // whether this document is current: re-running the gates from inside that check would
  // be a loop, and the loop's fixed point would be a document that records the failure
  // of the check that reads it.
  const factsOnly = argv.includes('--check-facts');
  const asJson = argv.includes('--json');
  const facts = collectFacts();
  if (asJson) {
    console.log(JSON.stringify(facts, null, 2));
    return 0;
  }
  const target = path.join(ROOT, LEDGER);
  const actual = readOrNull(LEDGER);
  if (check) {
    const recorded = actual === null ? null : recordedEvidence(actual);
    if (recorded === null) {
      console.error(`gen-readiness-ledger: ${LEDGER} carries no recorded run; run the generator`);
      return 1;
    }
    // Re-run the rows, then render with the document's own stamp so a diff is a change
    // in a gate, not in a clock.
    const fresh = factsOnly ? recorded : measureGates(facts.gates);
    const expected = render(facts, { ...recorded, results: fresh.results });
    if (actual === expected) {
      console.log(`gen-readiness-ledger: ${LEDGER} is up to date`);
      return 0;
    }
    console.error(`gen-readiness-ledger: ${LEDGER} does not match the tree`);
    for (const result of factsOnly ? [] : fresh.results) {
      const was = recorded.results.find((entry) => entry.gate === result.gate);
      if (was !== undefined && was.status !== result.status) {
        console.error(`  gate drifted: ${result.gate}: recorded ${was.status}, now ${result.status} ${result.detail}`);
      }
    }
    const difference = firstDifference(expected, actual);
    if (difference) {
      console.error(`  first difference at line ${difference.line}`);
      console.error(`  measured: ${difference.expected}`);
      console.error(`  file:     ${difference.actual}`);
    }
    return 1;
  }
  // `--reuse-evidence` re-renders with the run already recorded in the document instead
  // of measuring again. `_apply/apply_batch06.sh` needs that: it regenerates the files
  // this batch owns, and re-running twenty-two gates inside an apply would make the
  // recipe minutes long and would rewrite a measurement as a side effect of unpacking.
  const reuse = argv.includes('--reuse-evidence');
  const recordedForReuse = reuse && actual !== null ? recordedEvidence(actual) : null;
  if (reuse && recordedForReuse === null) {
    console.error('gen-readiness-ledger: no recorded run to reuse; measuring the gates instead');
  }
  const evidence = recordedForReuse ?? measureGates(facts.gates);
  const expected = render(facts, evidence);
  if (actual === expected) {
    console.log(`gen-readiness-ledger: ${LEDGER} already up to date`);
    return 0;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, expected);
  console.log(`gen-readiness-ledger: wrote ${LEDGER}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}

export { GATES, GAPS, LEDGER, main };
