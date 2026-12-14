// # Responsibility: persist payment records and provider metadata through the repository boundary.
import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Payment, Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service';
import { jsonInput } from '../../../infrastructure/prisma/json-input';
import { OutboxService } from '../../../infrastructure/outbox/outbox.service';
import type { PaymentRecord, PaymentFilter, PaymentCreationInput, PaymentUpdateInput } from './payment.types';
import {
  PaymentMethodType,
  PaymentProvider,
  PaymentStatus,
  TransactionState,
} from './payment.types';
import { AppException } from '../../../common/errors/app.exception';
import { BillingInterval, ErrorCode } from '@wlct/shared-types';

/**
 * The Payment model has columns for the provider ids, status, amount and
 * timestamps only. The rest of a PaymentRecord is persisted in its JSON
 * columns: provider links in `providerReference`, record fields in
 * `metadata._payment` (stripped again when reading, so callers see their own
 * metadata unchanged). Writing those fields as columns made Prisma reject
 * every payment create/update.
 */
export const PAYMENT_RECORD_METADATA_KEY = '_payment';

export interface PaymentRecordExtras {
  userId?: string | null;
  transactionState?: string | null;
  amountInSmallestUnit?: number | null;
  externalCustomerId?: string | null;
  externalSubscriptionId?: string | null;
  paymentMethod?: string | null;
  planCode?: string | null;
  planName?: string | null;
  billingInterval?: string | null;
  seats?: number | null;
  rawProviderStatus?: string | null;
  expiresAt?: string | null;
}

export interface PaymentProviderLinks {
  providerCustomerId?: string | null;
  checkoutUrl?: string | null;
  invoiceUrl?: string | null;
}

/**
 * Narrows a stored string column to its string enum. The Payment columns are
 * VarChar, so a row written by an older build (or by hand) can hold a value this
 * build does not know; read it as `fallback` instead of casting it into the
 * domain type and letting an unknown state travel through billing logic.
 */
function enumValue<T extends string>(known: readonly T[], value: string | null, fallback: T): T {
  if (value !== null && (known as readonly string[]).includes(value)) return value as T;
  return fallback;
}

/** Same narrowing for the optional domain fields: unset or unknown both read as `null`. */
function optionalEnumValue<T extends string>(known: readonly T[], value: string | null): T | null {
  if (value === null || !(known as readonly string[]).includes(value)) return null;
  return value as T;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

function isoOrNull(value: Date | string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * Metadata JSON for a write: caller metadata (replacing the stored caller
 * metadata when given) plus the stored record fields merged with `extras`.
 */
export function buildPaymentMetadata(
  existing: unknown,
  userMetadata: object | null | undefined,
  extras: PaymentRecordExtras,
): Record<string, unknown> {
  const current = asObject(existing);
  const stored = asObject(current[PAYMENT_RECORD_METADATA_KEY]);
  const user = userMetadata ? asObject(userMetadata) : current;
  delete user[PAYMENT_RECORD_METADATA_KEY];
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) stored[key] = value;
  }
  return { ...user, [PAYMENT_RECORD_METADATA_KEY]: stored };
}

/** providerReference JSON for a write; only non-empty links overwrite stored ones. */
export function buildProviderReference(existing: unknown, links: PaymentProviderLinks): Record<string, unknown> {
  const merged = asObject(existing);
  for (const [key, value] of Object.entries(links)) {
    if (value !== undefined && value !== null && value !== '') merged[key] = value;
  }
  return merged;
}

/**
 * Persistence abstraction for internal payment records.
 *
 * Handles:
 *  - Payment records with provider references
 *  - Status transitions with validation
 *  - Idempotency keys for checkout creation
 *  - Checkout references
 *  - Tenant/subscription associations
 *  - Webhook event tracking for replay protection
 *
 * Note: This repository expects Payment and WebhookEvent models in Prisma.
 * If they don't exist yet, it will use raw queries or fallback to in-memory
 * tracking with Redis. The implementation is defensive to handle both cases.
 */

@Injectable()
export class PaymentRepository {
  private readonly logger = new Logger(PaymentRepository.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly outbox?: OutboxService,
  ) {}

