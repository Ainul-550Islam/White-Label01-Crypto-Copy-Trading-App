import { failClosedMoneyOperation } from '../../../common/money-path-failure';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service';
import type { FeeAccrual as FeeAccrualRow, Prisma } from '@prisma/client';
import {
  FeeAccrual,
  FeeAccrualStatus,
  SettlementState,
  PayoutState,
  FeeType,
  FeeSourceType,
  RateBasis,
  FeePolicySnapshot,
} from './fee.types';
import { randomUUID } from 'crypto';
import { jsonInput, jsonObject } from '../../../infrastructure/prisma/json-input';

/** Accrual fields without a FeeAccrual column, stored in `metadata` under this key. */
export const FEE_ACCRUAL_METADATA_KEY = '_fee';

export interface FeeAccrualExtras {
  netAmount?: string | null;
  payoutState?: string | null;
  payoutId?: string | null;
  ledgerTransactionId?: string | null;
  policySnapshot?: unknown;
  calculationTimestamp?: string | null;
}

/** Prisma error code for a caught driver error (`P2002`, `P2021`, ...). */
function errorCodeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when the driver says the row broke a unique constraint (idempotency key or source). */
function isUniqueViolation(error: unknown): boolean {
  return errorCodeOf(error) === 'P2002' || messageOf(error).includes('Unique constraint');
}

/** True when the table is missing, i.e. migrations were not applied to this database. */
function isMissingTable(error: unknown): boolean {
  return errorCodeOf(error) === 'P2021' || messageOf(error).includes('does not exist');
}

/**
 * A stored VarChar enum column -> its domain enum member. The fee tables keep
 * these as VarChar, so an unknown value means the row was written by software
 * this build does not know: refuse it rather than translate a fee state into a
 * neighbouring one (a wrong settlement state moves money).
 */
function enumValue<T extends string>(members: Record<string, T>, stored: string, fallback: T | null, label: string): T {
  const known = Object.values(members) as string[];
  if (known.includes(stored)) return stored as T;
  if (fallback !== null) return fallback;
  throw new Error(`Unknown ${label} stored on fee_accruals: ${stored}`);
}

const POLICY_SOURCES = ['plan', 'tenant_override', 'global_policy'] as const;

/**
 * Reads the stored policy snapshot. The snapshot is the evidence for how a fee
 * was computed, so an incomplete one is refused instead of being completed with
 * defaults: a 0 bps platform rate would misstate every fee read back from it.
 */
function toPolicySnapshot(value: unknown): FeePolicySnapshot {
  const raw = jsonObject(value);
  const tenantId = raw.tenantId;
  const planId = raw.planId;
  const planCode = raw.planCode;
  const platformFeeBps = raw.platformFeeBps;
  const performanceFeeBps = raw.performanceFeeBps;
  const currency = raw.currency;
  const effectiveAt = raw.effectiveAt;
  const source = raw.source;
  const complete =
    typeof tenantId === 'string' &&
    (planId === null || typeof planId === 'string') &&
    (planCode === null || typeof planCode === 'string') &&
    typeof platformFeeBps === 'number' &&
    typeof performanceFeeBps === 'number' &&
    typeof currency === 'string' &&
    typeof effectiveAt === 'string' &&
    typeof source === 'string' &&
    (POLICY_SOURCES as readonly string[]).includes(source);
  if (!complete) {
    throw new Error('fee accrual carries an incomplete policy snapshot; refusing to read it as a fee policy');
  }
  return {
    tenantId: tenantId as string,
    planId: planId as string | null,
    planCode: planCode as string | null,
    platformFeeBps: platformFeeBps as number,
    performanceFeeBps: performanceFeeBps as number,
    currency: currency as string,
    effectiveAt: effectiveAt as string,
    source: source as FeePolicySnapshot['source'],
    minimumFee: typeof raw.minimumFee === 'string' ? raw.minimumFee : null,
    maximumCap: typeof raw.maximumCap === 'string' ? raw.maximumCap : null,
    metadata:
      raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
        ? (raw.metadata as Record<string, unknown>)
        : undefined,
  };
}

