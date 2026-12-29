import { classifyProviderLimitEvidence } from '@/daemon/connectedServices/quotas/normalization';

const FLUSHED_AGENT_ERROR_PREFIX_RE = /^Agent execution terminated due to error\b/u;
const EXPLICIT_QUOTA_EXHAUSTED_REASON_RE = /\breason\s*[:=]\s*"?QUOTA_EXHAUSTED"?/u;
const RESOURCE_EXHAUSTED_RE = /\bRESOURCE_EXHAUSTED\b/u;
const QUOTA_EXHAUSTED_RE = /\bQUOTA_EXHAUSTED\b/u;
const STRUCTURED_QUOTA_CONTEXT_RE = /\b429\b|google\.rpc\.ErrorInfo|\bquotaReset(?:TimeStamp|Delay)\b/u;

const QUOTA_RESET_TIMESTAMP_FIELD_RE = /\bquotaResetTimeStamp\s*[:=]\s*"?([^\s\]",}]+)"?/u;
const QUOTA_RESET_DELAY_FIELD_RE = /\bquotaResetDelay\s*[:=]\s*"?([^\s\]",}]+)"?/u;

const STRICT_RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/u;
const STRICT_GO_DURATION_RE = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+$/u;
const GO_DURATION_SEGMENT_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/gu;

const GO_DURATION_UNIT_MS: Readonly<Record<string, number>> = Object.freeze({
  ns: 1e-6,
  us: 1e-3,
  'µs': 1e-3,
  'μs': 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
});

const SHELL_OUTPUT_FIELD_KEYS = [
  'exit_code',
  'exitCode',
  'combined_output',
  'combinedOutput',
  'stdout',
  'stderr',
  'stdoutChunk',
  'stderrChunk',
] as const;

const NON_FAILED_TOOL_STATUSES = new Set([
  'completed',
  'in_progress',
  'pending',
  'cancelled',
  'canceled',
]);

export type FlushedToolResultQuotaExhaustedMatch = Readonly<{
  limitCategory: 'usage_limit';
  resetsAtMs: number | null;
  retryAfterMs: number | null;
}>;

export type FlushedToolResultQuotaTracker = Readonly<{
  observeRawToolUpdate(update: unknown, nowMs?: number): FlushedToolResultQuotaExhaustedMatch | null;
  getMatch(): FlushedToolResultQuotaExhaustedMatch | null;
}>;

function readRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Readonly<Record<string, unknown>>;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\r\n/g, '\n').trim();
  return normalized.length > 0 ? normalized : null;
}

function hasShellOutputKeysOnRecord(record: Readonly<Record<string, unknown>> | null): boolean {
  if (!record) return false;
  if (record._stream === true) return true;
  for (const key of SHELL_OUTPUT_FIELD_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      return true;
    }
  }
  return false;
}

export function hasPreTruncationShellOutputMetadata(update: unknown): boolean {
  const record = readRecord(update);
  if (!record) return false;

  for (const metaKey of ['meta', '_meta'] as const) {
    const meta = readRecord(record[metaKey]);
    if (
      meta
      && (
        (meta.terminal_output !== undefined && meta.terminal_output !== null)
        || (meta.terminal_exit !== undefined && meta.terminal_exit !== null)
      )
    ) {
      return true;
    }
  }

  if (hasShellOutputKeysOnRecord(record)) return true;

  for (const field of ['rawOutput', 'output', 'result', 'error'] as const) {
    const candidate = readRecord(record[field]);
    if (!candidate) continue;
    if (hasShellOutputKeysOnRecord(candidate)) return true;
    if (hasShellOutputKeysOnRecord(readRecord(candidate.error))) return true;
  }

  return false;
}

function extractTextFromValue(value: unknown, depth = 0): string | null {
  if (depth > 3 || value == null) return null;
  const direct = readNonEmptyString(value);
  if (direct) return direct;

  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const itemRecord = readRecord(item);
      if (!itemRecord) continue;
      if (itemRecord.type === 'text') {
        const text = readNonEmptyString(itemRecord.text);
        if (text) parts.push(text);
        continue;
      }
      if (itemRecord.type === 'content') {
        const nested = readRecord(itemRecord.content);
        if (nested?.type === 'text') {
          const text = readNonEmptyString(nested.text);
          if (text) parts.push(text);
        }
      }
    }
    const joined = parts.join('\n').trim();
    return joined.length > 0 ? joined : null;
  }

  const record = readRecord(value);
  if (!record) return null;

  for (const key of ['error', 'message', 'output', 'text', 'content'] as const) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const extracted = extractTextFromValue(record[key], depth + 1);
    if (extracted) return extracted;
  }

  return null;
}

function extractRawToolFailureText(record: Readonly<Record<string, unknown>>): string | null {
  for (const field of ['rawOutput', 'output', 'result', 'error', 'content'] as const) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) continue;
    const text = extractTextFromValue(record[field]);
    if (text) return text;
  }
  return null;
}

