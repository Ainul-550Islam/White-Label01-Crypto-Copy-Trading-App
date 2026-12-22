// # Responsibility: pulls lead traders' venue orders and fills so leader-event ingestion has something to copy.
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { ExchangeAccountRepository } from '../exchanges/exchange-account.repository';
import { ExchangeOrderSyncService } from '../exchanges/exchange-order-sync.service';
import { LeaderEventSourceService } from './leader-event-source.service';

/** Must stay well under COPY_LEADER_EVENT_MAX_AGE_MS (30s), or fills expire before they are seen. */
const DEFAULT_INTERVAL_MS = 10_000;
const LOCK_TTL_MS = 30_000;

interface Target {
  tenantId: string;
  accountId: string;
  symbol?: string;
}

@Injectable()
export class LeaderFillSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LeaderFillSyncService.name);
  private readonly warned = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  readonly intervalMs = Number(process.env.COPY_LEADER_FILL_SYNC_INTERVAL_MS) || DEFAULT_INTERVAL_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly source: LeaderEventSourceService,
    private readonly accounts: ExchangeAccountRepository,
    private readonly orderSync: ExchangeOrderSyncService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || (process.env.COPY_LEADER_FILL_SYNC_ENABLED ?? '').toLowerCase() === 'false') {
      this.logger.log('Leader fill sync disabled');
      return;
    }
    this.timer = setInterval(() => {
      void this.sweep().catch((error: Error) => this.logger.warn(`Leader fill sync failed: ${error.message}`));
    }, this.intervalMs);
    this.timer.unref?.();
    this.logger.log(`Leader fill sync every ${this.intervalMs}ms`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over the accounts of every strategy that has an ACTIVE follower. */
  async sweep(): Promise<{ synced: number; failed: number }> {
    const total = { synced: 0, failed: 0 };
    if (this.running) return total; // never overlap passes in one process
    this.running = true;
    try {
      for (const target of await this.targets()) {
        const outcome = await this.syncTarget(target);
        if (outcome) total[outcome] += 1;
      }
    } finally {
      this.running = false;
    }
    return total;
  }

  private async targets(): Promise<Target[]> {
    const subscriptions = await this.prisma.copySubscription.findMany({
      where: { state: 'ACTIVE' },
      distinct: ['tenantId', 'strategyId'],
      select: { tenantId: true, strategyId: true },
    });
    const byTenant = new Map<string, string[]>();
    for (const { tenantId, strategyId } of subscriptions) {
      byTenant.set(tenantId, [...(byTenant.get(tenantId) ?? []), strategyId]);
    }

    const targets = new Map<string, Target>();
    for (const [tenantId, strategyIds] of byTenant) {
      for (const strategy of await this.source.listLeadingStrategies(tenantId, strategyIds)) {
        const pinned = strategy.strategyConfig?.leaderAccountId;
        const accounts = await this.prisma.tradingAccount.findMany({
          where: {
            tenantId,
            userId: strategy.userId,
            deletedAt: null,
            status: 'ACTIVE',
            ...(typeof pinned === 'string' ? { id: pinned } : {}),
          },
          select: { id: true },
        });
        const symbols = strategy.supportedSymbols?.length ? strategy.supportedSymbols : [undefined];
        for (const { id: accountId } of accounts) {
          for (const symbol of symbols) {
            targets.set(`${tenantId}|${accountId}|${symbol ?? '*'}`, { tenantId, accountId, symbol });
          }
        }
      }
    }
    return [...targets.values()];
  }

  private async syncTarget({ tenantId, accountId, symbol }: Target): Promise<'synced' | 'failed' | null> {
    const key = `${tenantId}:${accountId}:${symbol ?? '*'}`;
    let release: (() => Promise<void>) | null = null;
    try {
      const account = await this.accounts.findById(accountId, tenantId);
      if (!account) return null;
      // Binance refuses order and trade history without a symbol.
      if (!symbol && String(account.venue) === 'BINANCE') {
        if (!this.warned.has(key)) {
          this.warned.add(key);
          this.logger.warn(`Leader fill sync skipped account=${accountId}: a Binance strategy needs supportedSymbols`);
        }
        return null;
      }
      release = await this.redis.acquireLock(`leader-fill-sync:${key}`, LOCK_TTL_MS, randomUUID());
      if (!release) return null;
      const input = { tenantId, accountId, venue: account.venue, environment: account.environment, symbol };
      // Orders first: a fill is only stored when its order row already exists.
      await this.orderSync.syncOrders(input);
      const fills = await this.orderSync.syncFills(input);
      return String(fills.state) === 'FAILED' ? 'failed' : 'synced';
    } catch (error) {
      this.logger.warn(`Leader fill sync failed account=${accountId}: ${(error as Error).message}`);
      return 'failed';
    } finally {
      await release?.().catch((error: Error) => this.logger.warn(`Leader fill sync lock release failed: ${error.message}`));
    }
  }
}
