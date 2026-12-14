import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { serverFetch } from '@/lib/server-api';
import { getRefreshToken, getDeviceId, persistSession, clearSession } from '@/lib/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RefreshResponse {
  tokens: {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    refreshExpiresIn: number;
  };
}

export async function POST(): Promise<NextResponse> {
  const refreshToken = await getRefreshToken();
  const deviceId = await getDeviceId();

  if (!refreshToken || !deviceId) {
    // Deliberately NOT `clearSession()`. There is nothing of this session's to clear, and clearing is
    // not harmless: this branch is where the "401 on the login page" retry lands, and that retry can
    // still be in flight when the user's own login response has just written fresh cookies. Clearing
    // here deletes a session established *after* this request began, and the next navigation is
    // bounced from the page back to /login. That is the intermittent "signed in, then shown the sign-in
    // page" failure the browser E2E suite surfaced; the fix is to leave the cookie jar alone when we
    // found nothing in it.
    return NextResponse.json(
      { success: false, error: { code: 'UNAUTHORIZED', message: 'No refresh token.' } },
      { status: 401 }
    );
  }

  try {
    const result = await serverFetch<RefreshResponse>('/auth/refresh', {
      method: 'POST',
      authenticated: false,
      body: { refreshToken, deviceId },
    });

    await persistSession(result.tokens, deviceId, randomUUID());

    return NextResponse.json({ success: true, data: {} });
  } catch {
    // Compare-and-clear: only drop the cookies if they still hold the token this attempt used. A
    // login that completed while the upstream call was in flight has replaced them with a valid
    // session, and that session is not ours to delete.
    if ((await getRefreshToken()) === refreshToken) {
      await clearSession();
    }
    return NextResponse.json(
      { success: false, error: { code: 'UNAUTHORIZED', message: 'Session refresh failed.' } },
      { status: 401 }
    );
  }
}