export function parseQuotaResetTimestampMs(text: string): number | null {
  const fieldMatch = QUOTA_RESET_TIMESTAMP_FIELD_RE.exec(text);
  const raw = fieldMatch?.[1];
  if (!raw) return null;

  const rfcMatch = STRICT_RFC3339_RE.exec(raw);
  if (!rfcMatch) return null;

  const year = Number(rfcMatch[1]);
  const month = Number(rfcMatch[2]);
  const day = Number(rfcMatch[3]);
  const hour = Number(rfcMatch[4]);
  const minute = Number(rfcMatch[5]);
  const second = Number(rfcMatch[6]);
  if (
    month < 1 || month > 12
    || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59
  ) {
    return null;
  }
  if (rfcMatch[7] !== undefined) {
    const offsetHour = Number(rfcMatch[8]);
    const offsetMinute = Number(rfcMatch[9]);
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }

  // Reject impossible calendar dates (e.g. 2026-02-30) that Date.parse might normalize.
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year
    || calendarCheck.getUTCMonth() !== month - 1
    || calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  const parsedMs = Date.parse(raw);
  return Number.isFinite(parsedMs) ? Math.trunc(parsedMs) : null;
}

export function parseQuotaResetDelayMs(text: string): number | null {
  const fieldMatch = QUOTA_RESET_DELAY_FIELD_RE.exec(text);
  const raw = fieldMatch?.[1];
  if (!raw || !STRICT_GO_DURATION_RE.test(raw)) return null;

  let totalMs = 0;
  let matchedSegments = 0;
  GO_DURATION_SEGMENT_RE.lastIndex = 0;
  let segmentMatch: RegExpExecArray | null;
  while ((segmentMatch = GO_DURATION_SEGMENT_RE.exec(raw)) !== null) {
    const amount = Number(segmentMatch[1]);
    const unit = segmentMatch[2];
    const multiplier = unit ? GO_DURATION_UNIT_MS[unit] : undefined;
    if (!Number.isFinite(amount) || multiplier === undefined) return null;
    totalMs += amount * multiplier;
    matchedSegments += 1;
  }

  if (matchedSegments === 0 || !Number.isFinite(totalMs) || totalMs <= 0) return null;
  const rounded = Math.round(totalMs);
  return rounded > 0 ? rounded : null;
}

function isTerminalFailedToolUpdate(record: Readonly<Record<string, unknown>>): boolean {
  const rawStatus = typeof record.status === 'string' ? record.status.trim().toLowerCase() : null;
  if (rawStatus !== null) {
    if (NON_FAILED_TOOL_STATUSES.has(rawStatus)) return false;
    return rawStatus === 'failed';
  }
  return record.isError === true;
}

export function classifyFlushedToolResultQuotaExhausted(params: Readonly<{
  update: unknown;
  priorShellOutputObserved?: boolean;
  nowMs?: number;
}>): FlushedToolResultQuotaExhaustedMatch | null {
  const record = readRecord(params.update);
  if (!record) return null;
  if (!isTerminalFailedToolUpdate(record)) return null;
  if (params.priorShellOutputObserved === true || hasPreTruncationShellOutputMetadata(record)) {
    return null;
  }

  const text = extractRawToolFailureText(record);
  if (!text) return null;
  if (!FLUSHED_AGENT_ERROR_PREFIX_RE.test(text)) return null;

  const hasExplicitQuotaReason = EXPLICIT_QUOTA_EXHAUSTED_REASON_RE.test(text);
  const hasStructuredResourceExhausted =
    RESOURCE_EXHAUSTED_RE.test(text)
    && QUOTA_EXHAUSTED_RE.test(text)
    && STRUCTURED_QUOTA_CONTEXT_RE.test(text);
  if (!hasExplicitQuotaReason && !hasStructuredResourceExhausted) {
    return null;
  }

  const evidence = classifyProviderLimitEvidence(text);
  if (evidence.category !== 'usage_limit' && evidence.category !== 'rate_limit') {
    return null;
  }

  const nowMs = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs)
    ? Math.trunc(params.nowMs)
    : Date.now();
  const parsedTimestampMs = parseQuotaResetTimestampMs(text);
  const parsedDelayMs = parseQuotaResetDelayMs(text);
  const resetsAtMs = parsedTimestampMs
    ?? (parsedDelayMs !== null ? Math.trunc(nowMs + parsedDelayMs) : null);
  const retryAfterMs = parsedDelayMs
    ?? (parsedTimestampMs !== null && parsedTimestampMs >= nowMs
      ? Math.trunc(parsedTimestampMs - nowMs)
      : null);

  return Object.freeze({
    limitCategory: 'usage_limit',
    resetsAtMs,
    retryAfterMs,
  });
}

export function createFlushedToolResultQuotaTracker(): FlushedToolResultQuotaTracker {
  const shellTaintedToolCallIds = new Set<string>();
  let matched: FlushedToolResultQuotaExhaustedMatch | null = null;

  return Object.freeze({
    observeRawToolUpdate(update: unknown, nowMs?: number): FlushedToolResultQuotaExhaustedMatch | null {
      const record = readRecord(update);
      if (!record) return null;
      const toolCallId = typeof record.toolCallId === 'string' && record.toolCallId.trim().length > 0
        ? record.toolCallId.trim()
        : null;
      const shellMetaNow = hasPreTruncationShellOutputMetadata(record);
      if (shellMetaNow && toolCallId) {
        shellTaintedToolCallIds.add(toolCallId);
      }
      if (matched) return matched;
      const priorShellOutputObserved = toolCallId !== null && shellTaintedToolCallIds.has(toolCallId);
      const classification = classifyFlushedToolResultQuotaExhausted({
        update: record,
        priorShellOutputObserved,
        ...(nowMs === undefined ? {} : { nowMs }),
      });
      if (classification) {
        matched = classification;
      }
      return classification;
    },
    getMatch(): FlushedToolResultQuotaExhaustedMatch | null {
      return matched;
    },
  });
}
