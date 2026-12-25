import type { SessionContinuationRecoveryIdentityV1 } from '@happier-dev/protocol';

import type { updateSessionMarkerActiveTurn } from '../sessionRegistry';
import type { TrackedSession } from '../types';
import type { ConnectedServiceAuthGroupPositiveEvidence } from './accountGroups/memberRuntimeState';
import {
  applyDaemonConnectedServiceTurnLifecycle,
  type ApplyDaemonConnectedServiceTurnLifecycleResult,
} from './applyDaemonConnectedServiceTurnLifecycle';
import { listProviderActivityRecoveryIdentitiesFromRuntimeBindings } from './continuation/continuationRecoveryIdentity';
import { isProviderActivityTurnLifecycleEvent } from './recovery/providerActivityProofRecorder';
import type { RuntimeAuthFailureReportOutboxSupersessionEvent } from './runtimeAuth/reportOutbox/runtimeAuthFailureReportOutboxSupersession';
import type { RuntimeAuthRecoveryIntent } from './runtimeAuth/RuntimeAuthRecoveryScheduler';
import type { ConnectedServiceRuntimeBindingIdentity } from './runtimeRegistry/target';
import type {
  ConnectedServiceSwitchDeferralQueue,
  ConnectedServiceTurnLifecycleEvent,
} from './sessionAuthSwitch/connectedServiceSwitchDeferralQueue';

export type DaemonConnectedServiceTurnLifecycleRecoveryTemporaryThrottleIntent = Readonly<{
  issueFingerprint: string;
  armedAtMs: number;
  capacityFailureCount?: number;
}>;

/**
 * Canonical daemon turn-lifecycle recovery owner.
 *
 * Preserves queue-first restart admission from `applyDaemonConnectedServiceTurnLifecycle`
 * (the in-memory deferral queue settles synchronously before marker persistence), while
 * binding downstream recovery proof, positive member-state evidence, temporary-throttle
 * clearing, and report-outbox supersession to the event's original turn, attempt, bindings,
 * and observation time so a delayed marker write cannot corrupt a newer turn or failure.
 */
