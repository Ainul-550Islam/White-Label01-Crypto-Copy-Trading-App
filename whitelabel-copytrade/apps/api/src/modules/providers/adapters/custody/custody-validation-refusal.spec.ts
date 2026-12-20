// # Verifies the custody adapter refuses non-exact money, treats an absent fee as null, and says which network and asset it refused
/**
 * A custody provider response is money. A decimal that is not an exact decimal string ('1e-3', a JSON number, '1,5')
 * is a hard refusal, never a coercion; a fee the provider did not send is `null`, never `0`; and every refusal carries
 * the network and asset so an operator can find the transfer without the body that was refused.
 */

import { ProviderErrorCode, RetryClassification } from '../../provider.types';
import { ProviderPolicyService } from '../../provider-policy.service';
import { ProviderRequestService } from '../../provider-request.service';
import { ProviderObservationService } from '../../provider-observation.service';
import { CustodyProductionAdapter, CustodyTransactionInput } from './custody.adapter';

const NON_EXACT_AMOUNTS: Array<[string, unknown]> = [
  ['an exponent', '1e-3'],
  ['a negative', '-1'],
  ['a comma', '1,5'],
  ['a leading space', ' 1'],
  ['an empty string', ''],
  ['NaN', 'NaN'],
  ['a JSON number', 1.5],
];

describe('Custody adapter money validation', () => {
  const saved = { key: process.env['CUSTODY_PROVIDER_API_KEY'], url: process.env['CUSTODY_PROVIDER_BASE_URL'] };
  let requestService: ProviderRequestService;
  let adapter: CustodyProductionAdapter;

  beforeEach(() => {
    process.env['CUSTODY_PROVIDER_API_KEY'] = 'test-key';
    process.env['CUSTODY_PROVIDER_BASE_URL'] = 'https://custody.example.test';
    const policyService = new ProviderPolicyService();
    requestService = new ProviderRequestService(policyService);
    adapter = new CustodyProductionAdapter(policyService, requestService, new ProviderObservationService());
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const [name, value] of [
      ['CUSTODY_PROVIDER_API_KEY', saved.key],
      ['CUSTODY_PROVIDER_BASE_URL', saved.url],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const read = (data: Record<string, unknown>) => {
    jest.spyOn(requestService, 'requestWithRetry').mockResolvedValue({ data } as never);
    return adapter.getTransaction({ transactionHash: '0xabc', networkId: 'ethereum', assetId: 'eth', correlationId: 'corr-1' });
  };

  const submit = (overrides: Partial<CustodyTransactionInput>, data: Record<string, unknown> = { id: 'tx_1', status: 'PENDING' }) => {
    const request = jest.spyOn(requestService, 'request').mockResolvedValue({ data } as never);
    const result = adapter.submitTransaction({
      assetId: 'eth',
      assetSymbol: 'ETH',
      networkId: 'ethereum',
      fromAddress: '0xfrom',
      toAddress: '0xto',
      amount: '1.5',
      idempotencyKey: 'idem-1',
      correlationId: 'corr-1',
      tenantId: 'tenant-1',
      ...overrides,
    });
    return { request, result };
  };

  /** The refusal every money-validation failure must produce, for the field that failed. */
  const expectRefusal = (result: Awaited<ReturnType<typeof read>>, field: string) => {
    expect(result.success).toBe(false);
    expect(result.error).toEqual({
      code: ProviderErrorCode.VALIDATION_ERROR,
      message: `Custody provider returned a non-exact ${field} decimal string`,
      provider: result.provider,
      domain: result.domain,
      isRetryable: false,
      retryClassification: RetryClassification.NO_RETRY,
      correlationId: 'corr-1',
      safeEvidence: { networkId: 'ethereum', assetId: 'eth' },
    });
  };

  describe('reading a transaction', () => {
    it('accepts an exact amount and reads an absent fee as null, not zero', async () => {
      const result = await read({ amount: '1.5', hash: '0xabc', id: 'tx_1', status: 'CONFIRMED', confirmations: 6 });
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ amount: '1.5', fee: null });
    });

    it('reads the fee from actualFee when fee is not sent', async () => {
      const result = await read({ amount: '1.5', actualFee: '0.0021', hash: '0xabc', id: 'tx_1', status: 'CONFIRMED', confirmations: 6 });
      expect(result.data).toMatchObject({ fee: '0.0021' });
    });

    it.each(NON_EXACT_AMOUNTS)('refuses an amount that is %s', async (_label, amount) => {
      expectRefusal(await read({ amount, hash: '0xabc', id: 'tx_1', status: 'CONFIRMED' }), 'amount');
    });

    it.each([['an exponent', '1e-3'], ['a JSON number', 0.5]])('refuses a fee that is %s instead of dropping it', async (_label, fee) => {
      expectRefusal(await read({ amount: '1.5', fee, hash: '0xabc', id: 'tx_1', status: 'CONFIRMED' }), 'fee');
    });
  });

  describe('submitting a transaction', () => {
    it.each(NON_EXACT_AMOUNTS)('refuses a requested amount that is %s before any request leaves', async (_label, amount) => {
      const { request, result } = submit({ amount: amount as string });
      expectRefusal(await result, 'amount');
      expect(request).not.toHaveBeenCalled();
    });

    it('refuses a non-exact requested fee before any request leaves', async () => {
      const { request, result } = submit({ fee: '1e-3' });
      expectRefusal(await result, 'fee');
      expect(request).not.toHaveBeenCalled();
    });

    it.each([[undefined], [null]])('accepts a requested fee of %p and reports null', async (fee) => {
      const { request, result } = submit({ fee });
      expect((await result).data).toMatchObject({ amount: '1.5', fee: null });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('keeps the requested fee when the provider estimates none', async () => {
      const { result } = submit({ fee: '0.01' });
      expect((await result).data).toMatchObject({ fee: '0.01' });
    });

    it('uses the provider estimate when it is exact', async () => {
      const { result } = submit({ fee: '0.01' }, { id: 'tx_1', status: 'PENDING', estimatedFee: '0.02' });
      expect((await result).data).toMatchObject({ fee: '0.02' });
    });

    it('refuses a non-exact provider estimate and names the provider field', async () => {
      const { result } = submit({ fee: '0.01' }, { id: 'tx_1', status: 'PENDING', estimatedFee: '2e-2' });
      expectRefusal(await result, 'estimatedFee');
    });
  });
});
