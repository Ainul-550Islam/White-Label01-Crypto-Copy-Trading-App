// # Verifies the engine client sends each command to the engine that serves its venue, names the exchange in the body, and never falls back for a venue nobody serves
import { JOB_NAMES } from '@wlct/config';
import { AppConfigService } from '../../config/app-config.service';
import { EngineCallError, EngineInternalClient } from './engine-internal.client';
import { EngineVenueConfigError } from './engine-venue-router';
import type { AccountCommandPayload, CancelOrderPayload, SubmitOrderPayload } from './worker.types';

const DEFAULT_URL = 'http://execution-engine:8093';
const BYBIT_URL = 'http://execution-engine-bybit:8093';
const OKX_URL = 'http://execution-engine-okx:8093';
const TOKEN = 'x'.repeat(40);

const clientFor = (urls?: Record<string, string> | string): EngineInternalClient =>
  new EngineInternalClient({
    executionEngineUrl: DEFAULT_URL,
    executionEngineUrls: typeof urls === 'string' ? urls : urls === undefined ? undefined : JSON.stringify(urls),
    executionEngineToken: TOKEN,
  } as unknown as AppConfigService);

const account = (venue?: string): AccountCommandPayload => ({
  tenantId: 'tenant-a',
  accountId: 'acct-1',
  ...(venue === undefined ? {} : { venue }),
});

const cancel = (venue?: string): CancelOrderPayload => ({
  ...account(venue),
  orderId: 'order-1',
  clientOrderId: 'client-order-1',
  symbol: 'BTCUSDT',
});

/** The client forwards these fields as they are; the engine validates them, so a minimal object stands in for the rest. */
const submit = (venue?: string): SubmitOrderPayload =>
  ({
    ...cancel(venue),
    side: 'BUY',
    orderType: 'MARKET',
    quantity: '0.01',
    price: null,
    timeInForce: 'GTC',
    reduceOnly: false,
    strategyId: null,
    riskDecisionId: 'risk-1',
    environment: 'PAPER',
    specification: {},
    exposure: {},
    metadata: {},
    omsIntentId: 'intent-1',
  }) as unknown as SubmitOrderPayload;

describe('EngineInternalClient venue routing', () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify({ outcome: 'ACCEPTED' }), { status: 200 }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const sent = () => {
    const [url, init] = fetchMock.mock.calls[0] as [string, { body: string; headers: Record<string, string> }];
    return { url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> };
  };

  describe('the default stack (no EXECUTION_ENGINE_URLS)', () => {
    it('sends a job that names no venue to EXECUTION_ENGINE_URL and names binance', async () => {
      await clientFor().submitOrder(submit(), 'corr-1');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sent().url).toBe(`${DEFAULT_URL}/internal/v1/orders/submit`);
      expect(sent().body.exchange).toBe('binance');
    });

    it('treats an explicit binance the same way', async () => {
      await clientFor().cancelOrder(cancel('BINANCE'), 'corr-1');
      expect(sent().url).toBe(`${DEFAULT_URL}/internal/v1/orders/cancel`);
      expect(sent().body.exchange).toBe('binance');
    });

    it.each([['bybit'], ['okx']])('refuses a %s job instead of sending it to the Binance engine', async (venue) => {
      await expect(clientFor().submitOrder(submit(venue), 'corr-1')).rejects.toMatchObject({
        name: 'EngineCallError',
        kind: 'terminal',
        code: 'ENGINE_NOT_CONFIGURED_FOR_VENUE',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('with a per-venue map', () => {
    const urls = { bybit: BYBIT_URL, okx: OKX_URL };

    it('routes a submit to the engine of its venue and names the exchange', async () => {
      await clientFor(urls).submitOrder(submit('BYBIT'), 'corr-1');
      expect(sent().url).toBe(`${BYBIT_URL}/internal/v1/orders/submit`);
      expect(sent().body).toMatchObject({ exchange: 'bybit', tenantId: 'tenant-a', orderId: 'order-1' });
      expect(sent().headers['x-tenant-id']).toBe('tenant-a');
      expect(sent().headers['x-internal-token']).toBe(TOKEN);
    });

    it('routes a cancel the same way', async () => {
      await clientFor(urls).cancelOrder(cancel('okx'), 'corr-1');
      expect(sent().url).toBe(`${OKX_URL}/internal/v1/orders/cancel`);
      expect(sent().body.exchange).toBe('okx');
    });

    it('routes an account command the same way', async () => {
      await clientFor(urls).executeAccountCommand(JOB_NAMES.VERIFY_EXCHANGE_CREDENTIALS, account('bybit'), 'corr-1');
      expect(sent().url).toBe(`${BYBIT_URL}/internal/v1/accounts/verify-credentials`);
      expect(sent().body).toMatchObject({ exchange: 'bybit', accountId: 'acct-1' });
    });

    it('keeps the default venue on the default engine', async () => {
      await clientFor(urls).submitOrder(submit(), 'corr-1');
      expect(sent().url).toBe(`${DEFAULT_URL}/internal/v1/orders/submit`);
      expect(sent().body.exchange).toBe('binance');
    });

    it('sends every command to exactly one engine', async () => {
      await clientFor(urls).submitOrder(submit('okx'), 'corr-1');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('a venue no engine serves', () => {
    it('is a terminal refusal for every command, and nothing is sent', async () => {
      const client = clientFor({ bybit: BYBIT_URL });
      const refusals = await Promise.allSettled([
        client.submitOrder(submit('okx'), 'corr-1'),
        client.cancelOrder(cancel('okx'), 'corr-1'),
        client.executeAccountCommand(JOB_NAMES.VERIFY_EXCHANGE_CREDENTIALS, account('okx'), 'corr-1'),
      ]);
      for (const refusal of refusals) {
        expect(refusal.status).toBe('rejected');
        const error = (refusal as PromiseRejectedResult).reason as EngineCallError;
        expect(error).toBeInstanceOf(EngineCallError);
        expect(error.isTerminal).toBe(true);
        expect(error.status).toBeNull();
        expect(error.code).toBe('ENGINE_NOT_CONFIGURED_FOR_VENUE');
        expect(error.message).toContain('"okx"');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([['kraken'], ['coinbase'], ['ftx']])('is terminal for %s, which no engine can ever serve', async (venue) => {
      await expect(clientFor({ bybit: BYBIT_URL }).submitOrder(submit(venue), 'corr-1')).rejects.toMatchObject({
        code: 'ENGINE_NOT_CONFIGURED_FOR_VENUE',
        kind: 'terminal',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('a malformed EXECUTION_ENGINE_URLS', () => {
    it.each([['not json'], ['{"kraken":"http://k:1"}'], ['{"bybit":"ftp://b:1"}'], [`{"bybit":"${DEFAULT_URL}"}`]])(
      'stops the client from being constructed: %s',
      (raw) => {
        expect(() => clientFor(raw)).toThrow(EngineVenueConfigError);
      },
    );
  });
});
