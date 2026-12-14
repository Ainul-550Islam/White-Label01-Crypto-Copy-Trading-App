import { z } from 'zod';

/**
 * Browser -> console body for the second sign-in step.
 *
 * The challenge token and device id are not part of it: `/api/auth/login` wrote them into httpOnly
 * cookies, so browser JavaScript never sees them.
 */
export const twoFactorRequestSchema = z.object({
  code: z.string().trim().min(1).max(32),
  method: z.enum(['TOTP', 'RECOVERY_CODE']).default('TOTP'),
});

export type TwoFactorRequest = z.infer<typeof twoFactorRequestSchema>;

/**
 * Console -> API body for `POST /v1/auth/two-factor/verify` (`VerifyTwoFactorDto`).
 *
 * Exactly one of `code` / `recoveryCode` is sent, and never `method`. The DTO is validated with
 * `forbidNonWhitelisted` (`common/pipes/global-validation.pipe.ts`), so an extra field is a 422 and not
 * an ignored one - the console used to forward `method` verbatim and every sign-in with a second factor
 * failed with "The submitted data failed validation", which no amount of retyping a correct code could
 * fix. The customer web app maps this in `apps/web/src/lib/two-factor-verify.ts`; this is the same rule
 * for the console.
 */
export function buildVerifyBody(
  challengeToken: string,
  deviceId: string,
  input: TwoFactorRequest,
): Record<string, string> {
  const body: Record<string, string> = { challengeToken, deviceId };
  if (input.method === 'RECOVERY_CODE') {
    body.recoveryCode = input.code.trim().toUpperCase();
  } else {
    body.code = input.code.replace(/\s+/g, '');
  }
  return body;
}
