import { describe, expect, it, vi } from 'vitest';

import { PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE } from '@happier-dev/protocol';
import { attachAcpNativeSessionNotFoundMetadata } from '@/agent/acp/errors/acpNativeSessionNotFound';
import { MessageQueue2 } from '@/agent/runtime/modeMessageQueue';
import {
  combinePermissionModeQueuedPrompts,
  type PermissionModeQueuedPrompt,
} from '@/agent/runtime/permission/permissionModeQueuedPrompt';
import type { Metadata } from '@/api/types';
import { createMutableApiSessionClientFixture } from '@/testkit/backends/sessionFixtures';
import { createTestMetadata } from '@/testkit/backends/sessionMetadata';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { ProviderPromptSubmissionRejectedBeforeEffectError } from '@/agent/runtime/providerPromptSubmission';
import type { SessionProviderInputOutcome } from '@/api/session/sessionClient';
import { formatProviderPromptErrorMessage } from './formatProviderPromptErrorMessage';
import { runPermissionModePromptLoop } from './runPermissionModePromptLoop';

type PromptLoopMetadata = Metadata & {
  replaySeedV1?: {
    v: 1;
    seedText: string;
    sourceSessionId: string;
    sourceCutoffSeqInclusive: number;
    createdAtMs: number;
    appliedToLocalId?: string;
    appliedAtMs?: number;
  };
};

function createModeQueue() {
  return new MessageQueue2<{ permissionMode: any; appendSystemPrompt?: string | null }, PermissionModeQueuedPrompt>(
    (mode) => mode.permissionMode,
    {
      batcher: (messages) => combinePermissionModeQueuedPrompts(messages),
    },
  );
}

function createStoredMissingNativeSessionError(nativeSessionId: string): Error {
  return attachAcpNativeSessionNotFoundMetadata(
    Object.assign(new Error(`Provider native session not found: ${nativeSessionId}`), {
      code: -32002,
      data: { sessionId: nativeSessionId },
    }),
    {
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'stored_session',
      rpcCode: -32002,
      sessionId: nativeSessionId,
    },
  );
}

