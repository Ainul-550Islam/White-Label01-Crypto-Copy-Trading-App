// # Responsibility: prove the two skip gates refuse what they exist for — a skipped, todo'd, xfailed or failed test, and a suite that stopped being collected — on both the JavaScript and the Python side, and that they exit 0 on a genuinely green run.
//
// WHY A TEST FOR A GATE
// ---------------------
// A gate that cannot fail is a comment. Both of these read a report produced by
// something else, so the only way to know they still refuse a skip is to hand them a
// report that contains one. These tests build the reports - jest's JSON, a pytest
// JUnit XML, a pytest run over a throwaway suite - and assert on the exit code and on
// the sentence the gate printed, because the sentence is what a reviewer reads at 2am.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const JEST_GATE = path.join(SCRIPTS_DIR, 'assert-no-skipped-tests.mjs');
const PYTEST_GATE = path.join(SCRIPTS_DIR, 'assert_no_pytest_skips.py');

const jestGate = await import('./assert-no-skipped-tests.mjs');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNode(args) {
  return spawnSync('node', [JEST_GATE, ...args], { encoding: 'utf8' });
}

function runPython(args, options = {}) {
  return spawnSync('python3', [PYTEST_GATE, ...args], { encoding: 'utf8', ...options });
}

/** A jest JSON report; `suites` suites, all green unless `overrides` says otherwise. */
function jestReport(overrides = {}, suites = 2) {
  return {
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    numTotalTests: 40,
    testResults: Array.from({ length: suites }, (_, index) => ({ name: `suite-${index}` })),
    ...overrides,
  };
}

function writeJson(payload) {
  const file = path.join(tempDir('wlct-jest-'), 'results.json');
  fs.writeFileSync(file, JSON.stringify(payload));
  return file;
}

// ---------------------------------------------------------------------------
// The jest gate
// ---------------------------------------------------------------------------

test('a green jest report passes and says how much it measured', () => {
  const result = runNode(['--results', writeJson(jestReport()), '--expect-min-suites', '2']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /clean \(40 tests, 2 suites, 0 skipped\)/);
});

test('a skipped test fails the gate and is named as a skip', () => {
  const result = runNode(['--results', writeJson(jestReport({ numPendingTests: 3 }))]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /3 test\(s\) were skipped or marked todo/);
});

test('a todo counts as a test that did not run', () => {
  const result = runNode(['--results', writeJson(jestReport({ numTodoTests: 2 }))]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /2 test\(s\) were skipped or marked todo/);
});

test('a failed test fails the gate even when nothing skipped', () => {
  const result = runNode(['--results', writeJson(jestReport({ numFailedTests: 1 }))]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /1 test\(s\) failed/);
});

