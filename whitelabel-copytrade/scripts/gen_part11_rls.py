"""Generate the Part 11 row-level-security artefacts from schema.prisma.

WHY A GENERATOR AND NOT A HAND-WRITTEN MIGRATION: the tenant-table set is
exactly "models whose `tenantId` column is non-nullable" - and that set is a
property of the schema, which changes with every part. A hand-maintained SQL
list rots silently: the next part adds an `orders`-like table, forgets the
policy, and the defence layer quietly defends one table less than everyone
believes it covers. Here the drift is impossible by construction: rerun this
generator and the coverage JSON, the migration, and the enable/disable
scripts agree with the schema, and the API spec (rls-coverage.spec.ts)
re-parses the schema on every test run and refuses the difference.

Emitted artefacts (all complete, all deterministic - sorted, fixed header):

  apps/api/prisma/migrations/<stamp>_rls_policy_gap_close/migration.sql
      functions + one policy per covered table. Strictly additive. It
      DELIBERATELY does not ENABLE row-level security: enabling while any
      write path still omits `set_config('app.tenant_id', …)` converts a
      deployment misconfiguration into an outage - so enablement is the
      separate, checklist-gated `prisma/rls/enable.sql` DBA step.

  apps/api/prisma/rls/enable.sql   - per-table ENABLE + FORCE + the
      pre-flight checklist and post-enable verification queries.
  apps/api/prisma/rls/disable.sql  - the exact inverse (rollback path).
  apps/api/prisma/rls/grant.sql    - the one catalog read the enablement audit
      needs, and the file the engine's 503 message names. It exists because an
      operator told to "apply the grant" has to be able to open something; a
      refusal that points at a file nobody wrote is a second incident.
  apps/api/prisma/rls/rls_coverage.json - the machine-readable truth the
      spec pins.

Excluded tables (nullable tenantId: roles, subscription_plans, audit_logs,
security_events, kill_switches, ops_alerts, ops_incidents) carry
platform-wide rows where a strict tenant policy would hide rows that are not
anybody's secret, while the tenant-bearing rows stay app-filtered by the
tenant-scoped factory; the exclusion is stated in every artefact and the
coverage JSON rather than being an omission.

MANDATORY tables (the third class) are the ones named by
`apps/api/src/infrastructure/prisma/fixtures/batch02_mandatory_rls.json`: tables
that already carry their own, table-specific tenant policy under a canonical
name, because a later part needed a rule the generic one cannot express (a GUC
variation, a narrower command set, a definer path). For those tables:

  * no generic `tenant_isolation` policy is emitted (the canonical one is the
    policy - two equivalent policies on one table is pure overhead, and it makes
    "does this table have its mandatory policy?" unanswerable by inspection);
  * `enable.sql` still ENABLEs and FORCEs them - they must be protected; and
  * `disable.sql` does NOT touch them. This is the whole point of the class: a
    mechanical rollback of the Part 11 sweep must never be able to strip
    protection that was added deliberately somewhere else. The rollback path for
    a mandatory table is a reviewed migration, not a generated file.

Before this class existed the two conventions collided silently: eight mandatory
tables ended up with a duplicate policy, and `disable.sql` would have disarmed
every one of them.

Run: `python3 scripts/gen_part11_rls.py [--stamp YYYYMMDDHHMMSS]` from the
repository root. The stamp exists so CI/re-runs target one migration folder.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] if "__file__" in globals() else Path(".")
SCHEMA = ROOT / "apps" / "api" / "prisma" / "schema.prisma"
MIGRATIONS = ROOT / "apps" / "api" / "prisma" / "migrations"
RLS_DIR = ROOT / "apps" / "api" / "prisma" / "rls"

FUNCTION_NAME = "wlct_current_tenant_id"
POLICY_NAME = "tenant_isolation"

# The mandatory-policy manifest, owned by the API specs that assert it against a live catalog
# (customer-settings-rls-db.spec.ts). Read, never written: the generator has to agree with the
# convention instead of inventing a second copy of it.
MANDATORY_MANIFEST = (
    ROOT / "apps" / "api" / "src" / "infrastructure" / "prisma" / "fixtures" / "batch02_mandatory_rls.json"
)


def parse_tenant_tables() -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    """(covered, excluded) by (table, model) sorted by table name."""
    text = SCHEMA.read_text(encoding="utf-8")
    covered: list[tuple[str, str]] = []
    excluded: list[tuple[str, str]] = []
    for m in re.finditer(r"^model (\w+) \{(.*?)^\}", text, re.M | re.S):
        name, body = m.group(1), m.group(2)
        map_m = re.search(r'@@map\("([^"]+)"\)', body)
        if map_m is None:
            continue
        table = map_m.group(1)
        if re.search(r"^\s*tenantId\s+String\s+@", body, re.M):
            uuid_col = re.search(r"^\s*tenantId\s+String\s+@[^\n]*@db\.Uuid", body, re.M)
            if uuid_col is None:
                raise SystemExit(
                    f"{name}: tenantId is non-nullable but not @db.Uuid - the policy "
                    "function returns uuid; decide the cast deliberately before shipping"
                )
            covered.append((table, name))
        elif re.search(r"^\s*tenantId\s+String\?\s+@", body, re.M):
            excluded.append((table, name))
    return sorted(covered), sorted(excluded)


def parse_mandatory() -> dict[str, str]:
    """table -> canonical policy name, for the tables that carry their own policy."""
    if not MANDATORY_MANIFEST.is_file():
        raise SystemExit(
            f"mandatory manifest missing at {MANDATORY_MANIFEST} - the generator refuses to guess "
            "which tables own their policy"
        )
    manifest = json.loads(MANDATORY_MANIFEST.read_text(encoding="utf-8"))
    entries = list(manifest.get("modeled", [])) + list(manifest.get("sqlOnly", []))
    return {entry["table"]: entry["policy"] for entry in entries}


def header(what: str, stamp: str) -> str:
    return f"""-- # Responsibility: scripts/gen_part11_rls.py generates additive tenant-isolation policies and synchronized enable/disable artifacts.
