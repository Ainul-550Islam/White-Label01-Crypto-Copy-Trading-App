// # Verifies a submitted order's venue travels from the OMS job builder through the worker's parser to the engine client unchanged, and is never invented or dropped
import { JOB_NAMES } from '@wlct/config';
import { buildSubmitOrderJob, type SubmitOrderJobInput } from '../oms/order-submission.payload';
import { isSubmitOrderPayload, parseTradeExecutionPayload, TradeExecutionPayloadError } from './worker.types';

const input = (overrides: Partial<SubmitOrderJobInput> = {}): SubmitOrderJobInput => ({
  tenantId: 'tenant-a',
  accountId: 'acct-1',
  orderId: 'ord-1',
  clientOrderId: 'oms0123456789abcdef0123456789abcdef',
  symbol: 'BTC-USDT',
  side: 'BUY',
  orderType: 'MARKET',
  quantity: '0.5',
  price: null,
  timeInForce: 'GTC',
  reduceOnly: false,
  strategyId: null,
  riskDecisionId: 'risk-1',
  environment: 'PAPER',
  specification: {
    baseAsset: 'BTC',
    quoteAsset: 'USDT',
    marketType: 'SPOT',
    priceTick: '0.01',
    quantityStep: '0.00001',
    minQuantity: '0.00001',
    maxQuantity: null,
    minNotional: '10',
    isTradeable: true,
    pricePrecision: 2,
    quantityPrecision: 5,
  },
  exposure: { positionQuantity: '0', symbolExposureNotional: '0', accountExposureNotional: '0', complete: true },
  omsIntentId: 'intent-1',
  metadata: { source: 'OMS' },
  ...overrides,
});

describe('a submitted order carries its venue', () => {
  describe('the OMS job builder', () => {
    it('puts the stored venue on the job', () => {
      expect(buildSubmitOrderJob(input({ venue: 'BYBIT' })).venue).toBe('BYBIT');
    });

    it.each([[undefined], [null], ['']])('leaves the venue off the job when it is %p, so the default venue is never stated by accident', (venue) => {
      expect(buildSubmitOrderJob(input({ venue }))).not.toHaveProperty('venue');
    });
  });

  describe('the round trip through the worker parser', () => {
    const roundTrip = (venue: SubmitOrderJobInput['venue']) => {
      const parsed = parseTradeExecutionPayload(JOB_NAMES.SUBMIT_ORDER, buildSubmitOrderJob(input({ venue })));
      if (!isSubmitOrderPayload(parsed)) throw new Error('not a submit payload');
      return parsed;
    };

    it.each([['BINANCE'], ['BYBIT'], ['OKX'], ['KRAKEN']])('keeps %s exactly as the OMS stored it', (venue) => {
      expect(roundTrip(venue).venue).toBe(venue);
    });

    it('has no venue when the order named none', () => {
      expect(roundTrip(undefined)).not.toHaveProperty('venue');
    });

    it('keeps the venue beside every other field', () => {
      expect(roundTrip('OKX')).toMatchObject({ venue: 'OKX', orderId: 'ord-1', symbol: 'BTC-USDT', side: 'BUY' });
    });
  });

  describe('a malformed venue on a submit job', () => {
    it.each([[123], [''], ['x'.repeat(33)], [{ venue: 'bybit' }]])('is refused as a payload error, not dropped (%p)', (venue) => {
      const job = { ...buildSubmitOrderJob(input({ venue: 'BYBIT' })), venue };
      expect(() => parseTradeExecutionPayload(JOB_NAMES.SUBMIT_ORDER, job)).toThrow(TradeExecutionPayloadError);
    });
  });
});
