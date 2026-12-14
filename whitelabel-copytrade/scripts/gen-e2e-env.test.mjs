// # Tests for gen-e2e-env.mjs: secrets are random and distinct, no placeholder survives, production is refused.

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertUsable,
  declaredKeys,
  generateSecret,
  isSecretKey,
  parseEnvFile,
  render,
  shellSafe,
} from './gen-e2e-env.mjs';

const EXAMPLE = [
  'POSTGRES_USER=copytrade',
  'POSTGRES_PASSWORD=change_me_postgres_password',
  'POSTGRES_DB=copytrade',
  'DATABASE_URL=postgresql://copytrade:change_me_postgres_password@localhost:5432/copytrade',
  'JWT_ACCESS_SECRET=change_me_access_secret_min_32_chars_long',
  'API_BASE_URL=http://localhost:4000/api',
].join('\n');
const DECLARED = ['POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB', 'DATABASE_URL', 'JWT_ACCESS_SECRET', 'API_BASE_URL', 'EXECUTION_MODE'];

const DECLARED_FILE = fs.readFileSync(path.join(import.meta.dirname, '..', '.env.e2e.example'), 'utf8');

test('the declared key file is a key list, not a value list', () => {
  const keys = declaredKeys(DECLARED_FILE);
  assert.ok(keys.length >= 20, `expected the overlay to declare its keys, got ${keys.length}`);
  assert.ok(keys.includes('POSTGRES_PASSWORD'));
  assert.ok(!DECLARED_FILE.split('\n').some((line) => /^[A-Z0-9_]+=./.test(line)), 'no declared key may carry a value');
});

test('every secret-like key gets a fresh value, and two keys never share one', () => {
  const first = render({ example: EXAMPLE, declared: DECLARED, env: {} });
  const second = render({ example: EXAMPLE, declared: DECLARED, env: {} });
  const values = (text) => new Map(parseEnvFile(text));
  const a = values(first);
  const b = values(second);
  assert.notEqual(a.get('POSTGRES_PASSWORD'), b.get('POSTGRES_PASSWORD'), 'a password must not repeat across runs');
  assert.notEqual(a.get('JWT_ACCESS_SECRET'), a.get('POSTGRES_PASSWORD'), 'two keys must not share a secret');
  assert.ok(a.get('POSTGRES_PASSWORD').length >= 16);
});

test('no placeholder from .env.example survives into a rendered file', () => {
  const rendered = render({ example: EXAMPLE, declared: DECLARED, env: {} });
  assert.doesNotMatch(rendered, /change_me/);
  assert.deepEqual(assertUsable(rendered), []);
});

test('DATABASE_URL carries the run password and the compose host, not the example default', () => {
  const rendered = render({ example: EXAMPLE, declared: DECLARED, env: {} });
  const values = new Map(parseEnvFile(rendered));
  assert.match(values.get('DATABASE_URL'), /^postgresql:\/\/wlct_app:/);
  assert.match(values.get('DATABASE_URL'), /@postgres:5432\/copytrade/);
  assert.ok(values.get('DATABASE_URL').includes(values.get('POSTGRES_PASSWORD')));
});

test('render refuses NODE_ENV=production', () => {
  assert.throws(() => render({ example: EXAMPLE, declared: DECLARED, env: { NODE_ENV: 'production' } }), /NODE_ENV=production/);
});

test('the rendered key set equals the declared key set', () => {
  const rendered = render({ example: EXAMPLE, declared: DECLARED, env: {} });
  assert.deepEqual(parseEnvFile(rendered).map(([key]) => key), DECLARED);
});

test('a repeated generated value is redrawn rather than shipped', () => {
  const values = ['aaaa', 'aaaa', 'bbbb'];
  let index = 0;
  const rendered = render({ example: EXAMPLE, declared: DECLARED, env: {}, generate: () => values[Math.min(index++, values.length - 1)] });
  const secrets = parseEnvFile(rendered).filter(([key]) => isSecretKey(key)).map(([, value]) => value);
  assert.equal(new Set(secrets).size, secrets.length);
});

