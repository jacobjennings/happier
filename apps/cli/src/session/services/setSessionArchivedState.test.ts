import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  resolveSessionIdOrPrefixMock,
  archiveSessionMock,
  conditionalArchiveSessionMock,
  unarchiveSessionMock,
  fetchSessionByIdCompatMock,
  requestSessionStopMock,
  delayMock,
} = vi.hoisted(() => ({
  resolveSessionIdOrPrefixMock: vi.fn(),
  archiveSessionMock: vi.fn(),
  conditionalArchiveSessionMock: vi.fn(),
  unarchiveSessionMock: vi.fn(),
  fetchSessionByIdCompatMock: vi.fn(),
  requestSessionStopMock: vi.fn(),
  delayMock: vi.fn(),
}));

vi.mock('@/session/query/resolveSessionId', () => ({
  resolveSessionIdOrPrefix: (params: unknown) => resolveSessionIdOrPrefixMock(params),
}));

vi.mock('@/session/transport/http/sessionsHttp', () => ({
  archiveSession: (params: unknown) => archiveSessionMock(params),
  conditionalArchiveSession: (params: unknown) => conditionalArchiveSessionMock(params),
  unarchiveSession: (params: unknown) => unarchiveSessionMock(params),
  fetchSessionByIdCompat: (params: unknown) => fetchSessionByIdCompatMock(params),
}));

vi.mock('@/utils/time', () => ({
  delay: (ms: number) => delayMock(ms),
}));

vi.mock('./requestSessionStop', () => ({
  requestSessionStop: (params: unknown) => requestSessionStopMock(params),
}));

