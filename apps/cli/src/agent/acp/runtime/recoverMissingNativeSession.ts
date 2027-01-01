import {
  readDisplayableSessionWorkStateV1,
  readSessionRollbackRangesV1FromMetadata,
} from '@happier-dev/protocol';
import { fitHappierReplaySeedWithinTotalBudget } from '@happier-dev/agents';

import { isAuthenticationError } from '@/api/client/httpStatusError';
import { findTranscriptEncryptedMessageByLocalId } from '@/api/session/transcriptMessageLookup';
import type { Metadata } from '@/api/types';
import { configuration } from '@/configuration';
import type { Credentials } from '@/persistence';
import { readSafeAcpNativeSessionId } from '@/agent/acp/errors/acpNativeSessionNotFound';
import { createReplaySeedV1ConsumeUpdater } from '@/agent/runtime/replaySeed/replaySeedV1';
import { decryptTranscriptReplaySlice } from '@/session/replay/decryptTranscriptReplaySlice';
import { fetchEncryptedTranscriptMessagesPage } from '@/session/replay/fetchEncryptedTranscriptMessages';
import { resolveReplaySeedDraft } from '@/session/replay/resolveReplaySeedDraft';
import {
  resolveSessionEncryptionContextFromCredentials,
  tryDecryptSessionMetadata,
} from '@/session/transport/encryption/sessionEncryptionContext';
import { fetchSessionByIdCompat } from '@/session/transport/http/sessionsHttp';
import { logger } from '@/ui/logger';

const INITIAL_TASK_INSTRUCTIONS_MAX_CHARS = 16_000;
const INITIAL_TASK_INSTRUCTIONS_OMISSION_MARKER =
  '\n\n...[middle omitted to preserve opening and closing task instructions]...\n\n';

export type MissingNativeSessionRecoveryRequest = Readonly<{
  missingNativeSessionId: string;
  error: unknown;
  upToSeqInclusive?: number;
  currentPromptLocalId?: string | null;
  includeFreshSessionSystemPrompt?: boolean;
}>;

export type MissingNativeSessionRecoveryResult =
  | Readonly<{
      status: 'ready';
      recoverySeedText: string;
      promptPrefix: string;
      sourceCutoffSeqInclusive: number;
    }>
  | Readonly<{
      status: 'unavailable';
      reason: 'strict_native_return' | 'transcript_unavailable' | 'recovery_failed';
    }>;

export type RecoverMissingNativeSessionFn = (
  request: MissingNativeSessionRecoveryRequest,
) => Promise<MissingNativeSessionRecoveryResult>;

type RecoverySessionLike = Readonly<{
  sessionId: string;
  getMetadataSnapshot?: () => Record<string, unknown> | null | undefined;
  updateMetadata?: (updater: (metadata: Metadata) => Metadata) => void | Promise<void>;
}>;

function isWithinRollbackRange(
  seq: unknown,
  ranges: ReadonlyArray<Readonly<{ startSeqInclusive: number; endSeqInclusive: number }>>,
): boolean {
  if (typeof seq !== 'number' || !Number.isFinite(seq)) return false;
  return ranges.some((range) => seq >= range.startSeqInclusive && seq <= range.endSeqInclusive);
}

function sanitizeRecoveryBlockText(text: string): string {
  return text
    .replace(/<\/initial_task_instructions>/giu, '</initial_task_instructions_escaped>')
    .replace(/<\/native_session_recovery>/giu, '</native_session_recovery_escaped>')
    .trim();
}

/**
 * Bound long initial worker prompts by preserving both opening rules and closing
 * reporting/status-line obligations instead of head-only truncation.
 */
export function boundInitialTaskInstructions(
  text: string,
  maxChars: number = INITIAL_TASK_INSTRUCTIONS_MAX_CHARS,
): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= INITIAL_TASK_INSTRUCTIONS_OMISSION_MARKER.length + 2) {
    return trimmed.slice(0, Math.max(0, maxChars));
  }
  const available = maxChars - INITIAL_TASK_INSTRUCTIONS_OMISSION_MARKER.length;
  const headChars = Math.floor(available / 2);
  const tailChars = available - headChars;
  return `${trimmed.slice(0, headChars)}${INITIAL_TASK_INSTRUCTIONS_OMISSION_MARKER}${trimmed.slice(trimmed.length - tailChars)}`;
}

function buildRecoveryNotice(missingNativeSessionId: string): string {
  const safeId = readSafeAcpNativeSessionId(missingNativeSessionId);
  const subject = safeId
    ? `The previous native provider session (${safeId})`
    : 'The previous native provider session';
  return [
    '<native_session_recovery>',
    `${subject} was no longer available, so Happier restored this same Happier session on the same approved provider route with a fresh native session.`,
    'Preserve all original task rules, constraints, and reporting obligations from this session context. Check current workspace state before repeating any work or side effects.',
    '</native_session_recovery>',
  ].join('\n');
}

