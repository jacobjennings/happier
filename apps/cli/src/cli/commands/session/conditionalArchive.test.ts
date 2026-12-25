import { beforeEach, describe, expect, it, vi } from 'vitest';

const { setSessionConditionalArchivedStateMock, printJsonEnvelopeMock } = vi.hoisted(() => ({
  setSessionConditionalArchivedStateMock: vi.fn(),
  printJsonEnvelopeMock: vi.fn(),
}));

vi.mock('@/session/services/setSessionArchivedState', () => ({
  setSessionConditionalArchivedState: (params: unknown) => setSessionConditionalArchivedStateMock(params),
}));

vi.mock('@/cli/output/jsonEnvelope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/output/jsonEnvelope')>();
  return {
    ...actual,
    printJsonEnvelope: (payload: unknown, opts?: unknown) => printJsonEnvelopeMock(payload, opts),
  };
});

describe('cmdSessionConditionalArchive', () => {
  const credentials = {
    token: 'tok-1',
    encryption: { type: 'legacy' as const, secret: new Uint8Array(32).fill(1) },
  };

  beforeEach(() => {
    setSessionConditionalArchivedStateMock.mockReset();
    printJsonEnvelopeMock.mockReset();
    printJsonEnvelopeMock.mockResolvedValue(undefined);
  });

  it('prints a session_conditional_archive JSON success envelope when retirement commits', async () => {
    setSessionConditionalArchivedStateMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      archivedAt: 1234,
      expectedSeq: 1,
      wasActive: true,
      alreadyArchived: false,
    });

    const { cmdSessionConditionalArchive } = await import('./conditionalArchive');
    await cmdSessionConditionalArchive(
      ['conditional-archive', 'sess-1', '--expected-seq', '1', '--json'],
      { readCredentialsFn: async () => credentials },
    );

    expect(setSessionConditionalArchivedStateMock).toHaveBeenCalledWith({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 1,
    });
    expect(printJsonEnvelopeMock).toHaveBeenCalledWith(
      {
        ok: true,
        kind: 'session_conditional_archive',
        data: {
          sessionId: 'sess-1',
          archivedAt: 1234,
          expectedSeq: 1,
          wasActive: true,
          alreadyArchived: false,
        },
      },
      undefined,
    );
  });

  it('prints a session_conditional_archive JSON error envelope on precondition mismatch', async () => {
    setSessionConditionalArchivedStateMock.mockResolvedValue({
      ok: false,
      code: 'session_archive_precondition_failed',
      currentSeq: 2,
    });

    const { cmdSessionConditionalArchive } = await import('./conditionalArchive');
    await cmdSessionConditionalArchive(
      ['conditional-archive', 'sess-1', '--expected-seq', '1', '--json'],
      { readCredentialsFn: async () => credentials },
    );

    expect(printJsonEnvelopeMock).toHaveBeenCalledWith(
      {
        ok: false,
        kind: 'session_conditional_archive',
        error: {
          code: 'session_archive_precondition_failed',
          currentSeq: 2,
        },
      },
      undefined,
    );
  });

  it('rejects missing --expected-seq with invalid_arguments', async () => {
    const { cmdSessionConditionalArchive } = await import('./conditionalArchive');
    await expect(
      cmdSessionConditionalArchive(
        ['conditional-archive', 'sess-1', '--json'],
        { readCredentialsFn: async () => credentials },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
  });

  it('forwards --local-file-fence and includes localFenceVerified and localFenceDigest in JSON output', async () => {
    const rawFence = JSON.stringify({
      database: '/tmp/own.db',
      files: [
        {
          ctimeNs: '100',
          dev: '1',
          exists: true,
          headTailSha256: 'a'.repeat(64),
          ino: '2',
          mtimeNs: '100',
          path: '/tmp/own.db',
          size: '42',
        },
        { exists: false, path: '/tmp/own.db-wal' },
      ],
      kind: 'agy-conversation',
    });
    setSessionConditionalArchivedStateMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      archivedAt: 1234,
      expectedSeq: 1,
      wasActive: true,
      alreadyArchived: false,
      localFenceVerified: true,
      localFenceDigest: 'b'.repeat(64),
    });

    const { cmdSessionConditionalArchive, SESSION_CONDITIONAL_ARCHIVE_USAGE } = await import('./conditionalArchive');
    expect(SESSION_CONDITIONAL_ARCHIVE_USAGE).toContain('--local-file-fence');
    await cmdSessionConditionalArchive(
      ['conditional-archive', 'sess-1', '--expected-seq', '1', '--local-file-fence', rawFence, '--json'],
      { readCredentialsFn: async () => credentials },
    );

    expect(setSessionConditionalArchivedStateMock).toHaveBeenCalledWith(expect.objectContaining({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 1,
      localFileFence: expect.objectContaining({
        kind: 'agy-conversation',
        database: '/tmp/own.db',
      }),
    }));
    expect(printJsonEnvelopeMock).toHaveBeenCalledWith(
      {
        ok: true,
        kind: 'session_conditional_archive',
        data: {
          sessionId: 'sess-1',
          archivedAt: 1234,
          expectedSeq: 1,
          wasActive: true,
          alreadyArchived: false,
          localFenceVerified: true,
          localFenceDigest: 'b'.repeat(64),
        },
      },
      undefined,
    );
  });

  it('prints reason and detail when local activity fails the precondition', async () => {
    setSessionConditionalArchivedStateMock.mockResolvedValue({
      ok: false,
      code: 'session_archive_precondition_failed',
      reason: 'local_activity_changed',
      detail: 'fenced local file /tmp/own.db-wal appeared after final local sample',
    });

    const { cmdSessionConditionalArchive } = await import('./conditionalArchive');
    await cmdSessionConditionalArchive(
      ['conditional-archive', 'sess-1', '--expected-seq', '1', '--json'],
      { readCredentialsFn: async () => credentials },
    );

    expect(printJsonEnvelopeMock).toHaveBeenCalledWith(
      {
        ok: false,
        kind: 'session_conditional_archive',
        error: {
          code: 'session_archive_precondition_failed',
          reason: 'local_activity_changed',
          detail: 'fenced local file /tmp/own.db-wal appeared after final local sample',
        },
      },
      undefined,
    );
  });

  it('rejects malformed --local-file-fence with invalid_arguments', async () => {
    const { cmdSessionConditionalArchive } = await import('./conditionalArchive');
    await expect(
      cmdSessionConditionalArchive(
        ['conditional-archive', 'sess-1', '--expected-seq', '1', '--local-file-fence', '{bad', '--json'],
        { readCredentialsFn: async () => credentials },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
  });
});
