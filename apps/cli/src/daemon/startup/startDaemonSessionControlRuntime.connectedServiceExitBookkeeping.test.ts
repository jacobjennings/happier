import { access, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiMachineClient } from '@/api/apiMachine';
import { configuration, reloadConfiguration } from '@/configuration';
import type { StoredCredentials } from '@/persistence';
import * as sessionExitReports from '@/session/diagnostics/sessionExitReport';
import { SPAWN_SESSION_ERROR_CODES, type SpawnSessionResult } from '@/session/shared/spawnSessionContract';
import { createEnvKeyScope } from '@/testkit/env/envScope';
import { ConnectedServiceGroupHomeCleanupScheduler } from '../connectedServices/homes/ConnectedServiceGroupHomeCleanupScheduler';
import { resolveConnectedServiceGroupHomeDir } from '../connectedServices/homes/resolveConnectedServiceHomeDir';
import { ConnectedServiceMaterializedHomeCleanupScheduler } from '../connectedServices/materialize/cleanup/ConnectedServiceMaterializedHomeCleanupScheduler';
import { normalizeMaterializationKeyForPath } from '../connectedServices/materialize/normalizeMaterializationKeyForPath';
import { ConnectedServiceRuntimeRegistry } from '../connectedServices/runtimeRegistry/registry';
import { createDaemonSessionMutationCustody } from '../connectedServices/usageLimitRecovery/createDaemonUsageLimitRecoveryMutationCustody';
import * as sessionRegistry from '../sessionRegistry';
import type { TrackedSession } from '../types';
import { startDaemonSessionControlRuntime } from './startDaemonSessionControlRuntime';

// The loopback listener and Machine transport are fixture boundaries.
vi.mock('@/daemon/controlServer', () => ({
  startDaemonControlServer: vi.fn(async () => ({ port: 44329, stop: async () => {} })),
}));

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

function observeExitFileEffects(): () => Promise<void> {
  const retireMarker = vi.spyOn(sessionRegistry, 'removeSessionMarkerIfOwned');
  const clearRestartIntent = vi.spyOn(sessionRegistry, 'clearSessionMarkerConnectedServiceRestartIntent');
  const writeExitReport = vi.spyOn(sessionExitReports, 'writeSessionExitReport');
  return async () => {
    // These operations can outlive onChildExited and still hold or acquire a filesystem lock.
    await Promise.all([
      ...retireMarker.mock.results.map(({ value }) => value),
      ...clearRestartIntent.mock.results.map(({ value }) => value),
      ...writeExitReport.mock.results.map(({ value }) => value),
    ]);
  };
}

const envScope = createEnvKeyScope(['HAPPIER_HOME_DIR']);

afterEach(() => {
  envScope.restore();
  reloadConfiguration();
  vi.restoreAllMocks();
});

function createRuntimeCredentials(): StoredCredentials {
  return {
    token: 'fixture-daemon-token',
    encryption: { type: 'legacy', secret: new Uint8Array(32).fill(1) },
  };
}

function createTerminalApiMachineProvider(): () => ApiMachineClient {
  const transport = {
    registerMachineAccessLossReceiver: vi.fn<ApiMachineClient['registerMachineAccessLossReceiver']>(),
    registerLocalServicesRoutes: vi.fn<ApiMachineClient['registerLocalServicesRoutes']>(),
    registerSimulatorPreviewRoutes: vi.fn<ApiMachineClient['registerSimulatorPreviewRoutes']>(),
    registerComputerRoutes: vi.fn<ApiMachineClient['registerComputerRoutes']>(),
    captureMachineSessionTerminal: async (sessionId) => ({
      v: 1,
      status: 'already_inactive',
      sessionId,
    }),
    finalizeMachineSessionTerminal: async ({ sessionId }) => ({
      v: 1,
      status: 'closed',
      sessionId,
    }),
    enqueueDaemonTerminalExactTurnEnd: async () => undefined,
  } satisfies Pick<ApiMachineClient,
    | 'registerMachineAccessLossReceiver'
    | 'registerLocalServicesRoutes'
    | 'registerSimulatorPreviewRoutes'
    | 'registerComputerRoutes'
    | 'captureMachineSessionTerminal'
    | 'finalizeMachineSessionTerminal'
    | 'enqueueDaemonTerminalExactTurnEnd'
  >;
  return () => transport as ApiMachineClient;
}

