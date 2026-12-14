#!/usr/bin/env node
// # Responsibility: fails when an API spec gates itself out of the default jest run (so it always reports as
// # "skipped") and no harness in the repository provides the thing it is waiting for.
//
// WHY THIS FILE EXISTS
// --------------------
// `jest` reports a gated suite as *skipped*, and a skipped suite cannot fail, so it disappears from every
// green summary. The API has 36 such suites: 35 wait for BATCH02_TEST_DATABASE_URL, three of them also read
// BATCH02_TEST_REDIS, and one - `account-recovery-mailer-tls.spec.ts` - waits for a TLS certificate.
// `scripts/db-gates.sh` is the harness that provisions all three, which is why a run of that script plus a
// run of `jest` is full coverage rather than partial coverage.
//
// Nothing enforced that pairing, and the pairing was in fact broken: the TLS suite was not in the script's
// discovery rules, so it reported "skipped" in every run ever made of this repository and had never
// executed once. A green summary said nothing about it, and no check noticed. This check is what notices.
//
// THE RULE
// --------
// Every spec that can gate itself out must be *provided for* by `scripts/db-gates.sh`, in one of two ways:
//
//   1. it reads one of the environment variables the script exports for its discovery scan
//      (BATCH02_TEST_DATABASE_URL / BATCH02_TEST_RLS_DATABASE_URL / BATCH02_TEST_REDIS), or
//   2. the script names the file (or its basename) explicitly, as it does for the TLS suite.
//
// Anything else is a suite that runs nowhere. The check also refuses to pass on an empty scan: a file scan
// that finds no gated specs at all means the scanner is broken, not that the repository is clean, and the
// only safe reading of "0 problems" is when the scan saw the suites it is supposed to judge.
//
// EXIT CODES: 0 every gated suite is provided for, 1 at least one is not, 2 the scan itself failed.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

/** Environment variables `scripts/db-gates.sh` exports for the suites it discovers by grep. */
export const DISCOVERY_VARIABLES = ['BATCH02_TEST_DATABASE_URL', 'BATCH02_TEST_RLS_DATABASE_URL', 'BATCH02_TEST_REDIS'];

/**
 * Remove comments before looking for code.
 *
 * `order-intent.service.spec.ts` documents its own history - "This suite was parked with `describe.skip`
 * while the guard was dead ... so the suite is live again" - and the suite is live. Matching the raw text
 * would have reported that file as a gated suite forever, and a check that cries wolf is a check that gets
 * muted. Strings are left alone: a template literal is where a real `describe.skip` could be assembled, and
 * mistaking one for a comment would hide a suite.
 */
export function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

/**
 * A file gates itself out when it can substitute `describe.skip` for `describe`.
 *
 * Three spellings are used in this repository: the ternary `x ? describe : describe.skip`, a bare
 * `describe.skip(...)`, and a variable assigned `describe.skip`. All three produce a skipped suite, so all
 * three are matched; `describe.skip` is the common substring and is what this looks for.
 */
export function isSelfGating(source) {
  return /\bdescribe\s*\.\s*skip\b/.test(stripComments(source));
}

/** Environment variables a spec reads, so a failure can name what it is waiting for. */
export function requiredEnvironment(source) {
  const found = new Set();
  for (const match of stripComments(source).matchAll(/process\.env\.([A-Z0-9_]+)/g)) found.add(match[1]);
  for (const match of stripComments(source).matchAll(/process\.env\[['"]([A-Z0-9_]+)['"]\]/g)) found.add(match[1]);
  return [...found].sort();
}

/**
 * Walk `apps/api/src` for specs. Returned paths are repository-relative and use forward slashes so they
 * compare equal across platforms and to the text of `db-gates.sh`.
 */
export function findSpecFiles(root = REPO_ROOT) {
  const start = path.join(root, 'apps', 'api', 'src');
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.spec.ts')) {
        found.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  if (!statSync(start).isDirectory()) throw new Error(`no source tree at ${start}`);
  walk(start);
  return found.sort();
}

/**
 * Judge one gated spec.
 *
 * `harnessText` is the text of `scripts/db-gates.sh`; a file is explicitly provided for when the harness
 * names its repository-relative path or its basename. Both are accepted because the DB suites are run as a
 * list of `src/...` paths while the TLS suite is named with its basename.
 */
export function providerFor(relativePath, source, harnessText) {
  const discovered = DISCOVERY_VARIABLES.find((name) => source.includes(name));
  if (discovered) return { kind: 'discovery', via: discovered };
  const basename = path.basename(relativePath);
  if (harnessText.includes(relativePath) || harnessText.includes(basename)) {
    return { kind: 'explicit', via: basename };
  }
  return { kind: 'none', via: requiredEnvironment(source).join(', ') || 'no environment variable' };
}

/**
 * The whole judgement, as data, so a test can call it without touching the working tree.
 *
 * `files` is an array of `{ path, source }`. The result names every suite that runs nowhere, and reports
 * how many gated suites the scan actually saw so a caller can assert the scan was not vacuous.
 */
export function audit({ files, harnessText, expectAtLeast = 30 }) {
  const gated = [];
  const unprovided = [];
  for (const file of files) {
    if (!isSelfGating(file.source)) continue;
    const provider = providerFor(file.path, file.source, harnessText);
    gated.push({ path: file.path, provider });
    if (provider.kind === 'none') unprovided.push({ path: file.path, waitingFor: provider.via });
  }
  const problems = unprovided.map(
    (entry) => `${entry.path} gates itself out (waiting for ${entry.waitingFor}) and scripts/db-gates.sh does not provide it`,
  );
  if (gated.length < expectAtLeast) {
    problems.push(
      `the scan saw only ${gated.length} gated specs, fewer than the ${expectAtLeast} this repository has: ` +
        'a scan that finds nothing proves nothing, so this is a failure of the check rather than a clean tree',
    );
  }
  return { problems, gated, unprovided };
}

/** Read the tree and audit it. */
export function auditRepository(root = REPO_ROOT, options = {}) {
  const files = findSpecFiles(root).map((relative) => ({
    path: relative,
    source: readFileSync(path.join(root, relative), 'utf8'),
  }));
  const harnessText = readFileSync(path.join(root, 'scripts', 'db-gates.sh'), 'utf8');
  return { ...audit({ files, harnessText, expectAtLeast: options.expectAtLeast }), files };
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('usage: node scripts/check-gated-suite-coverage.mjs [--list]');
    console.log('exits 0 when every self-gating API spec is provided for by scripts/db-gates.sh');
    return 0;
  }
  let result;
  try {
    result = auditRepository();
  } catch (error) {
    console.error(`could not scan the specs: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const explicit = result.gated.filter((entry) => entry.provider.kind === 'explicit');
  const discovered = result.gated.filter((entry) => entry.provider.kind === 'discovery');
  if (argv.includes('--list')) {
    for (const entry of result.gated) console.log(`${entry.provider.kind}\t${entry.provider.via}\t${entry.path}`);
  }
  console.log(
    `gated spec suites: ${result.gated.length} (${discovered.length} discovered by db-gates.sh, ` +
      `${explicit.length} named explicitly)`,
  );

  if (result.problems.length > 0) {
    for (const problem of result.problems) console.error(`  FAIL ${problem}`);
    console.error('a gated suite that no harness provides for is skipped in every run, including the green ones');
    return 1;
  }
  console.log('every gated spec suite is provided for by scripts/db-gates.sh');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
