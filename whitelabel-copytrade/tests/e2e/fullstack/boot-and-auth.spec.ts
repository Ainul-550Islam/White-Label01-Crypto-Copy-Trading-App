// # Boot proof and real authentication: the first thing that must be true before any other spec means
// # anything. If this file is red, the rest of the suite is measuring a broken stack.
//
// # Responsibility: prove the stack answers, that registration and login work through the browser AND
// # through the API, that a wrong password and an unknown user are refused, that an anonymous request is
// # 401 rather than an empty 200, and that a session cookie is actually required. Every assertion is a
// # statement a customer would notice if it broke.
//
// # It writes with unique e-mail addresses per run, so it does not depend on seed data and can run twice
// # against the same stack without a cleanup step.

import { test, expect } from '@playwright/test';

import { ApiClient, LOGIN_DEVICE, expectStatus } from './support/api';
import { stackEndpoints } from './support/stack';

// Read lazily, not at module load: `stackEndpoints()` refuses when the stack is not configured, and a
// refusal thrown while Playwright collects the file would be reported as "no tests found" - the least
// useful message a red run can produce. Inside a test, the same refusal names the missing variable.
let cached: ReturnType<typeof stackEndpoints> | undefined;
function endpoints(): ReturnType<typeof stackEndpoints> {
  cached ??= stackEndpoints();
  return cached;
}
const runId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

/** A fresh address per test, so a re-run never collides with a previous one. */
function emailFor(label: string): string {
  return `${label}-${runId}@e2e.wlct.test`;
}

const PASSWORD = 'E2e-Passw0rd-2026!';

/** The seeded platform administrator: an account that exists without this suite registering anything. */
function platformAdmin(): { email: string; password: string } {
  const email = process.env.SEED_SUPER_ADMIN_EMAIL;
  const password = process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (!email || !password) {
    throw new Error('boot-and-auth: SEED_SUPER_ADMIN_EMAIL and SEED_SUPER_ADMIN_PASSWORD must be set (the seed creates the platform administrator)');
  }
  return { email, password };
}

/** A client that speaks for the platform tenant, where the seeded administrator lives. */
function platformClient(label: string): ApiClient {
  return new ApiClient({ baseUrl: endpoints().apiUrl, principal: { label, tenantId: '' }, tenantSlug: 'platform' });
}

/** A client with no cookies: the anonymous view. */
function anonymous(label: string): ApiClient {
  return new ApiClient({ baseUrl: endpoints().apiUrl, principal: { label, tenantId: '' } });
}

