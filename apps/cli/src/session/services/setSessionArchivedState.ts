import { isSessionStopConfirmed } from '@happier-dev/protocol';

import type { Credentials } from '@/persistence';
import { resolveSessionIdOrPrefix } from '@/session/query/resolveSessionId';
import { conditionalArchiveSession } from '@/session/transport/http/sessionsHttp';

import { archiveSessionOnceInactive } from './archiveSessionOnceInactive';
import { type LocalFileFence, verifyLocalFileFence } from './localFileFence';
import { requestSessionStop } from './requestSessionStop';
import { isSessionActiveArchiveError, setSessionArchivedStateById } from './sessionArchivedStateById';

export { setSessionArchivedStateById } from './sessionArchivedStateById';

export async function archiveSessionByIdBestEffort(params: Readonly<{ token: string; sessionId: string }>): Promise<void> {
  try {
    await setSessionArchivedStateById({
      token: params.token,
      sessionId: params.sessionId,
      archived: true,
    });
  } catch {
    // Best-effort only.
  }
}

export async function setSessionArchivedState(params: Readonly<{
  credentials: Credentials;
  idOrPrefix: string;
  archived: boolean;
}>): Promise<
  | Readonly<{ ok: true; sessionId: string; archivedAt: number | null }>
  | Readonly<{ ok: false; code: 'session_not_found' | 'session_id_ambiguous' | 'session_lookup_timeout' | 'unsupported'; candidates?: string[] }>
> {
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

  let result;
  try {
    result = await setSessionArchivedStateById({
      token: params.credentials.token,
      sessionId: resolved.sessionId,
      archived: params.archived,
    });
  } catch (error) {
    if (!params.archived || !isSessionActiveArchiveError(error)) {
      throw error;
    }

    const stopResult = await requestSessionStop({
      credentials: params.credentials,
      idOrPrefix: resolved.sessionId,
    });
    if (!stopResult.ok) {
      return {
        ok: false,
        code: stopResult.code,
        ...(stopResult.candidates ? { candidates: stopResult.candidates } : {}),
      };
    }

    result = await archiveSessionOnceInactive({
      token: params.credentials.token,
      sessionId: resolved.sessionId,
    });
  }

  return {
    ok: true,
    sessionId: resolved.sessionId,
    archivedAt: result.archivedAt,
  };
}

export type SetSessionConditionalArchivedStateResult =
  | Readonly<{
    ok: true;
    sessionId: string;
    archivedAt: number;
    expectedSeq: number;
    wasActive: boolean;
    alreadyArchived: boolean;
    localFenceVerified?: true;
    localFenceDigest?: string;
  }>
  | Readonly<{
    ok: false;
    code:
      | 'session_not_found'
      | 'session_id_ambiguous'
      | 'session_lookup_timeout'
      | 'unsupported'
      | 'conditional_archive_unsupported'
      | 'session_archive_precondition_failed'
      | 'local_fence_unverifiable'
      | 'session_active'
      | 'session_stop_unconfirmed';
    candidates?: string[];
    currentSeq?: number;
    sessionId?: string;
    archivedAt?: number;
    reason?: 'local_activity_changed';
    detail?: string;
  }>;

export async function setSessionConditionalArchivedState(params: Readonly<{
  credentials: Credentials;
  idOrPrefix: string;
  expectedSeq: number;
  localFileFence?: LocalFileFence;
}>): Promise<SetSessionConditionalArchivedStateResult> {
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

  if (params.localFileFence) {
    const localFenceCheck = verifyLocalFileFence(params.localFileFence);
    if (localFenceCheck.status === 'changed') {
      return {
        ok: false,
        code: 'session_archive_precondition_failed',
        reason: 'local_activity_changed',
        detail: localFenceCheck.detail,
      };
    }
    if (localFenceCheck.status === 'unverifiable') {
      return {
        ok: false,
        code: 'local_fence_unverifiable',
        detail: localFenceCheck.detail,
      };
    }
  }

  // Fence and retire on the server BEFORE stopping any live runner process.
  // If a worker event landed after the caller's last read, the server rejects
  // with session_archive_precondition_failed and the live worker is never touched.
  const archiveResult = await conditionalArchiveSession({
    token: params.credentials.token,
    sessionId: resolved.sessionId,
    expectedSeq: params.expectedSeq,
    allowActive: true,
  });
  if (!archiveResult.ok) {
    return {
      ok: false,
      code: archiveResult.code,
      ...(archiveResult.code === 'session_archive_precondition_failed' && archiveResult.currentSeq !== undefined
        ? { currentSeq: archiveResult.currentSeq }
        : {}),
    };
  }

  if (archiveResult.wasActive || archiveResult.alreadyArchived) {
    const stopResult = await requestSessionStop({
      credentials: params.credentials,
      idOrPrefix: resolved.sessionId,
    });
    if (!stopResult.ok) {
      return {
        ok: false,
        code: stopResult.code,
        ...(stopResult.candidates ? { candidates: stopResult.candidates } : {}),
      };
    }
    const stopConfirmed = isSessionStopConfirmed(stopResult)
      || stopResult.stopOutcome?.status === 'stopped_cleanup_incomplete';
    if (!stopConfirmed) {
      return {
        ok: false,
        code: 'session_stop_unconfirmed',
        sessionId: resolved.sessionId,
        archivedAt: archiveResult.archivedAt,
      };
    }
  }

  return {
    ok: true,
    sessionId: resolved.sessionId,
    archivedAt: archiveResult.archivedAt,
    expectedSeq: params.expectedSeq,
    wasActive: archiveResult.wasActive,
    alreadyArchived: archiveResult.alreadyArchived,
    ...(params.localFileFence
      ? {
          localFenceVerified: true as const,
          localFenceDigest: params.localFileFence.digest,
        }
      : {}),
  };
}
