import { access, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSessionRunnerRespawnManager } from '../processSupervision/sessionRunnerRespawn';
import { createOnChildExited } from '../sessions/onChildExited';
import type { TrackedSession } from '../types';
import { createConnectedServiceChildExitBookkeeping } from './createConnectedServiceChildExitBookkeeping';
import { ConnectedServiceGroupHomeCleanupScheduler } from './homes/ConnectedServiceGroupHomeCleanupScheduler';
import { resolveConnectedServiceGroupHomeDir } from './homes/resolveConnectedServiceHomeDir';
import { ConnectedServiceMaterializedHomeCleanupScheduler } from './materialize/cleanup/ConnectedServiceMaterializedHomeCleanupScheduler';
import { normalizeMaterializationKeyForPath } from './materialize/normalizeMaterializationKeyForPath';
import { ConnectedServiceRuntimeRegistry } from './runtimeRegistry/registry';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function expectMissing(path: string): Promise<void> {
  await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

describe('createConnectedServiceChildExitBookkeeping', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      'process-missing first, supervised exit overlapping',
      { reason: 'process-missing', code: null, signal: null },
      { reason: 'process-exited', code: 0, signal: null },
      false,
    ],
    [
      'supervised exit first, process-missing overlapping',
      { reason: 'process-exited', code: 0, signal: null },
      { reason: 'process-missing', code: null, signal: null },
      false,
    ],
    [
      'Stop takes precedence over a connected-service restart during exit staging',
      { reason: 'process-missing', code: null, signal: null },
      { reason: 'process-exited', code: 0, signal: null },
      true,
    ],
  ] as const)(
    'runs retirement bookkeeping and real home cleanup once across overlapping exits (%s)',
    async (_label, firstExit, secondExit, stopDuringStaging) => {
      const root = await mkdtemp(join(tmpdir(), 'happier-cs-exit-bookkeeping-'));
      try {
        const pid = 41001;
        const sessionId = 'sess-overlap-1';
        const materializationKey = 'csm_overlap_1';
        const groupId = 'group-overlap-1';
        const activeServerDir = join(root, 'server');
        const materializedBaseDir = join(root, 'materialized');
        const groupHome = resolveConnectedServiceGroupHomeDir({
          activeServerDir,
          serviceId: 'openai-codex',
          groupId,
          agentId: 'codex',
        });
        const materializedRoot = join(materializedBaseDir, normalizeMaterializationKeyForPath(materializationKey));
        await mkdir(join(groupHome, 'state'), { recursive: true });
        await writeFile(join(groupHome, 'state', 'token.json'), '{"ok":true}', 'utf8');
        await mkdir(join(materializedRoot, 'codex'), { recursive: true });
        await writeFile(join(materializedRoot, 'codex', 'auth.json'), '{"ok":true}', 'utf8');
        const oldDate = new Date(1_000);
        await utimes(materializedRoot, oldDate, oldDate);

        const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
        runtimeRegistry.registerTarget({
          pid,
          sessionId,
          agentId: 'codex',
          materializationKey,
          connectedServicesBindingsRaw: {
            v: 2,
            bindingsByServiceId: {
              'happier.agent.codex/openai-codex': {
                source: 'connected',
                selection: 'group',
                groupId,
                profileId: 'work',
              },
            },
          },
        });
        const unregisterSpy = vi.spyOn(runtimeRegistry, 'unregisterPid');

        const groupCleanupScheduler = new ConnectedServiceGroupHomeCleanupScheduler({
          activeServerDir,
          runtimeRegistry,
          hasLiveTarget: () => false,
          resolveGroupDeletionAuthority: async () => ({ status: 'deleted' }),
        });
        await expect(
          groupCleanupScheduler.scheduleDeletedGroupCleanup({
            serviceId: 'openai-codex',
            groupId,
            agentId: 'codex',
          }),
        ).resolves.toEqual({ cleaned: false, pending: true, path: groupHome });

        const materializedCleanupScheduler = new ConnectedServiceMaterializedHomeCleanupScheduler({
          baseDir: materializedBaseDir,
          nowMs: () => 10_000,
          orphanTtlMs: 1_000,
          attemptTtlMs: 1_000,
          getLiveMaterializationKeys: () => runtimeRegistry.listTargets().map((target) => target.materializationKey).filter((key): key is string => Boolean(key)),
          getRetainedMaterializationKeys: async () => [],
        });

        const groupTickSpy = vi.spyOn(groupCleanupScheduler, 'cleanupPendingDeletedGroupHomes');
        const materializedTickSpy = vi.spyOn(materializedCleanupScheduler, 'cleanupPendingMaterializedHomes');
        const cancelSession = vi.fn(async () => undefined);
        const clearAttempts = vi.fn();
        const clearCore = vi.fn();

        const tracked: TrackedSession = {
          pid,
          startedBy: 'daemon',
          happySessionId: sessionId,
        };
        const pidToTrackedSession = new Map<number, TrackedSession>([[pid, tracked]]);
        const connectedServicesRestartRequestedPids = new Set<number>(stopDuringStaging ? [pid] : []);
        const bookkeeping = createConnectedServiceChildExitBookkeeping({
          pidToTrackedSession,
          connectedServicesRestartRequestedPids,
          connectedServiceRuntimeRegistry: runtimeRegistry,
          connectedServiceTurnDeferralQueue: { cancelSession },
          connectedServiceRuntimeAuthSwitchAttempts: { clearSession: clearAttempts },
          connectedServiceSessionAuthSwitchCore: { clearSession: clearCore },
          connectedServiceGroupHomeCleanupScheduler: groupCleanupScheduler,
          connectedServiceMaterializedHomeCleanupScheduler: materializedCleanupScheduler,
        });

        const stagingStarted = createDeferred<void>();
        const releaseStaging = createDeferred<void>();
        const onChildExited = createOnChildExited({
          pidToTrackedSession,
          spawnResourceCleanupByPid: new Map(),
          sessionAttachCleanupByPid: new Map(),
          getApiMachineForSessions: () => ({
            enqueueDaemonTerminalExactTurnEnd: async () => undefined,
            captureMachineSessionTerminal: async (id) => ({
              v: 1,
              status: 'already_inactive' as const,
              sessionId: id,
            }),
            finalizeMachineSessionTerminal: async (input) => ({
              v: 1,
              status: 'closed' as const,
              sessionId: input.sessionId,
            }),
          }),
          isExitUnexpectedOverride: (session) => bookkeeping.isExitUnexpectedOverride(session),
          onPidPromoted: (input) => bookkeeping.onPidPromoted(input),
          stageObservedExitFn: async (input) => {
            stagingStarted.resolve();
            await releaseStaging.promise;
            return {
              status: 'no_exact_turn' as const,
              markerPid: input.trackedSession.sessionRunnerPid ?? input.trackedSession.pid,
            };
          },
          onTrackedSessionRetired: async ({ pid: retiredPid, trackedSession }) => {
            await bookkeeping.onTrackedSessionRetired({
              pid: retiredPid,
              trackedSession,
              respawnScheduled: false,
            });
          },
        });

        const firstPromise = onChildExited(pid, firstExit);
        await stagingStarted.promise;
        if (stopDuringStaging) tracked.stopRequestedAtMs = Date.now();
        const secondPromise = onChildExited(pid, secondExit);

        releaseStaging.resolve();
        await Promise.all([firstPromise, secondPromise]);

        // Late duplicate after tracked session has already retired must be a no-op.
        await onChildExited(pid, secondExit);

        expect(pidToTrackedSession.has(pid)).toBe(false);
        expect(connectedServicesRestartRequestedPids.has(pid)).toBe(false);
        expect(unregisterSpy).toHaveBeenCalledTimes(1);
        expect(unregisterSpy).toHaveBeenCalledWith(pid);
        expect(cancelSession).toHaveBeenCalledTimes(1);
        expect(cancelSession).toHaveBeenCalledWith(sessionId, 'session_terminated');
        expect(clearAttempts).toHaveBeenCalledTimes(1);
        expect(clearAttempts).toHaveBeenCalledWith(sessionId);
        expect(clearCore).toHaveBeenCalledTimes(1);
        expect(clearCore).toHaveBeenCalledWith(sessionId);
        expect(groupTickSpy).toHaveBeenCalledTimes(1);
        expect(materializedTickSpy).toHaveBeenCalledTimes(1);

        // Both real schedulers must observe unregistered runtime state and clean disk.
        await vi.waitFor(async () => {
          await expectMissing(groupHome);
          await expectMissing(materializedRoot);
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('preserves restart intent across wrapper promotion without retiring, and clears stale intent if cancelled before promoted exit', async () => {
    const wrapperPid = 42001;
    const runnerPid = 42002;
    const sessionId = 'sess-wrapper-1';
    const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
    runtimeRegistry.registerTarget({
      pid: wrapperPid,
      sessionId,
      agentId: 'claude',
      materializationKey: 'csm_wrapper_1',
      connectedServicesBindingsRaw: { v: 2, bindingsByServiceId: {} },
    });
    const transferSpy = vi.spyOn(runtimeRegistry, 'transferPid');
    const unregisterSpy = vi.spyOn(runtimeRegistry, 'unregisterPid');
    const cancelSession = vi.fn(async () => undefined);
    const clearAttempts = vi.fn();
    const clearCore = vi.fn();
    const groupTick = vi.fn(async () => []);
    const materializedTick = vi.fn(async () => []);

    const tracked: TrackedSession = {
      pid: wrapperPid,
      sessionRunnerPid: runnerPid,
      startedBy: 'daemon',
      happySessionId: sessionId,
    };
    const pidToTrackedSession = new Map<number, TrackedSession>([[wrapperPid, tracked]]);
    const connectedServicesRestartRequestedPids = new Set<number>([wrapperPid]);

    const bookkeeping = createConnectedServiceChildExitBookkeeping({
      pidToTrackedSession,
      connectedServicesRestartRequestedPids,
      connectedServiceRuntimeRegistry: runtimeRegistry,
      connectedServiceTurnDeferralQueue: { cancelSession },
      connectedServiceRuntimeAuthSwitchAttempts: { clearSession: clearAttempts },
      connectedServiceSessionAuthSwitchCore: { clearSession: clearCore },
      connectedServiceGroupHomeCleanupScheduler: { cleanupPendingDeletedGroupHomes: groupTick },
      connectedServiceMaterializedHomeCleanupScheduler: {
        cleanupPendingMaterializedHomes: materializedTick,
      },
    });

    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === runnerPid && signal === 0) return true;
      return originalKill(targetPid, signal as any);
    }) as any);

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: async () => undefined,
        captureMachineSessionTerminal: async (id) => ({
          v: 1,
          status: 'already_inactive' as const,
          sessionId: id,
        }),
        finalizeMachineSessionTerminal: async (input) => ({
          v: 1,
          status: 'closed' as const,
          sessionId: input.sessionId,
        }),
      }),
      isExitUnexpectedOverride: (session) => bookkeeping.isExitUnexpectedOverride(session),
      onPidPromoted: (input) => bookkeeping.onPidPromoted(input),
      promoteSessionMarkerFn: async () => ({
        sourceMarkerOwnership: { happySessionId: sessionId },
        targetMarkerOwnership: { happySessionId: sessionId },
      }),
      removeSessionMarkerIfOwnedFn: async () => true,
      stageObservedExitFn: async (input) => ({
        status: 'no_exact_turn' as const,
        markerPid: input.trackedSession.sessionRunnerPid ?? input.trackedSession.pid,
      }),
      onTrackedSessionRetired: async ({ pid, trackedSession }) => {
        await bookkeeping.onTrackedSessionRetired({
          pid,
          trackedSession,
          respawnScheduled: false,
        });
      },
    });

    // Wrapper exit promotes without retiring or running exit cleanup.
    await Promise.all([
      onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null }),
      onChildExited(wrapperPid, { reason: 'process-missing', code: null, signal: null }),
    ]);

    expect(transferSpy).toHaveBeenCalledTimes(1);
    expect(transferSpy).toHaveBeenCalledWith(wrapperPid, runnerPid);
    expect(connectedServicesRestartRequestedPids.has(wrapperPid)).toBe(false);
    expect(connectedServicesRestartRequestedPids.has(runnerPid)).toBe(true);
    expect(unregisterSpy).not.toHaveBeenCalled();
    expect(cancelSession).not.toHaveBeenCalled();
    expect(groupTick).not.toHaveBeenCalled();
    expect(materializedTick).not.toHaveBeenCalled();

    // If restart intent is cancelled before the promoted runner exits, the promoted runner
    // must retire as session_terminated rather than inheriting stale wrapper intent.
    connectedServicesRestartRequestedPids.delete(runnerPid);
    killSpy.mockRestore();

    await onChildExited(runnerPid, { reason: 'process-exited', code: 0, signal: null });

    expect(unregisterSpy).toHaveBeenCalledTimes(1);
    expect(unregisterSpy).toHaveBeenCalledWith(runnerPid);
    expect(cancelSession).toHaveBeenCalledTimes(1);
    expect(cancelSession).toHaveBeenCalledWith(sessionId, 'session_terminated');
    expect(clearAttempts).toHaveBeenCalledTimes(1);
    expect(clearCore).toHaveBeenCalledTimes(1);
    expect(groupTick).toHaveBeenCalledTimes(1);
    expect(materializedTick).toHaveBeenCalledTimes(1);
  });

  it('preserves session_restarting across synchronous terminal respawn suppression while retiring a later replacement independently', async () => {
    const firstPid = 43001;
    const replacementPid = 43002;
    const sessionId = 'sess-respawn-terminal-1';
    const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
    runtimeRegistry.registerTarget({
      pid: firstPid,
      sessionId,
      agentId: 'codex',
      materializationKey: 'csm_respawn_1',
      connectedServicesBindingsRaw: { v: 2, bindingsByServiceId: {} },
    });

    const firstTracked: TrackedSession = {
      pid: firstPid,
      startedBy: 'daemon',
      happySessionId: sessionId,
      // Missing spawnOptions forces createSessionRunnerRespawnManager to invoke
      // onRespawnTerminal synchronously during handleUnexpectedExit.
    };
    const pidToTrackedSession = new Map<number, TrackedSession>([[firstPid, firstTracked]]);
    const connectedServicesRestartRequestedPids = new Set<number>([firstPid]);
    const runnerRespawnScheduledPids = new Set<number>();
    const cancelSession = vi.fn(async () => undefined);
    const clearAttempts = vi.fn();
    const clearCore = vi.fn();
    const onRespawnTerminalSpy = vi.fn();

    const respawnManager = createSessionRunnerRespawnManager({
      enabled: false,
      maxRestarts: 0,
      maxIntendedRestarts: 0,
      baseDelayMs: 10,
      maxDelayMs: 10,
      jitterMs: 0,
      isSessionAlreadyRunning: () => false,
      spawnSession: async () => ({ type: 'success', sessionId }),
      onRespawnTerminal: (input) => {
        onRespawnTerminalSpy(input);
        runnerRespawnScheduledPids.delete(input.previousPid);
        connectedServicesRestartRequestedPids.delete(input.previousPid);
      },
      random: () => 0,
      logDebug: () => {},
      logWarn: () => {},
    });

    const bookkeeping = createConnectedServiceChildExitBookkeeping({
      pidToTrackedSession,
      connectedServicesRestartRequestedPids,
      connectedServiceRuntimeRegistry: runtimeRegistry,
      connectedServiceTurnDeferralQueue: { cancelSession },
      connectedServiceRuntimeAuthSwitchAttempts: { clearSession: clearAttempts },
      connectedServiceSessionAuthSwitchCore: { clearSession: clearCore },
    });

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: async () => undefined,
        captureMachineSessionTerminal: async (id) => ({
          v: 1,
          status: 'already_inactive' as const,
          sessionId: id,
        }),
        finalizeMachineSessionTerminal: async (input) => ({
          v: 1,
          status: 'closed' as const,
          sessionId: input.sessionId,
        }),
      }),
      isExitUnexpectedOverride: (session) => bookkeeping.isExitUnexpectedOverride(session),
      onUnexpectedExit: (tracked, exit) => {
        const forceRestart = bookkeeping.captureRestartRequestedForRetirement(tracked);
        const disposition = respawnManager.handleUnexpectedExit(tracked, exit, { forceRestart });
        if (disposition === 'scheduled') {
          runnerRespawnScheduledPids.add(tracked.pid);
        } else {
          runnerRespawnScheduledPids.delete(tracked.pid);
        }
      },
      stageObservedExitFn: async (input) => ({
        status: 'no_exact_turn' as const,
        markerPid: input.trackedSession.sessionRunnerPid ?? input.trackedSession.pid,
      }),
      onTrackedSessionRetired: async ({ pid, trackedSession }) => {
        const respawnScheduled = runnerRespawnScheduledPids.has(pid);
        await bookkeeping.onTrackedSessionRetired({
          pid,
          trackedSession,
          respawnScheduled,
        });
      },
    });

    await onChildExited(firstPid, { reason: 'process-exited', code: null, signal: 'SIGTERM' });

    expect(onRespawnTerminalSpy).toHaveBeenCalledWith(expect.objectContaining({
      sessionId,
      previousPid: firstPid,
      reason: 'missing_spawn_options',
    }));
    expect(connectedServicesRestartRequestedPids.has(firstPid)).toBe(false);
    expect(cancelSession).toHaveBeenCalledTimes(1);
    expect(cancelSession).toHaveBeenCalledWith(sessionId, 'session_restarting');
    expect(clearAttempts).not.toHaveBeenCalled();
    expect(clearCore).not.toHaveBeenCalled();

    // A later replacement runner retiring normally must settle as session_terminated.
    const replacementTracked: TrackedSession = {
      pid: replacementPid,
      startedBy: 'daemon',
      happySessionId: sessionId,
    };
    pidToTrackedSession.set(replacementPid, replacementTracked);
    runtimeRegistry.registerTarget({
      pid: replacementPid,
      sessionId,
      agentId: 'codex',
      materializationKey: 'csm_respawn_1',
      connectedServicesBindingsRaw: { v: 2, bindingsByServiceId: {} },
    });

    await onChildExited(replacementPid, { reason: 'process-exited', code: 0, signal: null });

    expect(cancelSession).toHaveBeenCalledTimes(2);
    expect(cancelSession).toHaveBeenNthCalledWith(2, sessionId, 'session_terminated');
    expect(clearAttempts).toHaveBeenCalledTimes(1);
    expect(clearAttempts).toHaveBeenCalledWith(sessionId);
    expect(clearCore).toHaveBeenCalledTimes(1);
    expect(clearCore).toHaveBeenCalledWith(sessionId);
  });

  it('retains custody when durable staging fails and runs retirement bookkeeping once on retry', async () => {
    const pid = 44001;
    const sessionId = 'sess-staging-retry-1';
    const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
    runtimeRegistry.registerTarget({
      pid,
      sessionId,
      agentId: 'claude',
      materializationKey: 'csm_retry_1',
      connectedServicesBindingsRaw: { v: 2, bindingsByServiceId: {} },
    });
    const unregisterSpy = vi.spyOn(runtimeRegistry, 'unregisterPid');
    const cancelSession = vi.fn(async () => undefined);
    const clearAttempts = vi.fn();
    const clearCore = vi.fn();
    const groupTick = vi.fn(async () => []);
    const materializedTick = vi.fn(async () => []);

    const tracked: TrackedSession = {
      pid,
      startedBy: 'daemon',
      happySessionId: sessionId,
    };
    const pidToTrackedSession = new Map<number, TrackedSession>([[pid, tracked]]);
    const bookkeeping = createConnectedServiceChildExitBookkeeping({
      pidToTrackedSession,
      connectedServicesRestartRequestedPids: new Set(),
      connectedServiceRuntimeRegistry: runtimeRegistry,
      connectedServiceTurnDeferralQueue: { cancelSession },
      connectedServiceRuntimeAuthSwitchAttempts: { clearSession: clearAttempts },
      connectedServiceSessionAuthSwitchCore: { clearSession: clearCore },
      connectedServiceGroupHomeCleanupScheduler: { cleanupPendingDeletedGroupHomes: groupTick },
      connectedServiceMaterializedHomeCleanupScheduler: {
        cleanupPendingMaterializedHomes: materializedTick,
      },
    });

    let failOnce = true;
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: async () => undefined,
        captureMachineSessionTerminal: async (id) => ({
          v: 1,
          status: 'already_inactive' as const,
          sessionId: id,
        }),
        finalizeMachineSessionTerminal: async (input) => ({
          v: 1,
          status: 'closed' as const,
          sessionId: input.sessionId,
        }),
      }),
      stageObservedExitFn: async (input) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('disk_temporarily_unavailable');
        }
        return {
          status: 'no_exact_turn' as const,
          markerPid: input.trackedSession.sessionRunnerPid ?? input.trackedSession.pid,
        };
      },
      onTrackedSessionRetired: async ({ pid: retiredPid, trackedSession }) => {
        await bookkeeping.onTrackedSessionRetired({
          pid: retiredPid,
          trackedSession,
          respawnScheduled: false,
        });
      },
    });

    await onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });

    expect(pidToTrackedSession.get(pid)).toBe(tracked);
    expect(unregisterSpy).not.toHaveBeenCalled();
    expect(cancelSession).not.toHaveBeenCalled();
    expect(clearAttempts).not.toHaveBeenCalled();
    expect(groupTick).not.toHaveBeenCalled();
    expect(materializedTick).not.toHaveBeenCalled();

    await onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });

    expect(pidToTrackedSession.has(pid)).toBe(false);
    expect(unregisterSpy).toHaveBeenCalledTimes(1);
    expect(cancelSession).toHaveBeenCalledTimes(1);
    expect(cancelSession).toHaveBeenCalledWith(sessionId, 'session_terminated');
    expect(clearAttempts).toHaveBeenCalledTimes(1);
    expect(clearCore).toHaveBeenCalledTimes(1);
    expect(groupTick).toHaveBeenCalledTimes(1);
    expect(materializedTick).toHaveBeenCalledTimes(1);
  });
});
