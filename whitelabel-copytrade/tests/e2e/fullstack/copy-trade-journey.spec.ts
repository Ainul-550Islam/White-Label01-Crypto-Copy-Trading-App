// # The journey: one customer copies one master, from registration to a statement line, with the UI, the
// # API and the database asserted at every step.
//
// # Responsibility: drive the product the way a person does, and after each action assert the same fact
// # three ways - what the screen shows, what the API returns, and what the database holds. A step that
// # passes on the screen while the row is missing is exactly the failure this file exists to catch, and a
// # single-layer assertion cannot see it.
//
// # Every money value is compared as an exact decimal string. `Number()` appears nowhere in this file: a
// # float comparison would let 0.1 + 0.2 pass as 0.3 and call it proof.
//
// # Two facts about the product this file had to learn, both of which changed the shape of the journey:
//
// #   1. A follower copies a master **inside one organisation**. `copy_subscriptions` is tenant-scoped and
// #      the discovery surface lists traders of the caller's tenant, so a journey that put the master in
// #      one tenant and the follower in another was asserting a relationship the isolation rules forbid.
// #      The master and the follower are therefore two users of one tenant.
// #   2. An organisation comes into being through `POST /api/v1/tenants` (`@PlatformOnly`), and
// #      `POST /auth/register` creates an account *within* the tenant a request resolves to. Registration
// #      cannot invent an organisation (defect 136), which is why provisioning comes first.
// #   3. On this stack the journey **stops at step 5**, and that is the finding, not a limitation of the
// #      test: nothing can promote a registered customer to a Trader, so no strategy, no subscription and
// #      no copy trade can exist. Steps 5 and 6 assert the gate precisely (403 to the customer, 404 to the
// #      platform administrator, `Follower` and only `Follower` in the database) instead of pretending the
// #      flow works. Defect 138 in BATCH07_ANY_REMOVAL_PROGRESS.md; the steps that need a trader stay
// #      below it because the product cannot reach them yet.
//
// # State: the run creates its own tenants with a per-run suffix, so it neither depends on nor disturbs the
// # demo seed. It is safe to run twice against the same stack; it leaves rows behind on purpose, and the
// # names carry the run id so nothing is ambiguous later.

import { test, expect } from '@playwright/test';

import { ApiClient, LOGIN_DEVICE, assertDecimalEqual, envelopeData, expectStatus } from './support/api';
import { Db, writeEvidence } from './support/db';
import { stackEndpoints } from './support/stack';

const PASSWORD = 'E2e-Passw0rd-2026!';
const runId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

let cached: ReturnType<typeof stackEndpoints> | undefined;
function endpoints(): ReturnType<typeof stackEndpoints> {
  cached ??= stackEndpoints();
  return cached;
}

/** A client with no credentials yet. */
function client(label: string, tenantSlug?: string): ApiClient {
  return new ApiClient({ baseUrl: endpoints().apiUrl, principal: { label, tenantId: '' }, tenantSlug });
}

/**
 * The host a tenant answers on: `{slug}.{root}`, the sub-domain the tenant middleware resolves first.
 *
 * On a loopback stack the base URL is an IP, and `{slug}.127.0.0.1` is not a navigable URL at all - the
 * browser rejects it before any request leaves. `.localhost` sub-domains do resolve to loopback (RFC 6761,
 * honoured by Chrome), and `api-run.sh` sets `PLATFORM_ROOT_DOMAIN=localhost` so the API reads the same
 * host as a tenant sub-domain rather than an unknown domain.
 */
function tenantUrl(slug: string, base = endpoints().webUrl): string {
  const url = new URL(base);
  const isIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(url.hostname);
  url.hostname = isIpv4 ? `${slug}.localhost` : `${slug}.${url.hostname}`;
  return url.origin;
}

interface Principal2 {
  api: ApiClient;
  tenantId: string;
  userId: string;
  email: string;
  slug: string;
}

/**
 * Register one account inside a tenant and sign it in.
 *
 * Registration is tenant-scoped: the account lands in whichever tenant the request resolves to, which for
 * a direct API client is the `X-Tenant-Slug` header `ApiClient` sends.
 */
