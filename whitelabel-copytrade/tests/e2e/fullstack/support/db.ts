// # Database assertions for the full-stack suite: read rows, prove the ledger balances, and prove the
// # RLS posture the security documents claim.
//
// # Responsibility: run SELECTs against the running stack as `wlct_readonly` and nothing else. Every
// # statement passes a guard first - it must start with SELECT or WITH, must not contain a write keyword
// # outside a string literal, and must not contain a semicolon followed by another statement - so this
// # helper cannot be used to change the state it is asserting on. Refusing loudly is the point: a test
// # helper with write access eventually becomes seeded state, and then the assertion proves nothing.
//
// # Why psql through compose rather than a driver: this repository has no standalone Postgres client in
// # its dependency tree, and adding one to the root just for a test helper would put a network client in
// # every workspace. `psql` inside the stack's own container is the same client a human would use, it
// # connects as the read-only role, and it needs no new dependency. `E2E_PSQL_COMMAND` overrides the
// # command for a stack that is not run through compose.
//
// # Output is tab-separated with a header row, so a caller parses values rather than guessing columns.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface DbOptions {
  /** psql command for {@link Db.groundTruth}; defaults to `E2E_PSQL_SUPER_COMMAND` or the DBA role. */
  readonly psqlSuperCommand?: string;
  /** The role the assertions connect as. Must be the read-only role; anything else is refused. */
  readonly role?: string;
  /** Container/service name in the compose stack. */
  readonly service?: string;
  /** How long one statement may take, in milliseconds. */
  readonly timeoutMs?: number;
  /** Overrides the whole command; used by a stack that is not run through compose. */
  readonly psqlCommand?: string;
}

export interface QueryResult {
  readonly columns: string[];
  readonly rows: Array<Record<string, string>>;
}

/** The statements this helper will run. Anything else is a programming error in a spec. */
const ALLOWED_LEADING = /^\s*(select|with)\b/i;

/**
 * Keywords that may not appear as a statement verb. `update` inside `select ... for update` is a lock,
 * not a write, but a helper that cannot tell them apart should refuse: a locked read is never needed by
 * an assertion in this suite, and a false refusal costs a minute of confusion while a false permit costs
 * the integrity of every test that follows.
 */
const FORBIDDEN = /\b(insert|update|delete|drop|truncate|alter|create|grant|revoke|copy|vacuum|call|refresh)\b/i;

/** A real tab: psql's `-F` takes the separator literally, so `-F '\t'` splits on a backslash and a `t`. */
const TAB = '\t';

