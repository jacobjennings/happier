import { beforeEach, describe, expect, it, vi } from 'vitest';

const setSessionConditionalArchivedIdleStateMock = vi.hoisted(() => vi.fn());
const printJsonEnvelopeMock = vi.hoisted(() => vi.fn());

vi.mock('@/session/services/setSessionConditionalArchivedIdleState', () => ({
  setSessionConditionalArchivedIdleState: setSessionConditionalArchivedIdleStateMock,
}));

vi.mock('@/cli/output/jsonEnvelope', () => ({
  wantsJson: (argv: string[]) => argv.includes('--json'),
  printJsonEnvelope: printJsonEnvelopeMock,
}));

import { cmdSessionConditionalArchiveIdle } from './conditionalArchiveIdle';

describe('cmdSessionConditionalArchiveIdle', () => {
  const credentials = {
    token: 'tok-1',
    encryption: { type: 'legacy' as const, secret: new Uint8Array(32) },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prints the versioned session_conditional_archive envelope on success', async () => {
    setSessionConditionalArchivedIdleStateMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      archivedAt: 1700000000123,
      expectedSeq: 5,
      pendingVersion: 1,
      publisherGeneration: 2,
      wasActive: false,
      alreadyArchived: false,
    });

    await cmdSessionConditionalArchiveIdle(
      ['conditional-archive-stopped', 'sess-1', '--expected-seq', '5', '--expected-pending-version', '1', '--expected-publisher-generation', '2', '--json'],
      { readCredentialsFn: async () => credentials },
    );

    expect(setSessionConditionalArchivedIdleStateMock).toHaveBeenCalledWith({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 5,
      expectedPendingVersion: 1,
      expectedPublisherGeneration: 2,
    });
    expect(printJsonEnvelopeMock).toHaveBeenCalledWith({
      ok: true,
      kind: 'session_conditional_archive',
      data: {
        sessionId: 'sess-1',
        archivedAt: 1700000000123,
        expectedSeq: 5,
        pendingVersion: 1,
        publisherGeneration: 2,
        wasActive: false,
        alreadyArchived: false,
      },
    });
  });

  it('prints structured precondition failure details on mismatch', async () => {
    setSessionConditionalArchivedIdleStateMock.mockResolvedValue({
      ok: false,
      code: 'session_archive_precondition_failed',
      reason: 'active',
      currentSeq: 5,
      pendingCount: 0,
      pendingBlockedCount: 0,
      pendingVersion: 1,
    });

    await cmdSessionConditionalArchiveIdle(
      ['conditional-archive-stopped', 'sess-1', '--expected-seq', '5', '--expected-pending-version', '1', '--expected-publisher-generation', '2', '--json'],
      { readCredentialsFn: async () => credentials },
    );

    expect(printJsonEnvelopeMock).toHaveBeenCalledWith({
      ok: false,
      kind: 'session_conditional_archive',
      error: {
        code: 'session_archive_precondition_failed',
        reason: 'active',
        currentSeq: 5,
        pendingCount: 0,
        pendingBlockedCount: 0,
        pendingVersion: 1,
      },
    });
  });

  it('prints conditional_archive_idle_unsupported on older servers', async () => {
    setSessionConditionalArchivedIdleStateMock.mockResolvedValue({
      ok: false,
      code: 'conditional_archive_idle_unsupported',
    });

    await cmdSessionConditionalArchiveIdle(
      ['conditional-archive-stopped', 'sess-1', '--expected-seq', '5', '--expected-pending-version', '1', '--expected-publisher-generation', '2', '--json'],
      { readCredentialsFn: async () => credentials },
    );

    expect(printJsonEnvelopeMock).toHaveBeenCalledWith({
      ok: false,
      kind: 'session_conditional_archive',
      error: {
        code: 'conditional_archive_idle_unsupported',
      },
    });
  });

  it('rejects invocations missing --expected-publisher-generation', async () => {
    await expect(
      cmdSessionConditionalArchiveIdle(
        ['conditional-archive-stopped', 'sess-1', '--expected-seq', '5', '--expected-pending-version', '1', '--json'],
        { readCredentialsFn: async () => credentials },
      ),
    ).rejects.toThrow(/Usage: happier session conditional-archive-stopped/);
    expect(setSessionConditionalArchivedIdleStateMock).not.toHaveBeenCalled();
  });
});