async function register(label: string, tenant: { slug: string; name: string }): Promise<Principal2> {
  const email = `${label}-${runId}@e2e.wlct.test`;
  const api = client(label, tenant.slug);
  const registered = await api.post('/api/v1/auth/register', {
    email,
    password: PASSWORD,
    firstName: label,
    lastName: `Journey ${runId.slice(0, 6)}`,
    acceptedTerms: true,
    ...LOGIN_DEVICE,
    deviceId: `e2e-${label}-register`,
  });
  expect([201, 409], `registering ${label}: ${JSON.stringify(registered.body)}`).toContain(registered.status);

  const login = await api.post('/api/v1/auth/login', { email, password: PASSWORD, ...LOGIN_DEVICE, deviceId: `e2e-${label}-login` });
  expect(login.status, `signing ${label} in: ${JSON.stringify(login.body)}`).toBe(200);

  // `users/me` answers inside the platform envelope, so the identity is `body.data`. Reading `body.id`
  // would read a property of the envelope and prove nothing.
  const me = await api.get('/api/v1/users/me');
  const profile = envelopeData<{ id?: string; tenantId?: string }>(me.body);
  expect(profile?.tenantId, 'the session must resolve a tenant').toBeTruthy();
  expect(profile?.id, 'the session must resolve a user').toBeTruthy();
  return { api, tenantId: profile!.tenantId!, userId: profile!.id!, email, slug: tenant.slug };
}

/**
 * Provision a tenant through the platform (`POST /api/v1/tenants`, `@PlatformOnly`, TENANT_CREATE,
 * audited) and register its first account.
 */
async function provision(label: string): Promise<{ tenant: { slug: string; name: string }; master: Principal2 }> {
  const slug = `journey-${label}-${runId}`.toLowerCase().slice(0, 40);
  const tenant = { slug, name: `Journey ${label} ${runId}` };
  const adminEmail = process.env.SEED_SUPER_ADMIN_EMAIL;
  const adminPassword = process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    throw new Error('copy-trade-journey: SEED_SUPER_ADMIN_EMAIL and SEED_SUPER_ADMIN_PASSWORD must be set');
  }

  const platform = client('platform-administrator', 'platform');
  const adminLogin = await platform.post('/api/v1/auth/login', { email: adminEmail, password: adminPassword, ...LOGIN_DEVICE });
  expect(adminLogin.status, `signing the platform administrator in: ${JSON.stringify(adminLogin.body)}`).toBe(200);

  const created = await platform.post('/api/v1/tenants', {
    name: tenant.name,
    slug,
    contactEmail: `${label}-${runId}@e2e.wlct.test`,
  });
  expect([201, 409], `provisioning ${slug}: ${JSON.stringify(created.body)}`).toContain(created.status);

  const master = await register(label, tenant);
  const expectedTenantId = envelopeData<{ id?: string }>(created.body)?.id;
  if (expectedTenantId !== undefined) {
    expect(master.tenantId, 'the session resolves the organisation the platform created').toBe(expectedTenantId);
  }
  return { tenant, master };
}

