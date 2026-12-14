-- # Responsibility: creates the two roles the E2E and demo stack connect as, idempotently.
--
-- Two roles, because the suite needs to prove two different things:
--
--   wlct_app      - what the API and the worker connect as. NOSUPERUSER, NOBYPASSRLS, NOCREATEDB,
--                   NOCREATEROLE. Row-level security therefore applies to it in full: a query that
--                   forgets its tenant filter returns no rows. This is the role every isolation test
--                   is really about; a suite that ran as the owner would prove nothing.
--
--   wlct_readonly - what the test assertions connect as. SELECT on the public schema, nothing else.
--                   The DB assertions in `tests/e2e/fullstack/support/db.ts` read rows through it, and
--                   that helper refuses any statement that is not a SELECT - so even the helper cannot
--                   turn a proof into a mutation.
--
-- Both grants mirror `apps/api/prisma/rls/grant.sql`: the catalog read on `pg_roles` is what the
-- enablement audit uses to answer "can the role I am connected as walk past RLS?", and a role that
-- cannot see its own row keeps that audit failing closed rather than passing by absence.
--
-- Idempotent by construction: every statement is guarded, so running this file twice is a no-op and
-- running it against a cluster where the roles already exist with the right flags changes nothing.
-- It creates no database and drops nothing - a role that already owns objects is left alone.

\set ON_ERROR_STOP on

-- --- wlct_app -----------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wlct_app') THEN
    CREATE ROLE wlct_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
    RAISE NOTICE 'e2e-roles: created wlct_app';
  ELSE
    RAISE NOTICE 'e2e-roles: wlct_app already exists, leaving its attributes alone';
  END IF;
END
$$;

-- --- wlct_readonly ------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wlct_readonly') THEN
    CREATE ROLE wlct_readonly LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    RAISE NOTICE 'e2e-roles: created wlct_readonly';
  ELSE
    RAISE NOTICE 'e2e-roles: wlct_readonly already exists, leaving its attributes alone';
  END IF;
END
$$;

-- A role that already existed may carry the wrong flags; make the two that matter explicit, because
-- the whole point of the app role is that neither is set. This is idempotent and safe on a role that
-- already has them false.
ALTER ROLE wlct_app NOBYPASSRLS NOSUPERUSER;
ALTER ROLE wlct_readonly NOBYPASSRLS NOSUPERUSER;

-- --- privileges ---------------------------------------------------------------------------------
-- Grant CONNECT on whatever database this script is run against, resolved at run time: the file is
-- executed by `scripts/e2e-stack.sh psql-ro`, which does not pass a database name in.
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO wlct_app, wlct_readonly', current_database());
END
$$;
GRANT USAGE ON SCHEMA public TO wlct_app, wlct_readonly;

-- The app role writes; the read-only role only reads. Sequences are granted to the writer because an
-- INSERT against a serial column needs them, and to nobody else.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO wlct_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO wlct_app;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO wlct_readonly;

-- Tables created later by migrations inherit the same grants; without this, a migration would silently
-- produce a table the assertion role cannot see.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO wlct_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO wlct_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO wlct_readonly;

-- The catalog read the enablement audit needs, exactly as apps/api/prisma/rls/grant.sql grants it.
GRANT SELECT ON pg_catalog.pg_roles TO wlct_app, wlct_readonly;

-- --- post-condition, asserted rather than assumed -----------------------------------------------
-- Fails loudly if the cluster ended up with a role that can walk past row-level security: the suite
-- would then pass for the wrong reason, which is worse than not running it at all.
DO $$
DECLARE
  offender text;
BEGIN
  SELECT rolname INTO offender
    FROM pg_roles
   WHERE rolname IN ('wlct_app', 'wlct_readonly')
     AND (rolsuper OR rolbypassrls)
   LIMIT 1;
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'e2e-roles: % can bypass row-level security; the isolation suite would prove nothing', offender;
  END IF;
  RAISE NOTICE 'e2e-roles: ok, neither role is superuser nor bypassrls';
END
$$;
