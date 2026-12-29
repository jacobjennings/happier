import { logger } from '@/ui/logger';
import type { TrackedSession } from '../types';

export type ConnectedServiceChildExitBookkeeping = Readonly<{
  isRestartRequestedForTracked: (trackedSession: TrackedSession) => boolean;
  captureRestartRequestedForRetirement: (trackedSession: TrackedSession) => boolean;
  isExitUnexpectedOverride: (trackedSession: TrackedSession) => boolean | null;
  onPidPromoted: (input: Readonly<{
    fromPid: number;
    toPid: number;
    trackedSession: TrackedSession;
  }>) => void;
  clearTrackedRestartIntent: (trackedSession: TrackedSession) => void;
  onTrackedSessionRetired: (input: Readonly<{
    pid: number;
    trackedSession: TrackedSession;
    respawnScheduled: boolean;
  }>) => Promise<Readonly<{
    stillLive: boolean;
    restartWasRequested: boolean;
  }>>;
}>;

export function createConnectedServiceChildExitBookkeeping(params: Readonly<{
  pidToTrackedSession: ReadonlyMap<number, TrackedSession>;
  connectedServicesRestartRequestedPids: Set<number>;
  connectedServiceRuntimeRegistry: Readonly<{
    transferPid: (fromPid: number, toPid: number) => void;
    unregisterPid: (pid: number) => void;
  }>;
  connectedServiceTurnDeferralQueue: Readonly<{
    cancelSession: (
      sessionId: string,
      reason: 'session_restarting' | 'session_terminated',
    ) => Promise<void> | void;
  }>;
  connectedServiceRuntimeAuthSwitchAttempts: Readonly<{
    clearSession: (sessionId: string) => void;
  }>;
  connectedServiceSessionAuthSwitchCore: Readonly<{
    clearSession: (sessionId: string) => void;
  }>;
  connectedServiceGroupHomeCleanupScheduler?: Readonly<{
    cleanupPendingDeletedGroupHomes: () => Promise<unknown>;
  }> | null;
  connectedServiceMaterializedHomeCleanupScheduler?: Readonly<{
    cleanupPendingMaterializedHomes: () => Promise<unknown>;
  }> | null;
}>): ConnectedServiceChildExitBookkeeping {
  const restartRequestedOnRetirement = new WeakSet<TrackedSession>();

  const isRestartRequestedForTracked = (trackedSession: TrackedSession): boolean =>
    trackedSession.stopRequestedAtMs === undefined && (
      restartRequestedOnRetirement.has(trackedSession) ||
      params.connectedServicesRestartRequestedPids.has(trackedSession.pid)
    );

  const captureRestartRequestedForRetirement = (trackedSession: TrackedSession): boolean => {
    const requested = isRestartRequestedForTracked(trackedSession);
    if (requested) {
      restartRequestedOnRetirement.add(trackedSession);
    }
    return requested;
  };

  const triggerPendingHomeCleanupTicks = (): void => {
    void params.connectedServiceGroupHomeCleanupScheduler
      ?.cleanupPendingDeletedGroupHomes()
      .catch((error) => {
        logger.debug(
          '[DAEMON RUN] Connected-service group home cleanup tick failed (non-fatal)',
          error,
        );
      });
    void params.connectedServiceMaterializedHomeCleanupScheduler
      ?.cleanupPendingMaterializedHomes()
      .catch((error) => {
        logger.debug(
          '[DAEMON RUN] Connected-service materialized home cleanup tick failed (non-fatal)',
          error,
        );
      });
  };

  return {
    isRestartRequestedForTracked,
    captureRestartRequestedForRetirement,
    isExitUnexpectedOverride: (trackedSession) =>
      isRestartRequestedForTracked(trackedSession) ? true : null,
    onPidPromoted: ({ fromPid, toPid, trackedSession }) => {
      params.connectedServiceRuntimeRegistry.transferPid(fromPid, toPid);
      if (params.connectedServicesRestartRequestedPids.delete(fromPid)) {
        params.connectedServicesRestartRequestedPids.add(toPid);
      }
      restartRequestedOnRetirement.delete(trackedSession);
    },
    clearTrackedRestartIntent: (trackedSession) => {
      restartRequestedOnRetirement.delete(trackedSession);
    },
    onTrackedSessionRetired: async ({ pid, trackedSession, respawnScheduled }) => {
      const pidIsUnowned = !params.pidToTrackedSession.has(pid);
      const wasConnectedServicesRestartRequested =
        restartRequestedOnRetirement.has(trackedSession) ||
        (pidIsUnowned && params.connectedServicesRestartRequestedPids.has(pid));
      restartRequestedOnRetirement.delete(trackedSession);
      const restartWasRequested = trackedSession.stopRequestedAtMs === undefined
        && (wasConnectedServicesRestartRequested || respawnScheduled);

      if (pidIsUnowned) {
        params.connectedServiceRuntimeRegistry.unregisterPid(pid);
        params.connectedServicesRestartRequestedPids.delete(pid);
      }

      const sessionId = trackedSession.happySessionId;
      const stillLive = sessionId
        ? Array.from(params.pidToTrackedSession.values()).some(
          (child) => child.happySessionId === sessionId,
        )
        : false;

      try {
        if (sessionId) {
          if (!stillLive) {
            await params.connectedServiceTurnDeferralQueue.cancelSession(
              sessionId,
              restartWasRequested ? 'session_restarting' : 'session_terminated',
            );
          }
          if (!stillLive && !restartWasRequested) {
            params.connectedServiceRuntimeAuthSwitchAttempts.clearSession(sessionId);
            params.connectedServiceSessionAuthSwitchCore.clearSession(sessionId);
          }
        }
      } finally {
        triggerPendingHomeCleanupTicks();
      }

      return { stillLive, restartWasRequested };
    },
  };
}
