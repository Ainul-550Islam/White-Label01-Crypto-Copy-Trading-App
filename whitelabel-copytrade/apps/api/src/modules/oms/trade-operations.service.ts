import { failClosedMoneyOperation } from '../../common/money-path-failure';
import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { OrderIntentState, TradeState } from './oms.types';
import { OrderStatusEnum, Prisma } from '@prisma/client';
import type { OmsOperationalType, OmsOperationalState } from '@prisma/client';
import type { OmsOrderIntent, Order } from '@prisma/client';
import { jsonInput } from '../../infrastructure/prisma/json-input';
import { toStoredOrderIntentState, toStoredTradeState, toStoredTradingVenueOrNull } from './oms-stored-enums';
import { randomUUID } from 'crypto';

/**
 * Trade Operations Service — operational control plane for search, filtering,
 * retry/recovery requests, stale-order handling, exception queues, operator workflows.
 * Retry/recovery must re-enter existing execution boundaries. Do not directly alter final exchange execution state.
 */

/**
 * Narrows a query-string filter to one of the members the column can actually hold. A raw string used
 * to be handed to Prisma, which rejects it with a validation error instead of returning no rows, so a
 * typo in a filter looked like a broken endpoint.
 */
function matchEnum<T extends string>(allowed: readonly T[], value: string, label: string): T {
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined) throw new BadRequestException(`Unknown ${label}: ${value}`);
  return found;
}

/** The message of an unknown throwable without assuming it is an `Error`. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The state/identity a retry or recovery request needs, read from either row.
 *
 * Both operations used to declare `let intent`, typed `any`, and then read `intent.state ?? intent.status` plus
 * `intent.internalOrderId`, so the OMS row and the canonical `orders` row were interchangeable at the type
 * level but not in fact: only `orders` knows its own id, and only the intent has an OMS state.
 */
interface OperationalIntentView {
  state: string;
  symbol: string;
  venue: string | null;
  accountId: string;
  correlationId: string | null;
  /** The canonical `orders.id`, which only a canonical row can supply. */
  internalOrderId: string | null;
}

@Injectable()
export class TradeOperationsService {
  private readonly logger = new Logger(TradeOperationsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async searchOrders(params: {
    tenantId: string;
    accountId?: string;
    strategyId?: string;
    traderId?: string;
    followerId?: string;
    symbol?: string;
    venue?: string;
    state?: string;
    from?: Date;
    to?: Date;
    page?: number;
    limit?: number;
    search?: string;
  }) {
    const { tenantId, accountId, strategyId, traderId, followerId, symbol, venue, state, from, to, page = 1, limit = 20, search } = params;

    try {
      // Typed on its own so `mode: 'insensitive'` is checked against Prisma's QueryMode: a bare literal
      // inside the spread below widens to `string` and is rejected at the boundary.
      const symbolFilter: Prisma.StringFilter = { contains: search ?? '', mode: 'insensitive' };
      const where: Prisma.OmsOrderIntentWhereInput = {
        tenantId,
        ...(accountId ? { accountId } : {}),
        ...(strategyId ? { strategyId } : {}),
        ...(traderId ? { traderId } : {}),
        ...(followerId ? { followerId } : {}),
        ...(symbol ? { symbol } : {}),
        ...(venue ? { venue } : {}),
        ...(state
          ? { state: toStoredOrderIntentState(matchEnum(Object.values(OrderIntentState), state, 'order intent state')) }
          : {}),
        ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
        ...(search ? { OR: [{ symbol: symbolFilter }, { clientOrderId: { contains: search } }] } : {}),
      };
      const [items, total] = await Promise.all([
        this.prisma.omsOrderIntent.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
        this.prisma.omsOrderIntent.count({ where }),
      ]);
      return { items, total, page, limit };
    } catch {
      // Fallback to Order table
      const storedVenue = venue ? toStoredTradingVenueOrNull(venue) : undefined;
      const where: Prisma.OrderWhereInput = {
        tenantId,
        ...(accountId ? { accountId } : {}),
        ...(strategyId ? { strategyId } : {}),
        ...(symbol ? { symbol } : {}),
        // `orders.venue` is the TradingVenue enum; a venue the canonical table cannot hold matches no row,
        // rather than being widened to "no filter" and returning rows the caller did not ask for.
        ...(venue ? { venue: { in: storedVenue ? [storedVenue] : [] } } : {}),
        ...(state ? { status: matchEnum(Object.values(OrderStatusEnum), state, 'order status') } : {}),
        ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
      };
      const [items, total] = await Promise.all([
        this.prisma.order.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
        this.prisma.order.count({ where }),
      ]);
      return { items, total, page, limit };
    }
  }

  async searchFills(params: {
    tenantId: string;
    accountId?: string;
    symbol?: string;
    venue?: string;
    orderIntentId?: string;
    from?: Date;
    to?: Date;
    page?: number;
    limit?: number;
  }) {
    const { tenantId, accountId, symbol, venue, orderIntentId, from, to, page = 1, limit = 20 } = params;
    // `oms_fills` has no accountId and no `timestamp` column (only the microsecond strings, which do not
    // order against a Date), so the account filter has to go through the intent and the window has to use
    // `createdAt`. Both used to name columns that do not exist, which made any filtered fill search fail.
    const where: Prisma.OmsFillWhereInput = {
      tenantId,
      ...(accountId ? { orderIntent: { is: { accountId } } } : {}),
      ...(symbol ? { symbol } : {}),
      ...(venue ? { venue } : {}),
      ...(orderIntentId ? { orderIntentId } : {}),
      ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.omsFill.findMany({ where, orderBy: { timestampMicros: 'desc' }, skip: (page - 1) * limit, take: limit }),
      this.prisma.omsFill.count({ where }),
    ]);
    return { items, total, page, limit };
  }

