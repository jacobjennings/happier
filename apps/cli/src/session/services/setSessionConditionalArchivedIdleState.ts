import type { Credentials } from '@/persistence';
import { resolveSessionIdOrPrefix } from '@/session/query/resolveSessionId';
import {
  conditionalArchiveIdleSession,
  type ConditionalArchiveIdlePreconditionReason,
} from '@/session/transport/http/sessionsHttp';

export type SetSessionConditionalArchivedIdleStateResult =
  | Readonly<{
    ok: true;
    sessionId: string;
    archivedAt: number;
    expectedSeq: number;
    pendingVersion: number;
    publisherGeneration: number;
    wasActive: false;
    alreadyArchived: boolean;
  }>
  | Readonly<{
    ok: false;
    code:
      | 'session_not_found'
      | 'session_id_ambiguous'
      | 'session_lookup_timeout'
      | 'conditional_archive_idle_unsupported'
      | 'session_archive_precondition_failed';
    reason?: ConditionalArchiveIdlePreconditionReason;
    candidates?: string[];
    currentSeq?: number;
    pendingCount?: number;
    pendingBlockedCount?: number;
    pendingVersion?: number;
  }>;

export async function setSessionConditionalArchivedIdleState(params: Readonly<{
  credentials: Credentials;
  idOrPrefix: string;
  expectedSeq: number;
  expectedPendingVersion: number;
  expectedPublisherGeneration: number;
}>): Promise<SetSessionConditionalArchivedIdleStateResult> {
  const resolved = await resolveSessionIdOrPrefix({
    credentials: params.credentials,
    idOrPrefix: params.idOrPrefix,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code === 'unsupported' ? 'conditional_archive_idle_unsupported' : resolved.code,
      ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
    };
  }

  const archiveResult = await conditionalArchiveIdleSession({
    token: params.credentials.token,
    sessionId: resolved.sessionId,
    expectedSeq: params.expectedSeq,
    expectedPendingVersion: params.expectedPendingVersion,
    expectedPublisherGeneration: params.expectedPublisherGeneration,
  });
  if (!archiveResult.ok) {
    if (archiveResult.code === 'session_archive_precondition_failed') {
      return {
        ok: false,
        code: archiveResult.code,
        ...(archiveResult.reason !== undefined ? { reason: archiveResult.reason } : {}),
        ...(archiveResult.currentSeq !== undefined ? { currentSeq: archiveResult.currentSeq } : {}),
        ...(archiveResult.pendingCount !== undefined ? { pendingCount: archiveResult.pendingCount } : {}),
        ...(archiveResult.pendingBlockedCount !== undefined
          ? { pendingBlockedCount: archiveResult.pendingBlockedCount }
          : {}),
        ...(archiveResult.pendingVersion !== undefined ? { pendingVersion: archiveResult.pendingVersion } : {}),
      };
    }
    return {
      ok: false,
      code: archiveResult.code,
    };
  }

  return {
    ok: true,
    sessionId: resolved.sessionId,
    archivedAt: archiveResult.archivedAt,
    expectedSeq: archiveResult.expectedSeq,
    pendingVersion: archiveResult.pendingVersion,
    publisherGeneration: archiveResult.publisherGeneration,
    wasActive: archiveResult.wasActive,
    alreadyArchived: archiveResult.alreadyArchived,
  };
}
