#!/usr/bin/env node
// # Responsibility: fail when schema.prisma declares something the migrations do not build - the direction that
// # breaks at runtime - while allowing the structures the migrations add by hand, which the datamodel is not
// # supposed to model.

/**
 * The `database` CI job used to run
 *
 *     npx prisma migrate diff --from-migrations … --to-schema-datamodel … --exit-code
 *
 * and require an empty result. That result is never empty in this repository, and cannot be: the migrations add
 * defence-in-depth constraints and whole tables that schema.prisma deliberately does not model. The generator that
 * owns the RLS artefacts says so in as many words (`scripts/gen_part11_rls.py`): "The manifest also names SQL-only
 * tables - ones the RLS work adds by hand and schema.prisma therefore does not model (`account_order_size_limits`,
 * `customer_deposit_address_issuances`, …)". A step that is red on every run is a step nobody reads, and this one
 * was red long enough to hide a real defect: `TradingVenue` declared `BITGET` in the datamodel while no migration
 * ever created the label, so the client accepted a value Postgres rejects.
 *
 * So the check keeps the signal and drops the noise by splitting the diff in two:
 *
 *   database-only   the migrations build something the datamodel does not declare - hand-written FKs such as
 *                   `login_devices_tenant_user_batch02_fkey`, the SQL-only tables, extra column defaults. By
 *                   design, listed in the output, not a failure.
 *   datamodel-only  the datamodel declares something the migrations do not build - a model with no table, an
 *                   enum label with no `ALTER TYPE`, a default the column does not have. Always a failure: Prisma
 *                   omits columns whose default it knows, sends enum labels it believes exist, and queries tables
 *                   it believes are there.
 *
 * Measured when this replaced the raw diff: 60 database-only structures and 4 datamodel-only declarations, all
 * four being the missing `gen_random_uuid()` id defaults that made every insert into `fee_schedule_versions`,
 * `policy_acceptances`, `profit_share_statements` and `profit_share_statement_lines` fail with a NOT NULL
 * violation (`20270113000000_id_defaults_for_omitted_ids` is their fix).
 *
 * Most of the database-only half has since been modelled instead of merely allowed: 3 missing indexes, 4 column
 * defaults and 28 relations (46 foreign keys) are now declared in schema.prisma, in the direction that cannot
 * change DDL, because every one of them already exists in Postgres. That took the count from 60 to 25, and the
 * 25 that remain are exactly the six tables the migrations create in hand-written SQL - `account_order_size_limits`,
 * `account_order_size_limit_update_intents`, `customer_deposit_address_issuances`,
 * `customer_deposit_address_request_keys`, `institutional_risk_policy_update_intents`,
 * `user_position_limit_update_intents` - plus their 18 foreign keys. They stay unmodelled on purpose:
 * `apps/api/src/infrastructure/prisma/rls-coverage.spec.ts` classifies a model as tenant-scoped by the presence of
 * `tenantId String`, and then requires exactly one generic `tenant_isolation` policy per such model across the
 * Part 11 migrations. These six are protected by table-specific policies created by their own migrations and
 * named in `batch02_mandatory_rls.json`, so declaring them with a `tenantId` field would make the RLS drift trap
 * demand a second, generic policy on each - a duplicate that is, for a permissive policy, strictly wider than the
 * protection already there. Adding 18 foreign keys to a datamodel is a tidy-up; widening a row-level-security
 * predicate is not, so this gate reports those 25 and leaves the decision where it belongs.
 *
 * Requires a shadow database, the way `prisma migrate diff --from-migrations` always does: pass it as
 * `SHADOW_DATABASE_URL` or `--shadow-database-url`. Without one the check exits 2 and says nothing was compared,
 * so a missing database can never be mistaken for a pass.
 *
 *   node scripts/check-schema-migration-parity.mjs
 *   node scripts/check-schema-migration-parity.mjs --from-migrations apps/api/prisma/migrations \
 *        --to-schema apps/api/prisma/schema.prisma --shadow-database-url postgresql://…/shadow
 *   node scripts/check-schema-migration-parity.mjs --json
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SCHEMA_ONLY_PATTERNS = [
  // An addition of any kind is a declaration the migrations do not build.
  /^\s*\[\+\]/,
  // A default that only the datamodel has: Prisma omits the column and Postgres rejects the row.
  /Altered column .*default changed from `None` to `Some\(/,
];

/**
 * Classify one line of `prisma migrate diff` summary output.
 *
 * Returns 'datamodel-only' for a declaration the migrations do not build, 'database-only' for a structure the
 * migrations add by hand, and null for lines that carry no verdict (blank, headers, table names, `@@` changes
 * that are pure removals).
 */
