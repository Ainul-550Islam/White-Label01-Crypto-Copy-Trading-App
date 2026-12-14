// # Responsibility: proves that a replacement exchange key can never take over from a working one until the
// # venue has accepted it, and that every refusal leaves the previous key in place.
//
// # The service is deliberately single-shot now (`rotate`), with the venue, the credential store and the
// # step-up check injected as ports. The spec it replaces described `prepare`/`confirm`/`cancel` - a two-call
// # design with `credentialVersion` on the account row and a `BITGET` venue - none of which exists any more,
// # so it had stopped compiling and the rotation path had no test at all. Each case below states the invariant
// # the service documents in its own header, in the order the service performs them: identity first, then the
// # account, then the candidate, then the swap.

import { describe, expect, it, jest } from '@jest/globals';

import {
  ApiKeyRotationService,
  ROTATION_STEP_UP_ACTION,
  type RotationRequest,
} from './api-key-rotation.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const ACCOUNT = '44444444-4444-4444-8444-444444444444';

const CANDIDATE_KEY = 'candidate-public-key-KEY9';
const CANDIDATE_SECRET = 'candidate-private-secret';
const CANDIDATE_PASSPHRASE = 'candidate-passphrase';

function harness() {
  const stepUp = { hasFreshProof: jest.fn(async () => true) };
  const verifier = {
    verify: jest.fn(async () => ({
      ok: true,
      code: null as string | null,
      canTrade: true,
      canReadData: true,
      canWithdraw: false,
    })),
  };
  const store = {
    // Typed as nullable so a test can say "this account reads as absent" without a cast.
    read: jest.fn(async (): Promise<{ credentialVersion: number; apiKeyLastFour: string } | null> => ({
      credentialVersion: 7,
      apiKeyLastFour: 'OLD7',
    })),
    stage: jest.fn(async () => ({ stagedId: 'staged-1' })),
    promote: jest.fn(async () => ({ ok: true, credentialVersion: 8 })),
    discardStaged: jest.fn(async () => undefined),
    wipeOldMaterial: jest.fn(async () => 2),
  };
  const audit = { record: jest.fn(async () => undefined) };

  const service = new ApiKeyRotationService(
    stepUp as never,
    verifier as never,
    store as never,
    audit as never,
  );

  return { service, stepUp, verifier, store, audit };
}

function request(overrides: Partial<RotationRequest> = {}): RotationRequest {
  return {
    tenantId: TENANT,
    actorId: ACTOR,
    sessionId: SESSION,
    accountId: ACCOUNT,
    venue: 'BINANCE',
    environment: 'SANDBOX',
    candidate: {
      apiKey: CANDIDATE_KEY,
      apiSecret: CANDIDATE_SECRET,
      passphrase: CANDIDATE_PASSPHRASE,
    },
    requestId: 'request-1',
    ipHash: 'a'.repeat(64),
    ...overrides,
  };
}

