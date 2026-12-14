import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { OrderLifecycleService } from './order-lifecycle.service';
import { OrderIntentState, isTerminalState } from './oms.types';
import { ExecutionOrdersService } from '../execution/execution-orders.service';
import { RiskDecisionService } from '../risk-management/risk-decision.service';
import { SecurityRiskLevel } from '@prisma/client';
import type { OmsOrderIntent, Order } from '@prisma/client';

/**
 * The identity a cancellation reads, taken from whichever row exists.
 *
 * `let intent`, typed `any`, made `intent.state ?? intent.status` work across both tables, but it also hid the fact
 * that the *canonical* row has no `state`: on that branch `confirmCancelled` compared `undefined`, so a
 * FILLED order could be confirmed cancelled.
 */
interface CancellableIntent {
  id: string;
  state: string;
  clientOrderId: string;
}

/** The message of an unknown throwable without assuming it is an `Error`. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cancellableIntentOfIntent(row: OmsOrderIntent): CancellableIntent {
  return { id: row.id, state: row.state, clientOrderId: row.clientOrderId };
}

function cancellableIntentOfOrder(row: Order): CancellableIntent {
  return { id: row.id, state: row.status, clientOrderId: row.clientOrderId };
}

/**
 * Order Cancel Service — coordinates cancellation through existing execution infrastructure
 * and validates cancellability against current order state.
 * Never marks CANCELLED before authoritative confirmation unless provider semantics says request itself is terminal.
 */

@Injectable()
export class OrderCancelService {
  private readonly logger = new Logger(OrderCancelService.name);

  private static readonly CANCELLABLE_STATES = new Set<string>([
    OrderIntentState.SUBMITTED,
    OrderIntentState.ACKNOWLEDGED,
    OrderIntentState.PARTIALLY_FILLED,
    OrderIntentState.CREATED,
    OrderIntentState.VALIDATING,
    OrderIntentState.APPROVED,
  ]);

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycleService: OrderLifecycleService,
    private readonly executionOrdersService: ExecutionOrdersService,
    private readonly riskDecisionService: RiskDecisionService,
  ) {}

  async requestCancel(params: {
    tenantId: string;
    intentId: string;
    userId?: string | null;
    reason: string;
    correlationId?: string | null;
  }) {
    const { tenantId, intentId, userId, reason, correlationId } = params;

    const intent = await this.loadCancellableIntent(tenantId, intentId);
    if (!intent) throw new BadRequestException(`Intent ${intentId} not found`);

    const currentState = intent.state;
    if (isTerminalState(currentState)) {
      throw new BadRequestException(`Cannot cancel terminal order ${intentId} state ${currentState}`);
    }
    if (currentState === OrderIntentState.CANCEL_REQUESTED) {
      this.logger.log(`Cancel already requested for ${intentId}, idempotent`);
      return intent;
    }
    if (!OrderCancelService.CANCELLABLE_STATES.has(currentState)) {
      throw new BadRequestException(`Order ${intentId} not cancellable in state ${currentState}`);
    }
    if (currentState === OrderIntentState.FILLED) {
      throw new BadRequestException(`Cannot cancel already FILLED order ${intentId}`);
    }

    // Risk/compliance/security checks if policy requires — for cancel, usually allowed as risk-reducing
    // But check if account is blocked for security
    const threat = await this.prisma.securityThreatSignal.findFirst({
      where: { tenantId, resolved: false, riskLevel: { in: [SecurityRiskLevel.HIGH, SecurityRiskLevel.CRITICAL] } },
      orderBy: { createdAt: 'desc' },
    });
    if (threat && threat.decision === 'DENY') {
      // Even cancel should be allowed? For safety, allow cancel as risk-reducing unless policy explicitly blocks
      this.logger.warn(`Security threat exists but allowing cancel as risk-reducing for ${intentId}`);
    }

    // Transition to CANCEL_REQUESTED
    await this.lifecycleService.transition({
      tenantId,
      intentId,
      toState: OrderIntentState.CANCEL_REQUESTED,
      source: 'OMS_CANCEL',
      reason: `Cancel requested: ${reason}`,
      correlationId,
      actorId: userId ?? null,
      actorType: userId ? 'USER' : 'SYSTEM',
    });

    // Call existing execution cancel boundary — ExecutionOrdersService.requestCancel
    try {
      const canonicalOrder = await this.prisma.order.findFirst({ where: { tenantId, clientOrderId: intent.clientOrderId } });
      const orderIdToCancel = canonicalOrder?.id ?? intent.id;

      const result = await this.executionOrdersService.requestCancel(
        tenantId,
        orderIdToCancel,
        { userId: userId ?? 'system', requestId: correlationId ?? null },
        reason,
      );

      this.logger.log(`Cancel command accepted for intent ${intentId} order ${orderIdToCancel} via ExecutionOrdersService`);
      return { intentId, orderId: orderIdToCancel, state: OrderIntentState.CANCEL_REQUESTED, order: result };
    } catch (e) {
      this.logger.warn(`Cancel command failed for ${intentId}: ${(e as Error).message}`);
      throw new BadRequestException(`Cancel request failed: ${(e as Error).message}`);
    }
  }

  async confirmCancelled(params: {
    tenantId: string;
    intentId: string;
    exchangeOrderId?: string | null;
    reason?: string | null;
    timestampMicros?: string | null;
    correlationId?: string | null;
  }) {
    const { tenantId, intentId, exchangeOrderId, reason, timestampMicros, correlationId } = params;

    const intent = await this.loadCancellableIntent(tenantId, intentId);
    if (!intent) throw new BadRequestException(`Intent ${intentId} not found`);

    const currentState = intent.state;
    if (currentState === OrderIntentState.CANCELLED) return intent;
    if (currentState === OrderIntentState.FILLED) throw new BadRequestException(`Cannot confirm CANCELLED for already FILLED order ${intentId}`);

    await this.lifecycleService.transition({
      tenantId,
      intentId,
      toState: OrderIntentState.CANCELLED,
      source: 'EXECUTION_ENGINE',
      reason: reason ?? `Cancelled confirmed by provider exchangeOrderId ${exchangeOrderId ?? 'unknown'}`,
      correlationId,
      timestampMicros,
    });

    this.logger.log(`Intent ${intentId} confirmed CANCELLED tenant ${tenantId}`);
    return intent;
  }

  /**
   * Reads the row being cancelled from the OMS intent, or from the canonical order when the intent table
   * is not deployed. Both branches are returned in the same shape, so `confirmCancelled` compares a real
   * state instead of `undefined`.
   */
  private async loadCancellableIntent(tenantId: string, intentId: string): Promise<CancellableIntent | null> {
    try {
      const intentRow = await this.prisma.omsOrderIntent.findFirst({ where: { id: intentId, tenantId } });
      if (intentRow) return cancellableIntentOfIntent(intentRow);
    } catch (error) {
      // The intent table is unavailable: the canonical order is the only remaining record. A catch that
      // only fell through made a transient database failure indistinguishable from a missing row in the
      // cancel path, so the degradation is logged before the fallback is tried.
      this.logger.warn(
        `OMS intent read failed tenant ${tenantId} intent ${intentId}; falling back to the canonical order: ${describeError(error)}`,
      );
    }
    const orderRow = await this.prisma.order.findFirst({ where: { id: intentId, tenantId } });
    return orderRow ? cancellableIntentOfOrder(orderRow) : null;
  }
}
