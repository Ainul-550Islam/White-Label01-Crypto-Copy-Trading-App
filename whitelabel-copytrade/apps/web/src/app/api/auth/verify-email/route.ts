import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { ApiError } from '@wlct/utils/api-error';
import { serverFetch } from '@/lib/server-api';

export const dynamic = 'force-dynamic';

const input = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{40,128}$/) }).strict();

function answer(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}

/** One fixed public operation; the generic proxy stays closed to anonymous writes. */
export async function POST(request: NextRequest) {
  const host = request.headers.get('host');
  try {
    if (!host || new URL(request.headers.get('origin') ?? '').host.toLowerCase() !== host.toLowerCase()) {
      return answer({ message: 'Request origin is not permitted.' }, 403);
    }
  } catch {
    return answer({ message: 'Request origin is not permitted.' }, 403);
  }
  const body = input.safeParse(await request.json().catch(() => null));
  if (!body.success) return answer({ message: 'This verification link is not valid.' }, 400);
  try {
    await serverFetch<unknown>('/auth/email-verification/confirm', {
      method: 'POST', body: body.data, authenticated: false, host, signal: AbortSignal.timeout(12_000),
    });
    return answer({ verified: true }, 200);
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 503;
    if (status === 429) return answer({ message: 'Too many requests. Please try again later.' }, 429);
    if (status === 400) return answer({ message: 'This verification link is invalid, expired or already used.' }, 400);
    return answer({ message: 'Email verification is temporarily unavailable.' }, 503);
  }
}
