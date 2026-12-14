/**
 * Plan Repository - Data access layer for billing plans
 * 
 * This module handles database operations for plans including
 * CRUD operations, queries, and data persistence.
 */

import { PrismaClient, Prisma } from '@prisma/client';
import { Plan, PlanFilter, PlanSummary, CreatePlanRequest, UpdatePlanRequest, PlanTier, PlanStatus, BillingInterval } from './plan.types';
import { jsonObject, jsonObjectInput } from '../../../infrastructure/prisma/json-input';

const PLAN_INCLUDE = { features: true, limits: true } satisfies Prisma.PlanInclude;
type PlanRow = Prisma.PlanGetPayload<{ include: typeof PLAN_INCLUDE }>;

const PLAN_TIERS: readonly PlanTier[] = Object.values(PlanTier);
const PLAN_STATUSES: readonly PlanStatus[] = Object.values(PlanStatus);
const BILLING_INTERVALS: readonly BillingInterval[] = Object.values(BillingInterval);

/**
 * `plans.tier` / `plans.status` are Prisma enums whose members are the domain enum values. A value outside
 * the domain enum is reported with the plan id rather than cast; the plan's tier decides what a tenant is
 * entitled to.
 */
function readEnum<T extends string>(values: readonly T[], value: string, field: string, planId: string): T {
  const match = values.find((candidate) => candidate === value);
  if (match === undefined) {
    throw new Error(`plan ${planId} stores ${field}=${JSON.stringify(value)}, which is not a known value`);
  }
  return match;
}

/** `plans.price` is a Json column holding `{ amount, currency, interval, trialDays? }`. */
function readPlanPrice(value: unknown, planId: string): Plan['price'] {
  const bag = jsonObject(value);
  const amount = bag.amount;
  const currency = bag.currency;
  const interval = bag.interval;
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new Error(`plan ${planId} stores a price without a finite amount`);
  }
  if (typeof currency !== 'string' || currency.length === 0) {
    throw new Error(`plan ${planId} stores a price without a currency`);
  }
  if (typeof interval !== 'string') {
    throw new Error(`plan ${planId} stores a price without a billing interval`);
  }
  const price: Plan['price'] = {
    amount,
    currency,
    interval: readEnum(BILLING_INTERVALS, interval, 'price.interval', planId),
  };
  if (typeof bag.trialDays === 'number' && Number.isFinite(bag.trialDays)) price.trialDays = bag.trialDays;
  return price;
}

/** `plans.metadata` is a Json object of strings by contract; non-string values are dropped. */
function readStringRecord(value: unknown): Record<string, string> {
  const bag = jsonObject(value);
  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(bag)) {
    if (typeof entry === 'string') record[key] = entry;
  }
  return record;
}

export class PlanRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findById(id: string, tenantId: string): Promise<Plan | null> {
    const plan = await this.prisma.plan.findFirst({
      where: {
        id,
        tenantId,
      },
      include: PLAN_INCLUDE,
    });

    if (!plan) {
      return null;
    }

