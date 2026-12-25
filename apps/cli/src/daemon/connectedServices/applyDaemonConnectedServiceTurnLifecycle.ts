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
 *   in-memory turn identity even if marker persistence fails or returns false, or when a runner
 *   omits exact server-committed `turnId` and supplies runner-local `activeTurnId` correlation.
 * - Terminal events are settled against the accepted turn identity once marker persistence
 *   settles (including on marker-write rejection/throw so an active turn cannot wedge deferral),
 *   while stale terminal events from another turn leave the active turn and deferred restarts intact.
 */
export async function applyDaemonConnectedServiceTurnLifecycle(input: Readonly<{
  trackedSessions: Iterable<TrackedSession>;
  turnDeferralQueue: Pick<ConnectedServiceSwitchDeferralQueue, 'inspectTerminalTurn' | 'recordTurnLifecycleEvent'>;
  sessionId: string;
  event: ConnectedServiceTurnLifecycleEvent;
  turnId?: string;
  activeTurnId?: string | null;
  hasRequestedAction?: boolean;
  updateSessionMarkerActiveTurn?: typeof updateSessionMarkerActiveTurn;
}>): Promise<ApplyDaemonConnectedServiceTurnLifecycleResult> {
  const isTurnStart = input.event === 'prompt_or_steer' || input.event === 'task_started';
  const matchingSessions = Array.from(input.trackedSessions).filter((session) => session.happySessionId === input.sessionId);
  const trackedActiveTurnId = matchingSessions.length === 1 ? matchingSessions[0]?.activeTurnId : undefined;
  // Pending admission carries a sample of the current turn, while a fallback
  // event carries the identity of the turn that emitted that event.
  const fallbackTurnId = !input.turnId && !input.hasRequestedAction ? input.activeTurnId : undefined;
  const lifecycleEvent = {
    sessionId: input.sessionId,
    event: input.event,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(fallbackTurnId ? { fallbackTurnId } : {}),
    ...(trackedActiveTurnId ? { trackedActiveTurnId } : {}),
  };
  const terminal = isTurnStart ? null : input.turnDeferralQueue.inspectTerminalTurn(lifecycleEvent);
  if (terminal && !terminal.accepted) {
    // An outdated marker must not accept a terminal event the live turn has rejected.
    return {
      trackedTurnResult: { status: 'ignored_turn_mismatch', activeTurnId: terminal.activeTurnId },
      deferralAccepted: false,
    };
  }
  if (isTurnStart) {
    input.turnDeferralQueue.recordTurnLifecycleEvent(lifecycleEvent);
  }

  let trackedTurnResult: TrackedSessionTurnLifecycleResult;
  let deferralAccepted = true;
  try {
    trackedTurnResult = await applyTrackedSessionTurnLifecycle({
      trackedSessions: matchingSessions,
      sessionId: input.sessionId,
      event: input.event,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(terminal?.activeTurnId ? { admittedTerminalTurnId: terminal.activeTurnId } : {}),
      ...(input.updateSessionMarkerActiveTurn
        ? { updateSessionMarkerActiveTurn: input.updateSessionMarkerActiveTurn }
        : {}),
    });
  } finally {
    if (!isTurnStart) {
      // Recheck against any start observed during persistence, even if the marker write threw.
      deferralAccepted = input.turnDeferralQueue.recordTurnLifecycleEvent(lifecycleEvent);
    }
  }

  return {
    trackedTurnResult,
    deferralAccepted,
  };
}