describe('setSessionArchivedState', () => {
  const credentials = {
    token: 'token-1',
    encryption: { type: 'legacy' as const, secret: new Uint8Array(32).fill(1) },
  };

  beforeEach(() => {
    resolveSessionIdOrPrefixMock.mockReset();
    archiveSessionMock.mockReset();
    conditionalArchiveSessionMock.mockReset();
    unarchiveSessionMock.mockReset();
    fetchSessionByIdCompatMock.mockReset();
    requestSessionStopMock.mockReset();
    delayMock.mockReset();
    delayMock.mockResolvedValue(undefined);

    resolveSessionIdOrPrefixMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
    });
  });

  it('archives an inactive session directly without issuing a stop request', async () => {
    archiveSessionMock.mockResolvedValue({ archivedAt: 123 });

    const { setSessionArchivedState } = await import('./setSessionArchivedState');
    await expect(setSessionArchivedState({
      credentials,
      idOrPrefix: 'sess-1',
      archived: true,
    })).resolves.toEqual({
      ok: true,
      sessionId: 'sess-1',
      archivedAt: 123,
    });

    expect(archiveSessionMock).toHaveBeenCalledTimes(1);
    expect(requestSessionStopMock).not.toHaveBeenCalled();
  });

  it('stops an active session and retries the archive request', async () => {
    const activeArchiveError = Object.assign(new Error('Cannot archive an active session'), {
      code: 'session_active' as const,
    });
    archiveSessionMock
      .mockRejectedValueOnce(activeArchiveError)
      .mockResolvedValueOnce({ archivedAt: 456 });
    requestSessionStopMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      stopped: true,
    });

    const { setSessionArchivedState } = await import('./setSessionArchivedState');
    await expect(setSessionArchivedState({
      credentials,
      idOrPrefix: 'sess-1',
      archived: true,
    })).resolves.toEqual({
      ok: true,
      sessionId: 'sess-1',
      archivedAt: 456,
    });

    expect(requestSessionStopMock).toHaveBeenCalledWith({
      credentials,
      idOrPrefix: 'sess-1',
    });
    expect(archiveSessionMock).toHaveBeenCalledTimes(2);
  });

  it('retries archive after a best-effort stop timeout when the session becomes archivable immediately after', async () => {
    const activeArchiveError = Object.assign(new Error('Cannot archive an active session'), {
      code: 'session_active' as const,
    });
    archiveSessionMock
      .mockRejectedValueOnce(activeArchiveError)
      .mockResolvedValueOnce({ archivedAt: 789 });
    requestSessionStopMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      stopped: false,
    });

    const { setSessionArchivedState } = await import('./setSessionArchivedState');
    await expect(setSessionArchivedState({
      credentials,
      idOrPrefix: 'sess-1',
      archived: true,
    })).resolves.toEqual({
      ok: true,
      sessionId: 'sess-1',
      archivedAt: 789,
    });

    expect(requestSessionStopMock).toHaveBeenCalledWith({
      credentials,
      idOrPrefix: 'sess-1',
    });
    expect(archiveSessionMock).toHaveBeenCalledTimes(2);
  });

  it('keeps polling archive after stop until the session becomes inactive', async () => {
    const activeArchiveError = Object.assign(new Error('Cannot archive an active session'), {
      code: 'session_active' as const,
    });
    archiveSessionMock
      .mockRejectedValueOnce(activeArchiveError)
      .mockRejectedValueOnce(activeArchiveError)
      .mockResolvedValueOnce({ archivedAt: 999 });
    requestSessionStopMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      stopped: false,
    });
    fetchSessionByIdCompatMock.mockResolvedValueOnce({
      id: 'sess-1',
      active: true,
    });

    const { setSessionArchivedState } = await import('./setSessionArchivedState');
    await expect(setSessionArchivedState({
      credentials,
      idOrPrefix: 'sess-1',
      archived: true,
    })).resolves.toEqual({
      ok: true,
      sessionId: 'sess-1',
      archivedAt: 999,
    });

    expect(requestSessionStopMock).toHaveBeenCalledWith({
      credentials,
      idOrPrefix: 'sess-1',
    });
    expect(archiveSessionMock).toHaveBeenCalledTimes(3);
    expect(fetchSessionByIdCompatMock).toHaveBeenCalledTimes(1);
    expect(delayMock).toHaveBeenCalledWith(200);
  });

  it('conditionally archives without stopping when the server rejects a stale expectedSeq', async () => {
    conditionalArchiveSessionMock.mockResolvedValue({
      ok: false,
      code: 'session_archive_precondition_failed',
      currentSeq: 2,
    });

    const { setSessionConditionalArchivedState } = await import('./setSessionArchivedState');
    await expect(setSessionConditionalArchivedState({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 1,
    })).resolves.toEqual({
      ok: false,
      code: 'session_archive_precondition_failed',
      currentSeq: 2,
    });

    expect(conditionalArchiveSessionMock).toHaveBeenCalledWith({
      token: 'token-1',
      sessionId: 'sess-1',
      expectedSeq: 1,
      allowActive: true,
    });
    expect(requestSessionStopMock).not.toHaveBeenCalled();
  });

  it('fails closed without stopping when an older server does not support conditional archive', async () => {
    conditionalArchiveSessionMock.mockResolvedValue({
      ok: false,
      code: 'conditional_archive_unsupported',
    });

    const { setSessionConditionalArchivedState } = await import('./setSessionArchivedState');
    await expect(setSessionConditionalArchivedState({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 1,
    })).resolves.toEqual({
      ok: false,
      code: 'conditional_archive_unsupported',
    });

    expect(requestSessionStopMock).not.toHaveBeenCalled();
  });

  it('fences on the server first and then stops the runner when conditional archive retires an active session', async () => {
    const callOrder: string[] = [];
    conditionalArchiveSessionMock.mockImplementation(async () => {
      callOrder.push('conditional-archive');
      return {
        ok: true,
        archivedAt: 2000,
        wasActive: true,
        alreadyArchived: false,
      };
    });
    requestSessionStopMock.mockImplementation(async () => {
      callOrder.push('stop');
      return {
        ok: true,
        sessionId: 'sess-1',
        stopped: true,
      };
    });

    const { setSessionConditionalArchivedState } = await import('./setSessionArchivedState');
    await expect(setSessionConditionalArchivedState({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 1,
    })).resolves.toEqual({
      ok: true,
      sessionId: 'sess-1',
      archivedAt: 2000,
      expectedSeq: 1,
      wasActive: true,
      alreadyArchived: false,
    });

    expect(callOrder).toEqual(['conditional-archive', 'stop']);
  });

  it('returns session_stop_unconfirmed if server retirement committed but physical stop could not be confirmed', async () => {
    conditionalArchiveSessionMock.mockResolvedValue({
      ok: true,
      archivedAt: 3000,
      wasActive: true,
      alreadyArchived: false,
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

    const { setSessionConditionalArchivedState } = await import('./setSessionArchivedState');
    await expect(setSessionConditionalArchivedState({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 1,
    })).resolves.toEqual({
      ok: false,
      code: 'session_stop_unconfirmed',
      sessionId: 'sess-1',
      archivedAt: 3000,
    });
  });
});