export function classify(line) {
  const text = line.replace(/\s+$/, '');
  if (text.trim() === '') return null;
  // The goal state: after the 6 SQL-only models and the 28 hand-written relations were added to the datamodel,
  // `prisma migrate diff` printed exactly this line and nothing else.
  if (text.trim() === 'No difference detected.') return null;
  // "[*] Changed the `x` table" / "[*] Changed the `TradingVenue` enum" is a section header, not a change.
  if (/^\[\*\] Changed the `[^`]+` (?:table|enum)$/.test(text)) return null;
  for (const pattern of SCHEMA_ONLY_PATTERNS) {
    if (pattern.test(text)) return 'datamodel-only';
  }
  if (/^\s*\[-\]/.test(text)) return 'database-only';
  if (/Altered column .*default changed from `Some\(.*\)` to `None`/.test(text)) return 'database-only';
  if (/^\s{2}- /.test(text)) return 'database-only'; // a table named under "[-] Removed tables"
  // Anything else is a diff shape this gate does not know how to judge. Guessing "pass" is how the old step hid
  // the `BITGET` defect, so an unknown shape is reported and fails.
  return 'unclassified';
}

/** Split a whole diff summary into verdicts. Exported so the test can drive it with fixtures. */
export function classifyDiff(text) {
  const datamodelOnly = [];
  const databaseOnly = [];
  const unclassified = [];
  let section = null;
  for (const line of text.split('\n')) {
    const header = /^\[\*\] Changed the `([^`]+)` (?:table|enum)$/.exec(line);
    if (header) section = header[1];
    const verdict = classify(line);
    if (verdict === 'datamodel-only') datamodelOnly.push(section === null ? line.trim() : `${section}: ${line.trim()}`);
    else if (verdict === 'database-only') databaseOnly.push(line.trim());
    else if (verdict === 'unclassified') unclassified.push(line.trim());
  }
  return { datamodelOnly, databaseOnly, unclassified };
}

function runDiff({ fromMigrations, toSchema, shadowDatabaseUrl }) {
  return execFileSync(
    'npx',
    [
      'prisma',
      'migrate',
      'diff',
      '--from-migrations',
      fromMigrations,
      '--to-schema-datamodel',
      toSchema,
      '--shadow-database-url',
      shadowDatabaseUrl,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
}

function main(argv) {
  const options = {
    fromMigrations: resolve(REPO_ROOT, 'apps/api/prisma/migrations'),
    toSchema: resolve(REPO_ROOT, 'apps/api/prisma/schema.prisma'),
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL ?? '',
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--from-migrations') options.fromMigrations = resolve(argv[++index]);
    else if (arg === '--to-schema') options.toSchema = resolve(argv[++index]);
    else if (arg === '--shadow-database-url') options.shadowDatabaseUrl = argv[++index];
    else if (arg === '--json') options.json = true;
    else if (arg === '--help') {
      process.stdout.write('usage: check-schema-migration-parity [--from-migrations DIR] [--to-schema FILE] [--shadow-database-url URL] [--json]\n');
      return 0;
    } else throw new Error(`Unknown argument: ${arg}`);
  }

  // A check that did not run must never read as a pass - the same rule the secret scan follows.
  if (options.shadowDatabaseUrl === '') {
    process.stderr.write(
      'BLOCKED: SHADOW_DATABASE_URL (or --shadow-database-url) is required: `prisma migrate diff --from-migrations` ' +
        'needs an empty database to replay the migrations into. Nothing was compared.\n',
    );
    return 2;
  }
  for (const path of [options.fromMigrations, options.toSchema]) {
    if (!existsSync(path)) {
      process.stderr.write(`BLOCKED: ${path} does not exist - nothing was compared.\n`);
      return 2;
    }
  }

  let text;
  try {
    text = runDiff(options);
  } catch (error) {
    // prisma migrate diff exits non-zero only on failure here; the summary is on stdout either way.
    text = `${error.stdout ?? ''}`;
    if (text.trim() === '') {
      process.stderr.write(`BLOCKED: prisma migrate diff failed: ${error.stderr ?? error.message}\n`);
      return 2;
    }
  }

  const { datamodelOnly, databaseOnly, unclassified } = classifyDiff(text);

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({ datamodelOnly, unclassified, databaseOnly: databaseOnly.length }, null, 2)}\n`,
    );
  } else {
    for (const item of databaseOnly) process.stdout.write(`  database-only (by design)  ${item}\n`);
    for (const item of datamodelOnly) process.stdout.write(`  DATAMODEL-ONLY (a bug)     ${item}\n`);
    for (const item of unclassified) process.stdout.write(`  UNCLASSIFIED (reclassify)  ${item}\n`);
    process.stdout.write(
      `Schema/migration parity: ${databaseOnly.length} database-only structure(s) the datamodel does not model, ` +
        `${datamodelOnly.length} datamodel-only declaration(s), ${unclassified.length} unclassified line(s).\n`,
    );
  }

  if (unclassified.length > 0) {
    process.stderr.write(
      'FAIL: prisma migrate diff produced a line this gate cannot classify, so it refuses to call the result a ' +
        'pass. Teach classify() the shape (a removal is database-only, an addition or an invented default is a ' +
        'datamodel-only bug).\n',
    );
    return 1;
  }
  if (datamodelOnly.length > 0) {
    process.stderr.write(
      'FAIL: the datamodel declares something the migrations do not build. Add the migration (or correct the ' +
        'datamodel): Prisma omits columns whose default it knows, sends enum labels it believes exist, and ' +
        'queries tables it believes are there.\n',
    );
    return 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`Schema/migration parity check failed to run: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
