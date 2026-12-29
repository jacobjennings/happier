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

  it.each([
    { kind: 'identified', turnId: 'session-turn:working-2', continuationOriginId: 'session-turn:working-2' },
    { kind: 'ID-less', turnId: undefined, continuationOriginId: 'forced-restart-pid:722553' },
  ])('dispatches one continuation for an $kind turn after coalesced forced restarts clear turn state', async ({
    turnId,
    continuationOriginId,
  }) => {
    vi.useFakeTimers();
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });
    const staleTurnId = 'session-turn:working-1';
    const tracked = createTrackedSession({ pid: 722553, activeTurnId: staleTurnId });
    const sessionId = tracked.happySessionId!;
    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const restartRequestedPids = new Set<number>();
    const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 30_000 });
    const requestSignal = vi.fn(async ({ shouldSignal }: Readonly<{ shouldSignal: () => boolean | Promise<boolean> }>) => ({
      status: await shouldSignal() ? 'requested' as const : 'skipped_stale_owner' as const,
    }));
    const sendMessage = vi.fn(async (input: Readonly<{ localId?: string }>) => ({
      ok: true as const,
      sessionId,
      localId: input.localId ?? 'local-1',
      waited: false,
    }));
    const dispatcher = createConnectedServiceContinuationMessageDispatcher({
      credentials: dummyCredentials,
      sendMessage,
    });

    // A failed marker write leaves the previous turn's ID on the tracked session.
    const lifecycle = {
      trackedSessions: [tracked],
      turnDeferralQueue: queue,
      sessionId,
      updateSessionMarkerActiveTurn: async () => false,
    };
    await applyDaemonConnectedServiceTurnLifecycle({
      ...lifecycle,
      event: 'assistant_message_end',
      turnId: staleTurnId,
    });
    await applyDaemonConnectedServiceTurnLifecycle({
      ...lifecycle,
      event: 'prompt_or_steer',
      hasRequestedAction: true,
    });

    const runForcedRestart = async (trigger: 'refresh_triggered_restart' | 'reconnect_propagation') => {
      const restart = await requestPlannedRunnerRestart({
        sessionId,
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
            sessionId,
            previousPid: tracked.pid,
            trigger,
            interruptedLiveTurn: true,
            interruptedOriginId: restart.interruptedTurn.originId,
            completion: restart.completion,
            resolveResumePromptMode: async () => 'standard',
            readCustomResumePrompt: () => null,
            enqueueContinuation: (params) => dispatcher.enqueueInterruptedOriginContinuation(params),
          })
        : null;
      return { restart, continuation };
    };

    const primary = runForcedRestart('refresh_triggered_restart');
    const coalesced = runForcedRestart('reconnect_propagation');

    // The runner can report a turn ID after prompt admission and restart deferral.
    await applyDaemonConnectedServiceTurnLifecycle({
      ...lifecycle,
      event: 'task_started',
      ...(turnId ? { turnId } : {}),
    });
    expect(tracked.activeTurnId).toBe(staleTurnId);
    expect(requestSignal).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(requestSignal).toHaveBeenCalledTimes(1);

    delete tracked.activeTurnId;
    queue.cancelSession(sessionId, 'session_restarting');
    expect(queue.getActiveTurnId(sessionId)).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
    const completion = { ok: true, next: { pid: 725999 } } as const;
    completionWaiters.settle(sessionId, tracked.pid, completion);

    const [primaryResult, coalescedResult] = await Promise.all([primary, coalesced]);
    expect(primaryResult.restart).toEqual({
      signaled: true,
      interruptedTurn: { originId: turnId ?? null },
      completion,
    });
    expect(coalescedResult).toEqual({
      restart: { signaled: true, completion },
      continuation: null,
    });
    expect(primaryResult.continuation).toMatchObject({
      status: 'enqueued',
      attemptId: 'forced-restart:refresh_triggered_restart:722553',
      interruptedOriginId: continuationOriginId,
      localId: expect.stringMatching(/^connected-service-continuation:/),
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      idOrPrefix: sessionId,
      localId: primaryResult.continuation?.localId,
      message: 'Continue where you left off',
      pendingAdmissionMode: 'continuation_if_no_queued_user_input',
      resumeInactiveSession: false,
    }));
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
