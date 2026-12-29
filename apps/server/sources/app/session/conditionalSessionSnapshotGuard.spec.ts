import { describe, expect, it, vi } from "vitest";

import type { Tx } from "@/storage/inTx";
import {
    buildConditionalSessionSnapshotWhereGuard,
    evaluateConditionalSessionSnapshotGuardInTx,
    verifyConditionalSessionSnapshotPostWriteInTx,
    type ConditionalSessionSnapshotRow,
} from "./conditionalSessionSnapshotGuard";

function createSnapshotRow(
    overrides: Partial<ConditionalSessionSnapshotRow> = {},
): ConditionalSessionSnapshotRow {
    return {
        seq: 4,
        pendingOwnerCount: 0,
        pendingCount: 0,
        pendingBlockedCount: 0,
        pendingVersion: 2,
        pendingActivationRequestId: null,
        ...overrides,
    };
}

function createFakeTx(params: Readonly<{
    newerMessage?: { seq: number } | null;
    queuedPendingRow?: { id: string } | null;
}> = {}) {
    const sessionMessageFindFirst = vi.fn(async () => params.newerMessage ?? null);
    const sessionPendingMessageFindFirst = vi.fn(async () => params.queuedPendingRow ?? null);
    const tx = {
        sessionMessage: { findFirst: sessionMessageFindFirst },
        sessionPendingMessage: { findFirst: sessionPendingMessageFindFirst },
    } as unknown as Tx;
    return { tx, sessionMessageFindFirst, sessionPendingMessageFindFirst };
}

