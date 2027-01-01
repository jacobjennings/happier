import { z } from "zod";
import type { SessionRuntimeActivityState } from "@happier-dev/protocol";

import { checkSessionAccess, requireAccessLevel } from "@/app/share/accessControl";
import {
    markSessionParticipantsChanged,
    type SessionParticipantCursor,
} from "@/app/session/changeTracking/markSessionParticipantsChanged";
import { buildUpdateSessionUpdate, eventRouter } from "@/app/events/eventRouter";
import { inTx, type Tx } from "@/storage/inTx";
import { didSessionActivityBadgeContributionChange } from "@/app/activity/accountActivityBadge";
import { refreshSessionParticipantBadgePushes } from "@/app/activity/refreshAccountActivityBadgePushes";
import {
    buildConditionalSessionSnapshotWhereGuard,
    CONDITIONAL_SESSION_SNAPSHOT_GUARD_FAILURE_REASONS,
    CONDITIONAL_SESSION_SNAPSHOT_GUARD_SELECT,
    evaluateConditionalSessionSnapshotGuardInTx,
    readConditionalSessionSnapshotSummary,
    verifyConditionalSessionSnapshotPostWriteInTx,
    type ConditionalSessionSnapshotGuardFailureReason,
    type ConditionalSessionSnapshotRow,
    type ConditionalSessionSnapshotSummary,
} from "@/app/session/conditionalSessionSnapshotGuard";
import { writeSessionRuntimeActivityProjectionInTx } from "@/app/session/runtimeActivity/writeProjection";
import { activityCache } from "@/app/presence/sessionCache";
import { randomKeyNaked } from "@/utils/keys/randomKeyNaked";
import { type Fastify } from "../../types";

type ConditionalArchiveIdlePreconditionReason =
    | ConditionalSessionSnapshotGuardFailureReason
    | "active"
    | "publisher_generation_changed";

type RuntimeActivityUpdateFields = {
    runtimeActivityState?: SessionRuntimeActivityState;
    runtimeActivityRevision?: number;
    runtimeActivityActiveCount?: number;
    runtimeActivityObservedAt?: number | null;
};

type ConditionalArchiveIdleTxOutcome =
    | {
        ok: true;
        archivedAt: number;
        pendingVersion: number;
        alreadyArchived: boolean;
        participantCursors: SessionParticipantCursor[];
        badgeAttentionChanged: boolean;
        runtimeActivityProjection: RuntimeActivityUpdateFields;
    }
    | { ok: false; error: "not-found" }
    | {
        ok: false;
        error: "precondition-failed";
        reason: ConditionalArchiveIdlePreconditionReason;
        seq: number;
        pendingCount: number;
        pendingBlockedCount: number;
        pendingVersion: number;
    };

class ConditionalArchiveIdleTxRollbackError extends Error {
    readonly outcome: ConditionalArchiveIdleTxOutcome;

    constructor(outcome: ConditionalArchiveIdleTxOutcome) {
        super("conditional-archive-stopped-rollback");
        this.outcome = outcome;
    }
}

const SESSION_PRECONDITION_SELECT = {
    id: true,
    ...CONDITIONAL_SESSION_SNAPSHOT_GUARD_SELECT,
    lastViewedSessionSeq: true,
    pendingPermissionRequestCount: true,
    pendingUserActionRequestCount: true,
    active: true,
    publisherGeneration: true,
    archivedAt: true,
    runtimeActivityState: true,
    runtimeActivityActiveCount: true,
    runtimeActivityObservedAt: true,
    runtimeActivityRevision: true,
} as const;

interface LoadedSessionRow extends ConditionalSessionSnapshotRow {
    readonly id: string;
    readonly lastViewedSessionSeq: number | null;
    readonly pendingPermissionRequestCount: number;
    readonly pendingUserActionRequestCount: number;
    readonly active: boolean;
    readonly publisherGeneration: bigint;
    readonly archivedAt: Date | null;
    readonly runtimeActivityState: string;
    readonly runtimeActivityActiveCount: number;
    readonly runtimeActivityObservedAt: bigint | null;
    readonly runtimeActivityRevision: bigint;
}

