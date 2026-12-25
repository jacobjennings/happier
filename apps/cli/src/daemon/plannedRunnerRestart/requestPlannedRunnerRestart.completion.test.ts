import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrackedSession } from '@/daemon/types';
import type { SpawnSessionOptions } from '@/rpc/handlers/registerSessionHandlers';

import { createRestartCompletionWaiters } from './completionWaiters';
import { requestPlannedRunnerRestart } from './requestPlannedRunnerRestart';
import { requestConnectedServiceSessionRestartSignal } from '@/daemon/connectedServices/sessionAuthSwitch/requestConnectedServiceSessionRestartSignal';
import { createConnectedServiceSwitchDeferralQueue } from '@/daemon/connectedServices/sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import { requestConnectedServiceSwitchBeforeTurnWithDeferral } from '@/daemon/connectedServices/sessionAuthSwitch/connectedServiceSwitchBeforeTurnDeferral';
import { waitForExistingSessionExitIfStopRequested } from '@/daemon/sessions/waitForExistingSessionExitIfStopRequested';
import type { Credentials } from '@/persistence';
import { createConnectedServiceContinuationMessageDispatcher } from '@/daemon/connectedServices/continuation/createConnectedServiceContinuationMessageDispatcher';
import { continueAfterForcedAuthUpdateRestart } from '@/daemon/connectedServices/refresh/continueAfterForcedAuthUpdateRestart';

function trackedSession(): TrackedSession {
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
  };
}

function createHarness(isProcessSafeToSignal?: () => Promise<boolean>) {
  const tracked = trackedSession();
  const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
  const restartRequestedPids = new Set<number>();
  const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });
  // The runner keeps exiting after the first SIGTERM, so its pid identity no longer verifies.
  let runnerExiting = false;
  const sendSignal = vi.fn(() => {
    runnerExiting = true;
  });
  const observeRunnerRetirement = vi.fn();
  const restartEvents: number[] = [];

  const queue = createConnectedServiceSwitchDeferralQueue({ timeoutMs: 60_000, disableDeferral: false });
  const target = { serviceId: 'anthropic', profileId: 'work', groupId: 'primary', generation: 2 };
  const request = (reason: 'version_runtime_refresh' | 'connected_service_switch' = 'version_runtime_refresh', profileId = 'work', source: 'manual' | 'automatic' = 'automatic') => requestPlannedRunnerRestart({
    sessionId: 'sess-1', tracked, reason,
    deferral: reason === 'version_runtime_refresh' ? { kind: 'none' } : {
      kind: 'connected_service_switch', source, policy: 'defer_until_turn_boundary',
      target: { ...target, profileId }, turnDeferralQueue: queue,
    },
    completionWaiters, awaitCompletion: true,
    restartRequestedPids, pidToTrackedSession,
    observeRunnerRetirement,
    onRestartSignaled: () => { restartEvents.push(tracked.pid); },
    isProcessSafeToSignal: isProcessSafeToSignal ?? (async () => !runnerExiting),
    requestSignal: async ({ shouldSignal }) => {
      if (!await shouldSignal()) return { status: 'skipped_stale_owner' as const };
      sendSignal();
      return { status: 'requested' as const };
    },
    logDebug: () => {},
  });

  return { tracked, restartRequestedPids, completionWaiters, sendSignal, observeRunnerRetirement, request, queue, pidToTrackedSession, restartEvents };
}

