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
});