function buildActivePreconditionFailure(
    snapshot: ConditionalSessionSnapshotSummary,
): ConditionalArchiveIdleTxOutcome {
    return {
        ok: false,
        error: "precondition-failed",
        reason: "active",
        seq: snapshot.seq,
        pendingCount: snapshot.pendingCount,
        pendingBlockedCount: snapshot.pendingBlockedCount,
        pendingVersion: snapshot.pendingVersion,
    };
}

function buildAlreadyArchivedOutcome(params: Readonly<{
    archivedAt: Date;
    pendingVersion: number;
}>): ConditionalArchiveIdleTxOutcome {
    return {
        ok: true,
        archivedAt: params.archivedAt.getTime(),
        pendingVersion: params.pendingVersion,
        alreadyArchived: true,
        participantCursors: [],
        badgeAttentionChanged: false,
        runtimeActivityProjection: {},
    };
}

async function evaluateIdleArchivePrecondition(params: Readonly<{
    tx: Tx;
    sessionId: string;
    session: LoadedSessionRow;
    expectedSeq: number;
    expectedPendingVersion: number;
    expectedPublisherGeneration: bigint;
}>): Promise<ConditionalArchiveIdleTxOutcome | null> {
    const { tx, sessionId, session, expectedSeq, expectedPendingVersion, expectedPublisherGeneration } = params;
    const guard = await evaluateConditionalSessionSnapshotGuardInTx({
        tx,
        sessionId,
        session,
        expectedSeq,
        expectedPendingVersion,
        checkAfterSeq: (snapshot) => {
            if (session.active || activityCache.isSessionObservedActive(sessionId)) {
                return buildActivePreconditionFailure(snapshot);
            }
            return null;
        },
    });
    if (!guard.ok) {
        if (guard.kind === "action") {
            return guard.failure;
        }
        return {
            ok: false,
            error: "precondition-failed",
            reason: guard.failure.reason,
            seq: guard.failure.seq,
            pendingCount: guard.failure.pendingCount,
            pendingBlockedCount: guard.failure.pendingBlockedCount,
            pendingVersion: guard.failure.pendingVersion,
        };
    }

    // Even a publisher that has already closed supersedes the stopped lifetime.
    if (session.publisherGeneration !== expectedPublisherGeneration) {
        return {
            ok: false,
            error: "precondition-failed",
            reason: "publisher_generation_changed",
            ...guard.snapshot,
        };
    }
    return null;
}

async function resolveIdleArchiveConflictOutcomeInTx(params: Readonly<{
    tx: Tx;
    sessionId: string;
    expectedSeq: number;
    expectedPendingVersion: number;
    expectedPublisherGeneration: bigint;
}>): Promise<ConditionalArchiveIdleTxOutcome> {
    const { tx, sessionId, expectedSeq, expectedPendingVersion, expectedPublisherGeneration } = params;
    const current = await tx.session.findUnique({
        where: { id: sessionId },
        select: SESSION_PRECONDITION_SELECT,
    });
    if (!current) {
        return { ok: false, error: "not-found" };
    }
    const failureNow = await evaluateIdleArchivePrecondition({
        tx,
        sessionId,
        session: current,
        expectedSeq,
        expectedPendingVersion,
        expectedPublisherGeneration,
    });
    if (failureNow !== null) {
        return failureNow;
    }
    if (current.archivedAt !== null) {
        return buildAlreadyArchivedOutcome({
            archivedAt: current.archivedAt,
            pendingVersion: current.pendingVersion,
        });
    }
    const currentSnapshot = readConditionalSessionSnapshotSummary(current);
    return {
        ok: false,
        error: "precondition-failed",
        reason: "seq_changed",
        seq: currentSnapshot.seq,
        pendingCount: currentSnapshot.pendingCount,
        pendingBlockedCount: currentSnapshot.pendingBlockedCount,
        pendingVersion: currentSnapshot.pendingVersion,
    };
}

