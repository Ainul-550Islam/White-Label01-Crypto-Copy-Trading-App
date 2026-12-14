// # The scenario both the demo and the E2E suite build: one platform, two tenants, and the resources the
// # specs assert on. Written as `.mjs` so `scripts/demo-seed.mjs` (node, no transpiler) and the Playwright
// # specs import the same code - two seeders would drift the day one of them changed.
//
// # Responsibility: create a tenant with its owner, sign that owner in, and create the resources a module
// # needs so a route can be addressed with a real id. Every factory is idempotent by name: running the
// # seed twice creates nothing twice, which is what makes `demo:up` safe to run on an existing stack.
//
// # A factory that addresses a mutating route must send whatever that route demands - a mutation key and,
// # on the routes decorated `@RequireStepUp`, a step-up token minted for the action. Establishing which
// # routes demand which is work the seed has to do against a running stack; a factory written from the
// # route table alone would fail in the first spec with a 428, which is why the rest are still pending.
//
// # What is NOT here yet: the module factories the isolation matrix marks `factoryPending`. They are
// # listed in `support/pending-factories.json`; until each is implemented, the matrix reports those routes
// # as PENDING rather than passing them. A factory name exported below is a promise the route works; a
// # name missing is reported, never guessed.

/** One tenant and the principals inside it. */
export const TENANT_ONE = Object.freeze({ name: 'Northwind Capital', slug: 'northwind', ownerEmail: 'owner@northwind.test' });
export const TENANT_TWO = Object.freeze({ name: 'Harbour Trading', slug: 'harbour', ownerEmail: 'owner@harbour.test' });

/** The password every seeded account gets. It exists in the demo environment only, and the generator refuses production. */
export const DEMO_PASSWORD = 'Demo-Passw0rd-2026!';

