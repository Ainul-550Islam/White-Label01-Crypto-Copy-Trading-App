// # Responsibility: bind notification data and preference/webhook mutations to authenticated tenant and user identities.
import { Controller, Get, Post, Put, Delete, Body, Query, Param, Request, HttpCode, HttpStatus, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Permission, hasAnyPermission, type AuthenticatedActor } from '@wlct/shared-types';
import {
  AllowAnyAuthenticated,
  PlatformOnly,
  RequireAnyPermission,
  RequirePermissions,
} from '../../../common/decorators/permissions.decorator';
import { NotificationJobRepository } from './notification-job.repository';
import { NotificationPreferenceService } from './notification-preference.service';
import { BillingWebhookNotificationService } from './billing-webhook-notification.service';
import { NotificationWorkerService } from './notification-worker.service';
import { NotificationReconciliationService } from './notification-reconciliation.service';
import { InAppNotificationService } from './in-app-notification.service';
import { CreateWebhookSubscriptionDto, UpdateWebhookSubscriptionDto, RotateWebhookSecretDto } from './dto/webhook-subscription.dto';
import { NotificationHistoryQueryDto, NotificationInboxQueryDto } from './dto/notification-query.dto';
import { UpdateNotificationPreferenceDto, BulkUpdateNotificationPreferencesDto } from './dto/notification-preference.dto';


interface BillingNotificationRequest {
  user?: Partial<AuthenticatedActor>;
  actor?: Partial<AuthenticatedActor>;
  tenantId?: string;
}


/**
 * Billing Notifications Controller.
 * Tenant-isolated endpoints for history, inbox, preferences, webhooks, worker, reconciliation.
 * No secrets returned plaintext, no cross-tenant access.
 *
 * Authorization: the controller carried no permission metadata, so any user
 * could reconcile any tenant by URL, drive the global worker, and manage the
 * tenant's billing webhooks. Handlers also read req.user.id, which the
 * authenticated actor does not have (it exposes userId), so every inbox
 * resolved to the literal 'unknown' user and preference writes ran without a
 * user. Now: webhook subscriptions tenant:update (class default); history
 * subscription:read or invoice:read; inbox and own preferences any
 * authenticated user, scoped to the caller; worker and reconciliation
 * platform-only.
 */
@RequirePermissions(Permission.TENANT_UPDATE)
@Controller('billing/notifications')
export class BillingNotificationController {
  constructor(
    private readonly jobRepository: NotificationJobRepository,
    private readonly preferenceService: NotificationPreferenceService,
    private readonly webhookService: BillingWebhookNotificationService,
    private readonly workerService: NotificationWorkerService,
    private readonly reconciliationService: NotificationReconciliationService,
    private readonly inAppService: InAppNotificationService,
  ) {}

  /** The authenticated actor exposes userId (not id); refuse to guess. */
  private actorUserId(req: BillingNotificationRequest): string {
    const userId: unknown = (req.user ?? req.actor)?.userId;
    if (typeof userId !== 'string' || userId.length === 0) {
      throw new ForbiddenException('An authenticated user is required');
    }
    return userId;
  }

  private actorTenantId(req: BillingNotificationRequest): string {
    const tenantId = (req.user ?? req.actor)?.tenantId;
    if (typeof tenantId !== 'string' || !tenantId.trim()) {
      throw new ForbiddenException('An authenticated tenant context is required');
    }
    return tenantId;
  }

  // History - tenant isolated
  @Get('history')
  @RequireAnyPermission(Permission.SUBSCRIPTION_READ, Permission.INVOICE_READ)
  async getHistory(@Request() req: BillingNotificationRequest, @Query() query: NotificationHistoryQueryDto) {
    const tenantId = this.actorTenantId(req);
    const filter: NonNullable<Parameters<NotificationJobRepository['listByTenant']>[1]> = {};
    if (query.eventKey) filter.eventKey = query.eventKey;
    if (query.channel) filter.channel = query.channel;
    if (query.status) filter.status = query.status;
    if (query.userId) filter.userId = query.userId;
    if (query.fromDate) filter.fromDate = new Date(query.fromDate);
    if (query.toDate) filter.toDate = new Date(query.toDate);
    filter.limit = query.limit || 20;
    filter.offset = ((query.page || 1) - 1) * filter.limit;

    const jobs = await this.jobRepository.listByTenant(tenantId, filter);
    return {
      tenantId,
      data: jobs,
      page: query.page || 1,
      limit: filter.limit,
      total: jobs.length,
    };
  }