/** Metadata JSON for a write: caller metadata (replacing the stored one when given) plus merged accrual fields. */
export function buildFeeAccrualMetadata(existing: unknown, userMetadata: Record<string, unknown> | null, extras: FeeAccrualExtras): Record<string, unknown> {
  const current: Record<string, unknown> = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...(existing as Record<string, unknown>) } : {};
  const storedRaw = current[FEE_ACCRUAL_METADATA_KEY];
  const stored: Record<string, unknown> = storedRaw && typeof storedRaw === 'object' ? { ...(storedRaw as Record<string, unknown>) } : {};
  const user: Record<string, unknown> = userMetadata ? { ...userMetadata } : current;
  delete user[FEE_ACCRUAL_METADATA_KEY];
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) stored[key] = value;
  }
  return { ...user, [FEE_ACCRUAL_METADATA_KEY]: stored };
}

/**
 * Persistent storage abstraction for immutable fee accruals.
 * Idempotency via unique idempotencyKey and source reference.
 * Tenant-scoped queries, auditable history.
 */
@Injectable()
export class FeeAccrualRepository {
  private readonly logger = new Logger(FeeAccrualRepository.name);

  constructor(private readonly prisma: PrismaService) {}

  async create(data: {
    tenantId: string;
    sourceType: FeeSourceType;
    sourceId: string;
    feeType: FeeType;
    feeRateBps: number;
    rateBasis: RateBasis;
    grossAmount: string;
    feeAmount: string;
    netAmount: string;
    currency: string;
    status: FeeAccrualStatus;
    settlementState: SettlementState;
    payoutState?: PayoutState | null;
    settlementId?: string | null;
    payoutId?: string | null;
    ledgerTransactionId?: string | null;
    idempotencyKey: string;
    policySnapshot: FeePolicySnapshot;
    calculationTimestamp: string;
    metadata?: Record<string, unknown> | null;
    safeMetadata?: Record<string, unknown> | null;
  }, tx?: Prisma.TransactionClient): Promise<FeeAccrual> {
    // Idempotency checks use the same transaction as the insert when supplied.
    const client: Prisma.TransactionClient | PrismaService = tx ?? this.prisma;
    const existingByIdempotencyRow = await client.feeAccrual.findFirst({
      where: { idempotencyKey: data.idempotencyKey, tenantId: data.tenantId },
    });
    const existingByIdempotency = existingByIdempotencyRow ? this.mapToDomain(existingByIdempotencyRow) : null;
    if (existingByIdempotency) {
      this.logger.log(`Idempotent accrual return by idempotencyKey: ${data.idempotencyKey}`);
      return existingByIdempotency;
    }

    const existingBySourceRow = await client.feeAccrual.findFirst({
      where: {
        tenantId: data.tenantId,
        feeSourceType: data.sourceType,
        sourceId: data.sourceId,
        feeType: data.feeType,
      },
      orderBy: { createdAt: 'desc' },
    });
    const existingBySource = existingBySourceRow ? this.mapToDomain(existingBySourceRow) : null;
    if (existingBySource) {
      this.logger.log(`Idempotent accrual return by source: ${data.sourceType}:${data.sourceId} feeType=${data.feeType}`);
      return existingBySource;
    }

    const id = randomUUID();
    const now = new Date().toISOString();

    const accrual: FeeAccrual = {
      id,
      tenantId: data.tenantId,
      sourceType: data.sourceType,
      sourceId: data.sourceId,
      feeType: data.feeType,
      feeRateBps: data.feeRateBps,
      rateBasis: data.rateBasis,
      grossAmount: data.grossAmount,
      feeAmount: data.feeAmount,
      netAmount: data.netAmount,
      currency: data.currency.toUpperCase(),
      status: data.status,
      settlementState: data.settlementState,
      payoutState: data.payoutState || null,
      settlementId: data.settlementId || null,
      payoutId: data.payoutId || null,
      ledgerTransactionId: data.ledgerTransactionId || null,
      idempotencyKey: data.idempotencyKey,
      policySnapshot: data.policySnapshot,
      calculationTimestamp: data.calculationTimestamp,
      settlementTimestamp: null,
      createdAt: now,
      updatedAt: now,
      metadata: data.metadata || null,
      safeMetadata: data.safeMetadata || null,
    };

    try {
      // FeeAccrual columns only (feeSourceType, sourceAmount, rateBps,
      // rateReference); the rest of the accrual lives in metadata._fee. The
      // previous column names made Prisma reject every accrual.
      const created = await client.feeAccrual.create({
        data: {
          id: accrual.id,
          tenantId: accrual.tenantId,
          feeType: accrual.feeType,
          feeSourceType: accrual.sourceType,
          sourceId: accrual.sourceId,
          sourceAmount: accrual.grossAmount,
          feeAmount: accrual.feeAmount,
          currency: accrual.currency,
          rateBps: accrual.feeRateBps ?? null,
          rateReference: accrual.rateBasis ?? null,
          status: accrual.status,
          settlementState: accrual.settlementState,
          settlementId: accrual.settlementId,
          settlementTimestamp: null,
          idempotencyKey: accrual.idempotencyKey,
          metadata: jsonInput(
            buildFeeAccrualMetadata(null, accrual.metadata ?? {}, {
              netAmount: accrual.netAmount,
              payoutState: accrual.payoutState,
              payoutId: accrual.payoutId,
              ledgerTransactionId: accrual.ledgerTransactionId,
              policySnapshot: accrual.policySnapshot,
              calculationTimestamp: new Date(accrual.calculationTimestamp).toISOString(),
            }),
          ),
          safeMetadata: jsonInput(accrual.safeMetadata ?? {}),
          createdAt: new Date(accrual.createdAt),
        },
      });

      if (created) {
        return this.mapToDomain(created);
      }
      if (tx) {
        throw new Error('fee accrual was not persisted; refusing to append its outbox event');
      }
    } catch (error) {
      // A PostgreSQL transaction is aborted after a unique-constraint error;
      // let the caller retry instead of querying through a broken transaction.
      if (isUniqueViolation(error) && tx) {
        throw error;
      }
      // Handle duplicate key (idempotency) for non-transactional callers.
      if (isUniqueViolation(error)) {
        this.logger.warn(`Duplicate accrual detected, returning existing: ${data.idempotencyKey}`);
        const existing = await this.findByIdempotencyKey(data.idempotencyKey, data.tenantId);
        if (existing) return existing;
        const bySource = await this.findBySource(data.tenantId, data.sourceType, data.sourceId, data.feeType);
        if (bySource) return bySource;
      }

      if (isMissingTable(error)) {
        if (tx) throw new Error('fee accrual table is unavailable inside the caller transaction');
        // Table doesn't exist - fallback to audit log storage but return domain object
        this.logger.warn(`feeAccrual table not found, using fallback storage: ${messageOf(error)}`);
        // Try to store in audit log as fallback for auditability
        try {
          await this.prisma.auditLog?.create({
            data: {
              id: randomUUID(),
              tenantId: data.tenantId,
              action: 'FEE_ACCRUED',
              resourceType: 'FeeAccrual',
              resourceId: id,
              metadata: jsonInput({ ...accrual, fallback: true }),
              createdAt: new Date(),
            },
          });
        } catch (caughtErrorB1) { failClosedMoneyOperation(caughtErrorB1, { code: 'BILLING_FEE_ACCRUAL_OPERATION_1_FAILED', tenantId: data.tenantId, entityId: id }); }
        return accrual;
      }

      this.logger.error(`Failed to create fee accrual: ${messageOf(error)}`, error instanceof Error ? error.stack : undefined);
      throw error;
    }

    // Fallback if prisma model not available
    return accrual;
  }