export async function applyDaemonConnectedServiceTurnLifecycleRecovery(input: Readonly<{
  trackedSessions: Iterable<TrackedSession>;
  turnDeferralQueue: Pick<
    ConnectedServiceSwitchDeferralQueue,
    'inspectTerminalTurn' | 'recordTurnLifecycleEvent' | 'getTurnLifecycleSequence'
  >;
  sessionId: string;
  event: ConnectedServiceTurnLifecycleEvent;
  terminalStatus?: 'completed' | 'failed';
  turnId?: string;
  activeTurnId?: string | null;
  hasRequestedAction?: boolean;
  observedAtMs?: number;
  updateSessionMarkerActiveTurn?: typeof updateSessionMarkerActiveTurn;
  readRuntimeBindings: (sessionId: string) => ReadonlyArray<ConnectedServiceRuntimeBindingIdentity>;
  readRuntimeAuthRecoveryIntents: (sessionId: string) => ReadonlyArray<RuntimeAuthRecoveryIntent>;
  readTemporaryThrottleIntent?: (sessionId: string) => DaemonConnectedServiceTurnLifecycleRecoveryTemporaryThrottleIntent | null;
  recordTemporaryThrottleTurnLifecycle?: (input: Readonly<{
    sessionId: string;
    event: ConnectedServiceTurnLifecycleEvent;
    terminalStatus?: 'completed' | 'failed';
    observedAtMs: number;
    expectedIssueFingerprint?: string;
    expectedArmedAtMs?: number;
  }>) => Promise<void>;
  recordProviderActivityProof: (input: Readonly<{
    sessionId: string;
    recoveryIdentities: readonly SessionContinuationRecoveryIdentityV1[];
    observedAtMs: number;
  }>) => Promise<void>;
  clearMemberRuntimeStateWithPositiveEvidence?: (input: Readonly<{
    activeBindings: ReadonlyArray<ConnectedServiceRuntimeBindingIdentity>;
    evidence: ConnectedServiceAuthGroupPositiveEvidence;
  }>) => Promise<void>;
  clearRecoveryAfterSupersession: (input: Readonly<{
    sessionId: string;
    event: Extract<RuntimeAuthFailureReportOutboxSupersessionEvent, { kind: 'turn_lifecycle' }>;
  }>) => Promise<void>;
}>): Promise<ApplyDaemonConnectedServiceTurnLifecycleResult> {
  const observedAtMs = typeof input.observedAtMs === 'number' && Number.isFinite(input.observedAtMs)
    ? Math.max(0, Math.trunc(input.observedAtMs))
    : Date.now();
  const isProviderActivity = isProviderActivityTurnLifecycleEvent(input.event, input.terminalStatus);
  // Capture the turn's own bindings, eligible recovery attempts, and throttle state BEFORE
  // awaiting marker persistence so later turns or failures during a held marker write are never
  // folded into this older event's proof or cleanup.
  const capturedRuntimeBindings = isProviderActivity
    ? input.readRuntimeBindings(input.sessionId).map((binding) => ({ ...binding }))
    : [];
  const capturedRecoveryIdentities = isProviderActivity
    ? listProviderActivityRecoveryIdentitiesFromRuntimeBindings(
        capturedRuntimeBindings,
        input.readRuntimeAuthRecoveryIntents(input.sessionId),
      )
    : [];
  const capturedTemporaryThrottle = isProviderActivity && input.terminalStatus === 'completed'
    ? (() => {
        const current = input.readTemporaryThrottleIntent?.(input.sessionId) ?? null;
        return current && current.capacityFailureCount
          ? { issueFingerprint: current.issueFingerprint, armedAtMs: current.armedAtMs }
          : null;
      })()
    : null;

  // `applyDaemonConnectedServiceTurnLifecycle` updates the deferral queue synchronously before
  // awaiting marker persistence, so reading the sequence immediately captures this event's turn.
  const lifecyclePromise = applyDaemonConnectedServiceTurnLifecycle({
    trackedSessions: input.trackedSessions,
    turnDeferralQueue: input.turnDeferralQueue,
    sessionId: input.sessionId,
    event: input.event,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.activeTurnId !== undefined ? { activeTurnId: input.activeTurnId } : {}),
    ...(input.hasRequestedAction ? { hasRequestedAction: true } : {}),
    ...(input.updateSessionMarkerActiveTurn
      ? { updateSessionMarkerActiveTurn: input.updateSessionMarkerActiveTurn }
      : {}),
  });
  const acceptedLifecycleSequence = input.turnDeferralQueue.getTurnLifecycleSequence(input.sessionId);

  const result = await lifecyclePromise;
  if (!result.deferralAccepted) {
    return result;
  }
  const isCurrentLifecycle = () =>
    input.turnDeferralQueue.getTurnLifecycleSequence(input.sessionId) === acceptedLifecycleSequence;
  if (!isCurrentLifecycle()) {
    return result;
  }

  if (result.trackedTurnResult.status === 'recorded' && capturedTemporaryThrottle) {
    await input.recordTemporaryThrottleTurnLifecycle?.({
      sessionId: input.sessionId,
      event: input.event,
      ...(input.terminalStatus ? { terminalStatus: input.terminalStatus } : {}),
      observedAtMs,
      expectedIssueFingerprint: capturedTemporaryThrottle.issueFingerprint,
      expectedArmedAtMs: capturedTemporaryThrottle.armedAtMs,
    });
  }

  if (isProviderActivity) {
    await input.recordProviderActivityProof({
      sessionId: input.sessionId,
      recoveryIdentities: capturedRecoveryIdentities,
      observedAtMs,
    });
    if (capturedRuntimeBindings.length > 0) {
      await input.clearMemberRuntimeStateWithPositiveEvidence?.({
        activeBindings: capturedRuntimeBindings,
        evidence: { kind: 'successful_turn', observedAtMs },
      });
    }
  }

  await input.clearRecoveryAfterSupersession({
    sessionId: input.sessionId,
    event: {
      kind: 'turn_lifecycle',
      event: input.event,
      ...(input.terminalStatus ? { terminalStatus: input.terminalStatus } : {}),
      observedAtMs,
      shouldRemove: isCurrentLifecycle,
    },
  });

  return result;
}
