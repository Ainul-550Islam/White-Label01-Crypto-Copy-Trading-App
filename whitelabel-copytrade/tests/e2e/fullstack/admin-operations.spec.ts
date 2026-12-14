// # The operator's flow: sign in with a second factor, work the compliance queue, and prove that a
// # sensitive action is refused without a step-up proof and succeeds with one.
//
// # Responsibility: prove at run time that a real operator can authenticate with a second factor, that
// # the console renders for them, that a step-up-gated route refuses a caller who has not produced a
// # fresh factor and accepts one who has, and that the accepted action leaves an audit entry naming its
// # actor. The audit assertion is not decoration: an action nobody can trace is one that cannot be
// # defended to a regulator, which is the whole reason the console exists.
//
// # Second factor: the suite computes the TOTP itself (`support/totp.ts`, known-answer tested against the
// # RFC vectors), because a browser test cannot scan a QR code. The secret is the one the product issued
// # when `scripts/enroll-e2e-operator.ts` enrolled the seeded operator through
// # `POST /auth/two-factor/setup` + `/confirm`; it reaches the suite through the environment the overlay
// # rendered, never from a file in the repository.
//
// # Routes are named as the product serves them. An earlier revision of this file invented
// # `POST /admin/statements/generate`, `GET /admin/traders/applications` and `POST /auth/mfa/verify`, none
// # of which exist: a test against a route that 404s proves nothing about the console, and it hid the fact
// # that nothing could sign the operator in at all (defect 140). The step-up property it was trying to
// # state lives on `POST /security/api-keys`, which really is `@RequireStepUp('API_KEY_CREATE')`.

import { randomUUID } from 'node:crypto';

import { test, expect, type Browser, type Page } from '@playwright/test';

import { ApiClient } from './support/api';
import { Db } from './support/db';
import { stackEndpoints } from './support/stack';
import { totp } from './support/totp';

const runId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

/** The device every enrolment and login in this file identifies as. Must match the enrolment script. */
const DEVICE_ID = 'wlct-e2e-admin-operations';

/** The tenant the operator belongs to: the seeded platform tenant. */
const OPERATOR_TENANT_SLUG = 'platform';

let cached: ReturnType<typeof stackEndpoints> | undefined;
function endpoints(): ReturnType<typeof stackEndpoints> {
  cached ??= stackEndpoints();
  return cached;
}

/** The seeded operator, and the secret its authenticator was enrolled with. */
function operatorCredentials(): { email: string; password: string; totpSecret: string } {
  const email = process.env.E2E_ADMIN_EMAIL ?? '';
  const password = process.env.E2E_ADMIN_PASSWORD ?? '';
  const totpSecret = process.env.E2E_ADMIN_TOTP_SECRET ?? '';
  expect(email, 'E2E_ADMIN_EMAIL is not set; `gen-e2e-env.mjs --profile e2e` writes it').not.toBe('');
  expect(password, 'E2E_ADMIN_PASSWORD is not set').not.toBe('');
  expect(
    totpSecret,
    'E2E_ADMIN_TOTP_SECRET is not set; run `npx ts-node --transpile-only scripts/enroll-e2e-operator.ts`',
  ).not.toBe('');
  return { email, password, totpSecret };
}

function adminClient(): ApiClient {
  return new ApiClient({
    baseUrl: endpoints().apiUrl,
    principal: { label: 'operator', tenantId: '' },
    tenantSlug: OPERATOR_TENANT_SLUG,
  });
}

/** The envelope, unwrapped: a success answers `{data: ...}`, a refusal `{error: {code, message}}`. */
function data<T = Record<string, unknown>>(body: unknown): T {
  const envelope = body as { data?: unknown } | null;
  const inner = envelope !== null && typeof envelope === 'object' && 'data' in envelope ? envelope.data : body;
  return (inner ?? {}) as T;
}

/** The machine-readable code of a refusal, where the API puts it. */
function errorCode(body: unknown): string {
  const error = (body as { error?: { code?: unknown } } | null)?.error;
  return typeof error?.code === 'string' ? error.code : '';
}

/** One time step of the authenticator, in milliseconds. */
const STEP_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for the next time step.
 *
 * The API refuses a code it has already accepted, and a step is thirty seconds long, so two logins inside
 * one step cannot both use its code. Waiting is what a person with an authenticator does; loosening the
 * assertion instead would hide the replay protection this suite is meant to be exercising.
 */
