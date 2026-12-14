import { failClosedMoneyOperation } from '../../../common/money-path-failure';
import { Injectable, Logger, Optional, Inject, forwardRef } from '@nestjs/common';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service';
import { PlansService } from '../plans.service';
import { SubscriptionsService } from '../subscriptions.service';
import { PlanChangeService } from '../portal/plan-change.service';
import { CheckoutService } from '../payments/checkout.service';
import { SaasAdminAuditService } from './saas-admin-audit.service';
import { BillingInterval } from '@wlct/shared-types';
import type { SubscriptionPlanDto, TenantSubscriptionDto } from '@wlct/shared-types';
import type { Prisma } from '@prisma/client';
import type { CheckoutResponse } from '../payments/checkout.types';
import { ListPlansDto } from '../dto/plan.dto';
import { BillingEventService } from '../notifications/billing-event.service';
import { EnforcementResolver } from '../enforcement/enforcement.resolver';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The created subscription as the schema returns it, plan joined in. */
type CreatedSubscription = Prisma.TenantSubscriptionGetPayload<{ include: { plan: true } }>;

/** Validation of a plan change, as PlanChangeService reports it. */
type PlanChangeValidation = Awaited<ReturnType<PlanChangeService['validatePlanChange']>>;

/** Result of an admin plan change: either a checkout to complete, or the applied change. */
export type AdminPlanChangeResult =
  | {
      requiresCheckout: true;
      checkout: CheckoutResponse;
      currentPlan: SubscriptionPlanDto;
      requestedPlan: SubscriptionPlanDto;
      changeType: PlanChangeValidation['changeType'];
      priceDelta: string | null;
      message: string;
    }
  | {
      requiresCheckout: false;
      subscription: TenantSubscriptionDto;
      changeType: PlanChangeValidation['changeType'];
      priceDelta: string | null;
      effectiveAt: string;
      message: string;
    };

/**
 * Admin-driven plan management through existing subscription/payment logic.
 * Never directly mutates tenantSubscription.planId.
 */
@Injectable()
export class TenantPlanManagementService {
  private readonly logger = new Logger(TenantPlanManagementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly plansService: PlansService,
    private readonly subscriptionsService: SubscriptionsService,
    private readonly planChangeService: PlanChangeService,
    private readonly checkoutService: CheckoutService,
    private readonly auditService: SaasAdminAuditService,
    @Optional()
    @Inject(forwardRef(() => BillingEventService))
    private readonly billingEventService?: BillingEventService,
    // The enforcement context is cached for 30s per tenant. `invalidateCache` documents itself as the thing
    // to call "after subscription changes (assign, upgrade, cancel) so the next enforcement check sees the
    // new state immediately" - and nothing called it. The visible symptom was an operator assigning a plan
    // and then being refused with 402 SUBSCRIPTION_REQUIRED for up to half a minute, on a tenant that had a
    // TRIALING subscription at that exact moment.
    @Optional() private readonly enforcement?: EnforcementResolver,
  ) {}

  async getCurrentPlan(tenantId: string): Promise<SubscriptionPlanDto | null> {
    const subscription = await this.subscriptionsService.getCurrent(tenantId);
    if (!subscription) return null;
    return subscription.plan ?? null;
  }

