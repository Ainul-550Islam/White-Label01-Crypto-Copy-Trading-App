// # Builds .env.e2e and .env.demo: the overlay's minimal environment, with per-run secrets.

// # Responsibility: renders the environment the E2E overlay and the demo stack run with, from the
// # declared key set in `.env.e2e.example`, replacing every secret with a value generated for this
// # run, and writes the file mode 0600. Refuses to run with NODE_ENV=production.
//
// The stack has 458 environment keys and exactly one of them is allowed to be a default: none. A
// checked-in password is the same password on every buyer's machine, and the demo stack is meant to
// be run by people who have never seen this repository, so "change_me_postgres_password" surviving
// into a running database is the difference between a demo and an incident. This file therefore
// starts from `.env.e2e.example` - which declares *which* keys the overlay sets, with no values -
// takes each key's non-secret default from `.env.example`, and generates fresh randomness for every
// key whose name says it holds a secret.
//
// Determinism is about the *key set*, not the values: two runs produce the same keys in the same
// order and different secrets, which is what makes the file diffable and the secrets disposable.
//
// Usage:
//   node scripts/gen-e2e-env.mjs --profile e2e  [--out .env.e2e]
//   node scripts/gen-e2e-env.mjs --profile demo [--out .env.demo]

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXAMPLE_PATH = '.env.example';
export const DECLARED_PATH = '.env.e2e.example';

/** A key whose value must never be a default: generated per run, distinct per key. */
export function isSecretKey(key) {
  return /(SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|PRIVATE_KEY|ENCRYPTION_KEY|SIGNING_KEY|PEPPER)/.test(key);
}

/** Values the overlay fixes regardless of what the example carries. */
export const OVERLAY_VALUES = Object.freeze({
  NODE_ENV: 'development',
  // `E2E_ADMIN_EMAIL` is declared by `.env.e2e.example` but has no counterpart in `.env.example`, so it was
  // rendered empty and `assertUsable` refused the file: `node scripts/gen-e2e-env.mjs --profile e2e` exited 1
  // on this tree, which is the first step of the `fullstack` CI job and the render path of
  // `scripts/e2e-stack.sh up`. The address is the fixture the seed creates (`apps/api/prisma/seed.ts`, section
  // 7 - "the second platform account, reserved for the admin suite"), not a secret, so it belongs here
  // beside the other overlay constants rather than in a defaults file that a deployment would inherit.
  E2E_ADMIN_EMAIL: 'operator@copytrade.test',
  EXECUTION_MODE: 'simulated',
  E2E_STACK: '1',
  NEXT_PUBLIC_DEMO_BANNER: 'true',
  POSTGRES_USER: 'wlct_app',
  POSTGRES_DB: 'copytrade',
  REDIS_URL: 'redis://redis:6379/0',
  SMTP_HOST: 'mailpit',
  SMTP_PORT: '1025',
  SMTP_SECURE: 'false',
  SESSION_COOKIE_SECURE: 'false',
  SMTP_USER: 'mailpit',
  E2E_CAPTURE_SCREENS: '1',
  APP_URL: 'http://localhost:3001',
  CORS_ORIGINS: 'http://localhost:3001,http://localhost:3000',
});

/**
 * Keys assembled from values already rendered.
 *
 * `DATABASE_URL` is the one that matters: it has to carry the run's generated password and the
 * compose service name, so copying the example's `change_me_postgres_password@localhost` default
 * would both fail to connect and publish a placeholder as if it were a working credential.
 */
export const DERIVED_VALUES = Object.freeze({
  DATABASE_URL: (values) =>
    `postgresql://${values.POSTGRES_USER}:${encodeURIComponent(values.POSTGRES_PASSWORD)}@postgres:5432/` +
    `${values.POSTGRES_DB}?schema=public&connection_limit=20&pool_timeout=20`,
  // The admin suite's operator password. Built from a generated secret rather than generated
  // directly: `generateSecret()` returns base64url, which may contain no digit at all, and the seed
  // rejects a credential that does not satisfy the policy the API enforces. The literal `9aZ!`
  // guarantees the character classes; base64url guarantees no `#`, which dotenv would truncate.
  E2E_ADMIN_PASSWORD: (values) => `E2e-${(values.E2E_ADMIN_PASSWORD_SEED ?? '').slice(0, 28)}-9aZ!`,
});

/** Parse a dotenv file into ordered `[key, value]` pairs, ignoring comments and blank lines. */
export function parseEnvFile(text) {
  const entries = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    if (line === '' || line.trimStart().startsWith('#')) continue;
    const match = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    entries.push([match[1], value]);
  }
  return entries;
}

