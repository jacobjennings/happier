import { randomUUID } from '@/platform/randomUUID';
import { parseActionExecuteFailure } from '@happier-dev/protocol/actions/actionExecutionResult';
import type { ActionExecutorDeps } from '@happier-dev/protocol/actions/executor/types';
import type { SessionPendingEditResultV1 } from '@happier-dev/protocol/actions/actionSpecs';
import { HAPPIER_STRUCTURED_INPUT_METADATA_KEY_V1, type SessionPendingMessageComposerAdmissionPrepareResponseV1 } from '@happier-dev/protocol/sessions/userMessageRpc';
import { readSessionAttachmentDescriptorsV1 } from '@happier-dev/protocol/messages/structured/sessionAttachmentsInputV1';
import { readRpcErrorCode } from '@happier-dev/protocol/rpcErrors';
import { hasRawComposerAttachmentSelectionV1, hasRawSessionAttachmentSelectionV1 } from '@happier-dev/protocol/runtime/input/structuredInputV1';
import { storage } from '@/sync/domains/state/storage';
import { isPendingOutboxProjectionForIdentity } from '@/sync/engine/pending/pendingOutboxProjectionIdentity';
import { findCanonicalPendingProjection } from '@/sync/engine/pending/pendingQueueV2';
import { sync } from '@/sync/sync';
import { acceptPendingMessageComposerAdmission, abandonPendingMessageComposerAdmission, preparePendingMessageComposerAdmission } from '@/sync/ops/pendingMessageComposerAdmission';
import { HappyError } from '@/utils/errors/errors';
import { withActionAccountRequestSignal, type LazyActionAccountContext } from './actionAccountContext';

/** All ingress shares the existing prepare, Pending content writer and custody settlement owners. */
export function createUiPendingEditAction(account: LazyActionAccountContext): NonNullable<ActionExecutorDeps['sessionPendingEdit']> {
  return async ({ input, context }) => withActionAccountRequestSignal(account, context.signal, async signal => {
    const sourceComposerRef = { kind: 'pendingMessage', sessionId: input.sessionId, localId: input.localId } as const;
    const current = () => !signal?.aborted && account.accountLifetime.isCurrent();
    const failure = (errorCode: string) => ({ ok: false as const, errorCode, error: errorCode });
    account.assertCurrent();
    if (!current()) return failure('pending_message_edit_stale');
    const state = storage.getState();
    const session = state.sessions[input.sessionId];
    // Focus is not mutation authority: the existing writer fences the exact
    // Pending projection against this captured Account, including another Home.
    if (!session || session.serverId !== account.serverId) return failure('pending_message_not_loaded');
    const target = findCanonicalPendingProjection(input.sessionId, input.localId, account.accountLifetime.scope);
    if (!target || !isPendingOutboxProjectionForIdentity(target, {
      sessionId: input.sessionId, localId: input.localId, outboxScope: account.accountLifetime.scope,
    })) return failure('pending_message_not_loaded');
    const selected = input.structuredInput.sessionAttachments ?? [];
    const retained = selected.length > 0 ? readSessionAttachmentDescriptorsV1(target.rawRecord?.meta) : [];
    const changedSelection = selected.length > 0 && (selected.length !== retained.length || selected.some((handle, index) => {
      const issued = retained[index]?.attachmentHandle;
      return issued?.v !== handle.v || issued.sessionId !== handle.sessionId || issued.id !== handle.id;
    }));
    const replacementLocalId = input.replacementLocalId ?? (
      (input.structuredInput.composerAttachments?.length || changedSelection) ? randomUUID() : undefined
    );
    const localId = replacementLocalId ?? input.localId;
    const options = { serverId: account.serverId, accountLifetime: account.accountLifetime };
    let prepared: Extract<SessionPendingMessageComposerAdmissionPrepareResponseV1, { ok: true }> | undefined;
    let accepted = false;
    const abandon = async () => {
      if (!prepared?.sessionMediaCleanup || !account.accountLifetime.isCurrent()) return;
      await abandonPendingMessageComposerAdmission(input.sessionId, {
        sessionId: input.sessionId, localId, structuredInput: prepared.structuredInput,
        stagedMediaHandles: prepared.stagedMediaHandles,
        ...(prepared.stagedMediaReleaseIntents ? { stagedMediaReleaseIntents: prepared.stagedMediaReleaseIntents } : {}),
        sessionMediaCleanup: prepared.sessionMediaCleanup,
      }, options);
    };
    try {
      const metadata = { [HAPPIER_STRUCTURED_INPUT_METADATA_KEY_V1]: input.structuredInput };
      if (hasRawComposerAttachmentSelectionV1(metadata) || hasRawSessionAttachmentSelectionV1(metadata)) {
        const preparation = await preparePendingMessageComposerAdmission(input.sessionId, {
          localId, text: input.text, structuredInput: input.structuredInput, sourceComposerRef,
        }, { ...options, signal });
        if (!preparation.ok) return failure(preparation.errorCode);
        prepared = preparation;
      }
      if (!current()) return failure('pending_message_edit_stale');
      const admission = await sync.updatePendingMessage(input.sessionId, input.localId, prepared?.text ?? input.text, prepared?.structuredInput ?? input.structuredInput, {
        ...options, session, signal, replacesSessionAttachments: true,
        ...(replacementLocalId ? { replacementLocalId } : {}),
        ...(prepared ? { preparedComposerAdmission: prepared } : {}),
      });
      if (!admission) throw new Error('Pending edit did not return its Home acceptance');
      accepted = true;
      let settlement: SessionPendingEditResultV1['settlement'] = 'complete';
      if ('stagedMediaHandles' in admission) {
        // A durable PATCH stays accepted when its Account retires.
        if (!account.accountLifetime.isCurrent()) settlement = 'failed';
        else {
          try { await acceptPendingMessageComposerAdmission(input.sessionId, admission, options); }
          catch { settlement = 'failed'; }
        }
      }
      return { status: 'accepted', localId: admission.localId, structuredInput: admission.structuredInput, settlement } satisfies SessionPendingEditResultV1;
    } catch (error) {
      // The Pending writer's typed refusal is already the public Action
      // contract. Do not let the generic executor classify it as an unknown
      // exception after this adapter has established no PATCH occurred.
      const refusal = parseActionExecuteFailure(error);
      if (refusal) return refusal;
      const code = error instanceof HappyError ? error.code : readRpcErrorCode(error);
      if (code) return failure(code);
      throw error;
    } finally {
      if (!accepted) await abandon().catch(() => undefined);
    }
  });
}