  async findById(id: string, tenantId?: string): Promise<FeeAccrual | null> {
    try {
      const result = await this.prisma.feeAccrual.findFirst({
        where: {
          id,
          ...(tenantId ? { tenantId } : {}),
        },
      });
      if (!result) return null;
      return this.mapToDomain(result);
    } catch (error) {
      if (isMissingTable(error)) {
        return null;
      }
      throw error;
    }
  }

  async findByIdempotencyKey(idempotencyKey: string, tenantId: string): Promise<FeeAccrual | null> {
    const result = await this.prisma.feeAccrual.findFirst({
      where: { idempotencyKey, tenantId },
    });
    if (!result) return null;
    return this.mapToDomain(result);
  }

  async findBySource(tenantId: string, sourceType: FeeSourceType, sourceId: string, feeType?: FeeType): Promise<FeeAccrual | null> {
    const result = await this.prisma.feeAccrual.findFirst({
      where: {
        tenantId,
        feeSourceType: sourceType,
        sourceId,
        ...(feeType ? { feeType } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!result) return null;
    return this.mapToDomain(result);
  }

  async listByTenant(
    tenantId: string,
    filter?: {
      feeType?: FeeType;
      sourceType?: FeeSourceType;
      status?: FeeAccrualStatus;
      settlementState?: SettlementState;
      currency?: string;
      fromDate?: Date;
      toDate?: Date;
      limit?: number;
      offset?: number;
    },
  ): Promise<FeeAccrual[]> {
    const where: Prisma.FeeAccrualWhereInput = { tenantId };
    if (filter?.feeType) where.feeType = filter.feeType;
    if (filter?.sourceType) where.feeSourceType = filter.sourceType;
    if (filter?.status) where.status = filter.status;
    if (filter?.settlementState) where.settlementState = filter.settlementState;
    if (filter?.currency) where.currency = filter.currency;
    if (filter?.fromDate || filter?.toDate) {
      where.createdAt = {
        ...(filter.fromDate ? { gte: filter.fromDate } : {}),
        ...(filter.toDate ? { lte: filter.toDate } : {}),
      };
    }

    const results = await this.prisma.feeAccrual.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: filter?.limit || 100,
      skip: filter?.offset || 0,
    });

    return results.map((row) => this.mapToDomain(row));
  }

  async listEligibleForSettlement(tenantId: string, currency?: string, feeType?: FeeType, limit?: number): Promise<FeeAccrual[]> {
    const where: Prisma.FeeAccrualWhereInput = {
      tenantId,
      status: FeeAccrualStatus.ACCRUED,
      settlementState: { in: [SettlementState.DRAFT, SettlementState.CALCULATED] },
    };
    if (currency) where.currency = currency;
    if (feeType) where.feeType = feeType;

    const results = await this.prisma.feeAccrual.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      take: limit || 100,
    });

