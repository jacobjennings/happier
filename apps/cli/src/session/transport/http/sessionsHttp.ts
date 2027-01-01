import axios, { type AxiosResponse } from 'axios';
import {
  projectSessionMetadataForWire,
  SESSION_CONDITIONAL_ARCHIVE_PROTOCOL_VERSION,
  SESSION_CONDITIONAL_ARCHIVE_IDLE_PROTOCOL_VERSION,
  SESSION_CONDITIONAL_STOP_PROTOCOL_HEADER,
  SESSION_CONDITIONAL_STOP_PROTOCOL_VERSION,
  withConnectedServiceReaderSupport,
  type SessionStoredMessageContent,
  type SessionMessageRole,
  type SessionMessageAttentionImpact,
  type V2SessionByIdResponse,
  type V2SessionListResponse,
  V2SessionByIdResponseSchema,
  V2SessionListResponseSchema,
  V2SessionMessageResponseSchema,
  SessionTurnsProjectionV1Schema,
  type SessionTurnsProjectionV1,
} from '@happier-dev/protocol';

import type { Credentials } from '@/persistence';
import { resolveSessionEncryptionContext } from '@/api/client/encryptionKey';
import { resolveSessionStoredContentEncryptionMode } from '@/session/transport/encryption/sessionEncryptionContext';
import { createHttpStatusError, isAuthenticationStatus } from '@/api/client/httpStatusError';
import { encodeBase64, encrypt } from '@/api/encryption';
import { resolveSessionCreateEncryptionMode } from '@/api/session/resolveSessionCreateEncryptionMode';
import { assertSessionEncryptionModeAllowedByEffectiveClientRequirement } from '@/settings/accountSettings/resolveEffectiveClientEncryptionRequirement';
import { configuration } from '@/configuration';
import { resolveServerHttpBaseUrl } from './serverHttpBaseUrl';
import {
  buildSessionDetailRequestPurpose,
  type SessionSnapshotRefreshReasonInput,
} from '@/api/session/sessionSnapshotRefreshReason';
import { throwIfCliClientUpgradeRequired } from '@/api/clientCompatibility/cliClientCompatibility';
import { observeServerFeaturesSnapshot } from '@/features/serverFeaturesClient';

export type RawSessionRecord = V2SessionByIdResponse['session'];
export type RawSessionListRow = V2SessionListResponse['sessions'][number];

export async function fetchSessionTurnsProjection(params: Readonly<{
  token: string;
  sessionId: string;
}>): Promise<SessionTurnsProjectionV1 | null> {
  const path = `/v1/sessions/${encodeSessionIdPathSegment(params.sessionId)}/turns`;
  const response = await axios.get(withConnectedServiceReaderSupport(`${resolveServerHttpBaseUrl()}${path}`), {
    headers: {
      Authorization: `Bearer ${params.token}`,
      'Content-Type': 'application/json',
    },
    timeout: configuration.sessionControlHttpTimeoutMs,
    validateStatus: () => true,
  });
  if (response.status === 404) return null;
  if (isAuthenticationStatus(response.status)) throwAuthenticationStatusError(response.status);
  if (response.status < 200 || response.status >= 300) {
    throwUnexpectedHttpStatusError(response.status, `Unexpected status from ${path}: ${response.status}`);
  }
  const parsed = SessionTurnsProjectionV1Schema.safeParse(response.data);
  return parsed.success && parsed.data.sessionId === params.sessionId ? parsed.data : null;
}

function parseOrThrow<T>(schema: { safeParse: (value: unknown) => { success: boolean; data?: T } }, payload: unknown, message: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success || !parsed.data) {
    throw new Error(message);
  }
  return parsed.data;
}

function encodeSessionIdPathSegment(sessionId: string): string {
  return encodeURIComponent(String(sessionId ?? ''));
}

function throwAuthenticationStatusError(status: number, message = `Unauthorized (${status})`): never {
  throw createHttpStatusError(status, message, 'not_authenticated');
}

function throwUnexpectedHttpStatusError(status: number, message: string): never {
  throw createHttpStatusError(status, message);
}

function enforceSessionCompatibilityResponse(response: Readonly<{ status: number; data?: unknown }>): void {
  throwIfCliClientUpgradeRequired(response.status, response.data);
}

type SessionByIdHttpResponse = AxiosResponse<unknown>;

const sessionByIdInFlightRequests = new Map<string, Promise<SessionByIdHttpResponse>>();

function buildSessionByIdInFlightKey(params: Readonly<{
  serverUrl: string;
  token: string;
  encodedSessionId: string;
}>): string {
  return [params.serverUrl, params.token, params.encodedSessionId].join('\u0000');
}

