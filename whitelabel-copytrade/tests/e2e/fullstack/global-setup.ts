// # Playwright global setup: prove the stack is up before a single project starts.
//
// # Responsibility: wait for the four services the suite needs, refuse to run against anything but
// # `EXECUTION_MODE=simulated`, load the budgets once so a broken budgets file fails here instead of in
// # the tenth spec, and export the endpoints to every worker. There is no `webServer` block in the
// # Playwright config on purpose: the stack is started by `scripts/e2e-stack.sh up`, because it is four
// # containers and a seeded database, not one dev server that Playwright could babysit.
//
// # What it does not do: start containers, seed the database, or install browsers. Each of those is a
// # step in the CI job and a command in the README, so a developer who runs the suite by hand follows the
// # same sequence the pipeline does - and a failure names the step that was skipped.

import fs from 'node:fs';
import path from 'node:path';

import { loadBudgets, stackEndpoints, waitForHttp } from './support/stack';

// Resolved from this module's own directory without `import.meta`: Playwright loads the E2E tree as
// CommonJS (no `type: module` in any package.json on the way up), so a file that reaches for the
// ESM-only `import.meta.url` is compiled to CommonJS and then evaluated as ESM — which fails at the
// first line with "exports is not defined in ES module scope", before any spec runs.
const HERE = __dirname;
const REPO = path.resolve(HERE, '../../..');

export default async function globalSetup(): Promise<void> {
  // Playwright's top-level `globalSetup` runs before EVERY project, including the two stub-backed browser
  // projects that need no stack at all. When no stack is configured this setup must therefore do nothing:
  // throwing here would turn a green browser suite into a red one for a reason that has nothing to do with
  // the browser. The absence of E2E_API_URL is the signal - a full-stack run always sets it, and
  // `scripts/e2e-stack.sh up` exports it.
  if (process.env.E2E_API_URL === undefined || process.env.E2E_API_URL.trim() === '') {
    console.log('global setup: no E2E_API_URL, so no stack to wait for (the stub-backed projects need none)');
    return;
  }

  const endpoints = stackEndpoints(process.env);

  // The budgets are read here, not in the specs: a malformed budget is a configuration failure, and a
  // configuration failure must stop the run before a browser opens.
  const budgets = loadBudgets((file) => fs.readFileSync(path.resolve(REPO, file), 'utf8'));

  const probes = [
    { label: 'mail sink', url: `${endpoints.mailpitUrl}/api/v1/messages`, timeoutMs: 60_000 },
    // `/health` is the API's liveness probe (health.controller.ts; `/healthz` is the alias, and
    // docker-compose.yml's HEALTHCHECK probes the same path). This suite used to probe `/health/live`,
    // which the API has never served - so global setup waited the full 120 s and threw before a single
    // project started, whatever the containers were doing.
    { label: 'API', url: `${endpoints.apiUrl}/health`, timeoutMs: 120_000 },
    { label: 'API readiness', url: `${endpoints.apiUrl}/health/ready`, timeoutMs: 120_000 },
    // `/login`, not `/`: the admin console's proxy answers `/` with a 307 to `/login` for an anonymous
    // visitor (app/proxy.ts), so a probe that demanded a 200 from `/` could never pass. The spec that
    // asserts the stack answers and `stackIsUp()` both probe `/login` already; this is the same route.
    { label: 'customer web', url: `${endpoints.webUrl}/login`, timeoutMs: 120_000 },
    { label: 'admin web', url: `${endpoints.adminUrl}/login`, timeoutMs: 120_000 },
  ];

  for (const probe of probes) {
    await waitForHttp(probe.url, { timeoutMs: probe.timeoutMs });
  }

  // Exported so the specs and the capture helper read the same values the setup just verified, rather
  // than re-deriving them from different defaults.
  process.env.E2E_BUDGET_API_ERROR_MAX = String(budgets.apiErrorMax);
  process.env.E2E_BUDGET_CONSOLE_MAX = String(budgets.unexpectedConsoleMax);
  process.env.E2E_BUDGET_SWEEP_UNRESOLVED_MAX = String(budgets.sweepUnresolvedMax);
  process.env.E2E_BUDGET_ISOLATION_EXEMPTIONS_MAX = String(budgets.isolationExemptionsMax);

  // A banner in the demo build is the only thing between a screenshot and a reader believing it is live.
  // If the two web apps were built without it, every screenshot this run produces would be misleading, so
  // the run refuses rather than producing them.
  if (process.env.E2E_ASSERT_DEMO_BANNER === '1') {
    for (const [label, url] of [
      ['customer web', `${endpoints.webUrl}/login`],
      ['admin web', `${endpoints.adminUrl}/login`],
    ] as const) {
      const response = await fetch(url);
      const html = await response.text();
      if (!/demo|simulat/i.test(html)) {
        throw new Error(
          `global setup: ${label} at ${url} renders no demo banner. ` +
            'The apps must be built with NEXT_PUBLIC_DEMO_BANNER set, or a screenshot of them could be mistaken for live data.',
        );
      }
    }
  }

  // A failed setup must say where it looked, not just that it failed.
  process.on('exit', (code) => {
    if (code !== 0) {
      console.error(`global setup: exited ${code}; endpoints were api ${endpoints.apiUrl}, web ${endpoints.webUrl}, admin ${endpoints.adminUrl}`);
    }
  });
}