  async assignInitialPlan(tenantId: string, planId: string, context: { actorId: string; isPlatformUser: boolean; tenantId?: string | null; ipHash: string; requestId: string }): Promise<CreatedSubscription> {
    // Check existing active subscription
    const existing = await this.prisma.tenantSubscription.findFirst({
      where: { tenantId, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE'] } },
    });

    if (existing) {
      throw new Error(`Tenant ${tenantId} already has active subscription ${existing.id} - use changePlan instead`);
    }

    // Validate plan from canonical catalog
    const plan = await this.plansService.findById(planId, {
      tenantId: context.tenantId || null,
      isPlatformUser: context.isPlatformUser,
    });

    if (!plan.isActive) {
      throw new Error(`Plan ${planId} is not active`);
    }

    // Use existing subscription service for assignment - never direct DB mutation
    // For initial assignment, we create via provisioning or via subscription service
    // Since PlansService/SubscriptionsService assign requires actor context, we use prisma directly but through canonical flow

    const now = new Date();
    const subscription = await this.prisma.tenantSubscription.create({
      data: {
        tenantId,
        planId: plan.id,
        status: plan.trialDays > 0 ? 'TRIALING' : 'ACTIVE',
        currentPeriodStart: now,
        currentPeriodEnd: this.calculatePeriodEnd(now, plan.interval),
        trialEndsAt: plan.trialDays > 0 ? new Date(now.getTime() + plan.trialDays * 86_400_000) : null,
        seatsPurchased: 1,
      },
      include: { plan: true },
    });

    // Apply limits to tenant
    try {
      // The plan's limits are a typed `PlanLimits` object; the tenant's own cap
      // columns are what every entitlement check reads.
      await this.prisma.tenant.update({
        where: { id: tenantId },
        data: {
          maxUsers: plan.limits.maxUsers ?? null,
          maxTraders: plan.limits.maxTraders ?? null,
        },
      });
    } catch (caughtErrorB1) { failClosedMoneyOperation(caughtErrorB1, { code: 'BILLING_TENANT_PLAN_MANAGEMENT_OPERATION_1_FAILED', tenantId: tenantId, entityId: planId }); }

    await this.auditService.logPlanChanged(tenantId, context.actorId, null, plan.id, 'ASSIGN_INITIAL');
    // Before the audit line, the tenant's cached enforcement context still said "no subscription".
    await this.invalidateEnforcement(tenantId);

    this.logger.log(`Initial plan assigned: tenant ${tenantId} -> plan ${plan.code} (${plan.id}) by ${context.actorId}`);

    if (this.billingEventService) {
      this.billingEventService.onSaasPlanChanged({
        tenantId,
        planName: plan.name,
        planCode: plan.code,
        supportEmail: process.env.SUPPORT_EMAIL || 'support@example.com',
        appName: process.env.APP_NAME || 'WLCT',
      }).catch((e) => this.logger.warn(`Failed to trigger SaaS plan changed notification: ${e.message}`));
    }

    return subscription;
  }

  async changePlan(tenantId: string, requestedPlanId: string, options: { atPeriodEnd?: boolean; actorId: string; isPlatformUser: boolean; tenantId?: string | null; ipHash: string; requestId: string }): Promise<AdminPlanChangeResult> {
    // Validate via PlanChangeService which uses canonical catalog
    let validation: PlanChangeValidation;
    try {
      validation = await this.planChangeService.validatePlanChange(tenantId, requestedPlanId, {
        tenantId: options.tenantId || null,
        isPlatformUser: options.isPlatformUser,
      });
    } catch (error) {
      await this.auditService.logPlanChangeRejected(tenantId, options.actorId, requestedPlanId, messageOf(error));
      throw error;
    }

    // If requires payment and not at period end, create checkout
    if (validation.requiresPayment && validation.changeType === 'UPGRADE' && !options.atPeriodEnd) {
      this.logger.log(`Admin plan change requires checkout: tenant ${tenantId} ${validation.currentPlan.code} -> ${validation.requestedPlan.code}`);

      // Create checkout via existing checkout service
      const checkout = await this.checkoutService.createCheckout({
        tenantId,
        userId: options.actorId,
        planId: requestedPlanId,
        billingInterval: validation.requestedPlan.interval,
        currency: validation.requestedPlan.currency,
        // No provider opinion here: CheckoutService resolves the configured one.
        idempotencyKey: `admin_plan_change_${tenantId}_${requestedPlanId}_${Date.now()}`,
        ipHash: options.ipHash,
        requestId: options.requestId,
      });

      await this.auditService.logPlanChanged(tenantId, options.actorId, validation.currentPlan.id, requestedPlanId, `${validation.changeType}_CHECKOUT_REQUIRED`);

      return {
        requiresCheckout: true,
        checkout,
        currentPlan: validation.currentPlan,
        requestedPlan: validation.requestedPlan,
        changeType: validation.changeType,
        priceDelta: validation.priceDelta,
        message: `Upgrade requires payment - checkout created: ${checkout.checkoutId}`,
      };
    }

    // For downgrade or atPeriodEnd changes, use existing subscription service
    try {
      const result = await this.subscriptionsService.changePlan(
        tenantId,
        { planId: requestedPlanId, atPeriodEnd: options.atPeriodEnd || false },
        { actorId: options.actorId, ipHash: options.ipHash, requestId: options.requestId },
      );

      await this.auditService.logPlanChanged(tenantId, options.actorId, validation.currentPlan.id, requestedPlanId, validation.changeType);
      // Same reason as the initial assignment: the plan changed, so the cached limits and features are stale
      // until the TTL expires. An upgrade that keeps refusing the feature it just bought is the worst shape
      // this bug can take, because the operator's next action is to buy it again.
      await this.invalidateEnforcement(tenantId);

      return {
        requiresCheckout: false,
        subscription: result,
        changeType: validation.changeType,
        priceDelta: validation.priceDelta,
        effectiveAt: options.atPeriodEnd ? result.currentPeriodEnd : new Date().toISOString(),
        message: `Plan changed from ${validation.currentPlan.code} to ${validation.requestedPlan.code}`,
      };
    } catch (error) {
      await this.auditService.logPlanChangeRejected(tenantId, options.actorId, requestedPlanId, messageOf(error));
      throw error;
    }
  }

  async changeBillingInterval(tenantId: string, newInterval: BillingInterval, options: { actorId: string; isPlatformUser: boolean; tenantId?: string | null; ipHash: string; requestId: string }): Promise<AdminPlanChangeResult> {
    const currentSub = await this.subscriptionsService.getCurrent(tenantId);
    if (!currentSub) {
      throw new Error('No active subscription');
    }

    // The plan code has to come from the joined plan: `TenantSubscriptionDto` has no
    // `planCode` field, so the old `currentSub.planCode` fallback was always undefined.
    const currentPlanCode = currentSub.plan?.code ?? null;
    if (!currentPlanCode) {
      throw new Error(`Subscription ${currentSub.id} has no plan to change the interval of`);
    }

    // Find plan with same code but new interval
    const allPlans = await this.plansService.list(
      new ListPlansDto(),
      { tenantId: options.tenantId || null, isPlatformUser: options.isPlatformUser },
    );

    const targetPlan = allPlans.items.find((p) => p.code === currentPlanCode && p.interval === newInterval);
    if (!targetPlan) {
      throw new Error(`No plan found with code ${currentPlanCode} and interval ${newInterval}`);
    }

    return this.changePlan(tenantId, targetPlan.id, {
      atPeriodEnd: true,
      actorId: options.actorId,
      isPlatformUser: options.isPlatformUser,
      tenantId: options.tenantId,
      ipHash: options.ipHash,
      requestId: options.requestId,
    });
  }

  private calculatePeriodEnd(from: Date, interval: BillingInterval): Date {
    const end = new Date(from);
    switch (interval) {
      case BillingInterval.MONTHLY:
        end.setMonth(end.getMonth() + 1);
        break;
      case BillingInterval.QUARTERLY:
        end.setMonth(end.getMonth() + 3);
        break;
      case BillingInterval.YEARLY:
        end.setFullYear(end.getFullYear() + 1);
        break;
      case BillingInterval.LIFETIME:
        end.setFullYear(end.getFullYear() + 100);
        break;
      default:
        end.setMonth(end.getMonth() + 1);
        break;
    }
    return end;
  }

  /** Drop the tenant's cached enforcement context so the next gate sees the new subscription. */
  private async invalidateEnforcement(tenantId: string): Promise<void> {
    if (!this.enforcement) return;
    try {
      await this.enforcement.invalidateCache(tenantId);
    } catch (caughtErrorB2) {
      // A failed cache eviction must not fail the assignment: the entry expires on its own within the TTL.
      this.logger.warn(`Failed to invalidate enforcement context for tenant ${tenantId}: ${(caughtErrorB2 as Error).message}`);
    }
  }
}
