import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SPAWN_SESSION_ERROR_CODES, type SpawnSessionOptions } from '@/rpc/handlers/registerSessionHandlers';
import { createSessionRunnerRespawnManager } from '../processSupervision/sessionRunnerRespawn';
import { createOnChildExited, type ChildExit } from './onChildExited';
import type { TrackedSession } from '../types';

const hookSettingsMock = vi.hoisted(() => ({
  cleanupHookPluginDir: vi.fn(),
}));

vi.mock('@/backends/claude/utils/generateHookSettings', () => ({
  cleanupHookPluginDir: hookSettingsMock.cleanupHookPluginDir,
}));

describe('createOnChildExited', () => {
  beforeEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    hookSettingsMock.cleanupHookPluginDir.mockClear();
  });

  it('does not promote a live PID belonging to a different runner generation', async () => {
    const pid = 681004;
    const tracked: TrackedSession = {
      pid, startedBy: 'daemon', sessionRunnerPid: process.pid,
      processInstanceFingerprint: 'linux-proc:unrelated-generation',
    };
    const pidToTrackedSession = new Map([[pid, tracked]]);
    const onChildExited = createOnChildExited({
      pidToTrackedSession, spawnResourceCleanupByPid: new Map(), sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn: async () => {}, // Filesystem boundary; exercise real exit staging.
    });
    await onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });
    expect(pidToTrackedSession.has(process.pid)).toBe(false);
    expect(pidToTrackedSession.has(pid)).toBe(false);
  });

  it('does not register disconnected terminal recovery after an owned startup launch was cancelled before acknowledgement', async () => {
    const pid = 121;
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: `PID-${pid}`,
    };
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const onFinalTrackedSessionExitStaged = vi.fn(async () => {
      throw new Error('startup terminal has already been disposed');
    });
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn: vi.fn(async () => undefined),
      stageObservedExitFn: vi.fn(async () => undefined),
      onFinalTrackedSessionExitStaged,
    } as any);

    await onChildExited(pid, {
      reason: 'startup-cancelled-before-ack',
      code: null,
      signal: 'SIGTERM',
    });

    expect(onFinalTrackedSessionExitStaged).not.toHaveBeenCalled();
    expect(pidToTrackedSession.has(pid)).toBe(false);
  });

  it('cleans a PID-only pre-webhook exit without session recovery or respawn', async () => {
    const pid = 120;
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: `PID-${pid}`,
      hostedTerminal: { mode: 'herdr' },
    };
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const removeSessionMarkerFn = vi.fn(async () => undefined);
    const onUnexpectedExit = vi.fn();
    const onFinalTrackedSessionExitStaged = vi.fn(async () => {
      throw new Error('PID-only sessions have no terminal attachment');
    });
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn,
      onUnexpectedExit,
      shouldPreserveSessionMarkerOnExit: () => true,
      onFinalTrackedSessionExitStaged,
    } as any);

    await onChildExited(pid, {
      reason: 'process-error',
      code: 1,
      signal: null,
    });

    expect(onUnexpectedExit).not.toHaveBeenCalled();
    expect(onFinalTrackedSessionExitStaged).not.toHaveBeenCalled();
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(pid);
    expect(pidToTrackedSession.has(pid)).toBe(false);
  });

  it('does not report exit completion or release tracking before exact-turn staging is durable', async () => {
    const pid = 123;
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'session-blocked-stage',
      activeTurnId: 'turn-blocked-stage',
    };
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    let resolveStage = (): void => {
      throw new Error('Stage resolver was not installed');
    };
    const stageObservedExitFn = vi.fn(() => new Promise<any>((resolve) => {
      resolveStage = () => resolve({ status: 'staged' as const, markerPid: pid });
    }));
    const onUnexpectedExit = vi.fn();

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => {}),
      }) as any,
      stageObservedExitFn,
      onUnexpectedExit,
      isExitUnexpectedOverride: () => true,
    });

    const completion = onChildExited(pid, { reason: 'process-error', code: null, signal: null });
    await Promise.resolve();

    expect(pidToTrackedSession.has(pid)).toBe(true);
    expect(onUnexpectedExit).not.toHaveBeenCalled();

    resolveStage();
    await completion;

    expect(pidToTrackedSession.has(pid)).toBe(false);
    expect(onUnexpectedExit).toHaveBeenCalledTimes(1);
  });

  it('retains marker and tracking when overlapping observations hit a transient staging failure', async () => {
    const pid = 124;
    const tracked: TrackedSession = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'session-retry-stage',
      activeTurnId: 'turn-retry-stage',
    };
    const pidToTrackedSession = new Map([[pid, tracked]]);
    const enqueueExactTurnEnd = vi.fn()
      .mockRejectedValueOnce(new Error('transient persistence failure'))
      .mockResolvedValueOnce(undefined);
    const removeSessionMarkerFn = vi.fn(async () => {});
    const onUnexpectedExit = vi.fn();
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => ({ enqueueDaemonTerminalExactTurnEnd: enqueueExactTurnEnd }),
      removeSessionMarkerFn,
      onUnexpectedExit,
    });

    const exit: ChildExit = { reason: 'process-exited', code: null, signal: 'SIGKILL', source: 'child_exit' };
    const failures = await Promise.allSettled([
      onChildExited(pid, { reason: 'process-missing', code: null, signal: null, source: 'connected_service_restart_esrch' }),
      onChildExited(pid, exit),
    ]);
    expect(failures).toEqual([
      { status: 'rejected', reason: new Error('transient persistence failure') },
      { status: 'rejected', reason: new Error('transient persistence failure') },
    ]);
    expect(enqueueExactTurnEnd).toHaveBeenCalledTimes(1);
    expect(pidToTrackedSession.get(pid)).toBe(tracked);
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();
    expect(onUnexpectedExit).not.toHaveBeenCalled();

    await onChildExited(pid, exit);
    expect(pidToTrackedSession.has(pid)).toBe(false);
    expect(enqueueExactTurnEnd).toHaveBeenCalledTimes(2);
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(pid);
    expect(onUnexpectedExit).toHaveBeenCalledTimes(1);
  });

  it('retains exact-turn tracking when daemon terminal custody is temporarily unavailable', async () => {
    const pid = 125;
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'session-custody-unavailable',
      activeTurnId: 'turn-custody-unavailable',
    };
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const removeSessionMarkerFn = vi.fn(async () => {});
    const onUnexpectedExit = vi.fn();
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn,
      onUnexpectedExit,
      isExitUnexpectedOverride: () => true,
    });

    await expect(onChildExited(pid, { reason: 'process-missing', code: null, signal: null }))
      .rejects.toThrow('Daemon terminal custody is unavailable');
    expect(pidToTrackedSession.has(pid)).toBe(true);
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();
    expect(onUnexpectedExit).not.toHaveBeenCalled();
  });

  it('routes child-exit custody through awaited exact-turn staging and never emits full session end', async () => {
    const pid = 123;
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'session-1',
      activeTurnId: 'turn-1',
    };
    const stageObservedExitFn = vi.fn(async (input: any) => {
      await input.releaseMarkerEvidence({
        markerPid: pid,
        sessionId: 'session-1',
        turnId: 'turn-1',
      });
      return { status: 'staged' as const, markerPid: pid };
    });
    const removeSessionMarkerFn = vi.fn(async () => {});
    const apiMachine = {
      enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => {}),
    };

    const onChildExited = createOnChildExited({
      pidToTrackedSession: new Map<number, any>([[pid, tracked]]),
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => apiMachine as any,
      stageObservedExitFn,
      removeSessionMarkerFn,
    } as any);

    onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });

    await expect.poll(() => stageObservedExitFn.mock.calls.length).toBe(1);
    expect(stageObservedExitFn).toHaveBeenCalledWith(expect.objectContaining({
      trackedSession: tracked,
      observedAt: expect.any(Number),
      enqueueExactTurnEnd: expect.any(Function),
      releaseMarkerEvidence: expect.any(Function),
    }));
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(pid);
  });

  it('does not report an unexpected exit for an obsolete pid when another live pid owns the same session', async () => {
    const obsoletePid = 123;
    const livePid = 456;
    const obsolete = { pid: obsoletePid, startedBy: 'daemon', happySessionId: 'session-1' };
    const replacement = { pid: livePid, startedBy: 'daemon', happySessionId: 'session-1' };

    const pidToTrackedSession = new Map<number, any>([
      [obsoletePid, obsolete],
      [livePid, replacement],
    ]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();
    const apiMachine = {};
    const onUnexpectedExit = vi.fn();
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === livePid && signal === 0) {
        return true;
      }
      return originalKill(targetPid, signal as any);
    }) as any);

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => apiMachine,
      onUnexpectedExit,
    } as any);

    await onChildExited(obsoletePid, { reason: 'process-missing', code: null, signal: null });

    expect(onUnexpectedExit).not.toHaveBeenCalled();
    expect(pidToTrackedSession.has(obsoletePid)).toBe(false);
    expect(pidToTrackedSession.get(livePid)).toEqual(expect.objectContaining({
      happySessionId: 'session-1',
    }));
    killSpy.mockRestore();
  });

  it('stages the exact open turn even when a live replacement owns the same session', async () => {
    const obsoletePid = 123;
    const livePid = 456;
    const obsolete = { pid: obsoletePid, startedBy: 'daemon', happySessionId: 'session-1', activeTurnId: 'turn-obsolete' };
    const replacement = { pid: livePid, startedBy: 'daemon', happySessionId: 'session-1' };

    const pidToTrackedSession = new Map<number, any>([
      [obsoletePid, obsolete],
      [livePid, replacement],
    ]);
    const apiMachine = {
      enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => {}),
    };
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === livePid && signal === 0) {
        return true;
      }
      return originalKill(targetPid, signal as any);
    }) as any);

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => apiMachine,
    } as any);

    onChildExited(obsoletePid, { reason: 'process-exited', code: 0, signal: 'SIGTERM' });

    await expect.poll(() => apiMachine.enqueueDaemonTerminalExactTurnEnd.mock.calls.length).toBe(1);
    expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      turnId: 'turn-obsolete',
    }));
    killSpy.mockRestore();
  });

  it('stages the exact open turn on a normal tracked exit too', async () => {
    const pid = 123;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-1', activeTurnId: 'turn-normal' };
    const apiMachine = {
      enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => {}),
    };

    const onChildExited = createOnChildExited({
      pidToTrackedSession: new Map<number, any>([[pid, tracked]]),
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => apiMachine,
    } as any);

    onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });

    await expect.poll(() => apiMachine.enqueueDaemonTerminalExactTurnEnd.mock.calls.length).toBe(1);
    expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      turnId: 'turn-normal',
    }));
  });

  it('does not settle the canonical turn when a wrapper pid promotes to a live runner pid', () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = {
      pid: wrapperPid,
      startedBy: 'daemon',
      happySessionId: 'session-1',
      sessionRunnerPid: runnerPid,
    };
    const apiMachine = {
      enqueueSessionTurnSettlementMutation: vi.fn(),
    };
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === runnerPid && signal === 0) {
        return true;
      }
      return originalKill(targetPid, signal as any);
    }) as any);

    const onChildExited = createOnChildExited({
      pidToTrackedSession: new Map<number, any>([[wrapperPid, tracked]]),
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => apiMachine,
    } as any);

    onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });

    expect(apiMachine.enqueueSessionTurnSettlementMutation).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it('invokes onUnexpectedExit hook for non-zero exits with a known session id', async () => {
    const pid = 123;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-1' };

    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const onUnexpectedExit = vi.fn();

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
      onUnexpectedExit,
    } as any);

    await onChildExited(pid, { reason: 'process-exited', code: 1, signal: null });

    expect(onUnexpectedExit).toHaveBeenCalledTimes(1);
    expect(onUnexpectedExit).toHaveBeenCalledWith(
      expect.objectContaining({ happySessionId: 'session-1', pid: 123 }),
      expect.objectContaining({ code: 1 }),
    );
  });

  it('does not force-clean retained Claude hook plugins while an unexpected exit is delegated for respawn', async () => {
    const pid = 123;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-1' };
    const onUnexpectedExit = vi.fn();

    const onChildExited = createOnChildExited({
      pidToTrackedSession: new Map<number, any>([[pid, tracked]]),
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => null,
      onUnexpectedExit,
    } as any);

    await onChildExited(pid, { reason: 'process-exited', code: 1, signal: null });

    expect(onUnexpectedExit).toHaveBeenCalledTimes(1);
    expect(hookSettingsMock.cleanupHookPluginDir).not.toHaveBeenCalled();
  });

  it('invokes onUnexpectedExit hook for process-missing with a known session id', async () => {
    const pid = 123;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-1' };

    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const onUnexpectedExit = vi.fn();

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
      onUnexpectedExit,
    } as any);

    await onChildExited(pid, { reason: 'process-missing', code: null, signal: null });

    expect(onUnexpectedExit).toHaveBeenCalledTimes(1);
  });

  it('invokes onUnexpectedExit hook for process-reused with a known session id', async () => {
    const pid = 123;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-1' };

    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const onUnexpectedExit = vi.fn();

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
      onUnexpectedExit,
    } as any);

    await onChildExited(pid, { reason: 'process-reused', code: null, signal: null });

    expect(onUnexpectedExit).toHaveBeenCalledTimes(1);
  });

  it('does not invoke onUnexpectedExit hook for SIGTERM', async () => {
    const pid = 123;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-1' };

    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const onUnexpectedExit = vi.fn();

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
      onUnexpectedExit,
    } as any);

    await onChildExited(pid, { reason: 'process-exited', code: null, signal: 'SIGTERM' });

    expect(onUnexpectedExit).toHaveBeenCalledTimes(0);
  });

  it('invokes onUnexpectedExit hook for SIGTERM when override marks it unexpected', async () => {
    const pid = 123;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-1' };

    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const onUnexpectedExit = vi.fn();

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
      onUnexpectedExit,
      isExitUnexpectedOverride: () => true,
    } as any);

    await onChildExited(pid, { reason: 'process-exited', code: null, signal: 'SIGTERM' });

    expect(onUnexpectedExit).toHaveBeenCalledTimes(1);
  });

  it('promotes tracking to the runner pid and preserves the runner marker when the wrapper exits', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    let startupExitObserved = false;
    let finishStartup!: () => void;
    const startupCustody: NonNullable<TrackedSession['startupCustody']> = {
      finalization: new Promise<void>((resolve) => { finishStartup = resolve; }),
      observeExit: () => { startupExitObserved = true; },
    };
    const tracked: TrackedSession = { pid: wrapperPid, startedBy: 'daemon', happySessionId: 'session-1', sessionRunnerPid: runnerPid, startupCustody };

    const pidToTrackedSession = new Map<number, TrackedSession>([[wrapperPid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const removeSessionMarkerFn = vi.fn(async (_pid: number) => {});
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((targetPid, signal) => {
      if (targetPid === runnerPid && signal === 0) {
        return true;
      }
      return originalKill(targetPid, signal);
    });

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn,
    });

    await onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });

    expect(removeSessionMarkerFn).not.toHaveBeenCalled();
    expect(removeSessionMarkerFn).not.toHaveBeenCalledWith(runnerPid);
    expect(pidToTrackedSession.has(wrapperPid)).toBe(false);
    expect(pidToTrackedSession.get(runnerPid)).toEqual(
      expect.objectContaining({
        pid: runnerPid,
        happySessionId: 'session-1',
      }),
    );
    expect(pidToTrackedSession.get(runnerPid)?.sessionRunnerPid).toBeUndefined();
    expect(startupExitObserved).toBe(false);
    expect(pidToTrackedSession.get(runnerPid)?.startupCustody).toBe(startupCustody);
    finishStartup();
    await expect.poll(() => removeSessionMarkerFn.mock.calls.map(([pid]) => pid)).toContain(wrapperPid);
    killSpy.mockRestore();
  });

  it('promotes a live runner even when a connected-service restart marked the wrapper exit as unexpected', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = { pid: wrapperPid, startedBy: 'daemon', happySessionId: 'session-1', sessionRunnerPid: runnerPid };

    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();
    const onUnexpectedExit = vi.fn();
    const onPidPromoted = vi.fn();
    const removeSessionMarkerFn = vi.fn(async (_pid: number) => {});
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === runnerPid && signal === 0) {
        return true;
      }
      return originalKill(targetPid, signal as any);
    }) as any);

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
      onUnexpectedExit,
      isExitUnexpectedOverride: () => true,
      onPidPromoted,
      removeSessionMarkerFn,
    } as any);

    onChildExited(wrapperPid, { reason: 'process-exited', code: null, signal: 'SIGTERM' });

    expect(onUnexpectedExit).not.toHaveBeenCalled();
    expect(pidToTrackedSession.has(wrapperPid)).toBe(false);
    expect(pidToTrackedSession.get(runnerPid)).toEqual(expect.objectContaining({
      happySessionId: 'session-1',
      pid: runnerPid,
    }));
    await expect.poll(() => removeSessionMarkerFn.mock.calls.map(([pid]) => pid)).toContain(wrapperPid);
    expect(removeSessionMarkerFn).not.toHaveBeenCalledWith(runnerPid);
    expect(onPidPromoted).toHaveBeenCalledWith(expect.objectContaining({
      fromPid: wrapperPid,
      toPid: runnerPid,
      trackedSession: expect.objectContaining({ happySessionId: 'session-1' }),
    }));
    killSpy.mockRestore();
  });

  it('transfers pid-owned cleanup registrations when promoting wrapper tracking to the runner', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = { pid: wrapperPid, startedBy: 'daemon', happySessionId: 'session-1', sessionRunnerPid: runnerPid };

    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const wrapperCleanup = vi.fn();
    const wrapperAttachCleanup = vi.fn(async () => {});
    const spawnResourceCleanupByPid = new Map<number, () => void>([[wrapperPid, wrapperCleanup]]);
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>([[wrapperPid, wrapperAttachCleanup]]);

    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === runnerPid && signal === 0) return true;
      return originalKill(targetPid, signal as any);
    }) as any);

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
    } as any);

    onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });

    expect(wrapperCleanup).not.toHaveBeenCalled();
    expect(wrapperAttachCleanup).not.toHaveBeenCalled();
    expect(spawnResourceCleanupByPid.has(wrapperPid)).toBe(false);
    expect(sessionAttachCleanupByPid.has(wrapperPid)).toBe(false);
    expect(spawnResourceCleanupByPid.get(runnerPid)).toBe(wrapperCleanup);
    expect(sessionAttachCleanupByPid.get(runnerPid)).toBe(wrapperAttachCleanup);
    killSpy.mockRestore();
  });

  it('removes both wrapper and runner markers when the wrapper exits after the runner is already gone', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = { pid: wrapperPid, startedBy: 'daemon', happySessionId: 'session-1', sessionRunnerPid: runnerPid };

    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const removeSessionMarkerFn = vi.fn(async (_pid: number) => {});
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === runnerPid && signal === 0) {
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      }
      return originalKill(targetPid, signal as any);
    }) as any);

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => {}),
      }) as any,
      removeSessionMarkerFn,
    } as any);

    onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });

    await expect.poll(() => removeSessionMarkerFn.mock.calls.map(([pid]) => pid)).toContain(wrapperPid);
    await expect.poll(() => removeSessionMarkerFn.mock.calls.map(([pid]) => pid)).toContain(runnerPid);
    expect(pidToTrackedSession.has(wrapperPid)).toBe(false);
    expect(pidToTrackedSession.has(runnerPid)).toBe(false);
    killSpy.mockRestore();
  });

  it('preserves the durable marker when the caller keeps a connected-service restart intent pending', async () => {
    const pid = 789;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-restart-intent' };
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const removeSessionMarkerFn = vi.fn(async () => {});

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn,
      shouldPreserveSessionMarkerOnExit: async () => true,
    } as any);

    await onChildExited(pid, { reason: 'process-exited', code: null, signal: 'SIGTERM' });

    expect(pidToTrackedSession.has(pid)).toBe(false);
    expect(removeSessionMarkerFn).not.toHaveBeenCalledWith(pid);
  });

  it('hands a final tracked exit to terminal-host recovery only after durable exit staging', async () => {
    const pid = 790;
    const tracked = {
      pid,
      startedBy: 'terminal',
      happySessionId: 'session-disconnected-host',
      activeTurnId: 'turn-disconnected-host',
    };
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const removeSessionMarkerFn = vi.fn(async () => {});
    const stageObservedExitFn = vi.fn(async () => ({ status: 'staged' as const, markerPid: pid }));
    const onFinalTrackedSessionExitStaged = vi.fn(async () => {});

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => {}),
      }) as any,
      stageObservedExitFn,
      removeSessionMarkerFn,
      shouldPreserveSessionMarkerOnExit: () => true,
      onFinalTrackedSessionExitStaged,
    } as any);

    const exit = { reason: 'process-missing', code: null, signal: null };
    await onChildExited(pid, exit);

    expect(stageObservedExitFn).toHaveBeenCalledOnce();
    expect(onFinalTrackedSessionExitStaged).toHaveBeenCalledWith({
      pid,
      trackedSession: tracked,
      exit,
      observedAt: expect.any(Number),
    });
    expect(stageObservedExitFn.mock.invocationCallOrder[0]).toBeLessThan(
      onFinalTrackedSessionExitStaged.mock.invocationCallOrder[0]!,
    );
    expect(removeSessionMarkerFn).not.toHaveBeenCalledWith(pid);
    expect(pidToTrackedSession.has(pid)).toBe(false);
  });

  it('completes the exit lifecycle when terminal-host recovery registration fails', async () => {
    const pid = 791;
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'session-recovery-registration-failed',
    };
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const spawnCleanup = vi.fn();
    const spawnResourceCleanupByPid = new Map<number, () => void>([[pid, spawnCleanup]]);
    const removeSessionMarkerFn = vi.fn(async () => {});
    const stageObservedExitFn = vi.fn(async () => ({ status: 'staged' as const, markerPid: pid }));
    const onFinalTrackedSessionExitStaged = vi.fn(async () => {
      throw new Error('terminal_attachment_unavailable_after_runner_exit');
    });

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => {}),
      }) as any,
      stageObservedExitFn,
      removeSessionMarkerFn,
      shouldPreserveSessionMarkerOnExit: () => true,
      onFinalTrackedSessionExitStaged,
    } as any);

    // A retention failure is a lost recovery affordance, not an un-observed exit:
    // the runner is provably gone, so `stop-session` must still be able to prove it.
    await expect(onChildExited(pid, { reason: 'process-exited', code: 0, signal: null }))
      .resolves.toBeUndefined();

    expect(onFinalTrackedSessionExitStaged).toHaveBeenCalledOnce();
    expect(pidToTrackedSession.has(pid)).toBe(false);
    expect(spawnCleanup).toHaveBeenCalledOnce();
  });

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
    'deduplicates overlapping %s observations for the same runner into one retirement and one initial respawn',
    async (_label, firstExit, secondExit) => {
      vi.useFakeTimers();
      try {
        const sessionId = 'session-overlap-dedupe';
        const outgoingPid = 1139712;
        const replacementPid = 1153902;
        const spawnOptions: SpawnSessionOptions = {
          directory: '/tmp/hap-pf6',
          backendTarget: { kind: 'builtInAgent', agentId: 'antigravity' },
          resume: 'vendor-resume-1',
        };
        const tracked: TrackedSession = {
          pid: outgoingPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          activeTurnId: 'turn-overlap-dedupe',
          spawnOptions,
        };
        const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, tracked]]);
        const connectedServicesRestartRequestedPids = new Set<number>([outgoingPid]);
        const respawnDebugLogs: Array<{ message: string; payload?: unknown }> = [];
        const onRespawnSuccess = vi.fn(({ previousPid }: Readonly<{ sessionId: string; previousPid: number; result: unknown }>) => {
          connectedServicesRestartRequestedPids.delete(previousPid);
        });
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
          onRespawnSuccess,
          random: () => 0,
          logDebug: (message, payload) => {
            respawnDebugLogs.push({ message, payload });
          },
          logWarn: () => {},
        });

        let releaseStaging!: () => void;
        const pendingStaging = new Promise<void>((resolve) => { releaseStaging = resolve; });
        const enqueueExactTurnEnd = vi.fn(() => pendingStaging);
        const removeSessionMarkerFn = vi.fn(async () => {});
        const updateSessionMarkerActiveTurnFn = vi.fn(async () => true);

        const onChildExited = createOnChildExited({
          pidToTrackedSession,
          spawnResourceCleanupByPid: new Map(),
          sessionAttachCleanupByPid: new Map(),
          getApiMachineForSessions: () => ({ enqueueDaemonTerminalExactTurnEnd: enqueueExactTurnEnd }),
          removeSessionMarkerFn,
          updateSessionMarkerActiveTurnFn,
          shouldPreserveSessionMarkerOnExit: ({ pid }) => connectedServicesRestartRequestedPids.has(pid),
          isExitUnexpectedOverride: (entry) => (connectedServicesRestartRequestedPids.has(entry.pid) ? true : null),
          onUnexpectedExit: (entry, exit) => {
            respawnManager.handleUnexpectedExit(entry, exit, {
              forceRestart: connectedServicesRestartRequestedPids.has(entry.pid),
            });
          },
        });

        const firstRetirement = onChildExited(outgoingPid, firstExit);
        const secondRetirement = onChildExited(outgoingPid, secondExit);
        await Promise.resolve();

        expect(enqueueExactTurnEnd).toHaveBeenCalledTimes(1);
        expect(pidToTrackedSession.has(outgoingPid)).toBe(true);
        expect(spawnSession).not.toHaveBeenCalled();

        releaseStaging();
        await Promise.all([firstRetirement, secondRetirement]);

        expect(pidToTrackedSession.has(outgoingPid)).toBe(false);
        expect(enqueueExactTurnEnd).toHaveBeenCalledTimes(1);
        expect(removeSessionMarkerFn).not.toHaveBeenCalled();
        expect(updateSessionMarkerActiveTurnFn).toHaveBeenCalledExactlyOnceWith({
          pid: outgoingPid,
          sessionId,
          activeTurnId: null,
        });

        await vi.advanceTimersByTimeAsync(0);

        expect(spawnSession).toHaveBeenCalledTimes(1);
        expect(onRespawnSuccess).toHaveBeenCalledTimes(1);
        expect(onRespawnSuccess).toHaveBeenCalledWith(expect.objectContaining({
          sessionId,
          previousPid: outgoingPid,
        }));
        expect(connectedServicesRestartRequestedPids.has(outgoingPid)).toBe(false);

        const spawnAttempts = respawnDebugLogs.filter((entry) =>
          entry.message.includes('[DAEMON RUN] Respawning runner for session'),
        );
        expect(spawnAttempts).toHaveLength(1);
        expect(spawnAttempts[0]?.payload).toEqual(expect.objectContaining({
          attempt: 1,
          respawnKind: 'connected_service_intended_restart',
          previousPid: outgoingPid,
          triggerPid: outgoingPid,
          triggerExit: {
            reason: firstExit.reason,
            code: firstExit.code,
            signal: firstExit.signal,
            source: firstExit.source,
          },
        }));

        // A late follow-up observation for the already-retired PID must remain a no-op.
        await onChildExited(outgoingPid, secondExit);
        await vi.advanceTimersByTimeAsync(100);
        expect(enqueueExactTurnEnd).toHaveBeenCalledTimes(1);
        expect(spawnSession).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('keeps a real post-acceptance replacement failure eligible for retry through the retirement owner', async () => {
    vi.useFakeTimers();
    try {
      const sessionId = 'session-replacement-crash-retry';
      const outgoingPid = 1001;
      const replacementPid = 2002;
      const recoveredPid = 3003;
      const spawnOptions: SpawnSessionOptions = {
        directory: '/tmp/hap-pf6',
        backendTarget: { kind: 'builtInAgent', agentId: 'antigravity' },
        resume: 'vendor-resume-2',
      };
      const trackedOutgoing: TrackedSession = {
        pid: outgoingPid,
        startedBy: 'daemon',
        happySessionId: sessionId,
        spawnOptions,
      };
      const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, trackedOutgoing]]);
      const connectedServicesRestartRequestedPids = new Set<number>([outgoingPid]);
      const respawnDebugLogs: Array<{ message: string; payload?: unknown }> = [];
      let spawnCount = 0;

      const spawnSession = vi.fn(async (_opts: SpawnSessionOptions) => {
        spawnCount += 1;
        const nextPid = spawnCount === 1 ? replacementPid : recoveredPid;
        pidToTrackedSession.set(nextPid, {
          pid: nextPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          spawnOptions,
        });
        return { type: 'success' as const, sessionId };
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
        getApiMachineForSessions: () => null,
        removeSessionMarkerFn: vi.fn(async () => {}),
        shouldPreserveSessionMarkerOnExit: ({ pid }) => connectedServicesRestartRequestedPids.has(pid),
        isExitUnexpectedOverride: (entry) => (connectedServicesRestartRequestedPids.has(entry.pid) ? true : null),
        onUnexpectedExit: (entry, exit) => {
          respawnManager.handleUnexpectedExit(entry, exit, {
            forceRestart: connectedServicesRestartRequestedPids.has(entry.pid),
          });
        },
      });

      await onChildExited(outgoingPid, {
        reason: 'process-missing',
        code: null,
        signal: null,
        source: 'connected_service_restart_esrch',
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(spawnSession).toHaveBeenCalledTimes(1);
      expect(pidToTrackedSession.has(replacementPid)).toBe(true);

      // Now the real replacement crashes unexpectedly; it must retire and retry independently.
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
        respawnKind: 'connected_service_intended_restart',
        previousPid: outgoingPid,
        triggerPid: outgoingPid,
        triggerExit: expect.objectContaining({
          reason: 'process-missing',
          source: 'connected_service_restart_esrch',
        }),
      }));
      expect(spawnAttempts[1]?.payload).toEqual(expect.objectContaining({
        attempt: 1,
        respawnKind: 'respawn_retry',
        previousPid: replacementPid,
        triggerPid: replacementPid,
        triggerExit: expect.objectContaining({
          reason: 'process-exited',
          signal: 'SIGKILL',
          source: 'child_exit',
        }),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<readonly [string, ChildExit]>([
    ['non-zero pre-webhook crash', { reason: 'process-exited', code: 1, signal: null, source: 'child_exit' }],
    ['zero-code pre-webhook exit', { reason: 'process-exited', code: 0, signal: null, source: 'child_exit' }],
  ])(
    'retries an intended restart when an accepted replacement dies before startup finalization (%s) with generic respawn disabled',
    async (_label, failedReplacementExit) => {
      vi.useFakeTimers();
      try {
        const sessionId = 'session-pre-webhook-intended-retry';
        const outgoingPid = 4101;
        const failedReplacementPid = 4202;
        const recoveredPid = 4303;
        const spawnOptions: SpawnSessionOptions = {
          directory: '/tmp/hap-x04m',
          backendTarget: { kind: 'builtInAgent', agentId: 'claude' },
          resume: 'vendor-resume-x04m',
        };
        const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, {
          pid: outgoingPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          spawnOptions,
        }]]);
        const connectedServicesRestartRequestedPids = new Set<number>([outgoingPid]);
        const onRespawnSuccess = vi.fn(({ previousPid }: Readonly<{ sessionId: string; previousPid: number; result: unknown }>) => {
          connectedServicesRestartRequestedPids.delete(previousPid);
        });
        const onRespawnTerminal = vi.fn();
        const onFinalTrackedSessionExitStaged = vi.fn(async (_input: unknown) => {});
        const respawnDebugLogs: Array<{ message: string; payload?: unknown }> = [];

        let spawnCount = 0;
        let finishRecoveredStartup!: () => void;
        const spawnSessionForRespawn = vi.fn(async (_opts: SpawnSessionOptions) => {
          spawnCount += 1;
          if (spawnCount === 1) {
            let resolveFinalization!: (result: unknown) => void;
            const finalizationResult = new Promise<unknown>((resolve) => {
              resolveFinalization = resolve;
            });
            const custody: NonNullable<TrackedSession['startupCustody']> = {
              finalization: finalizationResult.then(() => undefined),
              observeExit: () => {
                resolveFinalization({
                  type: 'error',
                  errorCode: SPAWN_SESSION_ERROR_CODES.CHILD_EXITED_BEFORE_WEBHOOK,
                  errorMessage: 'Child process exited before session startup was finalized',
                });
              },
            };
            pidToTrackedSession.set(failedReplacementPid, {
              pid: failedReplacementPid,
              startedBy: 'daemon',
              happySessionId: sessionId,
              spawnOptions,
              startupCustody: custody,
            });
            return await finalizationResult;
          }

          let resolveRecovered!: (result: unknown) => void;
          const recoveredFinalization = new Promise<unknown>((resolve) => {
            resolveRecovered = resolve;
          });
          const custody: NonNullable<TrackedSession['startupCustody']> = {
            finalization: recoveredFinalization.then(() => undefined),
            observeExit: () => {
              resolveRecovered({
                type: 'error',
                errorCode: SPAWN_SESSION_ERROR_CODES.CHILD_EXITED_BEFORE_WEBHOOK,
                errorMessage: 'Child process exited before session startup was finalized',
              });
            },
          };
          const recoveredTracked: TrackedSession = {
            pid: recoveredPid,
            startedBy: 'daemon',
            happySessionId: sessionId,
            spawnOptions,
            startupCustody: custody,
          };
          pidToTrackedSession.set(recoveredPid, recoveredTracked);
          finishRecoveredStartup = () => {
            delete recoveredTracked.startupCustody;
            resolveRecovered({ type: 'success', sessionId });
          };
          return await recoveredFinalization;
        });

        const respawnManager = createSessionRunnerRespawnManager({
          enabled: false,
          maxRestarts: 0,
          maxIntendedRestarts: 2,
          baseDelayMs: 50,
          maxDelayMs: 50,
          jitterMs: 0,
          isSessionAlreadyRunning: async (id) =>
            Array.from(pidToTrackedSession.values()).some((entry) => entry.happySessionId === id),
          spawnSession: spawnSessionForRespawn,
          onRespawnSuccess,
          onRespawnTerminal,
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
          getApiMachineForSessions: () => null,
          removeSessionMarkerFn: vi.fn(async () => {}),
          shouldPreserveSessionMarkerOnExit: ({ pid }) => connectedServicesRestartRequestedPids.has(pid),
          isExitUnexpectedOverride: (entry) => {
            if (connectedServicesRestartRequestedPids.has(entry.pid)) return true;
            const id = typeof entry.happySessionId === 'string' ? entry.happySessionId.trim() : '';
            if (entry.startupCustody && entry.stopRequestedAtMs === undefined && id && respawnManager.hasActiveIntendedRestart(id)) {
              return true;
            }
            return null;
          },
          onFinalTrackedSessionExitStaged: async (input) => {
            if (connectedServicesRestartRequestedPids.has(input.pid)) return;
            const id = typeof input.trackedSession.happySessionId === 'string' ? input.trackedSession.happySessionId.trim() : '';
            if (input.trackedSession.stopRequestedAtMs === undefined && id && respawnManager.hasActiveIntendedRestart(id)) {
              return;
            }
            await onFinalTrackedSessionExitStaged(input);
          },
          onUnexpectedExit: (entry, exit) => {
            respawnManager.handleUnexpectedExit(entry, exit, {
              forceRestart: connectedServicesRestartRequestedPids.has(entry.pid),
            });
          },
        });

        // 1. Outgoing P1 retires under the intended restart.
        await onChildExited(outgoingPid, {
          reason: 'process-exited',
          code: null,
          signal: 'SIGTERM',
          source: 'child_exit',
        });
        await vi.advanceTimersByTimeAsync(0);

        expect(spawnSessionForRespawn).toHaveBeenCalledTimes(1);
        expect(pidToTrackedSession.has(failedReplacementPid)).toBe(true);
        expect(onRespawnSuccess).not.toHaveBeenCalled();

        // 2. Accepted replacement P2 dies before startup finalization.
        await onChildExited(failedReplacementPid, failedReplacementExit);
        expect(pidToTrackedSession.has(failedReplacementPid)).toBe(false);
        expect(onFinalTrackedSessionExitStaged).not.toHaveBeenCalled();
        expect(onRespawnSuccess).not.toHaveBeenCalled();

        // 3. Intended-budget retry launches P3 after backoff; P1 remains unsettled until P3 finalizes.
        await vi.advanceTimersByTimeAsync(50);
        expect(spawnSessionForRespawn).toHaveBeenCalledTimes(2);
        expect(pidToTrackedSession.has(recoveredPid)).toBe(true);
        expect(onRespawnSuccess).not.toHaveBeenCalled();

        finishRecoveredStartup();
        await Promise.resolve();
        await Promise.resolve();

        expect(onRespawnSuccess).toHaveBeenCalledTimes(1);
        expect(onRespawnSuccess).toHaveBeenCalledWith(expect.objectContaining({
          sessionId,
          previousPid: outgoingPid,
        }));
        expect(onRespawnTerminal).not.toHaveBeenCalled();
        expect(connectedServicesRestartRequestedPids.has(outgoingPid)).toBe(false);

        const spawnAttempts = respawnDebugLogs.filter((entry) =>
          entry.message.includes('[DAEMON RUN] Respawning runner for session'),
        );
        expect(spawnAttempts).toHaveLength(2);
        expect(spawnAttempts[0]?.payload).toEqual(expect.objectContaining({
          attempt: 1,
          previousPid: outgoingPid,
          triggerPid: outgoingPid,
        }));
        expect(spawnAttempts[1]?.payload).toEqual(expect.objectContaining({
          attempt: 2,
          previousPid: outgoingPid,
          triggerPid: failedReplacementPid,
        }));

        // 4. After P3 becomes ready, a later crash with generic respawn disabled must not respawn.
        await onChildExited(recoveredPid, {
          reason: 'process-exited',
          code: null,
          signal: 'SIGKILL',
          source: 'child_exit',
        });
        await vi.advanceTimersByTimeAsync(200);
        expect(spawnSessionForRespawn).toHaveBeenCalledTimes(2);
        expect(onFinalTrackedSessionExitStaged).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('lets explicit Stop win through the retirement owner when a replacement exits while awaiting startup finalization', async () => {
    vi.useFakeTimers();
    try {
      const sessionId = 'session-stop-during-pending-startup';
      const outgoingPid = 5101;
      const replacementPid = 5202;
      const spawnOptions: SpawnSessionOptions = {
        directory: '/tmp/hap-x04m',
        backendTarget: { kind: 'builtInAgent', agentId: 'claude' },
        resume: 'vendor-resume-stop',
      };
      const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, {
        pid: outgoingPid,
        startedBy: 'daemon',
        happySessionId: sessionId,
        spawnOptions,
      }]]);
      const connectedServicesRestartRequestedPids = new Set<number>([outgoingPid]);
      const onRespawnSuccess = vi.fn();
      const onRespawnTerminal = vi.fn(({ previousPid }: Readonly<{ sessionId: string; previousPid: number; reason: string }>) => {
        connectedServicesRestartRequestedPids.delete(previousPid);
      });

      const spawnSessionForRespawn = vi.fn(async (_opts: SpawnSessionOptions) => {
        let resolveFinalization!: (result: unknown) => void;
        const finalizationResult = new Promise<unknown>((resolve) => {
          resolveFinalization = resolve;
        });
        const custody: NonNullable<TrackedSession['startupCustody']> = {
          finalization: finalizationResult.then(() => undefined),
          observeExit: () => {
            resolveFinalization({
              type: 'error',
              errorCode: SPAWN_SESSION_ERROR_CODES.CHILD_EXITED_BEFORE_WEBHOOK,
              errorMessage: 'Child process exited before session startup was finalized',
            });
          },
        };
        pidToTrackedSession.set(replacementPid, {
          pid: replacementPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          spawnOptions,
          startupCustody: custody,
        });
        return await finalizationResult;
      });

      const respawnManager = createSessionRunnerRespawnManager({
        enabled: false,
        maxRestarts: 0,
        maxIntendedRestarts: 3,
        baseDelayMs: 50,
        maxDelayMs: 50,
        jitterMs: 0,
        isSessionAlreadyRunning: async (id) =>
          Array.from(pidToTrackedSession.values()).some((entry) => entry.happySessionId === id),
        spawnSession: spawnSessionForRespawn,
        onRespawnSuccess,
        onRespawnTerminal,
        random: () => 0,
        logDebug: () => {},
        logWarn: () => {},
      });

      const onChildExited = createOnChildExited({
        pidToTrackedSession,
        spawnResourceCleanupByPid: new Map(),
        sessionAttachCleanupByPid: new Map(),
        getApiMachineForSessions: () => null,
        removeSessionMarkerFn: vi.fn(async () => {}),
        isExitUnexpectedOverride: (entry) => {
          if (connectedServicesRestartRequestedPids.has(entry.pid)) return true;
          const id = typeof entry.happySessionId === 'string' ? entry.happySessionId.trim() : '';
          if (entry.startupCustody && entry.stopRequestedAtMs === undefined && id && respawnManager.hasActiveIntendedRestart(id)) {
            return true;
          }
          return null;
        },
        onUnexpectedExit: (entry, exit) => {
          respawnManager.handleUnexpectedExit(entry, exit, {
            forceRestart: connectedServicesRestartRequestedPids.has(entry.pid),
          });
        },
      });

      await onChildExited(outgoingPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGTERM',
        source: 'child_exit',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnSessionForRespawn).toHaveBeenCalledTimes(1);
      expect(pidToTrackedSession.has(replacementPid)).toBe(true);

      // Explicit Stop arrives while P2 is awaiting startup finalization.
      respawnManager.markStopRequested(sessionId, { reason: 'daemon_stop_session', requestedAtMs: Date.now() });
      const trackedReplacement = pidToTrackedSession.get(replacementPid)!;
      trackedReplacement.stopRequestedAtMs = Date.now();
      await onChildExited(replacementPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGTERM',
        source: 'child_exit',
      });
      await vi.advanceTimersByTimeAsync(200);

      expect(spawnSessionForRespawn).toHaveBeenCalledTimes(1);
      expect(onRespawnSuccess).not.toHaveBeenCalled();
      expect(onRespawnTerminal).toHaveBeenCalledTimes(1);
      expect(onRespawnTerminal).toHaveBeenCalledWith({
        sessionId,
        previousPid: outgoingPid,
        reason: 'stop_requested',
      });
      expect(pidToTrackedSession.has(replacementPid)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves intended-restart budget exhaustion before onFinalTrackedSessionExitStaged so terminal recovery runs once', async () => {
    vi.useFakeTimers();
    try {
      const sessionId = 'session-pre-webhook-exhausted-recovery';
      const outgoingPid = 6101;
      const failedReplacementPid = 6202;
      const spawnOptions: SpawnSessionOptions = {
        directory: '/tmp/hap-ug9q',
        backendTarget: { kind: 'builtInAgent', agentId: 'codex' },
        resume: 'vendor-resume-ug9q',
      };
      const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, {
        pid: outgoingPid,
        startedBy: 'daemon',
        happySessionId: sessionId,
        spawnOptions,
      }]]);
      const connectedServicesRestartRequestedPids = new Set<number>([outgoingPid]);
      const callOrder: string[] = [];
      const onRespawnTerminal = vi.fn(({ previousPid }: Readonly<{ sessionId: string; previousPid: number; reason: string }>) => {
        callOrder.push('onRespawnTerminal');
        connectedServicesRestartRequestedPids.delete(previousPid);
      });
      const terminalRecoverySpy = vi.fn(async (_input: unknown) => {
        callOrder.push('terminalRecovery');
      });

      const spawnSessionForRespawn = vi.fn(async (_opts: SpawnSessionOptions) => {
        let resolveFinalization!: (result: unknown) => void;
        const finalizationResult = new Promise<unknown>((resolve) => {
          resolveFinalization = resolve;
        });
        const custody: NonNullable<TrackedSession['startupCustody']> = {
          finalization: finalizationResult.then(() => undefined),
          observeExit: () => {
            resolveFinalization({
              type: 'error',
              errorCode: SPAWN_SESSION_ERROR_CODES.CHILD_EXITED_BEFORE_WEBHOOK,
              errorMessage: 'Child process exited before session startup was finalized',
            });
          },
        };
        pidToTrackedSession.set(failedReplacementPid, {
          pid: failedReplacementPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          spawnOptions,
          startupCustody: custody,
        });
        return await finalizationResult;
      });

      const respawnManager = createSessionRunnerRespawnManager({
        enabled: false,
        maxRestarts: 0,
        maxIntendedRestarts: 1,
        baseDelayMs: 50,
        maxDelayMs: 50,
        jitterMs: 0,
        isSessionAlreadyRunning: async (id) =>
          Array.from(pidToTrackedSession.values()).some((entry) => entry.happySessionId === id),
        spawnSession: spawnSessionForRespawn,
        onRespawnTerminal,
        random: () => 0,
        logDebug: () => {},
        logWarn: () => {},
      });

      const onChildExited = createOnChildExited({
        pidToTrackedSession,
        spawnResourceCleanupByPid: new Map(),
        sessionAttachCleanupByPid: new Map(),
        getApiMachineForSessions: () => null,
        removeSessionMarkerFn: vi.fn(async () => {}),
        shouldPreserveSessionMarkerOnExit: ({ pid }) => connectedServicesRestartRequestedPids.has(pid),
        isExitUnexpectedOverride: (entry) => {
          if (connectedServicesRestartRequestedPids.has(entry.pid)) return true;
          const id = typeof entry.happySessionId === 'string' ? entry.happySessionId.trim() : '';
          if (entry.startupCustody && entry.stopRequestedAtMs === undefined && id && respawnManager.hasActiveIntendedRestart(id)) {
            return true;
          }
          return null;
        },
        onUnexpectedExit: (entry, exit) => {
          callOrder.push('onUnexpectedExit');
          respawnManager.handleUnexpectedExit(entry, exit, {
            forceRestart: connectedServicesRestartRequestedPids.has(entry.pid),
          });
        },
        onFinalTrackedSessionExitStaged: async (input) => {
          if (connectedServicesRestartRequestedPids.has(input.pid)) return;
          const id = typeof input.trackedSession.happySessionId === 'string' ? input.trackedSession.happySessionId.trim() : '';
          if (input.trackedSession.stopRequestedAtMs === undefined && id && respawnManager.hasActiveIntendedRestart(id)) {
            return;
          }
          await terminalRecoverySpy(input);
        },
      });

      // 1. Outgoing P1 exits under intended restart; terminal recovery is deferred while replacement launches.
      await onChildExited(outgoingPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGTERM',
        source: 'child_exit',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnSessionForRespawn).toHaveBeenCalledTimes(1);
      expect(terminalRecoverySpy).not.toHaveBeenCalled();

      // 2. Replacement P2 dies before webhook on the last allowed intended attempt (maxIntendedRestarts=1).
      // onUnexpectedExit must exhaust the intended budget before onFinalTrackedSessionExitStaged runs.
      await onChildExited(failedReplacementPid, {
        reason: 'process-exited',
        code: 1,
        signal: null,
        source: 'child_exit',
      });
      await vi.advanceTimersByTimeAsync(200);

      expect(onRespawnTerminal).toHaveBeenCalledTimes(1);
      expect(onRespawnTerminal).toHaveBeenCalledWith({
        sessionId,
        previousPid: outgoingPid,
        reason: 'no_restart',
        detail: 'max_intended_restarts_exceeded:1',
      });
      expect(terminalRecoverySpy).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual([
        'onUnexpectedExit',
        'onUnexpectedExit',
        'onRespawnTerminal',
        'terminalRecovery',
      ]);
      expect(spawnSessionForRespawn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