describe("conditionalSessionSnapshotGuard", () => {
    it("builds the shared compare-and-set Session where guard with optional expectedPendingVersion", () => {
        expect(buildConditionalSessionSnapshotWhereGuard({
            sessionId: "sess-1",
            expectedSeq: 4,
        })).toEqual({
            id: "sess-1",
            seq: 4,
            pendingCount: 0,
            pendingBlockedCount: 0,
            pendingOwnerCount: 0,
            pendingActivationRequestId: null,
        });

        expect(buildConditionalSessionSnapshotWhereGuard({
            sessionId: "sess-1",
            expectedSeq: 4,
            expectedPendingVersion: 2,
        })).toEqual({
            id: "sess-1",
            seq: 4,
            pendingCount: 0,
            pendingBlockedCount: 0,
            pendingOwnerCount: 0,
            pendingActivationRequestId: null,
            pendingVersion: 2,
        });
    });

    it("passes preflight when sequence and empty-pending invariants hold", async () => {
        const { tx, sessionMessageFindFirst, sessionPendingMessageFindFirst } = createFakeTx();

        const outcome = await evaluateConditionalSessionSnapshotGuardInTx({
            tx,
            sessionId: "sess-1",
            session: createSnapshotRow(),
            expectedSeq: 4,
            expectedPendingVersion: 2,
        });

        expect(outcome).toEqual({
            ok: true,
            snapshot: {
                seq: 4,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 2,
            },
        });
        expect(sessionMessageFindFirst).toHaveBeenCalledWith({
            where: { sessionId: "sess-1", seq: { gt: 4 } },
            orderBy: { seq: "desc" },
            select: { seq: true },
        });
        expect(sessionPendingMessageFindFirst).toHaveBeenCalledWith({
            where: { sessionId: "sess-1", status: "queued" },
            select: { id: true },
        });
    });

    it("rejects seq_changed when a newer transcript message exists even if session.seq lags", async () => {
        const { tx, sessionPendingMessageFindFirst } = createFakeTx({
            newerMessage: { seq: 7 },
        });

        const outcome = await evaluateConditionalSessionSnapshotGuardInTx({
            tx,
            sessionId: "sess-1",
            session: createSnapshotRow({ seq: 4 }),
            expectedSeq: 4,
            expectedPendingVersion: 2,
        });

        expect(outcome).toEqual({
            ok: false,
            kind: "snapshot",
            failure: {
                reason: "seq_changed",
                seq: 7,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 2,
            },
        });
        expect(sessionPendingMessageFindFirst).not.toHaveBeenCalled();
    });

    it("runs action-specific checkAfterSeq after sequence freshness and before pending checks", async () => {
        const { tx, sessionPendingMessageFindFirst } = createFakeTx({
            queuedPendingRow: { id: "pending-1" },
        });

        const outcome = await evaluateConditionalSessionSnapshotGuardInTx({
            tx,
            sessionId: "sess-1",
            session: createSnapshotRow({ pendingCount: 1 }),
            expectedSeq: 4,
            expectedPendingVersion: 2,
            checkAfterSeq: (snapshot) => ({ reason: "active" as const, seq: snapshot.seq }),
        });

        expect(outcome).toEqual({
            ok: false,
            kind: "action",
            failure: { reason: "active", seq: 4 },
        });
        expect(sessionPendingMessageFindFirst).not.toHaveBeenCalled();
    });

    it("rejects pending_input_changed on owner count, blocked count, activation request, queued row, or pendingVersion mismatch", async () => {
        const cases: Array<{
            name: string;
            session: ConditionalSessionSnapshotRow;
            expectedPendingVersion?: number;
            queuedPendingRow?: { id: string } | null;
            expectedPendingCount: number;
            expectedVersion: number;
        }> = [
            {
                name: "pendingOwnerCount > 0",
                session: createSnapshotRow({ pendingOwnerCount: 1 }),
                expectedPendingVersion: 2,
                expectedPendingCount: 0,
                expectedVersion: 2,
            },
            {
                name: "pendingBlockedCount > 0",
                session: createSnapshotRow({ pendingBlockedCount: 1 }),
                expectedPendingVersion: 2,
                expectedPendingCount: 0,
                expectedVersion: 2,
            },
            {
                name: "pendingActivationRequestId !== null",
                session: createSnapshotRow({ pendingActivationRequestId: "act-1" }),
                expectedPendingVersion: 2,
                expectedPendingCount: 0,
                expectedVersion: 2,
            },
            {
                name: "queued pending row with zero cached count",
                session: createSnapshotRow({ pendingCount: 0 }),
                expectedPendingVersion: 2,
                queuedPendingRow: { id: "pending-queued-1" },
                expectedPendingCount: 1,
                expectedVersion: 2,
            },
            {
                name: "expectedPendingVersion mismatch",
                session: createSnapshotRow({ pendingVersion: 3 }),
                expectedPendingVersion: 2,
                expectedPendingCount: 0,
                expectedVersion: 3,
            },
        ];

        for (const testCase of cases) {
            const { tx } = createFakeTx({ queuedPendingRow: testCase.queuedPendingRow ?? null });
            const outcome = await evaluateConditionalSessionSnapshotGuardInTx({
                tx,
                sessionId: "sess-1",
                session: testCase.session,
                expectedSeq: 4,
                ...(testCase.expectedPendingVersion !== undefined
                    ? { expectedPendingVersion: testCase.expectedPendingVersion }
                    : {}),
            });

            expect(outcome, testCase.name).toEqual({
                ok: false,
                kind: "snapshot",
                failure: {
                    reason: "pending_input_changed",
                    seq: 4,
                    pendingCount: testCase.expectedPendingCount,
                    pendingBlockedCount: testCase.session.pendingBlockedCount,
                    pendingVersion: testCase.expectedVersion,
                },
            });
        }
    });

    it("re-verifies post-write child rows and action checks in precedence order", async () => {
        const clean = createFakeTx();
        expect(await verifyConditionalSessionSnapshotPostWriteInTx({
            tx: clean.tx,
            sessionId: "sess-1",
            expectedSeq: 4,
            pendingVersion: 2,
        })).toEqual({
            ok: true,
            snapshot: {
                seq: 4,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 2,
            },
        });

        const withNewer = createFakeTx({
            newerMessage: { seq: 5 },
            queuedPendingRow: { id: "pending-1" },
        });
        expect(await verifyConditionalSessionSnapshotPostWriteInTx({
            tx: withNewer.tx,
            sessionId: "sess-1",
            expectedSeq: 4,
            pendingVersion: 2,
            checkAfterSeq: () => ({ reason: "active" as const }),
        })).toEqual({
            ok: false,
            kind: "snapshot",
            failure: {
                reason: "seq_changed",
                seq: 5,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 2,
            },
        });

        const withAction = createFakeTx({
            queuedPendingRow: { id: "pending-1" },
        });
        expect(await verifyConditionalSessionSnapshotPostWriteInTx({
            tx: withAction.tx,
            sessionId: "sess-1",
            expectedSeq: 4,
            pendingVersion: 2,
            checkAfterSeq: () => ({ reason: "active" as const }),
        })).toEqual({
            ok: false,
            kind: "action",
            failure: { reason: "active" },
        });

        const withQueued = createFakeTx({
            queuedPendingRow: { id: "pending-1" },
        });
        expect(await verifyConditionalSessionSnapshotPostWriteInTx({
            tx: withQueued.tx,
            sessionId: "sess-1",
            expectedSeq: 4,
            pendingVersion: 2,
        })).toEqual({
            ok: false,
            kind: "snapshot",
            failure: {
                reason: "pending_input_changed",
                seq: 4,
                pendingCount: 1,
                pendingBlockedCount: 0,
                pendingVersion: 2,
            },
        });
    });
});
