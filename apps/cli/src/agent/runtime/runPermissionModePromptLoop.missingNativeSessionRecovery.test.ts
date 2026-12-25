import { describe, expect, it, vi } from 'vitest';

import { PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE } from '@happier-dev/protocol';
import { attachAcpNativeSessionNotFoundMetadata } from '@/agent/acp/errors/acpNativeSessionNotFound';
import { MessageQueue2 } from '@/agent/runtime/modeMessageQueue';
import {
  combinePermissionModeQueuedPrompts,
  type PermissionModeQueuedPrompt,
} from '@/agent/runtime/permission/permissionModeQueuedPrompt';
import type { ReplaySeedV1 } from '@/agent/runtime/replaySeed/replaySeedV1';
import type { SessionProviderInputOutcome } from '@/api/session/sessionClient';
import type { Metadata } from '@/api/types';
import { createMutableApiSessionClientFixture } from '@/testkit/backends/sessionFixtures';
import { createTestMetadata } from '@/testkit/backends/sessionMetadata';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { formatProviderPromptErrorMessage } from './formatProviderPromptErrorMessage';
import { runPermissionModePromptLoop } from './runPermissionModePromptLoop';

type PromptLoopMetadata = Metadata & {
  agySessionId?: string;
  replaySeedV1?: ReplaySeedV1;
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

  it('refuses to start a fresh native session on a one-shot replaySeedV1 write failure and recovers durably on retry', async () => {
    const missingNativeId = '411c371a-ce3c-4bc8-9855-668a583599dc';
    const freshNativeId = 'fresh-native-id';
    let metadata: PromptLoopMetadata = {
      ...createTestMetadata({ permissionMode: 'default', permissionModeUpdatedAt: 0 }),
      agySessionId: missingNativeId,
    };
    let remainingSeedWriteFailures = 1;
    const writeLog: string[] = [];

    const session = createMutableApiSessionClientFixture<PromptLoopMetadata>({
      overrides: {
        getMetadataSnapshot: () => metadata,
        updateMetadata: async (updater: (current: Metadata) => Metadata) => {
          const prev = metadata;
          const next = updater(metadata) as PromptLoopMetadata;
          if (next.replaySeedV1 !== prev.replaySeedV1 && next.replaySeedV1?.seedText && remainingSeedWriteFailures > 0) {
            remainingSeedWriteFailures -= 1;
            writeLog.push('replaySeedV1:failed');
            throw new Error('metadata store temporarily unavailable');
          }
          metadata = next;
          if (next.replaySeedV1 !== prev.replaySeedV1) {
            if (next.replaySeedV1?.seedText) {
              writeLog.push('replaySeedV1:live');
            } else if (next.replaySeedV1?.appliedToLocalId) {
              writeLog.push(`replaySeedV1:retired:${next.replaySeedV1.appliedToLocalId}`);
            }
          }
          if (next.agySessionId !== prev.agySessionId && next.agySessionId) {
            writeLog.push(`agySessionId:${next.agySessionId}`);
          }
        },
      },
    });

    const queue = createModeQueue();
    queue.push(
      { text: 'first prompt', localId: 'local-seed-fail-1' },
      { permissionMode: 'default' },
      { userMessageLocalId: 'local-seed-fail-1' },
    );

    const outcomes: SessionProviderInputOutcome[] = [];
    const startOrLoad = vi.fn(async (opts: { resumeId?: string; importHistory?: boolean }) => {
      if (opts.resumeId) {
        throw createStoredMissingNativeSessionError(opts.resumeId);
      }
      await session.updateMetadata((current) => ({
        ...current,
        agySessionId: freshNativeId,
      }));
    });
    const sendPrompt = vi.fn(async () => {});
    const reset = vi.fn(async () => {});
    const failTurn = vi.fn(async () => true);

    let metadataAfterFirstFailure: PromptLoopMetadata | null = null;
    let writeLogAfterFirstFailure: string[] = [];
    let shouldExit = false;
    let readyCount = 0;
    await runPermissionModePromptLoop({
      providerName: 'Antigravity',
      agentMessageType: 'agy',
      explicitPermissionMode: undefined,
      session,
      providerInputOutcomeObserver: (outcome) => {
        outcomes.push(outcome);
      },
      messageQueue: queue,
      permissionHandler: { setPermissionMode: vi.fn(), reset: vi.fn() } as any,
      runtime: {
        beginTurn: vi.fn(),
        startOrLoad,
        sendPrompt,
        flushTurn: vi.fn(),
        reset,
        failTurn,
        getSessionId: vi.fn(() => (metadata.agySessionId === freshNativeId ? freshNativeId : null)),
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
          metadataAfterFirstFailure = { ...metadata };
          writeLogAfterFirstFailure = [...writeLog];
          queue.push(
            { text: 'retry prompt', localId: 'local-seed-retry-2' },
            { permissionMode: 'default' },
            { userMessageLocalId: 'local-seed-retry-2' },
          );
          return;
        }
        if (readyCount === 2) {
          queue.push(
            { text: 'follow-up prompt', localId: 'local-seed-followup-3' },
            { permissionMode: 'default' },
            { userMessageLocalId: 'local-seed-followup-3' },
          );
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
        recoverySeedText: '<native_session_recovery>Durable seed required</native_session_recovery>',
        promptPrefix: '<native_session_recovery>Durable seed required</native_session_recovery>',
        sourceCutoffSeqInclusive: 8,
      }),
      formatPromptErrorMessage: formatProviderPromptErrorMessage,
    });

    // After the one-shot seed write failure, no fresh session was opened or published.
    expect(metadataAfterFirstFailure).toEqual(expect.objectContaining({
      agySessionId: missingNativeId,
    }));
    expect((metadataAfterFirstFailure as PromptLoopMetadata | null)?.replaySeedV1).toBeUndefined();
    expect(writeLogAfterFirstFailure).toEqual(['replaySeedV1:failed']);
    expect(failTurn).toHaveBeenCalledTimes(1);

    // Retry persisted replaySeedV1 strictly before publishing freshNativeId.
    expect(startOrLoad).toHaveBeenCalledTimes(3);
    expect(startOrLoad).toHaveBeenNthCalledWith(1, { resumeId: missingNativeId, importHistory: false });
    expect(startOrLoad).toHaveBeenNthCalledWith(2, { resumeId: missingNativeId, importHistory: false });
    expect(startOrLoad).toHaveBeenNthCalledWith(3, {});
    expect(reset).toHaveBeenCalledTimes(2);
    expect(writeLog).toEqual([
      'replaySeedV1:failed',
      'replaySeedV1:live',
      `agySessionId:${freshNativeId}`,
      'replaySeedV1:retired:local-seed-retry-2',
    ]);
    expect(sendPrompt).toHaveBeenCalledTimes(2);
    expect(sendPrompt).toHaveBeenNthCalledWith(
      1,
      '<native_session_recovery>Durable seed required</native_session_recovery>\n\nretry prompt',
    );
    expect(sendPrompt).toHaveBeenNthCalledWith(2, 'follow-up prompt');
    expect(metadata.agySessionId).toBe(freshNativeId);
    expect(metadata.replaySeedV1).toEqual(expect.objectContaining({
      v: 1,
      seedText: '',
      appliedToLocalId: 'local-seed-retry-2',
    }));
    expect(outcomes).toEqual([
      {
        kind: 'rejected_before_effect',
        localId: 'local-seed-fail-1',
        reason: 'provider_rejected_before_acceptance',
      },
      expect.objectContaining({ kind: 'accepted', localId: 'local-seed-retry-2' }),
      expect.objectContaining({ kind: 'accepted', localId: 'local-seed-followup-3' }),
    ]);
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
});
