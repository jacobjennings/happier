import { logger } from '@/ui/logger';

import type { ChildExit } from '../sessions/onChildExited';
import type { TrackedSession } from '../types';

export function createConnectedServiceChildExitBookkeeping(params: Readonly<{
  pidToTrackedSession: ReadonlyMap<number, TrackedSession>;
  hasActiveIntendedRestart?: (sessionId: string) => boolean;
  connectedServicesRestartRequestedPids: Set<number>;
  connectedServiceRuntimeRegistry: Readonly<{
    transferPid: (fromPid: number, toPid: number) => unknown;
    unregisterPid: (pid: number) => unknown;
  }>;
  connectedServiceRestartAmplificationGuard: Readonly<{
    transferPid: (fromPid: number, toPid: number) => void;
  }>;
  connectedServiceTurnDeferralQueue: Readonly<{
    cancelSession: (sessionId: string, reason: 'session_terminated' | 'session_restarting') => void;
  }>;
  connectedServiceRuntimeAuthSwitchAttempts: Readonly<{
    clearSession: (sessionId: string) => void;
  }>;
  connectedServiceSessionAuthSwitchCore: Readonly<{
    clearSession: (sessionId: string) => void;
  }>;
  connectedServiceGroupHomeCleanupScheduler: Readonly<{
    cleanupPendingDeletedGroupHomes: () => Promise<unknown>;
  }>;
  connectedServiceMaterializedHomeCleanupScheduler: Readonly<{
    cleanupPendingMaterializedHomes: () => Promise<unknown>;
  }>;
}>): Readonly<{
  isRestartRequestedForTracked: (trackedSession: TrackedSession) => boolean;
  isExitUnexpectedOverride: (trackedSession: TrackedSession, exit: ChildExit) => boolean | null;
  onPidPromoted: (input: Readonly<{ fromPid: number; toPid: number; trackedSession: TrackedSession }>) => void;
  onTrackedSessionRetired: (input: Readonly<{ pid: number; trackedSession: TrackedSession; exit: ChildExit }>) => void;
}> {
  // Capture intended-restart intent per retiring TrackedSession instance so synchronous terminal
  // respawn suppression (which deletes the PID from connectedServicesRestartRequestedPids inside
  // onUnexpectedExit) still settles deferred switches as session_restarting rather than clobbering
  // an executing switch with session_terminated.
  const restartRequestedOnRetirement = new WeakSet<TrackedSession>();
  const hasLiveSession = (sessionId: string): boolean => {
    for (const child of params.pidToTrackedSession.values()) {
      if (child.happySessionId === sessionId) return true;
    }
    return false;
  };

  const isRestartRequestedForTracked = (trackedSession: TrackedSession): boolean => {
    if (!params.connectedServicesRestartRequestedPids.has(trackedSession.pid)) {
      return false;
    }
    restartRequestedOnRetirement.add(trackedSession);
    return true;
  };

  const isContinuingIntendedRestart = (trackedSession: TrackedSession): boolean =>
    trackedSession.stopRequestedAtMs === undefined
    && Boolean(trackedSession.happySessionId && params.hasActiveIntendedRestart?.(trackedSession.happySessionId));

  const isExitUnexpectedOverride = (trackedSession: TrackedSession, _exit: ChildExit): boolean | null => {
    if (!isRestartRequestedForTracked(trackedSession)) {
      restartRequestedOnRetirement.delete(trackedSession);
      return trackedSession.startupCustody && isContinuingIntendedRestart(trackedSession) ? true : null;
    }
    return true;
  };

  const onPidPromoted = ({ fromPid, toPid }: Readonly<{
    fromPid: number;
    toPid: number;
    trackedSession: TrackedSession;
  }>): void => {
    params.connectedServiceRuntimeRegistry.transferPid(fromPid, toPid);
    if (params.connectedServicesRestartRequestedPids.delete(fromPid)) {
      params.connectedServicesRestartRequestedPids.add(toPid);
    }
    params.connectedServiceRestartAmplificationGuard.transferPid(fromPid, toPid);
  };

  const onTrackedSessionRetired = ({ pid, trackedSession }: Readonly<{
    pid: number;
    trackedSession: TrackedSession;
    exit: ChildExit;
  }>): void => {
    const wasConnectedServicesRestartRequested =
      restartRequestedOnRetirement.has(trackedSession)
      || params.connectedServicesRestartRequestedPids.has(pid)
      || isContinuingIntendedRestart(trackedSession);
    restartRequestedOnRetirement.delete(trackedSession);

    if (!params.pidToTrackedSession.has(pid)) {
      params.connectedServiceRuntimeRegistry.unregisterPid(pid);
    }
    if (trackedSession.happySessionId) {
      const stillLive = hasLiveSession(trackedSession.happySessionId);
      if (!stillLive) {
        // A connected-service forced restart respawns the session — treat the deferred switch as
        // applied-via-restart (settle, no misleading "Account switch cancelled"), not terminated.
        params.connectedServiceTurnDeferralQueue.cancelSession(
          trackedSession.happySessionId,
          wasConnectedServicesRestartRequested ? 'session_restarting' : 'session_terminated',
        );
      }
      if (!stillLive && !wasConnectedServicesRestartRequested) {
        params.connectedServiceRuntimeAuthSwitchAttempts.clearSession(trackedSession.happySessionId);
        params.connectedServiceSessionAuthSwitchCore.clearSession(trackedSession.happySessionId);
      }
    }
    void params.connectedServiceGroupHomeCleanupScheduler.cleanupPendingDeletedGroupHomes().catch((error) => {
      logger.debug('[DAEMON RUN] Connected-service group home cleanup tick failed (non-fatal)', error);
    });
    void params.connectedServiceMaterializedHomeCleanupScheduler.cleanupPendingMaterializedHomes().catch((error) => {
      logger.debug('[DAEMON RUN] Connected-service materialized home cleanup tick failed (non-fatal)', error);
    });
  };

  return {
    isRestartRequestedForTracked,
    isExitUnexpectedOverride,
    onPidPromoted,
    onTrackedSessionRetired,
  };
}
