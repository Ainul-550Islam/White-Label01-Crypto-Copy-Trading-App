'use client';
import type { JSX } from 'react';
import Link from 'next/link';

import { useAuth } from '@/auth/auth.store';

export function VerifyEmailBanner(): JSX.Element | null {
  const { session } = useAuth();
  if (session?.user.emailVerified !== false) return null;
  return (
    <div className="border-b bg-card px-4 py-2 text-sm" role="status">
      Your email is not verified yet. <Link href="/verify-email" className="font-medium underline">Verify it now</Link>
    </div>
  );
}
