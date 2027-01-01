import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';

const observeServerFeaturesSnapshotMock = vi.hoisted(() => vi.fn());

vi.mock('@/features/serverFeaturesClient', () => ({
  observeServerFeaturesSnapshot: observeServerFeaturesSnapshotMock,
}));

import { conditionalStopSession } from './sessionsHttp';

describe('sessionControl.sessionsHttp.conditionalStopSession', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    observeServerFeaturesSnapshotMock.mockReset();
  });

  it('fails closed without POSTing when the relay omits capabilities.session.conditionalStop', async () => {
    observeServerFeaturesSnapshotMock.mockResolvedValueOnce({
      status: 'ready',
      features: {
        capabilities: {
          session: {},
        },
      },
    });
    const postSpy = vi.spyOn(axios, 'post');

    const result = await conditionalStopSession({
      token: 'tok-1',
      sessionId: 'sess-1',
      expectedSeq: 3,
    });

    expect(result).toEqual({ ok: false, code: 'conditional_stop_unsupported' });
    expect(postSpy).not.toHaveBeenCalled();
    expect(observeServerFeaturesSnapshotMock).toHaveBeenCalledWith(expect.objectContaining({
      token: 'tok-1',
      timeoutMs: 10_000,
    }));
  });

  it('fails closed without POSTing when the relay only advertises unfenced protocolVersion 1', async () => {
    observeServerFeaturesSnapshotMock.mockResolvedValueOnce({
      status: 'ready',
      features: {
        capabilities: {
          session: {
            conditionalStop: { protocolVersion: 1 },
          },
        },
      },
    });
    const postSpy = vi.spyOn(axios, 'post');

    const result = await conditionalStopSession({
      token: 'tok-1',
      sessionId: 'sess-1',
      expectedSeq: 3,
      expectedPublisherGeneration: 2,
    });

    expect(result).toEqual({ ok: false, code: 'conditional_stop_unsupported' });
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('fails closed without POSTing when /v1/features is unsupported on an older relay', async () => {
    observeServerFeaturesSnapshotMock.mockResolvedValueOnce({
      status: 'unsupported',
      reason: 'endpoint_missing',
    });
    const postSpy = vi.spyOn(axios, 'post');

    const result = await conditionalStopSession({
      token: 'tok-1',
      sessionId: 'sess-1',
      expectedSeq: 3,
    });

    expect(result).toEqual({ ok: false, code: 'conditional_stop_unsupported' });
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('sends expectedPublisherGeneration and parses matching 200 responses', async () => {
    observeServerFeaturesSnapshotMock.mockResolvedValueOnce({
      status: 'ready',
      features: {
        capabilities: {
          session: {
            conditionalStop: { protocolVersion: 2 },
          },
        },
      },
    });
    const postSpy = vi.spyOn(axios, 'post').mockResolvedValueOnce({
      status: 200,
      data: {
        success: true,
        conditional: true,
        seq: 3,
        pendingVersion: 1,
        publisherGeneration: 2,
        wasActive: true,
        alreadyInactive: false,
      },
    } as any);

    const result = await conditionalStopSession({
      token: 'tok-1',
      sessionId: 'sess-1',
      expectedSeq: 3,
      expectedPendingVersion: 1,
      expectedPublisherGeneration: 2,
    });

    expect(postSpy).toHaveBeenCalledWith(
      expect.stringContaining('/v2/sessions/sess-1/conditional-stop'),
      {
        expectedSeq: 3,
        expectedPendingVersion: 1,
        expectedPublisherGeneration: 2,
      },
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer tok-1',
        }),
      }),
    );
    expect(result).toEqual({
      ok: true,
      seq: 3,
      pendingVersion: 1,
      publisherGeneration: 2,
      wasActive: true,
      alreadyInactive: false,
    });
  });

  it('parses 409 publisher_generation_changed conflict metadata', async () => {
    observeServerFeaturesSnapshotMock.mockResolvedValueOnce({
      status: 'ready',
      features: {
        capabilities: {
          session: {
            conditionalStop: { protocolVersion: 2 },
          },
        },
      },
    });
    vi.spyOn(axios, 'post').mockResolvedValueOnce({
      status: 409,
      data: {
        error: 'session-stop-precondition-failed',
        reason: 'publisher_generation_changed',
        seq: 3,
        pendingCount: 0,
        pendingBlockedCount: 0,
        pendingVersion: 1,
        publisherGeneration: 4,
      },
    } as any);

    const result = await conditionalStopSession({
      token: 'tok-1',
      sessionId: 'sess-1',
      expectedSeq: 3,
      expectedPendingVersion: 1,
      expectedPublisherGeneration: 2,
    });

    expect(result).toEqual({
      ok: false,
      code: 'session_stop_precondition_failed',
      reason: 'publisher_generation_changed',
      currentSeq: 3,
      pendingCount: 0,
      pendingBlockedCount: 0,
      pendingVersion: 1,
      publisherGeneration: 4,
    });
  });

  it('throws not_authenticated when the fresh feature probe returns 401', async () => {
    observeServerFeaturesSnapshotMock.mockResolvedValueOnce({
      status: 'error',
      reason: 'response_status',
      httpStatus: 401,
    });

    await expect(
      conditionalStopSession({
        token: 'tok-1',
        sessionId: 'sess-1',
        expectedSeq: 3,
      }),
    ).rejects.toMatchObject({ code: 'not_authenticated' });
  });
});
