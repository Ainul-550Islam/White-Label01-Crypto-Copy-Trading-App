/**
 * Part 11: the row-level-security coverage trap.
 *
 * The RLS artefacts are GENERATED from schema.prisma (scripts/gen_part11_rls.py);
 * this spec re-derives the same truth from the schema at test time and refuses
 * any difference. The failure it exists to prevent is the silent one: a later
 * part adds a tenant table, ships without a policy, and the defence layer
 * quietly covers one table less than every document claims. Here that schema
 * edit turns this file red until the generator is rerun - and rerunning the
 * generator is one command with no judgement calls.
 *
 * The second half is the withTenantRls helper's own contract: validated UUID
 * before anything touches SQL, SET LOCAL (never session-level), bind
 * parameter (never interpolation), transaction-first statement order.
 *
 * WHAT "PROTECTED" MEANS, AND WHY IT IS NOT JUST "HAS tenant_isolation"
 * --------------------------------------------------------------------
 * This spec used to require exactly one generic `tenant_isolation` policy for
 * every tenant-scoped model. That is one rule too narrow: the batch-02 manifest
 * names a policy for sixteen tables and gen_part11_rls.py deliberately withholds
 * the generic one from those, so a table can be protected *and* fail that rule.
 * The nine modelled manifest tables only satisfy it because their generic
 * policies were written before the manifest existed - an accident of history,
 * not a property anyone chose.
 *
 * The rule this file now states is the one the generator implements: a
 * tenant-scoped model must be protected by the generic `tenant_isolation`
 * policy, or - if the manifest names one - by that policy, and never by two
 * generic ones. `protectionProblems()` is that rule as a function, and it is
 * tested against fixtures so the rule itself is exercised, not only the
 * repository's current conformance to it.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PrismaService } from './prisma.service';

const repoRoot = join(__dirname, '..', '..', '..', '..', '..');
const schemaText = readFileSync(join(repoRoot, 'apps', 'api', 'prisma', 'schema.prisma'), 'utf8');
const coverage = JSON.parse(
  readFileSync(join(repoRoot, 'apps', 'api', 'prisma', 'rls', 'rls_coverage.json'), 'utf8'),
) as {
  schema: string;
  stamp: string;
  policyName: string;
  functionName: string;
  covered: Array<{ table: string; model: string }>;
  // A subset of `covered` whose policy is table-specific and mandatory (batch-02 manifest):
  // armed by enable.sql, deliberately NOT disarmed by disable.sql, and never given the generic
  // policy as well.
  mandatory?: Array<{ table: string; model: string; policy: string }>;
  excluded: Array<{ table: string; model: string }>;
};

const mandatoryNames = new Set((coverage.mandatory ?? []).map((entry) => entry.table));

// The stamped generation's directory: the generator's two historical families
// plus the batch-03 reconcile naming. Resolve by existence, in the generator's
// own preference order, so the manifest stamp is checked against the migration
// the stamp actually produced, never against a name that drifted.
const migrationsDirectory = join(repoRoot, 'apps', 'api', 'prisma', 'migrations');
const stampedMigrationDir = [
  `${coverage.stamp}_rls_coverage_reconcile`,
  `${coverage.stamp}_rls_policy_gap_close`,
  `${coverage.stamp}_part11_row_level_security`,
].find((name) => existsSync(join(migrationsDirectory, name)));
if (stampedMigrationDir === undefined) {
  throw new Error(
    `rls_coverage.json stamps ${coverage.stamp} but no ${coverage.stamp}_*(rlsCoverageReconcile|rlsPolicyGapClose|part11RowLevelSecurity) migration exists`,
  );
}
const migrationPath = join(migrationsDirectory, stampedMigrationDir, 'migration.sql');
const migrationText = readFileSync(migrationPath, 'utf8');
const part11MigrationEntries = readdirSync(migrationsDirectory, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^\d{14}_(?:part11_row_level_security|rls_policy_gap_close|rls_coverage_reconcile)$/.test(entry.name))
  .sort((left, right) => left.name.localeCompare(right.name));
const part11MigrationTexts = part11MigrationEntries
  .map((entry) => readFileSync(join(migrationsDirectory, entry.name, 'migration.sql'), 'utf8'));
const allMigrationText = part11MigrationTexts.join('\n');

function collectMigrationSql(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) return collectMigrationSql(fullPath);
    return entry.isFile() && entry.name === 'migration.sql' ? [readFileSync(fullPath, 'utf8')] : [];
  });
}
const allMigrationSqlFiles = collectMigrationSql(migrationsDirectory);
const enableText = readFileSync(join(repoRoot, 'apps', 'api', 'prisma', 'rls', 'enable.sql'), 'utf8');
const disableText = readFileSync(join(repoRoot, 'apps', 'api', 'prisma', 'rls', 'disable.sql'), 'utf8');

/** The same classification rule the generator applies - duplicated on
 * purpose: if generator and spec ever disagree about WHAT is tenant-scoped,
 * one of them goes red; a shared import would let both drift together. */
