import { type Tx } from "@/storage/inTx";

export const CONDITIONAL_SESSION_SNAPSHOT_GUARD_FAILURE_REASONS = [
    "seq_changed",
    "pending_input_changed",
] as const;

export type ConditionalSessionSnapshotGuardFailureReason =
    (typeof CONDITIONAL_SESSION_SNAPSHOT_GUARD_FAILURE_REASONS)[number];

/**
 * Prisma select fragment covering every Session column required to verify
 * relay snapshot sequence freshness and an empty unresolved pending queue.
 */
export const CONDITIONAL_SESSION_SNAPSHOT_GUARD_SELECT = {
    seq: true,
    pendingOwnerCount: true,
    pendingCount: true,
    pendingBlockedCount: true,
    pendingVersion: true,
    pendingActivationRequestId: true,
} as const;

export interface ConditionalSessionSnapshotExpectation {
    readonly expectedSeq: number;
    readonly expectedPendingVersion?: number;
}

export interface ConditionalSessionSnapshotRow {
    readonly seq: number;
    readonly pendingOwnerCount: number;
    readonly pendingCount: number;
    readonly pendingBlockedCount: number;
    readonly pendingVersion: number;
    readonly pendingActivationRequestId: string | null;
}

export interface ConditionalSessionSnapshotSummary {
    readonly seq: number;
    readonly pendingCount: number;
    readonly pendingBlockedCount: number;
    readonly pendingVersion: number;
}

export interface ConditionalSessionSnapshotGuardFailure {
    readonly reason: ConditionalSessionSnapshotGuardFailureReason;
    readonly seq: number;
    readonly pendingCount: number;
    readonly pendingBlockedCount: number;
    readonly pendingVersion: number;
}

export type ConditionalSessionSnapshotGuardOutcome<TActionFailure = never> =
    | Readonly<{ ok: true; snapshot: ConditionalSessionSnapshotSummary }>
    | Readonly<{ ok: false; kind: "snapshot"; failure: ConditionalSessionSnapshotGuardFailure }>
    | Readonly<{ ok: false; kind: "action"; failure: TActionFailure }>;

export interface ConditionalSessionSnapshotWhereGuard {
    readonly id: string;
    readonly seq: number;
    readonly pendingCount: 0;
    readonly pendingBlockedCount: 0;
    readonly pendingOwnerCount: 0;
    readonly pendingActivationRequestId: null;
    readonly pendingVersion?: number;
}

export function readConditionalSessionSnapshotSummary(
    session: ConditionalSessionSnapshotRow,
): ConditionalSessionSnapshotSummary {
    return {
        seq: typeof session.seq === "number" ? session.seq : 0,
        pendingCount: typeof session.pendingCount === "number" ? session.pendingCount : 0,
        pendingBlockedCount: typeof session.pendingBlockedCount === "number" ? session.pendingBlockedCount : 0,
        pendingVersion: typeof session.pendingVersion === "number" ? session.pendingVersion : 0,
    };
}

/**
 * Builds the shared `Session.updateMany` compare-and-set `where` fragment
 * requiring matching sequence, zero unresolved pending counters, no pending
 * activation request, and matching `pendingVersion` when supplied.
 */
export function buildConditionalSessionSnapshotWhereGuard(
    params: Readonly<{ sessionId: string } & ConditionalSessionSnapshotExpectation>,
): ConditionalSessionSnapshotWhereGuard {
    return {
        id: params.sessionId,
        seq: params.expectedSeq,
        pendingCount: 0,
        pendingBlockedCount: 0,
        pendingOwnerCount: 0,
        pendingActivationRequestId: null,
        ...(params.expectedPendingVersion !== undefined
            ? { pendingVersion: params.expectedPendingVersion }
            : {}),
    };
}

async function findNewerSessionMessageInTx(
    tx: Tx,
    sessionId: string,
    expectedSeq: number,
): Promise<{ seq: number } | null> {
    return await tx.sessionMessage.findFirst({
        where: { sessionId, seq: { gt: expectedSeq } },
        orderBy: { seq: "desc" },
        select: { seq: true },
    });
}

async function findQueuedPendingMessageInTx(
    tx: Tx,
    sessionId: string,
): Promise<{ id: string } | null> {
    return await tx.sessionPendingMessage.findFirst({
        where: { sessionId, status: "queued" },
        select: { id: true },
    });
}

/**
 * Evaluates the shared sequence freshness and empty-pending snapshot guards
 * inside the caller's database transaction.
 *
 * Checks:
 * 1. Sequence freshness (`session.seq === expectedSeq` and no `SessionMessage`
 *    row with `seq > expectedSeq`).
 * 2. Optional action-specific predicate via `checkAfterSeq` (for example,
 *    conditional idle archive's active/presence check, which takes precedence
 *    over pending-input conflicts).
 * 3. Empty unresolved pending input (`pendingCount === 0`,
 *    `pendingBlockedCount === 0`, `pendingOwnerCount === 0`,
 *    `pendingActivationRequestId === null`, no `SessionPendingMessage` row
 *    with `status = "queued"`, and matching `expectedPendingVersion` when
 *    supplied). Historical `discarded` pending rows do not block.
 */
