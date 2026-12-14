// # Responsibility: pins the refresh route's cookie handling, including the race that signed a user
// # out immediately after signing in.
//
// The three cases below are the whole contract of this route: it may refresh a session, and it may
// delete a session it owns - but it may never delete a session that was established after the request
// it is failing for began. That last clause is not hypothetical. `AuthProvider` probes `/auth/me` on
// every page, including `/login`, and a 401 from that probe triggers a background
// `POST /api/auth/refresh`. When that background call was still in flight as the user's own login
// response wrote fresh cookies, the route's `clearSession()` deleted exactly those cookies and the
// next navigation landed back on `/login`. The browser E2E suite caught it as an intermittent failure
// (2 of 6, then 3 of 6, then 0 of 6 on the same code); the fix is the compare-and-clear below.

import { POST } from './route';
import { serverFetch } from '@/lib/server-api';

jest.mock('@/lib/server-api', () => ({ serverFetch: jest.fn() }));
// `@/lib/session` is a server module (`import 'server-only'`), which jest resolves to a package that
// throws outside a Server Component build. The route is a server module, so the guard is stubbed here
// rather than the session module being replaced: the tests below exercise the real cookie handling.
jest.mock('server-only', () => ({}));

const mockServerFetch = serverFetch as jest.Mock;

/** The cookies the route will see, mutable on purpose: a concurrent login mutates the same jar. */
const jar = new Map<string, string>();

jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      jar.has(name) ? { name, value: jar.get(name) as string } : undefined,
    set: (name: string, value: string) => {
      jar.set(name, value);
    },
    delete: (name: string) => {
      jar.delete(name);
    },
  }),
}));

const ACCESS = 'wlct_at';
const REFRESH = 'wlct_rt';
const DEVICE = 'wlct_did';
const CSRF = 'wlct_csrf';

function seedSession(refreshToken = 'refresh-1'): void {
  jar.clear();
  jar.set(ACCESS, 'access-1');
  jar.set(REFRESH, refreshToken);
  jar.set(DEVICE, 'web-device-1');
  jar.set(CSRF, 'csrf-1');
}

beforeEach(() => {
  jar.clear();
  mockServerFetch.mockReset();
});

describe('POST /api/auth/refresh', () => {
  it('refreshes the session and persists the rotated tokens', async () => {
    seedSession();
    mockServerFetch.mockResolvedValue({
      tokens: { accessToken: 'access-2', refreshToken: 'refresh-2', expiresIn: 900, refreshExpiresIn: 86_400 },
    });

    const response = await POST();

    expect(response.status).toBe(200);
    expect(jar.get(ACCESS)).toBe('access-2');
    expect(jar.get(REFRESH)).toBe('refresh-2');
    expect(jar.get(CSRF)).toBeDefined();
  });

  it('does not delete cookies it did not find, so a login in flight keeps its session', async () => {
    // The state the login page is in when its own /auth/me probe fails: a fresh access token was just
    // written by the login response, but this refresh attempt began before that and found no token.
    jar.set(ACCESS, 'fresh-from-login');
    jar.set(CSRF, 'fresh-csrf');

    const response = await POST();

    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
    expect(jar.get(ACCESS)).toBe('fresh-from-login');
    expect(jar.get(CSRF)).toBe('fresh-csrf');
  });

  it('clears the session when the upstream refresh fails for the token this attempt used', async () => {
    seedSession('refresh-1');
    mockServerFetch.mockRejectedValue(new Error('upstream said no'));

    const response = await POST();

    expect(response.status).toBe(401);
    expect(jar.has(ACCESS)).toBe(false);
    expect(jar.has(REFRESH)).toBe(false);
    expect(jar.has(DEVICE)).toBe(false);
  });

  it('leaves a session that replaced the token mid-flight alone', async () => {
    seedSession('refresh-1');
    // A login completes while the upstream refresh is in flight: the jar now holds a new session.
    mockServerFetch.mockImplementation(async () => {
      jar.set(ACCESS, 'access-from-login');
      jar.set(REFRESH, 'refresh-from-login');
      throw new Error('the refresh we sent is now stale');
    });

    const response = await POST();

    expect(response.status).toBe(401);
    expect(jar.get(ACCESS)).toBe('access-from-login');
    expect(jar.get(REFRESH)).toBe('refresh-from-login');
  });
});
