// # Enrol the admin suite's second factor, through the product's own routes.
//
// # Responsibility: take the seeded operator account from "no second factor" to "enrolled", by calling
// # `POST /auth/two-factor/setup` (password re-authentication) and `POST /auth/two-factor/confirm`
// # (proof of possession), then hand the suite the secret the product issued by appending
// # `E2E_ADMIN_TOTP_SECRET` to the environment files the suite reads.
//
// # Why this exists at all: the admin suite has to prove that a second factor is demanded and that a
// # sensitive action is refused without a step-up proof. That is unprovable without an enrolled
// # operator, and an enrolled operator cannot be seeded - the secret is generated inside
// # `TwoFactorService.beginSetup()` and sealed with the encryption key, so a seed that wrote its own
// # secret would be writing crypto material the API never sees, and the suite would be answering a
// # challenge with a code the server could never accept.
//
// # Idempotent: with a stored secret that still answers the challenge, it stops and says so. A stored
// # secret that no longer works cannot be repaired from here (disabling a factor is step-up gated, and
// # the step-up proof needs the factor), so it fails loudly with the one instruction that does work:
// # re-seed the stack.
//
// # The TOTP maths is imported from the suite's own implementation rather than re-written, so the code
// # this script types and the code the tests type come from the same function, tested against the
// # RFC 6238 vectors.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { totp } from '../tests/e2e/fullstack/support/totp';

const ROOT = resolve(__dirname, '..');
const ENV_FILES = ['.env', '.env.e2e'];
const SECRET_KEY = 'E2E_ADMIN_TOTP_SECRET';

/** The device the enrolment session and every later suite login identify as. */
const DEVICE_ID = 'wlct-e2e-admin-operations';

interface Reply {
  status: number;
  body: unknown;
}

const apiBase = (): string => {
  const explicit = process.env.E2E_API_BASE_URL;
  if (explicit !== undefined && explicit !== '') return explicit.replace(/\/+$/, '');
  const port = process.env.PORT ?? process.env.API_PORT ?? '4000';
  return `http://127.0.0.1:${port}/api/v1`;
};

/** Strip the response envelope: routes answer `{data: ...}` and an error carries `{message, code}`. */
function unwrap(body: unknown): Record<string, unknown> {
  if (body !== null && typeof body === 'object' && 'data' in body) {
    const inner = (body as { data: unknown }).data;
    if (inner !== null && typeof inner === 'object') return inner as Record<string, unknown>;
  }
  return (body ?? {}) as Record<string, unknown>;
}

function describe(reply: Reply): string {
  const body = unwrap(reply.body);
  const code = typeof body.code === 'string' ? ` ${body.code}` : '';
  const message =
    typeof body.message === 'string' ? body.message : JSON.stringify(reply.body).slice(0, 300);
  return `${reply.status}${code}: ${message}`;
}

