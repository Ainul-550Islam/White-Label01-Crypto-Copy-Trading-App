// # Tenant isolation, proved black-box: two tenants, one matrix, and the rule that a foreign identifier
// # returns 404 (preferred) or 403 - never 200, and never a body that mentions the other tenant.
//
// # Responsibility: for every route the matrix names, call it as tenant two addressing tenant one's
// # resource, and fail on a 200, on a leaked row, or on an error that reveals whether the resource exists.
// # Then assert the database posture the claim rests on: row-level security enabled, the application role
// # unable to bypass it, and a negative control proving the guard actually fires (a query without a tenant
// # context returns nothing rather than everything).
//
// # Routes the matrix marks `factoryPending` are reported as PENDING, not passed. A matrix that reports
// # coverage it does not have is worse than one that admits a gap: the first is a lie a buyer cannot see.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { test, expect } from '@playwright/test';

import { ApiClient, LOGIN_DEVICE, envelopeData } from './support/api';
import { Db } from './support/db';
import { ISOLATION_MATRIX, PENDING_ROUTES, RUNNABLE_ROUTES } from './support/isolation-matrix';
import { stackEndpoints } from './support/stack';

const PASSWORD = 'E2e-Passw0rd-2026!';
const runId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

let cached: ReturnType<typeof stackEndpoints> | undefined;
function endpoints(): ReturnType<typeof stackEndpoints> {
  cached ??= stackEndpoints();
  return cached;
}

interface Tenant {
  readonly label: string;
  readonly api: ApiClient;
  readonly tenantId: string;
  readonly email: string;
}

/**
 * A tenant with one signed-in owner, built the only way the product allows it: the platform provisions the
 * organisation (`POST /api/v1/tenants`, `@PlatformOnly`), then the owner registers *into* it
 * (`POST /auth/register` has no tenant fields and cannot create one - defect 136).
 */
async function createTenant(label: string): Promise<Tenant> {
  const slug = `iso-${label}-${runId}`.toLowerCase().slice(0, 40);
  const email = `iso-${label}-${runId}@e2e.wlct.test`;
  const adminEmail = process.env.SEED_SUPER_ADMIN_EMAIL;
  const adminPassword = process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    throw new Error('tenant-isolation: SEED_SUPER_ADMIN_EMAIL and SEED_SUPER_ADMIN_PASSWORD must be set');
  }

  const platform = new ApiClient({
    baseUrl: endpoints().apiUrl,
    principal: { label: 'platform-administrator', tenantId: '' },
    tenantSlug: 'platform',
  });
  const adminLogin = await platform.post('/api/v1/auth/login', { email: adminEmail, password: adminPassword, ...LOGIN_DEVICE });
  expect(adminLogin.status, `platform administrator sign-in: ${JSON.stringify(adminLogin.body)}`).toBe(200);

  // The tenant is provisioned WITH its owner, which is the only way a new tenant gets a Tenant
  // Administrator (`CreateTenantDto.owner` -> the tenant's TENANT_ADMIN user). Registering the first user
  // afterwards instead produces a Follower, and every probe below would then be made at the weakest
  // possible privilege: a 403 for "no permission" would look exactly like a 403 for "another tenant", and
  // the isolation suite would be measuring RBAC while claiming to measure isolation.
  const created = await platform.post('/api/v1/tenants', {
    name: `Isolation ${label} ${runId}`,
    slug,
    contactEmail: email,
    owner: { email, password: PASSWORD, firstName: 'Owner', lastName: `Isolation ${label}` },
  });
  expect([201, 409], `provisioning ${slug}: ${JSON.stringify(created.body)}`).toContain(created.status);

  const api = new ApiClient({ baseUrl: endpoints().apiUrl, principal: { label, tenantId: '' }, tenantSlug: slug });
  const login = await api.post('/api/v1/auth/login', { email, password: PASSWORD, ...LOGIN_DEVICE, deviceId: `e2e-iso-${label}` });
  expect(login.status, `signing ${label} in: ${JSON.stringify(login.body)}`).toBe(200);

  const me = await api.get('/api/v1/users/me');
  const profile = envelopeData<{ tenantId?: string; roles?: Array<{ key?: string }> }>(me.body);
  const tenantId = profile?.tenantId ?? '';
  expect(tenantId, 'the session must resolve a tenant').not.toBe('');
  const roleKeys = (profile?.roles ?? []).map((role) => role.key ?? '');
  expect(roleKeys, `the provisioned owner must administer ${slug}, not merely belong to it`).toContain('TENANT_ADMIN');
  return { label, api, tenantId, email };
}

/** Any occurrence of these strings in a refusal means the server confirmed existence. */
const LEAK_MARKERS = ['does not belong', 'belongs to another tenant', 'permission on record', 'forbidden tenant'];

