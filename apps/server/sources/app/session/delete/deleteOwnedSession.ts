import { afterTx, inTx } from '@/storage/inTx';
import { log } from '@/utils/logging/log';
import { markAccountChanged } from '@/app/changes/markAccountChanged';

import { invalidateSessionRelayAuthorizationForSession } from '@/app/api/socket/sessionRelayAuthCache';
import { loadSessionTranscriptSnapshotInTx } from '@/app/session/sessionTranscriptSnapshot';

import { deleteSessionTree, SessionDeleteConditionLostError } from './deleteSessionTree';
import { emitSessionDeletedUpdate } from './emitSessionDeletedUpdate';
import { loadSessionDeleteRecipients } from './loadSessionDeleteRecipients';
import { tombstoneSessionDraftForLifecycleInTx } from '@/app/account/sessionDrafts/sessionDraftService';

export type DeleteOwnedSessionResult = 'deleted' | 'not_found' | 'precondition_failed';

type DeleteOwnedSessionParams = {
    sessionId: string;
    ownerAccountId?: string | null;
    reason: 'user_request' | 'retention_policy';
    sessionWhereGuard?: Record<string, unknown>;
    sessionMessageDeleteGuard?: Record<string, unknown>;
    expectedTranscriptSnapshot?: string;
    isObservedActive?: () => boolean;
};

export async function deleteOwnedSessionWithResult(
    params: DeleteOwnedSessionParams,
): Promise<DeleteOwnedSessionResult> {
    try {
        return await inTx(async (tx) => {
            const session = await loadSessionDeleteRecipients(tx as any, {
                sessionId: params.sessionId,
                ownerAccountId: params.ownerAccountId ?? null,
                sessionWhereGuard: params.sessionWhereGuard,
            });

            if (!session) {
                if (params.sessionWhereGuard) {
                    const ownedSession = await tx.session.findFirst({
                        where: params.ownerAccountId
                            ? { id: params.sessionId, accountId: params.ownerAccountId }
                            : { id: params.sessionId },
                        select: { id: true },
                    });
                    if (ownedSession) {
                        log(
                            { module: 'session-delete', userId: params.ownerAccountId ?? null, sessionId: params.sessionId, reason: params.reason },
                            'Session delete precondition failed',
                        );
                        return 'precondition_failed' as const;
                    }
                }
                log(
                    { module: 'session-delete', userId: params.ownerAccountId ?? null, sessionId: params.sessionId, reason: params.reason },
                    'Session not found or not owned by user',
                );
                return 'not_found' as const;
            }

            if (params.isObservedActive?.()) {
                log(
                    { module: 'session-delete', userId: session.accountId, sessionId: params.sessionId, reason: params.reason },
                    'Session delete precondition failed: session observed active',
                );
                return 'precondition_failed' as const;
            }

            if (params.expectedTranscriptSnapshot !== undefined) {
                const transcriptSnapshot = await loadSessionTranscriptSnapshotInTx(tx as any, params.sessionId);
                if (transcriptSnapshot.transcriptSnapshot !== params.expectedTranscriptSnapshot) {
                    log(
                        { module: 'session-delete', userId: session.accountId, sessionId: params.sessionId, reason: params.reason },
                        'Session delete precondition failed: transcript snapshot mismatch',
                    );
                    return 'precondition_failed' as const;
                }
            }

            const recipientAccountIds = new Set<string>();
            recipientAccountIds.add(session.accountId);
            for (const share of session.shares) {
                recipientAccountIds.add(share.sharedWithUserId);
            }

            const recipientCursors: Array<{ accountId: string; cursor: number }> = [];
            for (const accountId of recipientAccountIds) {
                const cursor = await markAccountChanged(tx as any, {
                    accountId,
                    kind: 'session',
                    entityId: params.sessionId,
                });
                recipientCursors.push({ accountId, cursor });
                await tombstoneSessionDraftForLifecycleInTx(tx, {
                    accountId,
                    sessionId: params.sessionId,
                });
            }

            const sessionDeleteWhere = {
                ...(params.ownerAccountId ? { accountId: params.ownerAccountId } : null),
                ...(params.sessionWhereGuard ?? null),
            };
            const deleted = await deleteSessionTree(tx as any, {
                sessionId: params.sessionId,
                actorAccountId: session.accountId,
                reason: params.reason,
                sessionDeleteWhere: Object.keys(sessionDeleteWhere).length > 0 ? sessionDeleteWhere : undefined,
                sessionMessageDeleteGuard: params.sessionMessageDeleteGuard,
                expectedTranscriptSnapshot: params.expectedTranscriptSnapshot,
            });
            if (params.isObservedActive?.()) {
                throw new SessionDeleteConditionLostError();
            }

            afterTx(tx as any, async () => {
                // The session and its access keys are gone: cached relay publish authorizations are stale.
                invalidateSessionRelayAuthorizationForSession(params.sessionId);
                log(
                    {
                        module: 'session-delete',
                        userId: session.accountId,
                        sessionId: params.sessionId,
                        reason: params.reason,
                        deletedMessages: deleted.deletedMessages,
                        deletedReports: deleted.deletedReports,
                        deletedAccessKeys: deleted.deletedAccessKeys,
                    },
                    'Session deleted successfully',
                );
                await Promise.all(recipientCursors.map(async ({ accountId, cursor }) => {
                    await emitSessionDeletedUpdate({
                        sessionId: params.sessionId,
                        accountId,
                        cursor,
                    });
                }));
            });

            return 'deleted' as const;
        });
    } catch (error) {
        if (error instanceof SessionDeleteConditionLostError) {
            return (params.sessionWhereGuard || params.expectedTranscriptSnapshot !== undefined)
                ? 'precondition_failed'
                : 'not_found';
        }
        throw error;
    }
}

export async function deleteOwnedSession(params: DeleteOwnedSessionParams): Promise<boolean> {
    return (await deleteOwnedSessionWithResult(params)) === 'deleted';
}