-- Part 11 ({what}). Generated by scripts/gen_part11_rls.py - do not hand-edit;
-- rerun the generator. Schema stamp: {stamp}.
--
-- Row-level security is the layer BELOW the tenant-scoped Prisma factory: the
-- factory cannot forget its WHERE, and even if a path bypassed the factory,
-- the database would still refuse the row. No GUC means no rows:
-- `wlct_current_tenant_id()` returns NULL when `app.tenant_id` is unset, and
-- `tenant_id = NULL` is never true - fail-closed, which is the only
-- acceptable default for a defence layer.
"""


def prior_policy_tables(stamp: str) -> set[str]:
    """Return tables already covered by earlier additive Part 11 migrations."""
    covered: set[str] = set()
    migration_pattern = re.compile(
        r"^(\d{14})_(?:part11_row_level_security|rls_policy_gap_close|rls_coverage_reconcile)$"
    )
    policy_pattern = re.compile(r'CREATE\s+POLICY\s+\w+\s+ON\s+"([^"]+)"', re.IGNORECASE)
    for migration_dir in MIGRATIONS.iterdir():
        if not migration_dir.is_dir():
            continue
        match = migration_pattern.match(migration_dir.name)
        if match is None or match.group(1) >= stamp:
            continue
        migration_file = migration_dir / "migration.sql"
        if not migration_file.is_file():
            continue
        for policy_match in policy_pattern.finditer(migration_file.read_text(encoding="utf-8")):
            covered.add(policy_match.group(1))
    return covered


def build_migration(
    covered: list[tuple[str, str]],
    excluded: list[tuple[str, str]],
    stamp: str,
    already_covered_tables: set[str] | None = None,
    mandatory: dict[str, str] | None = None,
) -> str:
    already_covered_tables = already_covered_tables or set()
    mandatory = mandatory or {}
    new_covered = [
        (table, model)
        for table, model in covered
        if table not in already_covered_tables and table not in mandatory
    ]
    lines = [header("migration: functions + policies (NOT enabling)", stamp)]
    lines.append(f"""
-- The single source of the request's tenant, read from the transaction-local
-- GUC that PrismaService.withTenantRls() sets via set_config(..., true).
-- STABLE so the planner evaluates it once per query, not per row.
CREATE OR REPLACE FUNCTION {FUNCTION_NAME}() RETURNS uuid
LANGUAGE sql STABLE
AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
""")
    for table, model in new_covered:
        lines.append(f"""
-- {model}
CREATE POLICY {POLICY_NAME} ON "{table}"
    AS PERMISSIVE
    FOR ALL
    TO PUBLIC
    USING (tenant_id = {FUNCTION_NAME}())
    WITH CHECK (tenant_id = {FUNCTION_NAME}());""")
    lines.append("")
    lines.append(
        """
