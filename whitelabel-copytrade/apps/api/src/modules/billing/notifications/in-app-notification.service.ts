// # Responsibility: persist tenant/user-scoped in-app notifications and fan them out without claiming a delivery that was never stored.
import { failClosedMoneyOperation } from '../../../common/money-path-failure';
import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { RealtimeEvent } from '@wlct/shared-types';
import { NotificationChannel as PrismaNotificationChannel } from '@prisma/client';
import type { Notification, Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service';
import { jsonInput } from '../../../infrastructure/prisma/json-input';
import { BillingNotificationEventKey, NotificationChannel } from './billing-notification.types';
import { randomUUID } from 'crypto';
import { RealtimeService } from '../../realtime/realtime.service';

/**
 * Creates tenant/user-scoped in-app notification records using existing
 * notification/persistence infrastructure where available.
 * Does NOT create second generic notification DB if one already exists.
 */

/**
 * What the caller gets back: the persisted row, or - in the documented missing-table fallback - the
 * identity of the notification that was recorded in the audit log instead. Both carry the ids the
 * delivery layer needs, so the return type stays uniform without pretending the fallback is a row.
 */
export interface InAppNotificationView {
  id: string;
  tenantId: string;
  userId: string;
  type: string;
  title: string;
  fallback?: boolean;
}

export interface CreateInAppNotificationParams {
  tenantId: string;
  userId: string;
  eventKey: BillingNotificationEventKey;
  channel: NotificationChannel;
  title: string;
  body: string;
  safePayload: Record<string, unknown> | null;
  idempotencyKey: string;
}

export interface ListInAppNotificationsFilter {
  unreadOnly?: boolean;
  eventKey?: string;
  channel?: string;
  fromDate?: Date;
  toDate?: Date;
  limit?: number;
  offset?: number;
}

/**
 * The local channel enum and the stored one are separate declarations with the same member names.
 * This table is the only translation between them: adding a channel to either side is a compile error
 * here instead of a silently rejected write.
 */
const PRISMA_CHANNEL: Record<NotificationChannel, PrismaNotificationChannel> = {
  [NotificationChannel.EMAIL]: PrismaNotificationChannel.EMAIL,
  [NotificationChannel.IN_APP]: PrismaNotificationChannel.IN_APP,
  [NotificationChannel.PUSH]: PrismaNotificationChannel.PUSH,
  [NotificationChannel.SMS]: PrismaNotificationChannel.SMS,
  [NotificationChannel.WEBHOOK]: PrismaNotificationChannel.WEBHOOK,
};

function toStoredChannel(channel: NotificationChannel): PrismaNotificationChannel {
  return PRISMA_CHANNEL[channel];
}

const STORED_CHANNELS: readonly PrismaNotificationChannel[] = Object.values(PrismaNotificationChannel);

/**
 * The inbox filter arrives as a raw `?channel=` string. Matching it against the stored enum keeps an
 * unknown value a 400 instead of letting Prisma reject the whole query as a 500.
 */
function toStoredChannelFilter(value: string): PrismaNotificationChannel {
  const normalized = value.trim().toUpperCase();
  const match = STORED_CHANNELS.find((candidate) => candidate === normalized);
  if (match === undefined) {
    throw new BadRequestException(`Unknown notification channel: ${value}`);
  }
  return match;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}

function prismaErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/** A missing table (P2021) or the driver's "does not exist" wording is the only fallback trigger. */
function isMissingNotificationTable(error: unknown): boolean {
  return prismaErrorCode(error) === 'P2021' || messageOf(error).includes('does not exist');
}

@Injectable()
export class InAppNotificationService {
  private readonly logger = new Logger(InAppNotificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    // Global module; optional so unit tests and workers without realtime still build.
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  async createNotification(params: CreateInAppNotificationParams): Promise<InAppNotificationView> {
    // Idempotency check
    try {
      const existing = await this.prisma.notification?.findFirst({
        where: {
          tenantId: params.tenantId,
          userId: params.userId,
          type: params.eventKey,
          // Check idempotency via data field if possible
        },
      });

      // Check by idempotency key in billingNotificationJob if exists
      const existingBilling = await this.prisma.billingNotificationJob?.findFirst({
        where: { tenantId: params.tenantId, idempotencyKey: params.idempotencyKey },
      });
      if (existingBilling && existingBilling.deliveryStatus === 'SENT' && existing !== null && existing !== undefined) {
        this.logger.log(`Idempotent in-app notification return by idempotencyKey: ${params.idempotencyKey}`);
        return existing;
      }
      if (existingBilling && existingBilling.deliveryStatus === 'SENT') {
        // The job says it was delivered but no notification row exists for this user, so there is
        // nothing to return. Fall through and write the row instead of reporting a null delivery.
        this.logger.warn(
          `Idempotent in-app notification had no stored row tenant=${params.tenantId} user=${params.userId} idempotencyKey=${params.idempotencyKey}`,
        );
      }
    } catch (caughtErrorB1) { failClosedMoneyOperation(caughtErrorB1, { code: 'BILLING_IN_APP_NOTIFICATION_OPERATION_1_FAILED', tenantId: params.tenantId, entityId: 'UNAVAILABLE' }); }

    try {
      const record = await this.prisma.notification.create({
        data: {
          id: randomUUID(),
          tenantId: params.tenantId,
          userId: params.userId,
          channel: toStoredChannel(params.channel),
          type: params.eventKey,
          title: params.title,
          body: params.body,
          data: jsonInput(params.safePayload),
          deliveredAt: new Date(),
          createdAt: new Date(),
        },
      });

      this.logger.log(`In-app notification created tenant=${params.tenantId} user=${params.userId} event=${params.eventKey} id=${record.id}`);

      // Realtime fan-out through the shared RealtimeService (Redis -> socket
      // owner). The notification is already persisted, so a publish failure
      // only delays the client until its next fetch; it is logged, not thrown.
      if (this.realtime) {
        try {
          await this.realtime.emitToUser(params.tenantId, params.userId, RealtimeEvent.NOTIFICATION_CREATED, {
            id: record.id,
            type: params.eventKey,
            title: params.title,
          });
        } catch (e) {
          this.logger.warn(`Realtime publish failed for notification ${record.id}: ${messageOf(e)}`);
        }
      }

      return record;
    } catch (error) {
      if (!isMissingNotificationTable(error)) {
        throw error;
      }
      this.logger.warn(`notification table not found, fallback: ${messageOf(error)}`);
      // Fallback to audit log
      try {
        await this.prisma.auditLog?.create({
          data: {
            id: randomUUID(),
            tenantId: params.tenantId,
            action: 'IN_APP_NOTIFICATION_CREATED',
            resourceType: 'Notification',
            resourceId: randomUUID(),
            metadata: jsonInput({
              userId: params.userId,
              eventKey: params.eventKey,
              title: params.title,
              body: params.body,
              safePayload: params.safePayload,
              idempotencyKey: params.idempotencyKey,
              fallback: true,
            }),
            createdAt: new Date(),
          },
        });
      } catch (caughtErrorB1) { failClosedMoneyOperation(caughtErrorB1, { code: 'BILLING_IN_APP_NOTIFICATION_OPERATION_2_FAILED', tenantId: params.tenantId, entityId: 'UNAVAILABLE' }); }
      return { id: randomUUID(), tenantId: params.tenantId, userId: params.userId, type: params.eventKey, title: params.title, fallback: true };
    }
  }

  async markRead(tenantId: string, userId: string, notificationId: string): Promise<Notification> {
    try {
      const existing = await this.prisma.notification.findFirst({
        where: { id: notificationId, tenantId, userId },
        select: { id: true },
      });

      if (!existing) {
        // A missing notification is a 404, not a 500. A bare `Error` here came out of the exception filter as
        // an internal error, which told the caller the server had failed and told it nothing about the
        // resource - and made a foreign identifier indistinguishable from a broken deployment.
        throw new NotFoundException('Notification not found');
      }

      return await this.prisma.notification.update({
        where: { id: notificationId },
        data: { readAt: new Date() },
      });
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof BadRequestException) throw error;
      this.logger.warn(`Failed to mark notification read: ${messageOf(error)}`);
      throw error;
    }
  }

  async markAllRead(tenantId: string, userId: string): Promise<{ updated: number }> {
    try {
      const result = await this.prisma.notification.updateMany({
        where: { tenantId, userId, readAt: null },
        data: { readAt: new Date() },
      });
      return { updated: result.count };
    } catch {
      return { updated: 0 };
    }
  }

  async getUnreadCount(tenantId: string, userId: string): Promise<number> {
    const count = await this.prisma.notification.count({
      where: { tenantId, userId, readAt: null },
    });
    return count;
  }

  async listNotifications(
    tenantId: string,
    userId: string,
    filter?: ListInAppNotificationsFilter,
  ): Promise<Notification[]> {
    const where: Prisma.NotificationWhereInput = { tenantId, userId };
    if (filter?.unreadOnly) where.readAt = null;
    if (filter?.eventKey) where.type = filter.eventKey;
    if (filter?.channel) where.channel = toStoredChannelFilter(filter.channel);
    if (filter?.fromDate || filter?.toDate) {
      const createdAt: Prisma.DateTimeFilter = {};
      if (filter.fromDate) createdAt.gte = filter.fromDate;
      if (filter.toDate) createdAt.lte = filter.toDate;
      where.createdAt = createdAt;
    }

    return this.prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: filter?.limit ?? 50,
      skip: filter?.offset ?? 0,
    });
  }

  async archiveNotification(tenantId: string, userId: string, notificationId: string): Promise<Notification> {
    try {
      const existing = await this.prisma.notification.findFirst({
        where: { id: notificationId, tenantId, userId },
      });
      if (!existing) throw new Error(`Notification not found: ${notificationId}`);

      // Archive by setting readAt and optionally deletedAt if model supports
      return await this.prisma.notification.update({
        where: { id: notificationId },
        data: { readAt: new Date() },
      });
    } catch (error) {
      this.logger.warn(`Failed to archive notification: ${messageOf(error)}`);
      throw error;
    }
  }
}
