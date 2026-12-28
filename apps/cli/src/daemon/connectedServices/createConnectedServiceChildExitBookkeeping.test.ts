import { mkdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { SpawnSessionOptions } from '@/rpc/handlers/registerSessionHandlers';
import { createTempDir, removeTempDir } from '@/testkit/fs/tempDir';

import { createSessionRunnerRespawnManager } from '../processSupervision/sessionRunnerRespawn';
import { createOnChildExited, type ChildExit } from '../sessions/onChildExited';
import type { TrackedSession } from '../types';
import { createConnectedServiceChildExitBookkeeping } from './createConnectedServiceChildExitBookkeeping';
import { ConnectedServiceGroupHomeCleanupScheduler } from './homes/ConnectedServiceGroupHomeCleanupScheduler';
import { resolveConnectedServiceGroupHomeDir } from './homes/resolveConnectedServiceHomeDir';
import { ConnectedServiceMaterializedHomeCleanupScheduler } from './materialize/cleanup/ConnectedServiceMaterializedHomeCleanupScheduler';
import { normalizeMaterializationKeyForPath } from './materialize/normalizeMaterializationKeyForPath';
import { ConnectedServiceRuntimeAuthSwitchAttemptTracker } from './runtimeAuth/ConnectedServiceRuntimeAuthSwitchAttemptTracker';
import { createConnectedServiceSessionAuthSwitchCore } from './runtimeAuth/connectedServiceSessionAuthSwitchCore';
import { ConnectedServiceRuntimeRegistry } from './runtimeRegistry/registry';
import { createConnectedServiceSwitchDeferralQueue } from './sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import { createConnectedServiceSessionRestartAmplificationGuard } from './sessionAuthSwitch/requestConnectedServiceSessionRestartSignal';

async function touchOld(path: string, nowMs: number, ageMs: number): Promise<void> {
  const time = new Date(nowMs - ageMs);
  await utimes(path, time, time);
}

describe('createConnectedServiceChildExitBookkeeping', () => {
  it.each<readonly [string, ChildExit, ChildExit]>([
    [
      'ESRCH then child exit',
      { reason: 'process-missing', code: null, signal: null, source: 'connected_service_restart_esrch' },
      { reason: 'process-exited', code: null, signal: 'SIGKILL', source: 'child_exit' },
    ],
    [
      'child exit then ESRCH',
      { reason: 'process-exited', code: null, signal: 'SIGKILL', source: 'child_exit' },
      { reason: 'process-missing', code: null, signal: null, source: 'connected_service_restart_esrch' },
    ],
  ])(
    'runs connected-service exit bookkeeping once for overlapping %s and late follow-up observations',
    async (_label, firstExit, secondExit) => {
      vi.useFakeTimers();
      const root = await createTempDir('happier-exit-bookkeeping-overlap-');
      try {
        const nowMs = 100_000;
        const sessionId = 'session-exit-bookkeeping-overlap';
        const outgoingPid = 114001;
        const replacementPid = 114002;
        const materializationKey = 'csm_overlap';
        const spawnOptions: SpawnSessionOptions = {
          directory: root,
          backendTarget: { kind: 'builtInAgent', agentId: 'codex' },
          resume: 'vendor-resume-1',
        };
        const tracked: TrackedSession = {
          pid: outgoingPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          activeTurnId: 'turn-overlap-1',
          spawnOptions,
        };
        const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, tracked]]);
        const connectedServicesRestartRequestedPids = new Set<number>([outgoingPid]);
        const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
        runtimeRegistry.registerTarget({
          pid: outgoingPid,
          sessionId,
          agentId: 'codex',
          materializationKey,
          connectedServicesBindingsRaw: {
            v: 1,
            bindingsByServiceId: {
              'openai-codex': { source: 'connected', selection: 'group', groupId: 'grp-overlap', profileId: 'work' },
            },
          },
        });
        const unregisterPidSpy = vi.spyOn(runtimeRegistry, 'unregisterPid');

        const emittedEvents: Array<Readonly<{ sessionId: string; event: unknown }>> = [];
        const deferralQueue = createConnectedServiceSwitchDeferralQueue({
          timeoutMs: 60_000,
          disableDeferral: false,
          emitSessionEvent: (targetSessionId, event) => {
            emittedEvents.push({ sessionId: targetSessionId, event });
          },
        });
        deferralQueue.recordTurnLifecycleEvent({ sessionId, turnId: 'turn-overlap-1', event: 'task_started' });
        const deferredSwitch = deferralQueue.requestSwitch({
          sessionId,
          policy: 'defer_until_turn_boundary',
          source: 'automatic',
          target: { serviceId: 'openai-codex', profileId: 'backup', groupId: 'grp-overlap', generation: 2 },
          runSwitch: async () => ({ ok: true }),
        });
        const cancelSessionSpy = vi.spyOn(deferralQueue, 'cancelSession');

        const switchAttempts = new ConnectedServiceRuntimeAuthSwitchAttemptTracker({
          nowMs: () => nowMs,
          windowMs: 60_000,
        });
        const clearAttemptsSpy = vi.spyOn(switchAttempts, 'clearSession');
        const switchCore = createConnectedServiceSessionAuthSwitchCore();
        const clearCoreSpy = vi.spyOn(switchCore, 'clearSession');
        const amplificationGuard = createConnectedServiceSessionRestartAmplificationGuard();

        const groupHome = resolveConnectedServiceGroupHomeDir({
          activeServerDir: root,
          serviceId: 'openai-codex',
          groupId: 'grp-overlap',
          agentId: 'codex',
        });
        await mkdir(groupHome, { recursive: true });
        let groupAuthorityCalls = 0;
        const groupHomeCleanupScheduler = new ConnectedServiceGroupHomeCleanupScheduler({
          activeServerDir: root,
          runtimeRegistry,
          hasLiveTarget: () => false,
          resolveGroupDeletionAuthority: async () => {
            groupAuthorityCalls += 1;
            return { status: 'deleted' };
          },
        });
        await expect(groupHomeCleanupScheduler.scheduleDeletedGroupCleanup({
          serviceId: 'openai-codex',
          groupId: 'grp-overlap',
          agentId: 'codex',
        })).resolves.toMatchObject({ cleaned: false, pending: true });
        const cleanupGroupSpy = vi.spyOn(groupHomeCleanupScheduler, 'cleanupPendingDeletedGroupHomes');

        const materializedBaseDir = join(root, 'materialized');
        const materializedHome = join(materializedBaseDir, normalizeMaterializationKeyForPath(materializationKey), 'codex');
        await mkdir(materializedHome, { recursive: true });
        await touchOld(materializedHome, nowMs, 60_000);
        const materializedHomeCleanupScheduler = new ConnectedServiceMaterializedHomeCleanupScheduler({
          baseDir: materializedBaseDir,
          nowMs: () => nowMs,
          rootTtlMs: 10_000,
          attemptsTtlMs: 10_000,
          runtimeRegistry,
          hasLiveTarget: () => false,
          listRetainedIdentityIds: async () => new Set(),
        });
        await expect(materializedHomeCleanupScheduler.reconcileMaterializedHomes()).resolves.toEqual([]);
        const cleanupMaterializedSpy = vi.spyOn(materializedHomeCleanupScheduler, 'cleanupPendingMaterializedHomes');

        const spawnSession = vi.fn(async (_opts: SpawnSessionOptions) => {
          pidToTrackedSession.set(replacementPid, {
            pid: replacementPid,
            startedBy: 'daemon',
            happySessionId: sessionId,
            spawnOptions,
          });
          return { type: 'success' as const, sessionId };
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
          onRespawnSuccess: ({ previousPid }) => {
            connectedServicesRestartRequestedPids.delete(previousPid);
          },
          random: () => 0,
          logDebug: () => {},
          logWarn: () => {},
        });

        let releaseStaging!: () => void;
        const pendingStaging = new Promise<void>((resolve) => { releaseStaging = resolve; });
        const enqueueExactTurnEnd = vi.fn(() => pendingStaging);

        const bookkeeping = createConnectedServiceChildExitBookkeeping({
          pidToTrackedSession,
          connectedServicesRestartRequestedPids,
          connectedServiceRuntimeRegistry: runtimeRegistry,
          connectedServiceRestartAmplificationGuard: amplificationGuard,
          connectedServiceTurnDeferralQueue: deferralQueue,
          connectedServiceRuntimeAuthSwitchAttempts: switchAttempts,
          connectedServiceSessionAuthSwitchCore: switchCore,
          connectedServiceGroupHomeCleanupScheduler: groupHomeCleanupScheduler,
          connectedServiceMaterializedHomeCleanupScheduler: materializedHomeCleanupScheduler,
        });

        const onChildExitedBase = createOnChildExited({
          pidToTrackedSession,
          spawnResourceCleanupByPid: new Map(),
          sessionAttachCleanupByPid: new Map(),
          getApiMachineForSessions: () => ({ enqueueDaemonTerminalExactTurnEnd: enqueueExactTurnEnd }),
          removeSessionMarkerFn: vi.fn(async () => {}),
          updateSessionMarkerActiveTurnFn: vi.fn(async () => true),
          shouldPreserveSessionMarkerOnExit: ({ pid }) => connectedServicesRestartRequestedPids.has(pid),
          isExitUnexpectedOverride: bookkeeping.isExitUnexpectedOverride,
          onPidPromoted: bookkeeping.onPidPromoted,
          onUnexpectedExit: (entry, exit) => {
            respawnManager.handleUnexpectedExit(entry, exit, {
              forceRestart: bookkeeping.isRestartRequestedForTracked(entry),
            });
          },
          onTrackedSessionRetired: bookkeeping.onTrackedSessionRetired,
        });
        const onChildExited = async (pid: number, exit: ChildExit) => {
          await onChildExitedBase(pid, exit);
        };

        const firstRetirement = onChildExited(outgoingPid, firstExit);
        const secondRetirement = onChildExited(outgoingPid, secondExit);
        const heartbeatRetirement = onChildExited(outgoingPid, {
          reason: 'process-missing',
          code: null,
          signal: null,
        });
        await Promise.resolve();

        // Nothing runs until durable retirement completes.
        expect(unregisterPidSpy).not.toHaveBeenCalled();
        expect(cancelSessionSpy).not.toHaveBeenCalled();
        expect(cleanupGroupSpy).not.toHaveBeenCalled();
        expect(cleanupMaterializedSpy).not.toHaveBeenCalled();

        releaseStaging();
        await Promise.all([firstRetirement, secondRetirement, heartbeatRetirement]);

        expect(unregisterPidSpy).toHaveBeenCalledTimes(1);
        expect(unregisterPidSpy).toHaveBeenCalledWith(outgoingPid);
        expect(cancelSessionSpy).toHaveBeenCalledTimes(1);
        expect(cancelSessionSpy).toHaveBeenCalledWith(sessionId, 'session_restarting');
        expect(clearAttemptsSpy).not.toHaveBeenCalled();
        expect(clearCoreSpy).not.toHaveBeenCalled();
        expect(cleanupGroupSpy).toHaveBeenCalledTimes(1);
        expect(cleanupMaterializedSpy).toHaveBeenCalledTimes(1);
        await expect(cleanupGroupSpy.mock.results[0]?.value).resolves.toEqual([
          { cleaned: true, path: groupHome },
        ]);
        await expect(cleanupMaterializedSpy.mock.results[0]?.value).resolves.toEqual([
          { cleaned: true, kind: 'home', path: materializedHome },
        ]);
        await expect(deferredSwitch).resolves.toBeUndefined();
        expect(emittedEvents.some((entry) => (
          typeof entry.event === 'object'
          && entry.event !== null
          && 'outcome' in entry.event
          && (entry.event as { outcome?: unknown }).outcome === 'cancelled'
        ))).toBe(false);

        await vi.advanceTimersByTimeAsync(0);
        expect(spawnSession).toHaveBeenCalledTimes(1);
        expect(groupAuthorityCalls).toBe(1);

        // Late follow-up observation for the already-retired PID must not re-run bookkeeping.
        await onChildExited(outgoingPid, secondExit);
        expect(unregisterPidSpy).toHaveBeenCalledTimes(1);
        expect(cancelSessionSpy).toHaveBeenCalledTimes(1);
        expect(cleanupGroupSpy).toHaveBeenCalledTimes(1);
        expect(cleanupMaterializedSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        await removeTempDir(root);
      }
    },
  );

  it('preserves wrapper PID promotion and runs retirement bookkeeping once when the promoted runner exits', async () => {
    const sessionId = 'session-wrapper-promotion';
    const wrapperPid = 200101;
    const runnerPid = process.pid; // Live PID so createOnChildExited promotes wrapper -> runner.
    const tracked: TrackedSession = {
      pid: wrapperPid,
      sessionRunnerPid: runnerPid,
      startedBy: 'daemon',
      happySessionId: sessionId,
    };
    const pidToTrackedSession = new Map<number, TrackedSession>([[wrapperPid, tracked]]);
    const connectedServicesRestartRequestedPids = new Set<number>([wrapperPid]);
    const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
    runtimeRegistry.registerTarget({
      pid: wrapperPid,
      sessionId,
      agentId: 'codex',
      materializationKey: 'csm_wrapper',
      connectedServicesBindingsRaw: null,
    });
    const transferPidSpy = vi.spyOn(runtimeRegistry, 'transferPid');
    const unregisterPidSpy = vi.spyOn(runtimeRegistry, 'unregisterPid');

    const deferralQueue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });
    const cancelSessionSpy = vi.spyOn(deferralQueue, 'cancelSession');
    const switchAttempts = new ConnectedServiceRuntimeAuthSwitchAttemptTracker({
      nowMs: () => 1_000,
      windowMs: 60_000,
    });
    const clearAttemptsSpy = vi.spyOn(switchAttempts, 'clearSession');
    const switchCore = createConnectedServiceSessionAuthSwitchCore();
    const clearCoreSpy = vi.spyOn(switchCore, 'clearSession');
    const amplificationGuard = createConnectedServiceSessionRestartAmplificationGuard();
    const guardTransferSpy = vi.spyOn(amplificationGuard, 'transferPid');
    const cleanupGroupSpy = vi.fn(async () => []);
    const cleanupMaterializedSpy = vi.fn(async () => []);

    const bookkeeping = createConnectedServiceChildExitBookkeeping({
      pidToTrackedSession,
      connectedServicesRestartRequestedPids,
      connectedServiceRuntimeRegistry: runtimeRegistry,
      connectedServiceRestartAmplificationGuard: amplificationGuard,
      connectedServiceTurnDeferralQueue: deferralQueue,
      connectedServiceRuntimeAuthSwitchAttempts: switchAttempts,
      connectedServiceSessionAuthSwitchCore: switchCore,
      connectedServiceGroupHomeCleanupScheduler: { cleanupPendingDeletedGroupHomes: cleanupGroupSpy },
      connectedServiceMaterializedHomeCleanupScheduler: { cleanupPendingMaterializedHomes: cleanupMaterializedSpy },
    });

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn: vi.fn(async () => {}),
      isExitUnexpectedOverride: bookkeeping.isExitUnexpectedOverride,
      onPidPromoted: bookkeeping.onPidPromoted,
      onTrackedSessionRetired: bookkeeping.onTrackedSessionRetired,
    });

    // Wrapper exit promotes to runnerPid without running retirement bookkeeping.
    await onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null, source: 'child_exit' });

    expect(pidToTrackedSession.has(wrapperPid)).toBe(false);
    expect(pidToTrackedSession.get(runnerPid)?.pid).toBe(runnerPid);
    expect(transferPidSpy).toHaveBeenCalledExactlyOnceWith(wrapperPid, runnerPid);
    expect(guardTransferSpy).toHaveBeenCalledExactlyOnceWith(wrapperPid, runnerPid);
    expect(connectedServicesRestartRequestedPids.has(wrapperPid)).toBe(false);
    expect(connectedServicesRestartRequestedPids.has(runnerPid)).toBe(true);
    expect(runtimeRegistry.getByPid(runnerPid)?.sessionId).toBe(sessionId);
    expect(unregisterPidSpy).not.toHaveBeenCalled();
    expect(cancelSessionSpy).not.toHaveBeenCalled();
    expect(cleanupGroupSpy).not.toHaveBeenCalled();
    expect(cleanupMaterializedSpy).not.toHaveBeenCalled();

    // When the promoted runner later retires, connected-service bookkeeping runs once with
    // the transferred restart-requested intent preserved.
    await onChildExited(runnerPid, { reason: 'process-exited', code: null, signal: 'SIGTERM', source: 'child_exit' });

    expect(pidToTrackedSession.has(runnerPid)).toBe(false);
    expect(unregisterPidSpy).toHaveBeenCalledExactlyOnceWith(runnerPid);
    expect(cancelSessionSpy).toHaveBeenCalledExactlyOnceWith(sessionId, 'session_restarting');
    expect(clearAttemptsSpy).not.toHaveBeenCalled();
    expect(clearCoreSpy).not.toHaveBeenCalled();
    expect(cleanupGroupSpy).toHaveBeenCalledTimes(1);
    expect(cleanupMaterializedSpy).toHaveBeenCalledTimes(1);
  });

  it('settles deferred restarts cleanly even on synchronous terminal respawn suppression and retires replacements independently', async () => {
    vi.useFakeTimers();
    try {
      const sessionId = 'session-independent-replacement';
      const outgoingPid = 300101;
      const replacementPid = 300102;
      const spawnOptions: SpawnSessionOptions = {
        directory: '/tmp/hap-fqx1',
        backendTarget: { kind: 'builtInAgent', agentId: 'codex' },
        resume: 'vendor-resume-2',
      };
      const pidToTrackedSession = new Map<number, TrackedSession>([
        [outgoingPid, { pid: outgoingPid, startedBy: 'daemon', happySessionId: sessionId, spawnOptions }],
      ]);
      const connectedServicesRestartRequestedPids = new Set<number>([outgoingPid]);
      const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
      runtimeRegistry.registerTarget({ pid: outgoingPid, sessionId, agentId: 'codex', connectedServicesBindingsRaw: null });
      const unregisterPidSpy = vi.spyOn(runtimeRegistry, 'unregisterPid');

      const deferralQueue = createConnectedServiceSwitchDeferralQueue({
        timeoutMs: 60_000,
        disableDeferral: false,
      });
      const cancelSessionSpy = vi.spyOn(deferralQueue, 'cancelSession');
      const switchAttempts = new ConnectedServiceRuntimeAuthSwitchAttemptTracker({
        nowMs: () => 1_000,
        windowMs: 60_000,
      });
      const clearAttemptsSpy = vi.spyOn(switchAttempts, 'clearSession');
      const switchCore = createConnectedServiceSessionAuthSwitchCore();
      const clearCoreSpy = vi.spyOn(switchCore, 'clearSession');
      const amplificationGuard = createConnectedServiceSessionRestartAmplificationGuard();
      const cleanupGroupSpy = vi.fn(async () => []);
      const cleanupMaterializedSpy = vi.fn(async () => []);

      const spawnSession = vi.fn(async () => {
        pidToTrackedSession.set(replacementPid, {
          pid: replacementPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          spawnOptions,
        });
        runtimeRegistry.registerTarget({ pid: replacementPid, sessionId, agentId: 'codex', connectedServicesBindingsRaw: null });
        return { type: 'success' as const, sessionId };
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
        onRespawnSuccess: ({ previousPid }) => {
          connectedServicesRestartRequestedPids.delete(previousPid);
        },
        onRespawnTerminal: ({ previousPid }) => {
          connectedServicesRestartRequestedPids.delete(previousPid);
        },
        random: () => 0,
        logDebug: () => {},
        logWarn: () => {},
      });

      const bookkeeping = createConnectedServiceChildExitBookkeeping({
        pidToTrackedSession,
        connectedServicesRestartRequestedPids,
        connectedServiceRuntimeRegistry: runtimeRegistry,
        connectedServiceRestartAmplificationGuard: amplificationGuard,
        connectedServiceTurnDeferralQueue: deferralQueue,
        connectedServiceRuntimeAuthSwitchAttempts: switchAttempts,
        connectedServiceSessionAuthSwitchCore: switchCore,
        connectedServiceGroupHomeCleanupScheduler: { cleanupPendingDeletedGroupHomes: cleanupGroupSpy },
        connectedServiceMaterializedHomeCleanupScheduler: { cleanupPendingMaterializedHomes: cleanupMaterializedSpy },
      });

      const onChildExited = createOnChildExited({
        pidToTrackedSession,
        spawnResourceCleanupByPid: new Map(),
        sessionAttachCleanupByPid: new Map(),
        getApiMachineForSessions: () => null,
        removeSessionMarkerFn: vi.fn(async () => {}),
        shouldPreserveSessionMarkerOnExit: ({ pid }) => connectedServicesRestartRequestedPids.has(pid),
        isExitUnexpectedOverride: bookkeeping.isExitUnexpectedOverride,
        onPidPromoted: bookkeeping.onPidPromoted,
        onUnexpectedExit: (entry, exit) => {
          respawnManager.handleUnexpectedExit(entry, exit, {
            forceRestart: bookkeeping.isRestartRequestedForTracked(entry),
          });
        },
        onTrackedSessionRetired: bookkeeping.onTrackedSessionRetired,
      });

      // Outgoing intended restart retires with session_restarting and leaves switch state intact.
      await onChildExited(outgoingPid, {
        reason: 'process-missing',
        code: null,
        signal: null,
        source: 'connected_service_restart_esrch',
      });
      expect(unregisterPidSpy).toHaveBeenCalledTimes(1);
      expect(cancelSessionSpy).toHaveBeenLastCalledWith(sessionId, 'session_restarting');
      expect(clearAttemptsSpy).not.toHaveBeenCalled();
      expect(clearCoreSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(0);
      expect(spawnSession).toHaveBeenCalledTimes(1);
      expect(pidToTrackedSession.has(replacementPid)).toBe(true);

      // Replacement crashes unexpectedly -> retires independently as session_terminated and clears switch state.
      await onChildExited(replacementPid, {
        reason: 'process-exited',
        code: 1,
        signal: null,
        source: 'child_exit',
      });
      expect(unregisterPidSpy).toHaveBeenCalledTimes(2);
      expect(unregisterPidSpy).toHaveBeenLastCalledWith(replacementPid);
      expect(cancelSessionSpy).toHaveBeenCalledTimes(2);
      expect(cancelSessionSpy).toHaveBeenLastCalledWith(sessionId, 'session_terminated');
      expect(clearAttemptsSpy).toHaveBeenCalledExactlyOnceWith(sessionId);
      expect(clearCoreSpy).toHaveBeenCalledExactlyOnceWith(sessionId);
      expect(cleanupGroupSpy).toHaveBeenCalledTimes(2);
      expect(cleanupMaterializedSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not run post-retirement bookkeeping when durable exit staging fails, then runs once on retry', async () => {
    const sessionId = 'session-staging-failure';
    const pid = 400101;
    const tracked: TrackedSession = {
      pid,
      startedBy: 'daemon',
      happySessionId: sessionId,
      activeTurnId: 'turn-retry-1',
    };
    const pidToTrackedSession = new Map<number, TrackedSession>([[pid, tracked]]);
    const connectedServicesRestartRequestedPids = new Set<number>([pid]);
    const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
    runtimeRegistry.registerTarget({ pid, sessionId, agentId: 'codex', connectedServicesBindingsRaw: null });
    const unregisterPidSpy = vi.spyOn(runtimeRegistry, 'unregisterPid');

    const deferralQueue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });
    const cancelSessionSpy = vi.spyOn(deferralQueue, 'cancelSession');
    const switchAttempts = new ConnectedServiceRuntimeAuthSwitchAttemptTracker({
      nowMs: () => 1_000,
      windowMs: 60_000,
    });
    const switchCore = createConnectedServiceSessionAuthSwitchCore();
    const amplificationGuard = createConnectedServiceSessionRestartAmplificationGuard();
    const cleanupGroupSpy = vi.fn(async () => []);
    const cleanupMaterializedSpy = vi.fn(async () => []);

    let failOnce = true;
    const enqueueExactTurnEnd = vi.fn(async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient_staging_error');
      }
    });

    const bookkeeping = createConnectedServiceChildExitBookkeeping({
      pidToTrackedSession,
      connectedServicesRestartRequestedPids,
      connectedServiceRuntimeRegistry: runtimeRegistry,
      connectedServiceRestartAmplificationGuard: amplificationGuard,
      connectedServiceTurnDeferralQueue: deferralQueue,
      connectedServiceRuntimeAuthSwitchAttempts: switchAttempts,
      connectedServiceSessionAuthSwitchCore: switchCore,
      connectedServiceGroupHomeCleanupScheduler: { cleanupPendingDeletedGroupHomes: cleanupGroupSpy },
      connectedServiceMaterializedHomeCleanupScheduler: { cleanupPendingMaterializedHomes: cleanupMaterializedSpy },
    });

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => ({ enqueueDaemonTerminalExactTurnEnd: enqueueExactTurnEnd }),
      removeSessionMarkerFn: vi.fn(async () => {}),
      updateSessionMarkerActiveTurnFn: vi.fn(async () => true),
      shouldPreserveSessionMarkerOnExit: ({ pid: targetPid }) => connectedServicesRestartRequestedPids.has(targetPid),
      isExitUnexpectedOverride: bookkeeping.isExitUnexpectedOverride,
      onPidPromoted: bookkeeping.onPidPromoted,
      onTrackedSessionRetired: bookkeeping.onTrackedSessionRetired,
    });

    await expect(onChildExited(pid, {
      reason: 'process-missing',
      code: null,
      signal: null,
      source: 'connected_service_restart_esrch',
    })).rejects.toThrow('transient_staging_error');

    expect(pidToTrackedSession.has(pid)).toBe(true);
    expect(unregisterPidSpy).not.toHaveBeenCalled();
    expect(cancelSessionSpy).not.toHaveBeenCalled();
    expect(cleanupGroupSpy).not.toHaveBeenCalled();
    expect(cleanupMaterializedSpy).not.toHaveBeenCalled();

    await onChildExited(pid, {
      reason: 'process-exited',
      code: null,
      signal: 'SIGKILL',
      source: 'child_exit',
    });

    expect(pidToTrackedSession.has(pid)).toBe(false);
    expect(unregisterPidSpy).toHaveBeenCalledExactlyOnceWith(pid);
    expect(cancelSessionSpy).toHaveBeenCalledExactlyOnceWith(sessionId, 'session_restarting');
    expect(cleanupGroupSpy).toHaveBeenCalledTimes(1);
    expect(cleanupMaterializedSpy).toHaveBeenCalledTimes(1);
  });

  it('preserves session_restarting deferral settlement when synchronous terminal respawn suppression clears restartRequestedPids inside onUnexpectedExit', async () => {
    const sessionId = 'session-sync-terminal-suppression';
    const pid = 500101;
    // Missing spawnOptions triggers synchronous onRespawnTerminal inside handleUnexpectedExit.
    const tracked: TrackedSession = {
      pid,
      startedBy: 'daemon',
      happySessionId: sessionId,
    };
    const pidToTrackedSession = new Map<number, TrackedSession>([[pid, tracked]]);
    const connectedServicesRestartRequestedPids = new Set<number>([pid]);
    const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
    runtimeRegistry.registerTarget({ pid, sessionId, agentId: 'codex', connectedServicesBindingsRaw: null });

    const deferralQueue = createConnectedServiceSwitchDeferralQueue({
      timeoutMs: 60_000,
      disableDeferral: false,
    });
    const cancelSessionSpy = vi.spyOn(deferralQueue, 'cancelSession');
    const switchAttempts = new ConnectedServiceRuntimeAuthSwitchAttemptTracker({
      nowMs: () => 1_000,
      windowMs: 60_000,
    });
    const clearAttemptsSpy = vi.spyOn(switchAttempts, 'clearSession');
    const switchCore = createConnectedServiceSessionAuthSwitchCore();
    const clearCoreSpy = vi.spyOn(switchCore, 'clearSession');
    const amplificationGuard = createConnectedServiceSessionRestartAmplificationGuard();
    const onRespawnTerminal = vi.fn(({ previousPid }: Readonly<{ previousPid: number }>) => {
      connectedServicesRestartRequestedPids.delete(previousPid);
    });

    const respawnManager = createSessionRunnerRespawnManager({
      enabled: false,
      maxRestarts: 2,
      maxIntendedRestarts: 3,
      baseDelayMs: 50,
      maxDelayMs: 50,
      jitterMs: 0,
      isSessionAlreadyRunning: async () => false,
      spawnSession: vi.fn(async () => ({ type: 'success' as const, sessionId })),
      onRespawnTerminal,
      random: () => 0,
      logDebug: () => {},
      logWarn: () => {},
    });

    const bookkeeping = createConnectedServiceChildExitBookkeeping({
      pidToTrackedSession,
      connectedServicesRestartRequestedPids,
      connectedServiceRuntimeRegistry: runtimeRegistry,
      connectedServiceRestartAmplificationGuard: amplificationGuard,
      connectedServiceTurnDeferralQueue: deferralQueue,
      connectedServiceRuntimeAuthSwitchAttempts: switchAttempts,
      connectedServiceSessionAuthSwitchCore: switchCore,
      connectedServiceGroupHomeCleanupScheduler: { cleanupPendingDeletedGroupHomes: vi.fn(async () => []) },
      connectedServiceMaterializedHomeCleanupScheduler: { cleanupPendingMaterializedHomes: vi.fn(async () => []) },
    });

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn: vi.fn(async () => {}),
      isExitUnexpectedOverride: bookkeeping.isExitUnexpectedOverride,
      onPidPromoted: bookkeeping.onPidPromoted,
      onUnexpectedExit: (entry, exit) => {
        respawnManager.handleUnexpectedExit(entry, exit, {
          forceRestart: bookkeeping.isRestartRequestedForTracked(entry),
        });
      },
      onTrackedSessionRetired: bookkeeping.onTrackedSessionRetired,
    });

    await onChildExited(pid, {
      reason: 'process-missing',
      code: null,
      signal: null,
      source: 'connected_service_restart_esrch',
    });

    expect(onRespawnTerminal).toHaveBeenCalledTimes(1);
    expect(connectedServicesRestartRequestedPids.has(pid)).toBe(false);
    expect(cancelSessionSpy).toHaveBeenCalledExactlyOnceWith(sessionId, 'session_restarting');
    expect(clearAttemptsSpy).not.toHaveBeenCalled();
    expect(clearCoreSpy).not.toHaveBeenCalled();
  });
});