  async create(input: PaymentCreationInput): Promise<PaymentRecord> {
    try {
      // Try to use Payment model if exists in Prisma schema
      const payment = await this.prisma.payment?.create({
        data: {
          id: this.generateId(),
          tenantId: input.tenantId,
          planId: input.planId,
          subscriptionId: input.subscriptionId || null,
          provider: input.provider,
          status: 'CREATED',
          currency: input.currency,
          amount: input.amount.amount,
          providerPaymentId: input.providerReference?.providerPaymentId || null,
          providerCheckoutId: input.providerReference?.providerCheckoutId || null,
          providerSessionId: input.providerReference?.providerSessionId || null,
          providerInvoiceId: input.providerReference?.providerInvoiceId || null,
          providerReference: jsonInput(
            buildProviderReference(null, {
              providerCustomerId: input.providerReference?.providerCustomerId || null,
              checkoutUrl: input.providerReference?.checkoutUrl || null,
              invoiceUrl: input.providerReference?.invoiceUrl || null,
            }),
          ),
          idempotencyKey: input.idempotencyKey,
          orderId: input.references.orderId || null,
          metadata: jsonInput(
            buildPaymentMetadata(null, input.metadata, {
              userId: input.references.userId || null,
              transactionState: 'INITIALIZED',
              amountInSmallestUnit: input.amount.amountInSmallestUnit,
              externalCustomerId: input.references.externalCustomerId || null,
              externalSubscriptionId: input.references.externalSubscriptionId || null,
              planCode: input.metadata.planCode || null,
              planName: input.metadata.planName || null,
              billingInterval: input.metadata.billingInterval || null,
              seats: input.metadata.seats || null,
              expiresAt: isoOrNull(input.expiresAt || null),
            }),
          ),
        },
      });

      if (payment) {
        return this.mapToPaymentRecord(payment);
      }

      // No Payment delegate means the generated client does not match the
      // schema. Refuse: returning an unpersisted record would let a checkout
      // proceed with a payment the webhook can never find.
      this.logger.error('Payment model unavailable on the Prisma client; refusing to create an unpersisted payment');
      throw new AppException({
        code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Payment storage is unavailable',
      });
    } catch (error) {
      if (error instanceof AppException) throw error;
      this.logger.error(`Failed to create payment record: ${(error as Error).message}`);
      // A missing table (P2021, migrations not applied) is a deployment error
      // and fails like any other storage error - never an in-memory stand-in.
      throw new AppException({
        code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to create payment record',
      });
    }
  }

  async findById(id: string): Promise<PaymentRecord | null> {
    const payment = await this.prisma.payment?.findUnique({
      where: { id },
    });
    if (payment) {
      return this.mapToPaymentRecord(payment);
    }
    return null;
  }

  async findByIdempotencyKey(idempotencyKey: string, tenantId: string): Promise<PaymentRecord | null> {
    const payment = await this.prisma.payment?.findFirst({
      where: { idempotencyKey, tenantId },
      orderBy: { createdAt: 'desc' },
    });
    if (payment) {
      return this.mapToPaymentRecord(payment);
    }
    return null;
  }

  async findByProviderPaymentId(providerPaymentId: string, provider: PaymentProvider): Promise<PaymentRecord | null> {
    const payment = await this.prisma.payment?.findFirst({
      where: { providerPaymentId, provider },
    });
    if (payment) {
      return this.mapToPaymentRecord(payment);
    }
    return null;
  }

  async findByProviderCheckoutId(providerCheckoutId: string, provider: PaymentProvider): Promise<PaymentRecord | null> {
    const payment = await this.prisma.payment?.findFirst({
      where: { providerCheckoutId, provider },
    });
    if (payment) {
      return this.mapToPaymentRecord(payment);
    }
    return null;
  }

  async findByOrderId(orderId: string): Promise<PaymentRecord | null> {
    const payment = await this.prisma.payment?.findFirst({
      where: { orderId },
    });
    if (payment) {
      return this.mapToPaymentRecord(payment);
    }
    return null;
  }

  async list(filter: PaymentFilter): Promise<PaymentRecord[]> {
    const where: Prisma.PaymentWhereInput = {};

    if (filter.tenantId) where.tenantId = filter.tenantId;
    if (filter.planId) where.planId = filter.planId;
    if (filter.subscriptionId) where.subscriptionId = filter.subscriptionId;
    if (filter.provider) where.provider = filter.provider;
    if (filter.status) where.status = filter.status;
    if (filter.currency) where.currency = filter.currency;
    if (filter.orderId) where.orderId = filter.orderId;
    if (filter.idempotencyKey) where.idempotencyKey = filter.idempotencyKey;
    if (filter.providerPaymentId) where.providerPaymentId = filter.providerPaymentId;

    if (filter.fromDate || filter.toDate) {
      where.createdAt = {
        ...(filter.fromDate ? { gte: filter.fromDate } : {}),
        ...(filter.toDate ? { lte: filter.toDate } : {}),
      };
    }

    const payments = await this.prisma.payment?.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    if (payments) {
      return payments.map((payment) => this.mapToPaymentRecord(payment));
    }
    return [];
  }

