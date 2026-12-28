import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Credentials } from '@/persistence';
import type { TrackedSession } from '@/daemon/types';
import { createRestartCompletionWaiters } from '@/daemon/plannedRunnerRestart/completionWaiters';
import { requestPlannedRunnerRestart } from '@/daemon/plannedRunnerRestart/requestPlannedRunnerRestart';
import { applyDaemonConnectedServiceTurnLifecycle } from '../applyDaemonConnectedServiceTurnLifecycle';
import { createConnectedServiceContinuationMessageDispatcher } from '../continuation/createConnectedServiceContinuationMessageDispatcher';
import { createConnectedServiceSwitchDeferralQueue } from '../sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import { continueAfterForcedAuthUpdateRestart } from './continueAfterForcedAuthUpdateRestart';

function createTrackedSession(overrides: Partial<TrackedSession> = {}): TrackedSession {
  return {
    startedBy: 'daemon',
    pid: 697882,
    happySessionId: 'cmy2731xe2akmpc4z0iglqhbx',
    activeTurnId: 'session-turn:active-1',
    processCommandHash: 'hash-1',
    processInstanceFingerprint: 'fp-1',
    ...overrides,
  };
}

const dummyCredentials: Credentials = {
  token: 'happy-token',
  encryption: { type: 'legacy', secret: new Uint8Array(32).fill(5) },
};

