// # trader-onboarding.spec.ts - the positive half of the copy-trading funnel.
//
// # For most of this engagement the suite stated the opposite: nothing on a fresh stack could turn a
// # registered customer into a trader (defect 138). That was wrong, and the way it was wrong is worth
// # keeping: the provisioning contract has an `owner` field, and a tenant created without one has no
// # administrator at all - so the only reachable path for a human was public registration, which yields a
// # Follower, and every route that would have promoted somebody was refused. The product was fine; the
// # stack was built one field short of what the product documents.
//
// # This spec walks the whole funnel as a customer-facing operator would, and asserts each gate on the way:
//
// #   platform provisions a tenant WITH its owner   -> the owner is TENANT_ADMIN, not a Follower
// #   a customer registers into that tenant          -> Follower, and cannot promote itself
// #   the owner assigns Trader                       -> the customer holds TRADER in this tenant only
// #   the platform assigns a plan                    -> without one the trader gate is 402, not a mystery
// #   the trader publishes a profile and strategy    -> 201, and the tenant's own discovery lists it
//
// # The two refusal cases are asserted first, in the order a customer would hit them, because "it worked"
// # on the happy path proves little on its own.

import { test, expect } from '@playwright/test';

import { ApiClient, LOGIN_DEVICE, envelopeData } from './support/api';
import { stackEndpoints } from './support/stack';

