import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolveSessionIdOrPrefixMock = vi.hoisted(() => vi.fn());
const conditionalStopSessionMock = vi.hoisted(() => vi.fn());
const requestSessionStopMock = vi.hoisted(() => vi.fn());

vi.mock('@/session/query/resolveSessionId', () => ({
  resolveSessionIdOrPrefix: resolveSessionIdOrPrefixMock,
}));

vi.mock('@/session/transport/http/sessionsHttp', () => ({
  conditionalStopSession: conditionalStopSessionMock,
}));

vi.mock('@/session/services/requestSessionStop', () => ({
  requestSessionStop: requestSessionStopMock,
}));

import { requestConditionalSessionStop } from './requestConditionalSessionStop';

describe('requestConditionalSessionStop', () => {
  const credentials = {
    token: 'tok-1',
    encryption: { type: 'legacy' as const, secret: new Uint8Array(32) },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resolveSessionIdOrPrefixMock.mockResolvedValue({ ok: true, sessionId: 'sess-1' });
  });

  it('never calls requestSessionStop when the relay rejects with precondition_failed', async () => {
    conditionalStopSessionMock.mockResolvedValue({
      ok: false,
      code: 'session_stop_precondition_failed',
      reason: 'pending_input_changed',
      currentSeq: 3,
      pendingCount: 1,
      pendingBlockedCount: 0,
      pendingVersion: 2,
      publisherGeneration: 1,
    });

    const result = await requestConditionalSessionStop({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 3,
      expectedPendingVersion: 1,
      expectedPublisherGeneration: 1,
    });

    expect(conditionalStopSessionMock).toHaveBeenCalledWith({
      token: 'tok-1',
      sessionId: 'sess-1',
      expectedSeq: 3,
      expectedPendingVersion: 1,
      expectedPublisherGeneration: 1,
    });
    expect(result).toEqual({
      ok: false,
      code: 'session_stop_precondition_failed',
      reason: 'pending_input_changed',
      currentSeq: 3,
      pendingCount: 1,
      pendingBlockedCount: 0,
      pendingVersion: 2,
      publisherGeneration: 1,
    });
    expect(requestSessionStopMock).not.toHaveBeenCalled();
  });

  it('never calls requestSessionStop when publisherGeneration changed', async () => {
    conditionalStopSessionMock.mockResolvedValue({
      ok: false,
      code: 'session_stop_precondition_failed',
      reason: 'publisher_generation_changed',
      currentSeq: 3,
      pendingCount: 0,
      pendingBlockedCount: 0,
      pendingVersion: 0,
      publisherGeneration: 2,
    });

    const result = await requestConditionalSessionStop({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 3,
      expectedPublisherGeneration: 1,
    });

    expect(result).toEqual({
      ok: false,
      code: 'session_stop_precondition_failed',
      reason: 'publisher_generation_changed',
      currentSeq: 3,
      pendingCount: 0,
      pendingBlockedCount: 0,
      pendingVersion: 0,
      publisherGeneration: 2,
    });
    expect(requestSessionStopMock).not.toHaveBeenCalled();
  });

  it('fails closed without calling requestSessionStop on older servers', async () => {
    conditionalStopSessionMock.mockResolvedValue({
      ok: false,
      code: 'conditional_stop_unsupported',
    });

    const result = await requestConditionalSessionStop({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 3,
    });

    expect(result).toEqual({
      ok: false,
      code: 'conditional_stop_unsupported',
    });
    expect(requestSessionStopMock).not.toHaveBeenCalled();
  });

  it('stops the runtime after the relay fence commits', async () => {
    conditionalStopSessionMock.mockResolvedValue({
      ok: true,
      seq: 3,
      pendingVersion: 0,
      publisherGeneration: 2,
      wasActive: true,
      alreadyInactive: false,
    });
    requestSessionStopMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      stopped: true,
    });

    const result = await requestConditionalSessionStop({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 3,
      expectedPendingVersion: 0,
      expectedPublisherGeneration: 2,
    });

    expect(result).toEqual({
      ok: true,
      sessionId: 'sess-1',
      stopped: true,
      expectedSeq: 3,
      pendingVersion: 0,
      publisherGeneration: 2,
      wasActive: true,
      alreadyInactive: false,
    });
    expect(requestSessionStopMock).toHaveBeenCalledWith({
      credentials,
      idOrPrefix: 'sess-1',
    });
  });

  it('returns session_stop_unconfirmed when physical stop is not confirmed', async () => {
    conditionalStopSessionMock.mockResolvedValue({
      ok: true,
      seq: 3,
      pendingVersion: 0,
      publisherGeneration: 1,
      wasActive: true,
      alreadyInactive: false,
    });
    requestSessionStopMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      stopped: false,
      stopOutcome: {
        status: 'physical_stop_unconfirmed',
        reason: 'target_daemon_unavailable',
      },
    });

    const result = await requestConditionalSessionStop({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 3,
    });

    expect(result).toEqual({
      ok: false,
      code: 'session_stop_unconfirmed',
      sessionId: 'sess-1',
      stopOutcome: {
        status: 'physical_stop_unconfirmed',
        reason: 'target_daemon_unavailable',
      },
    });
  });
});