async function call(
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; token?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-tenant-slug': process.env.E2E_ADMIN_TENANT_SLUG ?? 'platform',
  };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;

  const response = await fetch(`${apiBase()}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // A non-JSON body is kept as text so the failure message shows what the server actually said.
  }
  return { status: response.status, body };
}

/** The password leg. Returns either the challenge the factor must answer, or a session. */
async function login(email: string, password: string): Promise<Reply> {
  return call('POST', '/auth/login', {
    body: { email, password, deviceId: DEVICE_ID, platform: 'web' },
  });
}

const STEP_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The code for the current step.
 *
 * Deliberately not `totpWindow(...)[0]`: that helper returns the previous, current and next step in
 * that order, and the previous one is exactly the code `confirm` has just spent. Typing the current
 * step is what an operator does, and it is what the replay protection expects.
 */
const currentCode = (secret: string): string => totp(secret);

/**
 * Wait for the next time step.
 *
 * The product refuses a code it has already accepted (`lastUsedCounter` replay protection), so a
 * script that answered `confirm` and then immediately answered a login challenge would be refused
 * with "that code has already been used" - a correct refusal, and not a broken enrolment.
 */
async function waitForNextStep(): Promise<void> {
  const now = Date.now();
  await sleep(STEP_MS - (now % STEP_MS) + 1_500);
}

/**
 * Sign in completely, including the second factor.
 *
 * The whole pair is retried, not just the verify call: a spent code costs the challenge too, so the
 * next attempt starts from a fresh login rather than reusing a token that has already been answered.
 */
async function signIn(email: string, password: string, secret: string): Promise<Reply> {
  let last: Reply = { status: 0, body: 'no attempt was made' };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const first = await login(email, password);
    if (first.status < 200 || first.status >= 300) return first;

    const challenge = unwrap(first.body);
    if (challenge.twoFactorRequired !== true) return first;

    const challengeToken = String(challenge.challengeToken ?? '');
    last = await call('POST', '/auth/two-factor/verify', {
      body: { challengeToken, code: currentCode(secret), deviceId: DEVICE_ID },
    });
    if (last.status >= 200 && last.status < 300) return last;

    const message = String(unwrap(last.body).message ?? '');
    // A spent code is the one failure a wait fixes. A wrong secret or a throttled route will not
    // improve, so they are reported exactly as they came back.
    if (!/already been used/i.test(message)) return last;
    await waitForNextStep();
  }

  return last;
}

function readKey(name: string): string | undefined {
  for (const file of ENV_FILES) {
    let text: string;
    try {
      text = readFileSync(resolve(ROOT, file), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const match = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim());
      if (match?.[1] === name) return match[2]!.replace(/^"(.*)"$/, '$1');
    }
  }
  return undefined;
}

/** Append (or replace) the secret in every environment file that already exists. */
function storeSecret(secret: string): string[] {
  const written: string[] = [];
  for (const file of ENV_FILES) {
    const path = resolve(ROOT, file);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n').filter((line) => !line.startsWith(`${SECRET_KEY}=`));
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    lines.push(`${SECRET_KEY}=${secret}`, '');
    writeFileSync(path, lines.join('\n'), { mode: 0o600 });
    written.push(file);
  }
  return written;
}

/**
 * Delete the secret from every environment file, returning the files it was removed from.
 *
 * `storeSecret` was written next to a message that promised removal ("removing the stale secret and re-running
 * enrols it") which nothing implemented: the script printed that sentence and returned, so the next run read
 * the same stale value, printed the same sentence, and enrolled nothing. An operator following the instruction
 * got an identical message for ever, and the admin suite failed with "the operator signed in without being
 * asked for a second factor" - a true statement about the account and a false one about the file.
 */
function removeSecret(): string[] {
  const cleared: string[] = [];
  for (const file of ENV_FILES) {
    const path = resolve(ROOT, file);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    const kept = lines.filter((line) => !line.startsWith(`${SECRET_KEY}=`));
    if (kept.length === lines.length) continue;
    while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
    writeFileSync(path, `${kept.join('\n')}\n`, { mode: 0o600 });
    cleared.push(file);
  }
  return cleared;
}

function fail(message: string): never {
  console.error(`enroll-e2e-operator: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const email = (process.env.E2E_ADMIN_EMAIL ?? '').trim();
  const password = process.env.E2E_ADMIN_PASSWORD ?? '';
  if (email === '' || password === '') {
    console.log('enroll-e2e-operator: E2E_ADMIN_EMAIL/E2E_ADMIN_PASSWORD unset; nothing to enrol.');
    return;
  }

  const storedSecret = (process.env.E2E_ADMIN_TOTP_SECRET ?? readKey(SECRET_KEY) ?? '').trim();

  // Already enrolled and still working? Then there is nothing to do - and proving it is a better check
  // than trusting the file, because it exercises the challenge the suite depends on.
  if (storedSecret !== '') {
    const attempt = await login(email, password);
    if (attempt.status < 200 || attempt.status >= 300) {
      fail(`login as ${email} returned ${describe(attempt)}`);
    }
    const challenge = unwrap(attempt.body);
    if (challenge.twoFactorRequired !== true) {
      // The account is not enrolled, so the stored secret describes nothing. Drop it and carry on into
      // enrolment below, in this same run: printing "re-run it" and returning made the instruction false -
      // every re-run found the same stale value and printed the same sentence.
      const cleared = removeSecret();
      delete process.env[SECRET_KEY];
      console.log(
        `enroll-e2e-operator: ${email} signed in without a second factor, so it is not enrolled; ` +
          `dropped the stale ${SECRET_KEY} from ${cleared.join(', ') || 'the environment'} and enrolling now.`,
      );
    } else {
      const verified = await signIn(email, password, storedSecret);
      if (verified.status >= 200 && verified.status < 300) {
        console.log(`enroll-e2e-operator: ${email} is enrolled and the stored secret is accepted.`);
        return;
      }
      // A spent code is a timing refusal, not a broken secret: the suite reads the same secret from `.env`
      // and will say plainly if it is wrong. Failing the pre-flight for it would make a healthy stack look
      // broken; any other refusal is still fatal.
      if (/already been used/i.test(JSON.stringify(verified.body))) {
        console.log(
          `enroll-e2e-operator: ${email} is enrolled and ${SECRET_KEY} is stored; the check could not run ` +
            'because every code in the window had already been spent.',
        );
        return;
      }

      fail(
        `the stored ${SECRET_KEY} does not answer the challenge (${describe(verified)}). ` +
          'A factor cannot be disabled without a step-up proof, which needs the factor itself, so ' +
          're-seed the stack (`bash /home/user/native-stack.sh`) and re-run this script.',
      );
    }
  }

  const first = await login(email, password);
  if (first.status < 200 || first.status >= 300) fail(`login as ${email} returned ${describe(first)}`);

  const session = unwrap(first.body);
  if (session.twoFactorRequired === true) {
    fail(
      `${email} already requires a second factor but no ${SECRET_KEY} is stored. ` +
        'Re-seed the stack to reset the account, then re-run this script.',
    );
  }
  const token = String((unwrap(session.tokens).accessToken as string | undefined) ?? '');
  if (token === '') fail('login succeeded but returned no access token');

  const setup = await call('POST', '/auth/two-factor/setup', { body: { password }, token });
  if (setup.status < 200 || setup.status >= 300) {
    fail(`two-factor setup returned ${describe(setup)}`);
  }

  // The secret is only ever handed out inside the provisioning URI; that URI is the contract.
  const otpauthUrl = String(unwrap(setup.body).otpauthUrl ?? '');
  const secret = new URL(otpauthUrl).searchParams.get('secret') ?? '';
  if (secret === '') fail('two-factor setup returned no secret in its provisioning URI');

  // Write the secret before confirming, not after. Confirmation activates the factor, and once it is
  // active the account cannot be signed into without a code - so a failure between the two would
  // leave an enrolled account whose secret nobody holds, which only a re-seed can repair.
  const written = storeSecret(secret);

  const confirm = await call('POST', '/auth/two-factor/confirm', {
    body: { code: currentCode(secret) },
    token,
  });
  if (confirm.status < 200 || confirm.status >= 300) {
    fail(`two-factor confirm returned ${describe(confirm)}`);
  }

  // Read the enrolment back through the product: the next login must demand the factor and accept it.
  // The code used above is spent, so this waits for the step to roll over before asking again.
  await waitForNextStep();
  const verified = await signIn(email, password, secret);
  if (verified.status < 200 || verified.status >= 300) {
    fail(`the freshly enrolled factor was refused at login: ${describe(verified)}`);
  }

  console.log(
    `enroll-e2e-operator: ${email} enrolled; second factor accepted at login. ` +
      `${SECRET_KEY} written to ${written.length === 0 ? '(no environment file found)' : written.join(', ')}.`,
  );
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
});
