import type { TrackedSession } from '../types';
import {
  applyTrackedSessionTurnLifecycle,
  type TrackedSessionTurnLifecycleResult,
} from '../sessions/applyTrackedSessionTurnLifecycle';
import type { updateSessionMarkerActiveTurn } from '../sessionRegistry';
import type {
  ConnectedServiceSwitchDeferralQueue,
  ConnectedServiceTurnLifecycleEvent,
} from './sessionAuthSwitch/connectedServiceSwitchDeferralQueue';

export type ApplyDaemonConnectedServiceTurnLifecycleResult = Readonly<{
  trackedTurnResult: TrackedSessionTurnLifecycleResult;
  deferralAccepted: boolean;
}>;

/**
 * Canonical daemon boundary coordinating exact marker-backed turn custody with the in-memory
 * connected-service deferral queue:
 * - Turn starts are visible to restart gates before the awaited marker write and retain their
 *   in-memory turn identity even if marker persistence fails or returns false.
 * - Terminal events are settled against the accepted turn identity once marker persistence
 *   settles (including on marker-write rejection/throw so an active turn cannot wedge deferral),
 *   while stale terminal events from another turn leave the active turn and deferred restarts intact.
 */
export async function applyDaemonConnectedServiceTurnLifecycle(input: Readonly<{
  trackedSessions: Iterable<TrackedSession>;
  turnDeferralQueue: Pick<ConnectedServiceSwitchDeferralQueue, 'recordTurnLifecycleEvent'>;
  sessionId: string;
  event: ConnectedServiceTurnLifecycleEvent;
  turnId?: string;
  updateSessionMarkerActiveTurn?: typeof updateSessionMarkerActiveTurn;
}>): Promise<ApplyDaemonConnectedServiceTurnLifecycleResult> {
  const isTurnStart = input.event === 'prompt_or_steer' || input.event === 'task_started';
  if (isTurnStart) {
    input.turnDeferralQueue.recordTurnLifecycleEvent({
      sessionId: input.sessionId,
      event: input.event,
      ...(input.turnId ? { turnId: input.turnId } : {}),
    });
  }

  let trackedTurnResult: TrackedSessionTurnLifecycleResult;
  try {
    trackedTurnResult = await applyTrackedSessionTurnLifecycle({
      trackedSessions: input.trackedSessions,
      sessionId: input.sessionId,
      event: input.event,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.updateSessionMarkerActiveTurn
        ? { updateSessionMarkerActiveTurn: input.updateSessionMarkerActiveTurn }
        : {}),
    });
  } catch (error) {
    if (!isTurnStart) {
      input.turnDeferralQueue.recordTurnLifecycleEvent({
        sessionId: input.sessionId,
        event: input.event,
        ...(input.turnId ? { turnId: input.turnId } : {}),
      });
    }
    throw error;
  }

  if (isTurnStart) {
    return {
      trackedTurnResult,
      deferralAccepted: true,
    };
  }

  const deferralAccepted = input.turnDeferralQueue.recordTurnLifecycleEvent({
    sessionId: input.sessionId,
    event: input.event,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(trackedTurnResult.activeTurnId ? { trackedActiveTurnId: trackedTurnResult.activeTurnId } : {}),
  });
  return {
    trackedTurnResult,
    deferralAccepted,
  };
}