test('assertUsable names a placeholder, a short secret and a duplicate', () => {
  const problems = assertUsable(['POSTGRES_PASSWORD=change_me_postgres_password', 'JWT_ACCESS_SECRET=short', 'SMTP_PASSWORD=short'].join('\n'));
  assert.ok(problems.some((problem) => problem.includes('POSTGRES_PASSWORD still carries')));
  assert.ok(problems.some((problem) => problem.includes('JWT_ACCESS_SECRET is shorter')));
  assert.ok(problems.some((problem) => problem.includes('SMTP_PASSWORD repeats the value of JWT_ACCESS_SECRET')));
});

test('a generated secret is url-safe and long enough for every consumer floor', () => {
  const secret = generateSecret();
  assert.match(secret, /^[A-Za-z0-9_-]+$/);
  assert.ok(secret.length >= 32);
});

test('shellSafe leaves a value alone when a shell would read it unchanged', () => {
  assert.equal(shellSafe('postgres'), 'postgres');
  assert.equal(shellSafe('redis://redis:6379/0'), 'redis://redis:6379/0');
  // `!` is history expansion in an interactive shell, so it is quoted too - harmless everywhere, and
  // correct in the one place the file is sourced by hand.
  assert.equal(shellSafe('E2e-AbC123-9aZ!'), '"E2e-AbC123-9aZ!"');
  assert.equal(shellSafe(''), '');
});

test('shellSafe quotes a value carrying a character the shell acts on', () => {
  assert.equal(shellSafe('a&b'), '"a&b"');
  assert.equal(shellSafe('a b'), '"a b"');
  assert.equal(shellSafe('a;b'), '"a;b"');
  assert.equal(shellSafe('a#b'), '"a#b"');
});

test('shellSafe escapes the four characters that stay special inside double quotes', () => {
  assert.equal(shellSafe('a"b'), '"a\\"b"');
  assert.equal(shellSafe('a$b'), '"a\\$b"');
  assert.equal(shellSafe('a`b'), '"a\\`b"');
  assert.equal(shellSafe('a\\b'), '"a\\\\b"');
});

test('shellSafe round-trips through the file parser, which strips the quotes it added', () => {
  const value = 'postgresql://u:p@postgres:5432/db?schema=public&connection_limit=20';
  assert.deepEqual(parseEnvFile(`DATABASE_URL=${shellSafe(value)}\n`), [['DATABASE_URL', value]]);
});

test('a rendered file can be sourced: DATABASE_URL reaches the shell', () => {
  // The renderer's own output tells a developer to `source .env.e2e`. That instruction was false for the one
  // variable the full-stack suite requires: `&` in the unquoted URL ended the assignment as a background job,
  // so `DATABASE_URL` never reached the sourcing shell and the suite reported "DATABASE_URL is not set".
  const rendered = render({ example: EXAMPLE, declared: DECLARED, env: {} });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-e2e-env-'));
  const file = path.join(directory, '.env.e2e');
  fs.writeFileSync(file, rendered, { mode: 0o600 });
  try {
    const sourced = execFileSync('bash', ['-c', `set -a; . "${file}"; set +a; printf '%s' "$DATABASE_URL"`], {
      encoding: 'utf8',
    });
    assert.match(sourced, /^postgresql:\/\//, `sourced DATABASE_URL was ${JSON.stringify(sourced)}`);
    assert.match(sourced, /connection_limit=20/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the overlay renders an operator address for the admin suite', () => {
  // Without a default the renderer emitted an empty value and `assertUsable` refused the file, so
  // `--profile e2e` exited 1 - the first step of the fullstack CI job and the render path of
  // `scripts/e2e-stack.sh up`.
  const rendered = render({ example: EXAMPLE, declared: [...DECLARED, 'E2E_ADMIN_EMAIL'], env: {} });
  assert.equal(new Map(parseEnvFile(rendered)).get('E2E_ADMIN_EMAIL'), 'operator@copytrade.test');
  assert.deepEqual(assertUsable(rendered), []);
});
