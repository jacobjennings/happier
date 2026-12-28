import { buildUsageLimitIssueFingerprint, ConnectedServiceCredentialRevisionV1Schema, type SessionRuntimeIssueV1 } from '@happier-dev/protocol';
import { classifyProviderLimitEvidence } from '@/daemon/connectedServices/quotas/normalization';
import type { ConnectedServiceRuntimeFailureInput, ConnectedServiceRuntimeFailureClassification } from '@/daemon/connectedServices/runtimeAuth/types';
import type { AcpRuntimeSessionClient } from '@/agent/acp/sessionClient';
import { markAcpErrorRetireBackendProcess } from '@/agent/acp/errors/acpTurnStallError';
import { findConnectedServiceChildSelection } from '@/daemon/connectedServices/connectedServiceChildEnvironment';
import { reportConnectedServiceRuntimeAuthFailureToDaemon } from '@/daemon/connectedServices/runtimeAuth/reportConnectedServiceRuntimeAuthFailureToDaemon';
import { projectConnectedServiceRuntimeAuthRecoveryReport } from '@/daemon/connectedServices/runtimeAuth/projection/connectedServiceRuntimeAuthRecoverySessionEvent';
import { logger } from '@/ui/logger';

function record(value: unknown): Record<string, unknown> | null { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function text(value: unknown): string | null { return typeof value === 'string' && value.trim() ? value.trim() : null; }

const SHELL_TOOL_OUTPUT_KEYS = [
  'exit_code',
  'exitCode',
  'combined_output',
  'combinedOutput',
  'stdout',
  'stderr',
  'stdoutChunk',
  'stderrChunk',
] as const;

const HARNESS_TERMINATED_PREFIX = /^Agent execution terminated due to error\b/u;
const STRUCTURED_QUOTA_EXHAUSTED_REASON = /\breason\s*[:=]\s*"?QUOTA_EXHAUSTED"?/u;
const RESET_TIMESTAMP_FIELD = /\bquotaResetTimeStamp\s*[:=]\s*"?([^\s\]",}]+)"?/u;
const RESET_DELAY_FIELD = /\bquotaResetDelay\s*[:=]\s*"?([^\s\]",}]+)"?/u;
const RFC3339_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const GO_DURATION_FULL = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+$/u;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/gu;
const GO_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

function hasShellToolOutputStructure(value: Record<string, unknown> | null): boolean {
  if (!value) return false;
  if (value._stream === true) return true;
  return SHELL_TOOL_OUTPUT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined);
}

function parseRfc3339TimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!RFC3339_TIMESTAMP.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
}

function parseGoDurationMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!GO_DURATION_FULL.test(trimmed)) return null;
  let totalMs = 0;
  let matched = false;
  for (const match of trimmed.matchAll(GO_DURATION_PART)) {
    const amount = Number(match[1]);
    const unit = match[2];
    const unitMs = unit ? GO_DURATION_UNIT_MS[unit] : undefined;
    if (!Number.isFinite(amount) || amount < 0 || unitMs === undefined) return null;
    totalMs += amount * unitMs;
    matched = true;
  }
  return matched && Number.isFinite(totalMs) ? Math.max(0, Math.trunc(totalMs)) : null;
}

/** Exact rendered diagnostic from Antigravity ACP 1.3.0 ccpa_connection/quota_errors.py.
 * This admits an unstructured provider message; quoted text and general quota discussion
 * have no failure provenance. Reset prose is advisory, not an exact reset instant.
 */
function diagnostic(value: unknown): string | null {
  const message = typeof value === 'string' ? value : value instanceof Error ? value.message : text(record(value)?.message);
  if (!message) return null;
  const normalized = message.trim().replace(/\r\n/g, '\n');
  const signature = /^Usage Limit Reached\n\nYou have reached your current quota for this period\.(?: Your limit will reset (?:in \d+ (?:days?|hours?|minutes?|seconds?)(?:, \d+ (?:days?|hours?|minutes?|seconds?))?|on [A-Z][a-z]{2} \d{1,2}, \d{4} \d{2}:\d{2} UTC)\.)?$/u;
  return signature.test(normalized) ? normalized : null;
}

type FlushedToolResultQuotaMatch = Readonly<{
  message: string;
  resetsAtMs: number | null;
  retryAfterMs: number | null;
}>;