describe('continueAfterForcedAuthUpdateRestart (refresh & reconnect deferral + forced continuation)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits past 60s for a true turn boundary on refresh_triggered_restart and reconnect_propagation without dispatching continuation', async () => {
    vi.useFakeTimers();
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });
    const tracked = createTrackedSession();
    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const restartRequestedPids = new Set<number>();
    const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 30_000 });
    const requestSignal = vi.fn(async ({ shouldSignal }: Readonly<{ shouldSignal: () => boolean | Promise<boolean> }>) => ({
      status: await shouldSignal() ? 'requested' as const : 'skipped_stale_owner' as const,
    }));
    const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
      ok: true as const,
      sessionId: tracked.happySessionId!,
      localId: input.localId ?? 'local-1',
      waited: false,
    }));
    const dispatcher = createConnectedServiceContinuationMessageDispatcher({
      credentials: dummyCredentials,
      sendMessage,
    });

    queue.recordTurnLifecycleEvent({ sessionId: tracked.happySessionId!, event: 'prompt_or_steer' });

    const runRefreshRestart = async (trigger: 'refresh_triggered_restart' | 'reconnect_propagation') => {
      const restart = await requestPlannedRunnerRestart({
        sessionId: tracked.happySessionId!,
        tracked,
        reason: 'connected_service_switch',
        deferral: {
          kind: 'connected_service_switch',
          source: 'automatic',
          policy: 'defer_until_turn_boundary',
          target: { serviceId: 'antigravity', profileId: 'default', groupId: '', generation: 0 },
          deferralTimeoutMs: null,
          turnDeferralQueue: queue,
        },
        restartRequestedPids,
        completionWaiters,
        awaitCompletion: true,
        pidToTrackedSession,
        requestSignal,
        isProcessSafeToSignal: async () => true,
        logDebug: () => {},
      });
      if (restart.signaled && restart.interruptedTurn) {
        await continueAfterForcedAuthUpdateRestart({
          sessionId: tracked.happySessionId!,
          previousPid: tracked.pid,
          trigger,
          interruptedLiveTurn: true,
          interruptedOriginId: restart.interruptedTurn.originId,
          completion: restart.completion,
          resolveResumePromptMode: async () => 'standard',
          readCustomResumePrompt: () => null,
          enqueueContinuation: (params) => dispatcher.enqueueInterruptedOriginContinuation(params),
        });
      }
      return restart;
    };

    const first = runRefreshRestart('reconnect_propagation');
    const second = runRefreshRestart('refresh_triggered_restart');

    // Long working turn (> 60s, e.g. 5 minutes) must NOT be aborted by the 60s manual switch timer.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(requestSignal).not.toHaveBeenCalled();

    // True turn boundary arrives -> single planned restart signals cleanly.
    queue.recordTurnLifecycleEvent({ sessionId: tracked.happySessionId!, event: 'assistant_message_end' });
    await vi.waitFor(() => expect(requestSignal).toHaveBeenCalledTimes(1));

    // Daemon clears turn state during respawn exit handling, then completes respawn.
    queue.cancelSession(tracked.happySessionId!, 'session_restarting');
    completionWaiters.settle(tracked.happySessionId!, tracked.pid, {
      ok: true,
      next: { pid: 700101 },
    });

    const [res1, res2] = await Promise.all([first, second]);
    expect(res1.signaled).toBe(true);
    expect(res2.signaled).toBe(true);
    expect(res1.interruptedTurn).toBeUndefined();
    expect(res2.interruptedTurn).toBeUndefined();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('dispatches continuation exactly once when a forced refresh/reconnect restart interrupts a live turn (even when coalesced and after cancelSession clears turn state)', async () => {
    vi.useFakeTimers();
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });
    const tracked = createTrackedSession({ pid: 722553, activeTurnId: 'session-turn:working-1' });
    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const restartRequestedPids = new Set<number>();
    const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 30_000 });
    const requestSignal = vi.fn(async ({ shouldSignal }: Readonly<{ shouldSignal: () => boolean | Promise<boolean> }>) => ({
      status: await shouldSignal() ? 'requested' as const : 'skipped_stale_owner' as const,
    }));
    const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
      ok: true as const,
      sessionId: tracked.happySessionId!,
      localId: input.localId ?? 'local-1',
      waited: false,
    }));
    const dispatcher = createConnectedServiceContinuationMessageDispatcher({
      credentials: dummyCredentials,
      sendMessage,
    });
    const enqueueContinuation = vi.fn(
      (params: Parameters<typeof dispatcher.enqueueInterruptedOriginContinuation>[0]) =>
        dispatcher.enqueueInterruptedOriginContinuation(params),
    );
    const updateSessionMarkerActiveTurn = vi.fn(async () => true);

    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: tracked.happySessionId!,
      event: 'prompt_or_steer',
      hasRequestedAction: true,
      updateSessionMarkerActiveTurn,
    });

    const runForcedRestart = async (trigger: 'refresh_triggered_restart' | 'reconnect_propagation') => {
      const restart = await requestPlannedRunnerRestart({
        sessionId: tracked.happySessionId!,
        tracked,
        reason: 'connected_service_switch',
        deferral: {
          kind: 'connected_service_switch',
          source: 'automatic',
          policy: 'defer_until_turn_boundary',
          target: { serviceId: 'antigravity', profileId: 'default', groupId: '', generation: 0 },
          deferralTimeoutMs: 10_000,
          turnDeferralQueue: queue,
        },
        restartRequestedPids,
        completionWaiters,
        awaitCompletion: true,
        pidToTrackedSession,
        requestSignal,
        isProcessSafeToSignal: async () => true,
        logDebug: () => {},
      });
      const continuation = restart.signaled && restart.interruptedTurn
        ? await continueAfterForcedAuthUpdateRestart({
            sessionId: tracked.happySessionId!,
            previousPid: tracked.pid,
            trigger,
            interruptedLiveTurn: true,
            interruptedOriginId: restart.interruptedTurn.originId,
            completion: restart.completion,
            resolveResumePromptMode: async () => 'standard',
            readCustomResumePrompt: () => null,
            enqueueContinuation,
          })
        : null;
      return { restart, continuation };
    };

    const primary = runForcedRestart('refresh_triggered_restart');
    const coalesced = runForcedRestart('reconnect_propagation');

    // The daemon receives the exact turn identity through canonical turn-lifecycle custody after
    // prompt admission and restart deferral.
    await applyDaemonConnectedServiceTurnLifecycle({
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId: tracked.happySessionId!,
      event: 'task_started',
      turnId: 'session-turn:working-2',
      updateSessionMarkerActiveTurn,
    });

    // Explicit forced timeout expires while the turn is still in flight.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(requestSignal).toHaveBeenCalledTimes(1));

    // Mimic onChildExited: wipe deferral turn state and tracked.activeTurnId before respawn settles.
    delete tracked.activeTurnId;
    queue.cancelSession(tracked.happySessionId!, 'session_restarting');
    expect(queue.getTurnLifecycleState(tracked.happySessionId!).forcedSwitchInterruptedLiveTurn).toBe(false);
    expect(queue.getActiveTurnId(tracked.happySessionId!)).toBeNull();

    // Respawn succeeds -> continuation must dispatch exactly once (never duplicating the original prompt).
    completionWaiters.settle(tracked.happySessionId!, tracked.pid, {
      ok: true,
      next: { pid: 725999 },
    });

    const [primaryResult, coalescedResult] = await Promise.all([primary, coalesced]);
    expect(primaryResult.restart).toEqual({
      signaled: true,
      interruptedTurn: { originId: 'session-turn:working-2' },
      completion: { ok: true, next: { pid: 725999 } },
    });
    expect(coalescedResult.restart).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: 725999 } },
    });
    expect(primaryResult.continuation).toMatchObject({
      status: 'enqueued',
      attemptId: 'forced-restart:refresh_triggered_restart:722553',
      interruptedOriginId: 'session-turn:working-2',
      localId: expect.stringMatching(/^connected-service-continuation:/),
    });
    expect(coalescedResult.continuation).toBeNull();

    expect(enqueueContinuation).toHaveBeenCalledTimes(1);
    expect(enqueueContinuation).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: tracked.happySessionId,
      attemptId: 'forced-restart:refresh_triggered_restart:722553',
      interruptedOriginId: 'session-turn:working-2',
      interruption: 'forced_turn_cancelled',
    }));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      idOrPrefix: tracked.happySessionId,
      localId: primaryResult.continuation?.localId,
      message: 'Continue where you left off',
      pendingAdmissionMode: 'continuation_if_no_queued_user_input',
      resumeInactiveSession: false,
    }));
  });

  it('keeps live queue turn custody over a stale persisted marker so missing or newer turn identities are not misattributed and continuation dispatches once', async () => {
    vi.useFakeTimers();

    const runWithStaleMarker = async (liveTurnId: string | undefined) => {
      const queue = createConnectedServiceSwitchDeferralQueue({
        timeoutMs: 60_000,
        disableDeferral: false,
      });
      const tracked = createTrackedSession({ pid: 733100, activeTurnId: 'session-turn:stale-0' });
      const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
      const restartRequestedPids = new Set<number>();
      const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 30_000 });
      const requestSignal = vi.fn(async ({ shouldSignal }: Readonly<{ shouldSignal: () => boolean | Promise<boolean> }>) => ({
        status: await shouldSignal() ? 'requested' as const : 'skipped_stale_owner' as const,
      }));
      const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
        ok: true as const,
        sessionId: tracked.happySessionId!,
        localId: input.localId ?? 'local-1',
        waited: false,
      }));
      const dispatcher = createConnectedServiceContinuationMessageDispatcher({
        credentials: dummyCredentials,
        sendMessage,
      });
      const enqueueContinuation = vi.fn(
        (params: Parameters<typeof dispatcher.enqueueInterruptedOriginContinuation>[0]) =>
          dispatcher.enqueueInterruptedOriginContinuation(params),
      );
      // Persist failures keep tracked.activeTurnId stuck at the finished turn's marker.
      const updateSessionMarkerActiveTurn = vi.fn(async () => false);

      await applyDaemonConnectedServiceTurnLifecycle({
        trackedSessions: [tracked],
        turnDeferralQueue: queue,
        sessionId: tracked.happySessionId!,
        event: 'assistant_message_end',
        turnId: 'session-turn:stale-0',
        updateSessionMarkerActiveTurn,
      });
      await applyDaemonConnectedServiceTurnLifecycle({
        trackedSessions: [tracked],
        turnDeferralQueue: queue,
        sessionId: tracked.happySessionId!,
        event: 'prompt_or_steer',
        hasRequestedAction: true,
        updateSessionMarkerActiveTurn,
      });

      const runForcedRestart = async (trigger: 'refresh_triggered_restart' | 'reconnect_propagation') => {
        const restart = await requestPlannedRunnerRestart({
          sessionId: tracked.happySessionId!,
          tracked,
          reason: 'connected_service_switch',
          deferral: {
            kind: 'connected_service_switch',
            source: 'automatic',
            policy: 'defer_until_turn_boundary',
            target: { serviceId: 'antigravity', profileId: 'default', groupId: '', generation: 0 },
            deferralTimeoutMs: 10_000,
            turnDeferralQueue: queue,
          },
          restartRequestedPids,
          completionWaiters,
          awaitCompletion: true,
          pidToTrackedSession,
          requestSignal,
          isProcessSafeToSignal: async () => true,
          logDebug: () => {},
        });
        const continuation = restart.signaled && restart.interruptedTurn
          ? await continueAfterForcedAuthUpdateRestart({
              sessionId: tracked.happySessionId!,
              previousPid: tracked.pid,
              trigger,
              interruptedLiveTurn: true,
              interruptedOriginId: restart.interruptedTurn.originId,
              completion: restart.completion,
              resolveResumePromptMode: async () => 'standard',
              readCustomResumePrompt: () => null,
              enqueueContinuation,
            })
          : null;
        return { restart, continuation };
      };

      const primary = runForcedRestart('refresh_triggered_restart');
      const coalesced = runForcedRestart('reconnect_propagation');

      await applyDaemonConnectedServiceTurnLifecycle({
        trackedSessions: [tracked],
        turnDeferralQueue: queue,
        sessionId: tracked.happySessionId!,
        event: 'task_started',
        ...(liveTurnId ? { turnId: liveTurnId } : {}),
        updateSessionMarkerActiveTurn,
      });
      expect(tracked.activeTurnId).toBe('session-turn:stale-0');

      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(requestSignal).toHaveBeenCalledTimes(1));

      delete tracked.activeTurnId;
      queue.cancelSession(tracked.happySessionId!, 'session_restarting');
      completionWaiters.settle(tracked.happySessionId!, tracked.pid, {
        ok: true,
        next: { pid: tracked.pid + 1 },
      });

      const [primaryResult, coalescedResult] = await Promise.all([primary, coalesced]);
      return { primaryResult, coalescedResult, enqueueContinuation, sendMessage };
    };

    const missingIdentity = await runWithStaleMarker(undefined);
    expect(missingIdentity.primaryResult.restart).toEqual({
      signaled: true,
      interruptedTurn: { originId: null },
      completion: { ok: true, next: { pid: 733101 } },
    });
    expect(missingIdentity.coalescedResult.restart).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: 733101 } },
    });
    expect(missingIdentity.primaryResult.continuation).toMatchObject({
      status: 'enqueued',
      attemptId: 'forced-restart:refresh_triggered_restart:733100',
      interruptedOriginId: 'forced-restart-pid:733100',
      localId: expect.stringMatching(/^connected-service-continuation:/),
    });
    expect(missingIdentity.coalescedResult.continuation).toBeNull();
    expect(missingIdentity.enqueueContinuation).toHaveBeenCalledTimes(1);
    expect(missingIdentity.sendMessage).toHaveBeenCalledTimes(1);
    expect(missingIdentity.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      localId: missingIdentity.primaryResult.continuation?.localId,
    }));

    const identified = await runWithStaleMarker('session-turn:working-2');
    expect(identified.primaryResult.restart).toEqual({
      signaled: true,
      interruptedTurn: { originId: 'session-turn:working-2' },
      completion: { ok: true, next: { pid: 733101 } },
    });
    expect(identified.coalescedResult.restart).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: 733101 } },
    });
    expect(identified.primaryResult.continuation).toMatchObject({
      status: 'enqueued',
      attemptId: 'forced-restart:refresh_triggered_restart:733100',
      interruptedOriginId: 'session-turn:working-2',
      localId: expect.stringMatching(/^connected-service-continuation:/),
    });
    expect(identified.coalescedResult.continuation).toBeNull();
    expect(identified.enqueueContinuation).toHaveBeenCalledTimes(1);
    expect(identified.sendMessage).toHaveBeenCalledTimes(1);
    expect(identified.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      localId: identified.primaryResult.continuation?.localId,
    }));
    expect(identified.primaryResult.continuation?.localId).not.toBe(
      missingIdentity.primaryResult.continuation?.localId,
    );
  });

  it('skips continuation when a forced restart interrupted a live turn but respawn failed, or when no live turn was interrupted', async () => {
    const enqueueContinuation = vi.fn(async () => ({ status: 'enqueued' as const, localId: 'connected-service-continuation:test' }));

    await expect(continueAfterForcedAuthUpdateRestart({
      sessionId: 'sess-1',
      previousPid: 111,
      trigger: 'refresh_triggered_restart',
      interruptedLiveTurn: false,
      interruptedOriginId: null,
      completion: { ok: true, next: { pid: 222 } },
      resolveResumePromptMode: async () => 'standard',
      readCustomResumePrompt: () => null,
      enqueueContinuation,
    })).resolves.toEqual({ status: 'skipped_not_interrupted' });

    await expect(continueAfterForcedAuthUpdateRestart({
      sessionId: 'sess-1',
      previousPid: 111,
      trigger: 'reconnect_propagation',
      interruptedLiveTurn: true,
      interruptedOriginId: 'turn-1',
      completion: { ok: false, status: 'spawn_failed' },
      resolveResumePromptMode: async () => 'standard',
      readCustomResumePrompt: () => null,
      enqueueContinuation,
    })).resolves.toEqual({ status: 'skipped_respawn_failed' });

    expect(enqueueContinuation).not.toHaveBeenCalled();
  });

  it('distinguishes enqueued, suppressed_newer_user_input, and disabled continuation outcomes in both return values and logs', async () => {
    const runCase = async (params: Readonly<{
      resumePromptMode: 'standard' | 'off';
      suppressed?: boolean;
    }>) => {
      const logDebug = vi.fn();
      const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
        ok: true as const,
        sessionId: 'sess-outcomes',
        localId: input.localId ?? 'local-outcome',
        waited: false,
        ...(params.suppressed ? { suppressed: true as const } : {}),
      }));
      const dispatcher = createConnectedServiceContinuationMessageDispatcher({
        credentials: dummyCredentials,
        sendMessage,
      });
      const result = await continueAfterForcedAuthUpdateRestart({
        sessionId: 'sess-outcomes',
        previousPid: 4242,
        trigger: 'refresh_triggered_restart',
        interruptedLiveTurn: true,
        interruptedOriginId: 'session-turn:origin-1',
        completion: { ok: true, next: { pid: 4243 } },
        resolveResumePromptMode: async () => params.resumePromptMode,
        readCustomResumePrompt: () => null,
        enqueueContinuation: (continuationInput) => dispatcher.enqueueInterruptedOriginContinuation(continuationInput),
        logDebug,
      });
      return { result, logDebug, sendMessage };
    };

    const enqueued = await runCase({ resumePromptMode: 'standard' });
    expect(enqueued.result).toMatchObject({
      status: 'enqueued',
      attemptId: 'forced-restart:refresh_triggered_restart:4242',
      interruptedOriginId: 'session-turn:origin-1',
      localId: expect.stringMatching(/^connected-service-continuation:/),
    });
    expect(enqueued.logDebug).toHaveBeenCalledWith(
      '[DAEMON RUN] Enqueued continuation after forced auth-update restart interrupted live turn',
      expect.objectContaining({ outcome: 'enqueued', localId: enqueued.result.localId }),
    );

    const suppressed = await runCase({ resumePromptMode: 'standard', suppressed: true });
    expect(suppressed.result).toEqual({
      status: 'suppressed_newer_user_input',
      attemptId: 'forced-restart:refresh_triggered_restart:4242',
      interruptedOriginId: 'session-turn:origin-1',
    });
    expect(suppressed.logDebug).toHaveBeenCalledWith(
      '[DAEMON RUN] Suppressed continuation after forced auth-update restart due to newer user input',
      expect.objectContaining({ outcome: 'suppressed_newer_user_input' }),
    );
    expect(suppressed.logDebug).not.toHaveBeenCalledWith(
      '[DAEMON RUN] Enqueued continuation after forced auth-update restart interrupted live turn',
      expect.anything(),
    );

    const disabled = await runCase({ resumePromptMode: 'off' });
    expect(disabled.result).toEqual({
      status: 'skipped_disabled',
      attemptId: 'forced-restart:refresh_triggered_restart:4242',
      interruptedOriginId: 'session-turn:origin-1',
    });
    expect(disabled.sendMessage).not.toHaveBeenCalled();
    expect(disabled.logDebug).toHaveBeenCalledWith(
      '[DAEMON RUN] Skipped continuation after forced auth-update restart because continuation is disabled',
      expect.objectContaining({ outcome: 'disabled', resumePromptMode: 'off' }),
    );
    expect(disabled.logDebug).not.toHaveBeenCalledWith(
      '[DAEMON RUN] Enqueued continuation after forced auth-update restart interrupted live turn',
      expect.anything(),
    );
  });
});
