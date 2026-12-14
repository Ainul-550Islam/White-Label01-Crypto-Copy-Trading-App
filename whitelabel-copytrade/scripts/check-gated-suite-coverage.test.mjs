// # Responsibility: prove the gated-suite coverage check refuses a suite that nothing provides for, and that
// # it refuses to pass on an empty scan.
//
// WHY A TEST FOR A GATE
// ---------------------
// The check exists because one suite (the SMTP-over-TLS spec) gated itself out of every run and nobody
// noticed for the life of the repository. A check with the same blind spot would be worthless, so it is
// handed the cases it must refuse: a spec waiting for a variable the harness does not export, and a scan
// that finds no specs at all. It is also handed the case it must accept, or it would be a check that can
// only fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DISCOVERY_VARIABLES,
  audit,
  auditRepository,
  findSpecFiles,
  isSelfGating,
  stripComments,
  providerFor,
  requiredEnvironment,
} from './check-gated-suite-coverage.mjs';

const HARNESS = `npx jest src/modules/auth/account-recovery-mailer-tls.spec.ts`;

const dbGatedSpec = {
  path: 'apps/api/src/modules/risk/position-limit-rls-db.spec.ts',
  source: [
    "const adminUrl = process.env.BATCH02_TEST_DATABASE_URL;",
    "(adminUrl ? describe : describe.skip)('user position limits', () => {});",
  ].join('\n'),
};

const tlsGatedSpec = {
  path: 'apps/api/src/modules/auth/account-recovery-mailer-tls.spec.ts',
  source: [
    'const certificate = process.env.BATCH02_SMTP_TEST_CERT;',
    "(certificate ? describe : describe.skip)('recovery SMTP over a real TLS connection', () => {});",
  ].join('\n'),
};

test('a spec gated on an environment variable is recognised as self-gating', () => {
  assert.equal(isSelfGating(dbGatedSpec.source), true);
  assert.equal(isSelfGating(tlsGatedSpec.source), true);
  assert.equal(isSelfGating("describe('a plain suite', () => {});"), false);
});

test('a suite that only mentions describe.skip in a comment is not gated - the history note is not code', () => {
  // The real file this comes from is live: order-intent.service.spec.ts documents that it *was* parked
  // with describe.skip ("the suite is live again"). Treating that comment as code reported a passing suite
  // as a suite that runs nowhere, and a check that cries wolf is a check somebody switches off.
  const documented = [
    '// This suite was parked with `describe.skip` while the guard was dead.',
    '/* and describe.skip(...) was the old spelling */',
    "describe('OrderIntentService user-position-limit integration', () => {});",
  ].join('\n');
  assert.equal(isSelfGating(documented), false);
  assert.equal(isSelfGating(documented + "\n(x ? describe : describe.skip)('gated', () => {});"), true);
});

test('the environment a gated spec waits for is reported, so a failure can name it', () => {
  assert.deepEqual(requiredEnvironment(tlsGatedSpec.source), ['BATCH02_SMTP_TEST_CERT']);
  assert.deepEqual(requiredEnvironment("const key = process.env['BATCH02_SMTP_TEST_KEY'];"), ['BATCH02_SMTP_TEST_KEY']);
});

test('a spec that reads a discovery variable is provided for by db-gates.sh', () => {
  const provider = providerFor(dbGatedSpec.path, dbGatedSpec.source, 'nothing here');
  assert.equal(provider.kind, 'discovery');
  assert.equal(provider.via, DISCOVERY_VARIABLES.includes(provider.via) ? provider.via : 'missing');
});

test('a spec named explicitly by the harness is provided for too - the TLS suite lives here', () => {
  const provider = providerFor(tlsGatedSpec.path, tlsGatedSpec.source, HARNESS);
  assert.equal(provider.kind, 'explicit');
  assert.equal(provider.via, 'account-recovery-mailer-tls.spec.ts');
});

test('a gated spec nothing provides for is a failure, and the message names what it waits for', () => {
  const result = audit({ files: [dbGatedSpec, tlsGatedSpec], harnessText: 'no tls suite here', expectAtLeast: 2 });
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /account-recovery-mailer-tls\.spec\.ts/);
  assert.match(result.problems[0], /BATCH02_SMTP_TEST_CERT/);
  assert.match(result.problems[0], /skipped in every run|does not provide it/);
});

test('the pre-fix harness really was a failure: drop the TLS suite from the script and the audit goes red', () => {
  // This is the historical defect, reproduced: every gated suite except the TLS one is discovered by
  // grep, so the script looked complete while one suite never ran.
  const result = audit({
    files: [dbGatedSpec, tlsGatedSpec],
    harnessText: 'grep -rl BATCH02_TEST_DATABASE_URL src --include=*.spec.ts',
    expectAtLeast: 2,
  });
  assert.equal(result.unprovided.length, 1);
  assert.equal(result.unprovided[0].path, 'apps/api/src/modules/auth/account-recovery-mailer-tls.spec.ts');
});

test('an empty scan fails instead of reporting zero problems', () => {
  const result = audit({ files: [], harnessText: HARNESS, expectAtLeast: 30 });
  assert.equal(result.gated.length, 0);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /a scan that finds nothing proves nothing/);
});

test('the working tree is clean, and the scan sees the suites it is supposed to judge', () => {
  const result = auditRepository();
  assert.deepEqual(result.problems, []);
  assert.ok(result.gated.length >= 36, `expected at least 36 gated suites, saw ${result.gated.length}`);
  const tls = result.gated.find((entry) => entry.path.endsWith('account-recovery-mailer-tls.spec.ts'));
  assert.ok(tls, 'the TLS suite must be among the gated suites');
  assert.equal(tls.provider.kind, 'explicit');
});

test('comments are stripped without touching strings', () => {
  assert.equal(stripComments("const a = 'http://x'; // note describe.skip"), "const a = 'http://x'; ");
  assert.equal(stripComments('/* block */ code();'), '  code();');
});

test('the scanner walks the real source tree', () => {
  const specs = findSpecFiles();
  assert.ok(specs.length > 200, `expected the whole API spec surface, saw ${specs.length}`);
  assert.ok(specs.includes('apps/api/src/infrastructure/prisma/rls-coverage.spec.ts'));
});
