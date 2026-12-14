import { randomUUID } from 'node:crypto';

import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { ApiError } from '@wlct/utils/api-error';
import { serverFetch } from '@/lib/server-api';
import { persistSession } from '@/lib/session';
import { buildVerifyBody, twoFactorRequestSchema } from '@/lib/two-factor-verify';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const bodySchema = twoFactorRequestSchema;

interface SessionPayload {
  tokens: { accessToken: string; refreshToken: string; expiresIn: number; refreshExpiresIn: number };
  sessionId: string;
}

/** Completes a two-factor challenge started by /api/auth/login. */
export async function POST(request: Request): Promise<NextResponse> {
  const store = await cookies();
  const challengeToken = store.get('wlct_2fa')?.value;
  const deviceId = store.get('wlct_2fa_did')?.value;

  if (!challengeToken || !deviceId) {
    return NextResponse.json(
      {
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'The challenge expired. Please sign in again.' },
      },
      { status: 401 },
    );
  }

  let raw: unknown;

  try {
    raw = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: { code: 'VALIDATION_ERROR', message: 'A JSON body is required.' } },
      { status: 400 },
    );
  }

  const parsed = bodySchema.safeParse(raw);

  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Enter the six-digit code from your app.' },
      },
      { status: 400 },
    );
  }

  try {
    const result = await serverFetch<SessionPayload>('/auth/two-factor/verify', {
      method: 'POST',
      authenticated: false,
      // `buildVerifyBody` sends `code` or `recoveryCode` and never `method`: the DTO forbids
      // unknown properties, so forwarding the console's own vocabulary was a guaranteed 422.
      body: buildVerifyBody(challengeToken, deviceId, parsed.data),
    });

    await persistSession(result.tokens, deviceId, randomUUID());

    const response = NextResponse.json({ success: true, data: { redirectTo: '/dashboard' } });
    response.cookies.delete('wlct_2fa');
    response.cookies.delete('wlct_2fa_did');
    return response;
  } catch (error) {
    if (error instanceof ApiError) {
      return NextResponse.json(
        { success: false, error: { code: error.code, message: error.message } },
        { status: error.status },
      );
    }

    return NextResponse.json(
      {
        success: false,
        error: { code: 'INTERNAL_SERVER_ERROR', message: 'Verification failed.' },
      },
      { status: 500 },
    );
  }
}
