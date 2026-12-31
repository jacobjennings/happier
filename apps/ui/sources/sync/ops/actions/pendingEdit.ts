import { randomUUID } from '@/platform/randomUUID';
import { parseActionExecuteFailure } from '@happier-dev/protocol/actions/actionExecutionResult';
import type { ActionExecutorDeps } from '@happier-dev/protocol/actions/executor/types';
import type { SessionPendingEditResultV1 } from '@happier-dev/protocol/actions/actionSpecs';
import type { SessionPendingMessageComposerAdmissionPrepareResponseV1 } from '@happier-dev/protocol/sessions/userMessageRpc';
import { readRpcErrorCode } from '@happier-dev/protocol/rpcErrors';
import { storage } from '@/sync/domains/state/storage';
import { isPendingOutboxProjectionForIdentity } from '@/sync/engine/pending/pendingOutboxProjectionIdentity';
import { findCanonicalPendingProjection } from '@/sync/engine/pending/pendingQueueV2';
import { sync } from '@/sync/sync';
import { acceptPendingMessageComposerAdmission, abandonPendingMessageComposerAdmission, preparePendingMessageComposerAdmission } from '@/sync/ops/pendingMessageComposerAdmission';
import { HappyError } from '@/utils/errors/errors';
import { withActionAccountRequestSignal, type LazyActionAccountContext } from './actionAccountContext';

import { sameStrictJsonValue } from '@happier-dev/protocol/json/strictJsonValue';
import type { ComposerRefV1 } from '@happier-dev/protocol/plugins/ui/composerRef';
import type { RawIngressStructuredInputV1 } from '@happier-dev/protocol/runtime/input/structuredInputV1';
import type { ServerAccountScopeLifetime } from '@/sync/domains/scope/serverAccountScope';
import type { Session } from '@/sync/domains/state/storageTypes';

/** Owns the prepare/PATCH/settle lifecycle for the Action and the mounted Pending editor. */
export async function editPendingMessageWithComposerAdmission(input: Readonly<{
    sessionId: string;
    pendingId: string;
    sourceComposerRef?: Extract<ComposerRefV1, { kind: 'pendingMessage' }>;
    text: string;
    structuredInput: RawIngressStructuredInputV1;
    resolveReplacementLocalId: (requiresReplacement: boolean) => string | undefined;
    serverId?: string | null;
    accountLifetime?: ServerAccountScopeLifetime;
    session?: Session;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
    replacesSessionAttachments?: boolean;
}>) {
    const { sessionId, pendingId, accountLifetime, signal } = input;
    const options = { serverId: input.serverId, accountLifetime };
    let preparation: Readonly<{
        localId: string;
        result: Extract<SessionPendingMessageComposerAdmissionPrepareResponseV1, { ok: true }>;
    }> | undefined;
    let mayHaveAccepted = false;
    let admission: Awaited<ReturnType<typeof sync.updatePendingMessage>>;
    try {
        admission = await sync.updatePendingMessage(sessionId, pendingId, input.text, undefined, {
            ...options, signal, session: input.session,
            replacesSessionAttachments: input.replacesSessionAttachments,
            composerEdit: {
                structuredInput: input.structuredInput,
                resolveReplacementLocalId: input.resolveReplacementLocalId,
                isCurrent: input.isCurrent,
                patchOutcomeMayBeUnknown: value => { mayHaveAccepted = value; },
                async prepare(request) {
                    const result = await preparePendingMessageComposerAdmission(sessionId, {
                        ...request,
                        ...(input.sourceComposerRef ? { sourceComposerRef: input.sourceComposerRef } : {}),
                    }, { ...options, signal });
                    if (!result.ok) throw new HappyError(result.error, false, { code: result.errorCode });
                    preparation = { localId: request.localId, result };
                    return result;
                },
            },
        });
    } catch (error) {
        // A transport failure can follow a committed PATCH. Only abandon files
        // when the write was never issued or the Home explicitly rejected it.
        const cleanup = preparation?.result.sessionMediaCleanup;
        if (!mayHaveAccepted && preparation && cleanup && accountLifetime?.isCurrent() !== false) {
            const { localId, result } = preparation;
            // A rejected PATCH leaves these source handles in the mounted document for retry.
            const mountedStages = input.sourceComposerRef
                ? (input.structuredInput.composerAttachments ?? []).flatMap(attachment =>
                    attachment.content?.kind === 'stagedMedia' ? [attachment.content.handle] : [])
                : [];
            const releaseIntents = result.stagedMediaReleaseIntents?.filter(intent =>
                !mountedStages.some(handle => sameStrictJsonValue(handle, intent.handle)));
            await abandonPendingMessageComposerAdmission(sessionId, {
                sessionId, localId, structuredInput: result.structuredInput,
                stagedMediaHandles: releaseIntents?.map(({ handle }) => handle) ?? result.stagedMediaHandles,
                ...(releaseIntents ? { stagedMediaReleaseIntents: releaseIntents } : {}),
                sessionMediaCleanup: cleanup,
            }, options).catch(() => undefined);
        }
        throw error;
    }
    if (!admission) throw new Error('Pending edit did not return its Home acceptance');
    if ('stagedMediaHandles' in admission) {
        try {
            await acceptPendingMessageComposerAdmission(sessionId, admission, options);
        } catch (settlementError) {
            return { admission, settlement: 'failed' as const, settlementError };
        }
    }
    return { admission, settlement: 'complete' as const, settlementError: undefined };
}

export function createUiPendingEditAction(account: LazyActionAccountContext): NonNullable<ActionExecutorDeps['sessionPendingEdit']> {
    return async ({ input, context }) => withActionAccountRequestSignal(account, context.signal, async signal => {
        const failure = (errorCode: string) => ({ ok: false as const, errorCode, error: errorCode });
        account.assertCurrent();
        if (signal?.aborted || !account.accountLifetime.isCurrent()) return failure('pending_message_edit_stale');
        const session = storage.getState().sessions[input.sessionId];
        if (!session || session.serverId !== account.serverId) return failure('pending_message_not_loaded');
        const target = findCanonicalPendingProjection(input.sessionId, input.localId, account.accountLifetime.scope);
        if (!target || !isPendingOutboxProjectionForIdentity(target, {
            sessionId: input.sessionId, localId: input.localId, outboxScope: account.accountLifetime.scope,
        })) return failure('pending_message_not_loaded');
        try {
            const { admission, settlement } = await editPendingMessageWithComposerAdmission({
                ...input, pendingId: input.localId, session, signal,
                serverId: account.serverId, accountLifetime: account.accountLifetime,
                replacesSessionAttachments: true,
                resolveReplacementLocalId: required => input.replacementLocalId ?? (required ? randomUUID() : undefined),
            });
            return { status: 'accepted', localId: admission.localId, structuredInput: admission.structuredInput, settlement } satisfies SessionPendingEditResultV1;
        } catch (error) {
            const refusal = parseActionExecuteFailure(error);
            if (refusal) return refusal;
            const code = error instanceof HappyError ? error.code : readRpcErrorCode(error);
            if (code) return failure(code);
            throw error;
        }
    });
}
