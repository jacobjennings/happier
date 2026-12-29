import { describe, expect, it, vi } from 'vitest';
import type {
  AgentSessionRuntime,
  AgentSessionRuntimeContext,
  AgentSessionRuntimeEvent,
} from '@happier-dev/plugin-sdk/agents/runtime';

import type { PermissionMode } from '@/api/types';
import {
  ACP_TURN_STALLED_ISSUE_CODE,
  AcpTurnStallError,
} from '@/agent/acp/errors/acpTurnStallError';
import { createMutableApiSessionClientFixture } from '@/testkit/backends/sessionFixtures';
import { createTestMetadata } from '@/testkit/backends/sessionMetadata';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { MessageQueue2 } from './modeMessageQueue';
import {
  combinePermissionModeQueuedPrompts,
  type PermissionModeQueuedPrompt,
} from './permissions/queuedPrompt';
import { createNativeAgentSessionOperations } from './registry/engineRegistry/nativeAgentSession';
import { runPermissionModePromptLoop } from './runPermissionModePromptLoop';
import { createSessionProviderInputConsumer } from './session/input/sessionProviderInputConsumer';
import type { RuntimeTurnOperations, RuntimeTurnSessionOpenIntent } from './turns/runtimeTurnOperations';
import { createSessionProviderInputConsumerSessionAdapter } from './waitForNextPermissionModeMessage';

type RetirementScenario = 'flushed-tool-quota' | 'zero-event-stall';