-- Deliberately NOT enabled here. `ALTER TABLE ... ENABLE ROW LEVEL SECURITY`
-- (and FORCE) is the prisma/rls/enable.sql DBA step, run only after the
-- pre-flight checklist there passes - enabling before every write path
-- adopts withTenantRls() turns defence into outage, and that trade is made
-- once, on purpose, by a human with the checklist.
--
-- Excluded by design (nullable tenantId; platform-scoped rows):
"""
    )
    for table, model in excluded:
        lines.append(f"--   {table:<34s} ({model})")
    lines.append(
        """-- Their tenant-bearing rows remain filtered by the tenant-scoped factory;
-- a strict policy here would hide the NULL-tenant platform rows that are
-- nobody's cross-tenant secret. The exclusion is a decision, listed in
-- rls_coverage.json and pinned by rls-coverage.spec.ts - never an oversight.
"""
    )
    lines.append("\n-- Covered by their own mandatory policy instead of `tenant_isolation` (batch-02 manifest):\n")
    for table, model in covered:
        if table in mandatory:
            lines.append(f"--   {table:<34s} ({model}) -> {mandatory[table]}")
    lines.append(
        """-- Adding the generic policy to these tables as well would leave every one of them
-- with two equivalent policies, which is how "does this table have its mandatory
-- policy?" stopped being answerable by inspection. Their canonical policy is installed
-- by the migration that owns the rule, and customer-settings-rls-db.spec.ts asserts it.
"""
    )
    return "\n".join(lines).replace("\n\n\n", "\n\n").rstrip() + "\n"


def build_enable(covered: list[tuple[str, str]], excluded: list[tuple[str, str]], stamp: str) -> str:
    tables = "\n".join(
        f'ALTER TABLE "{t}" ENABLE ROW LEVEL SECURITY;\n'
        f'ALTER TABLE "{t}" FORCE ROW LEVEL SECURITY;'
        for t, _ in covered
    )
    checks = "\n".join(f'--   SELECT count(*) FROM "{t}";' for t, _ in covered[:3])
    return f"""{header("enable: the DBA step", stamp)}
-- PRE-FLIGHT CHECKLIST - all of it, or do not run this file:
--
--  1. Every API write/read path for a covered table runs inside
--     PrismaService.withTenantRls(tenantId, ...) (which issues
--     set_config('app.tenant_id', $1, true) as the transaction's first
--     statement). Grep the module for direct prisma.<model> usage outside
--     the scoped client as part of the review.
--  2. The application role has neither BYPASSRLS nor superuser:
--        SELECT rolname, rolbypassrls, rolsuper
--        FROM pg_roles WHERE rolname = current_user;
--     FORCE below covers the table OWNER; it does not cover those two
--     privileges, and a role that has them makes the whole exercise
--     theatre. Deployment roles get exactly what they need, nothing more.
--  3. Queue-side writers (audit, alerts, incidents - the excluded nullable
--     tables) are confirmed unaffected: they are not covered here.
--  4. Rollback rehearsed: prisma/rls/disable.sql returns to today's state
--     exactly (NO FORCE, DISABLE, then the migration's objects stay
--     defined and inert).
--  5. Run at low traffic. Enabling is a catalog flip per table; in-flight
--     transactions without the GUC start seeing zero rows immediately -
--     which is the point, and the reason it is a scheduled operation.

-- --- covered tables ({len(covered)}) -------------------------------------------
{tables}

-- --- post-enable verification (manual, expect each count to match the
-- --- seeded tenant's own rows under that tenant's GUC, and zero without) --
-- BEGIN; SELECT set_config('app.tenant_id', '<tenant-uuid>', true);
{checks}
-- ROLLBACK;
-- Without the GUC, every covered table must read 0 rows as the app role.

-- Excluded (platform-scoped, nullable tenantId) - intentionally untouched:
{chr(10).join(f"--   {t} ({m})" for t, m in excluded)}
"""


def build_disable(covered: list[tuple[str, str]], stamp: str, mandatory: dict[str, str] | None = None) -> str:
    mandatory = mandatory or {}
    tables = "\n".join(
        f'ALTER TABLE "{t}" NO FORCE ROW LEVEL SECURITY;\n'
        f'ALTER TABLE "{t}" DISABLE ROW LEVEL SECURITY;'
        for t, _ in covered
        if t not in mandatory
    )
    withheld = "\n".join(
        f"--   {t:<34s} ({m}) -> {mandatory[t]}"
        for t, m in covered
        if t in mandatory
    )
    return f"""{header("disable: the rollback of the Part 11 sweep - and NOT of mandatory protection", stamp)}
