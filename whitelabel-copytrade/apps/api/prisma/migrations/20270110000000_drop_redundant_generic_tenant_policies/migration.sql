-- Drop the generic Part 11 tenant policy where a table already carries its own, mandatory one.
--
-- Every row here had TWO equivalent policies: the table-specific policy that
-- `fixtures/batch02_mandatory_rls.json` names as canonical (and that
-- `customer-settings-rls-db.spec.ts` asserts is the only one), plus the generic
-- `tenant_isolation` that `scripts/gen_part11_rls.py` installed on every tenant-covered table. The
-- generator's coverage set did not know about the canonical-name convention, so the two conventions
-- collided on eight tables. `copy_budgets` was reconciled inside
-- `20270105000000_force_customer_settings_rls` (its own guard requires exactly one policy there);
-- the seven below are the rest.
--
-- The generator now withholds these tables from the generic sweep (that is what the `mandatory`
-- class in `scripts/gen_part11_rls.py` and `rls_coverage.json` means), so this migration is the
-- one-time cleanup of what the earlier sweeps already installed - not a rule that has to be applied
-- again.
--
-- Security effect: none. Both policies were FOR ALL / PERMISSIVE / TO PUBLIC with a fail-closed
-- predicate - `tenant_id = wlct_current_tenant_id()` for the function-based tables, and the
-- equivalent inline `NULLIF(current_setting('app.tenant_id', true), '')::uuid` for the GUC ones - so
-- the surviving policy admits exactly the rows the pair admitted, and RLS stays enabled and forced.
-- The guard refuses to drop anything unless the canonical policy is still there.
--
-- Found by applying the chain to an empty PostgreSQL and running the database-gated specs, which is
-- the only path that can see it: every unit test mocks Prisma, so the duplicate was invisible.
DO $$
DECLARE item record; surviving integer;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('account_recovery_tokens', 'account_recovery_token_tenant_isolation'),
    ('copy_budget_reduction_intents', 'copy_budget_reduction_tenant_isolation'),
    ('governance_audit_export_intents', 'governance_audit_export_intent_tenant_isolation'),
    ('login_devices', 'login_device_tenant_isolation'),
    ('mobile_push_attempts', 'mobile_push_attempt_tenant_isolation'),
    ('mobile_push_devices', 'mobile_push_device_tenant_isolation'),
    ('withdrawal_destinations', 'withdrawal_destination_tenant_isolation')
  ) AS expected(table_name, policy_name)
  LOOP
    SELECT count(*) INTO surviving
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = item.table_name
        AND p.polname = item.policy_name AND p.polpermissive AND p.polcmd = '*'
        AND p.polroles = ARRAY[0::oid];
    IF surviving <> 1 THEN
      RAISE EXCEPTION 'Refusing to drop the generic policy on %: its canonical policy % is missing',
        item.table_name, item.policy_name;
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', 'tenant_isolation', item.table_name);
  END LOOP;
END $$;

-- `copy_budgets` is reconciled by the earlier migration, but it is repeated here so this file is
-- also correct on a database that somehow skipped that reconciliation.
DO $$
DECLARE surviving integer;
BEGIN
  SELECT count(*) INTO surviving
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'copy_budgets'
      AND p.polname = 'copy_budget_tenant_isolation' AND p.polpermissive AND p.polcmd = '*'
      AND p.polroles = ARRAY[0::oid];
  IF surviving <> 1 THEN
    RAISE EXCEPTION 'Refusing to drop the generic policy on copy_budgets: copy_budget_tenant_isolation is missing';
  END IF;
END $$;
DROP POLICY IF EXISTS "tenant_isolation" ON "copy_budgets";
