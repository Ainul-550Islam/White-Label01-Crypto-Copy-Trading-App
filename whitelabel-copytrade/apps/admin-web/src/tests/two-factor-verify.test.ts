// # The console's second-factor body, which is the only thing between an operator with a factor enrolled
// # and a session.
//
// # Responsibility: prove the console sends the shape `VerifyTwoFactorDto` accepts - exactly one of
// # `code` / `recoveryCode`, and no `method`. The DTO is validated with `forbidNonWhitelisted`, so a
// # stray property is a 422 rather than an ignored one: the console used to forward `method` and every
// # sign-in with a second factor failed with "The submitted data failed validation".

import { buildVerifyBody, twoFactorRequestSchema } from '@/lib/two-factor-verify';

const CHALLENGE = 'challenge-token';
const DEVICE = 'web-device';

describe('buildVerifyBody', () => {
  it('sends the authenticator code and nothing else', () => {
    const body = buildVerifyBody(CHALLENGE, DEVICE, { code: '123456', method: 'TOTP' });

    expect(body).toEqual({ challengeToken: CHALLENGE, deviceId: DEVICE, code: '123456' });
    expect(body).not.toHaveProperty('method');
  });

  it('strips the spaces someone types into a six-digit code', () => {
    const body = buildVerifyBody(CHALLENGE, DEVICE, { code: ' 123 456 ', method: 'TOTP' });

    expect(body.code).toBe('123456');
  });

  it('sends a recovery code as `recoveryCode`, upper-cased, and no `code`', () => {
    const body = buildVerifyBody(CHALLENGE, DEVICE, { code: ' abcd-efgh ', method: 'RECOVERY_CODE' });

    expect(body.recoveryCode).toBe('ABCD-EFGH');
    expect(body).not.toHaveProperty('code');
    expect(body).not.toHaveProperty('method');
  });

  it('defaults the method to TOTP when the browser omits it', () => {
    const parsed = twoFactorRequestSchema.parse({ code: '123456' });

    expect(parsed.method).toBe('TOTP');
  });
});
