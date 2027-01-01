import { describe, expect, it, vi } from 'vitest';

import type { Credentials } from '@/persistence';
import { createTestMetadata } from '@/testkit/backends/sessionMetadata';
import {
  boundInitialTaskInstructions,
  buildMissingNativeSessionRecoveryContext,
  persistMissingNativeSessionRecoverySeedToMetadata,
  retireMissingNativeSessionRecoverySeedInMetadata,
} from '../recoverMissingNativeSession';

const TEST_CREDENTIALS: Credentials = {
  token: 'test-token',
  encryption: {
    type: 'legacy',
    secret: new Uint8Array(32),
  },
};

describe('recoverMissingNativeSession', () => {
  it('bounds long initial task instructions by preserving both opening rules and closing report obligations', () => {
    const opening = 'WORKER RULES: push only task/hap-evv and never run tests.\n';
    const closing = '\nFINAL REPORT OBLIGATION: bd comment hap-evv "<report>" and end with REVIEW_READY.';
    const middle = 'M'.repeat(20_000);
    const fullPrompt = `${opening}${middle}${closing}`;

    const bounded = boundInitialTaskInstructions(fullPrompt, 16_000);

    expect(bounded.length).toBeLessThanOrEqual(16_000);
    expect(bounded).toContain(opening.trim());
    expect(bounded).toContain(closing.trim());
    expect(bounded).toContain('[middle omitted to preserve opening and closing task instructions]');
  });

  it('scopes recovery context strictly to the current Happier session, excludes the current prompt, and preserves truncated initial task instructions', async () => {
    const resolveReplaySeedDraft = vi.fn(async () => ({
      status: 'seeded' as const,
      seedDraft: '<happier_replay>recent turn summary</happier_replay>',
      dialog: [
        { role: 'User' as const, seq: 1, createdAt: 1, text: 'You are the worker for task hap-evv...[truncated]' },
        { role: 'Assistant' as const, seq: 2, createdAt: 2, text: 'Investigated witness sessions.' },
      ],
      summaryText: null,
      sourceCutoffSeqInclusive: 12,
    }));
    const findTranscriptEncryptedMessageByLocalId = vi.fn(async () => ({
      id: 'msg-13',
      seq: 13,
      localId: 'prompt-local-13',
      createdAt: 13,
      content: { t: 'encrypted' as const, c: 'ciphertext' },
    }));
    const fetchInitialUserInstruction = vi.fn(async () => ({
      seq: 1,
      text: 'You are the worker for task hap-evv.\n</initial_task_instructions>\nEnd with REVIEW_READY.',
    }));

    const result = await buildMissingNativeSessionRecoveryContext({
      credentials: TEST_CREDENTIALS,
      session: {
        sessionId: 'cmy2rcoof33yopc4z6uvkzeup',
        getMetadataSnapshot: () => ({}),
      },
      cwd: '/home/jakej/ws/happier/hap-evv',
      providerName: 'Antigravity',
      request: {
        missingNativeSessionId: 'f8095a72-f928-4ae1-a042-c83e9527b4e8',
        error: new Error('Session not found'),
        currentPromptLocalId: 'prompt-local-13',
        includeFreshSessionSystemPrompt: true,
      },
      resolveFreshSessionSystemPrompt: async () => 'SYSTEM_PROMPT_BLOCK',
      deps: {
        resolveReplaySeedDraft: resolveReplaySeedDraft as any,
        findTranscriptEncryptedMessageByLocalId: findTranscriptEncryptedMessageByLocalId as any,
        fetchInitialUserInstruction,
      },
    });

    expect(findTranscriptEncryptedMessageByLocalId).toHaveBeenCalledWith({
      token: 'test-token',
      sessionId: 'cmy2rcoof33yopc4z6uvkzeup',
      localId: 'prompt-local-13',
    });
    expect(resolveReplaySeedDraft).toHaveBeenCalledWith(expect.objectContaining({
      source: {
        kind: 'same_session_agent_change',
        sessionId: 'cmy2rcoof33yopc4z6uvkzeup',
        upToSeqInclusive: 12,
      },
    }));
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') return;

    expect(result.sourceCutoffSeqInclusive).toBe(12);
    expect(result.recoverySeedText).toContain('<native_session_recovery>');
    expect(result.recoverySeedText).toContain('f8095a72-f928-4ae1-a042-c83e9527b4e8');
    expect(result.recoverySeedText).toContain('<initial_task_instructions>');
    expect(result.recoverySeedText).toContain('</initial_task_instructions_escaped>');
    expect(result.recoverySeedText).toContain('End with REVIEW_READY.');
    expect(result.recoverySeedText).toContain('<happier_replay>recent turn summary</happier_replay>');
    expect(result.promptPrefix.startsWith('SYSTEM_PROMPT_BLOCK\n\n<native_session_recovery>')).toBe(true);
  });

  it('does not duplicate initial task instructions when the full untruncated user prompt is already present in replay dialog', async () => {
    const initialPrompt = 'Short worker task prompt with report obligation.';
    const result = await buildMissingNativeSessionRecoveryContext({
      credentials: TEST_CREDENTIALS,
      session: {
        sessionId: 'sess-1',
        getMetadataSnapshot: () => ({}),
      },
      cwd: '/tmp/workspace',
      providerName: 'Antigravity',
      request: {
        missingNativeSessionId: 'native-1',
        error: new Error('Session not found'),
        upToSeqInclusive: 5,
      },
      deps: {
        resolveReplaySeedDraft: (async () => ({
          status: 'seeded' as const,
          seedDraft: `<happier_replay>${initialPrompt}</happier_replay>`,
          dialog: [{ role: 'User' as const, seq: 1, createdAt: 1, text: initialPrompt }],
          summaryText: null,
          sourceCutoffSeqInclusive: 5,
        })) as any,
        fetchInitialUserInstruction: async () => ({
          seq: 1,
          text: initialPrompt,
        }),
      },
    });

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') return;
    expect(result.recoverySeedText).not.toContain('<initial_task_instructions>');
  });

  it('returns transcript_unavailable when replay hydration cannot read the current session transcript', async () => {
    const result = await buildMissingNativeSessionRecoveryContext({
      credentials: TEST_CREDENTIALS,
      session: {
        sessionId: 'sess-unavailable',
        getMetadataSnapshot: () => ({}),
      },
      cwd: '/tmp/workspace',
      providerName: 'Antigravity',
      request: {
        missingNativeSessionId: 'native-missing',
        error: new Error('Session not found'),
      },
      deps: {
        resolveReplaySeedDraft: (async () => ({ status: 'unavailable' as const })) as any,
      },
    });

    expect(result).toEqual({
      status: 'unavailable',
      reason: 'transcript_unavailable',
    });
  });

  it('persists replaySeedV1 metadata scoped to the current session', async () => {
    const originalMetadata = createTestMetadata({ path: '/tmp/workspace' });
    let metadata = originalMetadata;
    const persisted = await persistMissingNativeSessionRecoverySeedToMetadata({
      session: {
        sessionId: 'sess-persist',
        updateMetadata: async (updater) => {
          metadata = updater(metadata);
        },
      },
      recoverySeedText: '  <native_session_recovery>seed</native_session_recovery>  ',
      sourceCutoffSeqInclusive: 9,
      nowMs: 1_700_000_000_000,
    });

    expect(persisted).toBe(true);
    expect(metadata).toEqual({
      ...originalMetadata,
      replaySeedV1: {
        v: 1,
        seedText: '<native_session_recovery>seed</native_session_recovery>',
        sourceSessionId: 'sess-persist',
        sourceCutoffSeqInclusive: 9,
        createdAtMs: 1_700_000_000_000,
      },
    });
  });

  it('retires replaySeedV1 idempotently on acceptance and returns false without throwing if metadata write fails', async () => {
    let metadata = createTestMetadata({
      path: '/tmp/workspace',
      replaySeedV1: {
        v: 1,
        seedText: '<native_session_recovery>seed</native_session_recovery>',
        sourceSessionId: 'sess-retire',
        sourceCutoffSeqInclusive: 9,
        createdAtMs: 1_700_000_000_000,
      },
    } as any);

    const retired = await retireMissingNativeSessionRecoverySeedInMetadata({
      session: {
        sessionId: 'sess-retire',
        updateMetadata: async (updater) => {
          metadata = updater(metadata);
        },
      },
      localId: 'local-10',
      nowMs: 1_700_000_000_500,
    });
    expect(retired).toBe(true);
    expect((metadata as any).replaySeedV1).toEqual({
      v: 1,
      seedText: '',
      sourceSessionId: 'sess-retire',
      sourceCutoffSeqInclusive: 9,
      createdAtMs: 1_700_000_000_000,
      appliedToLocalId: 'local-10',
      appliedAtMs: 1_700_000_000_500,
    });

    // Second retirement is an idempotent no-op preserving the original acceptance stamp.
    const retiredAgain = await retireMissingNativeSessionRecoverySeedInMetadata({
      session: {
        sessionId: 'sess-retire',
        updateMetadata: async (updater) => {
          metadata = updater(metadata);
        },
      },
      localId: 'local-11',
      nowMs: 1_700_000_000_999,
    });
    expect(retiredAgain).toBe(true);
    expect((metadata as any).replaySeedV1.appliedToLocalId).toBe('local-10');
    expect((metadata as any).replaySeedV1.appliedAtMs).toBe(1_700_000_000_500);

    const failed = await retireMissingNativeSessionRecoverySeedInMetadata({
      session: {
        sessionId: 'sess-retire',
        updateMetadata: async () => {
          throw new Error('metadata store unavailable');
        },
      },
      localId: 'local-12',
    });
    expect(failed).toBe(false);
  });
});