describe('runPermissionModePromptLoop missing native session startup recovery', () => {
  it('recovers a -32002 missing stored native session by persisting replaySeedV1 and starting a fresh native session on the same route', async () => {
    const missingNativeId = '9cabd870-b34b-40d8-8b3b-65e14e845bea';
    const session = createMutableApiSessionClientFixture<PromptLoopMetadata>();
    session.__setMetadata(createTestMetadata({ permissionMode: 'default', permissionModeUpdatedAt: 0 }));

    const queue = createModeQueue();
    queue.push({ text: 'continue hap-evv', localId: 'local-recover-1' }, { permissionMode: 'default' });

    const startOrLoad = vi.fn(async (opts: { resumeId?: string; importHistory?: boolean }) => {
      if (opts.resumeId) {
        throw createStoredMissingNativeSessionError(opts.resumeId);
      }
    });
    const sendPrompt = vi.fn(async () => {});
    const reset = vi.fn(async () => {});
    const failTurn = vi.fn(async () => true);
    const recoverMissingNativeSession = vi.fn(async () => ({
      status: 'ready' as const,
      recoverySeedText: '<native_session_recovery>Preserve worker report obligation.</native_session_recovery>',
      promptPrefix: '<native_session_recovery>Preserve worker report obligation.</native_session_recovery>',
      sourceCutoffSeqInclusive: 14,
    }));

    let shouldExit = false;
    let readyCount = 0;
    await runPermissionModePromptLoop({
      providerName: 'Antigravity',
      agentMessageType: 'agy',
      explicitPermissionMode: undefined,
      session,
      messageQueue: queue,
      permissionHandler: { setPermissionMode: vi.fn(), reset: vi.fn() } as any,
      runtime: {
        beginTurn: vi.fn(),
        startOrLoad,
        sendPrompt,
        flushTurn: vi.fn(),
        reset,
        failTurn,
        getSessionId: vi.fn(() => 'fresh-native-id'),
        shouldResumeAfterPermissionModeChange: vi.fn(() => true),
      },
      createOverrideSynchronizer: () => ({ syncFromMetadata: () => {}, flushPendingAfterStart: async () => true }),
      messageBuffer: new MessageBuffer(),
      shouldExit: () => shouldExit,
      getAbortSignal: () => new AbortController().signal,
      keepAlive: () => {},
      setThinking: () => {},
      sendReady: () => {
        readyCount += 1;
        if (readyCount === 1) {
          queue.push({ text: 'follow-up turn', localId: 'local-recover-2' }, { permissionMode: 'default' });
          return;
        }
        shouldExit = true;
      },
      currentPermissionModeUpdatedAt: 0,
      setCurrentPermissionMode: () => {},
      setCurrentPermissionModeUpdatedAt: () => {},
      initialResumeId: missingNativeId,
      failClosedOnResumeFailure: true,
      recoverMissingNativeSession,
      formatPromptErrorMessage: formatProviderPromptErrorMessage,
    });

    expect(recoverMissingNativeSession).toHaveBeenCalledTimes(1);
    expect(recoverMissingNativeSession).toHaveBeenCalledWith(expect.objectContaining({
      missingNativeSessionId: missingNativeId,
      includeFreshSessionSystemPrompt: false,
    }));
    expect(startOrLoad).toHaveBeenCalledTimes(2);
    expect(startOrLoad).toHaveBeenNthCalledWith(1, { resumeId: missingNativeId, importHistory: false });
    expect(startOrLoad).toHaveBeenNthCalledWith(2, {});
    expect(reset).toHaveBeenCalledTimes(1);
    expect(failTurn).not.toHaveBeenCalled();

    expect(sendPrompt).toHaveBeenNthCalledWith(
      1,
      '<native_session_recovery>Preserve worker report obligation.</native_session_recovery>\n\ncontinue hap-evv',
    );
    expect(sendPrompt).toHaveBeenNthCalledWith(2, 'follow-up turn');
    expect(session.__getMetadata()?.replaySeedV1?.appliedToLocalId).toBe('local-recover-1');
  });

  it('falls back to the in-memory recovery seed when replaySeedV1 metadata persistence fails and applies it once', async () => {
    const missingNativeId = '411c371a-ce3c-4bc8-9855-668a583599dc';
    const session = createMutableApiSessionClientFixture<PromptLoopMetadata>({
      overrides: {
        updateMetadata: vi.fn(async () => {
          throw new Error('metadata store temporarily unavailable');
        }),
      },
    });
    session.__setMetadata(createTestMetadata({ permissionMode: 'default', permissionModeUpdatedAt: 0 }));

    const queue = createModeQueue();
    queue.push({ text: 'first prompt', localId: 'local-mem-1' }, { permissionMode: 'default' });

    const startOrLoad = vi.fn(async (opts: { resumeId?: string; importHistory?: boolean }) => {
      if (opts.resumeId) {
        throw createStoredMissingNativeSessionError(opts.resumeId);
      }
    });
    const sendPrompt = vi.fn(async () => {});

    let shouldExit = false;
    let readyCount = 0;
    await runPermissionModePromptLoop({
      providerName: 'Antigravity',
      agentMessageType: 'agy',
      explicitPermissionMode: undefined,
      session,
      messageQueue: queue,
      permissionHandler: { setPermissionMode: vi.fn(), reset: vi.fn() } as any,
      runtime: {
        beginTurn: vi.fn(),
        startOrLoad,
        sendPrompt,
        flushTurn: vi.fn(),
        reset: vi.fn(async () => {}),
        getSessionId: vi.fn(() => 'fresh-native-id'),
        shouldResumeAfterPermissionModeChange: vi.fn(() => true),
      },
      createOverrideSynchronizer: () => ({ syncFromMetadata: () => {}, flushPendingAfterStart: async () => true }),
      messageBuffer: new MessageBuffer(),
      shouldExit: () => shouldExit,
      getAbortSignal: () => new AbortController().signal,
      keepAlive: () => {},
      setThinking: () => {},
      sendReady: () => {
        readyCount += 1;
        if (readyCount === 1) {
          queue.push({ text: 'second prompt', localId: 'local-mem-2' }, { permissionMode: 'default' });
          return;
        }
        shouldExit = true;
      },
      currentPermissionModeUpdatedAt: 0,
      setCurrentPermissionMode: () => {},
      setCurrentPermissionModeUpdatedAt: () => {},
      initialResumeId: missingNativeId,
      failClosedOnResumeFailure: true,
      recoverMissingNativeSession: async () => ({
        status: 'ready',
        recoverySeedText: '<native_session_recovery>In-memory seed</native_session_recovery>',
        promptPrefix: '<native_session_recovery>In-memory seed</native_session_recovery>',
        sourceCutoffSeqInclusive: 8,
      }),
      formatPromptErrorMessage: formatProviderPromptErrorMessage,
    });

    expect(sendPrompt).toHaveBeenNthCalledWith(
      1,
      '<native_session_recovery>In-memory seed</native_session_recovery>\n\nfirst prompt',
    );
    expect(sendPrompt).toHaveBeenNthCalledWith(2, 'second prompt');
  });

  it('surfaces runtime failure via failTurn and fails closed when missing-native-session recovery is unavailable', async () => {
    const missingNativeId = '745ad58c-5eae-4ef3-9eca-3f8f63ea1188';
    const session = createMutableApiSessionClientFixture<PromptLoopMetadata>();
    const sendAgentMessageSpy = vi.spyOn(session, 'sendAgentMessage');
    const queue = createModeQueue();
    queue.push({ text: 'hello', localId: 'local-fail-closed' }, { permissionMode: 'default' });

    const missingError = createStoredMissingNativeSessionError(missingNativeId);
    const failTurn = vi.fn(async () => true);
    const reset = vi.fn(async () => {});
    const sendPrompt = vi.fn(async () => {});

    const caught = await runPermissionModePromptLoop({
      providerName: 'Antigravity',
      agentMessageType: 'agy',
      explicitPermissionMode: undefined,
      session,
      messageQueue: queue,
      permissionHandler: { setPermissionMode: vi.fn(), reset: vi.fn() } as any,
      runtime: {
        beginTurn: vi.fn(),
        startOrLoad: vi.fn(async () => {
          throw missingError;
        }),
        sendPrompt,
        flushTurn: vi.fn(),
        reset,
        failTurn,
        getSessionId: vi.fn(() => null),
        shouldResumeAfterPermissionModeChange: vi.fn(() => true),
      },
      createOverrideSynchronizer: () => ({ syncFromMetadata: () => {}, flushPendingAfterStart: async () => true }),
      messageBuffer: new MessageBuffer(),
      shouldExit: () => false,
      getAbortSignal: () => new AbortController().signal,
      keepAlive: () => {},
      setThinking: () => {},
      sendReady: () => {},
      currentPermissionModeUpdatedAt: 0,
      setCurrentPermissionMode: () => {},
      setCurrentPermissionModeUpdatedAt: () => {},
      initialResumeId: missingNativeId,
      failClosedOnResumeFailure: true,
      recoverMissingNativeSession: async () => ({
        status: 'unavailable',
        reason: 'strict_native_return',
      }),
      formatPromptErrorMessage: formatProviderPromptErrorMessage,
    }).catch((error: unknown) => error as Error);

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('ResumeFailClosedError');
    expect(failTurn).toHaveBeenCalledWith(missingError);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(sendAgentMessageSpy).toHaveBeenCalledWith('agy', {
      type: 'message',
      message: `Resume failed; cannot continue: Provider native session not found: ${missingNativeId}`,
    });
  });

  it('does not invoke missing-native-session recovery when startup fails with a quota error', async () => {
    const session = createMutableApiSessionClientFixture<PromptLoopMetadata>();
    const queue = createModeQueue();
    queue.push({ text: 'hello', localId: 'local-quota' }, { permissionMode: 'default' });

    const recoverMissingNativeSession = vi.fn();
    const failTurn = vi.fn(async () => true);

    const caught = await runPermissionModePromptLoop({
      providerName: 'Antigravity',
      agentMessageType: 'agy',
      explicitPermissionMode: undefined,
      session,
      messageQueue: queue,
      permissionHandler: { setPermissionMode: vi.fn(), reset: vi.fn() } as any,
      runtime: {
        beginTurn: vi.fn(),
        startOrLoad: vi.fn(async () => {
          throw new Error('Usage Limit Reached');
        }),
        sendPrompt: vi.fn(async () => {}),
        flushTurn: vi.fn(),
        reset: vi.fn(async () => {}),
        failTurn,
        getSessionId: vi.fn(() => null),
        shouldResumeAfterPermissionModeChange: vi.fn(() => true),
      },
      createOverrideSynchronizer: () => ({ syncFromMetadata: () => {}, flushPendingAfterStart: async () => true }),
      messageBuffer: new MessageBuffer(),
      shouldExit: () => false,
      getAbortSignal: () => new AbortController().signal,
      keepAlive: () => {},
      setThinking: () => {},
      sendReady: () => {},
      currentPermissionModeUpdatedAt: 0,
      setCurrentPermissionMode: () => {},
      setCurrentPermissionModeUpdatedAt: () => {},
      initialResumeId: 'existing-native-id',
      failClosedOnResumeFailure: true,
      recoverMissingNativeSession,
      formatPromptErrorMessage: formatProviderPromptErrorMessage,
    }).catch((error: unknown) => error as Error);

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('ResumeFailClosedError');
    expect(recoverMissingNativeSession).not.toHaveBeenCalled();
    expect(failTurn).not.toHaveBeenCalled();
  });

  it('re-enters fail-closed recovery on a same-mode next prompt when a started runtime loses its live sessionId in-turn', async () => {
    const lostNativeId = 'aa11bb22-cc33-4dd4-8ee5-ff6677889900';
    const recoveredNativeId = 'bb22cc33-dd44-4ee5-8ff6-001122334455';
    let remainingSeedWriteFailures = 1;
    let metadata: PromptLoopMetadata = createTestMetadata({
      permissionMode: 'default',
      permissionModeUpdatedAt: 0,
    });
    const session = createMutableApiSessionClientFixture<PromptLoopMetadata>({
      overrides: {
        getMetadataSnapshot: () => metadata,
        updateMetadata: async (updater: (current: Metadata) => Metadata) => {
          const next = updater(metadata) as PromptLoopMetadata;
          if (next.replaySeedV1?.seedText && remainingSeedWriteFailures > 0) {
            remainingSeedWriteFailures -= 1;
            throw new Error('transient replaySeedV1 write failure on retry');
          }
          metadata = next;
        },
      },
    });

    const queue = createModeQueue();
    queue.push({ text: 'prompt 1 triggers in-turn publication failure', localId: 'local-lost-1' }, { permissionMode: 'default' }, { userMessageLocalId: 'local-lost-1' });

    let activeSessionId: string | null = null;
    const startOrLoad = vi.fn(async (opts: { resumeId?: string; importHistory?: boolean }) => {
      if (opts.resumeId) {
        activeSessionId = null;
        throw createStoredMissingNativeSessionError(opts.resumeId);
      }
      activeSessionId = activeSessionId === null && startOrLoad.mock.calls.length === 1
        ? lostNativeId
        : recoveredNativeId;
    });
    const sendPrompt = vi.fn(async (prompt: string) => {
      if (prompt.includes('prompt 1')) {
        // Simulate Step B fail-closed publication failure clearing the live session id.
        activeSessionId = null;
        throw new ProviderPromptSubmissionRejectedBeforeEffectError(
          'provider_rejected_before_acceptance',
          new Error('Failed to persist missing-native-session recovery seed before publishing fresh native session identity'),
        );
      }
      if (!activeSessionId) {
        throw new Error('agy ACP session was not started');
      }
    });
    const reset = vi.fn(async () => {
      activeSessionId = null;
    });
    const recoverMissingNativeSession = vi.fn(async () => ({
      status: 'ready' as const,
      recoverySeedText: '<native_session_recovery>Keep reporting obligations</native_session_recovery>',
      promptPrefix: '<native_session_recovery>Keep reporting obligations</native_session_recovery>',
      sourceCutoffSeqInclusive: 12,
    }));

    const outcomes: SessionProviderInputOutcome[] = [];
    let shouldExit = false;
    let readyCount = 0;

    await runPermissionModePromptLoop({
      providerName: 'Antigravity',
      providerId: 'agy',
      agentMessageType: 'agy',
      explicitPermissionMode: undefined,
      session,
      providerInputOutcomeObserver: (outcome) => { outcomes.push(outcome); },
      messageQueue: queue,
      permissionHandler: { setPermissionMode: vi.fn(), reset: vi.fn() } as any,
      runtime: {
        beginTurn: vi.fn(),
        startOrLoad,
        sendPrompt,
        flushTurn: vi.fn(),
        reset,
        failTurn: vi.fn(async () => true),
        getSessionId: () => activeSessionId,
        shouldResumeAfterPermissionModeChange: vi.fn(() => true),
      },
      createOverrideSynchronizer: () => ({ syncFromMetadata: () => {}, flushPendingAfterStart: async () => true }),
      messageBuffer: new MessageBuffer(),
      shouldExit: () => shouldExit,
      getAbortSignal: () => new AbortController().signal,
      keepAlive: () => {},
      setThinking: () => {},
      sendReady: () => {
        readyCount += 1;
        if (readyCount === 1) {
          // Prompt 2 hits a second transient replaySeedV1 write failure; must stay fail-closed without calling startOrLoad({}).
          queue.push({ text: 'prompt 2 hits second transient seed failure', localId: 'local-lost-2' }, { permissionMode: 'default' }, { userMessageLocalId: 'local-lost-2' });
          return;
        }
        if (readyCount === 2) {
          // Prompt 3 succeeds once metadata persistence recovers.
          queue.push({ text: 'prompt 3 recovers cleanly', localId: 'local-lost-3' }, { permissionMode: 'default' }, { userMessageLocalId: 'local-lost-3' });
          return;
        }
        shouldExit = true;
      },
      currentPermissionModeUpdatedAt: 0,
      setCurrentPermissionMode: () => {},
      setCurrentPermissionModeUpdatedAt: () => {},
      failClosedOnResumeFailure: true,
      recoverMissingNativeSession,
      formatPromptErrorMessage: formatProviderPromptErrorMessage,
    });

    // Prompt 2 did NOT open an unseeded fresh session when replaySeedV1 persistence failed; Prompt 3 did once it persisted.
    expect(startOrLoad).toHaveBeenCalledTimes(4);
    expect(startOrLoad).toHaveBeenNthCalledWith(1, {});
    expect(startOrLoad).toHaveBeenNthCalledWith(2, { resumeId: lostNativeId, importHistory: false });
    expect(startOrLoad).toHaveBeenNthCalledWith(3, { resumeId: lostNativeId, importHistory: false });
    expect(startOrLoad).toHaveBeenNthCalledWith(4, {});
    expect(recoverMissingNativeSession).toHaveBeenCalledTimes(2);
    expect(sendPrompt).toHaveBeenCalledTimes(2);
    expect(sendPrompt).toHaveBeenNthCalledWith(1, 'prompt 1 triggers in-turn publication failure');
    expect(sendPrompt).toHaveBeenNthCalledWith(
      2,
      '<native_session_recovery>Keep reporting obligations</native_session_recovery>\n\nprompt 3 recovers cleanly',
    );
    expect(outcomes).toEqual([
      { kind: 'rejected_before_effect', localId: 'local-lost-1', reason: 'provider_rejected_before_acceptance' },
      { kind: 'rejected_before_effect', localId: 'local-lost-2', reason: 'provider_rejected_before_acceptance' },
      expect.objectContaining({ kind: 'accepted', localId: 'local-lost-3' }),
    ]);
    expect(metadata.replaySeedV1).toEqual(expect.objectContaining({
      v: 1,
      seedText: '',
      appliedToLocalId: 'local-lost-3',
    }));
  });
});