async function fetchInitialUserInstructionForRecovery(params: Readonly<{
  credentials: Credentials;
  sessionId: string;
  upToSeqInclusive?: number;
}>): Promise<Readonly<{ seq: number | null; text: string }> | null> {
  if (typeof params.upToSeqInclusive === 'number' && params.upToSeqInclusive <= 0) {
    return null;
  }
  const rawSession = await fetchSessionByIdCompat({
    token: params.credentials.token,
    sessionId: params.sessionId,
  }).catch((error) => {
    if (isAuthenticationError(error)) throw error;
    return null;
  });
  if (!rawSession) return null;

  const metadata = tryDecryptSessionMetadata({ credentials: params.credentials, rawSession });
  const rollbackRanges = readSessionRollbackRangesV1FromMetadata(metadata)?.ranges ?? [];
  const ctx = (rawSession as { encryptionMode?: unknown }).encryptionMode === 'plain'
    ? null
    : resolveSessionEncryptionContextFromCredentials(params.credentials, rawSession);

  let afterSeq = 0;
  for (let request = 0; request < configuration.replaySeedMaxTranscriptRequests; request += 1) {
    if (params.upToSeqInclusive !== undefined && afterSeq >= params.upToSeqInclusive) return null;
    const page = await fetchEncryptedTranscriptMessagesPage({
      token: params.credentials.token,
      sessionId: params.sessionId,
      limit: configuration.replaySeedCandidateLimit,
      afterSeq,
      roles: ['user'],
    });
    if (!page) return null;

    const rows = page.messages.filter((row) => (
      typeof row.seq === 'number'
      && !isWithinRollbackRange(row.seq, rollbackRanges)
      && (params.upToSeqInclusive === undefined || row.seq <= params.upToSeqInclusive)
    ));
    // Retain the full opening prompt until head-and-tail budgeting can preserve its closing instructions.
    const slice = decryptTranscriptReplaySlice({ rows, ...(ctx ?? {}), maxDialogItems: page.messages.length });
    if (slice.unreadableRowCount > 0) return null;
    const earliestUser = slice.dialog.find((item) => item.role === 'User' && item.text.trim().length > 0);
    if (earliestUser) {
      return { seq: earliestUser.seq ?? null, text: earliestUser.text.trim() };
    }
    if (!page.hasMore || page.nextAfterSeq === null) return null;
    afterSeq = page.nextAfterSeq;
  }
  return null;
}