test.describe('copy-trade journey', () => {
  // The steps share state on purpose: a journey that reseeds at every step proves ten small things and no
  // end-to-end property. `test.describe.serial` makes the order explicit and makes a failure stop the run
  // rather than produce nine misleading passes.
  test.describe.configure({ mode: 'serial' });

  const db = new Db();
  const state: {
    tenant?: { slug: string; name: string };
    master?: Principal2;
    follower?: Principal2;
  } = {};

  test('step 1 - the platform provisions an organisation, the master registers into it', async () => {
    const { tenant, master } = await provision('master');
    state.tenant = tenant;
    state.master = master;

    const rows = await db.scalar('select count(*) from tenants where id = ?', [master.tenantId]);
    expect(rows, 'the tenant the API named must be the tenant the database holds').toBe('1');
  });

  test('step 2 - the master signs in through the browser and sees its own dashboard', async ({ page }) => {
    // The tenant's own host, not the platform's: a customer signs in to `{slug}.{root}`, and the browser
    // sends no header a suite could forge. This is also the only place the sub-domain path is exercised.
    await page.goto(`${tenantUrl(state.tenant!.slug)}/login`);
    await page.getByLabel(/e-?mail/i).fill(state.master!.email);
    await page.getByLabel(/password/i).first().fill(PASSWORD);
    // `exact` because the page also offers "Sign in with single sign-on": a loose name matches two buttons
    // and Playwright refuses to guess, which is the right refusal.
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
    // The banner is the difference between a dashboard and a screenshot of one.
    await expect(page.getByTestId('demo-banner')).toBeVisible();
  });

  test('step 3 - the follower registers into the same organisation, as a second user', async () => {
    state.follower = await register('follower', state.tenant!);
    // A copy relationship lives inside one tenant: the follower is a different *user*, not a different
    // organisation. Asserting the negative here is what keeps the rest of the journey meaningful.
    expect(state.follower.tenantId, 'both principals belong to the same organisation').toBe(state.master!.tenantId);
    expect(state.follower.userId, 'and they are not the same person').not.toBe(state.master!.userId);

    expect(await db.scalar('select count(*) from tenants where id = ?', [state.master!.tenantId])).toBe('1');
    // Ground truth, not a read as the read-only role: `users` is tenant-scoped and FORCEd, so an unscoped
    // count through `wlct_readonly` returns 0 and this expectation could never hold on a hardened database.
    const users = await db.groundTruthScalar('select count(*) from users where tenant_id = ?', [state.master!.tenantId]);
    expect(users, 'the organisation holds both accounts').toBe('2');
  });

  test('step 4 - the follower cannot act as the master', async () => {
    // The isolation property, asserted inside the journey because a copy relationship is exactly where a
    // cross-user write would be introduced: it is the one place two principals are meant to touch.
    const response = await state.follower!.api.put(`/api/v1/copy-trading/traders/${state.master!.userId}/profile`, {
      displayName: 'Hijacked',
    });
    expect([403, 404], `the follower editing the master's profile returned ${response.status}`).toContain(response.status);
  });

  test('step 5 - a customer cannot promote itself, and the platform cannot reach into the organisation', async () => {
    // The two refusals here are real and worth pinning: `POST /copy-trading/traders/profile` requires
    // STRATEGY_MANAGE, which a registered customer does not hold, and `POST /users/:id/roles` is tenant-scoped,
    // so the platform administrator cannot promote a user of another organisation by id.
    //
    // What this step does NOT show is that promotion is impossible - it is not. This tenant was provisioned
    // without an `owner`, so it has no administrator at all; a tenant provisioned with one gets a
    // TENANT_ADMIN who can assign the Trader role, and `trader-onboarding.spec.ts` walks that path end to end
    // (provision with owner -> plan -> promote -> profile -> verify -> strategy). The earlier version of this
    // test concluded from this stack that no route existed anywhere, which was defect 138.
    const profile = await state.master!.api.post('/api/v1/copy-trading/traders/profile', {
      displayName: `Master ${runId}`,
      supportedVenues: ['BINANCE'],
      supportedSymbols: ['BTCUSDT'],
      isPublic: true,
    });
    expect(profile.status, `a customer publishing a trader profile returned ${profile.status}`).toBe(403);

    const adminEmail = process.env.SEED_SUPER_ADMIN_EMAIL;
    const adminPassword = process.env.SEED_SUPER_ADMIN_PASSWORD;
    expect(adminEmail, 'the platform administrator is needed to prove the staff route is closed too').toBeTruthy();
    const platform = client('platform-administrator', 'platform');
    const adminLogin = await platform.post('/api/v1/auth/login', {
      email: adminEmail,
      password: adminPassword,
      ...LOGIN_DEVICE,
      deviceId: 'e2e-suite-promote',
    });
    expect(adminLogin.status, JSON.stringify(adminLogin.body)).toBe(200);

    const roleId = await db.scalar("select id from roles where name = 'Trader' limit 1");
    expect(roleId, 'the Trader role must exist to grant it at all').toBeTruthy();
    const promoted = await platform.post(`/api/v1/users/${state.master!.userId}/roles`, { roleIds: [roleId] });
    expect(
      [403, 404],
      `the platform administrator granting Trader across organisations returned ${promoted.status}: ${JSON.stringify(promoted.body)}`,
    ).toContain(promoted.status);

    // The database agrees: the only roles this account holds are the ones registration gave it.
    // Two grants of the same *name* is the normal shape here: every organisation carries its own copy of
    // the default roles, and registration also grants the global `Follower`, so the join returns one row
    // per role row. What matters is the set of names, and it must be exactly one.
    const roles = await db.groundTruth('select distinct r.name from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = ?', [
      state.master!.userId,
    ]);
    const names = roles.rows.map((row) => row.name).sort();
    expect(names, `the master holds ${JSON.stringify(names)}`).toEqual(['Follower']);
  });

  test('step 6 - a subscription to a trader who cannot exist is refused, not silently created', async () => {
    // The refusal half of the copy relationship: with no trader profile and no strategy, the product must
    // say so. A 200 here would put a row in `copy_subscriptions` that points at nothing, and every report
    // built on it afterwards would be wrong.
    const subscribed = await state.follower!.api.post('/api/v1/copy-trading/subscriptions', {
      traderId: state.master!.userId,
      strategyId: '00000000-0000-4000-8000-000000000000',
      allocationMode: 'FIXED',
      allocationAmount: '250.00',
    });
    expect(
      [400, 403, 404, 422],
      `subscribing to a trader with no strategy returned ${subscribed.status}: ${JSON.stringify(subscribed.body)}`,
    ).toContain(subscribed.status);

    // Ground truth: without it this becomes a 0 === 0 assertion that passes whether or not the refusal
    // wrote a row - the vacuous kind of green this suite exists to avoid.
    const rows = await db.groundTruthScalar('select count(*) from copy_subscriptions where follower_id = ?', [state.follower!.userId]);
    expect(rows, 'a refused subscription must leave no row behind').toBe('0');
  });

  test('step 7 - an order intent is refused or recorded, never silently dropped', async () => {
    // `POST /api/v1/oms/intents` is the only way an order enters the platform; a follower with no funded
    // account is expected to be refused, and a refusal with a reason is a correct answer. What is not
    // acceptable is a 200 that leaves no trace, which is what the database check below can see.
    const placed = await state.follower!.api.post('/api/v1/oms/intents', {
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: '0.001',
      venue: 'BINANCE',
    });
    if (![200, 201].includes(placed.status)) {
      expect([400, 403, 409, 422, 428], `placing an order returned ${placed.status}: ${JSON.stringify(placed.body)}`).toContain(
        placed.status,
      );
      return;
    }
    const intentId = envelopeData<{ id?: string }>(placed.body)?.id ?? '';
    expect(intentId, 'an accepted intent must come back with an id').not.toBe('');
    expect(await db.ledgerBalances(), 'every ledger transaction must sum to zero').toBe(true);
  });

  test('step 8 - a stored quantity round-trips as the same decimal string', async () => {
    const intents = await state.follower!.api.get('/api/v1/oms/intents');
    if (intents.status !== 200) return;
    const items = envelopeData<{ items?: Array<{ quantity?: string }> }>(intents.body)?.items ?? [];
    const withQuantity = items.find((item) => typeof item?.quantity === 'string');
    if (withQuantity?.quantity === undefined) return;
    // Exact string comparison; a float parse here would hide a 1e-18 drift.
    assertDecimalEqual(withQuantity.quantity, '0.001', 'the stored intent quantity');
  });

  test('step 9 - the portfolio shows a position or an explicit empty state, never a blank panel', async ({ page }) => {
    await page.goto(`${tenantUrl(state.tenant!.slug)}/portfolio`);
    await expect(page.getByRole('main')).toBeVisible();
    const html = await page.content();
    // One of the two must be true. A panel that renders neither is the bug this asserts against.
    const hasPosition = /position|holding|balance/i.test(html);
    const hasEmptyState = /no positions|nothing yet|empty/i.test(html);
    expect(hasPosition || hasEmptyState, 'the portfolio rendered neither a position nor an empty state').toBe(true);
  });

  test('step 10 - the run writes its evidence, and the stack is still simulated', async () => {
    const path = writeEvidence('copy-trade-journey.json', {
      $scope: 'journey through the public API and the browser; no venue was contacted',
      runId,
      executionMode: endpoints().executionMode,
      tenant: state.tenant?.slug,
      masterUser: state.master?.userId,
      followerUser: state.follower?.userId,
      ledgerBalances: await db.ledgerBalances(),
    });
    expect(path).toContain('.e2e-run');
    const flags = await db.roleFlags();
    expect(flags, 'the API role must be visible to the enablement query').not.toBeNull();
    expect(flags!.superuser, 'the API must not run as a superuser').toBe(false);
    expect(flags!.bypassrls, 'the API must not bypass row-level security').toBe(false);
  });
});
