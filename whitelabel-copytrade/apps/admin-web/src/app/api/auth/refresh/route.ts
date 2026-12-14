import { randomUUID } from 'node:crypto';

import { NextResponse } from 'next/server';

import { ApiError } from '@wlct/utils/api-error';
import { serverFetch } from '@/lib/server-api';
import { clearSession, getCsrfToken, getDeviceId, getRefreshToken, persistSession } from '@/lib/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface SessionPayload {
  tokens: { accessToken: string; refreshToken: string; expiresIn: number; refreshExpiresIn: number };
}

/**
 * Rotates the session.
 *
 * The API revokes the whole token family if a consumed refresh token is
 * replayed, so a failure here means the session is gone: clear the cookies
 * rather than leaving a half-dead session in the browser.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const submitted = request.headers.get('x-csrf-token');
  const expected = await getCsrfToken();

  if (!expected || submitted !== expected) {
    return NextResponse.json(
      { success: false, error: { code: 'FORBIDDEN', message: 'Invalid CSRF token.' } },
      { status: 403 },
    );
  }

  const refreshToken = await getRefreshToken();
  const deviceId = await getDeviceId();

  if (!refreshToken || !deviceId) {
    // No blind `clearSession()` here: this is the same race the customer web app had fixed in its own
    // refresh route. A refresh attempt that began before a login completed finds no token, and deleting
    // the jar at that moment deletes the session the login just wrote. Nothing found means nothing to
    // clear.
    return NextResponse.json(
      { success: false, error: { code: 'UNAUTHORIZED', message: 'No active session.' } },
      { status: 401 },
    );
  }

  try {
    const result = await serverFetch<SessionPayload>('/auth/refresh', {
      method: 'POST',
      authenticated: false,
      body: { refreshToken, deviceId },
    });

    await persistSession(result.tokens, deviceId, randomUUID());

    return NextResponse.json({ success: true, data: { refreshed: true } });
  } catch (error) {
    // Compare-and-clear: only drop the cookies if they still hold the token this attempt used. A login
    // that completed while the upstream call was in flight has replaced them with a valid session.
    if ((await getRefreshToken()) === refreshToken) {
      await clearSession();
    }

    const status = error instanceof ApiError ? error.status : 401;

    return NextResponse.json(
      {
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Your session has expired. Please sign in again.' },
      },
      { status: status === 401 || status === 403 ? 401 : status },
    );
  }
}