export function registerSessionConditionalArchiveIdleRoute(app: Fastify) {
    app.post("/v2/sessions/:sessionId/conditional-archive-stopped", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string() }),
            body: z.object({
                expectedSeq: z.number().int().min(0),
                expectedPendingVersion: z.number().int().min(0),
                expectedPublisherGeneration: z.number().int().nonnegative().safe(),
            }),
            response: {
                200: z.object({
                    success: z.literal(true),
                    conditional: z.literal(true),
                    idle: z.literal(true),
                    archivedAt: z.number().int().nonnegative(),
                    expectedSeq: z.number().int().nonnegative(),
                    pendingVersion: z.number().int().nonnegative(),
                    publisherGeneration: z.number().int().nonnegative().safe(),
                    wasActive: z.literal(false),
                    alreadyArchived: z.boolean(),
                }),
                403: z.object({ error: z.literal("Forbidden") }),
                404: z.object({ error: z.literal("Session not found") }),
                409: z.object({
                    error: z.literal("session-archive-precondition-failed"),
                    reason: z.enum([
                        ...CONDITIONAL_SESSION_SNAPSHOT_GUARD_FAILURE_REASONS,
                        "active",
                        "publisher_generation_changed",
                    ]),
                    seq: z.number().int().nonnegative(),
                    pendingCount: z.number().int().nonnegative(),
                    pendingBlockedCount: z.number().int().nonnegative(),
                    pendingVersion: z.number().int().nonnegative(),
                }),
            },
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;
        const { expectedSeq, expectedPendingVersion } = request.body;
        const expectedPublisherGeneration = BigInt(request.body.expectedPublisherGeneration);

        const access = await checkSessionAccess(userId, sessionId);
        if (!access || !requireAccessLevel(access, "admin")) {
            return reply.code(403).send({ error: "Forbidden" });
        }

        let res: ConditionalArchiveIdleTxOutcome;
        try {
            res = await inTx(async (tx): Promise<ConditionalArchiveIdleTxOutcome> => {
                const session = await tx.session.findUnique({
                    where: { id: sessionId },
                    select: SESSION_PRECONDITION_SELECT,
                });
                if (!session) {
                    return { ok: false, error: "not-found" };
                }

                const failureBefore = await evaluateIdleArchivePrecondition({
                    tx,
                    sessionId,
                    session,
                    expectedSeq,
                    expectedPendingVersion,
                    expectedPublisherGeneration,
                });
                if (failureBefore !== null) {
                    return failureBefore;
                }

                if (session.archivedAt !== null) {
                    return buildAlreadyArchivedOutcome({
                        archivedAt: session.archivedAt,
                        pendingVersion: session.pendingVersion,
                    });
                }

                const activityResult = await writeSessionRuntimeActivityProjectionInTx({
                    tx,
                    sessionId,
                    completeSnapshot: { state: "unknown", activeCount: 0 },
                });
                if (activityResult.status === "rejected") {
                    if (activityResult.reason === "not_found") {
                        return { ok: false, error: "not-found" };
                    }
                    return await resolveIdleArchiveConflictOutcomeInTx({
                        tx,
                        sessionId,
                        expectedSeq,
                        expectedPendingVersion,
                        expectedPublisherGeneration,
                    });
                }

                const archivedAtDate = new Date();
                const transitioned = await tx.session.updateMany({
                    where: {
                        ...buildConditionalSessionSnapshotWhereGuard({
                            sessionId,
                            expectedSeq,
                            expectedPendingVersion,
                        }),
                        publisherGeneration: expectedPublisherGeneration,
                        archivedAt: null,
                        active: false,
                    },
                    data: {
                        archivedAt: archivedAtDate,
                    },
                });
                if (transitioned.count !== 1) {
                    throw new ConditionalArchiveIdleTxRollbackError(
                        await resolveIdleArchiveConflictOutcomeInTx({
                            tx,
                            sessionId,
                            expectedSeq,
                            expectedPendingVersion,
                            expectedPublisherGeneration,
                        }),
                    );
                }

                // Re-verify child rows and observed presence inside the transaction after taking
                // the Session write lock so concurrent message/pending inserts or heartbeat
                // reactivation under read-committed isolation roll back archival atomically.
                const postWriteGuard = await verifyConditionalSessionSnapshotPostWriteInTx({
                    tx,
                    sessionId,
                    expectedSeq,
                    pendingVersion: expectedPendingVersion,
                    checkAfterSeq: (snapshot) => {
                        if (activityCache.isSessionObservedActive(sessionId)) {
                            return buildActivePreconditionFailure(snapshot);
                        }
                        return null;
                    },
                });
                if (!postWriteGuard.ok) {
                    throw new ConditionalArchiveIdleTxRollbackError(
                        postWriteGuard.kind === "action"
                            ? postWriteGuard.failure
                            : {
                                ok: false,
                                error: "precondition-failed",
                                reason: postWriteGuard.failure.reason,
                                seq: postWriteGuard.failure.seq,
                                pendingCount: postWriteGuard.failure.pendingCount,
                                pendingBlockedCount: postWriteGuard.failure.pendingBlockedCount,
                                pendingVersion: postWriteGuard.failure.pendingVersion,
                            },
                    );
                }

                const runtimeActivityProjection: RuntimeActivityUpdateFields = activityResult.status === "applied"
                    ? {
                        runtimeActivityState: activityResult.projection.state,
                        runtimeActivityRevision: activityResult.projection.revision,
                        runtimeActivityActiveCount: activityResult.projection.activeCount,
                        runtimeActivityObservedAt: activityResult.projection.observedAt,
                    }
                    : {};

                const participantCursors = await markSessionParticipantsChanged({ tx, sessionId });
                const archivedAt = archivedAtDate.getTime();
                return {
                    ok: true,
                    archivedAt,
                    pendingVersion: expectedPendingVersion,
                    alreadyArchived: false,
                    participantCursors,
                    badgeAttentionChanged: didSessionActivityBadgeContributionChange(session, {
                        ...session,
                        archivedAt: archivedAtDate,
                        ...runtimeActivityProjection,
                    }),
                    runtimeActivityProjection,
                };
            });
        } catch (err) {
            if (err instanceof ConditionalArchiveIdleTxRollbackError) {
                res = err.outcome;
            } else {
                throw err;
            }
        }

        if (!res.ok) {
            if (res.error === "not-found") {
                return reply.code(404).send({ error: "Session not found" });
            }
            return reply.code(409).send({
                error: "session-archive-precondition-failed",
                reason: res.reason,
                seq: res.seq,
                pendingCount: res.pendingCount,
                pendingBlockedCount: res.pendingBlockedCount,
                pendingVersion: res.pendingVersion,
            });
        }

        if (res.participantCursors.length > 0) {
            await refreshSessionParticipantBadgePushes({
                badgeAttentionChanged: res.badgeAttentionChanged,
                participantCursors: res.participantCursors,
            });
            await Promise.all(res.participantCursors.map(async ({ accountId, cursor }) => {
                const payload = buildUpdateSessionUpdate(
                    sessionId,
                    cursor,
                    randomKeyNaked(12),
                    undefined,
                    undefined,
                    { archivedAt: res.archivedAt, ...res.runtimeActivityProjection },
                );
                eventRouter.emitUpdate({
                    userId: accountId,
                    payload,
                    recipientFilter: { type: "all-interested-in-session", sessionId },
                });
            }));
        }

        return reply.send({
            success: true,
            conditional: true,
            idle: true,
            archivedAt: res.archivedAt,
            expectedSeq,
            pendingVersion: res.pendingVersion,
            publisherGeneration: request.body.expectedPublisherGeneration,
            wasActive: false,
            alreadyArchived: res.alreadyArchived,
        });
    });
}
