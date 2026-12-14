// # Responsibility: keep the one countable number in README.md true — the migration count — by comparing the sentence a reader trusts against the directories that exist, in both directions.
//
// WHY THIS FILE EXISTS
// --------------------
// README said "20 migrations" while `apps/api/prisma/migrations/` held 62. Nobody
// wrote a lie: the number was correct when it was typed, migrations are added one
// directory at a time, and no build step reads prose. The result is the most
// ordinary form of documentation drift - a specific, checkable, wrong number in
// the first table a buyer reads - and it is exactly the kind of claim that makes
// every other number in the document worth less.
//
// The guard is deliberately narrow. It does not lint the README, count words or
// require a particular phrasing: it reads the migration count out of the table row
// that states it, counts the migration directories, and fails if the two differ.
// It fails in BOTH directions, because a count that is too high is the same defect
// as one that is too low - a reader who finds 61 directories where the document
// promised 62 has found the same reason to distrust the rest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const README = path.join(ROOT, 'README.md');
const MIGRATIONS = path.join(ROOT, 'apps/api/prisma/migrations');

/** Prisma's lock file sits beside the migrations; it is not one of them. */
const NOT_A_MIGRATION = new Set(['migration_lock.toml']);

function migrationDirectories() {
  return fs
    .readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !NOT_A_MIGRATION.has(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * The count the README states, or `null` when it states none.
 *
 * Two spellings are accepted because both read naturally: the table row this
 * repository uses (`| Database migrations | 62 directories |`) and the prose form
 * ("62 migrations"). Anything else is a formatting change the guard does not try
 * to interpret - but a README that states the count in NEITHER form fails the
 * second test below, so silence is not a way to pass.
 */
function readmeMigrationCount(text) {
  const row = /^\|\s*Database migrations\s*\|\s*(\d+)\s+director(?:y|ies)\s*\|/im.exec(text);
  if (row) return Number(row[1]);
  const prose = /\b(\d+)\s+migrations\b/i.exec(text);
  return prose ? Number(prose[1]) : null;
}

test('the README migration count equals the number of migration directories', () => {
  const text = fs.readFileSync(README, 'utf8');
  const stated = readmeMigrationCount(text);
  assert.notEqual(stated, null, 'README.md states no migration count; a buyer cannot check a number nobody wrote');
  const actual = migrationDirectories().length;
  assert.equal(
    stated,
    actual,
    `README.md says ${stated} migrations; apps/api/prisma/migrations/ holds ${actual} directories. ` +
      'Correct the document - the directory is the fact.',
  );
});

test('the count is stated where a reader looks for it, not buried in prose', () => {
  const text = fs.readFileSync(README, 'utf8');
  assert.match(
    text,
    /^\|\s*Database migrations\s*\|/m,
    'the readiness table lost its migration row; the count belongs in the table a buyer reads first',
  );
});

test('every directory the count covers is a real migration with a migration.sql', () => {
  // The count is only meaningful if a directory means "a migration". An empty
  // directory - a half-finished rename, a stray mkdir - would inflate it.
  const missing = migrationDirectories().filter(
    (name) => !fs.existsSync(path.join(MIGRATIONS, name, 'migration.sql')),
  );
  assert.deepEqual(missing, [], `these migration directories carry no migration.sql: ${missing.join(', ')}`);
});

test('the check fails when the document drifts ahead of the tree, and behind it', () => {
  // The two directions, proven against the parser rather than against the file, so
  // a future rewrite of the README cannot quietly turn this guard into a no-op.
  const actual = migrationDirectories().length;
  assert.equal(readmeMigrationCount(`| Database migrations | ${actual} directories |`), actual);
  assert.notEqual(readmeMigrationCount(`| Database migrations | ${actual + 1} directories |`), actual);
  assert.notEqual(readmeMigrationCount(`| Database migrations | ${actual - 1} directories |`), actual);
  assert.equal(readmeMigrationCount('no count here'), null);
});