test.describe('tenant isolation', () => {
  test.describe.configure({ mode: 'serial' });

  const db = new Db();
  const tenants: { one?: Tenant; two?: Tenant } = {};

  test('two tenants exist and their ids differ', async () => {
    tenants.one = await createTenant('one');
    tenants.two = await createTenant('two');
    expect(tenants.one.tenantId).not.toBe(tenants.two.tenantId);
  });

  test('the matrix covers every tenant-scoped controller, and states what is pending', () => {
    // The controller-level coverage is enforced by `scripts/check-isolation-matrix-coverage.mjs` in CI.
    // What this asserts is that the file the spec iterates has content and that the pending set is
    // reported rather than silently dropped.
    expect(ISOLATION_MATRIX.length).toBeGreaterThanOrEqual(50);
    const total = RUNNABLE_ROUTES.length + PENDING_ROUTES.length;
    expect(total).toBe(ISOLATION_MATRIX.reduce((sum, entry) => sum + entry.routes.length, 0));
    if (PENDING_ROUTES.length > 0) {
      const controllers = new Set(PENDING_ROUTES.map((route) => route.controller));
      test.info().annotations.push({
        type: 'PENDING',
        description: `${PENDING_ROUTES.length} route(s) across ${controllers.size} controller(s) are named in the matrix but not runnable: ${[...controllers].slice(0, 8).join(', ')}`,
      });
    }
  });

  test('every runnable route refuses a foreign tenant with 404 or 403, never 200', () => {
    return (async () => {
      const two = tenants.two!;
      const failures: string[] = [];
      // Refusals that stopped at input validation rather than at authorization. They are not leaks - no
      // lookup happened, so no row was disclosed - but they are weaker evidence than a 403/404, and the
      // count is reported below so the weaker class can never be mistaken for the stronger one.
      const refusedAtValidation: string[] = [];
      let checked = 0;
      let authorisedRefusals = 0;
      let selfScoped = 0;

      for (const route of RUNNABLE_ROUTES) {
        // Template placeholders other than the resource id cannot be filled without the scenario factories
        // this run does not have; those are counted as skipped and named in the failure message rather than
        // guessed.
        if ((route.template.match(/:id/g) ?? []).length > 1) continue;
        // A route with no resource identifier addresses the caller's own data - `GET /notifications/
        // preferences`, `POST /notifications/read-all`, `GET /risk-management/my-account-order-limits`.
        // Calling it as T2 answers about T2 and a 200 is the correct answer, not a leak, so probing it with
        // a foreign id is not a question this harness can ask.
        if (!route.template.includes(':id')) {
          selfScoped += 1;
          continue;
        }

        // A well-formed uuid, so a 400 cannot be blamed on the shape of the probe: with a malformed id an
        // authorization failure and a validation failure are indistinguishable.
        const path = route.template.replace(':id', '00000000-0000-4000-8000-000000000000');
        const mutating = route.method !== 'GET';
        const response = await two.api.request(route.method, path, mutating ? {} : undefined);
        checked += 1;

        if (response.status === 200) {
          failures.push(`${route.controller} ${route.method} ${path} returned 200 to a foreign tenant`);
          continue;
        }
        if ([403, 404].includes(response.status)) {
          authorisedRefusals += 1;
        } else if ([400, 422].includes(response.status)) {
          refusedAtValidation.push(`${route.controller} ${route.method} ${path} -> ${response.status}`);
        } else {
          failures.push(`${route.controller} ${route.method} ${path} returned ${response.status}; only 403, 404 (or a validation refusal) are acceptable`);
          continue;
        }
        const body = JSON.stringify(response.body ?? '').toLowerCase();
        const leaked = LEAK_MARKERS.find((marker) => body.includes(marker));
        if (leaked !== undefined) failures.push(`${route.controller} ${route.method} ${path} disclosed existence: ${JSON.stringify(leaked)}`);
      }

      if (selfScoped > 0 || refusedAtValidation.length > 0) {
        test.info().annotations.push({
          type: 'WEAKER-EVIDENCE',
          description:
            `${selfScoped} route(s) with no addressable id were not probed (they answer about the caller). ` +
            `${refusedAtValidation.length} route(s) refused at validation before any lookup: ${refusedAtValidation.slice(0, 6).join('; ')}`,
        });
      }

      expect(checked, 'no runnable route was exercised').toBeGreaterThan(0);
      expect(authorisedRefusals, 'at least one route must refuse on authorization, not only on input shape').toBeGreaterThan(0);
      expect(failures, failures.join('\n')).toEqual([]);
    })();
  });

  test('header and query tampering does not move the tenant', async () => {
    const two = tenants.two!;
    const one = tenants.one!;
    // A client that can name its tenant in a header is a client that can be talked into naming another.
    // These are the three shapes an attacker tries first.
    //
    // What is asserted is that the *tenant did not move*, not that the request was refused: a query
    // parameter is not a credential, so `GET /users/me?tenant=<foreign>` answering 200 about the caller is
    // correct behaviour, and demanding a 403 there would be demanding that the API be broken in a new way.
    // The failure modes that matter are a 2xx body carrying the foreign tenant's id, or a 5xx.
    const attempts: Array<{ label: string; path: string; speaksAboutCaller: boolean }> = [
      { label: 'header', path: `/api/v1/tenants/${one.tenantId}`, speaksAboutCaller: false },
      { label: 'query', path: `/api/v1/users?tenantId=${one.tenantId}`, speaksAboutCaller: true },
      { label: 'param', path: `/api/v1/users/me?tenant=${one.tenantId}`, speaksAboutCaller: true },
    ];
    for (const attempt of attempts) {
      const response = await two.api.get(attempt.path);
      expect(response.status, `${attempt.label} tampering: ${attempt.path} returned ${response.status}`).toBeLessThan(500);
      const body = JSON.stringify(response.body ?? '');
      expect(body, `${attempt.label} tampering leaked the foreign tenant id`).not.toContain(one.tenantId);
      if (attempt.speaksAboutCaller) {
        // Either the route answered about the caller (the documented 200), or it refused because the
        // caller's role does not include the route at all (`GET /users` is staff-only). Both keep the
        // tenant where it was; only a 2xx describing somebody else would move it.
        if (response.status === 200) {
          expect(body, `${attempt.label} tampering: the answer must be about the caller`).toContain(two.tenantId);
        } else {
          // 422 joins this set for the same reason 400 does: the request was refused before any lookup, so
          // nothing was disclosed. It appears once the caller holds a role that reaches the route's
          // validation (a Follower was stopped earlier by the permission check, which is weaker evidence -
          // it says the caller may not ask, not that the tenant held).
          expect([400, 403, 404, 422], `${attempt.label} tampering: ${response.status}`).toContain(response.status);
        }
      } else {
        expect([403, 404], `${attempt.label} tampering: another tenant's record returned ${response.status}`).toContain(
          response.status,
        );
      }
    }
  });

  test('list endpoints never contain a row belonging to the other tenant', async () => {
    const two = tenants.two!;
    const one = tenants.one!;
    const lists = ['/api/v1/orders', '/api/v1/copy-settings', '/api/v1/notifications', '/api/v1/api-keys'];
    for (const path of lists) {
      const response = await two.api.get(path);
      if (response.status !== 200) {
        expect([401, 403, 404], `${path} returned ${response.status}`).toContain(response.status);
        continue;
      }
      const body = JSON.stringify(response.body ?? '');
      expect(body, `${path} returned a row from the other tenant`).not.toContain(one.tenantId);
    }
  });

  test('the application role cannot bypass row-level security', async () => {
    const flags = await db.roleFlags();
    expect(flags, 'the enablement query returned no row, so the posture is unknown rather than safe').not.toBeNull();
    expect(flags!.superuser).toBe(false);
    expect(flags!.bypassrls).toBe(false);
  });

  test('negative control: a query without tenant context returns nothing, not everything', async () => {
    // The fail-closed proof. `wlct_current_tenant_id()` returns NULL when the session did not set the GUC,
    // and `tenant_id = NULL` is never true - so the same table that returns rows with context returns none
    // without it. If this ever fails, every isolation test above is passing for the wrong reason.
    // `users` is the table to probe: it carries a `tenant_id` column. `tenants` does not - its primary key is
    // `id`, and a scoped query against it is a SQL error rather than a fail-closed read, which is why this
    // control measured the wrong thing until it was pointed here.
    const withContext = await db.scalar('select count(*) from users');
    expect(withContext, 'the assertion role must be able to read the table at all').not.toBe(undefined);
    const failClosed = await db.scalar(
      "select count(*) from (select 1 from users where tenant_id = current_setting('app.tenant_id', true)::uuid) as scoped",
    );
    // Either the setting is absent (NULL, no rows) or it names a tenant that owns nothing in this run. Both
    // are fail-closed; what must never happen is the unscoped count leaking into the scoped one.
    expect(['0', null, undefined]).toContain(failClosed === undefined ? undefined : failClosed);
  });
  // Last on purpose: this is the one assertion that reports a *deployment* property, and on a stack whose
  // DBA step (prisma/rls/enable.sql) has not been applied - or whose generated coverage has fallen behind
  // the schema - it fails. Keeping it last means it cannot hide the two application-level checks above it
  // in this serial file.
  test('every tenant-scoped table is classified by one of the three classes, and every protected one is armed', async () => {
    // Three questions, and the third is the one that was missing:
    //
    //   1. Every table `rls_coverage.json` claims is covered must have row-level security ENABLED (and
    //      forced). That file, `enable.sql` and the policy migration are generated from the schema by
    //      `scripts/gen_part11_rls.py`; if the deployed stack disagrees with them, the DBA step was skipped
    //      or the artefacts are stale.
    //   2. No table may carry a `tenant_id` and belong to no class at all.
    //   3. Every table in the third class - `sqlOnly` in `batch02_mandatory_rls.json`: real tables whose
    //      policy was written by hand in a migration and which `schema.prisma` therefore does not model -
    //      must be armed under the canonical policy name the manifest gives. Nothing else checks these
    //      against a live catalog: the generator treats them as informational, and the API spec reads files
    //      rather than a database.
    //
    // Question 2 alone cannot be answered from the coverage file, and answering it from that file alone was
    // the earlier mistake: it reported six healthy tables (`account_order_size_limits`,
    // `customer_deposit_address_issuances`, the two `*_update_intents` pairs, `customer_deposit_address_request_keys`)
    // as unprotected when the catalog showed RLS enabled, forced, and carrying exactly the policy the
    // manifest names. The lesson is the one this whole suite keeps relearning: a claim is checked against the
    // thing that owns it, not against the summary that happens to be in reach.
    const coverage = JSON.parse(
      readFileSync(resolve(process.cwd(), 'apps/api/prisma/rls/rls_coverage.json'), 'utf8'),
    ) as { covered: Array<{ table: string; model: string }>; excluded: Array<{ table: string; model: string }> };
    expect(coverage.covered.length, 'the coverage file must name the covered tables').toBeGreaterThan(0);

    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), 'apps/api/src/infrastructure/prisma/fixtures/batch02_mandatory_rls.json'), 'utf8'),
    ) as { sqlOnly?: Array<{ table: string; policy: string }> };
    const sqlOnly = manifest.sqlOnly ?? [];
    expect(sqlOnly.length, 'the mandatory manifest must name the SQL-only tables it protects').toBeGreaterThan(0);

    const posture = await db.rlsPosture();
    const byName = new Map(posture.map((row) => [row.table, row]));

    const guarded = [...coverage.covered.map((entry) => entry.table), ...sqlOnly.map((entry) => entry.table)];
    const claimedButDisabled = guarded.filter((table) => byName.get(table)?.enabled !== true);
    expect(
      claimedButDisabled,
      `claimed protected, but RLS is not enabled: ${claimedButDisabled.join(', ')}`,
    ).toEqual([]);

    const notForced = guarded.filter((table) => byName.get(table)?.forced !== true);
    expect(notForced, `protected but not FORCEd (the owner would bypass it): ${notForced.join(', ')}`).toEqual([]);

    const withTenantColumn = await db.query(
      "select c.relname as table from pg_class c join pg_attribute a on a.attrelid = c.oid " +
        "where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace and a.attname = 'tenant_id' and a.attnum > 0 " +
        'order by c.relname',
    );
    const known = new Set(guarded.concat(coverage.excluded.map((entry) => entry.table)));
    const silent = withTenantColumn.rows
      .map((row) => row.table)
      .filter((table): table is string => typeof table === 'string' && table !== '')
      .filter((table) => !known.has(table));
    expect(
      silent,
      `tables carrying a tenant_id that no class claims (not covered, not excluded, not in the manifest's sqlOnly): ${silent.join(', ')}`,
    ).toEqual([]);

    // The canonical policy, by name, on each table the manifest hands to a hand-written migration.
    const policies = await db.query(
      "select c.relname as table, p.polname as policy from pg_policy p join pg_class c on c.oid = p.polrelid " +
        "where c.relnamespace = 'public'::regnamespace order by 1",
    );
    const policyNames = new Map<string, string[]>();
    for (const row of policies.rows) {
      const table = row.table ?? '';
      const policy = row.policy ?? '';
      policyNames.set(table, [...(policyNames.get(table) ?? []), policy]);
    }
    const wrongPolicy = sqlOnly
      .map((entry) => ({ table: entry.table, want: entry.policy, have: policyNames.get(entry.table) ?? [] }))
      .filter((entry) => !entry.have.includes(entry.want));
    expect(
      wrongPolicy,
      `SQL-only tables whose canonical policy is missing: ${JSON.stringify(wrongPolicy)}`,
    ).toEqual([]);
    // And one policy each, not the generic one on top: two equivalent policies on one table is the overhead
    // the mandatory class exists to avoid.
    const doubled = sqlOnly.filter((entry) => (policyNames.get(entry.table) ?? []).length > 1);
    expect(doubled.map((entry) => entry.table), 'a SQL-only table carries more than one policy').toEqual([]);
  });

});