async function getSessionByIdResponse(params: Readonly<{
  token: string;
  sessionId: string;
  reason?: SessionSnapshotRefreshReasonInput;
  signal?: AbortSignal;
}>): Promise<SessionByIdHttpResponse> {
  const serverUrl = resolveServerHttpBaseUrl();
  const encodedSessionId = encodeSessionIdPathSegment(params.sessionId);
  const requestPurpose = buildSessionDetailRequestPurpose(params.reason ?? 'legacy-compat-proof');
  const request = () => axios.get(withConnectedServiceReaderSupport(`${serverUrl}/v2/sessions/${encodedSessionId}`), {
    headers: {
      Authorization: `Bearer ${params.token}`,
      'Content-Type': 'application/json',
      'X-Happier-Request-Purpose': requestPurpose,
    },
    timeout: configuration.sessionControlHttpTimeoutMs,
    validateStatus: () => true,
    ...(params.signal ? { signal: params.signal } : {}),
  });

  // A caller-owned signal cannot safely share an in-flight request with callers
  // that have a different cancellation lifecycle.
  if (params.signal) return await request();

  const key = buildSessionByIdInFlightKey({
    serverUrl,
    token: params.token,
    encodedSessionId,
  });
  const existing = sessionByIdInFlightRequests.get(key);
  if (existing) return await existing;

  const promise = request();
  sessionByIdInFlightRequests.set(key, promise);
  try {
    return await promise;
  } finally {
    if (sessionByIdInFlightRequests.get(key) === promise) {
      sessionByIdInFlightRequests.delete(key);
    }
  }
}

function parseSessionByIdResponse(payload: unknown, expectedSessionId: string): RawSessionRecord {
  const session = parseOrThrow<V2SessionByIdResponse>(V2SessionByIdResponseSchema, payload, 'Unexpected /v2/sessions response shape').session;
  if (session.id !== expectedSessionId) throw new Error('Unexpected /v2/sessions response shape');
  return session;
}

export async function fetchSessionById(params: Readonly<{ token: string; sessionId: string; reason?: SessionSnapshotRefreshReasonInput; signal?: AbortSignal }>): Promise<RawSessionRecord | null> {
  const response = await getSessionByIdResponse(params);
  enforceSessionCompatibilityResponse(response);

  if (response.status === 404) return null;
  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status !== 200) {
    throwUnexpectedHttpStatusError(response.status, `Unexpected status from /v2/sessions/${params.sessionId}: ${response.status}`);
  }

  return parseSessionByIdResponse(response.data, params.sessionId);
}

function looksLikeMissingV2SessionRoute404(data: unknown, sessionId: string): boolean {
  if (!data || typeof data !== 'object') return false;
  const anyData = data as any;
  const error = typeof anyData.error === 'string' ? anyData.error : '';
  const path = typeof anyData.path === 'string' ? anyData.path : '';
  const message = typeof anyData.message === 'string' ? anyData.message : '';
  if (error !== 'Not found') return false;
  const rawNeedle = `/v2/sessions/${sessionId}`;
  const encodedNeedle = `/v2/sessions/${encodeSessionIdPathSegment(sessionId)}`;
  return (
    (path && (path.includes(rawNeedle) || path.includes(encodedNeedle)))
    || (message && (message.includes(rawNeedle) || message.includes(encodedNeedle)))
  );
}

export async function fetchSessionByIdCompat(params: Readonly<{ token: string; sessionId: string; reason?: SessionSnapshotRefreshReasonInput }>): Promise<RawSessionRecord | null> {
  const response = await getSessionByIdResponse(params);
  enforceSessionCompatibilityResponse(response);

  if (response.status === 404) {
    if (!looksLikeMissingV2SessionRoute404(response.data, params.sessionId)) return null;

    let cursor: string | undefined = undefined;
    const seenCursors = new Set<string>();
    while (true) {
      const res = await fetchSessionsPage({ token: params.token, cursor, limit: 200 });
      const match = res.sessions.find((row) => (row as any) && String((row as any).id ?? '') === params.sessionId);
      if (match) return match as unknown as RawSessionRecord;
      if (!res.hasNext || !res.nextCursor) return null;
      if (seenCursors.has(res.nextCursor)) return null;
      seenCursors.add(res.nextCursor);
      cursor = res.nextCursor;
    }
  }
  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status !== 200) {
    throwUnexpectedHttpStatusError(response.status, `Unexpected status from /v2/sessions/${params.sessionId}: ${response.status}`);
  }

  return parseSessionByIdResponse(response.data, params.sessionId);
}

export async function patchSessionMetadata(params: Readonly<{
  token: string;
  sessionId: string;
  ciphertext: string;
  expectedVersion: number;
}>): Promise<
  | Readonly<{ success: true; version: number }>
  | Readonly<{ success: false; error: 'version-mismatch'; current: { version: number; value: string | null } }>