test('a suite that stopped being collected fails the min-suite claim', () => {
  const result = runNode([
    '--results',
    writeJson(jestReport({}, 4)),
    '--expect-min-suites',
    '36',
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /4 suite\(s\) ran but this release claims at least 36/);
});

test('a summary line that reports no suite count fails rather than passes', () => {
  const result = runNode(['--summary-line', 'Tests: 40 passed, 40 total', '--expect-min-suites', '36']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the suite count was not reported/);
});

test('a zero-test run is a collection failure, not a pass', () => {
  const result = runNode(['--results', writeJson(jestReport({ numTotalTests: 0 }, 0))]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /reported zero tests/);
});

test('an unreadable report is a usage error, not a pass', () => {
  const result = runNode(['--results', path.join(tempDir('wlct-jest-'), 'absent.json')]);
  assert.equal(result.status, 2);
});

test('an unknown flag is a usage error', () => {
  const result = runNode(['--allow-skips']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown argument --allow-skips/);
});

test('countsFromSummary reads skipped and todo, whichever is larger', () => {
  assert.deepEqual(jestGate.countsFromSummary('Tests: 4 failed, 9 skipped, 100 total'), {
    pending: 9,
    failed: 4,
    total: 100,
    suites: -1,
  });
  assert.equal(jestGate.countsFromSummary('Tests: 2 todo, 1 skipped, 7 total').pending, 2);
});

test('violations never returns an empty list for a run that did not happen', () => {
  const problems = jestGate.violations({ pending: 0, failed: 0, total: 0, suites: 0 }, 1);
  assert.ok(problems.length >= 2, problems.join(' | '));
});

// ---------------------------------------------------------------------------
// The pytest gate
// ---------------------------------------------------------------------------

function junitXml(cases) {
  const body = cases
    .map((testCase) => {
      const attributes = `classname="t" name="${testCase.name}"`;
      if (testCase.outcome === 'failure') {
        return `  <testcase ${attributes}><failure message="boom"/></testcase>`;
      }
      if (testCase.outcome === 'skip') {
        return `  <testcase ${attributes}><skipped type="pytest.skip" message="no creds"/></testcase>`;
      }
      if (testCase.outcome === 'xfail') {
        return `  <testcase ${attributes}><skipped type="pytest.xfail" message="known"/></testcase>`;
      }
      return `  <testcase ${attributes}/>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>\n<testsuites><testsuite>\n${body}\n</testsuite></testsuites>\n`;
}

function writeJunit(cases) {
  const file = path.join(tempDir('wlct-pytest-'), 'report.xml');
  fs.writeFileSync(file, junitXml(cases));
  return file;
}

test('a green JUnit report passes the pytest gate', () => {
  const result = runPython(['--junit', writeJunit([{ name: 'a' }, { name: 'b' }, { name: 'c' }])]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /clean \(3 passed of 3 collected, 0 skipped, 0 xfailed; no allowlist\)/);
});

test('a skipped JUnit case fails with the reason named, not with a count', () => {
  const result = runPython(['--junit', writeJunit([{ name: 'a' }, { name: 'b', outcome: 'skip' }])]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /1 test\(s\) were skipped/);
});

test('an xfail is a test nobody expects to pass, and fails the gate', () => {
  const result = runPython(['--junit', writeJunit([{ name: 'a' }, { name: 'b', outcome: 'xfail' }])]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /1 test\(s\) were expected to fail/);
});

test('a failed JUnit case fails the gate', () => {
  const result = runPython(['--junit', writeJunit([{ name: 'a', outcome: 'failure' }])]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /1 test\(s\) failed/);
});

test('an empty JUnit report is a collection failure', () => {
  const result = runPython(['--junit', writeJunit([])]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /collected zero tests/);
});

test('a report that cannot be parsed is a configuration error, not a pass', () => {
  const file = path.join(tempDir('wlct-pytest-'), 'broken.xml');
  fs.writeFileSync(file, '<testsuites><testsuite>');
  const result = runPython(['--junit', file]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /could not read/);
});

test('--pytest-args on a suite that skips fails, and on one that does not, passes', () => {
  const dir = tempDir('wlct-pytest-run-');
  fs.writeFileSync(
    path.join(dir, 'test_skipping.py'),
    'import pytest\n\n\ndef test_runs():\n    assert True\n\n\n@pytest.mark.skip(reason="no credentials")\ndef test_does_not():\n    assert False\n',
  );
  const skipping = runPython(
    ['--pytest-args', 'test_skipping.py', '--junit-out', path.join(dir, 'out.xml')],
    { cwd: dir },
  );
  assert.equal(skipping.status, 1, skipping.stdout);
  assert.match(skipping.stderr, /1 test\(s\) were skipped/);

  fs.writeFileSync(
    path.join(dir, 'test_green.py'),
    'def test_one():\n    assert True\n\n\ndef test_two():\n    assert True\n',
  );
  const green = runPython(
    ['--pytest-args', 'test_green.py', '--junit-out', path.join(dir, 'out2.xml'), '--expect-min-passed', '2'],
    { cwd: dir },
  );
  assert.equal(green.status, 0, green.stdout + green.stderr);
  assert.match(green.stdout, /clean \(2 passed of 2 collected/);
});

test('--expect-min-passed fails a green run that shrank', () => {
  const dir = tempDir('wlct-pytest-run-');
  fs.writeFileSync(path.join(dir, 'test_small.py'), 'def test_one():\n    assert True\n');
  const result = runPython(
    ['--pytest-args', 'test_small.py', '--junit-out', path.join(dir, 'out.xml'), '--expect-min-passed', '900'],
    { cwd: dir },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /1 test\(s\) passed but this release claims at least 900/);
});

test('a collection error is reported as a configuration failure, not as zero skips', () => {
  const dir = tempDir('wlct-pytest-run-');
  fs.writeFileSync(path.join(dir, 'test_broken.py'), 'import definitely_not_a_module\n');
  const result = runPython(
    ['--pytest-args', 'test_broken.py', '--junit-out', path.join(dir, 'out.xml')],
    { cwd: dir },
  );
  assert.equal(result.status, 2);
  assert.match(result.stderr, /configuration or collection failure/);
});

// ---------------------------------------------------------------------------
// Both gates are wired into the release ledger
// ---------------------------------------------------------------------------

test('the readiness ledger cites both gates by a command that exists', () => {
  const ledger = fs.readFileSync(path.join(SCRIPTS_DIR, 'gen-readiness-ledger.mjs'), 'utf8');
  assert.match(ledger, /assert_no_pytest_skips\.py/);
  assert.match(ledger, /assert-no-skipped-tests\.mjs/);
  assert.ok(fs.existsSync(JEST_GATE));
  assert.ok(fs.existsSync(PYTEST_GATE));
});
