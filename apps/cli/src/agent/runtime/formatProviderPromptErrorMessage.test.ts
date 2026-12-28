import { describe, expect, it } from 'vitest';

import { formatProviderPromptErrorMessage } from './formatProviderPromptErrorMessage';

describe('formatProviderPromptErrorMessage', () => {
  it('formats provider prompt errors without publishing local stack frames', () => {
    const error = new Error('OpenCode HTTP GET http://127.0.0.1:51235/session/ses_123 failed: 404 Not Found');
    error.stack = [
      `Error: ${error.message}`,
      '    at fetchJson (/Users/leeroy/Documents/Development/happier/remote-dev/apps/cli/src/backends/opencode/server/client.ts:107:11)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)',
    ].join('\n');

    const formatted = formatProviderPromptErrorMessage(error);

    expect(formatted).toContain('Error: OpenCode HTTP GET http://127.0.0.1:51235/session/ses_123 failed: 404 Not Found');
    expect(formatted).not.toContain('/Users/leeroy');
    expect(formatted).not.toContain('client.ts:107');
    expect(formatted).not.toContain('processTicksAndRejections');
  });

  it('redacts provider prompt error summaries before surfacing them', () => {
    const formatted = formatProviderPromptErrorMessage({
      message: 'Authorization: Bearer provider-secret-token',
      error: new Error('refresh_token=provider-refresh-token'),
    });

    expect(formatted).toContain('[REDACTED]');
    expect(formatted).not.toContain('provider-secret-token');
    expect(formatted).not.toContain('provider-refresh-token');
    expect(formatted).not.toContain('stack');
  });

  it('formats ACP missing-native-session errors with the Error prefix and sanitized preview', () => {
    const nativeSessionId = '745ad58c-5eae-4ef3-9eca-3f8f63ea1188';
    const error = Object.assign(new Error('Session not found in the current GEMINI_HOME'), {
      code: -32002,
      data: {
        sessionId: nativeSessionId,
        geminiHome: '/tmp/isolated-gemini-home',
        expectedPath: `/tmp/isolated-gemini-home/antigravity-acp/conversations/${nativeSessionId}.db`,
        details: "No session with this ID exists under GEMINI_HOME ('/tmp/isolated-gemini-home').",
      },
    });

    const formatted = formatProviderPromptErrorMessage(error);

    expect(formatted).toBe(`Error: Provider native session not found: ${nativeSessionId}`);
    expect(formatted).not.toContain('isolated-gemini-home');
    expect(formatted).not.toContain('.db');
  });

  it('adds an auth hint for a contextual HTTP 401 failure', () => {
    expect(formatProviderPromptErrorMessage(
      new Error('Request failed with status code 401'),
      { authHint: 'Run provider login.' },
    )).toContain('\n\nRun provider login.');
  });

  it('does not add an auth hint for an incidental 401 identifier', () => {
    expect(formatProviderPromptErrorMessage(
      new Error('[agy-acp] WARN: failed to decode gen_metadata 401: cant skip wire type 6'),
      { authHint: 'Run provider login.' },
    )).not.toContain('Run provider login.');
  });
});
