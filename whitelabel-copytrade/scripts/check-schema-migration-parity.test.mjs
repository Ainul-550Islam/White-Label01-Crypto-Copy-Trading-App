// # Responsibility: prove the schema/migration parity check fails on a declaration the migrations do not build,
// # passes on the structures the migrations add by hand, and refuses to report a pass when it did not run.
//
// WHY A TEST FOR A GATE
// ---------------------
// This gate exists because a red-on-every-run check is indistinguishable from no check: the old step compared
// migrations to schema.prisma with `--exit-code` and failed on the 82 hand-written structures forever, which is
// exactly the state in which the real defect (`BITGET` in the datamodel, no migration creating the label) survived
// unnoticed. So the gate must be shown to do both halves of its job on the real `prisma migrate diff` format:
// pass over removals (structures the migrations own), fail over additions and over a default the datamodel invents.
// The fixtures below are verbatim lines from `prisma migrate diff --from-migrations … --to-schema-datamodel …` on
// this repository, not paraphrases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const GATE = path.join(SCRIPTS_DIR, 'check-schema-migration-parity.mjs');

const { classify, classifyDiff } = await import('./check-schema-migration-parity.mjs');

test('a structure the migrations add by hand is database-only, not a failure', () => {
  const diff = [
    '',
    '[-] Removed tables',
    '  - account_order_size_limits',
    '  - customer_deposit_address_issuances',
    '',
    '[*] Changed the `login_devices` table',
    '  [-] Removed foreign key on columns (tenant_id, user_id)',
    '  [-] Removed unique index on columns (tenant_id, id)',
    '',
    '[*] Changed the `partner_referral_abuse_reviews` table',
    '  [*] Altered column `updated_at` (default changed from `Some(Now)` to `None`)',
    '',
  ].join('\n');
  const { datamodelOnly, databaseOnly } = classifyDiff(diff);
  assert.equal(datamodelOnly.length, 0, 'removals must never fail the gate');
  assert.equal(databaseOnly.length, 6);
  assert.ok(databaseOnly.includes('[-] Removed tables'));
  assert.ok(databaseOnly.includes('[-] Removed foreign key on columns (tenant_id, user_id)'));
});

test('an enum label the datamodel declares and no migration creates fails the gate', () => {
  // The real output for the defect this gate was written for, reproduced by adding `BITGETX` to `TradingVenue`.
  const { datamodelOnly } = classifyDiff('[*] Changed the `TradingVenue` enum\n  [+] Added variant `BITGETX`\n');
  assert.deepEqual(datamodelOnly, ['TradingVenue: [+] Added variant `BITGETX`']);
});

test('a default the datamodel declares and the database lacks fails the gate', () => {
  // The exact shape of the four missing `gen_random_uuid()` id defaults: Prisma omits the column, Postgres rejects
  // the row with a NOT NULL violation.
  const { datamodelOnly } = classifyDiff(
    '[*] Changed the `policy_acceptances` table\n' +
      '  [*] Altered column `id` (default changed from `None` to `Some(DbGenerated(Some("gen_random_uuid()")))`)\n',
  );
  assert.equal(datamodelOnly.length, 1);
  assert.match(datamodelOnly[0], /policy_acceptances: .*Altered column `id`/);
});

test('a table the datamodel declares and no migration creates fails the gate', () => {
  assert.equal(classify('  [+] Added table `new_thing`'), 'datamodel-only');
  assert.equal(classify('[-] Removed tables'), 'database-only');
  assert.equal(classify('  - account_order_size_limits'), 'database-only');
  assert.equal(classify('  [-] Removed index on columns (tenant_id, owner_user_id)'), 'database-only');
  assert.equal(classify(''), null);
});

test('a diff line the gate cannot judge fails instead of passing', () => {
  // Guessing "pass" on an unknown shape is exactly how the `BITGET` defect stayed hidden behind the old
  // `--exit-code` step, so an unrecognised line is reported and fails.
  const { unclassified, datamodelOnly } = classifyDiff('[*] Rebuilt the `widgets` table in a shape nobody predicted\n');
  assert.equal(datamodelOnly.length, 0);
  assert.equal(unclassified.length, 1);
});

test('an empty diff is a pass, and "No difference detected." is not treated as an unknown shape', () => {
  const { datamodelOnly, databaseOnly, unclassified } = classifyDiff('No difference detected.\n');
  assert.equal(datamodelOnly.length, 0);
  assert.equal(databaseOnly.length, 0);
  assert.equal(unclassified.length, 0);
});

test('the gate exits 2 rather than pretending to pass when no shadow database is given', () => {
  const result = spawnSync(process.execPath, [GATE], {
    encoding: 'utf8',
    env: { ...process.env, SHADOW_DATABASE_URL: '' },
  });
  assert.equal(result.status, 2, 'a check that did not run must not exit 0');
  assert.match(result.stderr, /Nothing was compared/);
});

test('the gate exits 2 when the paths it compares do not exist', () => {
  const result = spawnSync(process.execPath, [GATE, '--from-migrations', '/nonexistent/migrations'], {
    encoding: 'utf8',
    env: { ...process.env, SHADOW_DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' },
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /does not exist - nothing was compared/);
});
