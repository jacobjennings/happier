import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolveSessionIdOrPrefixMock = vi.hoisted(() => vi.fn());
const conditionalArchiveIdleSessionMock = vi.hoisted(() => vi.fn());

vi.mock('@/session/query/resolveSessionId', () => ({
  resolveSessionIdOrPrefix: resolveSessionIdOrPrefixMock,
}));

vi.mock('@/session/transport/http/sessionsHttp', () => ({
  conditionalArchiveIdleSession: conditionalArchiveIdleSessionMock,
}));

import { setSessionConditionalArchivedIdleState } from './setSessionConditionalArchivedIdleState';

describe('setSessionConditionalArchivedIdleState', () => {
  const credentials = {
    token: 'tok-1',
    encryption: { type: 'legacy' as const, secret: new Uint8Array(32) },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resolveSessionIdOrPrefixMock.mockResolvedValue({ ok: true, sessionId: 'sess-1' });
  });

  it('returns the archived receipt when the relay commits idle conditional archival', async () => {
    conditionalArchiveIdleSessionMock.mockResolvedValue({
      ok: true,
      archivedAt: 1700000000000,
      expectedSeq: 4,
      pendingVersion: 2,
      publisherGeneration: 1,
      wasActive: false,
      alreadyArchived: false,
    });

    const result = await setSessionConditionalArchivedIdleState({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 4,
      expectedPendingVersion: 2,
      expectedPublisherGeneration: 1,
    });

    expect(conditionalArchiveIdleSessionMock).toHaveBeenCalledWith({
      token: 'tok-1',
      sessionId: 'sess-1',
      expectedSeq: 4,
      expectedPendingVersion: 2,
      expectedPublisherGeneration: 1,
    });
    expect(result).toEqual({
      ok: true,
      sessionId: 'sess-1',
      archivedAt: 1700000000000,
      expectedSeq: 4,
      pendingVersion: 2,
      publisherGeneration: 1,
      wasActive: false,
      alreadyArchived: false,
    });
  });

  it('propagates precondition failure details on pending_input_changed or active', async () => {
    conditionalArchiveIdleSessionMock.mockResolvedValue({
      ok: false,
      code: 'session_archive_precondition_failed',
      reason: 'pending_input_changed',
      currentSeq: 4,
      pendingCount: 1,
      pendingBlockedCount: 0,
      pendingVersion: 3,
    });

    const result = await setSessionConditionalArchivedIdleState({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 4,
      expectedPendingVersion: 2,
      expectedPublisherGeneration: 1,
    });

    expect(result).toEqual({
      ok: false,
      code: 'session_archive_precondition_failed',
      reason: 'pending_input_changed',
      currentSeq: 4,
      pendingCount: 1,
      pendingBlockedCount: 0,
      pendingVersion: 3,
    });
  });

  it('fails closed with conditional_archive_idle_unsupported on older servers', async () => {
    conditionalArchiveIdleSessionMock.mockResolvedValue({
      ok: false,
      code: 'conditional_archive_idle_unsupported',
    });

    const result = await setSessionConditionalArchivedIdleState({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 4,
      expectedPendingVersion: 2,
      expectedPublisherGeneration: 1,
    });

    expect(result).toEqual({
      ok: false,
      code: 'conditional_archive_idle_unsupported',
    });
  });

  it('maps unsupported session lookup on legacy servers to conditional_archive_idle_unsupported', async () => {
    resolveSessionIdOrPrefixMock.mockResolvedValue({ ok: false, code: 'unsupported' });

    const result = await setSessionConditionalArchivedIdleState({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 4,
      expectedPendingVersion: 2,
      expectedPublisherGeneration: 1,
    });

    expect(result).toEqual({
      ok: false,
      code: 'conditional_archive_idle_unsupported',
    });
    expect(conditionalArchiveIdleSessionMock).not.toHaveBeenCalled();
  });
});