/** Exact Antigravity 1.5.0 flushed tool-result error when Cloud Code returns HTTP 429 QUOTA_EXHAUSTED.
 * Requires the anchored harness termination prefix plus structured QUOTA_EXHAUSTED error metadata
 * and excludes normal/shell tool outputs so command stdout/stderr cannot false-positive.
 */
function flushedToolResultQuotaDiagnostic(
  value: unknown,
  options: Readonly<{ requireErrorStatus: boolean; nowMs?: number }>,
): FlushedToolResultQuotaMatch | null {
  let rawMessage: string | null = null;
  if (typeof value === 'string') {
    rawMessage = value;
  } else if (value instanceof Error) {
    rawMessage = value.message;
  } else {
    const payload = record(value);
    if (!payload) return null;
    const nestedError = record(payload.error);
    if (hasShellToolOutputStructure(payload) || hasShellToolOutputStructure(nestedError)) return null;
    if (payload.status === 'completed') return null;
    if (options.requireErrorStatus && payload.status !== 'failed' && payload.isError !== true) return null;
    rawMessage = text(payload.error) ?? text(nestedError?.message) ?? text(payload.message);
  }
  if (!rawMessage) return null;
  const normalized = rawMessage.trim().replace(/\r\n/g, '\n');
  if (!HARNESS_TERMINATED_PREFIX.test(normalized)) return null;
  const hasStructuredQuotaReason = STRUCTURED_QUOTA_EXHAUSTED_REASON.test(normalized) || (
    /\bRESOURCE_EXHAUSTED\b/u.test(normalized)
    && /\bQUOTA_EXHAUSTED\b/u.test(normalized)
    && (/\b429\b/u.test(normalized) || /google\.rpc\.ErrorInfo/u.test(normalized) || /\bquotaReset(?:TimeStamp|Delay)\b/u.test(normalized))
  );
  if (!hasStructuredQuotaReason) return null;

  const nowMs = options.nowMs ?? Date.now();
  const timestampMatch = RESET_TIMESTAMP_FIELD.exec(normalized);
  const parsedTimestampMs = timestampMatch?.[1] ? parseRfc3339TimestampMs(timestampMatch[1]) : null;
  const delayMatch = RESET_DELAY_FIELD.exec(normalized);
  const parsedDelayMs = delayMatch?.[1] ? parseGoDurationMs(delayMatch[1]) : null;
  const resetsAtMs = parsedTimestampMs ?? (parsedDelayMs !== null ? Math.trunc(nowMs + parsedDelayMs) : null);
  const retryAfterMs = parsedDelayMs ?? (parsedTimestampMs !== null && parsedTimestampMs >= nowMs ? Math.trunc(parsedTimestampMs - nowMs) : null);
  return { message: normalized, resetsAtMs, retryAfterMs };
}

function buildClassification(params: Readonly<{
  selection: Record<string, unknown> | null;
  resetsAtMs: number | null;
  retryAfterMs: number | null;
  source: ConnectedServiceRuntimeFailureClassification['source'];
}>): ConnectedServiceRuntimeFailureClassification {
  const revision = ConnectedServiceCredentialRevisionV1Schema.safeParse(params.selection?.credentialRevision);
  return {
    kind: 'usage_limit',
    limitCategory: 'usage_limit',
    serviceId: 'antigravity',
    profileId: text(params.selection?.activeProfileId ?? params.selection?.profileId),
    groupId: text(params.selection?.groupId),
    groupGeneration: typeof params.selection?.generation === 'number' ? params.selection.generation : null,
    credentialRevision: revision.success ? revision.data : null,
    sourceProviderAccountId: text(params.selection?.providerAccountId),
    sourceAccountLabel: text(params.selection?.providerEmail),
    failingAccessTokenFingerprint: text(params.selection?.credentialFingerprint),
    resetsAtMs: params.resetsAtMs,
    retryAfterMs: params.retryAfterMs,
    quotaScope: 'account',
    planType: null,
    rateLimits: {
      limitCategory: 'usage_limit',
      resetAtMs: params.resetsAtMs,
      retryAfterMs: params.retryAfterMs,
      quotaScope: 'account',
    },
    source: params.source,
  };
}

