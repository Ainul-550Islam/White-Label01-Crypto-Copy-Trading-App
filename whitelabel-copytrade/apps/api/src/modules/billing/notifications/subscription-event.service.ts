import { failClosedMoneyOperation } from '../../../common/money-path-failure';
import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service';
import { BillingEventService } from './billing-event.service';

/**
 * Subscription event service: trial starting/ending, cancellation scheduled, resumed, changed.
 * Authoritative for subscription lifecycle events -> notifications.
 * Never mutates subscription state, only notifies.
 */

/** A subscription with the plan the notification text needs. */
const SUBSCRIPTION_PLAN_INCLUDE = { plan: true } satisfies Prisma.TenantSubscriptionInclude;
type SubscriptionWithPlan = Prisma.TenantSubscriptionGetPayload<{ include: typeof SUBSCRIPTION_PLAN_INCLUDE }>;

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}

@Injectable()
export class SubscriptionEventService {
  private readonly logger = new Logger(SubscriptionEventService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly billingEventService: BillingEventService,
  ) {}

  async checkTrialEnding(daysBefore: number = 3): Promise<{ checked: number; notified: number }> {
    const now = new Date();
    const threshold = new Date(now.getTime() + daysBefore * 24 * 60 * 60 * 1000);

    let trials: SubscriptionWithPlan[] = [];
    try {
      trials = await this.prisma.tenantSubscription.findMany({
        where: {
          status: 'TRIALING',
          trialEndsAt: { gte: now, lte: threshold },
        },
        include: SUBSCRIPTION_PLAN_INCLUDE,
      });
    } catch (e) {
      this.logger.warn(`Failed to fetch trials ending: ${messageOf(e)}`);
      return { checked: 0, notified: 0 };
    }

    let notified = 0;
    for (const sub of trials) {
      if (!sub.trialEndsAt) {
        // The query bounds `trialEndsAt`, so this is unreachable in practice; asserted rather than
        // force-unwrapped so a null can never reach the notification text.
        this.logger.warn(`Skipping trial-ending notification for ${sub.id}: subscription has no trial end`);
        continue;
      }
      try {
        await this.billingEventService.onTrialEnding({
          tenantId: sub.tenantId,
          subscriptionId: sub.id,
          planName: sub.plan?.name || sub.plan?.code || 'Plan',
          trialEndsAt: sub.trialEndsAt.toISOString(),
          supportEmail: process.env.SUPPORT_EMAIL || 'support@example.com',
          appName: process.env.APP_NAME || 'WLCT',
        });
        notified++;
      } catch (e) {
        this.logger.warn(`Failed to notify trial ending for ${sub.id}: ${messageOf(e)}`);
      }
    }

    return { checked: trials.length, notified };
  }

  async checkTrialStarting(daysAfter: number = 0): Promise<{ checked: number; notified: number }> {
    const now = new Date();
    const startWindow = new Date(now.getTime() - (daysAfter + 1) * 24 * 60 * 60 * 1000);
    const endWindow = new Date(now.getTime() - daysAfter * 24 * 60 * 60 * 1000);

    let trials: SubscriptionWithPlan[] = [];
    try {
      trials = await this.prisma.tenantSubscription.findMany({
        where: {
          status: 'TRIALING',
          createdAt: { gte: startWindow, lte: endWindow },
        },
        include: SUBSCRIPTION_PLAN_INCLUDE,
      });
    } catch {
      return { checked: 0, notified: 0 };
    }

    let notified = 0;
    for (const sub of trials) {
      if (!sub.trialEndsAt) {
        // A TRIALING row with no recorded end date: the previous `|| now + 14 days` put an invented date in
        // a customer-facing email. The date is now reported as unknown instead.
        this.logger.warn(`Skipping trial-starting notification for ${sub.id}: subscription has no trial end`);
        continue;
      }
      try {
        await this.billingEventService.onTrialStarting({
          tenantId: sub.tenantId,
          subscriptionId: sub.id,
          planName: sub.plan?.name || sub.plan?.code || 'Plan',
          trialEndsAt: sub.trialEndsAt.toISOString(),
          supportEmail: process.env.SUPPORT_EMAIL || 'support@example.com',
          appName: process.env.APP_NAME || 'WLCT',
        });
        notified++;
      } catch (caughtErrorB1) { failClosedMoneyOperation(caughtErrorB1, { code: 'BILLING_SUBSCRIPTION_EVENT_OPERATION_1_FAILED', tenantId: 'UNAVAILABLE', entityId: 'UNAVAILABLE' }); }
    }

    return { checked: trials.length, notified };
  }

  async notifySubscriptionChanged(params: {
    tenantId: string;
    subscriptionId: string;
    planName: string;
    planCode?: string;
    renewalDate: string;
  }): Promise<void> {
    try {
      await this.billingEventService.onSubscriptionChanged({
        tenantId: params.tenantId,
        subscriptionId: params.subscriptionId,
        planName: params.planName,
        planCode: params.planCode || params.planName,
        renewalDate: params.renewalDate,
        supportEmail: process.env.SUPPORT_EMAIL || 'support@example.com',
        appName: process.env.APP_NAME || 'WLCT',
      });
    } catch (e) {
      this.logger.warn(`Failed to notify subscription changed: ${messageOf(e)}`);
    }
  }

  async notifyCancellationScheduled(params: {
    tenantId: string;
    subscriptionId: string;
    planName: string;
    renewalDate: string;
  }): Promise<void> {
    try {
      await this.billingEventService.onSubscriptionCancellationScheduled({
        tenantId: params.tenantId,
        subscriptionId: params.subscriptionId,
        planName: params.planName,
        renewalDate: params.renewalDate,
        supportEmail: process.env.SUPPORT_EMAIL || 'support@example.com',
        appName: process.env.APP_NAME || 'WLCT',
      });
    } catch (e) {
      this.logger.warn(`Failed to notify cancellation scheduled: ${messageOf(e)}`);
    }
  }

  async notifyResumed(params: {
    tenantId: string;
    subscriptionId: string;
    planName: string;
    renewalDate: string;
  }): Promise<void> {
    try {
      await this.billingEventService.onSubscriptionResumed({
        tenantId: params.tenantId,
        subscriptionId: params.subscriptionId,
        planName: params.planName,
        renewalDate: params.renewalDate,
        supportEmail: process.env.SUPPORT_EMAIL || 'support@example.com',
        appName: process.env.APP_NAME || 'WLCT',
      });
    } catch (e) {
      this.logger.warn(`Failed to notify resumed: ${messageOf(e)}`);
    }
  }
}