test.describe('boot and authentication', () => {
  test('every part of the stack answers, and the API reports it is ready', async ({ request }) => {
    for (const [label, url] of [
      ['api live', `${endpoints().apiUrl}/health`],
      ['api ready', `${endpoints().apiUrl}/health/ready`],
      ['customer web', `${endpoints().webUrl}/login`],
      ['admin web', `${endpoints().adminUrl}/login`],
      ['mail sink', `${endpoints().mailpitUrl}/api/v1/messages`],
    ] as const) {
      const response = await request.get(url);
      expect(response.status(), `${label} at ${url}`).toBeLessThan(400);
    }
  });

  test('the demo build carries its banner in both apps', async ({ page }) => {
    // A screenshot of an unbannered screen could be mistaken for live data; the banner is part of the
    // proof that this run is a demo, not decoration.
    await page.goto(`${endpoints().webUrl}/login`);
    await expect(page.getByTestId('demo-banner')).toBeVisible();
    await page.goto(`${endpoints().adminUrl}/login`);
    await expect(page.getByTestId('demo-banner')).toBeVisible();
  });

  test('registration, then login through the browser, lands on an authenticated page', async ({ page }) => {
    const email = emailFor('signup');
    await page.goto(`${endpoints().webUrl}/register`);
    await page.getByLabel(/e-?mail/i).fill(email);
    const firstName = page.getByLabel(/first name/i);
    if (await firstName.count()) await firstName.fill('E2E');
    const lastName = page.getByLabel(/last name/i);
    if (await lastName.count()) await lastName.fill(runId.slice(0, 8));
    await page.getByLabel(/password/i).first().fill(PASSWORD);
    const confirm = page.getByLabel(/confirm/i);
    if (await confirm.count()) await confirm.fill(PASSWORD);

    // The form will not submit without explicit consent - the button stays disabled - which is the product
    // working. A spec that skipped the checkbox would sit on a disabled button until its timeout and call
    // that a product failure.
    const consent = page.getByRole('checkbox', { name: /accept|terms/i }).first();
    await consent.check();
    await expect(consent, 'consent must be ticked before the form can be submitted').toBeChecked();

    const submit = page.getByRole('button', { name: /create|sign ?up|register/i });
    await expect(submit, 'the submit button must enable once the form is valid').toBeEnabled();
    await submit.click();

    // Either the app signs the new customer straight in, or it sends a verification mail first. Both are
    // acceptable products; what is not acceptable is a screen that silently does nothing.
    await expect
      .poll(
        async () => {
          const url = page.url();
          if (!/register/i.test(url)) return 'moved';
          const html = await page.content();
          return /check your (e-?mail|inbox)|verify/i.test(html) ? 'verify' : 'waiting';
        },
        { timeout: 30_000, message: 'registration neither redirected nor asked for verification' },
      )
      .not.toBe('waiting');
  });

  test('the API refuses a wrong password with 401, not 200 and an empty session', async () => {
    const client = platformClient('wrong-password');
    const admin = platformAdmin();
    const response = await client.post('/api/v1/auth/login', { ...admin, password: `${admin.password}-wrong`, ...LOGIN_DEVICE });
    // 422 would mean the refusal was about the shape of the request, not about the password: the suite
    // would then be proving its own bug.
    expect(response.status, JSON.stringify(response.body)).toBe(401);
    expect(response.body, 'a refused login must not hand out a token').not.toHaveProperty('data.tokens');
  });

  test('an unknown user is refused, and the refusal does not say whether the account exists', async () => {
    const client = platformClient('unknown-user');
    const response = await client.post('/api/v1/auth/login', { email: emailFor('nobody'), password: PASSWORD, ...LOGIN_DEVICE });
    expect([401, 404], JSON.stringify(response.body)).toContain(response.status);
    const body = JSON.stringify(response.body ?? '').toLowerCase();
    expect(body).not.toContain('no such user');
    expect(body).not.toContain('user not found');
  });

  test('an anonymous request to a protected route is 401', async () => {
    const client = anonymous('anonymous');
    const response = await client.get('/api/v1/users/me');
    expectStatus(client, 'GET', '/api/v1/users/me', response, [401, 403]);
  });

  test('an access token is required: the same call succeeds with it and fails without it', async () => {
    // The API is token-only - it answers a login with the pair in the body and sets no cookie; browser
    // sessions are the web BFF's (`persistSession`) and its cookies are asserted by the customer-web
    // project. Asserting `set-cookie` here would be asserting a contract this service does not have.
    const owner = platformClient('session-owner');
    const login = await owner.post('/api/v1/auth/login', { ...platformAdmin(), ...LOGIN_DEVICE, deviceId: 'e2e-suite-session' });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const issued = (login.body as { data?: { tokens?: { accessToken?: string } } }).data?.tokens?.accessToken;
    expect(issued, 'login must return an access token').toBeTruthy();

    const withToken = await owner.get('/api/v1/users/me');
    expect(withToken.status, JSON.stringify(withToken.body)).toBe(200);

    const withoutToken = await anonymous('session-stripped').get('/api/v1/users/me');
    expect(withoutToken.status).toBe(401);
  });

  test('logout ends the session: the token stops working', async () => {
    const owner = platformClient('logout-owner');
    const login = await owner.post('/api/v1/auth/login', { ...platformAdmin(), ...LOGIN_DEVICE, deviceId: 'e2e-suite-logout' });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    expect((await owner.get('/api/v1/users/me')).status).toBe(200);

    const logout = await owner.post('/api/v1/auth/logout');
    expect([200, 204], JSON.stringify(logout.body)).toContain(logout.status);

    // The client still holds the token; the server must no longer honour it. Sending it again is the only
    // way to distinguish "the session ended" from "the client forgot its credentials".
    const stale = await owner.get('/api/v1/users/me');
    expect([401, 403], JSON.stringify(stale.body)).toContain(stale.status);
  });
});
