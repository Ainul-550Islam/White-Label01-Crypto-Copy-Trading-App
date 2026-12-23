// # Responsibility: issue and redeem the single-use link that proves a new account owns its email address.
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { AppConfigService } from '../../config/app-config.service';
import { CryptoService } from '../../infrastructure/crypto/crypto.service';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { AccountRecoveryMailer } from './account-recovery-mailer.service';

export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const INVALID_MESSAGE = 'This verification link is invalid, expired or already used.';

@Injectable()
export class EmailVerificationService {
  private readonly logger = new Logger(EmailVerificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly config: AppConfigService,
    private readonly mailer: AccountRecoveryMailer,
  ) {}

  private hashToken(tenantId: string, token: string): string {
    return this.crypto.hashToken(`email-verify:${tenantId}:${token}`);
  }

  /** Never throws: a mail outage must not fail registration. */
  async issue(tenantId: string, userId: string): Promise<void> {
    try {
      const canSend = this.mailer.isConfigured();
      // The link is a credential, so it is printed only on a developer machine.
      if (!canSend && process.env.NODE_ENV !== 'development') {
        this.logger.warn('Email verification not sent: SMTP is not configured');
        return;
      }
      const pending = await this.prisma.withTenantRls(tenantId, async (tx) => {
        const user = await tx.user.findFirst({
          where: { id: userId, tenantId, deletedAt: null, emailVerifiedAt: null, status: { in: ['PENDING_VERIFICATION', 'ACTIVE'] } },
          select: { email: true, emailIndex: true },
        });
        if (!user) return null;
        const base = await this.webBase(tx, tenantId);
        const token = this.crypto.generateToken(32);
        await tx.verificationToken.create({
          data: {
            tenantId,
            userId,
            type: 'EMAIL_VERIFICATION',
            tokenHash: this.hashToken(tenantId, token),
            expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS),
            payload: { emailIndex: user.emailIndex },
          },
        });
        return { email: user.email, link: `${base}/verify-email#token=${token}` };
      });
      if (!pending) return;
      if (canSend) await this.mailer.sendVerification(pending.email, pending.link);
      else this.logger.warn(`DEVELOPMENT ONLY (no SMTP). Verification link: ${pending.link}`);
    } catch (error) {
      this.logger.warn(`Email verification could not be sent: ${(error as Error).message}`);
    }
  }

  async confirm(tenantId: string, token: string): Promise<{ verified: true }> {
    const now = new Date();
    return this.prisma.withTenantRls(tenantId, async (tx) => {
      const row = await tx.verificationToken.findFirst({
        where: { tenantId, tokenHash: this.hashToken(tenantId, token), type: 'EMAIL_VERIFICATION', consumedAt: null, expiresAt: { gt: now } },
        select: { id: true, userId: true, payload: true },
      });
      if (!row) throw new BadRequestException(INVALID_MESSAGE);
      const claimed = await tx.verificationToken.updateMany({
        where: { id: row.id, tenantId, consumedAt: null },
        data: { consumedAt: now },
      });
      // A link sent to an address the account no longer uses proves nothing.
      const emailIndex = String((row.payload as { emailIndex?: unknown } | null)?.emailIndex ?? '');
      const verified = claimed.count === 1
        ? await tx.user.updateMany({
            where: { id: row.userId, tenantId, emailIndex, deletedAt: null, emailVerifiedAt: null, status: { in: ['PENDING_VERIFICATION', 'ACTIVE', 'LOCKED'] } },
            data: { emailVerifiedAt: now },
          })
        : { count: 0 };
      if (verified.count !== 1) throw new BadRequestException(INVALID_MESSAGE);
      // Only a pending account is promoted; a lock or suspension stays in force.
      await tx.user.updateMany({ where: { id: row.userId, tenantId, status: 'PENDING_VERIFICATION' }, data: { status: 'ACTIVE' } });
      return { verified: true as const };
    });
  }

  private async webBase(tx: Prisma.TransactionClient, tenantId: string): Promise<string> {
    if (!this.config.isProduction) return (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
    const primary = await tx.tenantDomain.findFirst({
      where: { tenantId, isPrimary: true, status: 'ACTIVE', verifiedAt: { not: null }, certificateExpiry: { gt: new Date() } },
      select: { domain: true },
    });
    if (primary) return `https://${primary.domain.toLowerCase()}`;
    const tenant = await tx.tenant.findFirst({ where: { id: tenantId, status: 'ACTIVE', deletedAt: null }, select: { slug: true } });
    const root = this.config.platformRootDomain.toLowerCase();
    if (!tenant || !root.includes('.')) throw new Error('VERIFICATION_DOMAIN_UNAVAILABLE');
    return `https://${tenant.slug.toLowerCase()}.${root}`;
  }
}