export async function buildMissingNativeSessionRecoveryContext(params: Readonly<{
  credentials: Credentials;
  session: RecoverySessionLike;
  cwd: string;
  providerName: string;
  request: MissingNativeSessionRecoveryRequest;
  resolveFreshSessionSystemPrompt?: () => Promise<string | undefined>;
  deps?: Readonly<{
    resolveReplaySeedDraft?: typeof resolveReplaySeedDraft;
    findTranscriptEncryptedMessageByLocalId?: typeof findTranscriptEncryptedMessageByLocalId;
    fetchInitialUserInstruction?: typeof fetchInitialUserInstructionForRecovery;
  }>;
}>): Promise<MissingNativeSessionRecoveryResult> {
  try {
    let effectiveUpToSeqInclusive =
      typeof params.request.upToSeqInclusive === 'number'
      && Number.isSafeInteger(params.request.upToSeqInclusive)
      && params.request.upToSeqInclusive >= 0
        ? params.request.upToSeqInclusive
        : undefined;

    if (effectiveUpToSeqInclusive === undefined && params.request.currentPromptLocalId !== undefined) {
      const localId = params.request.currentPromptLocalId?.trim();
      if (!localId) return { status: 'unavailable', reason: 'transcript_unavailable' };
      const findByLocalId = params.deps?.findTranscriptEncryptedMessageByLocalId ?? findTranscriptEncryptedMessageByLocalId;
      const found = await findByLocalId({
        token: params.credentials.token,
        sessionId: params.session.sessionId,
        localId,
      });
      if (!found || !Number.isSafeInteger(found.seq) || found.seq <= 0) {
        return { status: 'unavailable', reason: 'transcript_unavailable' };
      }
      effectiveUpToSeqInclusive = found.seq - 1;
    }

    const metadata = params.session.getMetadataSnapshot?.() ?? null;
    const workState = readDisplayableSessionWorkStateV1(
      (metadata as Record<string, unknown> | null)?.workStateV1,
    ) ?? null;

    const resolveDraft = params.deps?.resolveReplaySeedDraft ?? resolveReplaySeedDraft;
    const resolution = await resolveDraft({
      credentials: params.credentials,
      cwd: params.cwd,
      source: {
        kind: 'same_session_agent_change',
        sessionId: params.session.sessionId,
        ...(effectiveUpToSeqInclusive !== undefined ? { upToSeqInclusive: effectiveUpToSeqInclusive } : {}),
      },
      strategy: 'recent_messages',
      recentMessagesCount: null,
      maxSeedChars: configuration.replaySeedMaxChars,
      candidateLimit: configuration.replaySeedCandidateLimit,
      sourceAgentLabel: params.providerName,
      workState,
    });

    if (resolution.status === 'unavailable') {
      return { status: 'unavailable', reason: 'transcript_unavailable' };
    }

    const sections: string[] = [buildRecoveryNotice(params.request.missingNativeSessionId)];

    if (resolution.status === 'seeded') {
      const fetchInitial = params.deps?.fetchInitialUserInstruction ?? fetchInitialUserInstructionForRecovery;
      const initialUser = await fetchInitial({
        credentials: params.credentials,
        sessionId: params.session.sessionId,
        upToSeqInclusive: effectiveUpToSeqInclusive,
      });
      if (!initialUser && effectiveUpToSeqInclusive !== 0) {
        return { status: 'unavailable', reason: 'transcript_unavailable' };
      }

      const initialAlreadyPresent = initialUser
        && resolution.seedDraft.includes(initialUser.text)
        && resolution.seedDraft.length + sections[0].length + 2 <= configuration.replaySeedMaxChars;

      if (initialUser && !initialAlreadyPresent) {
        const open = '<initial_task_instructions>\n';
        const close = '\n</initial_task_instructions>';
        const initialBudget = Math.min(INITIAL_TASK_INSTRUCTIONS_MAX_CHARS,
          configuration.replaySeedMaxChars - sections[0].length - open.length - close.length - 2);
        const safeInitialText = boundInitialTaskInstructions(sanitizeRecoveryBlockText(initialUser.text), initialBudget);
        if (safeInitialText.length > 0) {
          sections.push(`${open}${safeInitialText}${close}`);
        }
      }
      const fittedDraft = fitHappierReplaySeedWithinTotalBudget({
        seedText: resolution.seedDraft,
        maxPromptChars: configuration.replaySeedMaxChars,
        reservedChars: sections.join('\n\n').length + 2,
      });
      if (fittedDraft) sections.push(fittedDraft);
    }

    const recoverySeedText = sections.join('\n\n').trim();
    const freshSystemPrompt = params.request.includeFreshSessionSystemPrompt === true
      ? (await params.resolveFreshSessionSystemPrompt?.())?.trim() ?? ''
      : '';
    const promptPrefix = [freshSystemPrompt, recoverySeedText]
      .filter((part) => part.length > 0)
      .join('\n\n');

    return {
      status: 'ready',
      recoverySeedText,
      promptPrefix,
      sourceCutoffSeqInclusive: resolution.status === 'seeded' ? resolution.sourceCutoffSeqInclusive : 0,
    };
  } catch {
    logger.warnFile('[ACP] Failed to build missing-native-session recovery context');
    return { status: 'unavailable', reason: 'recovery_failed' };
  }
}

export async function persistMissingNativeSessionRecoverySeedToMetadata(params: Readonly<{
  session: RecoverySessionLike;
  recoverySeedText: string;
  sourceCutoffSeqInclusive: number;
  nowMs?: number;
}>): Promise<boolean> {
  if (typeof params.session.updateMetadata !== 'function') return false;
  const seedText = params.recoverySeedText.trim();
  if (!seedText) return false;
  try {
    await params.session.updateMetadata((metadata) => ({
      ...metadata,
      replaySeedV1: {
        v: 1,
        seedText,
        sourceSessionId: params.session.sessionId,
        sourceCutoffSeqInclusive: Math.max(0, Math.floor(params.sourceCutoffSeqInclusive)),
        createdAtMs: params.nowMs ?? Date.now(),
      },
    }));
    return true;
  } catch (error) {
    logger.warnFile('[ACP] Failed to persist missing-native-session recovery seed to metadata', error);
    return false;
  }
}

export async function retireMissingNativeSessionRecoverySeedInMetadata(params: Readonly<{
  session: RecoverySessionLike;
  localId?: string | null;
  nowMs?: number;
}>): Promise<boolean> {
  if (typeof params.session.updateMetadata !== 'function') return false;
  try {
    await params.session.updateMetadata(
      createReplaySeedV1ConsumeUpdater({
        localId: params.localId ?? null,
        nowMs: params.nowMs ?? Date.now(),
      }),
    );
    return true;
  } catch (error) {
    logger.warnFile(
      '[ACP] Failed to retire missing-native-session recovery seed after provider acceptance; it stays live and may be applied again',
      error,
    );
    return false;
  }
}
