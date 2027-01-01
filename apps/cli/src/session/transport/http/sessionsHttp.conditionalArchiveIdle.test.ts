import axios from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';

const observeServerFeaturesSnapshotMock = vi.hoisted(() => vi.fn());

vi.mock('@/features/serverFeaturesClient', () => ({
  observeServerFeaturesSnapshot: observeServerFeaturesSnapshotMock,
}));

import { conditionalArchiveIdleSession } from './sessionsHttp';

const stoppedPublisher = {
  token: 'tok-1',
  sessionId: 'sess-1',
  expectedSeq: 4,
  expectedPendingVersion: 7,
  expectedPublisherGeneration: 1,
};

describe('conditionalArchiveIdleSession', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    observeServerFeaturesSnapshotMock.mockReset();
  });

  it('holds retirement against a protocol 1 relay without sending an archive request', async () => {
    observeServerFeaturesSnapshotMock.mockResolvedValueOnce({
      status: 'ready',
      features: { capabilities: { session: { conditionalArchiveIdle: { protocolVersion: 1 } } } },
    });
    const post = vi.spyOn(axios, 'post');

    await expect(conditionalArchiveIdleSession(stoppedPublisher))
      .resolves.toEqual({ ok: false, code: 'conditional_archive_idle_unsupported' });
    expect(post).not.toHaveBeenCalled();
  });

  it('sends the stop fence and preserves a publisher conflict from the relay', async () => {
    observeServerFeaturesSnapshotMock.mockResolvedValueOnce({
      status: 'ready',
      features: { capabilities: { session: { conditionalArchiveIdle: { protocolVersion: 2 } } } },
    });
    const post = vi.spyOn(axios, 'post').mockResolvedValueOnce({
      status: 409,
      data: {
        error: 'session-archive-precondition-failed',
        reason: 'publisher_generation_changed',
        seq: 4,
        pendingVersion: 7,
      },
    });

    await expect(conditionalArchiveIdleSession(stoppedPublisher)).resolves.toMatchObject({
      ok: false,
      code: 'session_archive_precondition_failed',
      reason: 'publisher_generation_changed',
    });
    expect(post).toHaveBeenCalledWith(
      expect.stringMatching(/\/v2\/sessions\/sess-1\/conditional-archive-stopped$/),
      { expectedSeq: 4, expectedPendingVersion: 7, expectedPublisherGeneration: 1 },
      expect.any(Object),
    );
  });
});
