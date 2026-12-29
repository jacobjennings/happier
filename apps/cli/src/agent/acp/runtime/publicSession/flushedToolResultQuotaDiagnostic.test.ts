import { describe, expect, it } from 'vitest';

import { createAcpToolUpdatePolicy } from './acpToolUpdatePolicy';
import {
  classifyFlushedToolResultQuotaExhausted,
  createFlushedToolResultQuotaTracker,
  hasPreTruncationShellOutputMetadata,
  parseQuotaResetDelayMs,
  parseQuotaResetTimestampMs,
} from './flushedToolResultQuotaDiagnostic';

describe('flushedToolResultQuotaDiagnostic', () => {
  it('parses strict RFC3339 quotaResetTimeStamp values and rejects malformed calendar dates', () => {
    expect(parseQuotaResetTimestampMs('2026-12-28T23:45:10Z')).toBe(Date.parse('2026-12-28T23:45:10Z'));
    expect(parseQuotaResetTimestampMs('2026-12-28T17:45:10.500-06:00')).toBe(
      Date.parse('2026-12-28T23:45:10.500Z'),
    );
    expect(parseQuotaResetTimestampMs('2026-02-29T12:00:00Z')).toBeNull();
    expect(parseQuotaResetTimestampMs('2026-12-28 23:45:10')).toBeNull();
    expect(parseQuotaResetTimestampMs('not-a-timestamp')).toBeNull();
  });

  it('parses strict Go duration quotaResetDelay strings across multi-segment units', () => {
    expect(parseQuotaResetDelayMs('42s')).toBe(42_000);
    expect(parseQuotaResetDelayMs('1h2m3.5s')).toBe(3_723_500);
    expect(parseQuotaResetDelayMs('250ms')).toBe(250);
    expect(parseQuotaResetDelayMs('500us')).toBe(1);
    expect(parseQuotaResetDelayMs('500µs')).toBe(1);
    expect(parseQuotaResetDelayMs('0s')).toBeNull();
    expect(parseQuotaResetDelayMs('-5s')).toBeNull();
    expect(parseQuotaResetDelayMs('10d')).toBeNull();
    expect(parseQuotaResetDelayMs('')).toBeNull();
  });

  it('classifies Antigravity 1.5.0 flushed failed tool-result QUOTA_EXHAUSTED with exact reset timing', () => {
    const nowMs = Date.parse('2026-12-28T22:00:00Z');
    const resetIso = '2026-12-28T23:30:00Z';
    const rawUpdate = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-quota-1',
      status: 'failed',
      rawOutput: {
        error: `RESOURCE_EXHAUSTED: QUOTA_EXHAUSTED {"quotaResetTimeStamp":"${resetIso}","quotaResetDelay":"1h30m0s"}`,
      },
    };

    const match = classifyFlushedToolResultQuotaExhausted({ update: rawUpdate, nowMs });
    expect(match).toEqual({
      resetsAtMs: Date.parse(resetIso),
      retryAfterMs: 5_400_000,
    });
  });

  it('derives resetsAtMs from quotaResetDelay when quotaResetTimeStamp is absent', () => {
    const nowMs = Date.parse('2026-12-28T22:00:00Z');
    const match = classifyFlushedToolResultQuotaExhausted({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-quota-delay',
        status: 'failed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'HTTP 429 Too Many Requests: QUOTA_EXHAUSTED quotaResetDelay: 2m30s',
            },
          },
        ],
      },
      nowMs,
    });

    expect(match).toEqual({
      resetsAtMs: nowMs + 150_000,
      retryAfterMs: 150_000,
    });
  });

  it('ignores non-failed tool updates and non-quota tool errors', () => {
    expect(classifyFlushedToolResultQuotaExhausted({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-completed',
        status: 'completed',
        rawOutput: { text: 'QUOTA_EXHAUSTED quotaResetDelay: 10s' },
      },
    })).toBeNull();

    expect(classifyFlushedToolResultQuotaExhausted({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-in-progress',
        status: 'in_progress',
        rawOutput: { text: 'QUOTA_EXHAUSTED quotaResetDelay: 10s' },
      },
    })).toBeNull();

    expect(classifyFlushedToolResultQuotaExhausted({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-other-error',
        status: 'failed',
        rawOutput: { error: 'ENOENT: file not found' },
      },
    })).toBeNull();
  });

  it('excludes failed shell-output tool updates even when shell metadata would be lost after truncation', () => {
    const rawShellFailure = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'shell-call-1',
      status: 'failed',
      rawOutput: {
        stdout: 'QUOTA_EXHAUSTED {"quotaResetDelay":"15s"} ' + 'x'.repeat(2_000),
        exit_code: 1,
      },
    };

    expect(hasPreTruncationShellOutputMetadata(rawShellFailure)).toBe(true);
    expect(classifyFlushedToolResultQuotaExhausted({ update: rawShellFailure })).toBeNull();

    const policy = createAcpToolUpdatePolicy({ maxStringChars: 128 });
    const truncated = policy.prepare(rawShellFailure);
    expect(truncated).not.toBeNull();

    const tracker = createFlushedToolResultQuotaTracker();
    tracker.observeRawToolUpdate(rawShellFailure);
    expect(tracker.getMatch()).toBeNull();
  });

  it('excludes shell tool calls tainted on an earlier update before the terminal failed update arrives', () => {
    const tracker = createFlushedToolResultQuotaTracker();
    tracker.observeRawToolUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'shell-stream-1',
      status: 'in_progress',
      _meta: { terminal_output: { data: 'running...' } },
    });
    tracker.observeRawToolUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'shell-stream-1',
      status: 'failed',
      rawOutput: { error: 'QUOTA_EXHAUSTED quotaResetDelay: 30s' },
    });

    expect(tracker.getMatch()).toBeNull();
  });
});
