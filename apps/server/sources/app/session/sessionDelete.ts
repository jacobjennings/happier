import { Context } from "@/context";
import { activityCache } from "@/app/presence/sessionCache";
import { inTx } from "@/storage/inTx";
import {
    deleteOwnedSession,
    deleteOwnedSessionWithResult,
    type DeleteOwnedSessionResult,
} from "@/app/session/delete/deleteOwnedSession";
import { loadSessionTranscriptSnapshotInTx } from "@/app/session/sessionTranscriptSnapshot";

export type SessionDeleteArchivedPrecondition = Readonly<{
    expectedArchivedAt: number;
    expectedActiveAt: number;
    expectedUpdatedAt: number;
    expectedSeq: number;
    expectedMetadataVersion: number;
    expectedAgentStateVersion: number;
    expectedPendingVersion: number;
    expectedMessageUpdatedAt: number;
    expectedTranscriptSnapshot?: string;
}>;

export type OwnedSessionConditionalDeleteSnapshot = Readonly<{
    sessionId: string;
    active: boolean;
    archivedAt: number | null;
    activeAt: number;
    updatedAt: number;
    seq: number;
    metadataVersion: number;
    agentStateVersion: number;
    pendingVersion: number;
    pendingCount: number;
    pendingBlockedCount: number;
    pendingOwnerCount: number;
    hasPendingActivationRequest: boolean;
    hasQueuedPendingMessages: boolean;
    messageCount: number;
    messageMaxSeq: number;
    messageUpdatedAt: number;
    transcriptSnapshot: string;
}>;

export function buildArchivedInactiveNoPendingDeleteGuard(
    precondition: SessionDeleteArchivedPrecondition,
): Record<string, unknown> {
    return {
        active: false,
        archivedAt: new Date(precondition.expectedArchivedAt),
        lastActiveAt: new Date(precondition.expectedActiveAt),
        updatedAt: new Date(precondition.expectedUpdatedAt),
        seq: precondition.expectedSeq,
        metadataVersion: precondition.expectedMetadataVersion,
        agentStateVersion: precondition.expectedAgentStateVersion,
        pendingVersion: precondition.expectedPendingVersion,
        pendingCount: 0,
        pendingBlockedCount: 0,
        pendingOwnerCount: 0,
        pendingActivationRequestId: null,
        pendingMessages: {
            none: {
                status: 'queued',
            },
        },
        messages: {
            none: {
                OR: [
                    { seq: { gt: precondition.expectedSeq } },
                    { updatedAt: { gt: new Date(precondition.expectedMessageUpdatedAt) } },
                ],
            },
        },
    };
}

/**
 * Load one transactionally consistent owner snapshot of a session and its
 * transcript revision digest for conditional deletion.
 */
export async function loadOwnedSessionConditionalDeleteSnapshot(
    ctx: Context,
    sessionId: string,
): Promise<OwnedSessionConditionalDeleteSnapshot | null> {
    return await inTx(async (tx) => {
        const session = await tx.session.findFirst({
            where: {
                id: sessionId,
                accountId: ctx.uid,
            },
            select: {
                id: true,
                active: true,
                archivedAt: true,
                lastActiveAt: true,
                updatedAt: true,
                seq: true,
                metadataVersion: true,
                agentStateVersion: true,
                pendingVersion: true,
                pendingCount: true,
                pendingBlockedCount: true,
                pendingOwnerCount: true,
                pendingActivationRequestId: true,
            },
        });
        if (!session) {
            return null;
        }

        const [queuedPending, transcript] = await Promise.all([
            tx.sessionPendingMessage.findFirst({
                where: {
                    sessionId: session.id,
                    status: 'queued',
                },
                select: { id: true },
            }),
            loadSessionTranscriptSnapshotInTx(tx as any, session.id),
        ]);

        return {
            sessionId: session.id,
            active: session.active,
            archivedAt: session.archivedAt?.getTime() ?? null,
            activeAt: session.lastActiveAt.getTime(),
            updatedAt: session.updatedAt.getTime(),
            seq: session.seq,
            metadataVersion: session.metadataVersion,
            agentStateVersion: session.agentStateVersion,
            pendingVersion: session.pendingVersion,
            pendingCount: session.pendingCount,
            pendingBlockedCount: session.pendingBlockedCount,
            pendingOwnerCount: session.pendingOwnerCount,
            hasPendingActivationRequest: session.pendingActivationRequestId !== null,
            hasQueuedPendingMessages: queuedPending !== null,
            messageCount: transcript.messageCount,
            messageMaxSeq: transcript.messageMaxSeq,
            messageUpdatedAt: transcript.messageUpdatedAt,
            transcriptSnapshot: transcript.transcriptSnapshot,
        };
    });
}

/**
 * Delete a session and all its related data.
 * Handles:
 * - Deleting all session messages
 * - Deleting all usage reports for the session
 * - Deleting all access keys for the session
 * - Deleting the session itself
 * - Sending socket notification to all connected clients
 *
 * @param ctx - Context with user information
 * @param sessionId - ID of the session to delete
 * @returns true if deletion was successful, false if session not found or not owned by user
 */
export async function sessionDelete(ctx: Context, sessionId: string): Promise<boolean> {
    return await deleteOwnedSession({
        sessionId,
        ownerAccountId: ctx.uid,
        reason: 'user_request',
    });
}

/**
 * Atomically delete an owned session only if it remains archived, inactive, without queued pending
 * work, and unchanged since the caller's last observed timestamps, sequence, versions, and optional
 * transcript snapshot digest.
 */
export async function sessionDeleteConditional(
    ctx: Context,
    sessionId: string,
    precondition: SessionDeleteArchivedPrecondition,
): Promise<DeleteOwnedSessionResult> {
    return await deleteOwnedSessionWithResult({
        sessionId,
        ownerAccountId: ctx.uid,
        reason: 'retention_policy',
        sessionWhereGuard: buildArchivedInactiveNoPendingDeleteGuard(precondition),
        sessionMessageDeleteGuard: {
            seq: { lte: precondition.expectedSeq },
            updatedAt: { lte: new Date(precondition.expectedMessageUpdatedAt) },
        },
        expectedTranscriptSnapshot: precondition.expectedTranscriptSnapshot,
        isObservedActive: () => activityCache.isSessionObservedActive(sessionId),
    });
}
