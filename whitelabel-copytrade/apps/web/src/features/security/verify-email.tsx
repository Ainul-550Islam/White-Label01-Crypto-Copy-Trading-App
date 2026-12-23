'use client';
import type { JSX } from 'react';
import { useEffect, useState } from 'react';
import Link from 'next/link';

import { apiClient } from '@/api/api-client';

const BUTTON = 'rounded bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50';

export function VerifyEmail(): JSX.Element {
  const [token, setToken] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const url = new URL(window.location.href);
    const value = new URLSearchParams(url.hash.slice(1)).get('token');
    if (!value) return;
    setToken(value);
    // Keep the single-use token out of browser history.
    window.history.replaceState(window.history.state, '', url.pathname);
  }, []);

  // A button press, not page load: mail scanners open links and must not use them up.
  async function confirm(): Promise<void> {
    setBusy(true);
    try {
      const response = await fetch('/api/auth/verify-email', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
      });
      const body = (await response.json()) as { message?: string };
      setMessage(response.ok ? 'Your email is verified.' : body.message ?? 'Verification failed.');
      if (response.ok) setToken(null);
    } catch {
      setMessage('Verification failed. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function resend(): Promise<void> {
    setBusy(true);
    try {
      await apiClient.post('/v1/auth/email-verification/request', {});
      setMessage('If your address still needs verifying, a new link is on its way.');
    } catch {
      setMessage('Could not send a new link. Sign in first, or try again in a few minutes.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto mt-16 grid max-w-md gap-4 rounded border bg-card p-6">
      <h1 className="text-lg font-semibold">Verify your email</h1>
      {token ? (
        <button type="button" className={BUTTON} disabled={busy} onClick={() => void confirm()}>Verify my email</button>
      ) : (
        <button type="button" className={BUTTON} disabled={busy} onClick={() => void resend()}>Send a new link</button>
      )}
      <p className="text-sm text-muted" role="status">{message}</p>
      <Link href="/dashboard" className="text-sm underline">Go to dashboard</Link>
    </main>
  );
}
