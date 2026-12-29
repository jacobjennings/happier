import { describe, expect, it, vi } from 'vitest';

import type { SpawnSessionOptions } from '@/session/shared/spawnSessionContract';
import { createDeferred } from '@/testkit/async/deferred';
import { createConnectedServiceSwitchDeferralQueue } from '../connectedServices/sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import { requestConnectedServiceSessionRestartSignal } from '../connectedServices/sessionAuthSwitch/requestConnectedServiceSessionRestartSignal';
import { requestPlannedRunnerRestart } from '../plannedRunnerRestart/requestPlannedRunnerRestart';
import { createSessionRunnerRespawnManager } from '../processSupervision/sessionRunnerRespawn';
import type { TrackedSession } from '../types';
import { createOnChildExited, type ChildExit } from './onChildExited';

const missingExit = {
  reason: 'process-missing',
  code: null,
  signal: null,
  source: 'connected_service_restart_esrch',
} satisfies ChildExit;

const childExit = {
  reason: 'process-exited',
  code: null,
  signal: 'SIGKILL',
  source: 'child_exit',
} satisfies ChildExit;

describe('runner exit attribution', () => {
  it.each([
    { name: 'ESRCH first', firstExit: missingExit, secondExit: childExit, stagingFails: false },
    { name: 'child exit first', firstExit: childExit, secondExit: missingExit, stagingFails: false },
    { name: 'ESRCH first with a transient staging failure', firstExit: missingExit, secondExit: childExit, stagingFails: true },
  ])(
    'attributes one initial respawn to the observation that retired the runner ($name)',
    async ({ firstExit, secondExit, stagingFails }) => {
      vi.useFakeTimers();
      try {
        const sessionId = 'session-overlap-03';
        const outgoingPid = 7101;
        const replacementPid = 7202;
        const spawnOptions: SpawnSessionOptions = {
          directory: '/tmp/hap-td21',
          resume: 'vendor-resume-03-overlap',
        };
        const tracked: TrackedSession = {
          pid: outgoingPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          activeTurnId: 'turn-overlap-03',
          plannedRestartReason: 'automatic_group_switch',
          spawnOptions,
        };
        const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, tracked]]);
        const connectedServicesRestartRequestedPids = new Set<number>([outgoingPid]);
        const respawnDebugLogs: Array<{ message: string; payload?: unknown }> = [];
        const staging = createDeferred();
        const enqueueDaemonTerminalExactTurnEnd = vi.fn(async () => {})
          .mockImplementationOnce(() => staging.promise);
        const updateSessionMarkerActiveTurnFn = vi.fn(async () => true);
        const spawnSession = vi.fn(async () => {
          pidToTrackedSession.set(replacementPid, {
            pid: replacementPid,
            startedBy: 'daemon',
            happySessionId: sessionId,
            spawnOptions,
          });
          return { type: 'success' as const, sessionId, pid: replacementPid };
        });
        const onRespawnSuccess = vi.fn(({ previousPid }: { previousPid: number }) => {
          connectedServicesRestartRequestedPids.delete(previousPid);
        });

        const respawnManager = createSessionRunnerRespawnManager({
          enabled: false,
          maxRestarts: 2,
          maxIntendedRestarts: 3,
          baseDelayMs: 50,
          maxDelayMs: 50,
          jitterMs: 0,
          isSessionAlreadyRunning: async (id) =>
            Array.from(pidToTrackedSession.values()).some((entry) => entry.happySessionId === id),
          spawnSession,
          onRespawnSuccess,
          random: () => 0,
          logDebug: (message, payload) => {
            respawnDebugLogs.push({ message, payload });
          },
          logWarn: () => {},
        });

        const onChildExited = createOnChildExited({
          pidToTrackedSession,
          spawnResourceCleanupByPid: new Map(),
          sessionAttachCleanupByPid: new Map(),
          getApiMachineForSessions: () => ({
            enqueueDaemonTerminalExactTurnEnd,
            captureMachineSessionTerminal: vi.fn(async () => ({
              v: 1 as const,
              status: 'already_inactive' as const,
              sessionId,
            })),
            finalizeMachineSessionTerminal: vi.fn(async () => ({
              v: 1 as const,
              status: 'closed' as const,
              sessionId,
            })),
          }),
          removeSessionMarkerFn: vi.fn(async () => {}),
          updateSessionMarkerActiveTurnFn,
          shouldPreserveSessionMarkerOnExit: ({ pid }) => connectedServicesRestartRequestedPids.has(pid),
          isExitUnexpectedOverride: (entry) => (connectedServicesRestartRequestedPids.has(entry.pid) ? true : null),
          onUnexpectedExit: (entry, exit) => {
            respawnManager.handleUnexpectedExit(entry, exit, {
              forceRestart: connectedServicesRestartRequestedPids.has(entry.pid),
              ...(entry.plannedRestartReason ? { restartReason: entry.plannedRestartReason } : {}),
            });
          },
        });

        const firstPromise = onChildExited(outgoingPid, firstExit);
        await vi.waitFor(() => expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(1));

        const secondPromise = onChildExited(outgoingPid, secondExit);
        expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(1);
        expect(pidToTrackedSession.get(outgoingPid)).toBe(tracked);

        if (stagingFails) staging.reject(new Error('transient_outbox_busy'));
        else staging.resolve();
        await Promise.all([firstPromise, secondPromise]);

        const stagingAttempts = stagingFails ? 2 : 1;
        expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(stagingAttempts);
        expect(updateSessionMarkerActiveTurnFn).toHaveBeenCalledTimes(1);
        expect(pidToTrackedSession.has(outgoingPid)).toBe(false);

        await vi.advanceTimersByTimeAsync(0);

        expect(spawnSession).toHaveBeenCalledTimes(1);
        expect(onRespawnSuccess).toHaveBeenCalledTimes(1);
        expect(connectedServicesRestartRequestedPids.has(outgoingPid)).toBe(false);

        const spawnAttempts = respawnDebugLogs.filter((entry) =>
          entry.message.includes('[DAEMON RUN] Respawning runner for session'),
        );
        expect(spawnAttempts).toHaveLength(1);
        expect(spawnAttempts[0]?.payload).toEqual(expect.objectContaining({
          attempt: 1,
          respawnKind: 'planned_runner_restart',
          previousPid: outgoingPid,
          triggerPid: outgoingPid,
          triggerExit: stagingFails ? secondExit : firstExit,
        }));

        // Late follow-up observation for the already-retired PID must remain a no-op.
        await onChildExited(outgoingPid, secondExit);
        await vi.advanceTimersByTimeAsync(100);
        expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(stagingAttempts);
        expect(spawnSession).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('attributes planned ESRCH overlap to the outgoing PID and an independent replacement crash to the replacement PID', async () => {
    vi.useFakeTimers();
    const outgoingPid = 7501;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((targetPid, signal) => {
      if (Math.abs(targetPid) === outgoingPid && signal === 'SIGTERM') {
        throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
      }
      throw new Error(`Unexpected process signal for PID ${targetPid}: ${String(signal)}`);
    });
    try {
      const sessionId = 'session-plan-retire-respawn-03';
      const replacementPid = 7602;
      const recoveredPid = 7703;
      const spawnOptions: SpawnSessionOptions = {
        directory: '/tmp/hap-td21',
        resume: 'vendor-resume-03-replacement',
      };
      const trackedOutgoing: TrackedSession = {
        pid: outgoingPid,
        startedBy: 'daemon',
        happySessionId: sessionId,
        processCommandHash: 'hash-outgoing',
        processStartTimeMs: 10_000,
        activeTurnId: 'outgoing-active-turn',
        spawnOptions,
      };
      const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, trackedOutgoing]]);
      const connectedServicesRestartRequestedPids = new Set<number>();
      const respawnDebugLogs: Array<{ message: string; payload?: unknown }> = [];
      const firstStaging = createDeferred();
      const enqueueDaemonTerminalExactTurnEnd = vi.fn(() => firstStaging.promise);

      let spawnCount = 0;
      const spawnSession = vi.fn(async () => {
        spawnCount += 1;
        const nextPid = spawnCount === 1 ? replacementPid : recoveredPid;
        pidToTrackedSession.set(nextPid, {
          pid: nextPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          processCommandHash: `hash-${nextPid}`,
          processStartTimeMs: 20_000 + spawnCount * 1_000,
          spawnOptions,
        });
        return { type: 'success' as const, sessionId, pid: nextPid };
      });

      const respawnManager = createSessionRunnerRespawnManager({
        enabled: true,
        maxRestarts: 2,
        maxIntendedRestarts: 3,
        baseDelayMs: 50,
        maxDelayMs: 50,
        jitterMs: 0,
        isSessionAlreadyRunning: async (id) =>
          Array.from(pidToTrackedSession.values()).some((entry) => entry.happySessionId === id),
        spawnSession,
        onRespawnSuccess: ({ previousPid }) => {
          connectedServicesRestartRequestedPids.delete(previousPid);
        },
        random: () => 0,
        logDebug: (message, payload) => {
          respawnDebugLogs.push({ message, payload });
        },
        logWarn: () => {},
      });

      const onChildExited = createOnChildExited({
        pidToTrackedSession,
        spawnResourceCleanupByPid: new Map(),
        sessionAttachCleanupByPid: new Map(),
        getApiMachineForSessions: () => ({
          enqueueDaemonTerminalExactTurnEnd,
          captureMachineSessionTerminal: vi.fn(async () => ({
            v: 1 as const,
            status: 'already_inactive' as const,
            sessionId,
          })),
          finalizeMachineSessionTerminal: vi.fn(async () => ({
            v: 1 as const,
            status: 'closed' as const,
            sessionId,
          })),
        }),
        removeSessionMarkerFn: vi.fn(async () => {}),
        updateSessionMarkerActiveTurnFn: vi.fn(async () => true),
        shouldPreserveSessionMarkerOnExit: ({ pid }) => connectedServicesRestartRequestedPids.has(pid),
        isExitUnexpectedOverride: (entry) => (connectedServicesRestartRequestedPids.has(entry.pid) ? true : null),
        onUnexpectedExit: (entry, exit) => {
          respawnManager.handleUnexpectedExit(entry, exit, {
            forceRestart: connectedServicesRestartRequestedPids.has(entry.pid),
            ...(entry.plannedRestartReason ? { restartReason: entry.plannedRestartReason } : {}),
          });
        },
      });

      let esrchObservation: Promise<void> | undefined;
      const restartPromise = requestPlannedRunnerRestart({
        sessionId,
        tracked: trackedOutgoing,
        reason: 'automatic_group_switch',
        deferral: { kind: 'none' },
        restartRequestedPids: connectedServicesRestartRequestedPids,
        pidToTrackedSession,
        isProcessSafeToSignal: async () => true,
        requestSignal: (request) => requestConnectedServiceSessionRestartSignal({
          pid: request.tracked.pid,
          delayMs: 0,
          preferProcessGroup: true,
          shouldSignal: request.shouldSignal,
          onSignalFailure: request.onSignalFailure,
          onProcessAlreadyMissing: request.onProcessAlreadyMissing,
        }),
        observeProcessMissing: (tracked, pid) => {
          if (pidToTrackedSession.get(pid) !== tracked) return;
          esrchObservation = onChildExited(pid, {
            reason: 'process-missing',
            code: null,
            signal: null,
            source: 'connected_service_restart_esrch',
          });
        },
      });

      await vi.waitFor(() => expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId, turnId: 'outgoing-active-turn' }),
      ));

      // Supervised child exit overlaps while ESRCH retirement is in flight.
      const overlappingChildExit = onChildExited(outgoingPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGKILL',
        source: 'child_exit',
      });

      firstStaging.resolve();
      await Promise.all([restartPromise, esrchObservation, overlappingChildExit]);
      expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);

      expect(spawnSession).toHaveBeenCalledTimes(1);
      expect(pidToTrackedSession.has(outgoingPid)).toBe(false);
      expect(pidToTrackedSession.has(replacementPid)).toBe(true);

      // Distinct replacement PID crashes unexpectedly and retries independently.
      await onChildExited(replacementPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGKILL',
        source: 'child_exit',
      });
      expect(pidToTrackedSession.has(replacementPid)).toBe(false);

      await vi.advanceTimersByTimeAsync(50);
      expect(spawnSession).toHaveBeenCalledTimes(2);
      expect(pidToTrackedSession.has(recoveredPid)).toBe(true);

      const spawnAttempts = respawnDebugLogs.filter((entry) =>
        entry.message.includes('[DAEMON RUN] Respawning runner for session'),
      );
      expect(spawnAttempts).toHaveLength(2);
      expect(spawnAttempts[0]?.payload).toEqual(expect.objectContaining({
        attempt: 1,
        respawnKind: 'planned_runner_restart',
        previousPid: outgoingPid,
        triggerPid: outgoingPid,
        triggerExit: {
          reason: 'process-missing',
          code: null,
          signal: null,
          source: 'connected_service_restart_esrch',
        },
      }));
      expect(spawnAttempts[1]?.payload).toEqual(expect.objectContaining({
        attempt: 1,
        respawnKind: 'respawn_retry',
        previousPid: replacementPid,
        triggerPid: replacementPid,
        triggerExit: {
          reason: 'process-exited',
          code: null,
          signal: 'SIGKILL',
          source: 'child_exit',
        },
      }));
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('preserves abort, promotion, and Stop custody alongside overlapping exit attribution', async () => {
    vi.useFakeTimers();
    const runnerPid = 7802;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((targetPid, signal) => {
      if (targetPid === runnerPid && signal === 0) return true;
      throw new Error(`Unexpected process signal for PID ${targetPid}: ${String(signal)}`);
    });
    try {
      // 1. Abort custody: superseded/aborted planned restart must not observe missing or schedule respawn.
      const abortPid = 7800;
      const abortSessionId = 'session-abort-custody';
      const abortTracked: TrackedSession = {
        pid: abortPid,
        startedBy: 'daemon',
        happySessionId: abortSessionId,
        processCommandHash: 'hash-abort',
        processStartTimeMs: 11_000,
        spawnOptions: { directory: '/tmp/hap-td21', resume: 'vendor-abort' },
      };
      const abortTrackedMap = new Map<number, TrackedSession>([[abortPid, abortTracked]]);
      const abortRestartPids = new Set<number>();
      const abortObserveMissing = vi.fn();
      const deferralQueue = createConnectedServiceSwitchDeferralQueue({
        timeoutMs: 1_000,
        disableDeferral: false,
      });
      let releaseCanSignal!: () => void;
      const canSignalHeld = new Promise<void>((resolve) => { releaseCanSignal = resolve; });
      let observedAbort = false;
      deferralQueue.recordTurnLifecycleEvent({ sessionId: abortSessionId, event: 'prompt_or_steer' });
      const abortedResult = requestPlannedRunnerRestart({
        sessionId: abortSessionId,
        tracked: abortTracked,
        reason: 'manual_switch',
        deferral: {
          kind: 'connected_service_switch',
          source: 'manual',
          policy: 'defer_until_turn_boundary',
          target: { serviceId: 'antigravity', profileId: 'p2', groupId: 'g1', generation: 2 },
          turnDeferralQueue: deferralQueue,
        },
        restartRequestedPids: abortRestartPids,
        pidToTrackedSession: abortTrackedMap,
        isProcessSafeToSignal: async () => true,
        canSignal: async (signal) => {
          signal.addEventListener('abort', () => { observedAbort = true; }, { once: true });
          await canSignalHeld;
          return true;
        },
        requestSignal: (request) => requestConnectedServiceSessionRestartSignal({
          pid: request.tracked.pid,
          delayMs: 0,
          shouldSignal: request.shouldSignal,
          onSignalFailure: request.onSignalFailure,
          onProcessAlreadyMissing: request.onProcessAlreadyMissing,
        }),
        observeProcessMissing: abortObserveMissing,
      });
      const rejected = expect(abortedResult).rejects.toMatchObject({ code: 'switch_execution_timeout' });
      deferralQueue.recordTurnLifecycleEvent({ sessionId: abortSessionId, event: 'assistant_message_end' });
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
      expect(observedAbort).toBe(true);
      expect(abortRestartPids.has(abortPid)).toBe(false);
      releaseCanSignal();
      await vi.advanceTimersByTimeAsync(100);
      expect(abortObserveMissing).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      await deferralQueue.cancelAll('daemon_shutdown');

      // 2. Promotion custody: overlapping ESRCH on wrapper PID while promoting to live runner PID
      //    does not retire or respawn; subsequent crash on promoted runner PID attributes runnerPid.
      const wrapperPid = 7801;
      const promoteSessionId = 'session-promote-custody';
      const spawnOptions: SpawnSessionOptions = {
        directory: '/tmp/hap-td21',
        resume: 'vendor-promote',
      };
      const promotedTracked: TrackedSession = {
        pid: wrapperPid,
        startedBy: 'daemon',
        happySessionId: promoteSessionId,
        sessionRunnerPid: runnerPid,
        spawnOptions,
      };
      const promoteMap = new Map<number, TrackedSession>([[wrapperPid, promotedTracked]]);
      const promoteLogs: Array<{ message: string; payload?: unknown }> = [];
      let releasePromotion!: (value: {
        sourceMarkerOwnership: { happySessionId: string };
        targetMarkerOwnership: null;
      }) => void;
      const promoteSessionMarkerFn = vi.fn(() => new Promise<{
        sourceMarkerOwnership: { happySessionId: string };
        targetMarkerOwnership: null;
      }>((resolve) => {
        releasePromotion = resolve;
      }));
      const promoteSpawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: promoteSessionId, pid: 7809 }));
      const promoteRespawnManager = createSessionRunnerRespawnManager({
        enabled: true,
        maxRestarts: 2,
        baseDelayMs: 50,
        maxDelayMs: 50,
        jitterMs: 0,
        isSessionAlreadyRunning: async (id) =>
          Array.from(promoteMap.values()).some((entry) => entry.happySessionId === id),
        spawnSession: promoteSpawnSession,
        random: () => 0,
        logDebug: (message, payload) => {
          promoteLogs.push({ message, payload });
        },
        logWarn: () => {},
      });
      const promoteOnChildExited = createOnChildExited({
        pidToTrackedSession: promoteMap,
        spawnResourceCleanupByPid: new Map(),
        sessionAttachCleanupByPid: new Map(),
        getApiMachineForSessions: () => null,
        removeSessionMarkerFn: vi.fn(async () => {}),
        promoteSessionMarkerFn,
        onUnexpectedExit: (entry, exit) => {
          promoteRespawnManager.handleUnexpectedExit(entry, exit);
        },
      });

      const wrapperExit = promoteOnChildExited(wrapperPid, {
        reason: 'process-exited',
        code: 0,
        signal: null,
        source: 'child_exit',
      });
      await vi.waitFor(() => expect(promoteSessionMarkerFn).toHaveBeenCalledTimes(1));
      const overlapWrapperEsrch = promoteOnChildExited(wrapperPid, {
        reason: 'process-missing',
        code: null,
        signal: null,
        source: 'connected_service_restart_esrch',
      });
      releasePromotion({ sourceMarkerOwnership: { happySessionId: promoteSessionId }, targetMarkerOwnership: null });
      await Promise.all([wrapperExit, overlapWrapperEsrch]);
      await vi.advanceTimersByTimeAsync(100);

      expect(promoteMap.has(wrapperPid)).toBe(false);
      expect(promoteMap.get(runnerPid)).toBe(promotedTracked);
      expect(promoteSpawnSession).not.toHaveBeenCalled();

      await promoteOnChildExited(runnerPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGKILL',
        source: 'child_exit',
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(promoteSpawnSession).toHaveBeenCalledTimes(1);
      const promotedAttempt = promoteLogs.find((entry) =>
        entry.message.includes('[DAEMON RUN] Respawning runner for session'),
      );
      expect(promotedAttempt?.payload).toEqual(expect.objectContaining({
        respawnKind: 'respawn_retry',
        previousPid: runnerPid,
        triggerPid: runnerPid,
        triggerExit: {
          reason: 'process-exited',
          code: null,
          signal: 'SIGKILL',
          source: 'child_exit',
        },
      }));

      // 3. Stop custody: overlapping ESRCH + child exit on a Stop-requested session coalesces to
      //    one settlement and schedules zero respawns.
      const stopPid = 7810;
      const stopSessionId = 'session-stop-custody';
      const stopTracked: TrackedSession = {
        pid: stopPid,
        startedBy: 'daemon',
        happySessionId: stopSessionId,
        stopRequestedAtMs: 5_000,
        activeTurnId: 'stop-active-turn',
        spawnOptions,
      };
      const stopMap = new Map<number, TrackedSession>([[stopPid, stopTracked]]);
      const stopRestartPids = new Set<number>([stopPid]);
      const stopSpawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: stopSessionId }));
      const stopRespawnManager = createSessionRunnerRespawnManager({
        enabled: true,
        maxRestarts: 2,
        maxIntendedRestarts: 3,
        baseDelayMs: 50,
        maxDelayMs: 50,
        jitterMs: 0,
        isSessionAlreadyRunning: async () => false,
        spawnSession: stopSpawnSession,
        random: () => 0,
        logDebug: () => {},
        logWarn: () => {},
      });
      stopRespawnManager.markStopRequested(stopSessionId, {
        reason: 'daemon_stop_session',
        requestedAtMs: 5_000,
      });
      const stopStaging = createDeferred();
      const enqueueStopTurnEnd = vi.fn(() => stopStaging.promise);
      const stopOnChildExited = createOnChildExited({
        pidToTrackedSession: stopMap,
        spawnResourceCleanupByPid: new Map(),
        sessionAttachCleanupByPid: new Map(),
        getApiMachineForSessions: () => ({
          enqueueDaemonTerminalExactTurnEnd: enqueueStopTurnEnd,
          captureMachineSessionTerminal: vi.fn(async () => ({
            v: 1 as const,
            status: 'already_inactive' as const,
            sessionId: stopSessionId,
          })),
          finalizeMachineSessionTerminal: vi.fn(async () => ({
            v: 1 as const,
            status: 'closed' as const,
            sessionId: stopSessionId,
          })),
        }),
        removeSessionMarkerFn: vi.fn(async () => {}),
        isExitUnexpectedOverride: (entry) => (stopRestartPids.has(entry.pid) ? true : null),
        onUnexpectedExit: (entry, exit) => {
          stopRespawnManager.handleUnexpectedExit(entry, exit, {
            forceRestart: stopRestartPids.has(entry.pid),
          });
        },
      });

      const stopEsrch = stopOnChildExited(stopPid, {
        reason: 'process-missing',
        code: null,
        signal: null,
        source: 'connected_service_restart_esrch',
      });
      await vi.waitFor(() => expect(enqueueStopTurnEnd).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: stopSessionId, turnId: 'stop-active-turn' }),
      ));
      const stopChildExit = stopOnChildExited(stopPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGTERM',
        source: 'child_exit',
      });
      stopStaging.resolve();
      await Promise.all([stopEsrch, stopChildExit]);
      await vi.advanceTimersByTimeAsync(100);

      expect(enqueueStopTurnEnd).toHaveBeenCalledTimes(1);
      expect(stopMap.has(stopPid)).toBe(false);
      expect(stopSpawnSession).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