function parseSchema(): { covered: Array<[string, string]>; excluded: Array<[string, string]> } {
  const covered: Array<[string, string]> = [];
  const excluded: Array<[string, string]> = [];
  const re = /^model (\w+) \{([\s\S]*?)^\}/gm;
  for (let m = re.exec(schemaText); m !== null; m = re.exec(schemaText)) {
    const name = m[1] as string;
    const body = m[2] as string;
    const mapMatch = /@@map\("([^"]+)"\)/.exec(body);
    if (mapMatch === null) {
      continue;
    }
    const table = mapMatch[1] as string;
    if (/^\s*tenantId\s+String\s+@/m.test(body)) {
      covered.push([table, name]);
    } else if (/^\s*tenantId\s+String\?\s+@/m.test(body)) {
      excluded.push([table, name]);
    }
  }
  return { covered: covered.sort(), excluded: excluded.sort() };
}

/** Strip `--` comment lines: the artefacts' headers EXPLAIN the banned
 * statements in prose, and a substring check over prose would test the
 * comment wording instead of the SQL. */
function sqlOnly(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
}
const migrationSql = sqlOnly(migrationText);
const enableSql = sqlOnly(enableText);
const disableSql = sqlOnly(disableText);

// The batch-02 manifest: every table whose canonical policy is a named, table-specific one.
const manifest = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'batch02_mandatory_rls.json'), 'utf8'),
) as { modeled: Array<{ table: string; policy: string }>; sqlOnly: Array<{ table: string; policy: string }> };
const manifestPolicies = new Map(
  [...manifest.modeled, ...manifest.sqlOnly].map((entry) => [entry.table, entry.policy]),
);

/** One tenant-scoped table, and what protects it. */
export type Protection = {
  table: string;
  /** How many generic `tenant_isolation` policies migration history carries for it. */
  generic: number;
  /** How many times the manifest's named policy for it appears in migration history. */
  named: number;
  /** The manifest's policy name, or null when the manifest does not name one. */
  manifestPolicy: string | null;
};

/**
 * The rule: a tenant-scoped table is protected by the generic policy or by the named policy the manifest gives it,
 * never by neither, and never by two generic ones.
 *
 * Returns the problems rather than asserting, so the rule can be driven with fixtures (see the describe block at
 * the bottom of this file) instead of only by the state of the repository.
 */
export function protectionProblems(rows: Protection[]): string[] {
  const problems: string[] = [];
  for (const row of rows) {
    if (row.generic > 1) {
      problems.push(`${row.table}: ${row.generic} generic tenant_isolation policies, expected at most one`);
    }
    if (row.generic === 0 && row.manifestPolicy === null) {
      problems.push(`${row.table}: tenant-scoped table with neither a tenant_isolation policy nor a manifest policy`);
    }
    if (row.generic === 0 && row.manifestPolicy !== null && row.named === 0) {
      problems.push(
        `${row.table}: no tenant_isolation policy, and its manifest policy ${row.manifestPolicy} is missing from migration history`,
      );
    }
    if (row.generic > 0 && row.manifestPolicy !== null && row.named > 0) {
      // Legal - nine tables are in this state - but recorded so a reader of a failure knows it was considered.
      continue;
    }
  }
  return problems;
}

