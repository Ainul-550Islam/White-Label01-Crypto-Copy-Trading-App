// # Where the full-stack suite finds each part of the stack, and what it is allowed to tolerate.
//
// # Responsibility: read the base URLs and credentials the overlay exported, refuse to start when one is
// # missing (a suite that guessed a port would test a different machine), load the budgets the specs
// # enforce, and provide `waitForHttp` so the global setup can wait for readiness instead of sleeping.
// # Nothing here reads a secret from disk: the values arrive in the environment that `gen-e2e-env` wrote,
// # and a missing one is a refusal, not a default.

export interface StackEndpoints {
  /** API base URL, e.g. `http://127.0.0.1:4600`. */
  readonly apiUrl: string;
  /** Investor web app base URL. */
  readonly webUrl: string;
  /** Admin app base URL. */
  readonly adminUrl: string;
  /** Mailpit HTTP API base URL. */
  readonly mailpitUrl: string;
  /** Postgres connection string for the DB assertions. */
  readonly databaseUrl: string;
  /** The execution mode the overlay pinned; the suite refuses anything but `simulated`. */
  readonly executionMode: string;
}

export interface Budgets {
  readonly apiErrorMax: number;
  readonly unexpectedConsoleMax: number;
  readonly sweepUnresolvedMax: number;
  readonly isolationExemptionsMax: number;
}

const REQUIRED = ['E2E_API_URL', 'E2E_WEB_URL', 'E2E_ADMIN_URL', 'E2E_MAILPIT_URL', 'DATABASE_URL', 'EXECUTION_MODE'] as const;

/** Read the endpoints the overlay exported, or throw naming every variable that is missing. */
export function stackEndpoints(env: NodeJS.ProcessEnv = process.env): StackEndpoints {
  const missing = REQUIRED.filter((name) => {
    const value = env[name];
    return value === undefined || value.trim() === '';
  });
  if (missing.length > 0) {
    throw new Error(
      `full stack: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. ` +
        'Run `node scripts/gen-e2e-env.mjs --profile e2e` and `source .env.e2e`, or `scripts/e2e-stack.sh up`, which does both.',
    );
  }
  if (env.EXECUTION_MODE !== 'simulated') {
    throw new Error(
      `full stack: EXECUTION_MODE is ${JSON.stringify(env.EXECUTION_MODE)}; the E2E suite runs only against ` +
        'EXECUTION_MODE=simulated. A live or testnet venue has no place in a hermetic browser test.',
    );
  }
  return {
    apiUrl: env.E2E_API_URL!.replace(/\/+$/, ''),
    webUrl: env.E2E_WEB_URL!.replace(/\/+$/, ''),
    adminUrl: env.E2E_ADMIN_URL!.replace(/\/+$/, ''),
    mailpitUrl: env.E2E_MAILPIT_URL!.replace(/\/+$/, ''),
    databaseUrl: env.DATABASE_URL!,
    executionMode: env.EXECUTION_MODE!,
  };
}

/** Read `tests/e2e/fullstack/budgets.json` and insist that every budget is a non-negative integer. */
export function loadBudgets(readFile: (path: string) => string, path = 'tests/e2e/fullstack/budgets.json'): Budgets {
  const parsed = JSON.parse(readFile(path)) as Partial<Budgets> & { $why?: string };
  const problems: string[] = [];
  for (const key of ['apiErrorMax', 'unexpectedConsoleMax', 'sweepUnresolvedMax', 'isolationExemptionsMax'] as const) {
    const value = parsed[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      problems.push(`${key} must be a non-negative integer, found ${JSON.stringify(value)}`);
    }
  }
  if (problems.length > 0) throw new Error(`budgets.json: ${problems.join('; ')}`);
  return {
    apiErrorMax: parsed.apiErrorMax!,
    unexpectedConsoleMax: parsed.unexpectedConsoleMax!,
    sweepUnresolvedMax: parsed.sweepUnresolvedMax!,
    isolationExemptionsMax: parsed.isolationExemptionsMax!,
  };
}

/**
 * Poll `url` until it answers with one of `accept`. Used by the global setup so a slow container costs
 * a second instead of producing a suite that fails on its first navigation.
 */
export async function waitForHttp(
  url: string,
  options: { readonly accept?: number[]; readonly timeoutMs?: number; readonly pollMs?: number } = {},
): Promise<void> {
  const accept = options.accept ?? [200];
  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  const pollMs = options.pollMs ?? 500;
  let last = 'no attempt made';
  for (;;) {
    try {
      const response = await fetch(url, { redirect: 'manual' });
      if (accept.includes(response.status)) return;
      last = `status ${response.status}`;
    } catch (error) {
      last = String(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(`full stack: ${url} did not answer with ${accept.join('/')} within ${options.timeoutMs ?? 60_000}ms (last: ${last})`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** True when every endpoint answers - what a spec calls before blaming the product. */
export async function stackIsUp(endpoints: StackEndpoints): Promise<boolean> {
  // `/health` is the liveness probe the API actually serves (see health.controller.ts); the alias is
  // `/healthz`. `/health/live` does not exist, which is what this probe used to ask for.
  const probes = [`${endpoints.apiUrl}/health`, `${endpoints.webUrl}/`, `${endpoints.adminUrl}/`, `${endpoints.mailpitUrl}/api/v1/messages`];
  const results = await Promise.all(
    probes.map(async (url) => {
      try {
        const response = await fetch(url, { redirect: 'manual' });
        return response.status < 500;
      } catch {
        return false;
      }
    }),
  );
  return results.every(Boolean);
}