describe('runPermissionModePromptLoop backend retirement with same-session native resume', () => {
  it.each<RetirementScenario>(['flushed-tool-quota', 'zero-event-stall'])(
    'retires the poisoned backend after %s and resumes the same native session on a fresh process for Turn 2',
    async (scenario) => {
      const preservedNativeSessionId = 'agy-native-session-1';
      const queue = new MessageQueue2<{ permissionMode: PermissionMode }, PermissionModeQueuedPrompt>(
        (mode) => mode.permissionMode,
        { batcher: combinePermissionModeQueuedPrompts },
      );
      queue.push({ text: 'Turn 1 prompt', localId: 'turn-1' }, { permissionMode: 'default' });

      const session = createMutableApiSessionClientFixture({
        sessionId: 'happier-session-1',
        metadata: createTestMetadata({ permissionMode: 'default', permissionModeUpdatedAt: 0 }),
        overrides: {
          enqueueSessionEventCommitted: async () => ({ persisted: true, delivered: false }),
          enqueueAgentMessageCommitted: async () => ({ persisted: true, delivered: false }),
          getLastObservedMessageSeq: () => 0,
          ensureMetadataSnapshot: async () => createTestMetadata({ permissionMode: 'default', permissionModeUpdatedAt: 0 }),
        },
      });
      const inputConsumer = createSessionProviderInputConsumer({
        messageQueue: queue,
        session: createSessionProviderInputConsumerSessionAdapter(session),
      });

      const processDispatches: Array<{ processIndex: number; text: string }> = [];
      const recoveryCalls: Array<{
        reason: string | undefined;
        intent: RuntimeTurnSessionOpenIntent | undefined;
      }> = [];
      const promptFailures: unknown[] = [];

      const createProcessOperations = (processIndex: number) => {
        const listeners = new Set<(event: AgentSessionRuntimeEvent) => void>();
        let sequence = 0;
        const emit = (event: AgentSessionRuntimeEvent) => {
          for (const listener of listeners) listener(event);
        };
        const nativeSession: AgentSessionRuntime = {
          async send(request) {
            processDispatches.push({ processIndex, text: request.input.text });
            if (processIndex === 1 && scenario === 'zero-event-stall') {
              queueMicrotask(() => {
                emit({
                  sequence: ++sequence,
                  sessionId: 'happier-session-1',
                  emittedAtMs: sequence,
                  kind: 'input-custody-unknown',
                  inputIds: request.inputIds,
                  issue: {
                    code: ACP_TURN_STALLED_ISSUE_CODE,
                    severity: 'error',
                    message: 'ACP turn stalled after 90000ms without provider events',
                    details: {
                      v: 1,
                      source: 'agent_session_error',
                      retireBackendProcess: true,
                      stallKind: 'no_provider_events',
                      timeoutMs: 90_000,
                    },
                  },
                });
              });
              return { status: 'admitted' };
            }

            if (processIndex === 1 && scenario === 'flushed-tool-quota') {
              queueMicrotask(() => {
                emit({
                  sequence: ++sequence,
                  sessionId: 'happier-session-1',
                  emittedAtMs: sequence,
                  kind: 'input-accepted',
                  inputIds: request.inputIds,
                  delivery: request.delivery,
                });
                emit({
                  sequence: ++sequence,
                  sessionId: 'happier-session-1',
                  emittedAtMs: sequence,
                  kind: 'turn-start',
                  turnId: request.delivery.turnId,
                  startedBy: 'host',
                });
                emit({
                  sequence: ++sequence,
                  sessionId: 'happier-session-1',
                  emittedAtMs: sequence,
                  kind: 'turn-failed',
                  turnId: request.delivery.turnId,
                  diagnostic: {
                    code: 'provider_usage_limit',
                    severity: 'error',
                    message: 'Usage limit reached',
                    details: {
                      v: 1,
                      source: 'usage_limit',
                      retireBackendProcess: true,
                      runtimeAuthClassification: {
                        kind: 'usage_limit',
                        limitCategory: 'usage_limit',
                        serviceId: 'happier.agent.antigravity/antigravity-account',
                        profileId: null,
                        groupId: null,
                        resetsAtMs: Date.parse('2026-12-28T23:30:00Z'),
                        retryAfterMs: 60_000,
                        quotaScope: 'account',
                        planType: null,
                        source: 'structured_provider_error',
                      },
                    },
                  },
                });
              });
              return { status: 'admitted' };
            }

            queueMicrotask(() => {
              emit({
                sequence: ++sequence,
                sessionId: 'happier-session-1',
                emittedAtMs: sequence,
                kind: 'input-accepted',
                inputIds: request.inputIds,
                delivery: request.delivery,
              });
              emit({
                sequence: ++sequence,
                sessionId: 'happier-session-1',
                emittedAtMs: sequence,
                kind: 'turn-start',
                turnId: request.delivery.turnId,
                startedBy: 'host',
              });
              emit({
                sequence: ++sequence,
                sessionId: 'happier-session-1',
                emittedAtMs: sequence,
                kind: 'turn-complete',
                turnId: request.delivery.turnId,
              });
            });
            return { status: 'admitted' };
          },
          watch(listener) {
            listeners.add(listener);
            return { dispose: () => { listeners.delete(listener); } };
          },
          dispose: async () => undefined,
        };

        return createNativeAgentSessionOperations(
          nativeSession,
          'happier-session-1',
          undefined,
          preservedNativeSessionId,
          undefined,
          undefined,
          undefined,
          {
            context: {} as AgentSessionRuntimeContext,
            cwd: '/repo',
            connectedAccounts: [],
            capabilities: { open: ['create', 'resume'], delivery: ['newTurn'], cancel: true },
            cancellation: { declared: true, cancel: async () => ({ status: 'notRunning' }) },
            configuration: { declared: false },
            compaction: { capability: null },
          },
        );
      };

      let activeProcessIndex = 1;
      let activeOps = createProcessOperations(activeProcessIndex);

      const runtime: RuntimeTurnOperations = {
        beginTurnLifecycle: () => activeOps.beginTurnLifecycle(),
        sendTurnPrompt: (prompt, meta) => activeOps.sendTurnPrompt(prompt, meta),
        steerInFlightTurn: (prompt, meta) => activeOps.steerInFlightTurn(prompt, meta),
        waitForTurnCompletion: (opts) => activeOps.waitForTurnCompletion(opts),
        subscribeRuntimeEvents: (listener) => activeOps.subscribeRuntimeEvents(listener),
        cancelTurn: () => activeOps.cancelTurn(),
        readSessionIdentity: () => activeOps.readSessionIdentity(),
        updateSessionRuntimeConfig: (config) => activeOps.updateSessionRuntimeConfig(config),
        resetOrDisposeRuntime: async (reason, nextSessionOpenIntent) => {
          recoveryCalls.push({ reason, intent: nextSessionOpenIntent });
          await inputConsumer.enforceProviderInputAdmission({
            kind: 'action_required',
            reason: 'generation_pending',
            serviceId: 'host-runtime',
            groupId: 'primary-runtime',
            epochId: `replacement-${activeProcessIndex + 1}`,
          });
          await activeOps.resetOrDisposeRuntime(reason, nextSessionOpenIntent);
          if (nextSessionOpenIntent) {
            activeProcessIndex += 1;
            activeOps = createProcessOperations(activeProcessIndex);
            await inputConsumer.clearProviderInputAdmission({
              serviceId: 'host-runtime',
              groupId: 'primary-runtime',
              epochId: `replacement-${activeProcessIndex}`,
            });
          }
        },
      };

      const abort = new AbortController();
      let readyCount = 0;

      const loop = runPermissionModePromptLoop({
        providerName: 'Antigravity',
        agentMessageType: 'codex',
        explicitPermissionMode: undefined,
        session,
        messageQueue: queue,
        inputConsumer,
        permissionHandler: { setPermissionMode: vi.fn(), reset: vi.fn() },
        runtime,
        createOverrideSynchronizer: () => ({
          syncFromMetadata: () => undefined,
          flushPendingAfterStart: async () => undefined,
        }),
        messageBuffer: new MessageBuffer(),
        shouldExit: () => abort.signal.aborted,
        getAbortSignal: () => abort.signal,
        keepAlive: vi.fn(),
        setThinking: vi.fn(),
        onPromptFailure: (error) => {
          promptFailures.push(error);
        },
        sendReady: async () => {
          readyCount += 1;
          // Enqueue Turn 2 from sendReady (matching the Turn 1 -> ready -> Turn 2 restart contract).
          if (readyCount === 1) {
            queue.push({ text: 'Turn 2 prompt', localId: 'turn-2' }, { permissionMode: 'default' });
          } else {
            abort.abort();
          }
        },
        currentPermissionModeUpdatedAt: 0,
        setCurrentPermissionMode: vi.fn(),
        setCurrentPermissionModeUpdatedAt: vi.fn(),
        formatPromptErrorMessage: String,
        registerProviderAcceptedEffect: () => undefined,
      });

      try {
        await loop;
        expect(recoveryCalls).toEqual([
          {
            reason: 'runtime_recovery',
            intent: {
              kind: 'resume',
              providerSessionId: preservedNativeSessionId,
              importHistory: false,
            },
          },
        ]);
        expect(processDispatches).toEqual([
          { processIndex: 1, text: 'Turn 1 prompt' },
          { processIndex: 2, text: 'Turn 2 prompt' },
        ]);
        expect(readyCount).toBe(2);
        if (scenario === 'zero-event-stall') {
          expect(promptFailures).toHaveLength(1);
          expect(promptFailures[0]).toBeInstanceOf(AcpTurnStallError);
        }
      } finally {
        abort.abort();
        await activeOps.resetOrDisposeRuntime();
        await loop.catch(() => undefined);
      }
    },
  );
});