export async function evaluateConditionalSessionSnapshotGuardInTx<TActionFailure = never>(
    params: Readonly<
        {
            tx: Tx;
            sessionId: string;
            session: ConditionalSessionSnapshotRow;
            checkAfterSeq?: (snapshot: ConditionalSessionSnapshotSummary) => TActionFailure | null;
        } & ConditionalSessionSnapshotExpectation
    >,
): Promise<ConditionalSessionSnapshotGuardOutcome<TActionFailure>> {
    const { tx, sessionId, session, expectedSeq, expectedPendingVersion, checkAfterSeq } = params;
    const snapshot = readConditionalSessionSnapshotSummary(session);
    const pendingOwnerCount = typeof session.pendingOwnerCount === "number" ? session.pendingOwnerCount : 0;

    const newerMessage = await findNewerSessionMessageInTx(tx, sessionId, expectedSeq);
    if (snapshot.seq !== expectedSeq || newerMessage !== null) {
        return {
            ok: false,
            kind: "snapshot",
            failure: {
                reason: "seq_changed",
                seq: Math.max(snapshot.seq, newerMessage?.seq ?? 0),
                pendingCount: snapshot.pendingCount,
                pendingBlockedCount: snapshot.pendingBlockedCount,
                pendingVersion: snapshot.pendingVersion,
            },
        };
    }

    if (checkAfterSeq) {
        const actionFailure = checkAfterSeq(snapshot);
        if (actionFailure !== null) {
            return {
                ok: false,
                kind: "action",
                failure: actionFailure,
            };
        }
    }

    const queuedPendingRow = await findQueuedPendingMessageInTx(tx, sessionId);
    if (
        snapshot.pendingCount > 0
        || snapshot.pendingBlockedCount > 0
        || pendingOwnerCount > 0
        || session.pendingActivationRequestId !== null
        || queuedPendingRow !== null
        || (expectedPendingVersion !== undefined && snapshot.pendingVersion !== expectedPendingVersion)
    ) {
        return {
            ok: false,
            kind: "snapshot",
            failure: {
                reason: "pending_input_changed",
                seq: snapshot.seq,
                pendingCount: Math.max(snapshot.pendingCount, queuedPendingRow ? 1 : 0),
                pendingBlockedCount: snapshot.pendingBlockedCount,
                pendingVersion: snapshot.pendingVersion,
            },
        };
    }

    return {
        ok: true,
        snapshot,
    };
}

/**
 * Re-verifies child message and queued pending rows inside the transaction
 * after a guarded `Session.updateMany` compare-and-set succeeds. This closes
 * read-committed windows where a concurrent message or queued pending row
 * landed before the Session write lock was acquired, allowing the caller to
 * roll back the mutation atomically.
 */
export async function verifyConditionalSessionSnapshotPostWriteInTx<TActionFailure = never>(
    params: Readonly<{
        tx: Tx;
        sessionId: string;
        expectedSeq: number;
        pendingVersion: number;
        checkAfterSeq?: (snapshot: ConditionalSessionSnapshotSummary) => TActionFailure | null;
    }>,
): Promise<ConditionalSessionSnapshotGuardOutcome<TActionFailure>> {
    const { tx, sessionId, expectedSeq, pendingVersion, checkAfterSeq } = params;
    const snapshot: ConditionalSessionSnapshotSummary = {
        seq: expectedSeq,
        pendingCount: 0,
        pendingBlockedCount: 0,
        pendingVersion,
    };

    // Idle archive samples observed presence after both database reads, while
    // still reporting a sequence conflict before presence or pending input.
    const [newerMessage, queuedPendingBeforeActionCheck] = checkAfterSeq
        ? await Promise.all([
            findNewerSessionMessageInTx(tx, sessionId, expectedSeq),
            findQueuedPendingMessageInTx(tx, sessionId),
        ])
        : [await findNewerSessionMessageInTx(tx, sessionId, expectedSeq), undefined] as const;
    if (newerMessage !== null) {
        return {
            ok: false,
            kind: "snapshot",
            failure: {
                reason: "seq_changed",
                seq: newerMessage.seq,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion,
            },
        };
    }

    if (checkAfterSeq) {
        const actionFailure = checkAfterSeq(snapshot);
        if (actionFailure !== null) {
            return {
                ok: false,
                kind: "action",
                failure: actionFailure,
            };
        }
    }

    const queuedPendingRow = queuedPendingBeforeActionCheck === undefined
        ? await findQueuedPendingMessageInTx(tx, sessionId)
        : queuedPendingBeforeActionCheck;
    if (queuedPendingRow !== null) {
        return {
            ok: false,
            kind: "snapshot",
            failure: {
                reason: "pending_input_changed",
                seq: expectedSeq,
                pendingCount: 1,
                pendingBlockedCount: 0,
                pendingVersion,
            },
        };
    }

    return {
        ok: true,
        snapshot,
    };
}
