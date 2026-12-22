import { LeaderFillSyncService } from './leader-fill-sync.service';

jest.mock('../../infrastructure/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('../../infrastructure/redis/redis.service', () => ({ RedisService: class {} }));
jest.mock('../exchanges/exchange-account.repository', () => ({ ExchangeAccountRepository: class {} }));
jest.mock('../exchanges/exchange-order-sync.service', () => ({ ExchangeOrderSyncService: class {} }));
jest.mock('./leader-event-source.service', () => ({ LeaderEventSourceService: class {} }));

function build(options: { symbols?: string[]; accounts?: string[]; locked?: boolean; failFor?: string } = {}) {
  const calls: string[] = [];
  const release = jest.fn().mockResolvedValue(undefined);
  const prisma = {
    copySubscription: { findMany: jest.fn().mockResolvedValue([{ tenantId: 't1', strategyId: 's1' }]) },
    tradingAccount: { findMany: jest.fn().mockResolvedValue((options.accounts ?? ['a1']).map((id) => ({ id }))) },
  };
  const redis = { acquireLock: jest.fn().mockResolvedValue(options.locked ? null : release) };
  const source = {
    listLeadingStrategies: jest.fn().mockResolvedValue([
      { id: 's1', userId: 'u1', supportedSymbols: options.symbols ?? ['BTC-USDT'], strategyConfig: {} },
    ]),
  };
  const accounts = { findById: jest.fn().mockResolvedValue({ venue: 'BINANCE', environment: 'TESTNET' }) };
  const step = (name: string) => async (input: { accountId: string; symbol?: string }) => {
    if (input.accountId === options.failFor) throw new Error('venue down');
    calls.push(`${name}:${input.accountId}:${input.symbol}`);
    return { state: 'COMPLETED' };
  };
  const sync = { syncOrders: step('orders'), syncFills: step('fills') };
  const service = new LeaderFillSyncService(prisma as never, redis as never, source as never, accounts as never, sync as never);
  return { service, calls, release, prisma };
}

describe('LeaderFillSyncService', () => {
  it('syncs orders before fills for each leader symbol and releases the lock', async () => {
    const { service, calls, release, prisma } = build({ symbols: ['BTC-USDT', 'ETH-USDT'] });
    await expect(service.sweep()).resolves.toEqual({ synced: 2, failed: 0 });
    expect(calls).toEqual(['orders:a1:BTC-USDT', 'fills:a1:BTC-USDT', 'orders:a1:ETH-USDT', 'fills:a1:ETH-USDT']);
    expect(release).toHaveBeenCalledTimes(2);
    expect(prisma.tradingAccount.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: 't1', userId: 'u1', status: 'ACTIVE' });
  });

  it('skips a Binance strategy without symbols', async () => {
    const { service, calls } = build({ symbols: [] });
    await expect(service.sweep()).resolves.toEqual({ synced: 0, failed: 0 });
    expect(calls).toEqual([]);
  });

  it('does nothing while another replica holds the lock', async () => {
    const { service, calls } = build({ locked: true });
    await service.sweep();
    expect(calls).toEqual([]);
  });

  it('keeps going when one account fails', async () => {
    const { service, calls } = build({ accounts: ['bad', 'a2'], failFor: 'bad' });
    await expect(service.sweep()).resolves.toEqual({ synced: 1, failed: 1 });
    expect(calls).toEqual(['orders:a2:BTC-USDT', 'fills:a2:BTC-USDT']);
  });
});