    return results.map((row) => this.mapToDomain(row));
  }

  async updateStatus(
    id: string,
    updates: {
      status?: FeeAccrualStatus;
      settlementState?: SettlementState;
      payoutState?: PayoutState | null;
      settlementId?: string | null;
      payoutId?: string | null;
      ledgerTransactionId?: string | null;
      settlementTimestamp?: string | null;
    },
  ): Promise<FeeAccrual | null> {
    try {
      const existing = await this.prisma.feeAccrual.findFirst({ where: { id } });
      if (!existing) return null;

      const data: Prisma.FeeAccrualUpdateInput = {};
      if (updates.status) data.status = updates.status;
      if (updates.settlementState) data.settlementState = updates.settlementState;
      if (updates.settlementId !== undefined) data.settlementId = updates.settlementId;
      const extras: FeeAccrualExtras = {};
      if (updates.payoutState !== undefined) extras.payoutState = updates.payoutState;
      if (updates.payoutId !== undefined) extras.payoutId = updates.payoutId;
      if (updates.ledgerTransactionId !== undefined) extras.ledgerTransactionId = updates.ledgerTransactionId;
      if (Object.keys(extras).length > 0) {
        data.metadata = jsonInput(buildFeeAccrualMetadata(existing.metadata, null, extras));
      }
      if (updates.settlementTimestamp !== undefined) {
        data.settlementTimestamp = updates.settlementTimestamp ? new Date(updates.settlementTimestamp) : null;
      }

      const updated = await this.prisma.feeAccrual.update({
        where: { id },
        data,
      });

      return this.mapToDomain(updated);
    } catch (error) {
      if (isMissingTable(error)) {
        return null;
      }
      throw error;
    }
  }

  async aggregateByTenant(
    tenantId: string,
    filter?: { currency?: string; feeType?: FeeType; fromDate?: Date; toDate?: Date },
  ): Promise<{ totalFeeAmount: string; count: number; currency: string }> {
    const accruals = await this.listByTenant(tenantId, {
      currency: filter?.currency,
      feeType: filter?.feeType,
      fromDate: filter?.fromDate,
      toDate: filter?.toDate,
      limit: 1000,
    });

    let totalMinor = 0;
    let currency = filter?.currency || 'USD';
    const { parseToMinorUnits, formatFromMinorUnits } = await import('../finance/money.types');

    for (const accrual of accruals) {
      if (!currency) currency = accrual.currency;
      try {
        const minor = parseToMinorUnits(accrual.feeAmount, accrual.currency);
        totalMinor += minor;
      } catch (caughtErrorB1) { failClosedMoneyOperation(caughtErrorB1, { code: 'BILLING_FEE_ACCRUAL_OPERATION_2_FAILED', tenantId: tenantId, entityId: 'UNAVAILABLE' }); }
    }

    return {
      totalFeeAmount: formatFromMinorUnits(totalMinor, currency),
      count: accruals.length,
      currency,
    };
  }

  /**
   * Row -> domain accrual. Columns carry the fee facts; the accrual fields the
   * model has no column for live in `metadata._fee`. VarChar enum columns are
   * narrowed through `enumValue`, so a value this build does not know fails here
   * instead of becoming a neighbouring fee or settlement state.
   */
  private mapToDomain(raw: FeeAccrualRow): FeeAccrual {
    // Copy before stripping `_fee`: jsonObject returns the column object itself, and a read must
    // never modify the row it was handed (the caller may hand the same object back to a write).
    const metadata = { ...jsonObject(raw.metadata) };
    const record = jsonObject(metadata[FEE_ACCRUAL_METADATA_KEY]);
    delete metadata[FEE_ACCRUAL_METADATA_KEY];
    const safeMetadata = jsonObject(raw.safeMetadata);
    const asText = (value: unknown): string | null =>
      typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;
    const calculationTimestamp = asText(record.calculationTimestamp);
    const payoutState = asText(record.payoutState);
    return {
      id: raw.id,
      tenantId: raw.tenantId,
      sourceType: enumValue(FeeSourceType, raw.feeSourceType, null, 'fee source type'),
      sourceId: raw.sourceId,
      feeType: enumValue(FeeType, raw.feeType, null, 'fee type'),
      // rate_bps is nullable in the schema while the amount is authoritative; an
      // unset rate reads as 0 bps rather than blocking reads of the accrual.
      feeRateBps: raw.rateBps ?? 0,
      rateBasis: enumValue(RateBasis, raw.rateReference ?? '', RateBasis.BPS, 'rate basis'),
      grossAmount: raw.sourceAmount?.toString() || '0',
      feeAmount: raw.feeAmount?.toString() || '0',
      netAmount: asText(record.netAmount) ?? '0',
      currency: raw.currency,
      status: enumValue(FeeAccrualStatus, raw.status, null, 'fee accrual status'),
      settlementState: enumValue(SettlementState, raw.settlementState, null, 'settlement state'),
      payoutState: payoutState === null ? null : enumValue(PayoutState, payoutState, null, 'payout state'),
      settlementId: raw.settlementId || null,
      payoutId: asText(record.payoutId),
      ledgerTransactionId: asText(record.ledgerTransactionId),
      idempotencyKey: raw.idempotencyKey,
      policySnapshot: toPolicySnapshot(record.policySnapshot),
      calculationTimestamp: calculationTimestamp === null
        ? raw.createdAt.toISOString()
        : new Date(calculationTimestamp).toISOString(),
      settlementTimestamp: raw.settlementTimestamp ? raw.settlementTimestamp.toISOString() : null,
      createdAt: raw.createdAt.toISOString(),
      updatedAt: raw.updatedAt.toISOString(),
      metadata: raw.metadata ? metadata : null,
      safeMetadata: Object.keys(safeMetadata).length > 0 ? safeMetadata : null,
    };
  }

}