    return this.mapToDomain(plan);
  }

  async findBySlug(slug: string, tenantId: string): Promise<Plan | null> {
    const plan = await this.prisma.plan.findFirst({
      where: {
        slug,
        tenantId,
      },
      include: PLAN_INCLUDE,
    });

    if (!plan) {
      return null;
    }

    return this.mapToDomain(plan);
  }

  async findMany(filter: PlanFilter, tenantId: string): Promise<Plan[]> {
    const where: Prisma.PlanWhereInput = { tenantId };

    if (filter.tier) {
      where.tier = filter.tier;
    }

    if (filter.status) {
      where.status = filter.status;
    }

    if (filter.search) {
      where.OR = [
        { name: { contains: filter.search, mode: 'insensitive' } },
        { description: { contains: filter.search, mode: 'insensitive' } },
      ];
    }

    const plans = await this.prisma.plan.findMany({
      where,
      include: PLAN_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });

    return plans.map(plan => this.mapToDomain(plan));
  }

  async findSummaries(tenantId: string): Promise<PlanSummary[]> {
    const plans = await this.prisma.plan.findMany({
      where: { tenantId, status: 'active' },
      select: {
        id: true,
        name: true,
        tier: true,
        status: true,
        price: true,
        _count: {
          select: {
            features: true,
            limits: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    return plans.map(plan => ({
      id: plan.id,
      name: plan.name,
      tier: readEnum(PLAN_TIERS, plan.tier, 'tier', plan.id),
      status: readEnum(PLAN_STATUSES, plan.status, 'status', plan.id),
      price: readPlanPrice(plan.price, plan.id),
      featureCount: plan._count.features,
      limitCount: plan._count.limits,
    }));
  }

  async create(data: CreatePlanRequest, tenantId: string, createdBy: string): Promise<Plan> {
    const plan = await this.prisma.plan.create({
      data: {
        tenantId,
        name: data.name,
        slug: data.slug,
        description: data.description,
        tier: data.tier,
        status: PlanStatus.ACTIVE,
        price: jsonObjectInput(data.price),
        metadata: jsonObjectInput(data.metadata),
        createdBy,
        updatedBy: createdBy,
        features: {
          create: data.features.map(feature => ({
            key: feature.key,
            name: feature.name,
            description: feature.description,
            enabled: feature.enabled,
            limit: feature.limit,
            unit: feature.unit,
          })),
        },
        limits: {
          create: data.limits.map(limit => ({
            key: limit.key,
            name: limit.name,
            description: limit.description,
            value: limit.value,
            unit: limit.unit,
            hardLimit: limit.hardLimit,
          })),
        },
      },
      include: PLAN_INCLUDE,
    });

    return this.mapToDomain(plan);
  }

  async update(id: string, data: UpdatePlanRequest, tenantId: string, updatedBy: string): Promise<Plan> {
    // features/limits arrive as plain arrays, so they cannot ride the scalar
    // spread: when provided they replace the plan's rows wholesale (nested
    // deleteMany + create inside the same update, which Prisma runs as one
    // transaction).
    const { features, limits, price, ...scalars } = data;
    // Scoped by tenant (Prisma 5 extended unique where): a tenant can neither
    // edit another tenant's plan nor the platform catalogue (tenantId null).
    const plan = await this.prisma.plan.update({
      where: { id, tenantId },
      data: {
        ...scalars,
        ...(price !== undefined
          ? { price: price as unknown as Prisma.InputJsonValue }
          : {}),
        updatedBy,
        updatedAt: new Date(),
        ...(features
          ? {
              features: {
                deleteMany: {},
                create: features.map(feature => ({
                  key: feature.key,
                  name: feature.name,
                  description: feature.description,
                  enabled: feature.enabled,
                  limit: feature.limit,
                  unit: feature.unit,
                })),
              },
            }
          : {}),
        ...(limits
          ? {
              limits: {
                deleteMany: {},
                create: limits.map(limit => ({
                  key: limit.key,
                  name: limit.name,
                  description: limit.description,
                  value: limit.value,
                  unit: limit.unit,
                  hardLimit: limit.hardLimit,
                })),
              },
            }
          : {}),
      },
      include: PLAN_INCLUDE,
    });

    return this.mapToDomain(plan);
  }

  async delete(id: string, tenantId: string): Promise<void> {
    // Scoped by tenant: deleting by id alone would let a caller remove another
    // tenant's (or the platform catalogue's) plan.
    const result = await this.prisma.plan.deleteMany({
      where: { id, tenantId },
    });
    if (result.count === 0) {
      throw new Error(`Plan not found: ${id}`);
    }
  }

  async count(tenantId: string): Promise<number> {
    return this.prisma.plan.count({
      where: { tenantId },
    });
  }

  private mapToDomain(plan: PlanRow): Plan {
    return {
      id: plan.id,
      // `plans.tenant_id` is nullable: a null row is the platform catalogue, keyed by the empty tenant.
      tenantId: plan.tenantId ?? '',
      name: plan.name,
      slug: plan.slug,
      description: plan.description ?? '',
      tier: readEnum(PLAN_TIERS, plan.tier, 'tier', plan.id),
      status: readEnum(PLAN_STATUSES, plan.status, 'status', plan.id),
      price: readPlanPrice(plan.price, plan.id),
      features: plan.features.map((feature) => ({
        key: feature.key,
        name: feature.name,
        description: feature.description,
        enabled: feature.enabled,
        ...(feature.limit !== null ? { limit: feature.limit } : {}),
        ...(feature.unit !== null ? { unit: feature.unit } : {}),
      })),
      limits: plan.limits.map((limit) => ({
        key: limit.key,
        name: limit.name,
        description: limit.description,
        value: limit.value,
        unit: limit.unit,
        hardLimit: limit.hardLimit,
      })),
      metadata: readStringRecord(plan.metadata),
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      createdBy: plan.createdBy,
      updatedBy: plan.updatedBy,
    };
  }
}