  @Get('history/:id')
  @RequireAnyPermission(Permission.SUBSCRIPTION_READ, Permission.INVOICE_READ)
  async getHistoryById(@Request() req: BillingNotificationRequest, @Param('id') id: string) {
    const tenantId = this.actorTenantId(req);
    const job = await this.jobRepository.findById(id, tenantId);
    if (!job) {
      throw new NotFoundException('Notification not found');
    }
    return job;
  }

  // Inbox - user scoped in-app notifications
  @Get('inbox')
  @AllowAnyAuthenticated()
  async getInbox(@Request() req: BillingNotificationRequest, @Query() query: NotificationInboxQueryDto) {
    const tenantId = this.actorTenantId(req);
    const userId = this.actorUserId(req);
    const notifications = await this.inAppService.listNotifications(tenantId, userId, {
      unreadOnly: query.unreadOnly,
      eventKey: query.eventKey,
      channel: query.channel,
      fromDate: query.fromDate ? new Date(query.fromDate) : undefined,
      toDate: query.toDate ? new Date(query.toDate) : undefined,
      limit: query.limit,
      offset: ((query.page || 1) - 1) * (query.limit || 20),
    });
    return {
      tenantId,
      userId,
      data: notifications,
      page: query.page || 1,
      limit: query.limit || 20,
    };
  }

  @Get('inbox/unread-count')
  @AllowAnyAuthenticated()
  async getUnreadCount(@Request() req: BillingNotificationRequest) {
    const tenantId = this.actorTenantId(req);
    const userId = this.actorUserId(req);
    const count = await this.inAppService.getUnreadCount(tenantId, userId);
    return { tenantId, userId, unreadCount: count };
  }

  @Put('inbox/:id/read')
  @AllowAnyAuthenticated()
  async markRead(@Request() req: BillingNotificationRequest, @Param('id') id: string) {
    const tenantId = this.actorTenantId(req);
    const userId = this.actorUserId(req);
    const result = await this.inAppService.markRead(tenantId, userId, id);
    return result;
  }

  @Put('inbox/read-all')
  @AllowAnyAuthenticated()
  @HttpCode(HttpStatus.OK)
  async markAllRead(@Request() req: BillingNotificationRequest) {
    const tenantId = this.actorTenantId(req);
    const userId = this.actorUserId(req);
    const result = await this.inAppService.markAllRead(tenantId, userId);
    return result;
  }

  // Preferences
  @Get('preferences')
  @AllowAnyAuthenticated()
  async getPreferences(@Request() req: BillingNotificationRequest, @Query('userId') userId?: string) {
    const tenantId = this.actorTenantId(req);
    const selfId = this.actorUserId(req);
    const effectiveUserId = userId || selfId;
    if (effectiveUserId !== selfId) {
      const permissions: string[] = (req.user ?? req.actor)?.permissions ?? [];
      if ((req.user ?? req.actor)?.isPlatformUser !== true && !hasAnyPermission(permissions, [Permission.TENANT_UPDATE])) {
        throw new ForbiddenException("Reading another user's notification preferences requires tenant:update");
      }
    }
    const prefs = await this.preferenceService.getPreferences(tenantId, effectiveUserId);
    return { tenantId, userId: effectiveUserId, data: prefs };
  }

  @Put('preferences')
  @AllowAnyAuthenticated()
  async updatePreference(@Request() req: BillingNotificationRequest, @Body() dto: UpdateNotificationPreferenceDto) {
    const tenantId = this.actorTenantId(req);
    const userId = this.actorUserId(req);
    const updated = await this.preferenceService.updatePreference({
      tenantId,
      userId,
      eventKey: dto.eventKey,
      channel: dto.channel,
      enabled: dto.enabled,
      category: dto.category,
      locale: dto.locale,
    });
    return updated;
  }

  @Put('preferences/bulk')
  @AllowAnyAuthenticated()
  async bulkUpdatePreferences(@Request() req: BillingNotificationRequest, @Body() dto: BulkUpdateNotificationPreferencesDto) {
    const tenantId = this.actorTenantId(req);
    const userId = this.actorUserId(req);
    const updated = await this.preferenceService.updatePreferencesBulk(tenantId, userId, dto.preferences);
    return { tenantId, userId, data: updated };
  }

