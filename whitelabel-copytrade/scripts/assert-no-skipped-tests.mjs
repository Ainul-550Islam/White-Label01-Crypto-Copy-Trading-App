// # Responsibility: fail a jest run that skipped, todo'd or failed a test, or that ran fewer suites than the release claims; the JavaScript half of the two skip gates (scripts/assert_no_pytest_skips.py is the Python half).
//
// WHY
// ---
// A skipped test is a test nobody ran, and a collapsed collection looks exactly like a fast green run. Jest exits 0
// for both, so this reads the report jest wrote and refuses: any skipped or todo test, any failed test, any suite that
// failed to run, a run that reported no tests, and a run with fewer suites than the release says it has.
//
// USAGE
// -----
//   cd apps/api && npx jest --ci --json --outputFile=jest-results.json
//   node scripts/assert-no-skipped-tests.mjs --results apps/api/jest-results.json --expect-min-suites 36
//   node scripts/assert-no-skipped-tests.mjs --summary-line "Tests: 2 skipped, 40 total"
//
// With neither --results nor --summary-line the report is read from apps/api/jest-results.json.
// A summary line carries no suite count unless it includes jest's "Test Suites:" line, so --expect-min-suites fails
// on a bare "Tests:" line instead of passing on a number it could not see.
//
// Exit codes: 0 clean, 1 a violation, 2 a usage error or an unreadable report.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RESULTS = path.resolve(SCRIPTS_DIR, '..', 'apps', 'api', 'jest-results.json');
const NAME = 'assert-no-skipped-tests';

class UsageError extends Error {}

/**
 * What jest's text summary says. `suites` is -1 when the text has no "Test Suites:" line, so a caller can tell
 * "zero suites" from "not reported". `pending` is the larger of skipped and todo (a test is one or the other).
 */
export function countsFromSummary(text) {
  const count = (line, label) => {
    const match = new RegExp(`(\\d+) ${label}\\b`).exec(line ?? '');
    return match ? Number(match[1]) : 0;
  };
  const testsLine = /^\s*Tests:.*$/m.exec(text)?.[0] ?? text;
  const suitesLine = /^\s*Test Suites:.*$/m.exec(text)?.[0];
  return {
    pending: Math.max(count(testsLine, 'skipped'), count(testsLine, 'todo')),
    failed: count(testsLine, 'failed'),
    total: count(testsLine, 'total'),
    suites: suitesLine ? count(suitesLine, 'total') : -1,
  };
}

/** What `jest --json` says. A report that does not look like one is a usage error, never a pass. */
export function countsFromResults(report) {
  if (typeof report !== 'object' || report === null || typeof report.numTotalTests !== 'number') {
    throw new UsageError('the file is not a jest --json report (no numTotalTests)');
  }
  return {
    pending: (report.numPendingTests || 0) + (report.numTodoTests || 0),
    failed: report.numFailedTests || 0,
    total: report.numTotalTests,
    suites: Array.isArray(report.testResults) ? report.testResults.length : -1,
    failedSuites: report.numFailedTestSuites || 0,
  };
}

/** Every reason this run cannot be called clean. An empty list is the only passing answer. */
export function violations(counts, expectMinSuites = 0) {
  const problems = [];
  if (counts.total === 0) {
    problems.push('the run reported zero tests, so nothing was checked (a collection failure looks like this)');
  }
  if (counts.failed > 0) problems.push(`${counts.failed} test(s) failed`);
  if ((counts.failedSuites ?? 0) > 0) problems.push(`${counts.failedSuites} suite(s) failed to run`);
  if (counts.pending > 0) problems.push(`${counts.pending} test(s) were skipped or marked todo`);
  if (expectMinSuites > 0) {
    if (counts.suites < 0) {
      problems.push(`the suite count was not reported, so the claim of at least ${expectMinSuites} suite(s) cannot be checked`);
    } else if (counts.suites < expectMinSuites) {
      problems.push(`${counts.suites} suite(s) ran but this release claims at least ${expectMinSuites}`);
    }
  }
  return problems;
}

function parseArguments(argv) {
  const options = { results: undefined, summaryLine: undefined, expectMinSuites: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag !== '--results' && flag !== '--summary-line' && flag !== '--expect-min-suites') {
      throw new UsageError(`unknown argument ${flag}`);
    }
    const value = argv[index + 1];
    if (value === undefined) throw new UsageError(`${flag} needs a value`);
    index += 1;
    if (flag === '--results') options.results = value;
    else if (flag === '--summary-line') options.summaryLine = value;
    else {
      if (!/^\d+$/.test(value)) throw new UsageError('--expect-min-suites needs a whole number');
      options.expectMinSuites = Number(value);
    }
  }
  if (options.results !== undefined && options.summaryLine !== undefined) {
    throw new UsageError('pass either --results or --summary-line, not both');
  }
  return options;
}

function readCounts(options) {
  if (options.summaryLine !== undefined) return countsFromSummary(options.summaryLine);
  const file = options.results ?? DEFAULT_RESULTS;
  let report;
  try {
    report = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    const hint = options.results === undefined ? ' (produce it with: cd apps/api && npx jest --ci --json --outputFile=jest-results.json)' : '';
    throw new UsageError(`could not read ${file}: ${error.message}${hint}`);
  }
  return countsFromResults(report);
}

export function main(argv) {
  let counts;
  let expectMinSuites;
  try {
    const options = parseArguments(argv);
    expectMinSuites = options.expectMinSuites;
    counts = readCounts(options);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${NAME}: ${error.message}\n`);
    return 2;
  }

  const problems = violations(counts, expectMinSuites);
  if (problems.length > 0) {
    process.stderr.write(`${NAME}: FAILED\n${problems.map((problem) => `  - ${problem}`).join('\n')}\n`);
    return 1;
  }
  const suites = counts.suites < 0 ? 'suites not reported' : `${counts.suites} suites`;
  process.stdout.write(`${NAME}: clean (${counts.total} tests, ${suites}, 0 skipped)\n`);
  return 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) process.exitCode = main(process.argv.slice(2));