> {
  const serverUrl = resolveServerHttpBaseUrl();
  const encodedSessionId = encodeSessionIdPathSegment(params.sessionId);
  const response = await axios.patch(`${serverUrl}/v2/sessions/${encodedSessionId}`, {
    metadata: {
      ciphertext: params.ciphertext,
      expectedVersion: params.expectedVersion,
    },
  }, {
    headers: {
      Authorization: `Bearer ${params.token}`,
      'Content-Type': 'application/json',
    },
    timeout: configuration.sessionControlHttpTimeoutMs,
    validateStatus: () => true,
  });

  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status === 404) {
    const error = new Error('Session not found');
    (error as { code?: string }).code = 'session_not_found';
    throw error;
  }
  if (response.status !== 200) {
    throwUnexpectedHttpStatusError(response.status, `Unexpected status from /v2/sessions/${params.sessionId}: ${response.status}`);
  }

  const data = response.data;
  if (data && typeof data === 'object') {
    const body = data as {
      success?: unknown;
      error?: unknown;
      metadata?: { version?: unknown; value?: unknown };
    };
    if (body.success === true && typeof body.metadata?.version === 'number' && Number.isFinite(body.metadata.version)) {
      return { success: true, version: body.metadata.version };
    }
    if (
      body.success === false
      && body.error === 'version-mismatch'
      && typeof body.metadata?.version === 'number'
      && Number.isFinite(body.metadata.version)
      && (typeof body.metadata.value === 'string' || body.metadata.value === null)
    ) {
      return {
        success: false,
        error: 'version-mismatch',
        current: {
          version: body.metadata.version,
          value: body.metadata.value,
        },
      };
    }
  }

  throw new Error(`Unexpected /v2/sessions/${params.sessionId} patch response shape`);
}

export async function fetchSessionsPage(params: Readonly<{
  token: string;
  cursor?: string;
  limit?: number;
  activeOnly?: boolean;
  archivedOnly?: boolean;
  signal?: AbortSignal;
}>): Promise<{
  sessions: RawSessionListRow[];
  nextCursor: string | null;
  hasNext: boolean;
}> {
  const serverUrl = resolveServerHttpBaseUrl();
  const limit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? params.limit : undefined;

  if (params.activeOnly && params.archivedOnly) {
    throw new Error('Cannot combine activeOnly and archivedOnly');
  }

  const path = params.activeOnly ? '/v2/sessions/active' : params.archivedOnly ? '/v2/sessions/archived' : '/v2/sessions';
  const response = await axios.get(withConnectedServiceReaderSupport(`${serverUrl}${path}`), {
    headers: {
      Authorization: `Bearer ${params.token}`,
      'Content-Type': 'application/json',
    },
    params: params.activeOnly
      ? { ...(limit ? { limit } : {}) }
      : { ...(params.cursor ? { cursor: params.cursor } : {}), ...(limit ? { limit } : {}) },
    timeout: configuration.sessionControlHttpTimeoutMs,
    validateStatus: () => true,
    ...(params.signal ? { signal: params.signal } : {}),
  });

  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status !== 200) {
    throwUnexpectedHttpStatusError(response.status, `Unexpected status from ${path}: ${response.status}`);
  }

  const parsed = parseOrThrow<V2SessionListResponse>(
    V2SessionListResponseSchema,
    response.data,
    `Unexpected ${path} response shape`,
  );

  if (!Array.isArray(parsed.sessions)) {
    throw new Error(`Unexpected ${path} response shape`);
  }

  return {
    sessions: parsed.sessions,
    nextCursor: typeof parsed.nextCursor === 'string' ? parsed.nextCursor : null,
    hasNext: Boolean(parsed.hasNext),
  };
}

export async function commitSessionEncryptedMessage(params: Readonly<{
  token: string;
  sessionId: string;
  ciphertext: string;
  localId: string;
}>): Promise<{ didWrite: boolean; messageId: string; seq: number; createdAt: number }> {
  return await commitSessionStoredMessage({
    token: params.token,
    sessionId: params.sessionId,
    content: { t: 'encrypted', c: params.ciphertext },
    localId: params.localId,
  });
}

