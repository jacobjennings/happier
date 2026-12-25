import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrackedSession } from '@/daemon/types';
import type { SpawnSessionOptions } from '@/rpc/handlers/registerSessionHandlers';
import type { Credentials } from '@/persistence';
import { createRestartCompletionWaiters } from '@/daemon/plannedRunnerRestart/completionWaiters';
import { requestPlannedRunnerRestart } from '@/daemon/plannedRunnerRestart/requestPlannedRunnerRestart';
import { resolveSessionRunnerActivityDisabledReason } from '@/daemon/sessionRunnerRuntime/resolveActivityDisabledReason';
import { applyDaemonConnectedServiceTurnLifecycle } from './applyDaemonConnectedServiceTurnLifecycle';
import { createConnectedServiceSwitchDeferralQueue } from './sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import { requestConnectedServiceSessionRestartSignal } from './sessionAuthSwitch/requestConnectedServiceSessionRestartSignal';
import { createConnectedServiceContinuationMessageDispatcher } from './continuation/createConnectedServiceContinuationMessageDispatcher';
import { continueAfterForcedAuthUpdateRestart } from './refresh/continueAfterForcedAuthUpdateRestart';

function createTrackedSession(overrides: Partial<TrackedSession> = {}): TrackedSession {
  return {
    startedBy: 'daemon',
    pid: 4242,
    happySessionId: 'sess-1',
    processCommandHash: 'hash-1',
    spawnOptions: {
      directory: '/tmp/workspace',
      backendTarget: { kind: 'builtInAgent', agentId: 'claude' },
      resume: 'claude-thread-1',
    } satisfies SpawnSessionOptions,
    ...overrides,
  };
}

const dummyCredentials: Credentials = {
  token: 'happy-token',
  encryption: { type: 'legacy', secret: new Uint8Array(32).fill(7) },
};

