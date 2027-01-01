import { createHash } from 'node:crypto';

export const SESSION_TRANSCRIPT_SNAPSHOT_PREFIX = 'v1:' as const;
export const SESSION_TRANSCRIPT_SNAPSHOT_PATTERN = /^v1:[0-9a-f]{64}$/;

export type SessionTranscriptSnapshotRow = Readonly<{
    id: string;
    seq: number;
    updatedAt: Date;
    rowRevision: bigint;
}>;

export type ComputedSessionTranscriptSnapshot = Readonly<{
    messageCount: number;
    messageMaxSeq: number;
    messageUpdatedAt: number;
    maxRowRevision: bigint;
    transcriptSnapshot: string;
}>;

type SessionTranscriptSnapshotTx = Readonly<{
    sessionMessage: Readonly<{
        findMany: (args: unknown) => Promise<SessionTranscriptSnapshotRow[]>;
    }>;
}>;

/**
 * Compute an opaque, session-bound transcript revision digest covering every
 * stored message's identity, sequence, millisecond timestamp, and private
 * monotonic `rowRevision`. Two distinct in-place revisions at the same stored
 * millisecond timestamp always produce distinct snapshot tokens.
 */
export function computeSessionTranscriptSnapshot(
    sessionId: string,
    rows: readonly SessionTranscriptSnapshotRow[],
): ComputedSessionTranscriptSnapshot {
    const hash = createHash('sha256');
    hash.update('happier.session.transcript-snapshot.v1\n');
    hash.update(JSON.stringify([sessionId, rows.length]));
    hash.update('\n');

    let messageMaxSeq = 0;
    let messageUpdatedAt = 0;
    let maxRowRevision = 0n;

    for (const row of rows) {
        const updatedAtMs = row.updatedAt.getTime();
        if (row.seq > messageMaxSeq) {
            messageMaxSeq = row.seq;
        }
        if (updatedAtMs > messageUpdatedAt) {
            messageUpdatedAt = updatedAtMs;
        }
        if (row.rowRevision > maxRowRevision) {
            maxRowRevision = row.rowRevision;
        }
        hash.update(JSON.stringify([row.id, row.seq, updatedAtMs, row.rowRevision.toString()]));
        hash.update('\n');
    }

    return {
        messageCount: rows.length,
        messageMaxSeq,
        messageUpdatedAt,
        maxRowRevision,
        transcriptSnapshot: `${SESSION_TRANSCRIPT_SNAPSHOT_PREFIX}${hash.digest('hex')}`,
    };
}

export async function loadSessionTranscriptSnapshotInTx(
    tx: SessionTranscriptSnapshotTx,
    sessionId: string,
): Promise<ComputedSessionTranscriptSnapshot> {
    const rows = await tx.sessionMessage.findMany({
        where: { sessionId },
        orderBy: [{ seq: 'asc' }, { id: 'asc' }],
        select: {
            id: true,
            seq: true,
            updatedAt: true,
            rowRevision: true,
        },
    });
    return computeSessionTranscriptSnapshot(sessionId, rows);
}