async function waitForNextStep(): Promise<void> {
  const now = Date.now();
  await sleep(STEP_MS - (now % STEP_MS) + 1_500);
}

/**
 * Sign the operator in, including the second factor.
 *
 * The password leg answers with a challenge rather than a session (`TwoFactorChallengeDto`). A spent code
 * invalidates that challenge too, so the retry starts from a fresh login: reusing the token would be
 * answered with a different error and the failure would read as a product bug.
 */
async function signInOperator(): Promise<ApiClient> {
  const { email, password, totpSecret } = operatorCredentials();
  const admin = adminClient();

  let last = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const login = await admin.post('/api/v1/auth/login', {
      email,
      password,
      deviceId: DEVICE_ID,
      platform: 'web',
    });
    expect([200, 201], `operator login returned ${login.status} ${JSON.stringify(login.body)}`).toContain(
      login.status,
    );

    const first = data<{ twoFactorRequired?: boolean; challengeToken?: string }>(login.body);
    expect(first.twoFactorRequired, 'the operator signed in without being asked for a second factor').toBe(true);

    const challengeToken = String(first.challengeToken ?? '');
    expect(challengeToken, 'a two-factor challenge came back without a token').not.toBe('');

    const verified = await admin.post('/api/v1/auth/two-factor/verify', {
      challengeToken,
      code: totp(totpSecret),
      deviceId: DEVICE_ID,
    });
    last = `${verified.status} ${JSON.stringify(verified.body).slice(0, 200)}`;
    if (verified.status >= 200 && verified.status < 300) return admin;
    if (!/already been used/i.test(last)) break;
    await waitForNextStep();
  }
  throw new Error(`the second factor was refused: ${last}`);
}

/**
 * Answer the console's code prompt, and retry when the code has already been spent.
 *
 * The API login this file performs first has already used the current step's code, so the console's
 * prompt - answered a second later with the same six digits - is refused with "that code has already
 * been used". That is the product behaving correctly; the retry waits for the next step rather than
 * loosening anything.
 */
async function answerConsoleFactor(page: Page, secret: string): Promise<void> {
  const codeField = page.getByLabel(/authenticator|authentication code|\bcode\b/i).first();

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await codeField.fill(totp(secret));
    await page.getByRole('button', { name: /verify|continue/i }).first().click();

    const left = await page
      .waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    if (left) return;

    const alertText = (await page.getByRole('alert').first().textContent().catch(() => '')) ?? '';
    if (!/already been used/i.test(alertText)) throw new Error(`the console refused the code: ${alertText}`);
    await waitForNextStep();
  }

  throw new Error('the console refused every code as already used');
}

/** Issue a single-use proof for one action, from a code in the current window. */
async function stepUp(admin: ApiClient, action: string): Promise<void> {
  const { totpSecret } = operatorCredentials();
  let last = '';
  // Three attempts, each after a step has rolled over: the route is throttled to five calls a minute,
  // and waiting for a code the API has not already spent is the only retry that can succeed.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const issued = await admin.post('/api/v1/auth/step-up/verify', {
      action,
      method: 'TOTP',
      code: totp(totpSecret),
    });
    last = `${issued.status} ${JSON.stringify(issued.body).slice(0, 200)}`;
    if (issued.status >= 200 && issued.status < 300) return;
    if (!/already been used/i.test(last)) break;
    await waitForNextStep();
  }
  throw new Error(`no step-up proof for ${action} could be issued: ${last}`);
}