  // Webhook subscriptions - tenant isolated, HTTPS validation, no secret plaintext return
  @Get('webhooks')
  async listWebhooks(@Request() req: BillingNotificationRequest) {
    const tenantId = this.actorTenantId(req);
    const subs = await this.webhookService.listSubscriptions(tenantId);
    // Never return secretHash, only masked
    return subs.map((s) => ({
      id: s.id,
      tenantId: s.tenantId,
      endpointUrl: s.endpointUrl,
      eventTypes: s.eventTypes,
      enabled: s.enabled,
      secretMasked: s.secretMasked,
      lastDeliveryAt: s.lastDeliveryAt,
      lastDeliveryStatus: s.lastDeliveryStatus,
      failureCount: s.failureCount,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
  }

  @Post('webhooks')
  async createWebhook(@Request() req: BillingNotificationRequest, @Body() dto: CreateWebhookSubscriptionDto) {
    const tenantId = this.actorTenantId(req);
    const sub = await this.webhookService.createSubscription({
      tenantId,
      endpointUrl: dto.endpointUrl,
      eventTypes: dto.eventTypes,
      secret: dto.secret,
      enabled: dto.enabled,
    });
    // Return masked only
    return {
      id: sub.id,
      tenantId: sub.tenantId,
      endpointUrl: sub.endpointUrl,
      eventTypes: sub.eventTypes,
      enabled: sub.enabled,
      secretMasked: sub.secretMasked,
      createdAt: sub.createdAt,
      updatedAt: sub.updatedAt,
    };
  }

  @Put('webhooks/:id')
  async updateWebhook(@Request() req: BillingNotificationRequest, @Param('id') id: string, @Body() dto: UpdateWebhookSubscriptionDto) {
    const tenantId = this.actorTenantId(req);
    const updated = await this.webhookService.updateSubscription(id, tenantId, {
      endpointUrl: dto.endpointUrl,
      eventTypes: dto.eventTypes,
      enabled: dto.enabled,
    });
    if (!updated) throw new NotFoundException('Webhook not found');
    return {
      id: updated.id,
      endpointUrl: updated.endpointUrl,
      eventTypes: updated.eventTypes,
      enabled: updated.enabled,
      secretMasked: updated.secretMasked,
      updatedAt: updated.updatedAt,
    };
  }

  @Post('webhooks/:id/rotate-secret')
  async rotateSecret(@Request() req: BillingNotificationRequest, @Param('id') id: string, @Body() dto: RotateWebhookSecretDto) {
    const tenantId = this.actorTenantId(req);
    const updated = await this.webhookService.rotateSecret(id, tenantId, dto.newSecret);
    if (!updated) throw new NotFoundException('Webhook not found');
    return {
      id: updated.id,
      secretMasked: updated.secretMasked,
      updatedAt: updated.updatedAt,
      message: 'Secret rotated successfully. New secret masked.',
    };
  }

  @Delete('webhooks/:id')
  async deleteWebhook(@Request() req: BillingNotificationRequest, @Param('id') id: string) {
    const tenantId = this.actorTenantId(req);
    const deleted = await this.webhookService.deleteSubscription(id, tenantId);
    // `{ deleted: false }` with a 200 tells the caller the delete "succeeded" while nothing happened. A
    // delete that removes nothing because the row is not this tenant's is a 404, for the same reason as
    // above: the scoping makes "not yours" and "not there" the same answer, and that is the point.
    if (!deleted) throw new NotFoundException('Webhook not found');
    return { deleted: true, id, tenantId };
  }

  // Worker - admin only
  @Post('worker/process')
  @PlatformOnly()
  @RequirePermissions(Permission.PLATFORM_MANAGE)
  @HttpCode(HttpStatus.OK)
  async processWorker(@Query('batchSize') batchSize?: number) {
    const result = await this.workerService.processPendingJobs(batchSize || 20);
    return result;
  }

  @Get('worker/stuck')
  @PlatformOnly()
  @RequirePermissions(Permission.PLATFORM_MANAGE)
  async detectStuck(@Query('thresholdHours') thresholdHours?: number) {
    const stuck = await this.workerService.detectStuckJobs(thresholdHours ? Number(thresholdHours) : 2);
    return { stuck, count: stuck.length };
  }

  // Reconciliation - admin only
  @Get('reconciliation/:tenantId')
  @PlatformOnly()
  @RequirePermissions(Permission.PLATFORM_MANAGE)
  async reconcileTenant(@Param('tenantId') tenantId: string) {
    const result = await this.reconciliationService.reconcileTenant(tenantId);
    return result;
  }

  @Post('reconciliation/all')
  @PlatformOnly()
  @RequirePermissions(Permission.PLATFORM_MANAGE)
  @HttpCode(HttpStatus.OK)
  async reconcileAll(@Query('limit') limit?: number) {
    const result = await this.reconciliationService.reconcileAllTenants(limit || 100);
    return { tenantsWithIssues: result.length, data: result };
  }
}
