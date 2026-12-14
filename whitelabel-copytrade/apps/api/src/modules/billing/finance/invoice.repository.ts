// # Responsibility: persist and read invoice records through the API repository boundary.
import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service';
import { OutboxService } from '../../../infrastructure/outbox/outbox.service';
import type { InvoiceRecord, InvoiceFilter, CreateInvoiceInput, UpdateInvoiceInput, InvoiceStatus } from './invoice.types';
import { AppException } from '../../../common/errors/app.exception';
import { ErrorCode } from '@wlct/shared-types';
import { Prisma } from '@prisma/client';
import type { Invoice } from '@prisma/client';
import { jsonInput } from '../../../infrastructure/prisma/json-input';
import { BillingInterval } from '@wlct/shared-types';
import { PaymentProvider } from '../payments/payment.types';

/**
 * Invoice columns hold the amounts, status, dates and the JSON documents
 * (customer, lines, taxSummary, metadata). Record fields without a column are
 * kept in `metadata._invoice` and stripped again on read. `lines` is a JSON
 * column, not a relation: the previous nested `lines.create` / `include`
 * made Prisma reject every invoice write and read.
 */
export const INVOICE_RECORD_METADATA_KEY = '_invoice';

export interface InvoiceRecordExtras {
  customerId?: string | null;
  billingPeriodStart?: string | null;
  billingPeriodEnd?: string | null;
  billingInterval?: string | null;
  discountTotal?: string | null;
  amountCredited?: string | null;
  providerInvoiceId?: string | null;
  planCode?: string | null;
  planName?: string | null;
  paymentReference?: unknown;
}

function invoiceObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

/**
 * P2002 is Prisma's unique-constraint code. Reading it off an `unknown` needs one property check, not an
 * `any` cast: this keeps the catch clause typed and states what is being looked at.
 */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

/**
 * `invoices.provider` is a VarChar column but the record types it as the payment-provider enum, and it is
 * nullable. An unset or unrecognised value reads as null instead of being asserted into the enum.
 */
function toPaymentProvider(value: string | null): PaymentProvider | null {
  if (!value) return null;
  const known = Object.values(PaymentProvider) as string[];
  return known.includes(value) ? (value as PaymentProvider) : null;
}

/**
 * The billing interval is stored in the metadata JSON, so it comes back as a string. An unknown value is
 * not an interval: it reads as null rather than being asserted into the union.
 */
function toBillingInterval(value: string | null): BillingInterval | null {
  if (value === null) return null;
  const known = Object.values(BillingInterval) as string[];
  return known.includes(value) ? (value as BillingInterval) : null;
}

function invoiceIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Metadata JSON for a write: caller metadata (replacing the stored one when given) plus merged record fields. */
export function buildInvoiceMetadata(
  existing: unknown,
  userMetadata: Record<string, unknown> | null | undefined,
  extras: InvoiceRecordExtras,
): Record<string, unknown> {
  const current = invoiceObject(existing);
  const stored = invoiceObject(current[INVOICE_RECORD_METADATA_KEY]);
  const user = userMetadata ? invoiceObject(userMetadata) : current;
  delete user[INVOICE_RECORD_METADATA_KEY];
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) stored[key] = value;
  }
  return { ...user, [INVOICE_RECORD_METADATA_KEY]: stored };
}

/**
 * Persistence abstraction for invoices, invoice lines, invoice numbers,
 * status transitions, payment associations, and tenant-scoped invoice queries.
 *
 * Requirements:
 *  - tenant isolation
 *  - concurrency-safe number generation
 *  - no duplicate invoice for the same successful payment
 *  - immutable finalized invoice history where required
 */

@Injectable()
export class InvoiceRepository {
  private readonly logger = new Logger(InvoiceRepository.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly outbox?: OutboxService,
  ) {}

