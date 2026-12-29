import type { Credentials } from '@/persistence';
import {
  isSessionStopConfirmed,
  type SessionStopOutcome,
  type StopSessionRequestSource,
} from '@happier-dev/protocol';
import { resolveSessionIdOrPrefix } from '@/session/query/resolveSessionId';
import { conditionalStopSession } from '@/session/transport/http/sessionsHttp';
import { requestSessionStop } from '@/session/services/requestSessionStop';

export type RequestConditionalSessionStopResult =
  | Readonly<{
    ok: true;
    sessionId: string;
    stopped: boolean;
    expectedSeq: number;
    pendingVersion: number;
    publisherGeneration?: number;
    wasActive: boolean;
    alreadyInactive: boolean;
    stopOutcome?: SessionStopOutcome;
  }>
  | Readonly<{
    ok: false;
    code:
      | 'session_not_found'
      | 'session_id_ambiguous'
      | 'session_lookup_timeout'
      | 'unsupported'
      | 'session_stop_precondition_failed'
      | 'conditional_stop_unsupported'
      | 'session_stop_unconfirmed';
    reason?: 'seq_changed' | 'pending_input_changed' | 'publisher_generation_changed' | 'archived';
    candidates?: string[];
    currentSeq?: number;
    pendingCount?: number;
    pendingBlockedCount?: number;
    pendingVersion?: number;
    publisherGeneration?: number;
    archivedAt?: number;
    sessionId?: string;
    stopOutcome?: SessionStopOutcome;
  }>;

export async function requestConditionalSessionStop(params: Readonly<{
  credentials: Credentials;
  idOrPrefix: string;
  expectedSeq: number;
  expectedPendingVersion?: number;
  expectedPublisherGeneration?: number;
  source?: StopSessionRequestSource;
}>): Promise<RequestConditionalSessionStopResult> {
  const resolved = await resolveSessionIdOrPrefix({
    credentials: params.credentials,
    idOrPrefix: params.idOrPrefix,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code,
      ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
    };
  }

  // Fence and deactivate on the relay BEFORE signaling any live runner process.
  // If new input, turn activity, or a newer publisher generation landed after the
  // caller's snapshot, the relay rejects with session_stop_precondition_failed and
  // the live runtime is untouched.
  const fenceResult = await conditionalStopSession({
    token: params.credentials.token,
    sessionId: resolved.sessionId,
    expectedSeq: params.expectedSeq,
    ...(params.expectedPendingVersion !== undefined
      ? { expectedPendingVersion: params.expectedPendingVersion }
      : {}),
    ...(params.expectedPublisherGeneration !== undefined
      ? { expectedPublisherGeneration: params.expectedPublisherGeneration }
      : {}),
  });
  if (!fenceResult.ok) {
    if (fenceResult.code === 'session_stop_precondition_failed') {
      return {
        ok: false,
        code: fenceResult.code,
        ...(fenceResult.reason !== undefined ? { reason: fenceResult.reason } : {}),
        ...(fenceResult.currentSeq !== undefined ? { currentSeq: fenceResult.currentSeq } : {}),
        ...(fenceResult.pendingCount !== undefined ? { pendingCount: fenceResult.pendingCount } : {}),
        ...(fenceResult.pendingBlockedCount !== undefined ? { pendingBlockedCount: fenceResult.pendingBlockedCount } : {}),
        ...(fenceResult.pendingVersion !== undefined ? { pendingVersion: fenceResult.pendingVersion } : {}),
        ...(fenceResult.publisherGeneration !== undefined ? { publisherGeneration: fenceResult.publisherGeneration } : {}),
        ...(fenceResult.archivedAt !== undefined ? { archivedAt: fenceResult.archivedAt } : {}),
      };
    }
    return {
      ok: false,
      code: fenceResult.code,
    };
  }

  const stopResult = await requestSessionStop({
    credentials: params.credentials,
    idOrPrefix: resolved.sessionId,
    ...(params.source ? { source: params.source } : {}),
  });
  if (!stopResult.ok) {
    return {
      ok: false,
      code: stopResult.code,
      ...(stopResult.candidates ? { candidates: stopResult.candidates } : {}),
    };
  }

  const stopOutcome: SessionStopOutcome | undefined = stopResult.stopped
    ? undefined
    : stopResult.stopOutcome;
  const stopConfirmed = isSessionStopConfirmed(stopResult)
    || stopOutcome?.status === 'stopped_cleanup_incomplete';
  if (!stopConfirmed) {
    return {
      ok: false,
      code: 'session_stop_unconfirmed',
      sessionId: resolved.sessionId,
      ...(stopOutcome ? { stopOutcome } : {}),
    };
  }

  return {
    ok: true,
    sessionId: resolved.sessionId,
    stopped: stopResult.stopped,
    expectedSeq: params.expectedSeq,
    pendingVersion: fenceResult.pendingVersion,
    ...(fenceResult.publisherGeneration !== undefined ? { publisherGeneration: fenceResult.publisherGeneration } : {}),
    wasActive: fenceResult.wasActive,
    alreadyInactive: fenceResult.alreadyInactive,
    ...(stopOutcome ? { stopOutcome } : {}),
  };
}
