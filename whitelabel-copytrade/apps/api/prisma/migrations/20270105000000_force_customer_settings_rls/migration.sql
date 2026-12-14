-- These settings tables are read and written through tenant-scoped
-- transactions. Their existing tenant policies were installed by the Batch 03
-- and Batch 04 policy migrations. Keep their mandatory protection independent
-- of the older Part 11 operator enable/disable pair: that rollback script
-- must not silently disable security on newer customer-facing tables.
-- Deploy only after all instances and legacy writers have been upgraded to
-- set app.tenant_id for these tables; a non-tenant-aware writer fails closed.
BEGIN;
SET LOCAL search_path = pg_catalog, public;

-- Reconciliation, not a behaviour change. `20261220000000_rls_policy_gap_close` - a generated
-- Part 11 artifact - installed its generic `tenant_isolation` policy on `copy_budgets` five days
-- before `20261225000000_copy_budget_rls` installed the canonical, table-specific
-- `copy_budget_tenant_isolation`. The generator could not know that this table's policy was
-- already promised under a specific name in `fixtures/batch02_mandatory_rls.json`, so the table
-- ended up with two equivalent policies. The assertion below - and
-- `customer-settings-rls-db.spec.ts` - require exactly one, and the canonical name is the specific
-- one, so the generic leftover is the one to remove. Dropping it cannot widen access: both carried
-- the same fail-closed predicate, and RLS on this table stays enabled and forced either way.
--
-- Without this line a fresh `prisma migrate deploy` from an empty database fails HERE, on the
-- policy_count assertion, which is how this was found: the chain had never been applied to an
-- empty PostgreSQL in this batch, so nothing had ever exercised the two policies coexisting.
DROP POLICY IF EXISTS "tenant_isolation" ON "copy_budgets";

DO $$
DECLARE item record; policy_count integer; matching_count integer;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('copy_budgets', 'copy_budget_tenant_isolation'),
    ('user_preferences', 'tenant_isolation')
  ) AS expected(table_name, policy_name)
  LOOP
    SELECT count(*), count(*) FILTER (WHERE p.polname = item.policy_name
      AND p.polpermissive AND p.polcmd = '*' AND p.polroles = ARRAY[0::oid]
      AND pg_get_expr(p.polqual, p.polrelid) = '(tenant_id = wlct_current_tenant_id())'
      AND pg_get_expr(p.polwithcheck, p.polrelid) = '(tenant_id = wlct_current_tenant_id())')
      INTO policy_count, matching_count
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = item.table_name;
    IF policy_count <> 1 OR matching_count <> 1 THEN
      RAISE EXCEPTION 'Required tenant policy is missing or ambiguous for %', item.table_name;
    END IF;
  END LOOP;
END $$;
ALTER TABLE "copy_budgets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "copy_budgets" FORCE ROW LEVEL SECURITY;
ALTER TABLE "user_preferences" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_preferences" FORCE ROW LEVEL SECURITY;
COMMIT;
