// # The runtime half of the contract guard: every GET the two frontends can issue, called against the real
// # API, per persona.
//
// # `scripts/check-web-api-contract.js` proves statically that a call in the code names a route that
// # exists. It cannot prove the route answers for a *persona* - a route can exist and still 500, or 403 for
// # everyone, or return a shape the page cannot read. This spec closes that gap by issuing the calls for
// # real and reporting every response that is not a success or an expected refusal.
//
// # The budget is the point. `budgets.json` carries `sweepUnresolvedMax`, currently 0: an endpoint that
// # neither succeeds nor refuses cleanly is a defect, not a tolerance. Lowering it is allowed; raising it is
// # a regression and the CI step that reads this file fails on one.

import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import { ApiClient, LOGIN_DEVICE } from './support/api';
import { stackEndpoints } from './support/stack';

// Resolved from the working directory rather than from `import.meta.url`: Playwright loads spec files
// through its own transform, and this repository's root is where the runner is invoked from
// (`scripts/e2e-stack.sh` and the CI job both run at the monorepo root).
const REPO = process.cwd();

const PASSWORD = 'E2e-Passw0rd-2026!';
const runId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

let cached: ReturnType<typeof stackEndpoints> | undefined;
function endpoints(): ReturnType<typeof stackEndpoints> {
  cached ??= stackEndpoints();
  return cached;
}

interface Budgets {
  readonly sweepUnresolvedMax: number;
}

function budgets(): Budgets {
  return JSON.parse(fs.readFileSync(path.join(REPO, 'tests/e2e/fullstack/budgets.json'), 'utf8')) as Budgets;
}

/**
 * The GET paths the sweep exercises, grouped by persona. Each entry is a path template the frontends
 * actually issue - the list is deliberately hand-written and short: a sweep that tried every route would
 * spend its time on platform-only endpoints and prove nothing about what a customer sees.
 */
const SWEEP: ReadonlyArray<{ readonly persona: 'anonymous' | 'investor' | 'operator'; readonly path: string }> = [
  // `/health` is the API's liveness probe and `/health/ready` its readiness probe; `/health/live` was
  // never mounted, so the anonymous sweep asserted a 404 as if it were a success.
  { persona: 'anonymous', path: '/health' },
  { persona: 'anonymous', path: '/health/ready' },
  { persona: 'investor', path: '/api/v1/users/me' },
  { persona: 'investor', path: '/api/v1/notifications' },
  { persona: 'investor', path: '/api/v1/notifications/unread-count' },
  { persona: 'investor', path: '/api/v1/notifications/preferences' },
  { persona: 'investor', path: '/api/v1/orders' },
  { persona: 'investor', path: '/api/v1/copy-settings' },
  { persona: 'investor', path: '/api/v1/api-keys' },
  { persona: 'investor', path: '/api/v1/statements' },
  { persona: 'investor', path: '/api/v1/tenants/current' },
  { persona: 'operator', path: '/api/v1/admin/analytics/kpi' },
];

/** Statuses that mean "the API answered the question". Anything else is UNRESOLVED. */
function isResolved(status: number): boolean {
  return (status >= 200 && status < 300) || [400, 401, 403, 404, 409, 422].includes(status);
}

/**
 * A signed-in customer of a fresh organisation.
 *
 * The organisation is provisioned by the platform (`POST /api/v1/tenants`, `@PlatformOnly`) and the account
 * registers *into* it: `POST /auth/register` has no tenant fields and cannot create one, and the login DTO
 * requires a device descriptor - post either payload wrong and the answer is a 422, which reads like a
 * refusal but proves nothing about authentication.
 */
