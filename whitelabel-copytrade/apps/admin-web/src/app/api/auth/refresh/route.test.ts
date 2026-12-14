// # Responsibility: pins the admin console's refresh route to the same rule the customer web route
// # follows - it may delete a session it owns, never one that replaced it mid-flight.
//
// The customer web app had a real, user-visible bug here: a background refresh that began before a
// login completed found no token and called `clearSession()`, deleting the cookies the login response
// had just written, so the user was bounced from the first page back to the sign-in form. The admin
// route had the identical code. These tests hold both halves of the fix in place.

import { POST } from './route';
import { serverFetch } from '@/lib/server-api';

jest.mock('@/lib/server-api', () => ({ serverFetch: jest.fn() }));
// `@/lib/session` is a server module (`import 'server-only'`), which jest resolves to a package that
// throws outside a Server Component build; the route is a server module, so the guard is stubbed and
// the real cookie handling is exercised.
jest.mock('server-only', () => ({}));

const mockServerFetch = serverFetch as jest.Mock;

const jar = new Map<string, string>();

jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) as string } : undefined),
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

function request(csrf = 'csrf-1'): Request {
  return new Request('http://admin.test/api/auth/refresh', {
    method: 'POST',
    headers: { 'x-csrf-token': csrf },
  });
}

function seedSession(refreshToken = 'refresh-1'): void {
  jar.set(ACCESS, 'access-1');
  jar.set(REFRESH, refreshToken);
  jar.set(DEVICE, 'admin-device-1');
  jar.set(CSRF, 'csrf-1');
}

beforeEach(() => {
  jar.clear();
  mockServerFetch.mockReset();
});

describe('POST /api/auth/refresh (admin console)', () => {
  it('refreshes the session and rotates the cookies', async () => {
    seedSession();
    mockServerFetch.mockResolvedValue({
      tokens: { accessToken: 'access-2', refreshToken: 'refresh-2', expiresIn: 900, refreshExpiresIn: 86_400 },
      user: { id: 'admin-1', email: 'admin@example.test' },
    });

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(jar.get(ACCESS)).toBe('access-2');
    expect(jar.get(REFRESH)).toBe('refresh-2');
  });

  it('rejects a request whose CSRF header does not match, without touching the jar', async () => {
    seedSession();

    const response = await POST(request('not-the-token'));

    expect(response.status).toBe(403);
    expect(jar.get(ACCESS)).toBe('access-1');
    expect(jar.get(REFRESH)).toBe('refresh-1');
  });

  it('does not delete cookies it did not find, so a login in flight keeps its session', async () => {
    // A login has just written an access token; this refresh began before it and found no refresh token.
    jar.set(ACCESS, 'fresh-from-login');
    jar.set(CSRF, 'csrf-1');

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(jar.get(ACCESS)).toBe('fresh-from-login');
  });

  it('clears the session when the upstream failure applies to the token this attempt used', async () => {
    seedSession('refresh-1');
    mockServerFetch.mockRejectedValue(new Error('upstream said no'));

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(jar.has(ACCESS)).toBe(false);
    expect(jar.has(REFRESH)).toBe(false);
  });

  it('leaves a session that replaced the token mid-flight alone', async () => {
    seedSession('refresh-1');
    mockServerFetch.mockImplementation(async () => {
      jar.set(ACCESS, 'access-from-login');
      jar.set(REFRESH, 'refresh-from-login');
      throw new Error('the refresh we sent is now stale');
    });

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(jar.get(ACCESS)).toBe('access-from-login');
    expect(jar.get(REFRESH)).toBe('refresh-from-login');
  });
});
