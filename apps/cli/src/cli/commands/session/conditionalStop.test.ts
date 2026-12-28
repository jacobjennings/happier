import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestConditionalSessionStopMock = vi.hoisted(() => vi.fn());
const printJsonEnvelopeMock = vi.hoisted(() => vi.fn());

vi.mock('@/session/services/requestConditionalSessionStop', () => ({
  requestConditionalSessionStop: requestConditionalSessionStopMock,
}));

vi.mock('@/cli/output/jsonEnvelope', () => ({
  wantsJson: (argv: string[]) => argv.includes('--json'),
  printJsonEnvelope: printJsonEnvelopeMock,
}));

import { cmdSessionConditionalStop } from './conditionalStop';

describe('cmdSessionConditionalStop', () => {
  const credentials = {
    token: 'tok-1',
    encryption: { type: 'legacy' as const, secret: new Uint8Array(32) },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prints the structured success envelope on conditional stop commit', async () => {
    requestConditionalSessionStopMock.mockResolvedValue({
      ok: true,
      sessionId: 'sess-1',
      stopped: true,
      expectedSeq: 4,
      pendingVersion: 1,
      publisherGeneration: 2,
      wasActive: true,
      alreadyInactive: false,
    });

    await cmdSessionConditionalStop(
      [
        'conditional-stop',
        'sess-1',
        '--expected-seq',
        '4',
        '--expected-pending-version',
        '1',
        '--expected-publisher-generation',
        '2',
        '--json',
      ],
      { readCredentialsFn: async () => credentials },
    );

    expect(requestConditionalSessionStopMock).toHaveBeenCalledWith({
      credentials,
      idOrPrefix: 'sess-1',
      expectedSeq: 4,
      expectedPendingVersion: 1,
      expectedPublisherGeneration: 2,
      source: { surface: 'cli' },
    });
    expect(printJsonEnvelopeMock).toHaveBeenCalledWith({
      ok: true,
      kind: 'session_conditional_stop',
      data: {
        sessionId: 'sess-1',
        stopped: true,
        expectedSeq: 4,
        pendingVersion: 1,
        publisherGeneration: 2,
        wasActive: true,
        alreadyInactive: false,
      },
    });
  });

  it('prints structured precondition conflict metadata on failure including publisher_generation_changed', async () => {
    requestConditionalSessionStopMock.mockResolvedValue({
      ok: false,
      code: 'session_stop_precondition_failed',
      reason: 'publisher_generation_changed',
      currentSeq: 4,
      pendingCount: 0,
      pendingBlockedCount: 0,
      pendingVersion: 0,
      publisherGeneration: 3,
    });

    await cmdSessionConditionalStop(
      ['conditional-stop', 'sess-1', '--expected-seq', '4', '--expected-publisher-generation', '2', '--json'],
      { readCredentialsFn: async () => credentials },
    );

    expect(printJsonEnvelopeMock).toHaveBeenCalledWith({
      ok: false,
      kind: 'session_conditional_stop',
      error: {
        code: 'session_stop_precondition_failed',
        reason: 'publisher_generation_changed',
        currentSeq: 4,
        pendingCount: 0,
        pendingBlockedCount: 0,
        pendingVersion: 0,
        publisherGeneration: 3,
      },
    });
  });

  it('rejects invalid --expected-publisher-generation values before calling the service', async () => {
    await expect(
      cmdSessionConditionalStop(
        ['conditional-stop', 'sess-1', '--expected-seq', '4', '--expected-publisher-generation=-1', '--json'],
        { readCredentialsFn: async () => credentials },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    expect(requestConditionalSessionStopMock).not.toHaveBeenCalled();
  });
});
