import { PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE } from '@happier-dev/protocol';

export type AcpNativeSessionNotFoundScope = 'live_session' | 'stored_session';

export type AcpNativeSessionNotFoundDetails = Readonly<{
  code: typeof PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE;
  scope: AcpNativeSessionNotFoundScope;
  rpcCode: -32603 | -32002;
  sessionId: string | null;
  /**
   * True only when the ACP backend proved `session/prompt` was rejected before
   * emitting any `session/update`, assistant message, or tool call. Absent or
   * false means acceptance is ambiguous and the prompt must not be replayed.
   */
  rejectedBeforeEffect?: boolean;
}>;

const SAFE_NATIVE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const LIVE_SESSION_NOT_FOUND_PATTERN =
  /^(?:Internal error:\s*)?Session not found:\s*([A-Za-z0-9][A-Za-z0-9._:-]{0,255})$/iu;
const STORED_SESSION_NOT_FOUND_MESSAGE_PATTERN =
  /^Session not found(?:\s+in\s+the\s+current\s+GEMINI_HOME)?(?::\s*([A-Za-z0-9][A-Za-z0-9._:-]{0,255})|(?:\s*:.*)?$)/iu;
const STORED_SESSION_NOT_FOUND_DETAILS_PATTERN =
  /^(?:No session with this ID exists under GEMINI_HOME|Session not found(?::\s*([A-Za-z0-9][A-Za-z0-9._:-]{0,255}))?)/iu;

function readRecord(value: unknown): Record<string, unknown> | null {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readSafeAcpNativeSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return SAFE_NATIVE_SESSION_ID_PATTERN.test(trimmed) ? trimmed : null;
}

export function buildAcpNativeSessionNotFoundPreview(sessionId: string | null | undefined): string {
  const safeId = readSafeAcpNativeSessionId(sessionId);
  return safeId
    ? `Provider native session not found: ${safeId}`
    : 'Provider native session not found';
}

function readAttachedMetadata(record: Record<string, unknown>): AcpNativeSessionNotFoundDetails | null {
  const attached = readRecord(record.acpNativeSessionNotFound);
  if (!attached) return null;
  if (attached.code !== PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE) return null;
  if (attached.scope !== 'live_session' && attached.scope !== 'stored_session') return null;
  if (attached.rpcCode !== -32603 && attached.rpcCode !== -32002) return null;
  const sessionId = readSafeAcpNativeSessionId(attached.sessionId);
  return {
    code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
    scope: attached.scope,
    rpcCode: attached.rpcCode,
    sessionId,
    ...(typeof attached.rejectedBeforeEffect === 'boolean'
      ? { rejectedBeforeEffect: attached.rejectedBeforeEffect }
      : {}),
  };
}

/**
 * Detect exact ACP JSON-RPC missing-native-session errors without matching
 * generic prose, quota/auth failures, model-not-found errors, or archived
 * Happier sessions.
 */
export function detectAcpNativeSessionNotFound(error: unknown): AcpNativeSessionNotFoundDetails | null {
  const record = readRecord(error);
  if (!record) return null;

  const attached = readAttachedMetadata(record);
  if (attached) return attached;

  const rpcCode = typeof record.code === 'number' && Number.isSafeInteger(record.code)
    ? record.code
    : null;
  if (rpcCode !== -32603 && rpcCode !== -32002) return null;

  const message = typeof record.message === 'string' ? record.message.trim() : '';
  const dataRecord = readRecord(record.data);
  const detailsText = typeof dataRecord?.details === 'string' ? dataRecord.details.trim() : '';
  const dataSessionId = readSafeAcpNativeSessionId(dataRecord?.sessionId);

  if (rpcCode === -32002) {
    const messageMatch = STORED_SESSION_NOT_FOUND_MESSAGE_PATTERN.exec(message);
    const detailsMatch = STORED_SESSION_NOT_FOUND_DETAILS_PATTERN.exec(detailsText);
    if (!messageMatch && !detailsMatch) return null;
    const sessionId = dataSessionId
      ?? readSafeAcpNativeSessionId(messageMatch?.[1])
      ?? readSafeAcpNativeSessionId(detailsMatch?.[1]);
    return {
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'stored_session',
      rpcCode: -32002,
      sessionId,
    };
  }

  // JSON-RPC -32603 ("Internal error") is broad, so require the exact live
  // native-session missing diagnostic ("Session not found: <id>").
  const detailsMatch = LIVE_SESSION_NOT_FOUND_PATTERN.exec(detailsText);
  const messageMatch = LIVE_SESSION_NOT_FOUND_PATTERN.exec(message);
  const sessionId = readSafeAcpNativeSessionId(detailsMatch?.[1])
    ?? readSafeAcpNativeSessionId(messageMatch?.[1])
    ?? (detailsMatch || messageMatch ? dataSessionId : null);
  if (!detailsMatch && !messageMatch) return null;

  return {
    code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
    scope: 'live_session',
    rpcCode: -32603,
    sessionId,
  };
}

/**
 * Walk a bounded `.cause` chain so wrapped ACP submission/runtime errors retain
 * their exact missing-native-session classification.
 */
export function readAcpNativeSessionNotFoundDetails(error: unknown): AcpNativeSessionNotFoundDetails | null {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== 'object' || seen.has(current)) return null;
    seen.add(current);
    const detected = detectAcpNativeSessionNotFound(current);
    if (detected) return detected;
    current = (current as Record<string, unknown>).cause;
  }
  return null;
}

export function attachAcpNativeSessionNotFoundMetadata<T>(
  error: T,
  details: AcpNativeSessionNotFoundDetails,
): T {
  if (!error || typeof error !== 'object') return error;
  const normalized: AcpNativeSessionNotFoundDetails = Object.freeze({
    code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
    scope: details.scope,
    rpcCode: details.rpcCode,
    sessionId: readSafeAcpNativeSessionId(details.sessionId),
    ...(typeof details.rejectedBeforeEffect === 'boolean'
      ? { rejectedBeforeEffect: details.rejectedBeforeEffect }
      : {}),
  });

  const target = error as Record<string, unknown>;
  const existingDescriptor = Object.getOwnPropertyDescriptor(target, 'acpNativeSessionNotFound');
  if (Object.isExtensible(target) && (!existingDescriptor || existingDescriptor.configurable !== false)) {
    Object.defineProperty(target, 'acpNativeSessionNotFound', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: normalized,
    });
    return error;
  }

  const descriptors = Object.getOwnPropertyDescriptors(target);
  delete descriptors.acpNativeSessionNotFound;
  const clone = Object.create(Object.getPrototypeOf(target)) as Record<string, unknown>;
  Object.defineProperties(clone, descriptors);
  Object.defineProperty(clone, 'acpNativeSessionNotFound', {
    configurable: true,
    enumerable: false,
    writable: true,
    value: normalized,
  });
  return clone as unknown as T;
}

export function matchesExpectedNativeSessionId(
  details: AcpNativeSessionNotFoundDetails,
  expectedSessionId: string | null | undefined,
): boolean {
  const expected = readSafeAcpNativeSessionId(expectedSessionId);
  if (!expected) return false;
  if (!details.sessionId) return true;
  return details.sessionId === expected;
}

export function isPreEffectMissingNativeSessionError(
  error: unknown,
  expectedSessionId: string | null | undefined,
): boolean {
  const details = readAcpNativeSessionNotFoundDetails(error);
  if (!details) return false;
  if (details.rejectedBeforeEffect !== true) return false;
  return matchesExpectedNativeSessionId(details, expectedSessionId);
}