async function signedInCustomer(label: string): Promise<ApiClient> {
  const slug = `${label}-${runId}`.toLowerCase().slice(0, 40);
  const email = `${label}-${runId}@e2e.wlct.test`;
  const adminEmail = process.env.SEED_SUPER_ADMIN_EMAIL;
  const adminPassword = process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) throw new Error('api-get-sweep: SEED_SUPER_ADMIN_EMAIL and SEED_SUPER_ADMIN_PASSWORD must be set');

  const platform = new ApiClient({ baseUrl: endpoints().apiUrl, principal: { label: 'platform-administrator', tenantId: '' }, tenantSlug: 'platform' });
  const adminLogin = await platform.post('/api/v1/auth/login', { email: adminEmail, password: adminPassword, ...LOGIN_DEVICE });
  expect(adminLogin.status, `platform administrator sign-in: ${JSON.stringify(adminLogin.body)}`).toBe(200);

  const created = await platform.post('/api/v1/tenants', { name: `Sweep ${label} ${runId}`, slug, contactEmail: email });
  expect([201, 409], `provisioning ${slug}: ${JSON.stringify(created.body)}`).toContain(created.status);

  const api = new ApiClient({ baseUrl: endpoints().apiUrl, principal: { label, tenantId: '' }, tenantSlug: slug });
  const registered = await api.post('/api/v1/auth/register', {
    email,
    password: PASSWORD,
    firstName: 'Sweep',
    lastName: label,
    acceptedTerms: true,
    ...LOGIN_DEVICE,
    deviceId: `e2e-sweep-${label}`,
  });
  expect([201, 409], `registering ${label}: ${JSON.stringify(registered.body)}`).toContain(registered.status);
  const login = await api.post('/api/v1/auth/login', { email, password: PASSWORD, ...LOGIN_DEVICE, deviceId: `e2e-sweep-${label}` });
  expect(login.status, `signing ${label} in: ${JSON.stringify(login.body)}`).toBe(200);
  return api;
}

test.describe('API GET sweep', () => {
  test('every GET the frontends issue resolves to a success or a clean refusal', async () => {
    const anonymous = new ApiClient({ baseUrl: endpoints().apiUrl, principal: { label: 'anonymous', tenantId: '' } });

    const investor = await signedInCustomer('sweep');

    const unresolved: Array<{ persona: string; path: string; status: number; body: string }> = [];
    const resolvedByPersona: Record<string, number> = { anonymous: 0, investor: 0, operator: 0 };

    for (const entry of SWEEP) {
      const client = entry.persona === 'anonymous' ? anonymous : investor;
      // `operator` paths are issued with the investor session on purpose: the interesting answer is the
      // refusal. A 200 there would mean a customer reached a platform route.
      const response = await client.get(entry.path);
      if (isResolved(response.status)) {
        resolvedByPersona[entry.persona] = (resolvedByPersona[entry.persona] ?? 0) + 1;
        continue;
      }
      unresolved.push({
        persona: entry.persona,
        path: entry.path,
        status: response.status,
        body: typeof response.body === 'string' ? response.body.slice(0, 200) : JSON.stringify(response.body).slice(0, 200),
      });
    }

    fs.mkdirSync(path.join(REPO, '.e2e-run'), { recursive: true });
    fs.writeFileSync(
      path.join(REPO, '.e2e-run', 'api-get-sweep.json'),
      `${JSON.stringify({ runId, resolvedByPersona, unresolved, budget: budgets().sweepUnresolvedMax }, null, 2)}\n`,
    );

    const budget = budgets().sweepUnresolvedMax;
    expect(
      unresolved.length,
      `UNRESOLVED = ${unresolved.length}, budget ${budget}\n${unresolved.map((item) => `  ${item.persona} GET ${item.path} -> ${item.status} ${item.body}`).join('\n')}`,
    ).toBeLessThanOrEqual(budget);
  });

  test('a platform route is refused to a customer', async () => {
    const anonymous = new ApiClient({ baseUrl: endpoints().apiUrl, principal: { label: 'anonymous', tenantId: '' } });
    const customer = await signedInCustomer('sweep-admin');

    for (const path of ['/api/v1/admin/analytics/kpi', '/api/v1/admin/tenants']) {
      const anonymousResponse = await anonymous.get(path);
      expect([401, 403, 404], `anonymous ${path} -> ${anonymousResponse.status}`).toContain(anonymousResponse.status);
      const customerResponse = await customer.get(path);
      // 200 here would be a privilege escalation, and it is the reason this case is not folded into the
      // budget above: a budget can be met while this property is broken.
      expect([401, 403, 404], `customer ${path} -> ${customerResponse.status}`).toContain(customerResponse.status);
    }
  });
});