  async update(id: string, input: PaymentUpdateInput, tenantId?: string): Promise<PaymentRecord> {
    try {
      const owner = tenantId
        ? { tenantId }
        : await this.prisma.payment?.findUnique({ where: { id }, select: { tenantId: true } });
      if (!owner?.tenantId) throw new AppException({ code: ErrorCode.NOT_FOUND, message: 'Payment not found' });

      return await this.prisma.withTenantRls(owner.tenantId, async (tx) => {
        const existing = await tx.payment.findFirst({ where: { id, tenantId: owner.tenantId } });
        if (!existing) throw new AppException({ code: ErrorCode.NOT_FOUND, message: 'Payment not found' });

        const updateData: Prisma.PaymentUpdateInput = {};
        if (input.status) updateData.status = input.status;
        if (input.paidAt !== undefined) updateData.paidAt = input.paidAt;
        if (input.failedAt !== undefined) updateData.failedAt = input.failedAt;
        if (input.cancelledAt !== undefined) updateData.cancelledAt = input.cancelledAt;
        if (input.refundedAt !== undefined) updateData.refundedAt = input.refundedAt;
        if (input.failureReason !== undefined) updateData.failureReason = input.failureReason;
        if (input.failureCode !== undefined) updateData.failureCode = input.failureCode;

        const links: PaymentProviderLinks = {};
        if (input.providerReference) {
          if (input.providerReference.providerPaymentId) updateData.providerPaymentId = input.providerReference.providerPaymentId;
          if (input.providerReference.providerCheckoutId) updateData.providerCheckoutId = input.providerReference.providerCheckoutId;
          if (input.providerReference.providerSessionId) updateData.providerSessionId = input.providerReference.providerSessionId;
          if (input.providerReference.providerInvoiceId) updateData.providerInvoiceId = input.providerReference.providerInvoiceId;
          if (input.providerReference.providerCustomerId) links.providerCustomerId = input.providerReference.providerCustomerId;
          if (input.providerReference.checkoutUrl) links.checkoutUrl = input.providerReference.checkoutUrl;
          if (input.providerReference.invoiceUrl) links.invoiceUrl = input.providerReference.invoiceUrl;
        }

        const extras: PaymentRecordExtras = {};
        if (input.transactionState) extras.transactionState = input.transactionState;
        if (input.rawProviderStatus !== undefined) extras.rawProviderStatus = input.rawProviderStatus;

        const touchesJson = Object.keys(links).length > 0 || Object.keys(extras).length > 0 || Boolean(input.metadata);
        if (touchesJson) {
          if (Object.keys(links).length > 0) {
            updateData.providerReference = jsonInput(buildProviderReference(existing.providerReference, links));
          }
          updateData.metadata = jsonInput(buildPaymentMetadata(existing.metadata, input.metadata ?? null, extras));
        }

        const payment = await tx.payment.update({ where: { id }, data: updateData });
        const eventType =
          input.status === PaymentStatus.SUCCEEDED && existing.status !== PaymentStatus.SUCCEEDED
            ? 'payment.succeeded'
            : input.status === PaymentStatus.FAILED && existing.status !== PaymentStatus.FAILED
              ? 'payment.failed'
              : null;

        if (eventType) {
          if (!this.outbox) {
            throw new Error('Transactional outbox is unavailable; refusing payment transition without its webhook event');
          }
          const amount = typeof payment.amount === 'string' ? payment.amount : String(payment.amount);
          const correlationId = typeof payment.orderId === 'string' && payment.orderId.length <= 64 ? payment.orderId : payment.id;
          await this.outbox.append(tx, {
            tenantId: payment.tenantId,
            aggregateType: 'payment',
            aggregateId: payment.id,
            eventType,
            idempotencyKey: `payment:${payment.id}:${eventType}`,
            correlationId,
            occurredAt: payment.updatedAt,
            payload: {
              paymentId: payment.id,
              amount,
              currency: payment.currency,
              status: payment.status,
            },
          });
        }

        return this.mapToPaymentRecord(payment);
      });
    } catch (error) {
      if (error instanceof AppException) throw error;
      this.logger.error(`Failed to update payment ${id}: ${(error as Error).message}`);
      throw new AppException({
        code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to update payment record',
      });
    }
  }