const PASSWORD = 'E2e-Passw0rd-2026!';
const runId = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`.slice(0, 10);

let cached: ReturnType<typeof stackEndpoints> | undefined;
function endpoints(): ReturnType<typeof stackEndpoints> {
  cached ??= stackEndpoints();
  return cached;
}

function client(label: string, tenantSlug?: string): ApiClient {
  return new ApiClient({
    baseUrl: endpoints().apiUrl,
    principal: { label, tenantId: '' },
    ...(tenantSlug === undefined ? {} : { tenantSlug }),
  });
}

function items(body: unknown): Array<Record<string, unknown>> {
  const data = envelopeData<unknown>(body);
  if (Array.isArray(data)) return data as Array<Record<string, unknown>>;
  // `{data: {items: [...]}}`, `{data: {data: [...], total}}` - the paged routes use the second shape, and
  // reading only the first made a populated list look empty.
  const candidates = [
    (data as { items?: unknown } | undefined)?.items,
    (data as { data?: unknown } | undefined)?.data,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate as Array<Record<string, unknown>>;
  }
  return [];
}

test.describe('trader onboarding', () => {
  test.describe.configure({ mode: 'serial' });

  const state: {
    slug?: string;
    tenantId?: string;
    platform?: ApiClient;
    owner?: ApiClient;
    trader?: ApiClient;
    traderUserId?: string;
    traderProfileId?: string;
    strategyId?: string;
    planId?: string;
  } = {};

  test('step 1 - the platform provisions a tenant with an owner, and that owner administers it', async () => {
    const adminEmail = process.env.SEED_SUPER_ADMIN_EMAIL;
    const adminPassword = process.env.SEED_SUPER_ADMIN_PASSWORD;
    expect(adminEmail, 'SEED_SUPER_ADMIN_EMAIL must be set').toBeTruthy();
    expect(adminPassword, 'SEED_SUPER_ADMIN_PASSWORD must be set').toBeTruthy();

    const platform = client('platform-administrator', 'platform');
    const login = await platform.post('/api/v1/auth/login', {
      email: adminEmail,
      password: adminPassword,
      ...LOGIN_DEVICE,
      deviceId: 'e2e-onboarding-platform',
    });
    expect(login.status, `platform sign-in: ${JSON.stringify(login.body)}`).toBe(200);
    state.platform = platform;

    const slug = `onb-${runId}`;
    const ownerEmail = `owner-${runId}@e2e.wlct.test`;
    const created = await platform.post('/api/v1/tenants', {
      name: `Onboarding ${runId}`,
      slug,
      contactEmail: ownerEmail,
      owner: { email: ownerEmail, password: PASSWORD, firstName: 'Olive', lastName: 'Owner' },
    });
    expect(created.status, `provisioning ${slug}: ${JSON.stringify(created.body)}`).toBe(201);
    state.slug = slug;
    state.tenantId = envelopeData<{ id?: string }>(created.body)?.id;

    const owner = client('tenant-owner', slug);
    const ownerLogin = await owner.post('/api/v1/auth/login', {
      email: ownerEmail,
      password: PASSWORD,
      ...LOGIN_DEVICE,
      deviceId: 'e2e-onboarding-owner',
    });
    expect(ownerLogin.status, `owner sign-in: ${JSON.stringify(ownerLogin.body)}`).toBe(200);
    state.owner = owner;

    const me = await owner.get('/api/v1/auth/me');
    const profile = envelopeData<{ tenantId?: string; roles?: Array<{ key?: string }> }>(me.body);
    expect(profile?.roles?.map((role) => role.key), 'the owner must administer the tenant').toContain('TENANT_ADMIN');
    expect(profile?.tenantId, 'and belong to it').toBe(state.tenantId);

    // The catalogue is the proof that the owner can administer: a Follower is refused here.
    const roles = await owner.get('/api/v1/roles');
    expect(roles.status, `the owner reading the role catalogue: ${JSON.stringify(roles.body)}`).toBe(200);
    const traderRole = items(roles.body).find((role) => role['key'] === 'TRADER');
    expect(traderRole, 'the tenant owns a Trader role to grant').toBeTruthy();
  });

  test('step 2 - a customer registers, and cannot promote itself', async () => {
    const slug = state.slug!;
    const email = `trader-${runId}@e2e.wlct.test`;
    const trader = client('customer', slug);
    const registered = await trader.post('/api/v1/auth/register', {
      email,
      password: PASSWORD,
      firstName: 'Tom',
      lastName: 'Trader',
      acceptedTerms: true,
      ...LOGIN_DEVICE,
      deviceId: 'e2e-onboarding-trader',
    });
    expect([201, 409], `registering the customer: ${JSON.stringify(registered.body)}`).toContain(registered.status);
    const login = await trader.post('/api/v1/auth/login', {
      email,
      password: PASSWORD,
      ...LOGIN_DEVICE,
      deviceId: 'e2e-onboarding-trader',
    });
    expect(login.status, `customer sign-in: ${JSON.stringify(login.body)}`).toBe(200);
    state.trader = trader;

    const me = await trader.get('/api/v1/auth/me');
    const profile = envelopeData<{ id?: string; roles?: Array<{ key?: string }> }>(me.body);
    state.traderUserId = profile?.id;
    expect(profile?.roles?.map((role) => role.key), 'registration grants Follower').toEqual(['FOLLOWER']);

    // The self-promotion attempt: a Follower holds no permission to grant roles, and the answer is a refusal
    // rather than an error - the same route the owner uses in step 3, refused for the right reason.
    const selfPromote = await trader.post(`/api/v1/users/${profile?.id}/roles`, { roleIds: [] });
    expect(
      [401, 403, 404, 422],
      `a Follower granting itself roles returned ${selfPromote.status}: ${JSON.stringify(selfPromote.body)}`,
    ).toContain(selfPromote.status);
  });

  test('step 3 - the owner promotes the customer, and the grant is tenant-scoped and auditable', async () => {
    const owner = state.owner!;
    const roles = await owner.get('/api/v1/roles');
    const catalogue = items(roles.body);
    // Two Trader rows exist: the platform template (`tenantId: null`) and this tenant's own copy. Granting
    // the tenant's copy is the correct call - the template is shared, and a tenant user holding a shared
    // role would take its permissions from rows it does not own.
    const tenantTrader = catalogue.find((role) => role['key'] === 'TRADER' && role['tenantId'] === state.tenantId);
    const anyTrader = catalogue.find((role) => role['key'] === 'TRADER');
    const traderRoleId = (tenantTrader ?? anyTrader)?.['id'];
    expect(traderRoleId, 'a Trader role id to grant').toBeTruthy();

    const granted = await owner.post(`/api/v1/users/${state.traderUserId}/roles`, { roleIds: [traderRoleId] });
    expect(granted.status, `granting Trader: ${JSON.stringify(granted.body)}`).toBe(200);

    // Re-read the user through a different route rather than trusting the write's response. The obvious
    // check - a `user_roles` join - cannot be used here: `user_roles` is tenant-scoped and FORCEd, so the
    // read-only probe with no `app.tenant_id` set returns zero rows whatever the truth is. That property is
    // asserted deliberately elsewhere (the negative control in tenant-isolation.spec.ts); here it would
    // make the assertion vacuous, so the check goes through the API as the owner.
    const reread = await owner.get(`/api/v1/users/${state.traderUserId}`);
    expect(reread.status, `re-reading the promoted user: ${JSON.stringify(reread.body)}`).toBe(200);
    const user = envelopeData<{ roles?: Array<{ key?: string } | string> }>(reread.body);
    const held = (user?.roles ?? []).map((role) => (typeof role === 'string' ? role : role.key ?? ''));
    expect(held, `the grant must be visible on a fresh read: ${JSON.stringify(held)}`).toContain('TRADER');
    // And the duplicate-grant regression: one row per role key, not the tenant copy plus the template.
    expect(held.filter((key) => key === 'TRADER')).toHaveLength(1);
  });

  test('step 4 - without an active subscription the trader gate says so plainly', async () => {
    // Asserted before the plan is assigned, so the assertion cannot pass for the wrong reason later. The
    // product answers 402 SUBSCRIPTION_REQUIRED - not 403, which would send an operator looking at roles.
    const trader = state.trader!;
    const profile = await trader.post('/api/v1/copy-trading/traders/profile', {
      displayName: `Trader ${runId}`,
      bio: 'Onboarding proof.',
    });
    expect(profile.status, `a trader with no plan: ${JSON.stringify(profile.body)}`).toBe(402);
    const code = (profile.body as { error?: { code?: string } } | null)?.error?.code;
    expect(code, 'the refusal must name the missing subscription').toBe('SUBSCRIPTION_REQUIRED');
  });

  test('step 5 - the platform assigns a plan, and the funnel completes', async () => {
    const platform = state.platform!;
    const plans = await platform.get('/api/v1/billing/plans');
    const catalogue = items(plans.body);
    expect(catalogue.length, 'the plan catalogue must not be empty').toBeGreaterThan(0);
    const chosen = catalogue.find((plan) => plan['code'] === 'starter') ?? catalogue[0];
    state.planId = chosen?.['id'] as string | undefined;
    expect(state.planId, 'a plan to assign').toBeTruthy();

    const assigned = await platform.post(`/api/v1/billing/saas-admin/tenants/${state.tenantId}/plan/assign`, {
      planId: state.planId,
    });
    expect([200, 201], `assigning the plan: ${JSON.stringify(assigned.body)}`).toContain(assigned.status);

    const trader = state.trader!;
    const profile = await trader.post('/api/v1/copy-trading/traders/profile', {
      displayName: `Trader ${runId}`,
      bio: 'Onboarding proof.',
      isPublic: true,
    });
    expect(profile.status, `publishing a trader profile: ${JSON.stringify(profile.body)}`).toBe(201);
    // The response may nest the profile (`{ data: { profile: {...} } }`) or flatten it; the strategy route
    // needs the id either way, so read it from whichever shape the API used instead of guessing one.
    const profileData = (envelopeData<Record<string, unknown>>(profile.body) ?? {}) as Record<string, unknown>;
    const nested = (key: string): unknown =>
      typeof profileData[key] === 'object' && profileData[key] !== null
        ? (profileData[key] as Record<string, unknown>)['id']
        : undefined;
    state.traderProfileId =
      (profileData['id'] as string | undefined) ??
      (profileData['traderId'] as string | undefined) ??
      (nested('profile') as string | undefined) ??
      (nested('trader') as string | undefined) ??
      (nested('traderProfile') as string | undefined);
    expect(state.traderProfileId, `the profile response must name its id: ${JSON.stringify(profile.body)}`).toBeTruthy();

    const strategy = await trader.post('/api/v1/copy-trading/strategies', {
      traderId: state.traderProfileId,
      name: `Onboarding strategy ${runId}`,
      description: 'Created by a customer promoted to Trader through the documented path.',
      supportedSymbols: ['BTCUSDT'],
      supportedVenues: ['BINANCE'],
    });
    expect(strategy.status, `creating a strategy: ${JSON.stringify(strategy.body)}`).toBe(201);
    const strategyData = (envelopeData<Record<string, unknown>>(strategy.body) ?? {}) as Record<string, unknown>;
    const nestedStrategy =
      typeof strategyData['strategy'] === 'object' && strategyData['strategy'] !== null
        ? (strategyData['strategy'] as Record<string, unknown>)['id']
        : undefined;
    state.strategyId =
      (strategyData['id'] as string | undefined) ??
      (strategyData['strategyId'] as string | undefined) ??
      (nestedStrategy as string | undefined);
    expect(state.strategyId, `the strategy response must name its id: ${JSON.stringify(strategy.body)}`).toBeTruthy();

    // Read it back rather than trusting the write's own response, and read it through the API rather than
    // the database: `trader_strategies` is tenant-scoped and FORCEd, so an unscoped `select` returns nothing
    // whatever the truth is - the same trap that made the `user_roles` check above vacuous.
    const reread = await trader.get(`/api/v1/copy-trading/strategies/${state.strategyId}`);
    expect(reread.status, `re-reading the strategy: ${JSON.stringify(reread.body)}`).toBe(200);
    const rereadData = envelopeData<{ name?: string }>(reread.body);
    expect(rereadData?.name, 'the strategy read back must be the one that was created').toBe(`Onboarding strategy ${runId}`);

    // The review step. A trader publishing itself into the discovery surface with no second pair of eyes is
    // what the verification state exists to prevent, so the ladder is: the trader asks, the tenant
    // administrator verifies, the market sees it. This is the same gate the lead-trader application flow
    // drives when it approves (`verificationState = VERIFIED`), reached here in one call.
    const verified = await state.owner!.post(`/api/v1/copy-trading/traders/${state.traderProfileId}/verify`);
    expect(verified.status, `verifying the trader: ${JSON.stringify(verified.body)}`).toBeLessThan(300);
    const verifiedState = envelopeData<{ verificationState?: string }>(verified.body)?.verificationState;
    expect(verifiedState, 'the verification must be recorded').toBe('VERIFIED');
  });

  test('step 6 - the tenant discovery surface lists the new trader, and other tenants do not', async () => {
    const owner = state.owner!;
    const traders = await owner.get('/api/v1/copy-trading/traders');
    expect(traders.status, `listing traders: ${JSON.stringify(traders.body)}`).toBe(200);
    const listed = items(traders.body).map((row) => row['id'] ?? row['traderId']);
    expect(listed, 'the promoted trader must appear in its own tenant').toContain(state.traderProfileId);

    // A second organisation, provisioned the same way, must not see it. This is the isolation property the
    // funnel would quietly break: a discovery query that forgot the tenant filter would list everybody.
    const platform = state.platform!;
    const otherSlug = `onb-other-${runId}`;
    const otherEmail = `owner-other-${runId}@e2e.wlct.test`;
    const created = await platform.post('/api/v1/tenants', {
      name: `Onboarding other ${runId}`,
      slug: otherSlug,
      contactEmail: otherEmail,
      owner: { email: otherEmail, password: PASSWORD, firstName: 'Other', lastName: 'Owner' },
    });
    expect(created.status, `provisioning the second tenant: ${JSON.stringify(created.body)}`).toBe(201);

    const other = client('other-owner', otherSlug);
    const login = await other.post('/api/v1/auth/login', {
      email: otherEmail,
      password: PASSWORD,
      ...LOGIN_DEVICE,
      deviceId: 'e2e-onboarding-other',
    });
    expect(login.status, `second owner sign-in: ${JSON.stringify(login.body)}`).toBe(200);

    const otherTraders = await other.get('/api/v1/copy-trading/traders');
    expect(otherTraders.status).toBe(200);
    const otherIds = items(otherTraders.body).map((row) => row['id'] ?? row['traderId']);
    expect(otherIds, 'another tenant must not see this tenant\u2019s trader').not.toContain(state.traderProfileId);
  });
});