describe('applyDaemonConnectedServiceTurnLifecycle ordering with planned runner restart', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('treats a matching terminal event admitted before signal admission as a clean boundary even while the marker write is held', async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const emitSessionEvent = vi.fn();
    const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
      ok: true as const,
      sessionId: 'sess-1',
      localId: input.localId ?? 'local-1',
      waited: false,
    }));
    const dispatcher = createConnectedServiceContinuationMessageDispatcher({
      credentials: dummyCredentials,
      sendMessage,
    });
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 1_000,
      disableDeferral: false,
      emitSessionEvent,
    });
    const tracked = createTrackedSession();
    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const restartRequestedPids = new Set<number>();
    const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });

    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      turnId: 'turn-held-marker-1',
      updateSessionMarkerActiveTurn: async () => true,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: 'turn-held-marker-1' },
      deferralAccepted: true,
    });
    expect(tracked.activeTurnId).toBe('turn-held-marker-1');

    const restartPromise = (async () => {
      const restart = await requestPlannedRunnerRestart({
        sessionId: 'sess-1',
        tracked,
        reason: 'connected_service_switch',
        deferral: {
          kind: 'connected_service_switch',
          source: 'automatic',
          policy: 'defer_until_turn_boundary',
          target: { serviceId: 'antigravity', profileId: 'default', groupId: 'default', generation: 1 },
          deferralTimeoutMs: 1_000,
          turnDeferralQueue: queue,
        },
        completionWaiters,
        awaitCompletion: true,
        restartRequestedPids,
        pidToTrackedSession,
        isProcessSafeToSignal: async () => true,
        canSignal: () => resolveSessionRunnerActivityDisabledReason('sess-1', {
          isTurnInProgress: (id) => queue.isTurnInFlight(id),
        }) ?? true,
        requestSignal: ({ runnerPid, shouldSignal, onSignalFailure, onProcessAlreadyMissing }) =>
          requestConnectedServiceSessionRestartSignal({
            pid: runnerPid,
            delayMs: 500,
            shouldSignal,
            onSignalFailure,
            onProcessAlreadyMissing,
          }),
        logDebug: () => {},
      });
      if (restart.signaled && restart.interruptedTurn) {
        await continueAfterForcedAuthUpdateRestart({
          sessionId: 'sess-1',
          previousPid: tracked.pid,
          trigger: 'reconnect_propagation',
          interruptedLiveTurn: true,
          interruptedOriginId: restart.interruptedTurn.originId,
          completion: restart.completion,
          resolveResumePromptMode: async () => 'standard',
          readCustomResumePrompt: () => null,
          enqueueContinuation: (params) => dispatcher.enqueueInterruptedOriginContinuation(params),
        });
      }
      return restart;
    })();

    // Deferral timer expires at 1_000ms; signal admission waits 500ms.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(kill).not.toHaveBeenCalled();
    expect(queue.getTurnLifecycleState('sess-1').forcedSwitchInterruptedLiveTurn).toBe(true);

    // Exact assistant_message_end arrives before signal admission, but its marker write is held.
    let releaseMarkerWrite!: (updated: boolean) => void;
    const heldMarkerWrite = new Promise<boolean>((resolve) => {
      releaseMarkerWrite = resolve;
    });
    const terminalPromise = applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-held-marker-1',
      updateSessionMarkerActiveTurn: async () => await heldMarkerWrite,
    });

    // Even before the marker write resolves (and while tracked.activeTurnId is still set),
    // the queue must already reflect the clean turn boundary.
    expect(tracked.activeTurnId).toBe('turn-held-marker-1');
    expect(queue.getTurnLifecycleState('sess-1')).toMatchObject({
      inFlight: false,
      lastEvent: 'assistant_message_end',
      forcedSwitchInterruptedLiveTurn: false,
    });

    // Advance past signal admission while the marker write is STILL held.
    await vi.advanceTimersByTimeAsync(500);
    expect(kill).toHaveBeenCalledTimes(1);

    queue.cancelSession('sess-1', 'session_restarting');
    completionWaiters.settle('sess-1', tracked.pid, { ok: true, next: { pid: tracked.pid + 1 } });

    const restartResult = await restartPromise;
    expect(restartResult).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: tracked.pid + 1 } },
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'proceeded',
    }));
    expect(emitSessionEvent).not.toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
    }));

    releaseMarkerWrite(true);
    await expect(terminalPromise).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: null },
      deferralAccepted: true,
    });
    expect(tracked.activeTurnId).toBeUndefined();
  });

  it('records completed_at_boundary with no replay when a same-turn provider task_started arrives after the wait timer and finishes before admission', async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const emitSessionEvent = vi.fn();
    const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
      ok: true as const,
      sessionId: 'sess-1',
      localId: input.localId ?? 'local-1',
      waited: false,
    }));
    const dispatcher = createConnectedServiceContinuationMessageDispatcher({
      credentials: dummyCredentials,
      sendMessage,
    });
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 1_000,
      disableDeferral: false,
      emitSessionEvent,
    });
    const tracked = createTrackedSession();
    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const restartRequestedPids = new Set<number>();
    const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });

    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      turnId: 'turn-same-1',
      updateSessionMarkerActiveTurn: async () => true,
    });

    const restartPromise = (async () => {
      const restart = await requestPlannedRunnerRestart({
        sessionId: 'sess-1',
        tracked,
        reason: 'connected_service_switch',
        deferral: {
          kind: 'connected_service_switch',
          source: 'automatic',
          policy: 'defer_until_turn_boundary',
          target: { serviceId: 'antigravity', profileId: 'default', groupId: 'default', generation: 1 },
          deferralTimeoutMs: 1_000,
          turnDeferralQueue: queue,
        },
        completionWaiters,
        awaitCompletion: true,
        restartRequestedPids,
        pidToTrackedSession,
        isProcessSafeToSignal: async () => true,
        canSignal: () => resolveSessionRunnerActivityDisabledReason('sess-1', {
          isTurnInProgress: (id) => queue.isTurnInFlight(id),
        }) ?? true,
        requestSignal: ({ runnerPid, shouldSignal, onSignalFailure, onProcessAlreadyMissing }) =>
          requestConnectedServiceSessionRestartSignal({
            pid: runnerPid,
            delayMs: 500,
            shouldSignal,
            onSignalFailure,
            onProcessAlreadyMissing,
          }),
        logDebug: () => {},
      });
      if (restart.signaled && restart.interruptedTurn) {
        await continueAfterForcedAuthUpdateRestart({
          sessionId: 'sess-1',
          previousPid: tracked.pid,
          trigger: 'reconnect_propagation',
          interruptedLiveTurn: true,
          interruptedOriginId: restart.interruptedTurn.originId,
          completion: restart.completion,
          resolveResumePromptMode: async () => 'standard',
          readCustomResumePrompt: () => null,
          enqueueContinuation: (params) => dispatcher.enqueueInterruptedOriginContinuation(params),
        });
      }
      return restart;
    })();

    // Deferral timer expires while only prompt_or_steer has arrived.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(kill).not.toHaveBeenCalled();

    // Provider task_started arrives carrying the same turn ID (beginTurnSync reused the active turn).
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'task_started',
      turnId: 'turn-same-1',
      updateSessionMarkerActiveTurn: async () => true,
    });
    expect(queue.getTurnLifecycleState('sess-1')).toMatchObject({
      inFlight: false,
      hasProviderActivityThisTurn: true,
      forcedSwitchInterruptedLiveTurn: true,
    });

    // Matching terminal arrives before signal admission (with held marker write too).
    let releaseMarkerWrite!: (updated: boolean) => void;
    const heldMarkerWrite = new Promise<boolean>((resolve) => {
      releaseMarkerWrite = resolve;
    });
    const terminalPromise = applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-same-1',
      updateSessionMarkerActiveTurn: async () => await heldMarkerWrite,
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(kill).toHaveBeenCalledTimes(1);

    queue.cancelSession('sess-1', 'session_restarting');
    completionWaiters.settle('sess-1', tracked.pid, { ok: true, next: { pid: tracked.pid + 1 } });

    const restartResult = await restartPromise;
    expect(restartResult).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: tracked.pid + 1 } },
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'proceeded',
    }));
    expect(emitSessionEvent).not.toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
    }));

    releaseMarkerWrite(true);
    await terminalPromise;
  });

  it.each([
    { kind: 'identified', turnId: 'turn-live-1' },
    { kind: 'legacy ID-less', turnId: undefined },
  ])('records one interruption and continuation for an $kind live turn while rejecting stale terminals', async ({ turnId }) => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const emitSessionEvent = vi.fn();
    const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
      ok: true as const,
      sessionId: 'sess-1',
      localId: input.localId ?? 'local-1',
      waited: false,
    }));
    const dispatcher = createConnectedServiceContinuationMessageDispatcher({
      credentials: dummyCredentials,
      sendMessage,
    });
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 1_000,
      disableDeferral: false,
      emitSessionEvent,
    });
    const tracked = createTrackedSession({ activeTurnId: 'turn-stale-0' });
    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const restartRequestedPids = new Set<number>();
    const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });
    // Keep the persisted origin stale through the genuine live-turn signal.
    const updateSessionMarkerActiveTurn = vi.fn(async () => false);

    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-stale-0',
      updateSessionMarkerActiveTurn,
    });
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      ...(turnId ? { turnId } : {}),
      updateSessionMarkerActiveTurn,
    });

    let signalCancellationAccepted = false;
    kill.mockImplementationOnce(() => {
      signalCancellationAccepted = queue.recordTurnLifecycleEvent({
        sessionId: 'sess-1',
        ...(turnId ? { turnId } : {}),
        event: 'turn_cancelled',
      });
      return true;
    });

    const restartPromise = (async () => {
      const restart = await requestPlannedRunnerRestart({
        sessionId: 'sess-1',
        tracked,
        reason: 'connected_service_switch',
        deferral: {
          kind: 'connected_service_switch',
          source: 'automatic',
          policy: 'defer_until_turn_boundary',
          target: { serviceId: 'antigravity', profileId: 'default', groupId: 'default', generation: 1 },
          deferralTimeoutMs: 1_000,
          turnDeferralQueue: queue,
        },
        completionWaiters,
        awaitCompletion: true,
        restartRequestedPids,
        pidToTrackedSession,
        isProcessSafeToSignal: async () => true,
        canSignal: () => resolveSessionRunnerActivityDisabledReason('sess-1', {
          isTurnInProgress: (id) => queue.isTurnInFlight(id),
        }) ?? true,
        requestSignal: ({ runnerPid, shouldSignal, onSignalFailure, onProcessAlreadyMissing }) =>
          requestConnectedServiceSessionRestartSignal({
            pid: runnerPid,
            delayMs: 500,
            shouldSignal,
            onSignalFailure,
            onProcessAlreadyMissing,
          }),
        logDebug: () => {},
      });
      if (restart.signaled && restart.interruptedTurn) {
        await continueAfterForcedAuthUpdateRestart({
          sessionId: 'sess-1',
          previousPid: tracked.pid,
          trigger: 'reconnect_propagation',
          interruptedLiveTurn: true,
          interruptedOriginId: restart.interruptedTurn.originId,
          completion: restart.completion,
          resolveResumePromptMode: async () => 'standard',
          readCustomResumePrompt: () => null,
          enqueueContinuation: (params) => dispatcher.enqueueInterruptedOriginContinuation(params),
        });
      }
      return restart;
    })();

    await vi.advanceTimersByTimeAsync(1_000);

    // Same-turn provider start arrives after timeout; forced switch remains eligible to signal.
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'task_started',
      ...(turnId ? { turnId } : {}),
      updateSessionMarkerActiveTurn,
    });

    // Stale terminal from an older turn must be rejected and must not clear the provisional boundary.
    updateSessionMarkerActiveTurn.mockClear();
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-stale-0',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: turnId ?? null },
      deferralAccepted: false,
    });
    expect(updateSessionMarkerActiveTurn).not.toHaveBeenCalled();
    expect(tracked.activeTurnId).toBe('turn-stale-0');

    // Signal admission commits the genuine interruption and signals the runner.
    await vi.advanceTimersByTimeAsync(500);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(signalCancellationAccepted).toBe(true);
    expect(queue.getTurnLifecycleState('sess-1')).toMatchObject({
      inFlight: false,
      lastEvent: 'turn_cancelled',
      forcedSwitchInterruptedLiveTurn: true,
    });

    queue.cancelSession('sess-1', 'session_restarting');
    completionWaiters.settle('sess-1', tracked.pid, { ok: true, next: { pid: tracked.pid + 1 } });

    const restartResult = await restartPromise;
    expect(restartResult).toEqual({
      signaled: true,
      interruptedTurn: { originId: turnId ?? null },
      completion: { ok: true, next: { pid: tracked.pid + 1 } },
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
      outcome: 'proceeded',
    }));
  });

  it('rejects stale terminal events against a newer live turn even when marker persistence failed or is held, and resolves a fast end after a held start marker write', async () => {
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 1_000,
      disableDeferral: false,
    });
    const tracked = createTrackedSession();
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);

    // 1. Newer turn starts while marker persistence fails (tracked still holds turn-old).
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      turnId: 'turn-old',
      updateSessionMarkerActiveTurn,
    });
    updateSessionMarkerActiveTurn.mockResolvedValueOnce(false);
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      turnId: 'turn-new',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_marker_not_updated', activeTurnId: 'turn-old' },
      deferralAccepted: true,
    });
    expect(tracked.activeTurnId).toBe('turn-old');

    // Stale terminal for turn-old must be rejected and leave turn-new live.
    updateSessionMarkerActiveTurn.mockClear();
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-old',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: 'turn-new' },
      deferralAccepted: false,
    });
    expect(updateSessionMarkerActiveTurn).not.toHaveBeenCalled();
    expect(queue.isTurnInFlight('sess-1')).toBe(true);
    expect(queue.getActiveTurnId('sess-1')).toBe('turn-new');

    // Matching terminal for turn-new clears both queue and marker.
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-new',
      updateSessionMarkerActiveTurn,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: null },
      deferralAccepted: true,
    });
    expect(queue.isTurnInFlight('sess-1')).toBe(false);
    expect(tracked.activeTurnId).toBeUndefined();

    // 2. Fast terminal event arriving while its own start marker write is still held clears tracked.activeTurnId once both settle.
    let releaseStartWrite!: (updated: boolean) => void;
    let releaseEndWrite!: (updated: boolean) => void;
    const startWrite = new Promise<boolean>((resolve) => { releaseStartWrite = resolve; });
    const endWrite = new Promise<boolean>((resolve) => { releaseEndWrite = resolve; });

    const startPromise = applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      turnId: 'turn-fast',
      updateSessionMarkerActiveTurn: async () => await startWrite,
    });
    const endPromise = applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-fast',
      updateSessionMarkerActiveTurn: async () => await endWrite,
    });

    expect(queue.isTurnInFlight('sess-1')).toBe(false);
    releaseStartWrite(true);
    await expect(startPromise).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: 'turn-fast' },
      deferralAccepted: true,
    });
    expect(tracked.activeTurnId).toBe('turn-fast');

    releaseEndWrite(true);
    await expect(endPromise).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: null },
      deferralAccepted: true,
    });
    expect(tracked.activeTurnId).toBeUndefined();
  });

  it('protects deferred restarts during Pending admission against delayed earlier terminals and releases once on new turn end or cancellation', async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const emitSessionEvent = vi.fn();
    const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
      ok: true as const,
      sessionId: 'sess-1',
      localId: input.localId ?? 'local-1',
      waited: false,
    }));
    const dispatcher = createConnectedServiceContinuationMessageDispatcher({
      credentials: dummyCredentials,
      sendMessage,
    });
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 10_000,
      pendingAdmissionTimeoutMs: 5_000,
      disableDeferral: false,
      emitSessionEvent,
    });
    const tracked = createTrackedSession();
    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const restartRequestedPids = new Set<number>();
    const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });

    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => true,
    });
    expect(tracked.activeTurnId).toBe('turn-A');

    const restartPromise = requestPlannedRunnerRestart({
      sessionId: 'sess-1',
      tracked,
      reason: 'connected_service_switch',
      deferral: {
        kind: 'connected_service_switch',
        source: 'automatic',
        policy: 'defer_until_turn_boundary',
        target: { serviceId: 'antigravity', profileId: 'default', groupId: 'default', generation: 1 },
        deferralTimeoutMs: null,
        turnDeferralQueue: queue,
      },
      completionWaiters,
      awaitCompletion: true,
      restartRequestedPids,
      pidToTrackedSession,
      isProcessSafeToSignal: async () => true,
      canSignal: () => resolveSessionRunnerActivityDisabledReason('sess-1', {
        isTurnInProgress: (id) => queue.isTurnInFlight(id),
      }) ?? true,
      requestSignal: ({ runnerPid, shouldSignal, onSignalFailure, onProcessAlreadyMissing }) =>
        requestConnectedServiceSessionRestartSignal({
          pid: runnerPid,
          delayMs: 0,
          shouldSignal,
          onSignalFailure,
          onProcessAlreadyMissing,
        }),
      logDebug: () => {},
    });

    // Pending admits the next prompt while the runner already closed Turn A locally (activeTurnId: null).
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      hasRequestedAction: true,
      activeTurnId: null,
      updateSessionMarkerActiveTurn: async () => true,
    });

    // Delayed Turn A exact terminal clears stale disk custody without releasing the waiting restart.
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-A',
      updateSessionMarkerActiveTurn: async () => true,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: null },
      deferralAccepted: false,
    });
    expect(tracked.activeTurnId).toBeUndefined();
    expect(queue.isTurnInFlight('sess-1')).toBe(true);
    expect(kill).not.toHaveBeenCalled();

    // New Turn B starts and finishes -> releases the deferred restart once.
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn: async () => true,
    });
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'assistant_message_end',
      turnId: 'turn-B',
      updateSessionMarkerActiveTurn: async () => true,
    })).resolves.toEqual({
      trackedTurnResult: { status: 'recorded', activeTurnId: null },
      deferralAccepted: true,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(kill).toHaveBeenCalledTimes(1);
    queue.cancelSession('sess-1', 'session_restarting');
    completionWaiters.settle('sess-1', tracked.pid, { ok: true, next: { pid: tracked.pid + 1 } });
    const restart = await restartPromise;
    expect(restart).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: tracked.pid + 1 } },
    });
    expect(sendMessage).not.toHaveBeenCalled();

    // Cancelled Pending admission releases without claiming a live-turn interruption.
    kill.mockClear();
    const tracked2 = createTrackedSession({ pid: 4243 });
    pidToTrackedSession.set(tracked2.pid, tracked2);
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked2],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'prompt_or_steer',
      hasRequestedAction: true,
      activeTurnId: null,
      updateSessionMarkerActiveTurn: async () => true,
    });
    const cancelRestartPromise = (async () => {
      const res = await requestPlannedRunnerRestart({
        sessionId: 'sess-1',
        tracked: tracked2,
        reason: 'connected_service_switch',
        deferral: {
          kind: 'connected_service_switch',
          source: 'automatic',
          policy: 'defer_until_turn_boundary',
          target: { serviceId: 'antigravity', profileId: 'default', groupId: 'default', generation: 2 },
          deferralTimeoutMs: null,
          turnDeferralQueue: queue,
        },
        completionWaiters,
        awaitCompletion: true,
        restartRequestedPids,
        pidToTrackedSession,
        isProcessSafeToSignal: async () => true,
        canSignal: () => resolveSessionRunnerActivityDisabledReason('sess-1', {
          isTurnInProgress: (id) => queue.isTurnInFlight(id),
        }) ?? true,
        requestSignal: ({ runnerPid, shouldSignal, onSignalFailure, onProcessAlreadyMissing }) =>
          requestConnectedServiceSessionRestartSignal({
            pid: runnerPid,
            delayMs: 0,
            shouldSignal,
            onSignalFailure,
            onProcessAlreadyMissing,
          }),
        logDebug: () => {},
      });
      if (res.signaled && res.interruptedTurn) {
        await continueAfterForcedAuthUpdateRestart({
          sessionId: 'sess-1',
          previousPid: tracked2.pid,
          trigger: 'reconnect_propagation',
          interruptedLiveTurn: true,
          interruptedOriginId: res.interruptedTurn.originId,
          completion: res.completion,
          resolveResumePromptMode: async () => 'standard',
          readCustomResumePrompt: () => null,
          enqueueContinuation: (params) => dispatcher.enqueueInterruptedOriginContinuation(params),
        });
      }
      return res;
    })();
    await expect(applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked2],
      turnDeferralQueue: queue,
      sessionId: 'sess-1',
      event: 'turn_cancelled',
      hasRequestedAction: true,
      activeTurnId: null,
      updateSessionMarkerActiveTurn: async () => true,
    })).resolves.toMatchObject({ deferralAccepted: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(kill).toHaveBeenCalledTimes(1);
    queue.cancelSession('sess-1', 'session_restarting');
    completionWaiters.settle('sess-1', tracked2.pid, { ok: true, next: { pid: tracked2.pid + 1 } });
    await expect(cancelRestartPromise).resolves.toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: tracked2.pid + 1 } },
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
