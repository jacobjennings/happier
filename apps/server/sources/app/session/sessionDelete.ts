import { Context } from "@/context";
import { activityCache } from "@/app/presence/sessionCache";
import {
    deleteOwnedSession,
    deleteOwnedSessionWithResult,
    type DeleteOwnedSessionResult,
} from "@/app/session/delete/deleteOwnedSession";

export type SessionDeleteArchivedPrecondition = Readonly<{
    expectedArchivedAt: number;
    expectedActiveAt: number;
    expectedUpdatedAt: number;
    expectedSeq: number;
    expectedMetadataVersion: number;
    expectedAgentStateVersion: number;
    expectedPendingVersion: number;
    expectedMessageUpdatedAt: number;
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
 * work, and unchanged since the caller's last observed timestamps, sequence, and versions.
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
        isObservedActive: () => activityCache.isSessionObservedActive(sessionId),
    });
}