export function classifyAgyRuntimeQuotaFailure(input: ConnectedServiceRuntimeFailureInput & Readonly<{ nowMs?: number }>): ConnectedServiceRuntimeFailureClassification | null {
  const selection = record(input.selection);
  const message = diagnostic(input.error);
  if (message) {
    const category = classifyProviderLimitEvidence(message);
    if (category !== 'usage_limit') return null;
    return buildClassification({
      selection,
      resetsAtMs: null,
      retryAfterMs: null,
      source: 'stable_provider_message',
    });
  }

  const flushedQuota = flushedToolResultQuotaDiagnostic(input.error, { requireErrorStatus: true, nowMs: input.nowMs });
  if (!flushedQuota) return null;
  const category = classifyProviderLimitEvidence(flushedQuota.message);
  if (category !== 'usage_limit' && category !== 'rate_limit') return null;
  return buildClassification({
    selection,
    resetsAtMs: flushedQuota.resetsAtMs,
    retryAfterMs: flushedQuota.retryAfterMs,
    source: 'structured_provider_error',
  });
}

export function classifyAgyAssistantTurnFailure(params: Readonly<{ text: string; lastMessageText?: string; processEnv?: NodeJS.ProcessEnv }>): Error | null {
  // The server can emit its complete error chunk after earlier assistant text.
  // Segment reconciliation also admits a diagnostic split across transport chunks.
  const message = diagnostic(params.text) ?? diagnostic(params.lastMessageText);
  if (!message) return null;
  const selection = findConnectedServiceChildSelection(params.processEnv ?? process.env, 'antigravity');
  const classification = classifyAgyRuntimeQuotaFailure({ target: { agentId: 'agy' }, error: message, ...(selection ? { selection } : {}) });
  return classification ? Object.assign(new Error(message), { runtimeAuthClassification: classification }) : null;
}

/** Classify flushed tool-result QUOTA_EXHAUSTED failures emitted by agy-acp-server 1.5.0 when
 * Cloud Code returns HTTP 429 and leaves the localharness WebSocket poisoned. Marks the error
 * so the runtime retires the dead backend process before accepting another turn.
 */
export function classifyAgyToolResultTurnFailure(params: Readonly<{
  toolName: string;
  callId: string;
  result: unknown;
  isError?: boolean;
  processEnv?: NodeJS.ProcessEnv;
}>): Error | null {
  const resultRecord = record(params.result);
  const isFailedStatus = params.isError === true || resultRecord?.status === 'failed';
  if (!isFailedStatus || resultRecord?.status === 'completed') return null;
  if (hasShellToolOutputStructure(resultRecord) || hasShellToolOutputStructure(record(resultRecord?.error))) {
    return null;
  }
  const candidate = typeof params.result === 'string'
    ? params.result
    : resultRecord
      ? (text(resultRecord.error) ?? text(record(resultRecord.error)?.message) ?? text(resultRecord.message))
      : null;
  if (!candidate) return null;
  const flushedQuota = flushedToolResultQuotaDiagnostic(candidate, { requireErrorStatus: false });
  if (!flushedQuota) return null;
  const selection = findConnectedServiceChildSelection(params.processEnv ?? process.env, 'antigravity');
  const classification = classifyAgyRuntimeQuotaFailure({
    target: { agentId: 'agy' },
    error: flushedQuota.message,
    ...(selection ? { selection } : {}),
  });
  if (!classification) return null;
  return markAcpErrorRetireBackendProcess(
    Object.assign(new Error(flushedQuota.message), { runtimeAuthClassification: classification }),
  );
}

/** Report the accepted ACP failure occurrence; the daemon owns recovery. */
export async function reportAgyTurnFailure(params: Readonly<{ error: unknown; issue?: SessionRuntimeIssueV1 | null; sessionId: string | null; session: AcpRuntimeSessionClient; processEnv: NodeJS.ProcessEnv }>): Promise<void> {
  const selection = findConnectedServiceChildSelection(params.processEnv, 'antigravity');
  if (!selection || !params.sessionId) return;
  const classified = classifyAgyRuntimeQuotaFailure({ target: { agentId: 'agy' }, error: params.error, selection });
  const classification = classified && params.issue ? { ...classified, runtimeIssueFingerprint: buildUsageLimitIssueFingerprint(params.issue) } : classified;
  if (!classification) return;
  const report = await reportConnectedServiceRuntimeAuthFailureToDaemon({ sessionId: params.sessionId, classification, switchesThisTurn: 0, logPrefix: '[agy]' });
  if (report.report === null) logger.warn('[agy] Connected-account quota recovery could not reach the daemon');
  projectConnectedServiceRuntimeAuthRecoveryReport({ report, classification, sendGenericStatusMessage: (message) => {
    if (!params.session.sendSessionEvent) return false;
    params.session.sendSessionEvent({ type: 'message', message });
    return true;
  } });
}