/** Strip SQL comments and string literals so the guard reads verbs, not prose. */
export function stripLiterals(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

/** Throw unless the statement is a single, read-only SELECT. */
export function assertReadOnly(sql: string): void {
  const stripped = stripLiterals(sql).trim();
  if (stripped === '') throw new Error('db: the statement is empty');
  if (!ALLOWED_LEADING.test(stripped)) {
    throw new Error(`db: only SELECT/WITH statements are allowed; this one starts with ${JSON.stringify(stripped.slice(0, 20))}`);
  }
  const forbidden = stripped.match(FORBIDDEN);
  if (forbidden !== null) {
    throw new Error(`db: ${JSON.stringify(forbidden[0])} is not allowed in an assertion statement`);
  }
  const statements = stripped.replace(/;\s*$/, '').split(';').filter((part) => part.trim() !== '');
  if (statements.length > 1) throw new Error(`db: ${statements.length} statements were passed; assertions run one at a time`);
}

/** Parse psql's tab-separated, header-bearing output into objects. */
export function parsePsql(output: string): QueryResult {
  const lines = output.split('\n').filter((line) => line !== '');
  if (lines.length === 0) return { columns: [], rows: [] };
  const columns = lines[0]!.split('\t');
  const rows = lines.slice(1).map((line) => {
    const values = line.split('\t');
    const row: Record<string, string> = {};
    columns.forEach((column, index) => {
      row[column] = values[index] ?? '';
    });
    return row;
  });
  return { columns, rows };
}

/** A read-only connection to the stack's database. */
export class Db {
  private readonly role: string;

  private readonly service: string;

  private readonly timeoutMs: number;

  private readonly psqlCommand: string | undefined;

  /** The DBA connection, used only by {@link groundTruth}. Never for an isolation assertion. */
  private readonly psqlSuperCommand: string | undefined;

  constructor(options: DbOptions = {}) {
    this.role = options.role ?? 'wlct_readonly';
    this.service = options.service ?? 'postgres';
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.psqlCommand = options.psqlCommand ?? process.env.E2E_PSQL_COMMAND;
    this.psqlSuperCommand = options.psqlSuperCommand ?? process.env.E2E_PSQL_SUPER_COMMAND;
    if (this.role !== 'wlct_readonly') {
      throw new Error(
        `db: assertions connect as wlct_readonly, not ${JSON.stringify(this.role)}. ` +
          'A suite that asserted through the application role could be fooled by the same bug it is looking for.',
      );
    }
  }

  /** Run one read-only statement and return its rows. */
  async query(sql: string, parameters: ReadonlyArray<string> = []): Promise<QueryResult> {
    // Parameters are inlined as quoted literals rather than sent as a separate wire message, because
    // psql is invoked as a process. Each value is escaped by doubling single quotes, and the guard above
    // has already refused anything that is not a single SELECT.
    let statement = sql;
    for (const value of parameters) {
      const escaped = `'${value.replace(/'/g, "''")}'`;
      statement = statement.replace('?', escaped);
    }
    if (statement.includes('?')) throw new Error('db: more parameters were supplied than the statement has placeholders');
    assertReadOnly(statement);

    const base = 'docker compose -f docker-compose.yml -f docker-compose.e2e.yml';
    // `-A` (unaligned) with `footer=off`, and *not* `-t` (tuples only): the parser below reads the first
    // line as the column names and every later line as a row. `-At` prints no header, so `parsePsql` would
    // read the first *value* as a column name and `scalar()` would return undefined - an assertion that can
    // neither pass nor fail. The footer is switched off because `(1 row)` would otherwise arrive as a row
    // of data.
    const command = this.psqlCommand ?? `${base} exec -T ${this.service} psql -U ${this.role} -d ${process.env.POSTGRES_DB ?? 'copytrade'} -A -P footer=off -F '${TAB}' -c`;
    return this.run(command, statement, sql);
  }

  /**
   * Read ground truth as the database owner, bypassing row-level security.
   *
   * This exists because RLS makes some questions unanswerable through `wlct_readonly`: `users`, `user_roles`
   * and `copy_subscriptions` are all tenant-scoped and FORCEd, so an unscoped `select count(*)` returns
   * **0** whatever the truth is - a "must be 2" assertion fails, and a "must be 0" assertion passes for the
   * wrong reason. Both are worse than no assertion.
   *
   * Use it only for "does this row exist" questions. Every isolation claim (a foreign tenant cannot read or
   * write this) belongs in `query()`, where the role is the one the application would have and RLS applies.
   */
  async groundTruth(sql: string, parameters: ReadonlyArray<string> = []): Promise<QueryResult> {
    let statement = sql;
    for (const value of parameters) {
      statement = statement.replace('?', `'${value.replace(/'/g, "''")}'`);
    }
    if (statement.includes('?')) throw new Error('db: more parameters were supplied than the statement has placeholders');
    assertReadOnly(statement);
    const base = 'docker compose -f docker-compose.yml -f docker-compose.e2e.yml';
    const command =
      this.psqlSuperCommand ??
      `${base} exec -T ${this.service} psql -U wlct_super -d ${process.env.POSTGRES_DB ?? 'copytrade'} -A -P footer=off -F '${TAB}' -c`;
    return this.run(command, statement, sql);
  }

  /** First value of the first row from a {@link groundTruth} read. */
  async groundTruthScalar(sql: string, parameters: ReadonlyArray<string> = []): Promise<string | undefined> {
    const result = await this.groundTruth(sql, parameters);
    const first = result.rows[0];
    if (first === undefined) return undefined;
    const key = result.columns[0]!;
    return first[key];
  }

  private async run(command: string, statement: string, sql: string): Promise<QueryResult> {
    const [program, ...args] = this.splitCommand(command);
    const finalArgs = [...args, statement];

    const output = await new Promise<string>((resolve, reject) => {
      execFile(program!, finalArgs, { timeout: this.timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`db: ${sql} failed: ${stderr.trim() || error.message}`));
          return;
        }
        resolve(stdout);
      });
    });
    return parsePsql(output);
  }

  /** The first value of the first row, or `undefined` when the statement returned nothing. */
  async scalar(sql: string, parameters: ReadonlyArray<string> = []): Promise<string | undefined> {
    const result = await this.query(sql, parameters);
    const first = result.rows[0];
    if (first === undefined) return undefined;
    const key = result.columns[0]!;
    return first[key];
  }

  /**
   * True when the cash ledger agrees with itself: for every (profile, asset) the sum of the entries equals
   * the running balance recorded on the newest entry.
   *
   * The earlier version of this method summed `ledger_entries` by `transaction_id`, a table and a column
   * this schema has never had - so the statement threw, and the two assertions that called it were
   * measuring nothing. `portfolio_cash_ledger_entries` is the real table, `amount` and `running_balance`
   * are decimal strings, and the invariant that can actually be broken is that the running balance drifts
   * from the sum of its own entries. Arithmetic in SQL is exact for `numeric`; the comparison is not a
   * float comparison.
   */
  async ledgerBalances(): Promise<boolean> {
    const value = await this.scalar(
      'select count(*) as mismatched from (' +
        'select profile_id, asset, sum(amount::numeric) as total, ' +
        '(array_agg(running_balance::numeric order by occurred_at desc, created_at desc))[1] as last_balance ' +
        'from portfolio_cash_ledger_entries group by 1, 2 ' +
        'having sum(amount::numeric) <> (array_agg(running_balance::numeric order by occurred_at desc, created_at desc))[1]' +
        ') as mismatched_groups',
    );
    return value === '0';
  }

  /** The RLS posture: every tenant table must have it enabled and forced. */
  async rlsPosture(): Promise<Array<{ table: string; enabled: boolean; forced: boolean }>> {
    const result = await this.query(
      "select relname as table, relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace order by relname",
    );
    return result.rows.map((row) => ({
      table: row.table ?? '',
      enabled: row.enabled === 't' || row.enabled === 'true',
      forced: row.forced === 't' || row.forced === 'true',
    }));
  }

  /** The role's own flags, as the enablement audit reads them. */
  async roleFlags(): Promise<{ superuser: boolean; bypassrls: boolean } | null> {
    const result = await this.query('select rolsuper as superuser, rolbypassrls as bypassrls from pg_roles where rolname = current_user');
    const row = result.rows[0];
    if (row === undefined) return null;
    const truthy = (value: string | undefined): boolean => value === 't' || value === 'true';
    return { superuser: truthy(row.superuser), bypassrls: truthy(row.bypassrls) };
  }

  /** Split a command line into program and arguments, honouring single quotes. */
  private splitCommand(command: string): string[] {
    const parts: string[] = [];
    let current = '';
    let quoted = false;
    for (const character of command) {
      if (character === "'") {
        quoted = !quoted;
        continue;
      }
      if (character === ' ' && !quoted) {
        if (current !== '') parts.push(current);
        current = '';
        continue;
      }
      current += character;
    }
    if (current !== '') parts.push(current);
    return parts;
  }
}

/** Where the evidence of one run is written; the CI job uploads this directory. */
export const EVIDENCE_DIR = '.e2e-run';

/** Write one piece of run evidence, creating the directory when needed. */
export function writeEvidence(file: string, value: unknown): string {
  const target = path.join(EVIDENCE_DIR, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
  return target;
}
