// # Responsibility: pins the admin console's refresh-on-401 behaviour - when it retries, and (the part
// # that caused a real sign-out bug in the sibling app) when it must not.
//
// `request` retries a 401 once through `/api/auth/refresh`. Before the fix it did so unconditionally, so
// every page loaded while signed out - the login page included - paid for a refresh attempt that could
// only be rejected, because the CSRF header it sends is read from a cookie that does not exist yet. The
// customer web client had the same code and the same attempt raced its own login response, deleting the
// cookies it had just written. The guard is the CSRF cookie: present means a session exists, absent means
// there is nothing to refresh.

import { apiClient } from './api-client';

const realFetch = global.fetch;

/** The client sends absolute URLs; the assertions care about the path. */
function pathOf(call: string): string {
  return new URL(call, 'http://127.0.0.1:3102').pathname;
}

// The jest environment here is node (this app's route and client tests do not need a DOM), so the
// browser's cookie string is simulated with the one property the client reads.
function setCsrfCookie(value: string | null): void {
  (globalThis as unknown as { document?: { cookie: string } }).document = {
    cookie: value === null ? '' : `wlct_csrf=${value}`,
  };
}

describe('admin api-client refresh-on-401', () => {
  let calls: string[];

  beforeEach(() => {
    calls = [];
    // The client resolves its path against the page origin, so the test provides one.
    (globalThis as unknown as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:3102' },
    };
  });

  afterEach(() => {
    global.fetch = realFetch;
    delete (globalThis as unknown as { document?: unknown }).document;
    delete (globalThis as unknown as { window?: unknown }).window;
    jest.restoreAllMocks();
  });

  it('does not attempt a refresh when no session exists', async () => {
    setCsrfCookie(null);
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    await expect(apiClient.get('/v1/compliance/cases')).rejects.toBeDefined();

    expect(calls.map(pathOf)).toEqual(['/api/proxy/v1/compliance/cases']);
    expect(calls.map(pathOf)).not.toContain('/api/auth/refresh');
  });

  it('refreshes once and replays the request when a session exists', async () => {
    setCsrfCookie('csrf-1');
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (pathOf(url) === '/api/auth/refresh') {
        return new Response(JSON.stringify({ success: true, data: { refreshed: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      // The first proxied call is unauthorised, the replay is not.
      const proxied = calls.filter((c) => pathOf(c).startsWith('/api/proxy/')).length;
      return new Response(JSON.stringify({ success: true, data: { items: [] } }), {
        status: proxied === 1 ? 401 : 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    await expect(apiClient.get('/v1/compliance/cases')).resolves.toEqual({ items: [] });

    expect(calls.map(pathOf)).toEqual([
      '/api/proxy/v1/compliance/cases',
      '/api/auth/refresh',
      '/api/proxy/v1/compliance/cases',
    ]);
  });
});