describe('requestPlannedRunnerRestart completion lifecycle', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  it('joins an in-flight restart instead of re-signalling or cancelling its respawn intent', async () => {
    const harness = createHarness();

    const first = harness.request();
    await vi.waitFor(() => expect(harness.sendSignal).toHaveBeenCalledTimes(1));
    const duplicate = harness.request();

    expect(harness.restartRequestedPids.has(harness.tracked.pid)).toBe(true);
    harness.completionWaiters.settle('sess-1', harness.tracked.pid, { ok: true });

    await expect(first).resolves.toEqual({ signaled: true, completion: { ok: true } });
    await expect(duplicate).resolves.toEqual({ signaled: true, completion: { ok: true } });
    expect(harness.sendSignal).toHaveBeenCalledTimes(1);
    expect(harness.observeRunnerRetirement).toHaveBeenCalledTimes(1);
  });

  it('shares a same-target deferred outcome even when retirement completes before queued callers resume', async () => {
    const harness = createHarness();
    harness.queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'task_started' });
    harness.observeRunnerRetirement.mockImplementation(() => {
      harness.queue.cancelSession('sess-1', 'session_restarting');
      harness.completionWaiters.settle('sess-1', harness.tracked.pid, { ok: true });
    });
    const first = harness.request('connected_service_switch');
    const second = harness.request('connected_service_switch');
    harness.queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'assistant_message_end' });
    await expect(first).resolves.toEqual({ signaled: true, completion: { ok: true } });
    await expect(second).resolves.toEqual({ signaled: true, completion: { ok: true } });
    expect(harness.sendSignal).toHaveBeenCalledTimes(1);
    expect(harness.restartEvents).toEqual([harness.tracked.pid]);
  });

  it('does not claim a restart when a same-target before-turn account operation was selected', async () => {
    const harness = createHarness();
    harness.queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'task_started' });
    await requestConnectedServiceSwitchBeforeTurnWithDeferral({
      deferralQueue: harness.queue, sessionId: 'sess-1', source: 'manual', policy: 'defer_until_turn_boundary',
      target: { serviceId: 'anthropic', profileId: 'work', groupId: 'primary', generation: 2 },
      runSwitch: async () => ({ status: 'applied_in_place' }),
    });
    const restart = harness.request('connected_service_switch');
    harness.queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'assistant_message_end' });
    await expect(restart).resolves.toEqual({ signaled: false, notSignaledReason: 'duplicate_restart' });
    expect(harness.sendSignal).not.toHaveBeenCalled();
    expect(harness.restartRequestedPids.size).toBe(0);
  });

  it('preserves a deferred manual target without joining a different automatic target', async () => {
    const harness = createHarness();
    harness.queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'task_started' });
    harness.observeRunnerRetirement.mockImplementation(() => {
      harness.completionWaiters.settle('sess-1', harness.tracked.pid, { ok: true });
    });
    const manual = harness.request('connected_service_switch', 'work', 'manual');
    const automatic = harness.request('connected_service_switch', 'personal');
    harness.queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'assistant_message_end' });
    await expect(manual).resolves.toEqual({ signaled: true, completion: { ok: true } });
    await expect(automatic).resolves.toEqual({ signaled: false, notSignaledReason: 'duplicate_restart' });
    expect(harness.sendSignal).toHaveBeenCalledTimes(1);
    expect(harness.restartEvents).toEqual([harness.tracked.pid]);
  });

  it('reports a joined request as unsignalled when the original request fails its final process guard', async () => {
    let resolveProcessProbe!: (safe: boolean) => void;
    const processProbe = new Promise<boolean>((resolve) => { resolveProcessProbe = resolve; });
    const harness = createHarness(async () => processProbe);
    const first = harness.request();
    const joiner = harness.request();
    resolveProcessProbe(false);
    await expect(first).resolves.toEqual({ signaled: false, notSignaledReason: 'unsafe_process' });
    await expect(joiner).resolves.toEqual({ signaled: false, notSignaledReason: 'duplicate_restart' });
    expect(harness.sendSignal).not.toHaveBeenCalled();
    expect(harness.restartEvents).toEqual([]);
    expect(harness.restartRequestedPids.size).toBe(0);
    expect(harness.completionWaiters.join('sess-1', harness.tracked.pid)).toBeNull();
  });

  it('keeps a version waiter and reservation when a connected-service restart overlaps', async () => {
    const harness = createHarness();
    const version = harness.request();
    await vi.waitFor(() => expect(harness.sendSignal).toHaveBeenCalledTimes(1));
    await expect(harness.request('connected_service_switch')).resolves.toEqual({
      signaled: false, notSignaledReason: 'duplicate_restart',
    });
    expect(harness.restartRequestedPids.has(harness.tracked.pid)).toBe(true);
    harness.completionWaiters.settle('sess-1', harness.tracked.pid, { ok: true });
    await expect(version).resolves.toEqual({ signaled: true, completion: { ok: true } });
    expect(harness.sendSignal).toHaveBeenCalledTimes(1);
  });

  it('does not join a materially different connected-service target or clear its reservation', async () => {
    const harness = createHarness();
    const first = harness.request('connected_service_switch');
    await vi.waitFor(() => expect(harness.sendSignal).toHaveBeenCalledTimes(1));
    await expect(harness.request('connected_service_switch', 'personal')).resolves.toEqual({
      signaled: false, notSignaledReason: 'duplicate_restart',
    });
    expect(harness.restartRequestedPids.has(harness.tracked.pid)).toBe(true);
    harness.completionWaiters.settle('sess-1', harness.tracked.pid, { ok: true });
    await expect(first).resolves.toEqual({ signaled: true, completion: { ok: true } });
  });

  it('lets the real deferral queue supersede a pending target before admitting a restart', async () => {
    const harness = createHarness();
    harness.queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'task_started' });
    const first = harness.request('connected_service_switch');
    const newer = harness.request('connected_service_switch', 'personal');
    await expect(first).resolves.toEqual({ signaled: false, notSignaledReason: 'superseded' });
    expect(harness.restartRequestedPids.size).toBe(0);
    expect(harness.completionWaiters.join('sess-1', harness.tracked.pid)).toBeNull();
    harness.queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'assistant_message_end' });
    await vi.waitFor(() => expect(harness.sendSignal).toHaveBeenCalledTimes(1));
    harness.completionWaiters.settle('sess-1', harness.tracked.pid, { ok: true });
    await expect(newer).resolves.toEqual({ signaled: true, completion: { ok: true } });
  });

  it.each(['signal_delay', 'process_probe', 'activity_probe'] as const)(
    'does not signal after deferral execution expires during %s', async (pendingBoundary) => {
      vi.useFakeTimers();
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
      const harness = createHarness();
      const queue = createConnectedServiceSwitchDeferralQueue({ timeoutMs: 1_000, disableDeferral: false });
      queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'task_started' });
      let releaseProbe!: (allowed: boolean) => void;
      const probe = new Promise<boolean>((resolve) => { releaseProbe = resolve; });
      const restart = requestPlannedRunnerRestart({
        sessionId: 'sess-1', tracked: harness.tracked, reason: 'connected_service_switch',
        deferral: {
          kind: 'connected_service_switch', source: 'automatic', policy: 'defer_until_turn_boundary',
          target: { serviceId: 'anthropic', profileId: 'work', groupId: 'primary', generation: 2 },
          turnDeferralQueue: queue,
        },
        completionWaiters: harness.completionWaiters, restartRequestedPids: harness.restartRequestedPids,
        pidToTrackedSession: harness.pidToTrackedSession,
        isProcessSafeToSignal: async () => pendingBoundary === 'process_probe' ? await probe : true,
        canSignal: async () => pendingBoundary === 'activity_probe' ? await probe : true,
        // Keep the real delayed signal adapter and deferral queue. Only OS signalling/probing and
        // time are replaced so the late SIGTERM remains reachable through the production path.
        requestSignal: ({ shouldSignal, onSignalFailure, onProcessAlreadyMissing }) =>
          requestConnectedServiceSessionRestartSignal({
            pid: harness.tracked.pid, delayMs: pendingBoundary === 'signal_delay' ? 1_500 : 0,
            shouldSignal, onSignalFailure, onProcessAlreadyMissing,
          }),
        logDebug: () => {},
      }).catch((error: unknown) => error);
      queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', event: 'assistant_message_end' });
      await vi.advanceTimersByTimeAsync(1_001);
      expect(await restart).toMatchObject({ code: 'switch_execution_timeout' });
      expect(harness.restartRequestedPids.size).toBe(0);
      releaseProbe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(kill).not.toHaveBeenCalled();
      expect(harness.completionWaiters.join('sess-1', harness.tracked.pid)).toBeNull();
    },
  );

  it('observes retirement and completes when the restart notification boundary throws', async () => {
    const harness = createHarness();
    const warnings: unknown[] = [];
    const restart = requestPlannedRunnerRestart({
      sessionId: 'sess-1', tracked: harness.tracked, reason: 'version_runtime_refresh', deferral: { kind: 'none' },
      completionWaiters: harness.completionWaiters, awaitCompletion: true,
      restartRequestedPids: harness.restartRequestedPids, pidToTrackedSession: harness.pidToTrackedSession,
      isProcessSafeToSignal: async () => true,
      requestSignal: async ({ shouldSignal }) => await shouldSignal() ? { status: 'requested' } : { status: 'skipped_stale_owner' },
      // Outbound notification boundary: a failing transcript transport must remain nonfatal.
      onRestartSignaled: () => { throw new Error('notification_transport_unavailable'); },
      observeRunnerRetirement: async (tracked) => {
        await waitForExistingSessionExitIfStopRequested({
          sessionId: 'sess-1', pidToTrackedSession: harness.pidToTrackedSession, trackedPids: [tracked.pid],
          timeoutMs: 60_000, pollIntervalMs: 100, readRunState: async () => 'dead',
          onExitObserved: () => harness.completionWaiters.settle('sess-1', tracked.pid, { ok: true }),
        });
      },
      logDebug: () => {}, logWarn: (_message, error) => { warnings.push(error); },
    });
    await expect(restart).resolves.toEqual({ signaled: true, completion: { ok: true } });
    expect(warnings).toEqual([expect.objectContaining({ message: 'notification_transport_unavailable' })]);
  });

  it('observes a slow adopted runner exit throughout the completion window', async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const startedAt = Date.now();
    const restart = requestPlannedRunnerRestart({
      sessionId: 'sess-1', tracked: harness.tracked, reason: 'version_runtime_refresh', deferral: { kind: 'none' },
      completionWaiters: harness.completionWaiters, awaitCompletion: true,
      restartRequestedPids: harness.restartRequestedPids, pidToTrackedSession: harness.pidToTrackedSession,
      isProcessSafeToSignal: async () => true,
      requestSignal: async ({ shouldSignal }) => await shouldSignal() ? { status: 'requested' } : { status: 'skipped_stale_owner' },
      observeRunnerRetirement: async (tracked) => {
        await waitForExistingSessionExitIfStopRequested({
          sessionId: 'sess-1', pidToTrackedSession: harness.pidToTrackedSession, trackedPids: [tracked.pid],
          timeoutMs: 60_000, pollIntervalMs: 100,
          readRunState: async () => Date.now() - startedAt >= 10_000 ? 'dead' : 'servable',
          onExitObserved: () => harness.completionWaiters.settle('sess-1', tracked.pid, { ok: true }),
        });
      },
      logDebug: () => {},
    });
    await vi.advanceTimersByTimeAsync(10_100);
    await expect(restart).resolves.toEqual({ signaled: true, completion: { ok: true } });
  });

  it('reports a duplicate without signalling when another pending restart already reserved the runner', async () => {
    const harness = createHarness();
    harness.restartRequestedPids.add(harness.tracked.pid);

    await expect(harness.request()).resolves.toEqual({
      signaled: false,
      notSignaledReason: 'duplicate_restart',
    });
    expect(harness.sendSignal).not.toHaveBeenCalled();
    expect(harness.restartRequestedPids.has(harness.tracked.pid)).toBe(true);
  });

  it('releases its waiter when the restart is not signalled', async () => {
    const harness = createHarness();
    const refused = requestPlannedRunnerRestart({
      sessionId: 'sess-1', tracked: harness.tracked, reason: 'version_runtime_refresh', deferral: { kind: 'none' },
      completionWaiters: harness.completionWaiters, awaitCompletion: true,
      restartRequestedPids: harness.restartRequestedPids, pidToTrackedSession: harness.pidToTrackedSession,
      observeRunnerRetirement: harness.observeRunnerRetirement,
      isProcessSafeToSignal: async () => true, canSignal: () => false,
      requestSignal: async ({ shouldSignal }) => await shouldSignal() ? { status: 'requested' } : { status: 'skipped_stale_owner' },
      logDebug: () => {},
    });

    await expect(refused).resolves.toEqual({ signaled: false, notSignaledReason: 'activity_in_progress' });
    expect(harness.completionWaiters.join('sess-1', harness.tracked.pid)).toBeNull();
    expect(harness.observeRunnerRetirement).not.toHaveBeenCalled();
  });

  it.each([
    'stale_owner',
    'unsafe_process',
    'duplicate_restart',
    'activity_in_progress',
    'terminal_restart',
    'shutting_down',
  ] as const)(
    'reports outcome=skipped without claiming a turn interruption when a timed-out deferred restart skips for %s',
    async (skipReason) => {
      vi.useFakeTimers();
      const emitSessionEvent = vi.fn();
      const queue = createConnectedServiceSwitchDeferralQueue({
        timeoutMs: 1_000,
        disableDeferral: false,
        emitSessionEvent,
      });
      const tracked = trackedSession();
      tracked.activeTurnId = 'turn-live-1';
      const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
      const restartRequestedPids = new Set<number>();
      const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });
      const sendSignal = vi.fn();
      const observeRunnerRetirement = vi.fn();

      queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', turnId: 'turn-live-1', event: 'task_started' });

      const pending = requestPlannedRunnerRestart({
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
        restartRequestedPids,
        pidToTrackedSession,
        observeRunnerRetirement,
        isProcessSafeToSignal: async () => skipReason !== 'unsafe_process',
        canSignal: () => (skipReason === 'activity_in_progress' ? 'approval_pending' : true),
        isShuttingDown: () => skipReason === 'shutting_down',
        requestSignal: async ({ shouldSignal }) => {
          if (skipReason === 'stale_owner') {
            pidToTrackedSession.delete(tracked.pid);
          }
          if (!await shouldSignal()) return { status: 'skipped_stale_owner' as const };
          if (skipReason === 'terminal_restart') return { status: 'skipped_terminal_restart' as const };
          sendSignal();
          return { status: 'requested' as const };
        },
        logDebug: () => {},
      });

      if (skipReason === 'duplicate_restart') {
        restartRequestedPids.add(tracked.pid);
      }

      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;

      expect(result.signaled).toBe(false);
      expect(result.notSignaledReason).toBe(skipReason);
      expect(result.interruptedTurn).toBeUndefined();
      expect(sendSignal).not.toHaveBeenCalled();
      expect(observeRunnerRetirement).not.toHaveBeenCalled();
      expect(queue.isTurnInFlight('sess-1')).toBe(true);
      expect(queue.getTurnLifecycleState('sess-1').forcedSwitchInterruptedLiveTurn).toBe(false);
      expect(emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        type: 'connected_service_account_switch_deferral_completed',
        reason: 'aborted_after_timeout',
        outcome: 'skipped',
      }));
      expect(emitSessionEvent).not.toHaveBeenCalledWith('sess-1', expect.objectContaining({
        type: 'connected_service_account_switch_deferral_completed',
        outcome: 'proceeded',
      }));
    },
  );

  it('still reports outcome=proceeded for a real forced timeout restart, a clean boundary restart, and a manual pre-turn switch', async () => {
    vi.useFakeTimers();
    const emitSessionEvent = vi.fn();
    const queue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 1_000,
      disableDeferral: false,
      emitSessionEvent,
    });
    const tracked = trackedSession();
    tracked.activeTurnId = 'turn-forced-1';
    const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
    const restartRequestedPids = new Set<number>();
    const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });

    // 1. Real forced restart after wait timeout
    queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', turnId: 'turn-forced-1', event: 'task_started' });
    const forced = requestPlannedRunnerRestart({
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
      restartRequestedPids,
      pidToTrackedSession,
      isProcessSafeToSignal: async () => true,
      requestSignal: async ({ shouldSignal }) => (
        await shouldSignal() ? { status: 'requested' as const } : { status: 'skipped_stale_owner' as const }
      ),
      logDebug: () => {},
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(forced).resolves.toEqual({
      signaled: true,
      interruptedTurn: { originId: 'turn-forced-1' },
    });
    expect(emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
      outcome: 'proceeded',
    }));

    // 2. Clean boundary restart
    emitSessionEvent.mockClear();
    restartRequestedPids.clear();
    completionWaiters.settle('sess-1', tracked.pid, { ok: true });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', turnId: 'turn-clean-2', event: 'task_started' });
    const clean = requestPlannedRunnerRestart({
      sessionId: 'sess-1',
      tracked,
      reason: 'connected_service_switch',
      deferral: {
        kind: 'connected_service_switch',
        source: 'automatic',
        policy: 'defer_until_turn_boundary',
        target: { serviceId: 'antigravity', profileId: 'default', groupId: 'default', generation: 2 },
        deferralTimeoutMs: 1_000,
        turnDeferralQueue: queue,
      },
      completionWaiters,
      restartRequestedPids,
      pidToTrackedSession,
      isProcessSafeToSignal: async () => true,
      requestSignal: async ({ shouldSignal }) => (
        await shouldSignal() ? { status: 'requested' as const } : { status: 'skipped_stale_owner' as const }
      ),
      logDebug: () => {},
    });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', turnId: 'turn-clean-2', event: 'assistant_message_end' });
    await expect(clean).resolves.toEqual({ signaled: true });
    expect(emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'proceeded',
    }));

    // 3. Manual pre-turn switch with coalesced same-target restart preserves proceeded + duplicate_restart
    emitSessionEvent.mockClear();
    restartRequestedPids.clear();
    completionWaiters.settle('sess-1', tracked.pid, { ok: true });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', turnId: 'turn-manual-3', event: 'task_started' });
    await requestConnectedServiceSwitchBeforeTurnWithDeferral({
      deferralQueue: queue,
      sessionId: 'sess-1',
      source: 'manual',
      policy: 'defer_until_turn_boundary',
      target: { serviceId: 'antigravity', profileId: 'default', groupId: 'default', generation: 3 },
      runSwitch: async () => ({ status: 'applied_in_place' }),
    });
    const coalescedRestart = requestPlannedRunnerRestart({
      sessionId: 'sess-1',
      tracked,
      reason: 'connected_service_switch',
      deferral: {
        kind: 'connected_service_switch',
        source: 'automatic',
        policy: 'defer_until_turn_boundary',
        target: { serviceId: 'antigravity', profileId: 'default', groupId: 'default', generation: 3 },
        turnDeferralQueue: queue,
      },
      completionWaiters,
      restartRequestedPids,
      pidToTrackedSession,
      isProcessSafeToSignal: async () => true,
      requestSignal: async () => ({ status: 'requested' as const }),
      logDebug: () => {},
    });
    queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', turnId: 'turn-manual-3', event: 'assistant_message_end' });
    await expect(coalescedRestart).resolves.toEqual({ signaled: false, notSignaledReason: 'duplicate_restart' });
    expect(emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'proceeded',
    }));
  });

  it('reports actual turn-boundary completion when a turn finishes after the deferral timer but before signal admission, while preserving genuine live-turn interruption and coalescing', async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const dummyCredentials: Credentials = {
      token: 'happy-token',
      encryption: { type: 'legacy', secret: new Uint8Array(32).fill(7) },
    };

    const runScenario = async (mode: 'natural_end_then_skip' | 'natural_end_then_signal' | 'genuine_live_signal') => {
      kill.mockClear();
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
      const tracked = trackedSession();
      const turnId = `turn-${mode}`;
      const turnIdentity = mode === 'natural_end_then_skip' ? { fallbackTurnId: turnId } : { turnId };
      tracked.activeTurnId = turnId;
      const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
      const restartRequestedPids = new Set<number>();
      const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });
      const observeRunnerRetirement = vi.fn();
      let acceptedSignalCancellation = false;

      queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', ...turnIdentity, event: 'task_started' });

      const requestOne = async (trigger: 'reconnect_propagation' | 'refresh_triggered_restart') => {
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
          observeRunnerRetirement,
          isProcessSafeToSignal: async () => true,
          canSignal: () => (mode === 'natural_end_then_skip' ? 'approval_pending' : true),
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

      const primary = requestOne('reconnect_propagation');
      const coalesced = requestOne('refresh_triggered_restart');

      // Deferral wait expires at 1_000ms; signal admission is delayed until 1_500ms.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(kill).not.toHaveBeenCalled();

      if (mode !== 'genuine_live_signal') {
        // Real turn finishes during the 500ms signal-delay window before signal admission.
        delete tracked.activeTurnId;
        expect(queue.recordTurnLifecycleEvent({
          sessionId: 'sess-1',
          ...turnIdentity,
          event: 'assistant_message_end',
        })).toBe(true);
      } else {
        // Deliver the runner's terminal event before the signal result settles in the queue.
        kill.mockImplementationOnce(() => {
          acceptedSignalCancellation = queue.recordTurnLifecycleEvent({
            sessionId: 'sess-1',
            ...turnIdentity,
            event: 'turn_cancelled',
          });
          return true;
        });
      }

      // Advance past the 500ms signal delay so shouldSignal() executes.
      await vi.advanceTimersByTimeAsync(500);
      if (mode === 'genuine_live_signal') expect(acceptedSignalCancellation).toBe(true);

      const stateBeforeRespawn = queue.getTurnLifecycleState('sess-1');
      if (mode !== 'natural_end_then_skip') {
        queue.cancelSession('sess-1', 'session_restarting');
        completionWaiters.settle('sess-1', tracked.pid, { ok: true, next: { pid: tracked.pid + 1 } });
      }

      const [primaryResult, coalescedResult] = await Promise.all([primary, coalesced]);
      return {
        primaryResult,
        coalescedResult,
        stateBeforeRespawn,
        stateAfter: queue.getTurnLifecycleState('sess-1'),
        emitSessionEvent,
        killCalls: kill.mock.calls.length,
        sendMessageCalls: sendMessage.mock.calls.length,
        observeRunnerRetirementCalls: observeRunnerRetirement.mock.calls.length,
      };
    };

    // 1. Natural turn completion before signal admission + subsequent skipped signal
    const skipped = await runScenario('natural_end_then_skip');
    expect(skipped.primaryResult).toEqual({
      signaled: false,
      notSignaledReason: 'activity_in_progress',
      activityDisabledReason: 'approval_pending',
    });
    expect(skipped.coalescedResult).toEqual(skipped.primaryResult);
    expect(skipped.stateAfter).toMatchObject({
      inFlight: false,
      lastEvent: 'assistant_message_end',
      forcedSwitchInterruptedLiveTurn: false,
    });
    expect(skipped.killCalls).toBe(0);
    expect(skipped.observeRunnerRetirementCalls).toBe(0);
    expect(skipped.sendMessageCalls).toBe(0);
    expect(skipped.emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'skipped',
    }));
    expect(skipped.emitSessionEvent).not.toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
    }));

    // 2. Natural turn completion before signal admission + subsequent successful restart
    const completed = await runScenario('natural_end_then_signal');
    expect(completed.primaryResult).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: 4243 } },
    });
    expect(completed.coalescedResult).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: 4243 } },
    });
    expect(completed.stateBeforeRespawn).toMatchObject({
      inFlight: false,
      lastEvent: 'assistant_message_end',
      forcedSwitchInterruptedLiveTurn: false,
    });
    expect(completed.killCalls).toBe(1);
    expect(completed.sendMessageCalls).toBe(0);
    expect(completed.emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'completed_at_boundary',
      outcome: 'proceeded',
    }));
    expect(completed.emitSessionEvent).not.toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
    }));

    // 3. Genuine live-turn signal after deferral timer still records one interruption and one continuation
    const forced = await runScenario('genuine_live_signal');
    expect(forced.primaryResult).toEqual({
      signaled: true,
      interruptedTurn: { originId: 'turn-genuine_live_signal' },
      completion: { ok: true, next: { pid: 4243 } },
    });
    expect(forced.coalescedResult).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: 4243 } },
    });
    expect(forced.stateBeforeRespawn).toMatchObject({
      inFlight: false,
      lastEvent: 'turn_cancelled',
      forcedSwitchInterruptedLiveTurn: true,
    });
    expect(forced.killCalls).toBe(1);
    expect(forced.sendMessageCalls).toBe(1);
    expect(forced.emitSessionEvent).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      type: 'connected_service_account_switch_deferral_completed',
      reason: 'aborted_after_timeout',
      outcome: 'proceeded',
    }));
  });

  it('preserves retirement and respawn recovery without claiming a forced interruption when the runner disappears between PID validation and OS signal', async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const dummyCredentials: Credentials = {
      token: 'happy-token',
      encryption: { type: 'legacy', secret: new Uint8Array(32).fill(9) },
    };

    const runScenario = async (
      mode: 'missing_before_signal' | 'delivered_live_signal',
      { disableDeferral = false }: { disableDeferral?: boolean } = {},
    ) => {
      kill.mockReset();
      const emitSessionEvent = vi.fn<(sessionId: string, event: unknown) => void>();
      const diagnosticStatuses: string[] = [];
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
        disableDeferral,
        emitSessionEvent,
      });
      const tracked = trackedSession();
      const turnId = `turn-${mode}`;
      tracked.activeTurnId = turnId;
      const pidToTrackedSession = new Map<number, TrackedSession>([[tracked.pid, tracked]]);
      const restartRequestedPids = new Set<number>();
      const completionWaiters = createRestartCompletionWaiters({ timeoutMs: 60_000 });
      const observeProcessMissing = vi.fn();
      const observeRunnerRetirement = vi.fn();
      const onRestartSignaled = vi.fn();
      let acceptedSignalCancellation = false;

      if (mode === 'missing_before_signal') {
        kill.mockImplementation(() => {
          throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        });
      } else {
        kill.mockImplementationOnce(() => {
          acceptedSignalCancellation = queue.recordTurnLifecycleEvent({
            sessionId: 'sess-1',
            turnId,
            event: 'turn_cancelled',
          });
          return true;
        });
      }

      queue.recordTurnLifecycleEvent({ sessionId: 'sess-1', turnId, event: 'task_started' });

      const requestOne = async (trigger: 'reconnect_propagation' | 'refresh_triggered_restart') => {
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
          observeProcessMissing,
          observeRunnerRetirement,
          onRestartSignaled,
          isProcessSafeToSignal: async () => true,
          requestSignal: ({ runnerPid, shouldSignal, onSignalFailure, onProcessAlreadyMissing }) =>
            requestConnectedServiceSessionRestartSignal({
              pid: runnerPid,
              processGroupPid: runnerPid,
              delayMs: 250,
              shouldSignal,
              onSignalFailure,
              onProcessAlreadyMissing,
              restartDiagnostic: {
                trigger,
                sessionId: 'sess-1',
                serviceId: 'antigravity',
                profileId: 'default',
                groupId: 'default',
                generation: 1,
                reason: trigger,
              },
              recordRestartDiagnostic: (record) => {
                diagnosticStatuses.push(record.status);
              },
            }),
          logDebug: () => {},
        });
        if (restart.signaled && restart.interruptedTurn) {
          await continueAfterForcedAuthUpdateRestart({
            sessionId: 'sess-1',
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

      const primary = requestOne('reconnect_propagation');
      const coalesced = disableDeferral ? null : requestOne('refresh_triggered_restart');

      // Immediate switches wait only for the signal delay. Deferred switches wait for both timers.
      await vi.advanceTimersByTimeAsync(disableDeferral ? 250 : 1_250);
      if (mode === 'delivered_live_signal') expect(acceptedSignalCancellation).toBe(true);

      const reservationPreservedBeforeRespawn = restartRequestedPids.has(tracked.pid);
      const stateBeforeRespawn = queue.getTurnLifecycleState('sess-1');

      queue.cancelSession('sess-1', 'session_restarting');
      completionWaiters.settle('sess-1', tracked.pid, { ok: true, next: { pid: tracked.pid + 1 } });

      const [primaryResult, coalescedResult] = await Promise.all([primary, coalesced]);
      const completionEvents = emitSessionEvent.mock.calls.map(([, event]) => event).filter((event) => (
        typeof event === 'object' && event !== null && 'type' in event
        && event.type === 'connected_service_account_switch_deferral_completed'
      ));
      return {
        primaryResult,
        coalescedResult,
        reservationPreservedBeforeRespawn,
        stateBeforeRespawn,
        completionEvents,
        diagnosticStatuses,
        killCalls: [...kill.mock.calls],
        observeProcessMissingCalls: observeProcessMissing.mock.calls.length,
        observeRunnerRetirementCalls: observeRunnerRetirement.mock.calls.length,
        onRestartSignaledCalls: onRestartSignaled.mock.calls.length,
        sendMessageCalls: sendMessage.mock.calls.length,
      };
    };

    // 1. Runner disappears between identity probe and OS signal (ESRCH on both -pgid and pid)
    const missing = await runScenario('missing_before_signal');
    expect(missing.killCalls).toEqual([
      [-4242, 'SIGTERM'],
      [4242, 'SIGTERM'],
    ]);
    expect(missing.diagnosticStatuses).toEqual(['requested', 'process_already_missing']);
    expect(missing.reservationPreservedBeforeRespawn).toBe(true);
    expect(missing.observeProcessMissingCalls).toBe(1);
    expect(missing.observeRunnerRetirementCalls).toBe(1);
    expect(missing.onRestartSignaledCalls).toBe(1);
    expect(missing.stateBeforeRespawn).toMatchObject({
      inFlight: false,
      forcedSwitchInterruptedLiveTurn: false,
    });
    expect(missing.primaryResult).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: 4243 } },
    });
    expect(missing.coalescedResult).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: 4243 } },
    });
    expect(missing.sendMessageCalls).toBe(0);
    expect(missing.completionEvents).toEqual([expect.objectContaining({
      reason: 'completed_at_boundary',
      outcome: 'proceeded',
    })]);

    const immediate = await runScenario('missing_before_signal', { disableDeferral: true });
    expect(immediate.killCalls).toEqual(missing.killCalls);
    expect(immediate.reservationPreservedBeforeRespawn).toBe(true);
    expect(immediate.stateBeforeRespawn).toMatchObject({
      inFlight: false,
      forcedSwitchInterruptedLiveTurn: false,
    });
    expect(immediate.primaryResult).toEqual(missing.primaryResult);
    expect(immediate.sendMessageCalls).toBe(0);
    expect(immediate.completionEvents).toEqual([]);

    // 2. Delivered live-turn signal still reports one forced interruption and one continuation
    const delivered = await runScenario('delivered_live_signal');
    expect(delivered.killCalls).toEqual([[-4242, 'SIGTERM']]);
    expect(delivered.diagnosticStatuses).toEqual(['requested']);
    expect(delivered.reservationPreservedBeforeRespawn).toBe(true);
    expect(delivered.observeProcessMissingCalls).toBe(0);
    expect(delivered.observeRunnerRetirementCalls).toBe(1);
    expect(delivered.onRestartSignaledCalls).toBe(1);
    expect(delivered.stateBeforeRespawn).toMatchObject({
      inFlight: false,
      lastEvent: 'turn_cancelled',
      forcedSwitchInterruptedLiveTurn: true,
    });
    expect(delivered.primaryResult).toEqual({
      signaled: true,
      interruptedTurn: { originId: 'turn-delivered_live_signal' },
      completion: { ok: true, next: { pid: 4243 } },
    });
    expect(delivered.coalescedResult).toEqual({
      signaled: true,
      completion: { ok: true, next: { pid: 4243 } },
    });
    expect(delivered.sendMessageCalls).toBe(1);
    expect(delivered.completionEvents).toEqual([expect.objectContaining({
      reason: 'aborted_after_timeout',
      outcome: 'proceeded',
    })]);
  });
});