describe('startDaemonSessionControlRuntime connected-service exit bookkeeping', () => {
  it('runs retirement bookkeeping, startup resolution, agent runtime cleanup, and real home cleanup once across overlapping exits', async () => {
    const waitForExitFileEffects = observeExitFileEffects();
    const home = await mkdtemp(join(tmpdir(), 'happier-runtime-exit-bookkeeping-'));
    envScope.patch({ HAPPIER_HOME_DIR: home });
    reloadConfiguration();

    const pid = 51001;
    const sessionId = 'sess-runtime-overlap';
    const materializationKey = 'csm_runtime_overlap';
    const groupId = 'group-runtime-overlap';
    const activeServerDir = join(home, 'server');
    const materializedBaseDir = join(home, 'connected-services');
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
    const materializedTickSpy = vi.spyOn(
      materializedCleanupScheduler,
      'cleanupPendingMaterializedHomes',
    );

    const tracked: TrackedSession = {
      pid,
      startedBy: 'daemon',
      happySessionId: sessionId,
      agentRuntimeDaemonServiceCapabilityHash: 'a'.repeat(64),
    };
    const pidToTrackedSession = new Map<number, TrackedSession>([[pid, tracked]]);
    const startupResolver = vi.fn<(result: SpawnSessionResult) => void>();
    const pidToSpawnResultResolver = new Map<number, (result: SpawnSessionResult) => void>([
      [pid, startupResolver],
    ]);

    const scopeExitStarted = createDeferred<void>();
    const releaseScopeExit = createDeferred<void>();
    const credentials = createRuntimeCredentials();
    const mutationCustody = createDaemonSessionMutationCustody({ credentials });
    const runtime = await startDaemonSessionControlRuntime({
      machineId: 'machine-runtime-overlap',
      serverId: configuration.activeServerId,
      serverBaseUrl: configuration.apiServerUrl,
      credentials,
      daemonSessionMutationCustody: mutationCustody,
      api: {} as never,
      connectedServiceRuntimeRegistry: runtimeRegistry,
      connectedServicesMaterializationBaseDir: materializedBaseDir,
      getConnectedServiceRefreshCoordinator: () => null,
      getConnectedServiceQuotasCoordinator: () => null,
      pidToTrackedSession,
      pidToAwaiter: new Map(),
      pidToSpawnResultResolver,
      pidToSpawnWebhookTimeout: new Map(),
      getApiMachineForSessions: createTerminalApiMachineProvider(),
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      connectedServicesRestartRequestedPids: new Set(),
      connectedServiceGroupHomeCleanupScheduler: groupCleanupScheduler,
      connectedServiceMaterializedHomeCleanupScheduler: materializedCleanupScheduler,
      observeSessionScopeExit: async () => {
        scopeExitStarted.resolve();
        await releaseScopeExit.promise;
      },
      startupTerminalRecovery: {
        disconnectedTerminalHostCandidates: [],
        unresolvedTerminalHostSessionIds: [],
      },
      beforeShutdown: async () => {},
      onHappySessionWebhook: async () => {},
      requestShutdown: () => {},
      processEnv: {},
    });

    try {
      const missingExit = runtime.onChildExited(pid, {
        reason: 'process-missing',
        code: null,
        signal: null,
      });
      await scopeExitStarted.promise;
      const supervisedExit = runtime.onChildExited(pid, {
        reason: 'process-exited',
        code: 0,
        signal: null,
      });

      releaseScopeExit.resolve();
      await Promise.all([missingExit, supervisedExit]);

      // Late duplicate observation after retirement must not re-run bookkeeping or home cleanup ticks.
      await runtime.onChildExited(pid, {
        reason: 'process-exited',
        code: 0,
        signal: null,
      });

      expect(pidToTrackedSession.has(pid)).toBe(false);
      expect(startupResolver).toHaveBeenCalledTimes(1);
      expect(startupResolver).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error',
        errorCode: SPAWN_SESSION_ERROR_CODES.CHILD_EXITED_BEFORE_WEBHOOK,
      }));
      expect(tracked.agentRuntimeDaemonServiceCapabilityHash).toBeUndefined();
      expect(unregisterSpy).toHaveBeenCalledTimes(1);
      expect(unregisterSpy).toHaveBeenCalledWith(pid);
      expect(groupTickSpy).toHaveBeenCalledTimes(1);
      expect(materializedTickSpy).toHaveBeenCalledTimes(1);

      await vi.waitFor(async () => {
        await expectMissing(groupHome);
        await expectMissing(materializedRoot);
      });
    } finally {
      await runtime.stopControlServer();
      await mutationCustody.close();
      await waitForExitFileEffects();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('preserves startup admission, agent runtime custody, and restart intent across wrapper promotion until the promoted runner retires', async () => {
    const waitForExitFileEffects = observeExitFileEffects();
    const home = await mkdtemp(join(tmpdir(), 'happier-runtime-wrapper-promotion-'));
    envScope.patch({ HAPPIER_HOME_DIR: home });
    reloadConfiguration();

    const wrapperPid = 52001;
    const runnerPid = 52002;
    const sessionId = 'sess-runtime-wrapper';
    const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
    runtimeRegistry.registerTarget({
      pid: wrapperPid,
      sessionId,
      agentId: 'claude',
      materializationKey: 'csm_runtime_wrapper',
      connectedServicesBindingsRaw: { v: 2, bindingsByServiceId: {} },
    });
    const transferSpy = vi.spyOn(runtimeRegistry, 'transferPid');
    const unregisterSpy = vi.spyOn(runtimeRegistry, 'unregisterPid');
    const cleanupPendingDeletedGroupHomes = vi.fn(async () => []);
    const cleanupPendingMaterializedHomes = vi.fn(async () => []);

    const tracked: TrackedSession = {
      pid: wrapperPid,
      sessionRunnerPid: runnerPid,
      spawnStartupAwaiterPid: wrapperPid,
      startedBy: 'daemon',
      happySessionId: sessionId,
      agentRuntimeDaemonServiceCapabilityHash: 'b'.repeat(64),
    };
    const pidToTrackedSession = new Map<number, TrackedSession>([[wrapperPid, tracked]]);
    const startupResolver = vi.fn<(result: SpawnSessionResult) => void>();
    const pidToSpawnResultResolver = new Map<number, (result: SpawnSessionResult) => void>([
      [wrapperPid, startupResolver],
    ]);
    const connectedServicesRestartRequestedPids = new Set<number>([wrapperPid]);

    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === runnerPid && signal === 0) return true;
      return originalKill(targetPid, signal as any);
    }) as any);

    const credentials = createRuntimeCredentials();
    const mutationCustody = createDaemonSessionMutationCustody({ credentials });
    const runtime = await startDaemonSessionControlRuntime({
      machineId: 'machine-runtime-wrapper',
      serverId: configuration.activeServerId,
      serverBaseUrl: configuration.apiServerUrl,
      credentials,
      daemonSessionMutationCustody: mutationCustody,
      api: {} as never,
      connectedServiceRuntimeRegistry: runtimeRegistry,
      connectedServicesMaterializationBaseDir: join(home, 'connected-services'),
      getConnectedServiceRefreshCoordinator: () => null,
      getConnectedServiceQuotasCoordinator: () => null,
      pidToTrackedSession,
      pidToAwaiter: new Map(),
      pidToSpawnResultResolver,
      pidToSpawnWebhookTimeout: new Map(),
      getApiMachineForSessions: createTerminalApiMachineProvider(),
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      connectedServicesRestartRequestedPids,
      connectedServiceGroupHomeCleanupScheduler: {
        cleanupPendingDeletedGroupHomes,
      },
      connectedServiceMaterializedHomeCleanupScheduler: {
        cleanupPendingMaterializedHomes,
      },
      startupTerminalRecovery: {
        disconnectedTerminalHostCandidates: [],
        unresolvedTerminalHostSessionIds: [],
      },
      beforeShutdown: async () => {},
      onHappySessionWebhook: async () => {},
      requestShutdown: () => {},
      processEnv: {},
    });

    try {
      await Promise.all([
        runtime.onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null }),
        runtime.onChildExited(wrapperPid, { reason: 'process-missing', code: null, signal: null }),
      ]);

      expect(transferSpy).toHaveBeenCalledTimes(1);
      expect(transferSpy).toHaveBeenCalledWith(wrapperPid, runnerPid);
      expect(unregisterSpy).not.toHaveBeenCalled();
      expect(startupResolver).not.toHaveBeenCalled();
      expect(tracked.agentRuntimeDaemonServiceCapabilityHash).toBe('b'.repeat(64));
      expect(connectedServicesRestartRequestedPids.has(wrapperPid)).toBe(false);
      expect(connectedServicesRestartRequestedPids.has(runnerPid)).toBe(true);
      expect(cleanupPendingDeletedGroupHomes).not.toHaveBeenCalled();
      expect(cleanupPendingMaterializedHomes).not.toHaveBeenCalled();

      killSpy.mockRestore();
      await runtime.onChildExited(runnerPid, { reason: 'process-exited', code: 0, signal: null });

      expect(pidToTrackedSession.has(runnerPid)).toBe(false);
      expect(startupResolver).toHaveBeenCalledTimes(1);
      expect(startupResolver).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error',
        errorCode: SPAWN_SESSION_ERROR_CODES.CHILD_EXITED_BEFORE_WEBHOOK,
      }));
      expect(tracked.agentRuntimeDaemonServiceCapabilityHash).toBeUndefined();
      expect(unregisterSpy).toHaveBeenCalledTimes(1);
      expect(unregisterSpy).toHaveBeenCalledWith(runnerPid);
      expect(connectedServicesRestartRequestedPids.has(runnerPid)).toBe(false);
      expect(cleanupPendingDeletedGroupHomes).toHaveBeenCalledTimes(1);
      expect(cleanupPendingMaterializedHomes).toHaveBeenCalledTimes(1);
    } finally {
      killSpy.mockRestore();
      await runtime.stopControlServer();
      await mutationCustody.close();
      await waitForExitFileEffects();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('preserves replacement runtime custody when PID ownership changes during exit observation', async () => {
    const waitForExitFileEffects = observeExitFileEffects();
    const home = await mkdtemp(join(tmpdir(), 'happier-runtime-pid-displacement-'));
    envScope.patch({ HAPPIER_HOME_DIR: home });
    reloadConfiguration();

    const pid = 53001;
    const runtimeRegistry = new ConnectedServiceRuntimeRegistry();
    runtimeRegistry.registerTarget({
      pid,
      sessionId: 'sess-displaced-orig',
      agentId: 'codex',
      materializationKey: 'csm_displaced',
      connectedServicesBindingsRaw: { v: 2, bindingsByServiceId: {} },
    });
    const unregisterSpy = vi.spyOn(runtimeRegistry, 'unregisterPid');
    const cleanupPendingDeletedGroupHomes = vi.fn(async () => []);
    const cleanupPendingMaterializedHomes = vi.fn(async () => []);

    const originalTracked: TrackedSession = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'sess-displaced-orig',
      agentRuntimeDaemonServiceCapabilityHash: 'c'.repeat(64),
    };
    const replacementTracked: TrackedSession = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'sess-displaced-replacement',
      agentRuntimeDaemonServiceCapabilityHash: 'd'.repeat(64),
    };
    const pidToTrackedSession = new Map<number, TrackedSession>([[pid, originalTracked]]);
    const startupResolver = vi.fn<(result: SpawnSessionResult) => void>();
    const pidToSpawnResultResolver = new Map<number, (result: SpawnSessionResult) => void>([
      [pid, startupResolver],
    ]);
    const connectedServicesRestartRequestedPids = new Set<number>([pid]);

    const credentials = createRuntimeCredentials();
    const mutationCustody = createDaemonSessionMutationCustody({ credentials });
    const runtime = await startDaemonSessionControlRuntime({
      machineId: 'machine-runtime-displacement',
      serverId: configuration.activeServerId,
      serverBaseUrl: configuration.apiServerUrl,
      credentials,
      daemonSessionMutationCustody: mutationCustody,
      api: {} as never,
      connectedServiceRuntimeRegistry: runtimeRegistry,
      connectedServicesMaterializationBaseDir: join(home, 'connected-services'),
      getConnectedServiceRefreshCoordinator: () => null,
      getConnectedServiceQuotasCoordinator: () => null,
      pidToTrackedSession,
      pidToAwaiter: new Map(),
      pidToSpawnResultResolver,
      pidToSpawnWebhookTimeout: new Map(),
      getApiMachineForSessions: createTerminalApiMachineProvider(),
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      connectedServicesRestartRequestedPids,
      connectedServiceGroupHomeCleanupScheduler: {
        cleanupPendingDeletedGroupHomes,
      },
      connectedServiceMaterializedHomeCleanupScheduler: {
        cleanupPendingMaterializedHomes,
      },
      observeSessionScopeExit: async () => {
        // Simulate PID reuse displacing the exiting runner mid-observation.
        pidToTrackedSession.set(pid, replacementTracked);
      },
      startupTerminalRecovery: {
        disconnectedTerminalHostCandidates: [],
        unresolvedTerminalHostSessionIds: [],
      },
      beforeShutdown: async () => {},
      onHappySessionWebhook: async () => {},
      requestShutdown: () => {},
      processEnv: {},
    });

    try {
      await runtime.onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });

      expect(pidToTrackedSession.get(pid)).toBe(replacementTracked);
      expect(replacementTracked.agentRuntimeDaemonServiceCapabilityHash).toBe('d'.repeat(64));
      expect(unregisterSpy).not.toHaveBeenCalled();
      expect(connectedServicesRestartRequestedPids.has(pid)).toBe(true);
      expect(cleanupPendingDeletedGroupHomes).not.toHaveBeenCalled();
      expect(cleanupPendingMaterializedHomes).not.toHaveBeenCalled();
      expect(startupResolver).toHaveBeenCalledTimes(1);
      expect(startupResolver).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error',
        errorCode: SPAWN_SESSION_ERROR_CODES.CHILD_EXITED_BEFORE_WEBHOOK,
      }));
    } finally {
      await runtime.stopControlServer();
      await mutationCustody.close();
      await waitForExitFileEffects();
      await rm(home, { recursive: true, force: true });
    }
  });
});