export async function commitSessionStoredMessage(params: Readonly<{
  token: string;
  sessionId: string;
  content: SessionStoredMessageContent;
  localId: string;
  messageRole?: SessionMessageRole;
  attentionImpact?: SessionMessageAttentionImpact;
}>): Promise<{ didWrite: boolean; messageId: string; seq: number; createdAt: number }> {
  const serverUrl = resolveServerHttpBaseUrl();
  const encodedSessionId = encodeSessionIdPathSegment(params.sessionId);
  const response = await axios.post(`${serverUrl}/v2/sessions/${encodedSessionId}/messages`, {
    content: params.content,
    localId: params.localId,
    ...(params.messageRole ? { messageRole: params.messageRole } : {}),
    ...(params.attentionImpact ? { attentionImpact: params.attentionImpact } : {}),
  }, {
    headers: {
      Authorization: `Bearer ${params.token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': params.localId,
    },
    timeout: 20_000,
    validateStatus: () => true,
  });

  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status === 404) {
    const err = new Error('Session not found');
    (err as any).code = 'session_not_found';
    throw err;
  }
  if (response.status !== 200) {
    throw new Error(`Unexpected status from /v2/sessions/${params.sessionId}/messages: ${response.status}`);
  }

  const parsed = parseOrThrow(
    V2SessionMessageResponseSchema,
    response.data,
    `Unexpected /v2/sessions/${params.sessionId}/messages response shape`,
  );

  return {
    didWrite: parsed.didWrite,
    messageId: String(parsed.message?.id ?? ''),
    seq: Number(parsed.message?.seq ?? 0),
    createdAt: Number(parsed.message?.createdAt ?? 0),
  };
}

export async function getOrCreateSessionByTag(params: Readonly<{
  credentials: Credentials;
  tag: string;
  metadata: Record<string, unknown>;
  agentState: Record<string, unknown> | null;
  sourceCreatedAtMs?: number;
  sourceUpdatedAtMs?: number;
}>): Promise<{ session: RawSessionRecord; created: boolean }> {
  const serverUrl = resolveServerHttpBaseUrl();

  const { desiredSessionEncryptionMode, serverSupportsFeatureSnapshot } = await resolveSessionCreateEncryptionMode({
    token: params.credentials.token,
    serverBaseUrl: serverUrl,
  });

  const { encryptionKey, encryptionVariant, dataEncryptionKey } = resolveSessionEncryptionContext(params.credentials);

  const metadataPayload =
    desiredSessionEncryptionMode === 'plain'
      ? JSON.stringify(projectSessionMetadataForWire(params.metadata))
      : encodeBase64(encrypt(encryptionKey, encryptionVariant, projectSessionMetadataForWire(params.metadata)));
  const agentStatePayload =
    desiredSessionEncryptionMode === 'plain'
      ? (params.agentState ? JSON.stringify(params.agentState) : null)
      : (params.agentState ? encodeBase64(encrypt(encryptionKey, encryptionVariant, params.agentState)) : null);

  const dataEncryptionKeyPayload =
    desiredSessionEncryptionMode === 'plain'
      ? null
      : dataEncryptionKey
        ? encodeBase64(dataEncryptionKey)
        : null;

  const response = await axios.post(withConnectedServiceReaderSupport(`${serverUrl}/v1/sessions`), {
    tag: params.tag,
    metadata: metadataPayload,
    agentState: agentStatePayload,
    dataEncryptionKey: dataEncryptionKeyPayload,
    ...(params.sourceCreatedAtMs !== undefined ? { sourceCreatedAtMs: params.sourceCreatedAtMs } : {}),
    ...(params.sourceUpdatedAtMs !== undefined ? { sourceUpdatedAtMs: params.sourceUpdatedAtMs } : {}),
    ...(serverSupportsFeatureSnapshot ? { encryptionMode: desiredSessionEncryptionMode } : {}),
  }, {
    headers: {
      Authorization: `Bearer ${params.credentials.token}`,
      'Content-Type': 'application/json',
    },
    timeout: 60_000,
    validateStatus: () => true,
  });

  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status !== 200) {
    throw new Error(`Unexpected status from /v1/sessions: ${response.status}`);
  }

  const parsed = parseOrThrow<V2SessionByIdResponse>(
    V2SessionByIdResponseSchema,
    response.data,
    'Unexpected /v1/sessions response shape',
  );
  if (!parsed || !parsed.session || typeof parsed.session !== 'object') {
    throw new Error('Unexpected /v1/sessions response shape');
  }
  assertSessionEncryptionModeAllowedByEffectiveClientRequirement(
    resolveSessionStoredContentEncryptionMode(parsed.session),
  );
  // The current server marks whether this atomic create-or-load call created
  // the row. Older responses omit the additive field; treat that as unknown
  // rather than claiming ownership of a row that might predate this attempt.
  return {
    session: parsed.session,
    created: (parsed as Readonly<{ resolution?: unknown }>).resolution === 'created',
  };
}

async function postArchiveMutation(params: Readonly<{
  token: string;
  sessionId: string;
  op: 'archive' | 'unarchive';
}>): Promise<{ archivedAt: number | null }> {
  const serverUrl = resolveServerHttpBaseUrl();
  const response = await axios.post(
    `${serverUrl}/v2/sessions/${params.sessionId}/${params.op}`,
    {},
    {
      headers: {
        Authorization: `Bearer ${params.token}`,
        'Content-Type': 'application/json',
      },
      timeout: 10_000,
      validateStatus: () => true,
    },
  );

  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status === 404) {
    const err = new Error('Session not found');
    (err as any).code = 'session_not_found';
    throw err;
  }
  if (response.status === 409 && params.op === 'archive') {
    const err = new Error('Cannot archive an active session');
    (err as any).code = 'session_active';
    throw err;
  }
  if (response.status !== 200) {
    throw new Error(`Unexpected status from /v2/sessions/${params.sessionId}/${params.op}: ${response.status}`);
  }

  const ok = response.data && typeof response.data === 'object' && (response.data as any).success === true;
  if (!ok) {
    throw new Error(`Unexpected /v2/sessions/${params.sessionId}/${params.op} response shape`);
  }

  const archivedAt = (response.data as any).archivedAt;
  if (archivedAt === null) return { archivedAt: null };
  if (typeof archivedAt === 'number' && Number.isFinite(archivedAt) && archivedAt >= 0) return { archivedAt };
  throw new Error(`Unexpected /v2/sessions/${params.sessionId}/${params.op} response shape`);
}

export async function archiveSession(params: Readonly<{ token: string; sessionId: string }>): Promise<{ archivedAt: number }> {
  const res = await postArchiveMutation({ token: params.token, sessionId: params.sessionId, op: 'archive' });
  if (typeof res.archivedAt !== 'number') {
    throw new Error('Unexpected archive response (archivedAt is null)');
  }
  return { archivedAt: res.archivedAt };
}

export async function unarchiveSession(params: Readonly<{ token: string; sessionId: string }>): Promise<{ archivedAt: null }> {
  const res = await postArchiveMutation({ token: params.token, sessionId: params.sessionId, op: 'unarchive' });
  if (res.archivedAt !== null) {
    throw new Error('Unexpected unarchive response (archivedAt is not null)');
  }
  return { archivedAt: null };
}

export type ConditionalArchiveSessionResult =
  | Readonly<{
    ok: true;
    archivedAt: number;
    wasActive: boolean;
    alreadyArchived: boolean;
  }>
  | Readonly<{
    ok: false;
    code: 'session_archive_precondition_failed';
    currentSeq?: number;
  }>
  | Readonly<{
    ok: false;
    code: 'session_active' | 'session_not_found' | 'conditional_archive_unsupported';
  }>;

export async function conditionalArchiveSession(params: Readonly<{
  token: string;
  sessionId: string;
  expectedSeq: number;
  allowActive?: boolean;
}>): Promise<ConditionalArchiveSessionResult> {
  if (!Number.isSafeInteger(params.expectedSeq) || params.expectedSeq < 0) {
    throw new Error(`Invalid expectedSeq: ${params.expectedSeq}`);
  }
  const serverUrl = resolveServerHttpBaseUrl();
  const featuresSnapshot = await observeServerFeaturesSnapshot({
    serverUrl,
    token: params.token,
    timeoutMs: 10_000,
  });
  if (featuresSnapshot.status === 'unsupported') {
    return { ok: false, code: 'conditional_archive_unsupported' };
  }
  if (featuresSnapshot.status === 'error') {
    if (
      featuresSnapshot.httpStatus !== undefined
      && isAuthenticationStatus(featuresSnapshot.httpStatus)
    ) {
      throwAuthenticationStatusError(featuresSnapshot.httpStatus);
    }
    throw new Error(
      `Failed to probe server features before conditional archive (${featuresSnapshot.reason}${
        featuresSnapshot.httpStatus !== undefined ? `:${featuresSnapshot.httpStatus}` : ''
      })`,
    );
  }
  const conditionalArchiveCapability = featuresSnapshot.features.capabilities.session?.conditionalArchive;
  if (!conditionalArchiveCapability || conditionalArchiveCapability.protocolVersion < SESSION_CONDITIONAL_ARCHIVE_PROTOCOL_VERSION) {
    return { ok: false, code: 'conditional_archive_unsupported' };
  }

  const encodedSessionId = encodeSessionIdPathSegment(params.sessionId);
  const response = await axios.post(
    `${serverUrl}/v2/sessions/${encodedSessionId}/conditional-archive`,
    {
      expectedSeq: params.expectedSeq,
      ...(params.allowActive !== undefined ? { allowActive: params.allowActive } : {}),
    },
    {
      headers: {
        Authorization: `Bearer ${params.token}`,
        'Content-Type': 'application/json',
      },
      timeout: 10_000,
      validateStatus: () => true,
    },
  );
  enforceSessionCompatibilityResponse(response);

  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status === 405 || response.status === 501) {
    return { ok: false, code: 'conditional_archive_unsupported' };
  }
  if (response.status === 404) {
    const errorField = response.data && typeof response.data === 'object' ? (response.data as { error?: unknown }).error : undefined;
    if (errorField === 'Session not found') {
      return { ok: false, code: 'session_not_found' };
    }
    return { ok: false, code: 'conditional_archive_unsupported' };
  }
  if (response.status === 409) {
    const body = response.data && typeof response.data === 'object' ? (response.data as Record<string, unknown>) : {};
    if (body.error === 'session-archive-precondition-failed') {
      const currentSeq = typeof body.seq === 'number' && Number.isSafeInteger(body.seq) && body.seq >= 0
        ? body.seq
        : undefined;
      return {
        ok: false,
        code: 'session_archive_precondition_failed',
        ...(currentSeq !== undefined ? { currentSeq } : {}),
      };
    }
    if (body.error === 'session-active') {
      return { ok: false, code: 'session_active' };
    }
    throw new Error(`Unexpected 409 from /v2/sessions/${params.sessionId}/conditional-archive`);
  }
  if (response.status !== 200) {
    throw new Error(`Unexpected status from /v2/sessions/${params.sessionId}/conditional-archive: ${response.status}`);
  }

  const body = response.data && typeof response.data === 'object' ? (response.data as Record<string, unknown>) : null;
  const archivedAt = body?.archivedAt;
  if (
    !body
    || body.success !== true
    || body.conditional !== true
    || typeof archivedAt !== 'number'
    || !Number.isFinite(archivedAt)
    || archivedAt < 0
    || typeof body.wasActive !== 'boolean'
    || typeof body.alreadyArchived !== 'boolean'
  ) {
    throw new Error(`Unexpected /v2/sessions/${params.sessionId}/conditional-archive response shape`);
  }

  return {
    ok: true,
    archivedAt,
    wasActive: body.wasActive,
    alreadyArchived: body.alreadyArchived,
  };
}

export type ConditionalArchiveIdlePreconditionReason =
  | 'seq_changed'
  | 'pending_input_changed'
  | 'active'
  | 'publisher_generation_changed';

export type ConditionalArchiveIdleSessionResult =
  | Readonly<{
    ok: true;
    archivedAt: number;
    expectedSeq: number;
    pendingVersion: number;
    publisherGeneration: number;
    wasActive: false;
    alreadyArchived: boolean;
  }>
  | Readonly<{
    ok: false;
    code: 'session_archive_precondition_failed';
    reason?: ConditionalArchiveIdlePreconditionReason;
    currentSeq?: number;
    pendingCount?: number;
    pendingBlockedCount?: number;
    pendingVersion?: number;
  }>
  | Readonly<{
    ok: false;
    code: 'session_not_found' | 'conditional_archive_idle_unsupported';
  }>;

function readNonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readConditionalArchiveIdleReason(value: unknown): ConditionalArchiveIdlePreconditionReason | undefined {
  if (value === 'seq_changed' || value === 'pending_input_changed' || value === 'active' || value === 'publisher_generation_changed') {
    return value;
  }
  return undefined;
}

export async function conditionalArchiveIdleSession(params: Readonly<{
  token: string;
  sessionId: string;
  expectedSeq: number;
  expectedPendingVersion: number;
  expectedPublisherGeneration: number;
}>): Promise<ConditionalArchiveIdleSessionResult> {
  if (!Number.isSafeInteger(params.expectedSeq) || params.expectedSeq < 0) {
    throw new Error(`Invalid expectedSeq: ${params.expectedSeq}`);
  }
  if (!Number.isSafeInteger(params.expectedPendingVersion) || params.expectedPendingVersion < 0) {
    throw new Error(`Invalid expectedPendingVersion: ${params.expectedPendingVersion}`);
  }

  if (!Number.isSafeInteger(params.expectedPublisherGeneration) || params.expectedPublisherGeneration < 0) {
    throw new Error(`Invalid expectedPublisherGeneration: ${params.expectedPublisherGeneration}`);
  }

  const serverUrl = resolveServerHttpBaseUrl();
  const featuresSnapshot = await observeServerFeaturesSnapshot({
    serverUrl,
    token: params.token,
    timeoutMs: 10_000,
  });
  if (featuresSnapshot.status === 'unsupported') {
    return { ok: false, code: 'conditional_archive_idle_unsupported' };
  }
  if (featuresSnapshot.status === 'error') {
    throw new Error(
      `Failed to probe server features before conditional-archive-stopped (${featuresSnapshot.reason}${
        featuresSnapshot.httpStatus !== undefined ? `:${featuresSnapshot.httpStatus}` : ''
      })`,
    );
  }
  const capability = featuresSnapshot.features.capabilities.session?.conditionalArchiveIdle;
  if (!capability || capability.protocolVersion < SESSION_CONDITIONAL_ARCHIVE_IDLE_PROTOCOL_VERSION) {
    return { ok: false, code: 'conditional_archive_idle_unsupported' };
  }

  const encodedSessionId = encodeSessionIdPathSegment(params.sessionId);
  const response = await axios.post(
    `${serverUrl}/v2/sessions/${encodedSessionId}/conditional-archive-stopped`,
    {
      expectedSeq: params.expectedSeq,
      expectedPendingVersion: params.expectedPendingVersion,
      expectedPublisherGeneration: params.expectedPublisherGeneration,
    },
    {
      headers: {
        Authorization: `Bearer ${params.token}`,
        'Content-Type': 'application/json',
      },
      timeout: 10_000,
      validateStatus: () => true,
    },
  );

  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status === 405 || response.status === 501) {
    return { ok: false, code: 'conditional_archive_idle_unsupported' };
  }
  if (response.status === 404) {
    const errorField = response.data && typeof response.data === 'object'
      ? (response.data as { error?: unknown }).error
      : undefined;
    if (errorField === 'Session not found') {
      return { ok: false, code: 'session_not_found' };
    }
    return { ok: false, code: 'conditional_archive_idle_unsupported' };
  }
  if (response.status === 409) {
    const body = response.data && typeof response.data === 'object'
      ? (response.data as Record<string, unknown>)
      : {};
    if (body.error === 'session-archive-precondition-failed') {
      const reason = readConditionalArchiveIdleReason(body.reason);
      const currentSeq = readNonNegativeSafeInt(body.seq);
      const pendingCount = readNonNegativeSafeInt(body.pendingCount);
      const pendingBlockedCount = readNonNegativeSafeInt(body.pendingBlockedCount);
      const pendingVersion = readNonNegativeSafeInt(body.pendingVersion);
      return {
        ok: false,
        code: 'session_archive_precondition_failed',
        ...(reason !== undefined ? { reason } : {}),
        ...(currentSeq !== undefined ? { currentSeq } : {}),
        ...(pendingCount !== undefined ? { pendingCount } : {}),
        ...(pendingBlockedCount !== undefined ? { pendingBlockedCount } : {}),
        ...(pendingVersion !== undefined ? { pendingVersion } : {}),
      };
    }
    throw new Error(`Unexpected 409 from /v2/sessions/${params.sessionId}/conditional-archive-stopped`);
  }
  if (response.status !== 200) {
    throw new Error(
      `Unexpected status from /v2/sessions/${params.sessionId}/conditional-archive-stopped: ${response.status}`,
    );
  }

  const body = response.data && typeof response.data === 'object'
    ? (response.data as Record<string, unknown>)
    : null;
  const archivedAt = readNonNegativeSafeInt(body?.archivedAt);
  const expectedSeq = readNonNegativeSafeInt(body?.expectedSeq);
  const pendingVersion = readNonNegativeSafeInt(body?.pendingVersion);
  const publisherGeneration = readNonNegativeSafeInt(body?.publisherGeneration);
  if (
    !body
    || body.success !== true
    || body.conditional !== true
    || body.idle !== true
    || archivedAt === undefined
    || expectedSeq !== params.expectedSeq
    || pendingVersion !== params.expectedPendingVersion
    || publisherGeneration !== params.expectedPublisherGeneration
    || body.wasActive !== false
    || typeof body.alreadyArchived !== 'boolean'
  ) {
    throw new Error(`Unexpected /v2/sessions/${params.sessionId}/conditional-archive-stopped response shape`);
  }

  return {
    ok: true,
    archivedAt,
    expectedSeq,
    pendingVersion,
    publisherGeneration,
    wasActive: false,
    alreadyArchived: body.alreadyArchived,
  };
}

export type ConditionalStopSessionResult =
  | Readonly<{
    ok: true;
    seq: number;
    pendingVersion: number;
    publisherGeneration?: number;
    wasActive: boolean;
    alreadyInactive: boolean;
  }>
  | Readonly<{
    ok: false;
    code: 'session_stop_precondition_failed';
    reason?: 'seq_changed' | 'pending_input_changed' | 'publisher_generation_changed' | 'archived';
    currentSeq?: number;
    pendingCount?: number;
    pendingBlockedCount?: number;
    pendingVersion?: number;
    publisherGeneration?: number;
    archivedAt?: number;
  }>
  | Readonly<{
    ok: false;
    code: 'session_not_found' | 'conditional_stop_unsupported';
  }>;

export async function conditionalStopSession(params: Readonly<{
  token: string;
  sessionId: string;
  expectedSeq: number;
  expectedPendingVersion?: number;
  expectedPublisherGeneration?: number;
}>): Promise<ConditionalStopSessionResult> {
  if (!Number.isSafeInteger(params.expectedSeq) || params.expectedSeq < 0) {
    throw new Error(`Invalid expectedSeq: ${params.expectedSeq}`);
  }
  if (
    params.expectedPendingVersion !== undefined
    && (!Number.isSafeInteger(params.expectedPendingVersion) || params.expectedPendingVersion < 0)
  ) {
    throw new Error(`Invalid expectedPendingVersion: ${params.expectedPendingVersion}`);
  }
  if (
    params.expectedPublisherGeneration !== undefined
    && (!Number.isSafeInteger(params.expectedPublisherGeneration) || params.expectedPublisherGeneration < 0)
  ) {
    throw new Error(`Invalid expectedPublisherGeneration: ${params.expectedPublisherGeneration}`);
  }
  const serverUrl = resolveServerHttpBaseUrl();
  const featuresSnapshot = await observeServerFeaturesSnapshot({
    serverUrl,
    token: params.token,
    timeoutMs: 10_000,
  });
  if (featuresSnapshot.status === 'unsupported') {
    return { ok: false, code: 'conditional_stop_unsupported' };
  }
  if (featuresSnapshot.status === 'error') {
    if (
      featuresSnapshot.httpStatus !== undefined
      && isAuthenticationStatus(featuresSnapshot.httpStatus)
    ) {
      throwAuthenticationStatusError(featuresSnapshot.httpStatus);
    }
    throw new Error(
      `Failed to probe server features before conditional stop (${featuresSnapshot.reason}${
        featuresSnapshot.httpStatus !== undefined ? `:${featuresSnapshot.httpStatus}` : ''
      })`,
    );
  }
  const conditionalStopCapability = featuresSnapshot.features.capabilities.session?.conditionalStop;
  if (!conditionalStopCapability || conditionalStopCapability.protocolVersion < SESSION_CONDITIONAL_STOP_PROTOCOL_VERSION) {
    return { ok: false, code: 'conditional_stop_unsupported' };
  }

  const encodedSessionId = encodeSessionIdPathSegment(params.sessionId);
  const response = await axios.post(
    `${serverUrl}/v2/sessions/${encodedSessionId}/conditional-stop`,
    {
      expectedSeq: params.expectedSeq,
      ...(params.expectedPendingVersion !== undefined
        ? { expectedPendingVersion: params.expectedPendingVersion }
        : {}),
      ...(params.expectedPublisherGeneration !== undefined
        ? { expectedPublisherGeneration: params.expectedPublisherGeneration }
        : {}),
    },
    {
      headers: {
        Authorization: `Bearer ${params.token}`,
        'Content-Type': 'application/json',
        [SESSION_CONDITIONAL_STOP_PROTOCOL_HEADER]: String(SESSION_CONDITIONAL_STOP_PROTOCOL_VERSION),
      },
      timeout: 10_000,
      validateStatus: () => true,
    },
  );
  enforceSessionCompatibilityResponse(response);

  if (isAuthenticationStatus(response.status)) {
    throwAuthenticationStatusError(response.status);
  }
  if (response.status === 405 || response.status === 501) {
    return { ok: false, code: 'conditional_stop_unsupported' };
  }
  if (response.status === 404) {
    const errorField = response.data && typeof response.data === 'object'
      ? (response.data as { error?: unknown }).error
      : undefined;
    if (errorField === 'Session not found') {
      return { ok: false, code: 'session_not_found' };
    }
    return { ok: false, code: 'conditional_stop_unsupported' };
  }
  if (response.status === 409) {
    const body = response.data && typeof response.data === 'object'
      ? (response.data as Record<string, unknown>)
      : {};
    if (body.error === 'session-stop-precondition-failed') {
      const reason = body.reason === 'seq_changed'
        || body.reason === 'pending_input_changed'
        || body.reason === 'publisher_generation_changed'
        || body.reason === 'archived'
        ? body.reason
        : undefined;
      const currentSeq = typeof body.seq === 'number' && Number.isSafeInteger(body.seq) && body.seq >= 0
        ? body.seq
        : undefined;
      const pendingCount = typeof body.pendingCount === 'number' && Number.isSafeInteger(body.pendingCount) && body.pendingCount >= 0
        ? body.pendingCount
        : undefined;
      const pendingBlockedCount = typeof body.pendingBlockedCount === 'number' && Number.isSafeInteger(body.pendingBlockedCount) && body.pendingBlockedCount >= 0
        ? body.pendingBlockedCount
        : undefined;
      const pendingVersion = typeof body.pendingVersion === 'number' && Number.isSafeInteger(body.pendingVersion) && body.pendingVersion >= 0
        ? body.pendingVersion
        : undefined;
      const publisherGeneration = typeof body.publisherGeneration === 'number' && Number.isSafeInteger(body.publisherGeneration) && body.publisherGeneration >= 0
        ? body.publisherGeneration
        : undefined;
      const archivedAt = typeof body.archivedAt === 'number' && Number.isFinite(body.archivedAt) && body.archivedAt >= 0
        ? body.archivedAt
        : undefined;
      return {
        ok: false,
        code: 'session_stop_precondition_failed',
        ...(reason !== undefined ? { reason } : {}),
        ...(currentSeq !== undefined ? { currentSeq } : {}),
        ...(pendingCount !== undefined ? { pendingCount } : {}),
        ...(pendingBlockedCount !== undefined ? { pendingBlockedCount } : {}),
        ...(pendingVersion !== undefined ? { pendingVersion } : {}),
        ...(publisherGeneration !== undefined ? { publisherGeneration } : {}),
        ...(archivedAt !== undefined ? { archivedAt } : {}),
      };
    }
    throw new Error(`Unexpected 409 from /v2/sessions/${params.sessionId}/conditional-stop`);
  }
  if (response.status !== 200) {
    throw new Error(`Unexpected status from /v2/sessions/${params.sessionId}/conditional-stop: ${response.status}`);
  }

  const body = response.data && typeof response.data === 'object'
    ? (response.data as Record<string, unknown>)
    : null;
  const hasPublisherGeneration = body !== null && body.publisherGeneration !== undefined;
  const publisherGeneration = body !== null
    && typeof body.publisherGeneration === 'number'
    && Number.isSafeInteger(body.publisherGeneration)
    && body.publisherGeneration >= 0
    ? body.publisherGeneration
    : undefined;
  if (
    !body
    || body.success !== true
    || body.conditional !== true
    || typeof body.seq !== 'number'
    || !Number.isSafeInteger(body.seq)
    || body.seq !== params.expectedSeq
    || typeof body.pendingVersion !== 'number'
    || !Number.isSafeInteger(body.pendingVersion)
    || body.pendingVersion < 0
    || (params.expectedPendingVersion !== undefined && body.pendingVersion !== params.expectedPendingVersion)
    || (hasPublisherGeneration && publisherGeneration === undefined)
    || (params.expectedPublisherGeneration !== undefined && publisherGeneration !== params.expectedPublisherGeneration)
    || typeof body.wasActive !== 'boolean'
    || typeof body.alreadyInactive !== 'boolean'
  ) {
    throw new Error(`Unexpected /v2/sessions/${params.sessionId}/conditional-stop response shape`);
  }

  return {
    ok: true,
    seq: body.seq,
    pendingVersion: body.pendingVersion,
    ...(publisherGeneration !== undefined ? { publisherGeneration } : {}),
    wasActive: body.wasActive,
    alreadyInactive: body.alreadyInactive,
  };
}