-- Policies and the GUC function remain defined (inert while RLS is off), so
-- this file is one-way reversible by re-running enable.sql once the
-- checklist passes again.
--
-- DELIBERATELY NOT THE EXACT INVERSE OF enable.sql. The tables below keep their
-- row-level security when this file runs. They are the batch-02 mandatory tables: their
-- policies were added because a rollback of the Part 11 sweep must not be able to strip
-- protection that was added deliberately (customer settings, credentials, withdrawal
-- destinations, push devices, recovery tokens). Un-protecting one of them is a reviewed
-- migration with its own reasoning, never a generated rollback.
--
-- Withheld here ({len(mandatory)}):
{withheld}
{tables}
"""


def build_grant(stamp: str) -> str:
    """The catalog read the enablement audit performs, and nothing else.

    Kept inside the generator rather than hand-written into `prisma/rls/` for the same reason the
    other three artefacts are: that directory is reproducible from `schema.prisma`, and a
    hand-authored file in it would be the one file a rerun either deletes or contradicts.
    """
    return f"""{header("grant: the catalog read the enablement audit needs", stamp)}
-- WHY THIS FILE EXISTS. The enablement audit asks the database who is connected and whether that
-- role can walk past row-level security:
--
--     SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user;
--
-- When that query returns nothing the audit refuses (ProbeRoleUnknown -> 503
-- ENABLEMENT_ROLE_UNKNOWN in services/execution-engine/app/routers/enablement.py) instead of
-- reading "no row" as "no bypass". `pg_roles` is readable by PUBLIC in a vanilla cluster, so the
-- clusters that trip this are the ones that hardened their catalog by revoking PUBLIC read -
-- which is precisely where the grant below is owed rather than noise.
--
-- WHAT IT GRANTS, in full: SELECT on one catalog view. Not BYPASSRLS, not superuser, not SELECT on
-- any tenant table. A role that has to find out whether it holds a privilege is not thereby given
-- the privilege, and enable.sql's pre-flight refuses a role that holds either - so granting either
-- here would make this file the thing it exists to detect.

-- The grantee is whatever your DATABASE_URL names. `wlct_app` is the role this repository's own
-- .env.example DSN uses, and nothing in this tree decides a deployment's role name for it; change
-- the one line below on a cluster that calls the role something else. Run the file through psql,
-- since \\set is a psql meta-command and not SQL.
\\set approle wlct_app

GRANT SELECT ON pg_catalog.pg_roles TO :"approle";

-- --- post-grant verification, as the app role, in one transaction ------------------------------
-- BEGIN;
-- SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user;
-- ROLLBACK;
-- One row with both flags false is the state the audit grades. Zero rows keeps the 503, and a row
-- with either flag true is caught by enable.sql's checklist before a policy is enabled - the
-- ordering is deliberate, because a bypass discovered after enablement is an outage report and a
-- bypass discovered before it is a declined deployment.