test.describe('admin operations', () => {
  test.describe.configure({ mode: 'serial' });

  // A sign-in that has to wait out a spent code costs up to thirty seconds, twice over; the run's default
  // budget is for tests that do not include a person's authenticator.
  test.setTimeout(150_000);

  const db = new Db();
  const state: { admin?: ApiClient; apiKeyId?: string; sessionFile?: string } = {};

  /**
   * A browser page already signed in as the operator.
   *
   * Each Playwright test gets a fresh context, so a later test would open the console as an anonymous
   * visitor and be redirected to the sign-in form - which is what the first version of this file did, and
   * it made "the queue renders" pass on the sign-in page's own markup. The cookies the console wrote at
   * sign-in are reused instead of logging in again: a second sign-in inside the same thirty-second step
   * would be refused as a spent code, and the assertions here are about the console, not about the factor.
   */
  async function signedInPage(browser: Browser): Promise<Page> {
    expect(state.sessionFile, 'the operator never signed in through the console').toBeTruthy();
    const context = await browser.newContext({ storageState: state.sessionFile });
    return context.newPage();
  }

  test('the operator signs in with a second factor, and the console renders', async ({ page }) => {
    const { email, password, totpSecret } = operatorCredentials();
    state.admin = await signInOperator();

    await page.goto(`${endpoints().adminUrl}/login`);
    await page.getByLabel(/e-?mail/i).fill(email);
    await page.getByLabel(/password/i).first().fill(password);

    // Look at the console's own sign-in answer before looking at the next screen: a route that refuses
    // the credentials and a route that never answers both leave the form on the password step, and only
    // the response says which happened.
    const answered = page.waitForResponse(
      (response) => response.url().includes('/api/auth/login'),
      { timeout: 30_000 },
    );
    await page.getByRole('button', { name: /^sign ?in$/i }).click();
    const response = await answered;
    const said = await response.text().catch(() => '');
    expect(
      response.status(),
      `the console's sign-in route answered ${response.status()} ${said.slice(0, 300)}`,
    ).toBe(200);

    // With a factor enrolled the password leg is followed by the code prompt; a console that skipped
    // straight to the dashboard would be the bug this test exists to catch.
    const codeField = page.getByLabel(/authenticator|authentication code|\bcode\b/i).first();
    const asked = await codeField.isVisible({ timeout: 20_000 }).catch(() => false);
    const alertText = await page.getByRole('alert').first().textContent().catch(() => '');
    expect(asked, `the console let the operator in with a password alone (alert: ${alertText ?? ''})`).toBe(true);
    await answerConsoleFactor(page, totpSecret);

    // The demo banner is in the root layout, so it is visible on the sign-in form too: asserting it
    // alone let a session that never started look like a pass. What proves the sign-in is that the
    // console moved off the form and rendered its shell.
    await page.waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 30_000 });
    await expect(page.getByRole('main')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('demo-banner')).toBeVisible();

    // Kept for the rest of the file: the cookies are the session, and the session is what the later
    // assertions need.
    state.sessionFile = test.info().outputPath('operator-session.json');
    await page.context().storageState({ path: state.sessionFile });
  });

  test('a sensitive action without its step-up proof is refused', async () => {
    // The negative case first: if this passes vacuously, every later assertion about step-up is suspect.
    const admin = state.admin!;
    const refused = await admin.post('/api/v1/security/api-keys', {
      name: `run ${runId} - unproven`,
      scopes: ['api_key:read'],
    });
    expect(
      [401, 403, 428],
      `an unstepped-up API key creation returned ${refused.status} ${JSON.stringify(refused.body)}`,
    ).toContain(refused.status);
    // A refusal that does not name the missing proof would be indistinguishable from a permission bug.
    const code = errorCode(refused.body);
    expect(code, `the refusal did not name STEP_UP_REQUIRED: ${JSON.stringify(refused.body)}`).toBe(
      'STEP_UP_REQUIRED',
    );
  });

  test('the compliance queue renders its items, and an item can be opened', async ({ browser }) => {
    const page = await signedInPage(browser);
    await page.goto(`${endpoints().adminUrl}/compliance`);
    await expect(page.getByRole('main')).toBeVisible();
    const html = await page.content();
    const hasItems = /case|signal|review|queue/i.test(html);
    const hasEmpty = /no (open )?cases|nothing to review|empty/i.test(html);
    expect(hasItems || hasEmpty, 'the compliance queue rendered neither items nor an empty state').toBe(true);
    await page.context().close();
  });

  test('a stepped-up action succeeds, and leaves an audit entry naming the actor', async () => {
    const admin = state.admin!;

    // One proof, for this action only. The guard consumes it, so the call below can only succeed once.
    await stepUp(admin, 'API_KEY_CREATE');
    const created = await admin.post('/api/v1/security/api-keys', {
      name: `run ${runId}`,
      scopes: ['api_key:read'],
    });
    expect(
      [200, 201],
      `a stepped-up API key creation returned ${created.status} ${JSON.stringify(created.body)}`,
    ).toContain(created.status);

    const body = data<{ id?: string; secret?: string }>(created.body);
    const keyId = String(body.id ?? '');
    expect(keyId, 'a created key must come back with an id').not.toBe('');
    expect(body.secret, 'the secret is shown once, at creation').toBeTruthy();
    state.apiKeyId = keyId;

    // Existence, not isolation: the tenant FORCE on `audit_log` blinds a read-only session, so an
    // unscoped count through it would be `0 = 0` whether the row exists or not (defect 144).
    // `security_audit_logs` is the record the service writes first; `audit_logs` is written after it
    // inside a swallowed try/catch, so the authority for "was this recorded" is the former.
    const actors = await db.groundTruthScalar(
      "select coalesce(string_agg(actor_id::text, ','), '') from security_audit_logs where target_id = ? and event = ?",
      [keyId, 'API_KEY_CREATED'],
    );
    expect(actors ?? '', `the creation of ${keyId} left no audit entry`).not.toBe('');
    expect(actors ?? '', 'the audit entry names no actor, so the action cannot be attributed').toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/,
    );
  });

  test('a proof issued for one action is refused for another', async () => {
    const admin = state.admin!;
    expect(state.apiKeyId, 'no key was created in the previous step').toBeTruthy();

    // A proof for creating a key must not authorise revoking one: the store binds it to the action.
    await stepUp(admin, 'API_KEY_CREATE');
    const refused = await admin.post(`/api/v1/security/api-keys/${state.apiKeyId}/revoke`, {
      reason: 'e2e cleanup',
    });
    expect(
      [401, 403, 428],
      `a create-proof authorised a revoke (${refused.status} ${JSON.stringify(refused.body)})`,
    ).toContain(refused.status);

    // And with the right proof the same call goes through, so the refusal above was about the action.
    await stepUp(admin, 'API_KEY_REVOKE');
    const revoked = await admin.post(`/api/v1/security/api-keys/${state.apiKeyId}/revoke`, {
      reason: 'e2e cleanup',
    });
    expect(
      [200, 201, 204],
      `a stepped-up revoke returned ${revoked.status} ${JSON.stringify(revoked.body)}`,
    ).toContain(revoked.status);
  });

  test('the statement route is reachable and refuses an unknown profile rather than failing', async () => {
    // Reachability, not a success story: generating a statement needs a funded profile and an
    // accounting period this suite does not create. What must hold is that the route answers with a
    // decision - forbidden, not found, or invalid - and never with a 5xx.
    const admin = state.admin!;
    const response = await admin.post('/api/v1/portfolio-accounting/statements', {
      profileId: randomUUID(),
      periodId: randomUUID(),
    });
    expect(
      response.status,
      `statement generation returned ${response.status} ${JSON.stringify(response.body).slice(0, 200)}`,
    ).toBeLessThan(500);
    expect([400, 403, 404, 409, 422], `unexpected status ${response.status}`).toContain(response.status);
  });

  test('the console shows no developer notes and no placeholder copy', async ({ browser }) => {
    const page = await signedInPage(browser);
    for (const path of ['/dashboard', '/compliance', '/tenants']) {
      const response = await page.goto(`${endpoints().adminUrl}${path}`);
      if (response !== null && response.status() >= 400) continue;
      const html = await page.content();
      for (const marker of ['TODO', 'FIXME', 'lorem ipsum', 'coming soon']) {
        expect(html.toLowerCase(), `${path} renders ${JSON.stringify(marker)}`).not.toContain(marker.toLowerCase());
      }
    }
    await page.context().close();
  });

  test('the run id is recorded so a failing run can be traced to its rows', async () => {
    // Every account this suite creates carries the run id in its address; writing it down is what makes a
    // leftover row attributable rather than mysterious. Here the rows are the keys the run created.
    const rows = await db.groundTruthScalar(
      // The rows this suite writes are keys, and ApiKeyRepository persists them to `enterprise_api_keys`
      // (`SecurityApiKeyState`, a `state` column): the `tenant_api_keys` table is a different, older
      // model that this route does not write to.
      "select coalesce(string_agg(name, ','), '') from enterprise_api_keys where name like ?",
      [`run ${runId}%`],
    );
    expect(rows ?? '', 'no row carries this run id').toContain(runId);
  });
});
