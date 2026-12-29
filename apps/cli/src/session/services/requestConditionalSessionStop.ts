import type { Credentials } from '@/persistence';
import {
  isSessionStopConfirmed,
  type SessionStopOutcome,
  type StopSessionRequestSource,
} from '@happier-dev/protocol';
import { resolveSessionIdOrPrefix } from '@/session/query/resolveSessionId';
import { conditionalStopSession, fetchSessionByIdCompat } from '@/session/transport/http/sessionsHttp';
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

function readNonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

async function readFreshSessionPreconditionFields(params: Readonly<{
  token: string;
  sessionId: string;
}>): Promise<{
  currentSeq?: number;
  pendingCount?: number;
  pendingBlockedCount?: number;
  pendingVersion?: number;
  publisherGeneration?: number;
  archivedAt?: number;
  active?: boolean;
} | null> {
  const fresh = await fetchSessionByIdCompat({
    token: params.token,
    sessionId: params.sessionId,
  }).catch(() => null);
  if (!fresh) return null;
  const currentSeq = readNonNegativeSafeInt(fresh.seq);
  const pendingCount = readNonNegativeSafeInt(fresh.pendingCount);
  const pendingBlockedCount = readNonNegativeSafeInt((fresh as { pendingBlockedCount?: unknown }).pendingBlockedCount);
  const pendingVersion = readNonNegativeSafeInt(fresh.pendingVersion);
  const publisherGeneration = readNonNegativeSafeInt(fresh.publisherGeneration);
  const archivedAt = typeof fresh.archivedAt === 'number' && Number.isFinite(fresh.archivedAt) && fresh.archivedAt >= 0
    ? fresh.archivedAt
    : undefined;
  return {
    ...(currentSeq !== undefined ? { currentSeq } : {}),
    ...(pendingCount !== undefined ? { pendingCount } : {}),
    ...(pendingBlockedCount !== undefined ? { pendingBlockedCount } : {}),
    ...(pendingVersion !== undefined ? { pendingVersion } : {}),
    ...(publisherGeneration !== undefined ? { publisherGeneration } : {}),
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    active: fresh.active,
  };
}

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

  const admittedPublisherGeneration = fenceResult.publisherGeneration ?? params.expectedPublisherGeneration;

  // A session that was already inactive with publisherGeneration 0 has never had a
  // publisher binding; verify it did not acquire one concurrently instead of issuing
  // an unfenced stop against a newly spawned runtime.
  if (admittedPublisherGeneration === 0 && fenceResult.alreadyInactive && !fenceResult.wasActive) {
    const fresh = await readFreshSessionPreconditionFields({
      token: params.credentials.token,
      sessionId: resolved.sessionId,
    });
    if (!fresh) {
      return {
        ok: false,
        code: 'session_stop_unconfirmed',
        sessionId: resolved.sessionId,
        stopOutcome: {
          status: 'physical_stop_unconfirmed',
          reason: 'publisher_generation_unattested',
        },
      };
    }
    if (fresh.publisherGeneration !== 0 || fresh.active === true) {
      return {
        ok: false,
        code: 'session_stop_precondition_failed',
        reason: 'publisher_generation_changed',
        sessionId: resolved.sessionId,
        ...(fresh.currentSeq !== undefined ? { currentSeq: fresh.currentSeq } : {}),
        ...(fresh.pendingCount !== undefined ? { pendingCount: fresh.pendingCount } : {}),
        ...(fresh.pendingBlockedCount !== undefined ? { pendingBlockedCount: fresh.pendingBlockedCount } : {}),
        ...(fresh.pendingVersion !== undefined ? { pendingVersion: fresh.pendingVersion } : {}),
        ...(fresh.publisherGeneration !== undefined ? { publisherGeneration: fresh.publisherGeneration } : {}),
        ...(fresh.archivedAt !== undefined ? { archivedAt: fresh.archivedAt } : {}),
      };
    }
    return {
      ok: true,
      sessionId: resolved.sessionId,
      stopped: false,
      expectedSeq: params.expectedSeq,
      pendingVersion: fenceResult.pendingVersion,
      publisherGeneration: 0,
      wasActive: false,
      alreadyInactive: true,
      stopOutcome: {
        status: 'already_stopped',
        reason: 'no_runtime_session_inactive',
      },
    };
  }

  if (
    admittedPublisherGeneration === undefined
    || !Number.isSafeInteger(admittedPublisherGeneration)
    || admittedPublisherGeneration < 1
  ) {
    return {
      ok: false,
      code: 'session_stop_unconfirmed',
      sessionId: resolved.sessionId,
      stopOutcome: {
        status: 'physical_stop_unconfirmed',
        reason: 'publisher_generation_unattested',
      },
    };
  }

  const stopResult = await requestSessionStop({
    credentials: params.credentials,
    idOrPrefix: resolved.sessionId,
    expectedPublisherGeneration: admittedPublisherGeneration,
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
    if (
      stopOutcome?.status === 'physical_stop_unconfirmed'
      && stopOutcome.reason === 'publisher_generation_mismatch'
    ) {
      const fresh = await readFreshSessionPreconditionFields({
        token: params.credentials.token,
        sessionId: resolved.sessionId,
      });
      return {
        ok: false,
        code: 'session_stop_precondition_failed',
        reason: 'publisher_generation_changed',
        sessionId: resolved.sessionId,
        stopOutcome,
        ...(fresh?.currentSeq !== undefined ? { currentSeq: fresh.currentSeq } : {}),
        ...(fresh?.pendingCount !== undefined ? { pendingCount: fresh.pendingCount } : {}),
        ...(fresh?.pendingBlockedCount !== undefined ? { pendingBlockedCount: fresh.pendingBlockedCount } : {}),
        ...(fresh?.pendingVersion !== undefined ? { pendingVersion: fresh.pendingVersion } : {}),
        ...(fresh?.publisherGeneration !== undefined ? { publisherGeneration: fresh.publisherGeneration } : {}),
        ...(fresh?.archivedAt !== undefined ? { archivedAt: fresh.archivedAt } : {}),
      };
    }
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
    publisherGeneration: admittedPublisherGeneration,
    wasActive: fenceResult.wasActive,
    alreadyInactive: fenceResult.alreadyInactive,
    ...(stopOutcome ? { stopOutcome } : {}),
  };
}
