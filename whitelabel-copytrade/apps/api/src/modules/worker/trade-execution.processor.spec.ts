// # Verifies the trade-execution processor carries a job's venue to the engine client and fails a venue refusal once, without retrying
import { UnrecoverableError, type Job } from 'bullmq';
import type { PinoLogger } from 'nestjs-pino';
import { JOB_NAMES } from '@wlct/config';
import { AppConfigService } from '../../config/app-config.service';
import { TracingService } from '../../infrastructure/tracing/tracing.service';
import { SloSamplesService } from '../observability/slo-samples';
import { EngineCallError, EngineInternalClient } from './engine-internal.client';
import { TradeExecutionProcessor } from './trade-execution.processor';
import { WorkerCoordinationService } from './worker-coordination.service';

const RECEIPT = { outcome: 'ok' as const, code: 'HTTP_200', detail: { outcome: 'ACCEPTED' } };

const refusal = (kind: 'terminal' | 'retryable', code: string) =>
  new EngineCallError({ kind, status: kind === 'terminal' ? null : 503, code, message: 'refused' });

describe('TradeExecutionProcessor venue handling', () => {
  const engine = {
    cancelOrder: jest.fn(),
    submitOrder: jest.fn(),
    executeAccountCommand: jest.fn(),
  };
  const logger = { info: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  let processor: TradeExecutionProcessor;

  beforeEach(() => {
    jest.resetAllMocks();
    engine.cancelOrder.mockResolvedValue(RECEIPT);
    engine.executeAccountCommand.mockResolvedValue(RECEIPT);
    processor = new TradeExecutionProcessor(
      { workerId: 'worker-1', workerPartitionCount: 1, workerMaxDefers: 3, workerDeferDelayMs: 10 } as unknown as AppConfigService,
      { partitionForAccount: () => 0, holds: () => true, noteDeferral: jest.fn() } as unknown as WorkerCoordinationService,
      engine as unknown as EngineInternalClient,
      { withJobContext: (_queue: string, _id: string, _name: string, run: () => unknown) => run() } as unknown as TracingService,
      { recordCounters: jest.fn().mockResolvedValue(undefined) } as unknown as SloSamplesService,
      logger as unknown as PinoLogger,
    );
  });

  const cancelJob = (extra: Record<string, unknown> = {}): Job =>
    ({
      id: 'job-1',
      name: JOB_NAMES.CANCEL_ORDER,
      attemptsMade: 0,
      progress: 0,
      data: {
        tenantId: 'tenant-a',
        accountId: 'acct-1',
        orderId: 'order-1',
        clientOrderId: 'client-order-1',
        symbol: 'BTCUSDT',
        ...extra,
      },
    }) as unknown as Job;

  const accountJob = (extra: Record<string, unknown> = {}): Job =>
    ({
      id: 'job-2',
      name: JOB_NAMES.VERIFY_EXCHANGE_CREDENTIALS,
      attemptsMade: 0,
      progress: 0,
      data: { tenantId: 'tenant-a', accountId: 'acct-1', ...extra },
    }) as unknown as Job;

  describe('carrying the venue', () => {
    it('hands a cancel job its venue', async () => {
      await processor.process(cancelJob({ venue: 'bybit' }));
      expect(engine.cancelOrder).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'order-1', venue: 'bybit' }), 'job-1:0');
    });

    it('hands an account command its venue', async () => {
      await processor.process(accountJob({ venue: 'OKX' }));
      expect(engine.executeAccountCommand).toHaveBeenCalledWith(
        JOB_NAMES.VERIFY_EXCHANGE_CREDENTIALS,
        expect.objectContaining({ accountId: 'acct-1', venue: 'OKX' }),
        'job-2:0',
      );
    });

    it('hands the engine no venue at all for a job that names none: absent means the default venue, it is never invented', async () => {
      await processor.process(cancelJob());
      expect(engine.cancelOrder.mock.calls[0][0]).not.toHaveProperty('venue');
    });

    it('treats a null venue as none', async () => {
      await processor.process(cancelJob({ venue: null }));
      expect(engine.cancelOrder.mock.calls[0][0]).not.toHaveProperty('venue');
    });
  });

  describe('a venue no engine serves', () => {
    it('fails the job once: an UnrecoverableError that names the code, so BullMQ does not retry', async () => {
      engine.cancelOrder.mockRejectedValue(refusal('terminal', 'ENGINE_NOT_CONFIGURED_FOR_VENUE'));
      const outcome = processor.process(cancelJob({ venue: 'okx' }));
      await expect(outcome).rejects.toBeInstanceOf(UnrecoverableError);
      await expect(outcome).rejects.toThrow('ENGINE_NOT_CONFIGURED_FOR_VENUE');
      expect(engine.cancelOrder).toHaveBeenCalledTimes(1);
    });

    it('logs the refusal as a terminal failure with the code', async () => {
      engine.executeAccountCommand.mockRejectedValue(refusal('terminal', 'ENGINE_NOT_CONFIGURED_FOR_VENUE'));
      await expect(processor.process(accountJob({ venue: 'bybit' }))).rejects.toBeInstanceOf(UnrecoverableError);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'worker.trade_execution.terminal_failure', code: 'ENGINE_NOT_CONFIGURED_FOR_VENUE' }),
        expect.any(String),
      );
    });

    it('still retries an engine that is merely unreachable: only the terminal refusal is final', async () => {
      const unreachable = refusal('retryable', 'ENGINE_UNREACHABLE');
      engine.cancelOrder.mockRejectedValue(unreachable);
      const outcome = processor.process(cancelJob({ venue: 'bybit' }));
      await expect(outcome).rejects.toBe(unreachable);
      await expect(outcome).rejects.not.toBeInstanceOf(UnrecoverableError);
    });
  });

  describe('a malformed venue', () => {
    it.each([[123], [''], ['x'.repeat(33)], [{ name: 'bybit' }], [['bybit']], [true]])(
      'fails the job before any engine call when the venue is %p, because dropping it would mean the default engine',
      async (venue) => {
        const outcome = processor.process(cancelJob({ venue }));
        await expect(outcome).rejects.toBeInstanceOf(UnrecoverableError);
        await expect(outcome).rejects.toThrow('venue must be a 1..32 character string');
        expect(engine.cancelOrder).not.toHaveBeenCalled();
      },
    );

    it('leaves a venue the engines do not serve to the client, which refuses it as ENGINE_NOT_CONFIGURED_FOR_VENUE', async () => {
      await processor.process(cancelJob({ venue: 'kraken' }));
      expect(engine.cancelOrder).toHaveBeenCalledWith(expect.objectContaining({ venue: 'kraken' }), 'job-1:0');
    });
  });
});