  async create(input: CreateInvoiceInput): Promise<InvoiceRecord> {
    try {
      // Idempotency check: if invoice with same idempotency key exists, return it
      const existingByIdempotency = await this.findByIdempotencyKey(input.idempotencyKey, input.tenantId);
      if (existingByIdempotency) {
        this.logger.log(`Idempotent invoice creation: returning existing invoice ${existingByIdempotency.id} for key ${input.idempotencyKey}`);
        return existingByIdempotency;
      }

      // Check for duplicate invoice for same payment
      if (input.paymentId) {
        const existingByPayment = await this.findByPaymentId(input.paymentId);
        if (existingByPayment) {
          this.logger.log(`Duplicate invoice prevention: payment ${input.paymentId} already has invoice ${existingByPayment.id}`);
          return existingByPayment;
        }
      }

      // Calculate totals from lines using precise decimal handling
      const totals = this.calculateTotalsFromLines(input.lines, input.currency);

      if (!this.outbox) {
        throw new Error('Transactional outbox is unavailable; refusing invoice creation without its invoice.created event');
      }
      const invoice = await this.prisma.withTenantRls(input.tenantId, async (tx) => {
        const created = await tx.invoice.create({
          data: {
          id: this.generateId(),
          invoiceNumber: await this.generateInvoiceNumber(input.tenantId),
          tenantId: input.tenantId,
          subscriptionId: input.subscriptionId || null,
          paymentId: input.paymentId || null,
          currency: input.currency,
          status: 'DRAFT',
          issuedAt: input.issueDate || new Date(),
          dueDate: input.dueDate || null,
          subtotal: totals.subtotal,
          taxTotal: totals.taxTotal,
          total: totals.total,
          amountPaid: '0',
          amountDue: totals.total,
          amountRefunded: '0',
          provider: input.provider || null,
          planId: input.planId || null,
          idempotencyKey: input.idempotencyKey,
          customer: jsonInput(input.customer ?? {}),
          taxSummary: jsonInput(input.taxSummary ?? []),
          metadata: jsonInput(buildInvoiceMetadata(null, input.metadata ?? {}, {
            customerId: input.customerId || null,
            billingPeriodStart: invoiceIso(input.billingPeriod?.start),
            billingPeriodEnd: invoiceIso(input.billingPeriod?.end),
            billingInterval: input.billingPeriod?.interval || null,
            discountTotal: totals.discountTotal,
            amountCredited: '0',
            providerInvoiceId: input.providerInvoiceId || null,
            planCode: input.planCode || null,
            planName: input.planName || null,
            paymentReference: input.paymentReference ?? null,
          })),
          lines: jsonInput(input.lines.map((line) => ({
            id: this.generateId(),
            type: line.type,
            description: line.description,
            quantity: line.quantity,
            unitPrice: line.unitPrice.amount,
            amount: line.amount.amount,
            discountType: line.discountType || null,
            discountValue: line.discountValue || null,
            discountAmount: line.discountAmount?.amount || null,
            taxRate: line.taxRate || null,
            taxAmount: line.taxAmount?.amount || null,
            metadata: line.metadata || null,
            planId: line.planId || null,
            subscriptionId: line.subscriptionId || null,
            billingPeriodStart: invoiceIso(line.billingPeriodStart),
            billingPeriodEnd: invoiceIso(line.billingPeriodEnd),
          }))),
          },
        });
        if (!created) {
          throw new AppException({ code: ErrorCode.INTERNAL_SERVER_ERROR, message: 'Invoice persistence is unavailable' });
        }
        await this.outbox!.append(tx, {
          tenantId: input.tenantId,
          aggregateType: 'invoice',
          aggregateId: created.id,
          eventType: 'invoice.created',
          idempotencyKey: `invoice:${created.id}:created`,
          correlationId: created.id,
          occurredAt: created.createdAt,
          payload: {
            invoiceId: created.id,
            amount: created.total,
            currency: created.currency,
            status: created.status,
          },
        });
        return created;
      });

      return this.mapToInvoiceRecord(invoice);
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Unique constraint violation - try to find existing
        const existing = await this.findByIdempotencyKey(input.idempotencyKey, input.tenantId);
        if (existing) return existing;
      }

      this.logger.error(`Failed to create invoice: ${(error as Error).message}`);
      throw new AppException({
        code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to create invoice',
      });
    }
  }

  async findById(id: string, tenantId?: string): Promise<InvoiceRecord | null> {
    const where: Prisma.InvoiceWhereInput = { id };
    if (tenantId) where.tenantId = tenantId;
    // findFirst, not findUnique: once a tenantId is added the filter is no longer unique, and Prisma
    // rejects a non-unique findUnique where clause at runtime.
    const invoice = await this.prisma.invoice?.findFirst({
      where,
    });
    if (invoice) {
      // If tenantId provided, double-check isolation even when using findUnique
      if (tenantId && invoice.tenantId !== tenantId) return null;
      return this.mapToInvoiceRecord(invoice);
    }
    // Fallback to findFirst for tenant isolation
    if (tenantId) {
      const invoiceFirst = await this.prisma.invoice?.findFirst({
        where: { id, tenantId },
        });
      if (invoiceFirst) return this.mapToInvoiceRecord(invoiceFirst);
    }
    return null;
  }

  async findByInvoiceNumber(invoiceNumber: string): Promise<InvoiceRecord | null> {
    const invoice = await this.prisma.invoice?.findFirst({
      where: { invoiceNumber },
    });
    if (invoice) return this.mapToInvoiceRecord(invoice);
    return null;
  }

  async findByPaymentId(paymentId: string): Promise<InvoiceRecord | null> {
    const invoice = await this.prisma.invoice?.findFirst({
      where: { paymentId },
      orderBy: { createdAt: 'desc' },
    });
    if (invoice) return this.mapToInvoiceRecord(invoice);
    return null;
  }

  async findByIdempotencyKey(idempotencyKey: string, tenantId?: string): Promise<InvoiceRecord | null> {
    const invoice = await this.prisma.invoice?.findFirst({
      where: { idempotencyKey, tenantId },
      orderBy: { createdAt: 'desc' },
    });
    if (invoice) return this.mapToInvoiceRecord(invoice);
    return null;
  }

  async list(filter: InvoiceFilter): Promise<InvoiceRecord[]> {
    const where: Prisma.InvoiceWhereInput = {};
    if (filter.tenantId) where.tenantId = filter.tenantId;
    const jsonFilters: Prisma.InvoiceWhereInput[] = [];
    if (filter.customerId) jsonFilters.push({ metadata: { path: [INVOICE_RECORD_METADATA_KEY, 'customerId'], equals: filter.customerId } });
    if (filter.subscriptionId) where.subscriptionId = filter.subscriptionId;
    if (filter.paymentId) where.paymentId = filter.paymentId;
    if (filter.status) where.status = filter.status;
    if (filter.currency) where.currency = filter.currency;
    if (filter.planId) where.planId = filter.planId;
    if (filter.invoiceNumber) where.invoiceNumber = filter.invoiceNumber;
    if (filter.billingInterval) {
      jsonFilters.push({ metadata: { path: [INVOICE_RECORD_METADATA_KEY, 'billingInterval'], equals: filter.billingInterval } });
    }
    if (jsonFilters.length > 0) where.AND = jsonFilters;

    if (filter.fromDate || filter.toDate) {
      // One assignment: a typed filter cannot be populated field by field after the fact.
      where.issuedAt = { ...(filter.fromDate ? { gte: filter.fromDate } : {}), ...(filter.toDate ? { lte: filter.toDate } : {}) };
    }

    const invoices = await this.prisma.invoice?.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    if (invoices) {
      return invoices.map((inv) => this.mapToInvoiceRecord(inv));
    }
    return [];
  }

  async update(id: string, input: UpdateInvoiceInput): Promise<InvoiceRecord> {
    try {
      const owner = await this.prisma.invoice?.findUnique({
        where: { id },
        select: { tenantId: true },
      });
      if (!owner?.tenantId) throw new AppException({ code: ErrorCode.NOT_FOUND, message: 'Invoice not found' });

      return await this.prisma.withTenantRls(owner.tenantId, async (tx) => {
        const invoiceStore = tx;
        const existing = await invoiceStore.invoice.findFirst({ where: { id, tenantId: owner.tenantId } });
        if (!existing) throw new AppException({ code: ErrorCode.NOT_FOUND, message: 'Invoice not found' });

        const updateData: Prisma.InvoiceUpdateInput = {};
        if (input.status) updateData.status = input.status;
        if (input.dueDate !== undefined) updateData.dueDate = input.dueDate;
        if (input.amountPaid !== undefined) updateData.amountPaid = input.amountPaid;
        if (input.amountDue !== undefined) updateData.amountDue = input.amountDue;
        if (input.amountRefunded !== undefined) updateData.amountRefunded = input.amountRefunded;
        const extras: InvoiceRecordExtras = {};
        if (input.amountCredited) extras.amountCredited = input.amountCredited;
        if (input.providerInvoiceId) extras.providerInvoiceId = input.providerInvoiceId;
        if (Object.keys(extras).length > 0 || input.metadata) {
          updateData.metadata = jsonInput(buildInvoiceMetadata(existing.metadata, input.metadata ?? null, extras));
        }
        if (input.finalizedAt !== undefined) updateData.finalizedAt = input.finalizedAt;
        if (input.paidAt !== undefined) updateData.paidAt = input.paidAt;
        if (input.voidedAt !== undefined) updateData.voidedAt = input.voidedAt;

        const invoice = await invoiceStore.invoice.update({ where: { id }, data: updateData });
        if (input.status === 'PAID' && existing.status !== 'PAID') {
          if (!this.outbox) {
            throw new Error('Transactional outbox is unavailable; refusing invoice payment without its invoice.paid event');
          }
          await this.outbox.append(tx, {
            tenantId: invoice.tenantId,
            aggregateType: 'invoice',
            aggregateId: invoice.id,
            eventType: 'invoice.paid',
            idempotencyKey: `invoice:${invoice.id}:paid`,
            correlationId: invoice.paymentId && invoice.paymentId.length <= 64 ? invoice.paymentId : invoice.id,
            occurredAt: invoice.paidAt ?? invoice.updatedAt,
            payload: {
              invoiceId: invoice.id,
              amount: invoice.amountPaid,
              currency: invoice.currency,
              status: invoice.status,
            },
          });
        }
        return this.mapToInvoiceRecord(invoice);
      });
    } catch (error) {
      if (error instanceof AppException) throw error;
      this.logger.error(`Failed to update invoice ${id}: ${(error as Error).message}`);
      throw new AppException({
        code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to update invoice',
      });
    }
  }

  async updateStatus(id: string, status: InvoiceStatus): Promise<InvoiceRecord> {
    // The domain input, not the Prisma payload: update() owns the column mapping.
    const updateData: UpdateInvoiceInput = { status };
    const now = new Date();

    if (status === 'FINALIZED') updateData.finalizedAt = now;
    if (status === 'PAID') updateData.paidAt = now;
    if (status === 'VOID') updateData.voidedAt = now;

    return this.update(id, updateData);
  }

  async findByTenant(tenantId: string): Promise<InvoiceRecord[]> {
    return this.list({ tenantId });
  }

  private calculateTotalsFromLines(lines: CreateInvoiceInput['lines'], currency: string): { subtotal: string; discountTotal: string; taxTotal: string; total: string } {
    let subtotalMinor = 0;
    let discountMinor = 0;
    let taxMinor = 0;

    const getMinorUnit = (curr: string): number => {
      const map: Record<string, number> = { USD: 2, EUR: 2, GBP: 2, JPY: 0, BTC: 8, ETH: 18, USDT: 6, USDC: 6 };
      return map[curr.toUpperCase()] ?? 2;
    };

    const parseToMinor = (amount: string, curr: string): number => {
      const minorUnit = getMinorUnit(curr);
      const factor = Math.pow(10, minorUnit);
      return Math.round(parseFloat(amount) * factor);
    };

    const formatFromMinor = (minor: number, curr: string): string => {
      const minorUnit = getMinorUnit(curr);
      const factor = Math.pow(10, minorUnit);
      return (minor / factor).toFixed(minorUnit);
    };

    for (const line of lines) {
      const amountStr = typeof line.amount === 'string' ? line.amount : line.amount?.amount || '0';
      const amountMinor = parseToMinor(amountStr, currency);

      if (line.type === 'DISCOUNT' || line.type === 'CREDIT') {
        discountMinor += amountMinor;
      } else if (line.type === 'TAX') {
        taxMinor += amountMinor;
      } else {
        subtotalMinor += amountMinor;
      }

      if (line.discountAmount) {
        const discStr = typeof line.discountAmount === 'string' ? line.discountAmount : line.discountAmount?.amount || '0';
        discountMinor += parseToMinor(discStr, currency);
      }

      if (line.taxAmount) {
        const taxStr = typeof line.taxAmount === 'string' ? line.taxAmount : line.taxAmount?.amount || '0';
        taxMinor += parseToMinor(taxStr, currency);
      }
    }

    const totalMinor = subtotalMinor - discountMinor + taxMinor;

    return {
      subtotal: formatFromMinor(subtotalMinor, currency),
      discountTotal: formatFromMinor(discountMinor, currency),
      taxTotal: formatFromMinor(taxMinor, currency),
      total: formatFromMinor(totalMinor, currency),
    };
  }

  private async generateInvoiceNumber(_tenantId: string): Promise<string> {
    // Delegate to invoice-number service in production, here generate simple unique
    const prefix = 'INV';
    const timestamp = Date.now().toString().slice(-8);
    const random = Math.random().toString(36).substring(2, 6).toUpperCase();
    return `${prefix}-${timestamp}-${random}`;
  }

  private mapToInvoiceRecord(prismaInvoice: Invoice): InvoiceRecord {
    // Copied, not mutated: stripping the extras bag from the column object would edit the row.
    const metadata = { ...invoiceObject(prismaInvoice.metadata) };
    const extras = invoiceObject(metadata[INVOICE_RECORD_METADATA_KEY]);
    delete metadata[INVOICE_RECORD_METADATA_KEY];
    const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
    const date = (value: unknown): Date | null => (text(value) ? new Date(value as string) : null);
    return {
      id: prismaInvoice.id,
      invoiceNumber: prismaInvoice.invoiceNumber,
      tenantId: prismaInvoice.tenantId,
      customerId: text(extras.customerId),
      subscriptionId: prismaInvoice.subscriptionId || null,
      paymentId: prismaInvoice.paymentId || null,
      currency: prismaInvoice.currency,
      status: prismaInvoice.status as InvoiceStatus,
      issueDate: prismaInvoice.issuedAt ?? prismaInvoice.createdAt,
      dueDate: prismaInvoice.dueDate || null,
      billingPeriodStart: date(extras.billingPeriodStart),
      billingPeriodEnd: date(extras.billingPeriodEnd),
      billingInterval: toBillingInterval(text(extras.billingInterval)),
      subtotal: prismaInvoice.subtotal,
      discountTotal: text(extras.discountTotal) ?? '0',
      taxTotal: prismaInvoice.taxTotal,
      total: prismaInvoice.total,
      amountPaid: prismaInvoice.amountPaid,
      amountDue: prismaInvoice.amountDue,
      amountRefunded: prismaInvoice.amountRefunded,
      amountCredited: text(extras.amountCredited) ?? '0',
      provider: toPaymentProvider(prismaInvoice.provider),
      providerInvoiceId: text(extras.providerInvoiceId),
      planId: prismaInvoice.planId || null,
      planCode: text(extras.planCode),
      planName: text(extras.planName),
      idempotencyKey: prismaInvoice.idempotencyKey ?? '',
      metadata: prismaInvoice.metadata ? metadata : null,
      finalizedAt: prismaInvoice.finalizedAt || null,
      paidAt: prismaInvoice.paidAt || null,
      voidedAt: prismaInvoice.voidedAt || null,
      createdAt: prismaInvoice.createdAt,
      updatedAt: prismaInvoice.updatedAt,
    };
  }

  private generateId(): string {
    try {
      return randomUUID();
    } catch {
      return `${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
    }
  }
}