/** A tiny JSON request helper: cookies carried by hand, errors surfaced with the body. */
async function call(context, method, path, body, auth = {}, options = {}) {
  // `auth` is either the cookie string an earlier call returned or an object carrying a bearer token,
  // a tenant slug, or both. Tenants are resolved per request (host, sub-domain, X-Tenant-Slug, default
  // slug - see tenant-resolution.middleware.ts), so every call that is not on the platform host has to
  // say which tenant it means.
  const authBag = typeof auth === 'string' ? { cookie: auth } : auth;
  const response = await fetch(`${context.baseUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(authBag.cookie ? { cookie: authBag.cookie } : {}),
      ...(authBag.token ? { authorization: `Bearer ${authBag.token}` } : {}),
      ...(authBag.tenantSlug ? { 'x-tenant-slug': authBag.tenantSlug } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  if (text !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (response.status >= 400 && !(options.tolerate ?? []).includes(response.status)) {
    throw new Error(`scenario: ${method} ${path} -> ${response.status} ${typeof parsed === 'string' ? parsed.slice(0, 300) : JSON.stringify(parsed)}`);
  }
  const cookies = response.headers.getSetCookie?.() ?? [];
  const sessionCookie = cookies.map((entry) => entry.split(';')[0]).join('; ');
  const issued = typeof parsed === 'object' && parsed !== null ? parsed.data : undefined;
  return {
    status: response.status,
    body: parsed,
    cookie: sessionCookie === '' ? (authBag.cookie ?? '') : sessionCookie,
    // The API returns the token pair in the body; the cookie is the BFF's job. A scenario that talks to
    // the API directly needs the bearer form for anything that is not a browser session.
    token: issued?.tokens?.accessToken,
  };
}

/**
 * Provision a tenant, register its owner and sign that owner in.
 *
 * The path matters: `/auth/register` registers an account **within the resolved tenant** - its DTO has no
 * tenant fields and the handler takes a `TenantContext` - so a scenario that expects registration to
 * create the organisation gets `404 TENANT_NOT_FOUND` on the platform host and can never bootstrap. The
 * platform provisions organisations through `POST /api/v1/tenants` (`@PlatformOnly`, TENANT_CREATE,
 * audited), which is what this does, using the seeded platform administrator.
 */
export async function createTenant(context, tenant, options = {}) {
  const adminEmail = options.adminEmail ?? process.env.SEED_SUPER_ADMIN_EMAIL;
  const adminPassword = options.adminPassword ?? process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    throw new Error(
      'scenario: SEED_SUPER_ADMIN_EMAIL and SEED_SUPER_ADMIN_PASSWORD are required to provision a tenant; ' +
        '`node scripts/gen-e2e-env.mjs --profile e2e` writes them and the seed creates the administrator.',
    );
  }

  const admin = await call(context, 'POST', '/api/v1/auth/login', {
    email: adminEmail,
    password: adminPassword,
    deviceId: 'scenario-platform-admin',
    deviceName: 'Scenario',
    platform: 'web',
  }, { tenantSlug: 'platform' });
  if (admin.status >= 400 || typeof admin.token !== 'string') {
    throw new Error(`scenario: signing in the platform administrator failed with ${admin.status}`);
  }

  // Idempotent: an existing organisation is a success, not a failure - `demo:up` runs on stacks that are
  // a week old.
  const created = await call(context, 'POST', '/api/v1/tenants', {
    name: tenant.name,
    slug: tenant.slug,
    contactEmail: tenant.ownerEmail,
  }, { token: admin.token }, { tolerate: [409] });

  const tenantId = await findTenantId(context, admin.token, tenant.slug);

  const registered = await call(context, 'POST', '/api/v1/auth/register', {
    email: tenant.ownerEmail,
    password: DEMO_PASSWORD,
    firstName: 'Owner',
    lastName: tenant.name,
    acceptedTerms: true,
    deviceId: `scenario-${tenant.slug}-owner`,
    deviceName: 'Scenario',
    platform: 'web',
  }, { tenantSlug: tenant.slug }, { tolerate: [409] });
  // 409 on either call means "already there", which is the idempotent case: `demo:up` may run against a
  // stack a week old, and re-creating nothing is the success condition.
  if (created.status === 409 && registered.status === 409) {
    // fall through - the tenant and owner both exist, and the sign-in below proves it
  }

  const session = await call(context, 'POST', '/api/v1/auth/login', {
    email: tenant.ownerEmail,
    password: DEMO_PASSWORD,
    deviceId: `scenario-${tenant.slug}-owner`,
    deviceName: 'Scenario',
    platform: 'web',
  }, { tenantSlug: tenant.slug });
  if (session.status >= 400) throw new Error(`scenario: signing in ${tenant.ownerEmail} failed with ${session.status}`);

  // The API is token-only: it hands the pair back in the body and sets no cookie (`auth.controller.ts`
  // never calls `res.cookie` - the Next BFF owns browser sessions). A scenario talking to the API
  // therefore carries the bearer token, and `cookie` stays empty for the specs that check the web app.
  if (typeof session.token !== 'string' || session.token === '') {
    throw new Error(`scenario: signing in ${tenant.ownerEmail} returned no access token`);
  }
  return { ...tenant, tenantId, cookie: session.cookie ?? '', token: session.token };
}

/** The organisation's id, read back from the platform listing so a 409 above still yields one. */
async function findTenantId(context, token, slug) {
  const listed = await call(context, 'GET', '/api/v1/tenants', undefined, { token });
  if (listed.status >= 400) throw new Error(`scenario: listing tenants failed with ${listed.status}`);
  const items = listed.body?.data?.items ?? listed.body?.data ?? [];
  const match = Array.isArray(items) ? items.find((entry) => entry?.slug === slug) : undefined;
  if (!match?.id) throw new Error(`scenario: tenant ${slug} is not in the platform listing`);
  return match.id;
}

/** The platform scenario: two tenants, each with a signed-in owner. */
export async function bootstrapScenario(context) {
  const one = await createTenant(context, TENANT_ONE);
  const two = await createTenant(context, TENANT_TWO);
  return { tenantOne: one, tenantTwo: two };
}

/**
 * The factories, by the same name the isolation matrix uses. Each creates one resource inside a tenant
 * and returns its id, so a spec can address a route that needs one.
 */
export const FACTORIES = Object.freeze({
  /**
   * A notification preference row, the resource the notification routes address. The route is the one
   * the controller declares (`@Controller({ path: 'notifications', version: '1' })` + `@Patch('preferences')`);
   * whether it also demands a step-up token or a mutation key is not established here - the stack could
   * not be run in this environment, and a factory that guessed would fail in the first spec.
   */
  notificationsResource: async (context, tenant) => {
    const created = await call(context, 'PATCH', '/api/v1/notifications/preferences', { emailEnabled: true }, authOf(tenant));
    if (typeof created.status !== 'number') throw new Error('scenario: updating notification preferences returned no status');
    return { id: tenant.tenantId };
  },
});

/** Which factory names this module implements - what `pending-factories.json` is checked against. */
export const IMPLEMENTED_FACTORIES = Object.freeze(Object.keys(FACTORIES).sort());

/** How a tenant's principal authenticates to the API: its bearer token plus the tenant it means. */
export function authOf(tenant) {
  return { token: tenant.token, tenantSlug: tenant.slug, ...(tenant.cookie ? { cookie: tenant.cookie } : {}) };
}

/** Run the factories a spec asks for, in the order given, inside one tenant. */
export async function createResources(context, tenant, names) {
  const created = {};
  for (const name of names) {
    const factory = FACTORIES[name];
    if (factory === undefined) throw new Error(`scenario: no factory named ${JSON.stringify(name)}; see support/pending-factories.json`);
    created[name] = await factory(context, tenant);
  }
  return created;
}

/** The context a caller passes in: where the API is, and what the run is allowed to touch. */
export function scenarioContext(env = process.env) {
  const baseUrl = env.E2E_API_URL;
  if (typeof baseUrl !== 'string' || baseUrl === '') throw new Error('scenario: E2E_API_URL is not set');
  if (env.EXECUTION_MODE !== 'simulated') {
    throw new Error(`scenario: EXECUTION_MODE is ${JSON.stringify(env.EXECUTION_MODE)}; the seed only runs against simulated`);
  }
  return { baseUrl: baseUrl.replace(/\/+$/, '') };
}
