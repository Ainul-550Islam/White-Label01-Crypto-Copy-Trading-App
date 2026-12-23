// # Public route: the link in the verification email lands here, with or without a session.
import type { JSX } from 'react';

import { VerifyEmail } from '@/features/security/verify-email';

export default function VerifyEmailRoute(): JSX.Element {
  return <VerifyEmail />;
}