  async searchTrades(params: {
    tenantId: string;
    accountId?: string;
    symbol?: string;
    strategyId?: string;
    state?: string;
    from?: Date;
    to?: Date;
    page?: number;
    limit?: number;
  }) {
    const { tenantId, accountId, symbol, strategyId, state, from, to, page = 1, limit = 20 } = params;
    const where: Prisma.OmsTradeWhereInput = {
      tenantId,
      ...(accountId ? { accountId } : {}),
      ...(symbol ? { symbol } : {}),
      ...(strategyId ? { strategyId } : {}),
      ...(state ? { state: toStoredTradeState(matchEnum(Object.values(TradeState), state, 'trade state')) } : {}),
      ...(from || to ? { openedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.omsTrade.findMany({ where, orderBy: { openedAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
      this.prisma.omsTrade.count({ where }),
    ]);
    return { items, total, page, limit };
  }

  async getStaleOrders(params: { tenantId: string; accountId?: string; thresholdMs?: number }) {
    const { tenantId, accountId, thresholdMs = 5 * 60 * 1000 } = params;
    const cutoff = new Date(Date.now() - thresholdMs);
    try {
      return await this.prisma.omsOrderIntent.findMany({
        where: { tenantId, ...(accountId ? { accountId } : {}), state: { in: [OrderIntentState.SUBMITTED, OrderIntentState.ACKNOWLEDGED, OrderIntentState.PARTIALLY_FILLED, OrderIntentState.CANCEL_REQUESTED] }, updatedAt: { lt: cutoff } },
        orderBy: { updatedAt: 'asc' },
        take: 100,
      });
    } catch {
      return await this.prisma.order.findMany({
        where: { tenantId, ...(accountId ? { accountId } : {}), status: { in: [OrderStatusEnum.SUBMITTED, OrderStatusEnum.ACKNOWLEDGED, OrderStatusEnum.PARTIALLY_FILLED, OrderStatusEnum.CANCEL_REQUESTED] }, updatedAt: { lt: cutoff } },
        orderBy: { updatedAt: 'asc' },
        take: 100,
      });
    }
  }

  async getReconciliationQueue(params: { tenantId: string; accountId?: string }) {
    const { tenantId, accountId } = params;
    return await this.prisma.omsReconciliation.findMany({
      // OmsReconciliation has no accountId column: filter through the (optional) order intent.
      where: { tenantId, ...(accountId ? { orderIntent: { is: { accountId } } } : {}), resolved: false },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async getRejectedOrders(params: { tenantId: string; accountId?: string }) {
    const { tenantId, accountId } = params;
    return await this.prisma.omsRejection.findMany({
      where: { tenantId, ...(accountId ? { accountId } : {}), isRetriable: false },
      orderBy: { timestamp: 'desc' },
      take: 100,
    });
  }

  async acknowledgeException(params: { tenantId: string; operationalId: string; userId: string; note: string }) {
    const { tenantId, operationalId, userId, note } = params;
    try {
      const record = await this.prisma.omsOperational.findFirst({ where: { id: operationalId, tenantId } });
      if (!record) throw new BadRequestException(`Operational record ${operationalId} not found`);
      const updated = await this.prisma.omsOperational.update({
        where: { id: operationalId },
        data: { state: 'ACKNOWLEDGED', acknowledgedBy: userId, acknowledgedAt: new Date(), operatorNotes: { push: note } },
      });
      this.logger.log(`Operational ${operationalId} acknowledged by ${userId} tenant ${tenantId}`);
      return updated;
    } catch (e) {
      if (errorMessage(e).includes('not found')) throw e;
      // Fallback: create operational record as acknowledged
      return { id: operationalId, state: 'ACKNOWLEDGED', acknowledgedBy: userId, note };
    }
  }

  private async loadOperationalIntent(tenantId: string, intentId: string): Promise<OperationalIntentView | null> {
    let intentRow: OmsOrderIntent | null = null;
    try {
      intentRow = await this.prisma.omsOrderIntent.findFirst({ where: { id: intentId, tenantId } });
    } catch (error) {
      // Degraded read: the canonical order is tried next. Logged so a transient failure is not silently
      // presented as "this intent does not exist".
      this.logger.warn(
        `OMS intent read failed tenant ${tenantId} intent ${intentId}; falling back to the canonical order: ${errorMessage(error)}`,
      );
      intentRow = null;
    }
    if (intentRow) {
      return {
        state: intentRow.state,
        symbol: intentRow.symbol,
        venue: intentRow.venue ?? null,
        accountId: intentRow.accountId,
        correlationId: intentRow.correlationId ?? null,
        // An intent row carries no canonical order id, and inventing one from the intent id would point
        // the operational record at a different table.
        internalOrderId: null,
      };
    }

    let orderRow: Order | null = null;
    try {
      orderRow = await this.prisma.order.findFirst({ where: { id: intentId, tenantId } });
    } catch (error) {
      // Both sources failed: the caller is told the intent is unknown, and this is the only evidence
      // that the answer came from an unavailable database rather than from absent rows.
      this.logger.warn(
        `canonical order read failed tenant ${tenantId} id ${intentId}: ${errorMessage(error)}`,
      );
      orderRow = null;
    }
    if (!orderRow) return null;
    return {
      state: orderRow.status,
      symbol: orderRow.symbol,
      venue: String(orderRow.venue),
      accountId: orderRow.accountId,
      correlationId: null,
      internalOrderId: orderRow.id,
    };
  }

  async requestRetry(params: { tenantId: string; intentId: string; userId: string; reason: string }) {
    const { tenantId, intentId, userId, reason } = params;

    const intent = await this.loadOperationalIntent(tenantId, intentId);
    if (!intent) throw new BadRequestException(`Intent ${intentId} not found`);

    const currentState = intent.state;
    if (!['REJECTED', 'FAILED', 'RECONCILIATION_REQUIRED'].includes(currentState)) {
      throw new BadRequestException(`Retry only allowed for REJECTED/FAILED/RECONCILIATION_REQUIRED, current ${currentState}`);
    }

    // Retry must re-enter existing execution boundaries — create new intent that references original
    // Do NOT directly alter final exchange execution state
    const operational = {
      id: randomUUID(),
      tenantId,
      type: 'RETRY_REQUESTED' as OmsOperationalType,
      state: 'PENDING' as OmsOperationalState,
      orderIntentId: intentId,
      internalOrderId: intent.internalOrderId,
      symbol: intent.symbol,
      venue: intent.venue ?? null,
      accountId: intent.accountId,
      summary: `Retry requested for intent ${intentId} reason ${reason}`,
      retryCount: 0,
      operatorNotes: [reason],
      correlationId: intent.correlationId ?? null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    try {
      await this.prisma.omsOperational.create({ data: { ...operational, requestedBy: userId, reason } });
    } catch (caughtErrorB1) { failClosedMoneyOperation(caughtErrorB1, { code: 'OMS_TRADE_OPERATIONS_OPERATION_1_FAILED', tenantId: tenantId, entityId: intentId }); }

    this.logger.log(`Retry requested intent ${intentId} tenant ${tenantId} by ${userId} reason ${reason}`);
    return operational;
  }

  async requestRecovery(params: { tenantId: string; intentId: string; userId: string; reason: string; recoveryType: string }) {
    const { tenantId, intentId, userId, reason, recoveryType } = params;

    const intent = await this.loadOperationalIntent(tenantId, intentId);
    if (!intent) throw new BadRequestException(`Intent ${intentId} not found`);

    // Recovery cannot bypass execution engine/live gate — it must re-enter boundaries
    // We only allow recovery for RECONCILIATION_REQUIRED or stale orders
    const currentState = intent.state;
    if (!['RECONCILIATION_REQUIRED', 'SUBMITTED', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'CANCEL_REQUESTED', 'FAILED'].includes(currentState)) {
      throw new BadRequestException(`Recovery not allowed for state ${currentState}`);
    }

    const operational = {
      id: randomUUID(),
      tenantId,
      type: 'RECOVERY_REQUESTED' as OmsOperationalType,
      state: 'PENDING' as OmsOperationalState,
      orderIntentId: intentId,
      internalOrderId: intent.internalOrderId,
      symbol: intent.symbol,
      venue: intent.venue ?? null,
      accountId: intent.accountId,
      summary: `Recovery ${recoveryType} requested for intent ${intentId} reason ${reason}`,
      retryCount: 0,
      operatorNotes: [reason],
      correlationId: intent.correlationId ?? null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    try {
      await this.prisma.omsOperational.create({ data: { ...operational, requestedBy: userId, reason, recoveryType } });
    } catch (caughtErrorB1) { failClosedMoneyOperation(caughtErrorB1, { code: 'OMS_TRADE_OPERATIONS_OPERATION_2_FAILED', tenantId: tenantId, entityId: intentId }); }

    // Audit recovery request
    try {
      await this.prisma.auditLog.create({
        data: {
          tenantId,
          actorId: userId,
          actorType: 'USER',
          action: 'OMS_RECOVERY_REQUESTED',
          resourceType: 'OMS_ORDER',
          resourceId: intentId,
          description: `Recovery ${recoveryType} requested for intent ${intentId} reason ${reason}`.slice(0, 500),
          metadata: jsonInput({ recoveryType, reason }),
        },
      });
    } catch (caughtErrorB1) { failClosedMoneyOperation(caughtErrorB1, { code: 'OMS_TRADE_OPERATIONS_OPERATION_3_FAILED', tenantId: tenantId, entityId: intentId }); }

    this.logger.log(`Recovery requested intent ${intentId} type ${recoveryType} tenant ${tenantId} by ${userId}`);
    return operational;
  }

  async addOperatorNote(params: { tenantId: string; operationalId: string; userId: string; note: string }) {
    const { tenantId, operationalId, userId, note } = params;
    try {
      // Scoped by tenant: keyed by id alone, a note written for one tenant would land on another's row.
      const record = await this.prisma.omsOperational.findFirst({ where: { id: operationalId, tenantId } });
      if (!record) return { id: operationalId, note: `${userId}: ${note}` };
      const updated = await this.prisma.omsOperational.update({
        where: { id: operationalId },
        data: { operatorNotes: { push: `${userId}: ${note}` }, updatedAt: new Date() },
      });
      return updated;
    } catch {
      return { id: operationalId, note: `${userId}: ${note}` };
    }
  }
}
