import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Credentials } from '@/persistence';
import type { TrackedSession } from '@/daemon/types';
import { createRestartCompletionWaiters } from '@/daemon/plannedRunnerRestart/completionWaiters';
import { requestPlannedRunnerRestart } from '@/daemon/plannedRunnerRestart/requestPlannedRunnerRestart';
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

    queue.recordTurnLifecycleEvent({ sessionId: tracked.happySessionId!, event: 'prompt_or_steer' });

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

    const primary = runForcedRestart('refresh_triggered_restart');
    const coalesced = runForcedRestart('reconnect_propagation');

    // The daemon may receive the exact turn identity after prompt admission and restart deferral.
    tracked.activeTurnId = 'session-turn:working-2';

    // Explicit forced timeout expires while the turn is still in flight.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(requestSignal).toHaveBeenCalledTimes(1));

    // Mimic onChildExited: wipe deferral turn state and tracked.activeTurnId before respawn settles.
    delete tracked.activeTurnId;
    queue.cancelSession(tracked.happySessionId!, 'session_restarting');
    expect(queue.getTurnLifecycleState(tracked.happySessionId!).forcedSwitchInterruptedLiveTurn).toBe(false);

    // Respawn succeeds -> continuation must dispatch exactly once (never duplicating the original prompt).
    completionWaiters.settle(tracked.happySessionId!, tracked.pid, {
      ok: true,
      next: { pid: 725999 },
    });

    const [primaryResult, coalescedResult] = await Promise.all([primary, coalesced]);
    expect(primaryResult).toMatchObject({
      signaled: true,
      interruptedTurn: { originId: 'session-turn:working-2' },
    });
    expect(coalescedResult).toEqual({ signaled: true, completion: { ok: true, next: { pid: 725999 } } });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      idOrPrefix: tracked.happySessionId,
      message: 'Continue where you left off',
      pendingAdmissionMode: 'continuation_if_no_queued_user_input',
      resumeInactiveSession: false,
    }));
  });

  it('skips continuation when a forced restart interrupted a live turn but respawn failed, or when no live turn was interrupted', async () => {
    const enqueueContinuation = vi.fn(async () => undefined);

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
});
