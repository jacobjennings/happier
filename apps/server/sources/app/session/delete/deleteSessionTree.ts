import {
    loadSessionTranscriptSnapshotInTx,
    type SessionTranscriptSnapshotRow,
} from '@/app/session/sessionTranscriptSnapshot';

export class SessionDeleteConditionLostError extends Error {
    constructor() {
        super('Session no longer matches delete conditions');
        this.name = 'SessionDeleteConditionLostError';
    }
}

export async function deleteSessionTree(
    tx: {
        sessionMessage: {
            findMany?: (args: unknown) => Promise<SessionTranscriptSnapshotRow[]>;
            deleteMany: (args: unknown) => Promise<{ count: number }>;
        };
        usageReport: { deleteMany: (args: unknown) => Promise<{ count: number }> };
        accessKey: { deleteMany: (args: unknown) => Promise<{ count: number }> };
        session: { deleteMany: (args: unknown) => Promise<{ count: number }> };
    },
    params: {
        sessionId: string;
        actorAccountId: string;
        reason: 'user_request' | 'retention_policy';
        sessionDeleteWhere?: Record<string, unknown>;
        sessionMessageDeleteGuard?: Record<string, unknown>;
        expectedTranscriptSnapshot?: string;
    },
): Promise<{
    deletedMessages: number;
    deletedReports: number;
    deletedAccessKeys: number;
}> {
    let deletedMessages: { count: number };
    if (params.expectedTranscriptSnapshot !== undefined) {
        const latestSnapshot = await loadSessionTranscriptSnapshotInTx(tx as any, params.sessionId);
        if (latestSnapshot.transcriptSnapshot !== params.expectedTranscriptSnapshot) {
            throw new SessionDeleteConditionLostError();
        }
        // Leave any newer or concurrently revised messages visible to the final
        // session predicate so a lost condition rolls back all prior writes.
        deletedMessages = await tx.sessionMessage.deleteMany({
            where: {
                ...params.sessionMessageDeleteGuard,
                rowRevision: { lte: latestSnapshot.maxRowRevision },
                sessionId: params.sessionId,
            },
        });
        if (deletedMessages.count !== latestSnapshot.messageCount) {
            throw new SessionDeleteConditionLostError();
        }
    } else {
        // Leave any newer messages visible to the final session predicate so a
        // lost condition rolls back removal of the other messages and children.
        deletedMessages = await tx.sessionMessage.deleteMany({
            where: { ...params.sessionMessageDeleteGuard, sessionId: params.sessionId },
        });
    }

    const deletedReports = await tx.usageReport.deleteMany({
        where: { sessionId: params.sessionId },
    });

    const deletedAccessKeys = await tx.accessKey.deleteMany({
        where: { sessionId: params.sessionId },
    });

    const sessionDeleteWhere = (() => {
        if (params.sessionDeleteWhere) {
            const conditions: Record<string, unknown>[] = [
                { id: params.sessionId },
                params.sessionDeleteWhere,
            ];
            if (params.expectedTranscriptSnapshot !== undefined) {
                conditions.push({ messages: { none: {} } });
            }
            return { AND: conditions };
        }
        if (params.expectedTranscriptSnapshot !== undefined) {
            return {
                AND: [
                    { id: params.sessionId },
                    { messages: { none: {} } },
                ],
            };
        }
        return { id: params.sessionId };
    })();

    const deletedSession = await tx.session.deleteMany({
        where: sessionDeleteWhere,
    });
    if (deletedSession.count !== 1) {
        throw new SessionDeleteConditionLostError();
    }

    return {
        deletedMessages: deletedMessages.count,
        deletedReports: deletedReports.count,
        deletedAccessKeys: deletedAccessKeys.count,
    };
}