/**
 * Render one value so that every reader of this file agrees on it.
 *
 * The file is read by four different things: docker compose's `env_file:`, `node --env-file`, `dotenv`, and
 * - because the script's own output tells a developer to - `source .env.e2e`. The last one is a shell, and
 * a shell does not treat `DATABASE_URL=postgresql://...?schema=public&connection_limit=20` as one
 * assignment: `&` ends the command, so the variable is set in a background subshell and the sourcing shell
 * never sees it. That is not theoretical: a harness that sourced this file reported "DATABASE_URL is not
 * set" while the file plainly contained it, so the instruction `source .env.e2e` - which this script prints -
 * was wrong for the one key the full-stack suite needs.
 *
 * So: bare when every character is one a shell leaves alone, double-quoted otherwise, with the four
 * characters that stay special inside double quotes escaped. All four readers accept both forms.
 */
export function shellSafe(value) {
  if (/^[A-Za-z0-9_@%+=:,./?~-]*$/.test(value)) return value;
  return `"${value.replace(/([\\"$`])/g, '\\$1')}"`;
}

/**
 * Keys declared by `.env.e2e.example`, in file order.
 *
 * The file is a plain list - one key per line, no `=` - because it declares *which* keys the
 * overlay owns and deliberately carries no value for any of them.
 */
export function declaredKeys(declaredText) {
  return declaredText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[A-Z0-9_]+$/.test(line));
}

/** A fresh secret: 32 bytes of randomness, base64url, long enough for every consumer's floor. */
export function generateSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Render the environment file.
 *
 * `example` is the full `.env.example` text (defaults), `declared` is the key list the overlay
 * owns, `generate` is injectable so a test can prove distinctness without guessing at randomness.
 */
export function render({ example, declared, env = process.env, generate = generateSecret }) {
  if (String(env.NODE_ENV ?? '').toLowerCase() === 'production') {
    throw new Error('gen-e2e-env: refusing to render an E2E environment with NODE_ENV=production');
  }
  const defaults = new Map(parseEnvFile(example));
  const seen = new Set();
  const used = new Set();
  const values = {};
  const lines = [
    '# Generated by node scripts/gen-e2e-env.mjs for the E2E/demo stack. Do not commit.',
    '# Every secret below was generated for this run; the file is written mode 0600.',
    '',
  ];
  for (const key of declared) {
    if (seen.has(key)) continue;
    seen.add(key);
    let secret = null;
    if (isSecretKey(key)) {
      // distinctness is a property of the file, not of the generator: redraw a value that repeats
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = generate();
        if (!used.has(candidate)) {
          secret = candidate;
          used.add(candidate);
          break;
        }
      }
      if (secret === null) {
        throw new Error(`gen-e2e-env: could not generate a distinct value for ${key} after 8 attempts`);
      }
    }
    const derived = DERIVED_VALUES[key];
    const value =
      derived !== undefined
        ? derived(values)
        : (OVERLAY_VALUES[key] ?? secret ?? defaults.get(key) ?? '');
    values[key] = value;
    lines.push(`${key}=${shellSafe(value)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Throw when a rendered file still carries a placeholder or a duplicated secret. */
export function assertUsable(rendered) {
  const entries = parseEnvFile(rendered);
  const problems = [];
  const seenValues = new Map();
  for (const [key, value] of entries) {
    if (value === '') problems.push(`${key} was rendered empty`);
  }
  for (const [key, value] of entries) {
    if (/change_me|placeholder|example\.com/i.test(value) && (isSecretKey(key) || /PASSWORD|SECRET|TOKEN/.test(key))) {
      problems.push(`${key} still carries its example placeholder`);
    }
    if (isSecretKey(key)) {
      if (value.length < 16) problems.push(`${key} is shorter than 16 characters`);
      const first = seenValues.get(value);
      if (first !== undefined) problems.push(`${key} repeats the value of ${first}`);
      seenValues.set(value, key);
    }
  }
  return problems;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  const profileIndex = args.indexOf('--profile');
  const profile = profileIndex === -1 ? 'e2e' : args[profileIndex + 1];
  if (profile !== 'e2e' && profile !== 'demo') {
    console.error('gen-e2e-env: --profile must be e2e or demo');
    process.exit(2);
  }
  const outIndex = args.indexOf('--out');
  const out = outIndex === -1 ? `.env.${profile}` : args[outIndex + 1];
  const outPath = path.resolve(DEFAULT_ROOT, out);
  const example = fs.readFileSync(path.join(DEFAULT_ROOT, EXAMPLE_PATH), 'utf8');
  const declared = declaredKeys(fs.readFileSync(path.join(DEFAULT_ROOT, DECLARED_PATH), 'utf8'));
  let rendered;
  try {
    rendered = render({ example, declared });
  } catch (error) {
    console.error(String(error instanceof Error ? error.message : error));
    process.exit(2);
  }
  const problems = assertUsable(rendered);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`gen-e2e-env: ${problem}`);
    process.exit(1);
  }
  fs.writeFileSync(outPath, rendered, { mode: 0o600 });
  fs.chmodSync(outPath, 0o600);
  console.log(`gen-e2e-env: wrote ${out} (${declared.length} keys, mode 0600, secrets generated for this run)`);
}