describe('ApiKeyRotationService', () => {
  it('asks for a fresh proof before it reads the account at all', async () => {
    const { service, stepUp, store, verifier, audit } = harness();
    stepUp.hasFreshProof.mockResolvedValueOnce(false);

    const result = await service.rotate(request());

    expect(result).toMatchObject({
      status: 'REFUSED',
      code: 'STEP_UP_REQUIRED',
      previousKeyRetained: true,
      apiKeyLastFour: null,
    });
    // The point of the ordering: nothing about the account is disclosed to a caller who has not proved
    // who they are, and the venue is never probed with a candidate on their behalf.
    expect(store.read).not.toHaveBeenCalled();
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(stepUp.hasFreshProof).toHaveBeenCalledWith({
      tenantId: TENANT,
      userId: ACTOR,
      sessionId: SESSION,
      action: ROTATION_STEP_UP_ACTION,
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'CREDENTIAL_ROTATION_REFUSED', reasonCode: 'STEP_UP_REQUIRED' }),
    );
  });

  it('reads another organisation\'s account as absent rather than as forbidden', async () => {
    const { service, store, verifier } = harness();
    store.read.mockResolvedValueOnce(null);

    const result = await service.rotate(request({ tenantId: OTHER_TENANT }));

    expect(result).toMatchObject({ status: 'REFUSED', code: 'ACCOUNT_NOT_FOUND', previousKeyRetained: true });
    // The store is asked for the caller's tenant, so a foreign id and an unknown id are the same answer.
    expect(store.read).toHaveBeenCalledWith(OTHER_TENANT, ACCOUNT);
    expect(verifier.verify).not.toHaveBeenCalled();
  });

  it('keeps the old key when the venue cannot be reached to check the candidate', async () => {
    const { service, verifier, store } = harness();
    verifier.verify.mockRejectedValueOnce(new Error('venue timeout'));

    const result = await service.rotate(request());

    expect(result).toMatchObject({ status: 'REFUSED', code: 'CANDIDATE_UNVERIFIED', previousKeyRetained: true });
    expect(store.stage).not.toHaveBeenCalled();
  });

  it('refuses a candidate the venue rejects, before anything is staged', async () => {
    const { service, verifier, store } = harness();
    verifier.verify.mockResolvedValueOnce({
      ok: false,
      code: 'INVALID_API_KEY',
      canTrade: false,
      canReadData: false,
      canWithdraw: false,
    });

    const result = await service.rotate(request());

    expect(result).toMatchObject({ status: 'REFUSED', code: 'CANDIDATE_UNVERIFIED', previousKeyRetained: true });
    expect(store.stage).not.toHaveBeenCalled();
  });

  it('refuses a withdrawal-capable candidate: that is a downgrade, not a rotation', async () => {
    const { service, verifier, store, audit } = harness();
    verifier.verify.mockResolvedValueOnce({
      ok: true,
      code: null,
      canTrade: true,
      canReadData: true,
      canWithdraw: true,
    });

    const result = await service.rotate(request());

    expect(result).toMatchObject({ status: 'REFUSED', code: 'CANDIDATE_CAN_WITHDRAW', previousKeyRetained: true });
    expect(store.stage).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'CANDIDATE_CAN_WITHDRAW', result: 'FAILURE' }),
    );
  });

  it('promotes under the version it read, then wipes only older material', async () => {
    const { service, store, audit } = harness();

    const result = await service.rotate(request());

    expect(result).toMatchObject({
      status: 'ROTATED',
      code: 'ROTATION_COMPLETE',
      previousKeyRetained: false,
      apiKeyLastFour: 'KEY9',
    });
    expect(store.promote).toHaveBeenCalledWith({
      tenantId: TENANT,
      accountId: ACCOUNT,
      stagedId: 'staged-1',
      expectedVersion: 7,
    });
    expect(store.wipeOldMaterial).toHaveBeenCalledWith({
      tenantId: TENANT,
      accountId: ACCOUNT,
      belowVersion: 8,
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'CREDENTIAL_ROTATION_COMPLETED',
        result: 'SUCCESS',
        reasonCode: 'ROTATION_COMPLETE',
      }),
    );
  });

  it('discards its own candidate when a competing rotation won the version guard', async () => {
    const { service, store } = harness();
    store.promote.mockResolvedValueOnce({ ok: false, credentialVersion: 8 });

    const result = await service.rotate(request());

    expect(result).toMatchObject({ status: 'REFUSED', code: 'STALE_VERSION', previousKeyRetained: true });
    expect(store.discardStaged).toHaveBeenCalledWith('staged-1');
    // Nothing is wiped: the version that won belongs to somebody else and its key is the live one.
    expect(store.wipeOldMaterial).not.toHaveBeenCalled();
  });

  it('discards its own candidate when promotion itself fails', async () => {
    const { service, store } = harness();
    store.promote.mockRejectedValueOnce(new Error('store unavailable'));

    const result = await service.rotate(request());

    expect(result).toMatchObject({ status: 'REFUSED', code: 'STORE_UNAVAILABLE', previousKeyRetained: true });
    expect(store.discardStaged).toHaveBeenCalledWith('staged-1');
    expect(store.wipeOldMaterial).not.toHaveBeenCalled();
  });

  it('still reports the rotation when the old material cannot be wiped', async () => {
    // Deliberate trade-off, asserted so it cannot drift: the new key is already live, and telling the
    // operator it failed would invite a second rotation on top of a working one.
    const { service, store } = harness();
    store.wipeOldMaterial.mockRejectedValueOnce(new Error('cleanup job down'));

    const result = await service.rotate(request());

    expect(result).toMatchObject({ status: 'ROTATED', previousKeyRetained: false });
  });

  it('never writes candidate secret material into the audit trail', async () => {
    const { service, audit } = harness();

    await service.rotate(request());

    const recorded = JSON.stringify(audit.record.mock.calls);
    expect(recorded).not.toContain(CANDIDATE_SECRET);
    expect(recorded).not.toContain(CANDIDATE_PASSPHRASE);
    // The last four of the public key is the most that may appear, and only for support to recognise it.
    expect(recorded).not.toContain(CANDIDATE_KEY);
  });
});
