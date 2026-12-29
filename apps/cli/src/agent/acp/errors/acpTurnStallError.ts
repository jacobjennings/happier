import { readRuntimeTurnFailureAlreadySurfacedEvent } from '@/agent/runtime/turns/runtimeTurnOperations';

export const ACP_TURN_STALLED_ISSUE_CODE = 'acp_turn_stalled' as const;
export const ACP_TURN_STALLED_SANITIZED_PREVIEW = 'Provider turn stalled with no provider events' as const;

export type AcpTurnStallKind = 'no_provider_events';

export type AcpTurnStallFacts = Readonly<{
  code: typeof ACP_TURN_STALLED_ISSUE_CODE;
  stallKind: AcpTurnStallKind;
  timeoutMs: number | null;
  message: string;
}>;

export class AcpTurnStallError extends Error {
  readonly code = ACP_TURN_STALLED_ISSUE_CODE;
  readonly stallKind: AcpTurnStallKind;
  readonly timeoutMs: number;
  readonly retireBackendProcess = true as const;

  constructor(params: Readonly<{
    timeoutMs: number;
    stallKind?: AcpTurnStallKind;
    message?: string;
  }>) {
    const normalizedTimeoutMs = Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.trunc(params.timeoutMs)
      : 0;
    super(
      params.message?.trim()
      || `ACP turn stalled after ${normalizedTimeoutMs}ms without provider events`,
    );
    this.name = 'AcpTurnStallError';
    this.stallKind = params.stallKind ?? 'no_provider_events';
    this.timeoutMs = normalizedTimeoutMs;
  }
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Readonly<Record<string, unknown>>;
}

function readPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : null;
}

function readStallKind(value: unknown): AcpTurnStallKind {
  return value === 'no_provider_events' ? value : 'no_provider_events';
}

function readAcpTurnStallErrorAtDepth(error: unknown, depth: number): AcpTurnStallFacts | null {
  if (depth > 3 || error == null) return null;
  if (error instanceof AcpTurnStallError) {
    return Object.freeze({
      code: ACP_TURN_STALLED_ISSUE_CODE,
      stallKind: error.stallKind,
      timeoutMs: readPositiveInt(error.timeoutMs),
      message: error.message,
    });
  }
  const surfacedEvent = readRuntimeTurnFailureAlreadySurfacedEvent(error);
  if (surfacedEvent) {
    const fromSurfaced = readAcpTurnStallErrorAtDepth(surfacedEvent.diagnostic, depth + 1);
    if (fromSurfaced) return fromSurfaced;
  }
  const record = readRecord(error);
  if (!record) return null;
  if (record.code === ACP_TURN_STALLED_ISSUE_CODE) {
    const details = readRecord(record.details);
    const timeoutMs = readPositiveInt(record.timeoutMs) ?? readPositiveInt(details?.timeoutMs);
    const stallKind = readStallKind(record.stallKind ?? details?.stallKind);
    const message = typeof record.message === 'string' && record.message.trim().length > 0
      ? record.message.trim()
      : ACP_TURN_STALLED_SANITIZED_PREVIEW;
    return Object.freeze({
      code: ACP_TURN_STALLED_ISSUE_CODE,
      stallKind,
      timeoutMs,
      message,
    });
  }
  if ('diagnostic' in record) {
    const fromDiagnostic = readAcpTurnStallErrorAtDepth(record.diagnostic, depth + 1);
    if (fromDiagnostic) return fromDiagnostic;
  }
  if ('issue' in record) {
    const fromIssue = readAcpTurnStallErrorAtDepth(record.issue, depth + 1);
    if (fromIssue) return fromIssue;
  }
  if ('cause' in record) {
    const fromCause = readAcpTurnStallErrorAtDepth(record.cause, depth + 1);
    if (fromCause) return fromCause;
  }
  return null;
}

export function readAcpTurnStallError(error: unknown): AcpTurnStallFacts | null {
  return readAcpTurnStallErrorAtDepth(error, 0);
}

export function createAcpTurnStallErrorFromDiagnostic(
  diagnostic: Readonly<{ code: string; message?: string; details?: unknown }>,
): AcpTurnStallError | null {
  const facts = readAcpTurnStallError(diagnostic);
  if (!facts) return null;
  return new AcpTurnStallError({
    timeoutMs: facts.timeoutMs ?? 0,
    stallKind: facts.stallKind,
    message: facts.message,
  });
}

export function markAcpErrorRetireBackendProcess<T extends Error>(
  error: T,
): T & { retireBackendProcess: true } {
  (error as T & { retireBackendProcess: true }).retireBackendProcess = true;
  return error as T & { retireBackendProcess: true };
}

function shouldRetireAtDepth(error: unknown, depth: number): boolean {
  if (depth > 3 || error == null) return false;
  if (readAcpTurnStallErrorAtDepth(error, depth) !== null) return true;
  const surfacedEvent = readRuntimeTurnFailureAlreadySurfacedEvent(error);
  if (surfacedEvent && shouldRetireAtDepth(surfacedEvent.diagnostic, depth + 1)) {
    return true;
  }
  const record = readRecord(error);
  if (!record) return false;
  if (record.retireBackendProcess === true) return true;
  const details = readRecord(record.details);
  if (details?.retireBackendProcess === true) return true;
  if ('diagnostic' in record && shouldRetireAtDepth(record.diagnostic, depth + 1)) return true;
  if ('issue' in record && shouldRetireAtDepth(record.issue, depth + 1)) return true;
  if ('cause' in record && shouldRetireAtDepth(record.cause, depth + 1)) return true;
  return false;
}

export function shouldRetireAcpBackendProcessOnFailure(error: unknown): boolean {
  return shouldRetireAtDepth(error, 0);
}