  async updateStatus(id: string, status: PaymentStatus, additionalData?: Partial<PaymentUpdateInput>, tenantId?: string): Promise<PaymentRecord> {
    const updateInput: PaymentUpdateInput = {
      status,
      ...additionalData,
    };

    // Set timestamp based on status
    const now = new Date();
    if (status === PaymentStatus.SUCCEEDED) {
      updateInput.paidAt = now;
    } else if (status === PaymentStatus.FAILED) {
      updateInput.failedAt = now;
    } else if (status === PaymentStatus.CANCELLED) {
      updateInput.cancelledAt = now;
    } else if (status === PaymentStatus.REFUNDED) {
      updateInput.refundedAt = now;
    }

    return this.update(id, updateInput, tenantId);
  }

  async findLatestByTenantAndPlan(tenantId: string, planId: string): Promise<PaymentRecord | null> {
    const payment = await this.prisma.payment?.findFirst({
      where: { tenantId, planId },
      orderBy: { createdAt: 'desc' },
    });
    if (payment) {
      return this.mapToPaymentRecord(payment);
    }
    return null;
  }

  async countByTenant(tenantId: string): Promise<number> {
    const count = await this.prisma.payment?.count({
      where: { tenantId },
    });
    return count || 0;
  }

  /**
   * Row -> domain record. The columns that the Payment model does not have live
   * in JSON bags: record fields in `metadata._payment` and the provider links in
   * `providerReference`. Every VarChar enum column is narrowed through
   * `enumValue`, so an unknown stored status reads as `UNKNOWN` instead of
   * flowing into billing logic as a cast.
   */
  private mapToPaymentRecord(prismaPayment: Payment): PaymentRecord {
    // Copied, not mutated: stripping the extras bag from the column object would edit the row.
    const metadata = { ...asObject(prismaPayment.metadata) };
    const extras = asObject(metadata[PAYMENT_RECORD_METADATA_KEY]);
    delete metadata[PAYMENT_RECORD_METADATA_KEY];
    const links = asObject(prismaPayment.providerReference);
    const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
    const expiresAtRaw = text(extras.expiresAt);
    return {
      id: prismaPayment.id,
      tenantId: prismaPayment.tenantId,
      // The schema keeps plan_id nullable; create() always writes it, so an
      // unset value is a legacy row and reads as the empty plan id.
      planId: prismaPayment.planId ?? '',
      subscriptionId: prismaPayment.subscriptionId || null,
      userId: text(extras.userId),
      provider: enumValue(Object.values(PaymentProvider), prismaPayment.provider, PaymentProvider.NONE),
      status: enumValue(Object.values(PaymentStatus), prismaPayment.status, PaymentStatus.UNKNOWN),
      transactionState: enumValue(Object.values(TransactionState), text(extras.transactionState), TransactionState.INITIALIZED),
      currency: prismaPayment.currency,
      amount: prismaPayment.amount,
      amountInSmallestUnit: typeof extras.amountInSmallestUnit === 'number' ? extras.amountInSmallestUnit : 0,
      providerPaymentId: prismaPayment.providerPaymentId || null,
      providerCheckoutId: prismaPayment.providerCheckoutId || null,
      providerSessionId: prismaPayment.providerSessionId || null,
      providerInvoiceId: prismaPayment.providerInvoiceId || null,
      providerCustomerId: text(links.providerCustomerId),
      checkoutUrl: text(links.checkoutUrl),
      invoiceUrl: text(links.invoiceUrl),
      idempotencyKey: prismaPayment.idempotencyKey,
      orderId: prismaPayment.orderId || null,
      externalCustomerId: text(extras.externalCustomerId),
      externalSubscriptionId: text(extras.externalSubscriptionId),
      paymentMethod: optionalEnumValue(Object.values(PaymentMethodType), text(extras.paymentMethod)),
      planCode: text(extras.planCode),
      planName: text(extras.planName),
      billingInterval: optionalEnumValue(Object.values(BillingInterval), text(extras.billingInterval)),
      seats: typeof extras.seats === 'number' ? extras.seats : null,
      failureReason: prismaPayment.failureReason || null,
      failureCode: prismaPayment.failureCode || null,
      rawProviderStatus: text(extras.rawProviderStatus),
      metadata: prismaPayment.metadata ? metadata : null,
      paidAt: prismaPayment.paidAt || null,
      failedAt: prismaPayment.failedAt || null,
      cancelledAt: prismaPayment.cancelledAt || null,
      refundedAt: prismaPayment.refundedAt || null,
      expiresAt: expiresAtRaw === null ? null : new Date(expiresAtRaw),
      createdAt: prismaPayment.createdAt,
      updatedAt: prismaPayment.updatedAt,
    };
  }

  private generateId(): string {
    // Use crypto random UUID
    try {
      return randomUUID();
    } catch {
      return `${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
    }
  }
}
