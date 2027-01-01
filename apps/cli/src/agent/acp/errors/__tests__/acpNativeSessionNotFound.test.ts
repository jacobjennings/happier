import { describe, expect, it } from 'vitest';

import { PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE } from '@happier-dev/protocol';
import {
  attachAcpNativeSessionNotFoundMetadata,
  buildAcpNativeSessionNotFoundPreview,
  detectAcpNativeSessionNotFound,
  isPreEffectMissingNativeSessionError,
  matchesExpectedNativeSessionId,
  readAcpNativeSessionNotFoundDetails,
} from '../acpNativeSessionNotFound';

describe('acpNativeSessionNotFound', () => {
  it('detects exact Antigravity live-session eviction (-32603 Session not found: <id>)', () => {
    const nativeSessionId = 'f8095a72-f928-4ae1-a042-c83e9527b4e8';
    const error = Object.assign(new Error(`Internal error: Session not found: ${nativeSessionId}`), {
      code: -32603,
      data: {
        details: `Session not found: ${nativeSessionId}`,
      },
    });

    expect(detectAcpNativeSessionNotFound(error)).toEqual({
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'live_session',
      rpcCode: -32603,
      sessionId: nativeSessionId,
    });
  });

  it('detects exact Antigravity stored-session absence (-32002 Session not found in the current GEMINI_HOME)', () => {
    const nativeSessionId = '9cabd870-b34b-40d8-8b3b-65e14e845bea';
    const error = Object.assign(new Error('Session not found in the current GEMINI_HOME'), {
      code: -32002,
      data: {
        sessionId: nativeSessionId,
        geminiHome: '/tmp/isolated-gemini-home',
        expectedPath: `/tmp/isolated-gemini-home/antigravity-acp/conversations/${nativeSessionId}.db`,
        details: "No session with this ID exists under GEMINI_HOME ('/tmp/isolated-gemini-home').",
      },
    });

    expect(detectAcpNativeSessionNotFound(error)).toEqual({
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'stored_session',
      rpcCode: -32002,
      sessionId: nativeSessionId,
    });
  });

  it('walks bounded .cause chains and preserves rejectedBeforeEffect metadata', () => {
    const nativeSessionId = '411c371a-ce3c-4bc8-9855-668a583599dc';
    const leaf = attachAcpNativeSessionNotFoundMetadata(
      Object.assign(new Error(`Internal error: Session not found: ${nativeSessionId}`), { code: -32603 }),
      {
        code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
        scope: 'live_session',
        rpcCode: -32603,
        sessionId: nativeSessionId,
        rejectedBeforeEffect: true,
      },
    );
    const wrapped = new Error('ACP prompt submission failed');
    (wrapped as Error & { cause?: unknown }).cause = leaf;

    expect(readAcpNativeSessionNotFoundDetails(wrapped)).toEqual({
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'live_session',
      rpcCode: -32603,
      sessionId: nativeSessionId,
      rejectedBeforeEffect: true,
    });
    expect(isPreEffectMissingNativeSessionError(wrapped, nativeSessionId)).toBe(true);
    expect(isPreEffectMissingNativeSessionError(wrapped, 'different-session-id')).toBe(false);
  });

  it('refuses pre-effect replay when rejectedBeforeEffect is absent or false', () => {
    const nativeSessionId = '745ad58c-5eae-4ef3-9eca-3f8f63ea1188';
    const ambiguous = Object.assign(new Error(`Internal error: Session not found: ${nativeSessionId}`), {
      code: -32603,
      data: { details: `Session not found: ${nativeSessionId}` },
    });
    const postEffect = attachAcpNativeSessionNotFoundMetadata(new Error('late error'), {
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'live_session',
      rpcCode: -32603,
      sessionId: nativeSessionId,
      rejectedBeforeEffect: false,
    });

    expect(isPreEffectMissingNativeSessionError(ambiguous, nativeSessionId)).toBe(false);
    expect(isPreEffectMissingNativeSessionError(postEffect, nativeSessionId)).toBe(false);
  });

  it('supports non-extensible error objects when attaching metadata', () => {
    const frozen = Object.preventExtensions(new Error('frozen error'));
    const annotated = attachAcpNativeSessionNotFoundMetadata(frozen, {
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'stored_session',
      rpcCode: -32002,
      sessionId: 'abc-123',
      rejectedBeforeEffect: true,
    });

    expect(annotated).not.toBe(frozen);
    expect(readAcpNativeSessionNotFoundDetails(annotated)).toEqual({
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'stored_session',
      rpcCode: -32002,
      sessionId: 'abc-123',
      rejectedBeforeEffect: true,
    });
  });

  it('does not misclassify quota, auth, model-not-found, generic -32603, or archived Happier sessions', () => {
    const nonMatchingErrors: unknown[] = [
      Object.assign(new Error('Usage Limit Reached'), { code: -32603, data: { details: 'Usage Limit Reached' } }),
      Object.assign(new Error('Request failed with status code 401'), { code: -32603 }),
      Object.assign(new Error('Internal error: Model not found: gemini-3'), { code: -32603, data: { details: 'Model not found: gemini-3' } }),
      Object.assign(new Error('Internal error: Prompt already in progress'), { code: -32603, data: { details: 'Prompt already in progress' } }),
      Object.assign(new Error('Resource not found'), { code: -32002, data: { details: 'File not found on disk' } }),
      new Error('Session not found: cmy2yy8ro3zrupc4z8e45o6g8 (archived Happier session)'),
      Object.assign(new Error('Agent connection was lost and could not be re-established'), { code: -32603 }),
    ];

    for (const candidate of nonMatchingErrors) {
      expect(detectAcpNativeSessionNotFound(candidate)).toBeNull();
      expect(readAcpNativeSessionNotFoundDetails(candidate)).toBeNull();
    }
  });

  it('builds sanitized previews and validates expected session IDs safely', () => {
    expect(buildAcpNativeSessionNotFoundPreview('f8095a72-f928-4ae1-a042-c83e9527b4e8'))
      .toBe('Provider native session not found: f8095a72-f928-4ae1-a042-c83e9527b4e8');
    expect(buildAcpNativeSessionNotFoundPreview('contains spaces /path/leak'))
      .toBe('Provider native session not found');
    expect(buildAcpNativeSessionNotFoundPreview(null))
      .toBe('Provider native session not found');

    expect(matchesExpectedNativeSessionId({
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'live_session',
      rpcCode: -32603,
      sessionId: 'abc-123',
    }, 'abc-123')).toBe(true);
    expect(matchesExpectedNativeSessionId({
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'live_session',
      rpcCode: -32603,
      sessionId: null,
    }, 'abc-123')).toBe(true);
    expect(matchesExpectedNativeSessionId({
      code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
      scope: 'live_session',
      rpcCode: -32603,
      sessionId: 'abc-123',
    }, null)).toBe(false);
  });
});
