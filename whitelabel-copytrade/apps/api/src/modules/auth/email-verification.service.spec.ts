import { EmailVerificationService } from './email-verification.service';

jest.mock('../../config/app-config.service', () => ({ AppConfigService: class {} }));
jest.mock('../../infrastructure/crypto/crypto.service', () => ({ CryptoService: class {} }));
jest.mock('../../infrastructure/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('./account-recovery-mailer.service', () => ({ AccountRecoveryMailer: class {} }));

function build(options: { smtp?: boolean; row?: unknown; verified?: number } = {}) {
  const tx = {
    user: {
      findFirst: jest.fn().mockResolvedValue({ email: 'a@example.com', emailIndex: 'idx' }),
      updateMany: jest.fn().mockResolvedValue({ count: options.verified ?? 1 }),
    },
    verificationToken: {
      create: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue(options.row === undefined ? { id: 't', userId: 'u', payload: { emailIndex: 'idx' } } : options.row),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = { withTenantRls: jest.fn((_tenant: string, work: (client: unknown) => unknown) => work(tx)) };
  const crypto = { generateToken: () => 'x'.repeat(43), hashToken: (value: string) => `hash(${value})` };
  const mailer = { isConfigured: () => options.smtp ?? true, sendVerification: jest.fn().mockResolvedValue(undefined) };
  const service = new EmailVerificationService(prisma as never, crypto as never, { isProduction: false } as never, mailer as never);
  return { service, tx, mailer };
}

describe('EmailVerificationService', () => {
  it('stores only a hash and mails the link in the fragment', async () => {
    const { service, tx, mailer } = build();
    await service.issue('t1', 'u');
    expect(tx.verificationToken.create.mock.calls[0][0].data.tokenHash).toBe(`hash(email-verify:t1:${'x'.repeat(43)})`);
    expect(mailer.sendVerification).toHaveBeenCalledWith('a@example.com', `http://localhost:3000/verify-email#token=${'x'.repeat(43)}`);
  });

  it('creates no token when it cannot deliver one', async () => {
    const { service, tx } = build({ smtp: false });
    await service.issue('t1', 'u');
    expect(tx.verificationToken.create).not.toHaveBeenCalled();
  });

  it('does not throw when the mail server fails', async () => {
    const { service, mailer } = build();
    mailer.sendVerification.mockRejectedValue(new Error('down'));
    await expect(service.issue('t1', 'u')).resolves.toBeUndefined();
  });

  it('verifies the address and promotes only a pending account', async () => {
    const { service, tx } = build();
    await expect(service.confirm('t1', 'x'.repeat(43))).resolves.toEqual({ verified: true });
    expect(tx.user.updateMany.mock.calls[1][0]).toEqual({ where: { id: 'u', tenantId: 't1', status: 'PENDING_VERIFICATION' }, data: { status: 'ACTIVE' } });
  });

  it('rejects an unknown, used or stale link', async () => {
    await expect(build({ row: null }).service.confirm('t1', 'x'.repeat(43))).rejects.toThrow('invalid, expired or already used');
    await expect(build({ verified: 0 }).service.confirm('t1', 'x'.repeat(43))).rejects.toThrow('invalid, expired or already used');
  });
});