describe('Part 11 RLS coverage - the schema is the source of truth', () => {
  const truth = parseSchema();

  it('coverage JSON matches the live schema exactly (drift trap)', () => {
    expect(coverage.covered.map((c) => [c.table, c.model])).toEqual(truth.covered);
    expect(coverage.excluded.map((c) => [c.table, c.model])).toEqual(truth.excluded);
    expect(coverage.covered.length).toBeGreaterThanOrEqual(38);

    // The mandatory class is the third bucket, and it must be a subset of `covered` that names a
    // policy for each table - the thing the generator withholds from the generic sweep.
    const derived = truth.covered
      .filter(([table]) => manifestPolicies.has(table))
      .map(([table, model]) => ({ table, model, policy: manifestPolicies.get(table) as string }));
    expect(coverage.mandatory ?? []).toEqual(derived);
    for (const entry of coverage.mandatory ?? []) {
      expect(truth.covered).toContainEqual([entry.table, entry.model]);
    }
  });

  it('every covered table has exactly one additive policy across migration history, and no excluded table has any', () => {
    const allMigrationSql = sqlOnly(allMigrationText);
    // The generic sweep lives in the part-11 family; a manifest table's own policy lives in whichever migration
    // created the table, so that half of the rule is checked across the whole migration directory.
    const everyMigrationSql = allMigrationSqlFiles.map(sqlOnly).join('\n');
    const genericPattern = (table: string): RegExp =>
      new RegExp(
        `CREATE POLICY ${coverage.policyName} ON "${table}"\\s+AS PERMISSIVE\\s+FOR ALL\\s+TO PUBLIC\\s+USING \\(tenant_id = ${coverage.functionName}\\(\\)\\)\\s+WITH CHECK \\(tenant_id = ${coverage.functionName}\\(\\)\\);`,
        'g',
      );
    const namedPattern = (policy: string, table: string): RegExp =>
      new RegExp(`CREATE POLICY "?${policy}"? ON "${table}"[^;]*?USING \\(\"?tenant_id\"? = `, 'g');

    const rows: Protection[] = truth.covered.map(([table]) => {
      const manifestPolicy = manifestPolicies.get(table) ?? null;
      return {
        table,
        generic: [...allMigrationText.matchAll(genericPattern(table))].length,
        named: manifestPolicy === null ? 0 : [...everyMigrationSql.matchAll(namedPattern(manifestPolicy, table))].length,
        manifestPolicy,
      };
    });
    expect(protectionProblems(rows).join('\n')).toBe('');

    for (const [table] of truth.excluded) {
      expect(allMigrationSql).not.toContain(`ON "${table}"`);
    }
    // Every policy in this migration family belongs to a tenant-scoped table: no stray policy can hide here.
    const coveredSet = new Set(truth.covered.map(([table]) => table));
    for (const match of allMigrationText.matchAll(/CREATE POLICY \S+ ON "([^"]+)"/g)) {
      expect(coveredSet.has(match[1] as string)).toBe(true);
    }

    const earlierMigrationTexts = part11MigrationEntries
      .filter((entry) => entry.name.slice(0, 14) < coverage.stamp)
      .map((entry) => readFileSync(join(migrationsDirectory, entry.name, 'migration.sql'), 'utf8'));
    const policyTablePattern = /CREATE POLICY \w+ ON "([^"]+)"/g;
    const earlierPolicyTables = new Set(
      earlierMigrationTexts.flatMap((text) => [...sqlOnly(text).matchAll(policyTablePattern)].map((match) => match[1] as string)),
    );
    const expectedPolicyDelta = truth.covered
      .map(([table]) => table)
      .filter((table) => !earlierPolicyTables.has(table))
      // A manifest table is withheld from the generic sweep by design - the generator says so in the migration
      // it writes - and `protectionProblems` above has already required its named policy to exist. Without this
      // filter the delta assertion would demand a generic policy for exactly the tables the generator refuses to
      // give one, which is the contradiction this file used to encode.
      .filter((table) => !manifestPolicies.has(table))
      .sort();
    const currentPolicyTables = [...sqlOnly(migrationText).matchAll(policyTablePattern)]
      .map((match) => match[1] as string)
      .sort();
    expect(currentPolicyTables).toEqual(expectedPolicyDelta);
  });

  it('requires a policy for every table enabled by a migration or the DBA enable script', () => {
    const migrationSql = allMigrationSqlFiles.map(sqlOnly).join('\n');
    const policySql = allMigrationSqlFiles.map(sqlOnly).join('\n');
    // A policy name is a Postgres identifier, so it may be written `tenant_isolation`
    // or `"customer_deposit_issuance_tenant_isolation"` and both are the same kind of
    // statement. Matching only the bare form made nine correctly quoted policies
    // invisible, so their three tables looked unprotected while being protected.
    const policyTables = new Set(
      [...policySql.matchAll(/CREATE POLICY "?\w+"? ON "([^"]+)"/g)].map((match) => match[1] as string),
    );
    const enabledTables = new Set(
      [...migrationSql.matchAll(/ALTER TABLE "([^"]+)" ENABLE ROW LEVEL SECURITY/g)].map((match) => match[1] as string),
    );
    const dbaEnabledTables = new Set(
      [...enableSql.matchAll(/ALTER TABLE "([^"]+)" ENABLE ROW LEVEL SECURITY/g)].map((match) => match[1] as string),
    );

    for (const table of new Set([...enabledTables, ...dbaEnabledTables])) {
      expect(policyTables.has(table)).toBe(true);
    }
  });

  it('keeps lead-trader applications in the generated tenant-RLS surface', () => {
    const application = truth.covered.find(([table]) => table === 'lead_trader_applications');
    expect(application).toEqual(['lead_trader_applications', 'LeadTraderApplication']);
    expect(coverage.covered).toContainEqual({ table: 'lead_trader_applications', model: 'LeadTraderApplication' });
    const policy = new RegExp(`CREATE POLICY ${coverage.policyName} ON "lead_trader_applications"`, 'g');
    expect([...allMigrationText.matchAll(policy)]).toHaveLength(1);
    expect(enableText).toContain('ALTER TABLE "lead_trader_applications" ENABLE ROW LEVEL SECURITY;');
    expect(enableText).toContain('ALTER TABLE "lead_trader_applications" FORCE ROW LEVEL SECURITY;');
    expect(disableText).toContain('ALTER TABLE "lead_trader_applications" NO FORCE ROW LEVEL SECURITY;');
    expect(disableText).toContain('ALTER TABLE "lead_trader_applications" DISABLE ROW LEVEL SECURITY;');
  });

  it('the GUC name the function reads is the name the service helper writes', () => {
    expect(migrationText).toContain("current_setting('app.tenant_id', true)");
    // The helper's statement is asserted below on the mock; here the pin is
    // that both artefacts speak the identical setting name, so a rename on
    // one side cannot survive the suite.
    expect(readFileSync(join(__dirname, 'prisma.service.ts'), 'utf8')).toContain(
      "set_config('app.tenant_id',",
    );
  });

  it('the additive migration contains no destructive statements, anywhere', () => {
    for (const banned of ['DROP TABLE', 'DELETE FROM', 'TRUNCATE', 'UPDATE "', 'ALTER TABLE', 'DROP POLICY', 'DROP FUNCTION']) {
      expect(migrationSql).not.toContain(banned);
    }
    // ...and it deliberately does NOT enable RLS; that is enable.sql's job.
    expect(migrationSql).not.toContain('ENABLE ROW LEVEL SECURITY');
    expect(migrationText).toContain('Deliberately NOT enabled here');
  });

  it('enable.sql pairs ENABLE with FORCE per table and never touches exclusions', () => {
    for (const [table] of truth.covered) {
      expect(enableText).toContain(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(enableText).toContain(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
    }
    for (const [table] of truth.excluded) {
      expect(enableSql).not.toContain(`ALTER TABLE "${table}" ENABLE`);
    }
    // The two role facts that decide whether any of this is real defence.
    expect(enableText).toContain('rolbypassrls');
    expect(enableText).toContain('rolsuper');
  });

  it('disable.sql is the exact inverse for every table EXCEPT the mandatory ones, which it must never touch', () => {
    // This test used.to require the inverse for ALL covered tables, and a second spec
    // (customer-settings-rls-db.spec.ts) requires disable.sql never to disarm the batch-02
    // mandatory tables. Both cannot hold. The mandatory tables win: a mechanical rollback of the
    // Part 11 sweep must not be able to strip protection that was added deliberately, so the rollback
    // is exact for everything else and silent for those.
    expect(mandatoryNames.size).toBeGreaterThan(0);
    for (const [table, model] of truth.covered) {
      if (mandatoryNames.has(table)) {
        expect(coverage.mandatory).toContainEqual(expect.objectContaining({ table, model }));
        expect(disableText).not.toContain(`ALTER TABLE "${table}" NO FORCE ROW LEVEL SECURITY;`);
        expect(disableText).not.toContain(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY;`);
        continue;
      }
      expect(disableText).toContain(`ALTER TABLE "${table}" NO FORCE ROW LEVEL SECURITY;`);
      expect(disableText).toContain(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY;`);
    }
    expect(disableSql).not.toContain('DROP POLICY');
    expect(disableSql).not.toContain('DROP TABLE');
  });
});

/**
 * The rule above, driven with fixtures.
 *
 * A rule that is only ever evaluated against a repository that currently conforms to it is a rule nobody has
 * seen fail. These four cases are the states a tenant-scoped table can be in, including the two that must be
 * refused: protected by nothing, and protected twice by the generic policy.
 */
describe('the protection rule itself', () => {
  it('accepts a table the generic tenant_isolation policy protects', () => {
    expect(
      protectionProblems([{ table: 'orders', generic: 1, named: 0, manifestPolicy: null }]),
    ).toEqual([]);
  });

  it('accepts a manifest table whose named policy is present and has no generic policy', () => {
    expect(
      protectionProblems([{ table: 'account_order_size_limits', generic: 0, named: 1, manifestPolicy: 'account_order_size_limits_tenant' }]),
    ).toEqual([]);
  });

  it('accepts a manifest table that carries both, which is the historical state of nine tables', () => {
    expect(
      protectionProblems([{ table: 'copy_budgets', generic: 1, named: 1, manifestPolicy: 'copy_budget_tenant_isolation' }]),
    ).toEqual([]);
  });

  it('refuses a tenant table protected by nothing', () => {
    expect(protectionProblems([{ table: 'orphan', generic: 0, named: 0, manifestPolicy: null }])).toEqual([
      'orphan: tenant-scoped table with neither a tenant_isolation policy nor a manifest policy',
    ]);
  });

  it('refuses a manifest table whose named policy never made it into a migration', () => {
    expect(
      protectionProblems([{ table: 'orphan', generic: 0, named: 0, manifestPolicy: 'orphan_tenant' }]),
    ).toEqual(['orphan: no tenant_isolation policy, and its manifest policy orphan_tenant is missing from migration history']);
  });

  it('refuses two generic policies on one table', () => {
    expect(protectionProblems([{ table: 'twice', generic: 2, named: 0, manifestPolicy: null }])).toEqual([
      'twice: 2 generic tenant_isolation policies, expected at most one',
    ]);
  });
});

describe('PrismaService.withTenantRls', () => {
  const GOOD = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

  function serviceWithMock(): {
    svc: PrismaService;
    tx: { $executeRaw: jest.Mock };
    transactionSpy: jest.Mock;
  } {
    const svc = new PrismaService(
      {
        isProduction: true,
        // The constructor validates the datasource URL shape; nothing here
        // ever connects, but it must not be undefined for construction.
        databaseUrl: 'postgresql://unit-test:test@127.0.0.1:59999/wlct_unit',
        databaseReadEnabled: false,
        databaseReadUrl: undefined,
        databaseLogQueries: false,
      } as never,
      { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() } as never,
    );
    const tx = { $executeRaw: jest.fn(async () => 1) };
    const transactionSpy = jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));
    (svc as unknown as { $transaction: unknown }).$transaction = transactionSpy;
    return { svc, tx, transactionSpy };
  }

  it('refuses a non-UUID tenant without opening a transaction at all', async () => {
    const { svc, transactionSpy } = serviceWithMock();
    await expect(svc.withTenantRls('anything-at-all; DROP TABLE users', () => Promise.resolve(1))).rejects.toThrow(
      /canonical tenant UUID/,
    );
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('sets the GUC transaction-locally, as a bound parameter, before the work', async () => {
    const { svc, tx } = serviceWithMock();
    const order: string[] = [];
    tx.$executeRaw.mockImplementation(async () => {
      order.push('set_config');
      return 1;
    });
    const value = await svc.withTenantRls(GOOD, async () => {
      order.push('work');
      return 42;
    });
    expect(value).toBe(42);
    expect(order).toEqual(['set_config', 'work']);
    const call = tx.$executeRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    // A tagged template splits around each interpolation: the set_config
    // call has exactly one parameter, so exactly two literal fragments.
    expect(call[0]).toHaveLength(2);
    expect(call[0][0]).toContain("set_config('app.tenant_id',");
    expect(call[0][1]).toBe(', true)'); // is_local: the GUC cannot outlive the tx
    expect(call[1]).toBe(GOOD); // bound parameter, never string-concatenated
    expect(call[2]).toBeUndefined();
  });
});
