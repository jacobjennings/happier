import { describe, expect, it, vi } from 'vitest';

import type { SpawnSessionOptions } from '@/session/shared/spawnSessionContract';
import { createConnectedServiceSwitchDeferralQueue } from '../connectedServices/sessionAuthSwitch/connectedServiceSwitchDeferralQueue';
import { requestConnectedServiceSessionRestartSignal } from '../connectedServices/sessionAuthSwitch/requestConnectedServiceSessionRestartSignal';
import { requestPlannedRunnerRestart } from '../plannedRunnerRestart/requestPlannedRunnerRestart';
import { createSessionRunnerRespawnManager } from '../processSupervision/sessionRunnerRespawn';
import type { TrackedSession } from '../types';
import { createOnChildExited, type ChildExit } from './onChildExited';

async function drainAsyncWork(cycles = 3): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

describe('createOnChildExited', () => {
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
    const removeSessionMarkerFn = vi.fn(async () => undefined);
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn,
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
    const beforeUnexpectedExitSettlement = vi.fn(async () => undefined);
    const onUnexpectedExit = vi.fn(async () => undefined);
    const onFinalTrackedSessionExitStaged = vi.fn(async () => {
      throw new Error('PID-only sessions have no terminal attachment');
    });
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn,
      beforeUnexpectedExitSettlement,
      onUnexpectedExit,
      shouldPreserveSessionMarkerOnExit: () => true,
      onFinalTrackedSessionExitStaged,
    } as any);

    await onChildExited(pid, {
      reason: 'process-exited-before-webhook',
      code: 1,
      signal: null,
    });

    expect(beforeUnexpectedExitSettlement).not.toHaveBeenCalled();
    expect(onUnexpectedExit).not.toHaveBeenCalled();
    expect(onFinalTrackedSessionExitStaged).not.toHaveBeenCalled();
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(pid);
    expect(pidToTrackedSession.has(pid)).toBe(false);
  });

  it('retains startup tracking, marker evidence, and cleanup custody when exact launch cleanup fails', async () => {
    const pid = 122;
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: `PID-${pid}`,
    };
    const cleanup = vi.fn(async () => {
      throw new Error('managed_provider_stop_unavailable');
    });
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const spawnResourceCleanupByPid =
      new Map<number, () => void | Promise<void>>([[pid, cleanup]]);
    const removeSessionMarkerFn = vi.fn(async () => undefined);
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn,
    } as any);

    await onChildExited(pid, {
      reason: 'startup-cancelled-before-ack',
      code: null,
      signal: 'SIGTERM',
    });

    expect(cleanup).toHaveBeenCalledOnce();
    expect(pidToTrackedSession.get(pid)).toBe(tracked);
    expect(spawnResourceCleanupByPid.get(pid)).toBe(cleanup);
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();
  });

  it('retains marker and tracked custody until the exact terminal row is durably staged', async () => {
    const pid = 123;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-1', activeTurnId: 'turn-1' };

    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();
    let accept!: () => void;
    const apiMachine = {
      enqueueDaemonTerminalExactTurnEnd: vi.fn(() => new Promise<void>((resolve) => { accept = resolve; })),
      captureMachineSessionTerminal: async () => ({ v: 1 as const, status: 'already_inactive' as const, sessionId: 'session-1' }),
    };
    const removeSessionMarkerFn = vi.fn(async () => undefined);

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => apiMachine,
      removeSessionMarkerFn,
    } as any);

    const firstObservation = onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });
    const heartbeatObservation = onChildExited(pid, {
      reason: 'process-missing',
      code: null,
      signal: null,
    });

    await vi.waitFor(() => expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledWith({
      v: 1,
      sessionId: 'session-1',
      mutationId: expect.stringMatching(/^daemon-observed-exit:/),
      action: 'end_session',
      turnId: 'turn-1',
      observedAt: expect.any(Number),
    }));
    expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(1);
    expect(pidToTrackedSession.has(pid)).toBe(true);
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();

    accept();
    await Promise.all([firstObservation, heartbeatObservation]);
    await vi.waitFor(() => expect(pidToTrackedSession.has(pid)).toBe(false));
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(pid);
  });

  it('does not clean replacement custody when the PID owner changes during durable exit staging', async () => {
    const pid = 125;
    const oldTracked = { pid, startedBy: 'daemon', happySessionId: 'session-old', activeTurnId: 'turn-old' };
    const replacementTracked = { pid, startedBy: 'daemon', happySessionId: 'session-replacement', activeTurnId: 'turn-new' };
    const oldSpawnCleanup = vi.fn();
    const oldAttachCleanup = vi.fn(async () => undefined);
    const replacementSpawnCleanup = vi.fn();
    const replacementAttachCleanup = vi.fn(async () => undefined);
    const pidToTrackedSession = new Map<number, any>([[pid, oldTracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>([[pid, oldSpawnCleanup]]);
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>([[pid, oldAttachCleanup]]);
    let accept!: () => void;
    const apiMachine = {
      enqueueDaemonTerminalExactTurnEnd: vi.fn(() => new Promise<void>((resolve) => { accept = resolve; })),
    };
    const removeSessionMarkerFn = vi.fn(async () => undefined);
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => apiMachine,
      removeSessionMarkerFn,
    } as any);

    const observation = onChildExited(pid, { reason: 'process-exited', code: 1, signal: null });
    await vi.waitFor(() => expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(1));
    pidToTrackedSession.set(pid, replacementTracked);
    spawnResourceCleanupByPid.set(pid, replacementSpawnCleanup);
    sessionAttachCleanupByPid.set(pid, replacementAttachCleanup);
    accept();
    await observation;

    expect(pidToTrackedSession.get(pid)).toBe(replacementTracked);
    expect(spawnResourceCleanupByPid.get(pid)).toBe(replacementSpawnCleanup);
    expect(sessionAttachCleanupByPid.get(pid)).toBe(replacementAttachCleanup);
    expect(replacementSpawnCleanup).not.toHaveBeenCalled();
    expect(replacementAttachCleanup).not.toHaveBeenCalled();
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();
  });

  it('does not consume replacement cleanup registered while old cleanup is awaiting', async () => {
    const pid = 126;
    const oldTracked = { pid, startedBy: 'daemon', happySessionId: 'session-old' };
    const replacementTracked = { pid, startedBy: 'daemon', happySessionId: 'session-replacement' };
    let releaseOldSpawnCleanup!: () => void;
    const oldSpawnCleanup = vi.fn(() => new Promise<void>((resolve) => {
      releaseOldSpawnCleanup = resolve;
    }));
    const oldAttachCleanup = vi.fn(async () => undefined);
    const replacementSpawnCleanup = vi.fn();
    const replacementAttachCleanup = vi.fn(async () => undefined);
    const pidToTrackedSession = new Map<number, any>([[pid, oldTracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void | Promise<void>>([[pid, oldSpawnCleanup]]);
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>([[pid, oldAttachCleanup]]);
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn: vi.fn(async () => undefined),
    } as any);

    const observation = onChildExited(pid, { reason: 'process-exited', code: 1, signal: null });
    await vi.waitFor(() => expect(oldSpawnCleanup).toHaveBeenCalledTimes(1));
    pidToTrackedSession.set(pid, replacementTracked);
    spawnResourceCleanupByPid.set(pid, replacementSpawnCleanup);
    sessionAttachCleanupByPid.set(pid, replacementAttachCleanup);
    releaseOldSpawnCleanup();
    await observation;

    expect(pidToTrackedSession.get(pid)).toBe(replacementTracked);
    expect(spawnResourceCleanupByPid.get(pid)).toBe(replacementSpawnCleanup);
    expect(sessionAttachCleanupByPid.get(pid)).toBe(replacementAttachCleanup);
    expect(oldAttachCleanup).not.toHaveBeenCalled();
    expect(replacementSpawnCleanup).not.toHaveBeenCalled();
    expect(replacementAttachCleanup).not.toHaveBeenCalled();
  });

  it('does not delete replacement custody when an untracked observation cleanup overlaps PID reuse', async () => {
    const pid = 127;
    const replacementTracked = { pid, startedBy: 'daemon', happySessionId: 'session-replacement' };
    let releaseOldSpawnCleanup!: () => void;
    const oldSpawnCleanup = vi.fn(() => new Promise<void>((resolve) => {
      releaseOldSpawnCleanup = resolve;
    }));
    const replacementSpawnCleanup = vi.fn();
    const replacementAttachCleanup = vi.fn(async () => undefined);
    const pidToTrackedSession = new Map<number, any>();
    const spawnResourceCleanupByPid = new Map<number, () => void | Promise<void>>([[pid, oldSpawnCleanup]]);
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();
    const removeSessionMarkerFn = vi.fn(async () => undefined);
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => null,
      removeSessionMarkerFn,
    } as any);

    const observation = onChildExited(pid, { reason: 'process-missing', code: null, signal: null });
    await vi.waitFor(() => expect(oldSpawnCleanup).toHaveBeenCalledTimes(1));
    pidToTrackedSession.set(pid, replacementTracked);
    spawnResourceCleanupByPid.set(pid, replacementSpawnCleanup);
    sessionAttachCleanupByPid.set(pid, replacementAttachCleanup);
    releaseOldSpawnCleanup();
    await observation;

    expect(pidToTrackedSession.get(pid)).toBe(replacementTracked);
    expect(spawnResourceCleanupByPid.get(pid)).toBe(replacementSpawnCleanup);
    expect(sessionAttachCleanupByPid.get(pid)).toBe(replacementAttachCleanup);
    expect(replacementSpawnCleanup).not.toHaveBeenCalled();
    expect(replacementAttachCleanup).not.toHaveBeenCalled();
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();
  });

  it('fences and finalizes a no-turn final exit before releasing its marker custody', async () => {
    const pid = 124;
    const pidToTrackedSession = new Map<number, any>([[pid, {
      pid,
      startedBy: 'daemon',
      happySessionId: 'session-2',
    }]]);
    let releaseFinalize!: () => void;
    const finalizeGate = new Promise<void>((resolve) => { releaseFinalize = resolve; });
    const apiMachine = {
      enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => undefined),
      captureMachineSessionTerminal: vi.fn(async () => ({
        v: 1 as const,
        status: 'captured' as const,
        sessionId: 'session-2',
        authority: { kind: 'generation' as const, publisherGeneration: '7' },
      })),
      finalizeMachineSessionTerminal: vi.fn(async () => {
        await finalizeGate;
        return { v: 1 as const, status: 'closed' as const, sessionId: 'session-2' };
      }),
    };
    const removeSessionMarkerFn = vi.fn(async () => undefined);
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => apiMachine,
      removeSessionMarkerFn,
    } as any);

    const observation = onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });

    await vi.waitFor(() => expect(apiMachine.captureMachineSessionTerminal).toHaveBeenCalledWith('session-2'));
    expect(apiMachine.finalizeMachineSessionTerminal).toHaveBeenCalledWith({
      sessionId: 'session-2',
      authority: { kind: 'generation', publisherGeneration: '7' },
    });
    expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).not.toHaveBeenCalled();
    expect(pidToTrackedSession.has(pid)).toBe(true);
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();

    releaseFinalize();
    await observation;
    expect(pidToTrackedSession.has(pid)).toBe(false);
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(pid);
  });

  it.each([undefined, 'turn-capture-rejected'])('retains final-exit custody when terminal capture is rejected (turn %s)', async (activeTurnId) => {
    const pid = 126;
    const tracked = { pid, startedBy: 'daemon' as const, happySessionId: 'session-capture-rejected', activeTurnId };
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const apiMachine = {
      enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => undefined),
      captureMachineSessionTerminal: vi.fn(async () => ({
        v: 1 as const,
        status: 'rejected' as const,
        sessionId: 'session-capture-rejected',
        reason: 'unsupported' as const,
      })),
      finalizeMachineSessionTerminal: vi.fn(async () => ({
        v: 1 as const,
        status: 'closed' as const,
        sessionId: 'session-capture-rejected',
      })),
    };
    const removeSessionMarkerFn = vi.fn(async () => undefined);
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => apiMachine,
      removeSessionMarkerFn,
    } as any);

    await onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });

    expect(apiMachine.captureMachineSessionTerminal).toHaveBeenCalledWith('session-capture-rejected');
    expect(apiMachine.finalizeMachineSessionTerminal).not.toHaveBeenCalled();
    expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).not.toHaveBeenCalled();
    expect(pidToTrackedSession.get(pid)).toBe(tracked);
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();
  });

  it('stages the dead runner exact turn even when a live replacement owns the same session', async () => {
    const obsoletePid = 123;
    const livePid = 456;
    const obsolete = {
      pid: obsoletePid,
      startedBy: 'daemon',
      happySessionId: 'session-1',
      activeTurnId: 'obsolete-turn',
    };
    const replacement = { pid: livePid, startedBy: 'daemon', happySessionId: 'session-1' };

    const pidToTrackedSession = new Map<number, any>([
      [obsoletePid, obsolete],
      [livePid, replacement],
    ]);
    const apiMachine = { enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => undefined) };
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === livePid && signal === 0) return true;
      return originalKill(targetPid, signal as any);
    }) as any);

    const removeSessionMarkerFn = vi.fn(async () => undefined);
    const beforeUnexpectedExitSettlement = vi.fn();
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => apiMachine,
      removeSessionMarkerFn,
      beforeUnexpectedExitSettlement,
      shouldPreserveSessionMarkerOnExit: ({ unexpected }: { unexpected: boolean }) => unexpected,
    } as any);

    onChildExited(obsoletePid, { reason: 'process-missing', code: null, signal: null });

    await vi.waitFor(() => expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledWith({
      v: 1,
      sessionId: 'session-1',
      mutationId: expect.stringMatching(/^daemon-observed-exit:/),
      action: 'end_session',
      turnId: 'obsolete-turn',
      observedAt: expect.any(Number),
    }));
    expect(beforeUnexpectedExitSettlement).not.toHaveBeenCalled();
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(obsoletePid);
    killSpy.mockRestore();
  });

  it('does not settle a turn on wrapper-pid promotion to a live runner pid', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = {
      pid: wrapperPid,
      startedBy: 'daemon',
      happySessionId: 'session-1',
      sessionRunnerPid: runnerPid,
    };

    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const apiMachine = {
      enqueueSessionEndMutation: vi.fn(),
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
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => apiMachine,
      removeSessionMarkerFn: vi.fn(async () => {}),
      promoteSessionMarkerFn: vi.fn(async () => ({
        sourceMarkerOwnership: { happySessionId: 'session-1' },
      })),
    } as any);

    await onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });

    expect(apiMachine.enqueueSessionTurnSettlementMutation).not.toHaveBeenCalled();
    expect(apiMachine.enqueueSessionEndMutation).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it('authors no terminal row for an obsolete pid without an exact turn when another live pid owns the session', async () => {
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
    const apiMachine = { enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => undefined) };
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

    expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).not.toHaveBeenCalled();
    expect(onUnexpectedExit).not.toHaveBeenCalled();
    expect(pidToTrackedSession.has(obsoletePid)).toBe(false);
    expect(pidToTrackedSession.get(livePid)).toEqual(expect.objectContaining({
      happySessionId: 'session-1',
    }));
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

  // A killed runner ran none of its own disposal, so its detached managed children must be
  // retired by the daemon BEFORE a replacement runner starts allocating new ones.
  it('retires the managed services an unexpectedly exited runner owned before respawning it', async () => {
    const pid = 129;
    const order: string[] = [];
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-orphan' };
    const retireSessionRunnerOwnedManagedServices = vi.fn(async () => {
      order.push('retire');
    });
    const onUnexpectedExit = vi.fn(() => {
      order.push('respawn');
    });

    const onChildExited = createOnChildExited({
      pidToTrackedSession: new Map<number, any>([[pid, tracked]]),
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => null,
      retireSessionRunnerOwnedManagedServices,
      onUnexpectedExit,
    } as any);

    await onChildExited(pid, { reason: 'process-exited', code: null, signal: 'SIGKILL' });

    expect(retireSessionRunnerOwnedManagedServices).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-orphan' }),
    );
    expect(order).toEqual(['retire', 'respawn']);
  });

  // A replacement PID still owns those children, so retiring by session id would kill the live
  // runner's own managed services.
  it('does not retire managed services while another live runner owns the same session', async () => {
    const obsoletePid = 130;
    const livePid = 131;
    const retireSessionRunnerOwnedManagedServices = vi.fn(async () => undefined);
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === livePid && signal === 0) return true;
      return originalKill(targetPid, signal as any);
    }) as any);

    const onChildExited = createOnChildExited({
      pidToTrackedSession: new Map<number, any>([
        [obsoletePid, { pid: obsoletePid, startedBy: 'daemon', happySessionId: 'session-shared' }],
        [livePid, { pid: livePid, startedBy: 'daemon', happySessionId: 'session-shared' }],
      ]),
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => undefined),
      }),
      retireSessionRunnerOwnedManagedServices,
    } as any);

    await onChildExited(obsoletePid, { reason: 'process-missing', code: null, signal: null });

    expect(retireSessionRunnerOwnedManagedServices).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it('captures unexpected exit authority before durable staging and schedules only after staging', async () => {
    const pid = 126;
    const calls: string[] = [];
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'session-fenced',
      activeTurnId: 'turn-fenced',
    };
    let releaseStage!: () => void;
    const stageObservedExitFn = vi.fn(async () => {
      calls.push('staging');
      await new Promise<void>((resolve) => { releaseStage = resolve; });
      calls.push('staged');
    });
    const onChildExited = createOnChildExited({
      pidToTrackedSession: new Map<number, any>([[pid, tracked]]),
      spawnResourceCleanupByPid: new Map(),
      sessionAttachCleanupByPid: new Map(),
      getApiMachineForSessions: () => null,
      beforeUnexpectedExitSettlement: vi.fn(async () => { calls.push('captured'); }),
      onUnexpectedExit: vi.fn(async () => { calls.push('scheduled'); }),
      shouldPreserveSessionMarkerOnExit: ({ unexpected }: { unexpected: boolean }) => unexpected,
      stageObservedExitFn,
    } as any);

    const observation = onChildExited(pid, { reason: 'process-exited', code: 1, signal: null });
    await vi.waitFor(() => expect(calls).toEqual(['captured', 'staging']));
    expect(calls).not.toContain('scheduled');
    releaseStage();
    await observation;
    expect(calls).toEqual(['captured', 'staging', 'staged', 'scheduled']);
  });

  it('invokes onUnexpectedExit for a pre-webhook exit even when no non-zero status is available', async () => {
    const pid = 124;
    const tracked = { pid, startedBy: 'daemon', happySessionId: 'session-pre-webhook' };

    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const onUnexpectedExit = vi.fn();
    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => null,
      onUnexpectedExit,
    } as any);

    await onChildExited(pid, {
      reason: 'process-exited-before-webhook',
      code: null,
      signal: null,
    });

    expect(onUnexpectedExit).toHaveBeenCalledWith(
      expect.objectContaining({ happySessionId: 'session-pre-webhook', pid }),
      expect.objectContaining({ reason: 'process-exited-before-webhook' }),
    );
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

  it('removes the wrapper session marker when runner pid is known', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = { pid: wrapperPid, startedBy: 'daemon', happySessionId: 'session-1', sessionRunnerPid: runnerPid };

    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const removeSessionMarkerFn = vi.fn(async () => {});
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
      removeSessionMarkerFn,
      promoteSessionMarkerFn: vi.fn(async () => ({
        sourceMarkerOwnership: { happySessionId: 'session-1' },
      })),
    } as any);

    onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });
    await drainAsyncWork();

    expect(removeSessionMarkerFn).toHaveBeenCalledWith(wrapperPid);
    expect(removeSessionMarkerFn).not.toHaveBeenCalledWith(runnerPid);
    killSpy.mockRestore();
  });

  it('promotes the tracked wrapper PID to the runner PID when the wrapper exits', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = {
      pid: wrapperPid,
      startedBy: 'daemon',
      happySessionId: 'session-1',
      sessionRunnerPid: runnerPid,
    };

    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const removeSessionMarkerFn = vi.fn(async () => {});
    const promoteSessionMarkerFn = vi.fn(async () => ({
      sourceMarkerOwnership: { happySessionId: 'session-1' },
    }));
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
      removeSessionMarkerFn,
      promoteSessionMarkerFn,
    } as any);

    onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });
    await drainAsyncWork();

    expect(pidToTrackedSession.has(wrapperPid)).toBe(false);
    expect(pidToTrackedSession.get(runnerPid)).toMatchObject({
      pid: runnerPid,
      startedBy: 'daemon',
      happySessionId: 'session-1',
    });
    expect(pidToTrackedSession.get(runnerPid)?.sessionRunnerPid).toBeUndefined();
    expect(promoteSessionMarkerFn).toHaveBeenCalledWith(wrapperPid, runnerPid);
    expect(promoteSessionMarkerFn.mock.invocationCallOrder[0]).toBeLessThan(removeSessionMarkerFn.mock.invocationCallOrder[0]);
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(wrapperPid);
    expect(removeSessionMarkerFn).not.toHaveBeenCalledWith(runnerPid);
    killSpy.mockRestore();
  });

  it('does not overwrite a runner PID owner that appears during marker promotion', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = {
      pid: wrapperPid,
      startedBy: 'daemon',
      happySessionId: 'session-old',
      sessionRunnerPid: runnerPid,
    };
    const replacement = {
      pid: runnerPid,
      startedBy: 'daemon',
      happySessionId: 'session-replacement',
    };
    const wrapperSpawnCleanup = vi.fn();
    const wrapperAttachCleanup = vi.fn(async () => undefined);
    const replacementSpawnCleanup = vi.fn();
    const replacementAttachCleanup = vi.fn(async () => undefined);
    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>([[wrapperPid, wrapperSpawnCleanup]]);
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>([[wrapperPid, wrapperAttachCleanup]]);
    let completePromotion!: (promotion: {
      sourceMarkerOwnership: { happySessionId: string };
    }) => void;
    const promoteSessionMarkerFn = vi.fn(() => new Promise<{
      sourceMarkerOwnership: { happySessionId: string };
    }>((resolve) => {
      completePromotion = resolve;
    }));
    const removeSessionMarkerFn = vi.fn(async () => undefined);
    const onPidPromoted = vi.fn();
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
      removeSessionMarkerFn,
      promoteSessionMarkerFn,
      onPidPromoted,
    } as any);

    const observation = onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });
    await vi.waitFor(() => expect(promoteSessionMarkerFn).toHaveBeenCalledTimes(1));
    pidToTrackedSession.set(runnerPid, replacement);
    spawnResourceCleanupByPid.set(runnerPid, replacementSpawnCleanup);
    sessionAttachCleanupByPid.set(runnerPid, replacementAttachCleanup);
    completePromotion({
      sourceMarkerOwnership: { happySessionId: 'session-old' },
    });
    await observation;

    expect(pidToTrackedSession.get(wrapperPid)).toBe(tracked);
    expect(pidToTrackedSession.get(runnerPid)).toBe(replacement);
    expect(spawnResourceCleanupByPid.get(wrapperPid)).toBe(wrapperSpawnCleanup);
    expect(spawnResourceCleanupByPid.get(runnerPid)).toBe(replacementSpawnCleanup);
    expect(sessionAttachCleanupByPid.get(wrapperPid)).toBe(wrapperAttachCleanup);
    expect(sessionAttachCleanupByPid.get(runnerPid)).toBe(replacementAttachCleanup);
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();
    expect(onPidPromoted).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it('keeps the wrapper session marker when durable marker promotion fails', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = {
      pid: wrapperPid,
      startedBy: 'daemon',
      happySessionId: 'session-1',
      sessionRunnerPid: runnerPid,
    };

    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();

    const removeSessionMarkerFn = vi.fn(async () => {});
    const promoteSessionMarkerFn = vi.fn(async () => {
      throw new Error('disk unavailable');
    });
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
      removeSessionMarkerFn,
      promoteSessionMarkerFn,
    } as any);

    onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });
    await drainAsyncWork();

    expect(promoteSessionMarkerFn).toHaveBeenCalledWith(wrapperPid, runnerPid);
    expect(removeSessionMarkerFn).not.toHaveBeenCalledWith(wrapperPid);
    expect(removeSessionMarkerFn).not.toHaveBeenCalledWith(runnerPid);
    expect(pidToTrackedSession.get(wrapperPid)).toBe(tracked);
    expect(pidToTrackedSession.has(runnerPid)).toBe(false);
    killSpy.mockRestore();
  });

  it('does not promote to a dead runner pid and authors no terminal row without an exact turn', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = {
      pid: wrapperPid,
      startedBy: 'daemon',
      happySessionId: 'session-1',
      sessionRunnerPid: runnerPid,
    };

    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const spawnResourceCleanupByPid = new Map<number, () => void>();
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>();
    const apiMachine = {
      enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => undefined),
      captureMachineSessionTerminal: vi.fn(async () => ({
        v: 1 as const,
        status: 'captured' as const,
        sessionId: 'session-1',
        authority: { kind: 'generation' as const, publisherGeneration: '8' },
      })),
      finalizeMachineSessionTerminal: vi.fn(async () => ({
        v: 1 as const,
        status: 'closed' as const,
        sessionId: 'session-1',
      })),
    };

    const removeSessionMarkerFn = vi.fn(async () => {});
    const promoteSessionMarkerFn = vi.fn(async () => {});
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === runnerPid && signal === 0) {
        throw Object.assign(new Error('dead'), { code: 'ESRCH' });
      }
      return originalKill(targetPid, signal as any);
    }) as any);

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid,
      sessionAttachCleanupByPid,
      getApiMachineForSessions: () => apiMachine,
      removeSessionMarkerFn,
      promoteSessionMarkerFn,
    } as any);

    await onChildExited(wrapperPid, { reason: 'process-exited', code: 0, signal: null });

    expect(promoteSessionMarkerFn).not.toHaveBeenCalled();
    expect(apiMachine.enqueueDaemonTerminalExactTurnEnd).not.toHaveBeenCalled();
    expect(pidToTrackedSession.has(wrapperPid)).toBe(false);
    expect(pidToTrackedSession.has(runnerPid)).toBe(false);
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(wrapperPid);
    expect(removeSessionMarkerFn).toHaveBeenCalledWith(runnerPid);
    killSpy.mockRestore();
  });

  it('preserves a stopped session marker when the lifecycle owner marks it durable', async () => {
    const pid = 321;
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'session-preserve-marker',
    };

    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const removeSessionMarkerFn = vi.fn(async () => {});

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => undefined),
        captureMachineSessionTerminal: vi.fn(async () => ({
          v: 1 as const,
          status: 'captured' as const,
          sessionId: 'session-preserve-marker',
          authority: { kind: 'generation' as const, publisherGeneration: '9' },
        })),
        finalizeMachineSessionTerminal: vi.fn(async () => ({
          v: 1 as const,
          status: 'closed' as const,
          sessionId: 'session-preserve-marker',
        })),
      }),
      removeSessionMarkerFn,
      shouldPreserveSessionMarkerOnExit: (input: { trackedSession: typeof tracked }) =>
        input.trackedSession === tracked,
    } as any);

    onChildExited(pid, { reason: 'process-exited', code: 0, signal: 'SIGTERM' });
    await drainAsyncWork();

    expect(pidToTrackedSession.has(pid)).toBe(false);
    expect(removeSessionMarkerFn).not.toHaveBeenCalledWith(pid);
  });

  it('hands a final tracked exit to terminal-host recovery only after durable exit staging', async () => {
    const pid = 322;
    const tracked = {
      pid,
      startedBy: 'daemon',
      happySessionId: 'session-register-terminal-host',
    };
    const events: string[] = [];
    const pidToTrackedSession = new Map<number, any>([[pid, tracked]]);
    const removeSessionMarkerFn = vi.fn(async () => {});
    const onFinalTrackedSessionExitStaged = vi.fn(async () => {
      events.push('register-terminal-host');
    });

    const onChildExited = createOnChildExited({
      pidToTrackedSession,
      spawnResourceCleanupByPid: new Map<number, () => void>(),
      sessionAttachCleanupByPid: new Map<number, () => Promise<void>>(),
      getApiMachineForSessions: () => ({
        enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => undefined),
        captureMachineSessionTerminal: vi.fn(async () => ({
          v: 1 as const,
          status: 'captured' as const,
          sessionId: 'session-register-terminal-host',
          authority: { kind: 'generation' as const, publisherGeneration: '10' },
        })),
        finalizeMachineSessionTerminal: vi.fn(async () => ({
          v: 1 as const,
          status: 'closed' as const,
          sessionId: 'session-register-terminal-host',
        })),
      }),
      removeSessionMarkerFn,
      shouldPreserveSessionMarkerOnExit: () => true,
      stageObservedExitFn: vi.fn(async () => {
        events.push('stage-exit');
      }),
      onFinalTrackedSessionExitStaged,
    } as any);

    await onChildExited(pid, { reason: 'process-exited', code: 0, signal: null });

    expect(events).toEqual(['stage-exit', 'register-terminal-host']);
    expect(onFinalTrackedSessionExitStaged).toHaveBeenCalledWith({
      pid,
      trackedSession: tracked,
      exit: { reason: 'process-exited', code: 0, signal: null },
      observedAt: expect.any(Number),
    });
    expect(removeSessionMarkerFn).not.toHaveBeenCalled();
    expect(pidToTrackedSession.has(pid)).toBe(false);
  });

  it('transfers PID-owned cleanup and notifies promotion listeners when a live runner replaces the wrapper', async () => {
    const wrapperPid = 123;
    const runnerPid = 456;
    const tracked = {
      pid: wrapperPid,
      startedBy: 'daemon',
      happySessionId: 'session-1',
      sessionRunnerPid: runnerPid,
      processCommandHash: 'a'.repeat(64),
      processStartTimeMs: 1_000,
      processCommand: 'wrapper command',
      childProcess: { pid: wrapperPid },
    };

    const pidToTrackedSession = new Map<number, any>([[wrapperPid, tracked]]);
    const spawnCleanup = vi.fn();
    const attachCleanup = vi.fn(async () => {});
    const spawnResourceCleanupByPid = new Map<number, () => void>([[wrapperPid, spawnCleanup]]);
    const sessionAttachCleanupByPid = new Map<number, () => Promise<void>>([[wrapperPid, attachCleanup]]);
    const onPidPromoted = vi.fn();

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
      removeSessionMarkerFn: vi.fn(async () => {}),
      promoteSessionMarkerFn: vi.fn(async () => ({
        sourceMarkerOwnership: { happySessionId: 'session-1' },
        targetMarkerOwnership: {
          happySessionId: 'session-1',
          processCommandHash: 'b'.repeat(64),
          processStartTimeMs: 2_000,
        },
        targetProcessCommand: 'runner command',
      })),
      onPidPromoted,
    } as any);

    await onChildExited(
      wrapperPid,
      { reason: 'process-exited', code: 0, signal: null },
    );

    expect(spawnResourceCleanupByPid.has(wrapperPid)).toBe(false);
    expect(spawnResourceCleanupByPid.get(runnerPid)).toBe(spawnCleanup);
    expect(sessionAttachCleanupByPid.has(wrapperPid)).toBe(false);
    expect(sessionAttachCleanupByPid.get(runnerPid)).toBe(attachCleanup);
    expect(pidToTrackedSession.get(runnerPid)).toEqual(expect.objectContaining({
      pid: runnerPid,
      happySessionId: 'session-1',
      sessionRunnerPid: undefined,
      childProcess: undefined,
      processCommandHash: 'b'.repeat(64),
      processStartTimeMs: 2_000,
      processCommand: 'runner command',
    }));
    expect(onPidPromoted).toHaveBeenCalledWith({
      fromPid: wrapperPid,
      toPid: runnerPid,
      trackedSession: expect.objectContaining({ pid: runnerPid, happySessionId: 'session-1' }),
    });
    expect(spawnCleanup).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it.each([
    {
      name: 'ESRCH process-missing first, child exit overlapping',
      firstExit: {
        reason: 'process-missing',
        code: null,
        signal: null,
        source: 'connected_service_restart_esrch',
      } satisfies ChildExit,
      secondExit: {
        reason: 'process-exited',
        code: null,
        signal: 'SIGKILL',
        source: 'child_exit',
      } satisfies ChildExit,
    },
    {
      name: 'child exit first, ESRCH process-missing overlapping',
      firstExit: {
        reason: 'process-exited',
        code: null,
        signal: 'SIGKILL',
        source: 'child_exit',
      } satisfies ChildExit,
      secondExit: {
        reason: 'process-missing',
        code: null,
        signal: null,
        source: 'connected_service_restart_esrch',
      } satisfies ChildExit,
    },
  ])(
    'coalesces overlapping exit observations onto one retirement and attributes the initial respawn ($name)',
    async ({ firstExit, secondExit }) => {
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
        let releaseStaging!: () => void;
        const enqueueDaemonTerminalExactTurnEnd = vi.fn(
          () => new Promise<void>((resolve) => { releaseStaging = resolve; }),
        );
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

        releaseStaging();
        await Promise.all([firstPromise, secondPromise]);

        expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(1);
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
          triggerExit: {
            reason: firstExit.reason,
            code: firstExit.code,
            signal: firstExit.signal,
            source: firstExit.source,
          },
        }));

        // Late follow-up observation for the already-retired PID must remain a no-op.
        await onChildExited(outgoingPid, secondExit);
        await vi.advanceTimersByTimeAsync(100);
        expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(1);
        expect(spawnSession).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('preserves authoritative child exit when an overlapping missing observation leaves the runner tracked', async () => {
    vi.useFakeTimers();
    try {
      const sessionId = 'session-authoritative-child-exit';
      const outgoingPid = 7301;
      const replacementPid = 7402;
      const spawnOptions: SpawnSessionOptions = {
        directory: '/tmp/hap-td21',
        resume: 'vendor-resume-03-retry',
      };
      const tracked: TrackedSession = {
        pid: outgoingPid,
        startedBy: 'daemon',
        happySessionId: sessionId,
        activeTurnId: 'turn-transient-staging',
        plannedRestartReason: 'automatic_group_switch',
        spawnOptions,
      };
      const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, tracked]]);
      const connectedServicesRestartRequestedPids = new Set<number>([outgoingPid]);
      const respawnDebugLogs: Array<{ message: string; payload?: unknown }> = [];
      let rejectFirstStaging!: (error: Error) => void;
      const enqueueDaemonTerminalExactTurnEnd = vi
        .fn()
        .mockImplementationOnce(
          () => new Promise<void>((_resolve, reject) => { rejectFirstStaging = reject; }),
        )
        .mockResolvedValueOnce(undefined);
      const spawnSession = vi.fn(async () => {
        pidToTrackedSession.set(replacementPid, {
          pid: replacementPid,
          startedBy: 'daemon',
          happySessionId: sessionId,
          spawnOptions,
        });
        return { type: 'success' as const, sessionId, pid: replacementPid };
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

      const esrchPromise = onChildExited(outgoingPid, {
        reason: 'process-missing',
        code: null,
        signal: null,
        source: 'connected_service_restart_esrch',
      });
      await vi.waitFor(() => expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(1));

      const childExitPromise = onChildExited(outgoingPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGKILL',
        source: 'child_exit',
      });

      rejectFirstStaging(new Error('transient_outbox_busy'));
      await Promise.all([esrchPromise, childExitPromise]);

      expect(enqueueDaemonTerminalExactTurnEnd).toHaveBeenCalledTimes(2);
      expect(pidToTrackedSession.has(outgoingPid)).toBe(false);

      await vi.advanceTimersByTimeAsync(0);
      expect(spawnSession).toHaveBeenCalledTimes(1);
      const spawnAttempts = respawnDebugLogs.filter((entry) =>
        entry.message.includes('[DAEMON RUN] Respawning runner for session'),
      );
      expect(spawnAttempts).toHaveLength(1);
      expect(spawnAttempts[0]?.payload).toEqual(expect.objectContaining({
        attempt: 1,
        respawnKind: 'planned_runner_restart',
        previousPid: outgoingPid,
        triggerPid: outgoingPid,
        triggerExit: {
          reason: 'process-exited',
          code: null,
          signal: 'SIGKILL',
          source: 'child_exit',
        },
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('attributes planned ESRCH overlap to the outgoing PID and an independent replacement crash to the replacement PID', async () => {
    vi.useFakeTimers();
    const originalKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === 7501 || targetPid === -7501) {
        throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
      }
      return originalKill(targetPid, signal as any);
    }) as any);
    try {
      const sessionId = 'session-plan-retire-respawn-03';
      const outgoingPid = 7501;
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
        spawnOptions,
      };
      const pidToTrackedSession = new Map<number, TrackedSession>([[outgoingPid, trackedOutgoing]]);
      const connectedServicesRestartRequestedPids = new Set<number>();
      const respawnDebugLogs: Array<{ message: string; payload?: unknown }> = [];
      let releaseFirstStaging!: () => void;
      let stagingCalls = 0;
      const stageObservedExitFn = vi.fn(async (input: Parameters<typeof createOnChildExited>[0]['stageObservedExitFn'] extends ((arg: infer A) => any) | undefined ? A : never) => {
        stagingCalls += 1;
        if (stagingCalls === 1) {
          await new Promise<void>((resolve) => { releaseFirstStaging = resolve; });
        }
        return { status: 'no_exact_turn' as const, markerPid: input.trackedSession.pid };
      });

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
        getApiMachineForSessions: () => null,
        removeSessionMarkerFn: vi.fn(async () => {}),
        stageObservedExitFn,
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
        observeProcessMissing: (tracked) => {
          if (pidToTrackedSession.get(tracked.pid) !== tracked) return;
          esrchObservation = onChildExited(tracked.pid, {
            reason: 'process-missing',
            code: null,
            signal: null,
            source: 'connected_service_restart_esrch',
          });
        },
      });

      await vi.waitFor(() => expect(stageObservedExitFn).toHaveBeenCalledTimes(1));

      // Supervised child exit overlaps while ESRCH retirement is in flight.
      const overlappingChildExit = onChildExited(outgoingPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGKILL',
        source: 'child_exit',
      });

      releaseFirstStaging();
      await Promise.all([restartPromise, esrchObservation, overlappingChildExit]);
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
    const originalKill = process.kill.bind(process);
    const runnerPid = 7802;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((targetPid: number, signal?: any) => {
      if (targetPid === runnerPid && signal === 0) return true;
      return originalKill(targetPid, signal as any);
    }) as any);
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
      let releaseStopStage!: () => void;
      const stopStage = vi.fn(
        async () => {
          await new Promise<void>((resolve) => { releaseStopStage = resolve; });
          return { status: 'no_exact_turn' as const, markerPid: stopPid };
        },
      );
      const stopOnChildExited = createOnChildExited({
        pidToTrackedSession: stopMap,
        spawnResourceCleanupByPid: new Map(),
        sessionAttachCleanupByPid: new Map(),
        getApiMachineForSessions: () => ({
          enqueueDaemonTerminalExactTurnEnd: vi.fn(async () => undefined),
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
        stageObservedExitFn: stopStage,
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
      await vi.waitFor(() => expect(stopStage).toHaveBeenCalledTimes(1));
      const stopChildExit = stopOnChildExited(stopPid, {
        reason: 'process-exited',
        code: null,
        signal: 'SIGTERM',
        source: 'child_exit',
      });
      releaseStopStage();
      await Promise.all([stopEsrch, stopChildExit]);
      await vi.advanceTimersByTimeAsync(100);

      expect(stopStage).toHaveBeenCalledTimes(1);
      expect(stopMap.has(stopPid)).toBe(false);
      expect(stopSpawnSession).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

});
