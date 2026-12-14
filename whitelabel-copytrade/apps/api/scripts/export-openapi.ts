// # NEW — Exports deterministic OpenAPI and Postman contracts without initializing Prisma or Redis

import 'reflect-metadata';

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';

const repositoryRoot = resolve(__dirname, '../../..');
const openApiPath = resolve(repositoryRoot, 'docs/openapi/openapi.json');
const postmanGeneratorPath = resolve(repositoryRoot, 'scripts/gen-postman-collection.mjs');
const checkOnly = process.argv.includes('--check');

function configureIsolatedExportEnvironment(): void {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'postgresql://openapi:openapi@127.0.0.1:59999/openapi_export?schema=public';
  process.env.DIRECT_DATABASE_URL = process.env.DATABASE_URL;
  process.env.REDIS_HOST = '127.0.0.1';
  process.env.REDIS_PORT = '59998';
  process.env.REDIS_DB = '0';
  process.env.REDIS_TLS = 'false';
  process.env.WS_ENABLED = 'false';
  process.env.WS_REDIS_ADAPTER = 'false';
  process.env.QUEUE_RUN_INLINE_WORKERS = 'false';
  process.env.BULL_BOARD_ENABLED = 'false';
  process.env.DATABASE_SSL = 'false';
  process.env.DATABASE_LOG_QUERIES = 'false';
  process.env.LOG_LEVEL = 'silent';
  process.env.LOG_FORMAT = 'json';
  process.env.ENCRYPTION_MASTER_KEY_BASE64 = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
  process.env.BLIND_INDEX_KEY_BASE64 = Buffer.from('abcdef0123456789abcdef0123456789').toString('base64');
  process.env.ENCRYPTION_KEY_ID = 'openapi-export-only';
  process.env.INTERNAL_SERVICE_TOKEN = 'openapi-export-only-internal-service-token-32';
  process.env.DEVELOPER_SECRET_HMAC_KEY = Buffer.from('openapi-export-only-developer-hmac-key').toString('base64');
  process.env.EXCHANGE_WEBHOOK_SIGNING_SECRET = 'openapi-export-only-webhook-signing-secret-32';
  process.env.JWT_ACCESS_SECRET = 'openapi-export-only-access-secret-0123456789';
  process.env.JWT_REFRESH_SECRET = 'openapi-export-only-refresh-secret-9876543210';
}

function sortForSerialization(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortForSerialization);
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    sorted[key] = sortForSerialization(record[key]);
  }
  return sorted;
}

function writeOrCheck(path: string, generated: string, label: string): void {
  if (checkOnly) {
    let current: string;
    try {
      current = readFileSync(path, 'utf8');
    } catch {
      throw new Error(`${label} is missing; run npm run openapi:export --workspace @wlct/api`);
    }
    if (current !== generated) {
      throw new Error(`${label} is stale; run npm run openapi:export --workspace @wlct/api and commit the result`);
    }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, generated, 'utf8');
}

async function main(): Promise<void> {
  configureIsolatedExportEnvironment();

  // AppModule imports AppConfigModule at module evaluation time. Load it only
  // after the isolated export environment has been installed; static imports
  // would validate the caller's .env before this function can set test values.
  const { AppModule } = await import('../src/app.module');
  const { AppConfigService } = await import('../src/config/app-config.service');
  const { createSwaggerDocument } = await import('../src/config/swagger.config');

  let app: Awaited<ReturnType<typeof NestFactory.create>> | undefined;
  try {
    app = await NestFactory.create(AppModule, new ExpressAdapter(), { logger: false, abortOnError: false });
    const config = app.get(AppConfigService);

    app.setGlobalPrefix(config.globalPrefix, {
      exclude: [
        'health',
        'health/ready',
        'health/deep',
        'health/startup',
        'health/trading',
        'healthz',
        'readyz',
        'metrics',
      ],
    });
    app.enableVersioning({
      type: VersioningType.URI,
      defaultVersion: config.defaultApiVersion,
      prefix: 'v',
    });

    // Do not call app.init(), app.listen(), or setupSwagger(). NestFactory.create
    // scans and instantiates the route graph, while lifecycle hooks that connect
    // Prisma, Redis, queues, or realtime adapters are not started by this export.
    const document = createSwaggerDocument(app, config);
    const generated = `${JSON.stringify(sortForSerialization(document), null, 2)}\n`;
    writeOrCheck(openApiPath, generated, 'docs/openapi/openapi.json');
  } finally {
    if (app) await app.close();
  }

  const postmanArgs = [postmanGeneratorPath];
  if (checkOnly) postmanArgs.push('--check');
  const postman = spawnSync(process.execPath, postmanArgs, {
    cwd: repositoryRoot,
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (postman.error) throw postman.error;
  if (postman.status !== 0) throw new Error(`Postman generation failed with exit code ${postman.status ?? 1}`);
  process.stdout.write(`${checkOnly ? 'OpenAPI and Postman artifacts are current' : 'Exported OpenAPI and Postman artifacts'} without database or cache connections.\n`);
}

// The verdict is printed before this returns, so teardown noise must not overwrite it.
//
// NestFactory.create() instantiates every provider, and some of them construct a Redis client in their
// constructor; the environment above points Redis at a port nothing listens on *by design*, so that client's
// `connect` fails after the export has already finished. ioredis emits `error` on a client nobody awaits, Node
// turns that into an uncaught exception, and the process exits 1 - after printing "artifacts are current".
// Measured before this change: three runs of `node scripts/check-openapi-drift.mjs` gave rc 0, 1, 1 with the same
// (correct) verdict every time, so a CI check that should be deterministic failed two times out of three.
//
// Leaving the event loop instead of waiting for it makes the result depend on the verdict alone: the write is
// queued synchronously and the exit happens on the next turn of the loop, which is before the socket error is
// delivered from the poll phase.
main()
  .then(() => {
    process.exitCode = 0;
    setImmediate(() => process.exit(0));
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
