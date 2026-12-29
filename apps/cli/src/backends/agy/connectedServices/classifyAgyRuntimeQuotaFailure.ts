import { buildUsageLimitIssueFingerprint, ConnectedServiceCredentialRevisionV1Schema, type SessionRuntimeIssueV1 } from '@happier-dev/protocol';
import { classifyProviderLimitEvidence, parseCompactDurationMs, parseProviderTimestampMs } from '@/daemon/connectedServices/quotas/normalization';
import type { ConnectedServiceRuntimeFailureInput, ConnectedServiceRuntimeFailureClassification } from '@/daemon/connectedServices/runtimeAuth/types';
import type { AcpRuntimeSessionClient } from '@/agent/acp/sessionClient';
import { markAcpErrorRetireBackendProcess } from '@/agent/acp/errors/acpTurnStallError';
import { findConnectedServiceChildSelection } from '@/daemon/connectedServices/connectedServiceChildEnvironment';
import { reportConnectedServiceRuntimeAuthFailureToDaemon } from '@/daemon/connectedServices/runtimeAuth/reportConnectedServiceRuntimeAuthFailureToDaemon';
import { projectConnectedServiceRuntimeAuthRecoveryReport } from '@/daemon/connectedServices/runtimeAuth/projection/connectedServiceRuntimeAuthRecoverySessionEvent';
import { sanitizeConnectedServiceRuntimeFailureClassification } from '@/daemon/connectedServices/runtimeAuth/sanitizeConnectedServiceRuntimeFailureClassification';
import { logger } from '@/ui/logger';

function record(value: unknown): Record<string, unknown> | null { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function text(value: unknown): string | null { return typeof value === 'string' && value.trim() ? value.trim() : null; }

const SHELL_TOOL_OUTPUT_KEYS = [
  'commandLine', 'exit_code', 'exitCode', 'combined_output', 'combinedOutput',
  'formatted_output', 'stdout', 'stdoutChunk', 'stderrChunk', 'workingDir',
] as const;

const HARNESS_TERMINATED_PREFIX = /^Agent execution terminated due to error\b/u;
const QUOTA_EXHAUSTED_REASON = /\breason"?\s*[:=]\s*"?QUOTA_EXHAUSTED(?=$|["\s,}\]])/u;
const RESET_TIMESTAMP_FIELD = /\bquotaResetTimeStamp"?\s*[:=]\s*"?([^\s\]",}]+)"?/u;
const RESET_DELAY_FIELD = /\bquotaResetDelay"?\s*[:=]\s*"?([^\s\]",}]+)"?/u;
const RFC3339_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const OBSERVED_QUOTA_DURATION = /^(?:\d+(?:\.\d+)?(?:ms|h|m|s))+$/u;

function hasShellToolOutputStructure(value: Record<string, unknown> | null): boolean {
  if (!value) return false;
  // The provider's flush duplicates its diagnostic in stderr without a process exit record.
  return value._stream === true || SHELL_TOOL_OUTPUT_KEYS.some((key) => key in value);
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

function readFlushedQuotaTiming(value: unknown, nowMs: number): Readonly<{
  resetsAtMs: number | null;
  retryAfterMs: number | null;
}> | null {
  const payload = record(value);
  const nestedError = record(payload?.error);
  if (hasShellToolOutputStructure(payload) || hasShellToolOutputStructure(nestedError)) return null;
  if (payload?.status === 'completed' || payload?.status === 'cancelled') return null;
  const message = text(value) ?? text(payload?.error) ?? text(nestedError?.message) ?? text(payload?.message);
  if (!message || !HARNESS_TERMINATED_PREFIX.test(message) || !QUOTA_EXHAUSTED_REASON.test(message)) return null;

  const timestamp = RESET_TIMESTAMP_FIELD.exec(message)?.[1];
  const delay = RESET_DELAY_FIELD.exec(message)?.[1];
  const resetAt = timestamp && RFC3339_TIMESTAMP.test(timestamp) ? parseProviderTimestampMs(timestamp) : null;
  const delayMs = delay && OBSERVED_QUOTA_DURATION.test(delay) ? parseCompactDurationMs(delay) : null;
  const delayIsFinite = delayMs !== null && Number.isSafeInteger(nowMs + delayMs);
  return {
    resetsAtMs: resetAt ?? (delayIsFinite ? nowMs + delayMs : null),
    retryAfterMs: delayIsFinite ? delayMs : (resetAt === null ? null : Math.max(0, resetAt - nowMs)),
  };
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

  const flushedQuota = readFlushedQuotaTiming(input.error, input.nowMs ?? Date.now());
  return flushedQuota
    ? buildClassification({ selection, ...flushedQuota, source: 'structured_provider_error' })
    : null;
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
  result: unknown;
  rawFailureOutput?: unknown;
  isError?: boolean;
  processEnv?: NodeJS.ProcessEnv;
}>): Error | null {
  const status = record(params.result)?.status;
  if (status === 'completed' || status === 'cancelled' || (status !== 'failed' && params.isError !== true)) return null;
  const quota = readFlushedQuotaTiming(params.rawFailureOutput ?? params.result, Date.now());
  if (!quota) return null;
  const selection = findConnectedServiceChildSelection(params.processEnv ?? process.env, 'antigravity');
  const classification = buildClassification({
    selection: record(selection),
    ...quota,
    source: 'structured_provider_error',
  });
  return markAcpErrorRetireBackendProcess(
    Object.assign(new Error('Antigravity usage limit reached'), { runtimeAuthClassification: classification }),
  );
}

/** Report the accepted ACP failure occurrence; the daemon owns recovery. */
export async function reportAgyTurnFailure(params: Readonly<{ error: unknown; issue?: SessionRuntimeIssueV1 | null; sessionId: string | null; session: AcpRuntimeSessionClient; processEnv: NodeJS.ProcessEnv }>): Promise<void> {
  const selection = findConnectedServiceChildSelection(params.processEnv, 'antigravity');
  if (!selection || !params.sessionId) return;
  const classified = sanitizeConnectedServiceRuntimeFailureClassification(record(params.error)?.runtimeAuthClassification)
    ?? classifyAgyRuntimeQuotaFailure({ target: { agentId: 'agy' }, error: params.error, selection });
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