-- --- inverse -----------------------------------------------------------------------------------
-- REVOKE SELECT ON pg_catalog.pg_roles FROM :"approle";
-- Only to undo this file. A cluster that revoked PUBLIC read on the catalog views does not need
-- this revoke to return to its own baseline, and running it there would leave the audit unable to
-- read the flag it is supposed to grade - the 503 is the safer outcome of the two.
"""


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--stamp", default="20261101000000")
    args = parser.parse_args()

    covered, excluded = parse_tenant_tables()
    mandatory = parse_mandatory()
    if len(covered) < 20:
        raise SystemExit(f"schema parse produced only {len(covered)} covered tables - refusing")
    # The manifest also names SQL-only tables - ones the RLS work adds by hand and schema.prisma
    # therefore does not model (`account_order_size_limits`, `customer_deposit_address_issuances`,
    # ...). They cannot be "covered" by a schema-derived generator, so they are informational here:
    # their policies live in the migrations that own them, and dropping one of their names from this
    # generator's view is not a loss of protection.
    covered_tables = {table for table, _ in covered}
    sql_only_mandatory = sorted(set(mandatory) - covered_tables)
    mandatory = {table: policy for table, policy in mandatory.items() if table in covered_tables}
    if not mandatory:
        raise SystemExit(
            "the mandatory manifest shares no table with the schema-derived covered set - the "
            "generator would silently reserve nothing"
        )

    previously_covered = prior_policy_tables(args.stamp)
    policy_delta = [(table, model) for table, model in covered if table not in previously_covered]

    # One table list, two files. `enable.sql` and `disable.sql` are rendered from
    # the SAME `covered` list in this process, and the pair is re-derived from
    # the rendered text below before either file is written: an ENABLE without
    # its DISABLE is a rollback path that silently leaves one table protected
    # (or unprotected) forever, and the execution engine's Part 15 parity test
    # pins the two files as an exact pair. Deriving them from one list makes the
    # counts agree by construction; the check makes a future refactor that
    # reintroduces a second list fail here instead of in a release.
    enable_sql = build_enable(covered, excluded, args.stamp)
    disable_sql = build_disable(covered, args.stamp, mandatory)
    enable_tables = set(re.findall(r'ALTER TABLE "([^"]+)" ENABLE ROW LEVEL SECURITY;', enable_sql))
    disable_tables = set(re.findall(r'ALTER TABLE "([^"]+)" DISABLE ROW LEVEL SECURITY;', disable_sql))
    forced_tables = set(re.findall(r'ALTER TABLE "([^"]+)" FORCE ROW LEVEL SECURITY;', enable_sql))
    unforced_tables = set(re.findall(r'ALTER TABLE "([^"]+)" NO FORCE ROW LEVEL SECURITY;', disable_sql))
    # The pair is exact for every table EXCEPT the mandatory ones, which enable.sql arms and
    # disable.sql deliberately leaves alone. That exception is now the invariant, so it is checked
    # as precisely as the old equality was: the two sets must differ by exactly the manifest.
    withheld = set(mandatory) & enable_tables
    if not (disable_tables == unforced_tables):
        raise SystemExit(
            "disable.sql is not internally consistent: "
            f"disable={len(disable_tables)} no-force={len(unforced_tables)}; "
            f"only in disable={sorted(disable_tables - unforced_tables)[:5]} "
            f"only in no-force={sorted(unforced_tables - disable_tables)[:5]}"
        )
    if enable_tables != forced_tables:
        raise SystemExit(
            "enable.sql does not ENABLE and FORCE the same tables: "
            f"only enabled={sorted(enable_tables - forced_tables)[:5]} "
            f"only forced={sorted(forced_tables - enable_tables)[:5]}"
        )
    if disable_tables | withheld != enable_tables or disable_tables & withheld:
        raise SystemExit(
            "enable.sql / disable.sql differ by something other than the mandatory manifest: "
            f"only in enable={sorted(enable_tables - (disable_tables | withheld))[:5]} "
            f"only in disable={sorted(disable_tables - enable_tables)[:5]} "
            f"withheld={len(withheld)} of {len(mandatory)} manifest entries"
        )
    if len(enable_tables) != len(covered):
        raise SystemExit(
            f"rendered pair covers {len(enable_tables)} tables but the schema parse found {len(covered)}"
        )

    mig_dir = MIGRATIONS / f"{args.stamp}_rls_policy_gap_close"
    mig_dir.mkdir(parents=True, exist_ok=True)
    (mig_dir / "migration.sql").write_text(
        build_migration(covered, excluded, args.stamp, previously_covered, mandatory),
        encoding="utf-8",
    )
    RLS_DIR.mkdir(parents=True, exist_ok=True)
    (RLS_DIR / "enable.sql").write_text(enable_sql, encoding="utf-8")
    (RLS_DIR / "disable.sql").write_text(disable_sql, encoding="utf-8")
    (RLS_DIR / "grant.sql").write_text(build_grant(args.stamp), encoding="utf-8")
    (RLS_DIR / "rls_coverage.json").write_text(
        json.dumps(
            {
                "schema": "part11-rls-coverage-v1",
                "stamp": args.stamp,
                "policyName": POLICY_NAME,
                "functionName": FUNCTION_NAME,
                "covered": [{"table": t, "model": m} for t, m in covered],
                # A subset of `covered` whose policy is table-specific and mandatory: armed by
                # enable.sql, never disarmed by disable.sql, and not given the generic policy.
                "mandatory": [
                    {"table": t, "model": m, "policy": mandatory[t]} for t, m in covered if t in mandatory
                ],
                "excluded": [{"table": t, "model": m} for t, m in excluded],
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    print(f"covered: {len(covered)} tables, excluded: {len(excluded)}, mandatory: {len(withheld)}")
    print(f"enable: {len(enable_tables)} tables (ENABLE + FORCE); disable: {len(disable_tables)} tables; withheld for mandatory protection: {len(withheld)}")
    print(f"additive migration policies: {len(policy_delta)} new tables")
    print(f"wrote {mig_dir}/migration.sql, {RLS_DIR}/{{enable,disable,grant}}.sql, rls_coverage.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
