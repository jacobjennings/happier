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
import { writeSessionRuntimeActivityProjectionInTx } from "@/app/session/runtimeActivity/writeProjection";
import { activityCache } from "@/app/presence/sessionCache";
import { randomKeyNaked } from "@/utils/keys/randomKeyNaked";
import { type Fastify } from "../../types";

type ConditionalArchiveIdlePreconditionReason =
    | "seq_changed"
    | "pending_input_changed"
    | "active";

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
        accountId: string;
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
        super("conditional-archive-idle-rollback");
        this.outcome = outcome;
    }
}

const SESSION_PRECONDITION_SELECT = {
    id: true,
    accountId: true,
    seq: true,
    pendingOwnerCount: true,
    pendingCount: true,
    pendingBlockedCount: true,
    pendingVersion: true,
    pendingActivationRequestId: true,
    lastViewedSessionSeq: true,
    pendingPermissionRequestCount: true,
    pendingUserActionRequestCount: true,
    active: true,
    archivedAt: true,
    runtimeActivityState: true,
    runtimeActivityActiveCount: true,
    runtimeActivityObservedAt: true,
    runtimeActivityRevision: true,
} as const;

type LoadedSessionRow = {
    id: string;
    accountId: string;
    seq: number;
    pendingOwnerCount: number;
    pendingCount: number;
    pendingBlockedCount: number;
    pendingVersion: number;
    pendingActivationRequestId: string | null;
    lastViewedSessionSeq: number | null;
    pendingPermissionRequestCount: number;
    pendingUserActionRequestCount: number;
    active: boolean;
    archivedAt: Date | null;
    runtimeActivityState: string;
    runtimeActivityActiveCount: number;
    runtimeActivityObservedAt: bigint | null;
    runtimeActivityRevision: bigint;
};

async function evaluateIdleArchivePrecondition(params: Readonly<{
    tx: Tx;
    sessionId: string;
    session: LoadedSessionRow;
    expectedSeq: number;
    expectedPendingVersion: number;
}>): Promise<ConditionalArchiveIdleTxOutcome | null> {
    const { tx, sessionId, session, expectedSeq, expectedPendingVersion } = params;
    const currentSeq = typeof session.seq === "number" ? session.seq : 0;
    const pendingCount = typeof session.pendingCount === "number" ? session.pendingCount : 0;
    const pendingBlockedCount = typeof session.pendingBlockedCount === "number" ? session.pendingBlockedCount : 0;
    const pendingOwnerCount = typeof session.pendingOwnerCount === "number" ? session.pendingOwnerCount : 0;
    const pendingVersion = typeof session.pendingVersion === "number" ? session.pendingVersion : 0;

    const newerMessage = await tx.sessionMessage.findFirst({
        where: { sessionId, seq: { gt: expectedSeq } },
        orderBy: { seq: "desc" },
        select: { seq: true },
    });
    if (currentSeq !== expectedSeq || newerMessage !== null) {
        return {
            ok: false,
            error: "precondition-failed",
            reason: "seq_changed",
            seq: Math.max(currentSeq, newerMessage?.seq ?? 0),
            pendingCount,
            pendingBlockedCount,
            pendingVersion,
        };
    }

    if (session.active || activityCache.isSessionObservedActive(sessionId)) {
        return {
            ok: false,
            error: "precondition-failed",
            reason: "active",
            seq: currentSeq,
            pendingCount,
            pendingBlockedCount,
            pendingVersion,
        };
    }

    const queuedPendingRow = await tx.sessionPendingMessage.findFirst({
        where: { sessionId, status: "queued" },
        select: { id: true },
    });
    if (
        pendingCount > 0
        || pendingBlockedCount > 0
        || pendingOwnerCount > 0
        || session.pendingActivationRequestId !== null
        || queuedPendingRow !== null
        || pendingVersion !== expectedPendingVersion
    ) {
        return {
            ok: false,
            error: "precondition-failed",
            reason: "pending_input_changed",
            seq: currentSeq,
            pendingCount: Math.max(pendingCount, queuedPendingRow ? 1 : 0),
            pendingBlockedCount,
            pendingVersion,
        };
    }

    return null;
}

export function registerSessionConditionalArchiveIdleRoute(app: Fastify) {
    app.post("/v2/sessions/:sessionId/conditional-archive-idle", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string() }),
            body: z.object({
                expectedSeq: z.number().int().min(0),
                expectedPendingVersion: z.number().int().min(0),
            }),
            response: {
                200: z.object({
                    success: z.literal(true),
                    conditional: z.literal(true),
                    idle: z.literal(true),
                    archivedAt: z.number().int().nonnegative(),
                    expectedSeq: z.number().int().nonnegative(),
                    pendingVersion: z.number().int().nonnegative(),
                    wasActive: z.literal(false),
                    alreadyArchived: z.boolean(),
                }),
                403: z.object({ error: z.literal("Forbidden") }),
                404: z.object({ error: z.literal("Session not found") }),
                409: z.object({
                    error: z.literal("session-archive-precondition-failed"),
                    reason: z.enum(["seq_changed", "pending_input_changed", "active"]),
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
                });
                if (failureBefore !== null) {
                    return failureBefore;
                }

                if (session.archivedAt !== null) {
                    return {
                        ok: true,
                        archivedAt: session.archivedAt.getTime(),
                        pendingVersion: session.pendingVersion,
                        alreadyArchived: true,
                        accountId: session.accountId,
                        participantCursors: [],
                        badgeAttentionChanged: false,
                        runtimeActivityProjection: {},
                    };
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
                    });
                    if (failureNow !== null) {
                        return failureNow;
                    }
                    if (current.archivedAt !== null) {
                        return {
                            ok: true,
                            archivedAt: current.archivedAt.getTime(),
                            pendingVersion: current.pendingVersion,
                            alreadyArchived: true,
                            accountId: current.accountId,
                            participantCursors: [],
                            badgeAttentionChanged: false,
                            runtimeActivityProjection: {},
                        };
                    }
                    return {
                        ok: false,
                        error: "precondition-failed",
                        reason: "seq_changed",
                        seq: current.seq,
                        pendingCount: current.pendingCount,
                        pendingBlockedCount: current.pendingBlockedCount,
                        pendingVersion: current.pendingVersion,
                    };
                }

                const archivedAtDate = new Date();
                const transitioned = await tx.session.updateMany({
                    where: {
                        id: sessionId,
                        seq: expectedSeq,
                        archivedAt: null,
                        active: false,
                        pendingCount: 0,
                        pendingBlockedCount: 0,
                        pendingOwnerCount: 0,
                        pendingActivationRequestId: null,
                        pendingVersion: expectedPendingVersion,
                    },
                    data: {
                        archivedAt: archivedAtDate,
                    },
                });
                if (transitioned.count !== 1) {
                    const current = await tx.session.findUnique({
                        where: { id: sessionId },
                        select: SESSION_PRECONDITION_SELECT,
                    });
                    if (!current) {
                        throw new ConditionalArchiveIdleTxRollbackError({ ok: false, error: "not-found" });
                    }
                    const failureNow = await evaluateIdleArchivePrecondition({
                        tx,
                        sessionId,
                        session: current,
                        expectedSeq,
                        expectedPendingVersion,
                    });
                    if (failureNow !== null) {
                        throw new ConditionalArchiveIdleTxRollbackError(failureNow);
                    }
                    if (current.archivedAt !== null) {
                        throw new ConditionalArchiveIdleTxRollbackError({
                            ok: true,
                            archivedAt: current.archivedAt.getTime(),
                            pendingVersion: current.pendingVersion,
                            alreadyArchived: true,
                            accountId: current.accountId,
                            participantCursors: [],
                            badgeAttentionChanged: false,
                            runtimeActivityProjection: {},
                        });
                    }
                    throw new ConditionalArchiveIdleTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: "seq_changed",
                        seq: current.seq,
                        pendingCount: current.pendingCount,
                        pendingBlockedCount: current.pendingBlockedCount,
                        pendingVersion: current.pendingVersion,
                    });
                }

                // Re-verify child rows and observed presence inside the transaction after taking
                // the Session write lock so concurrent message/pending inserts or heartbeat
                // reactivation under read-committed isolation roll back archival atomically.
                const [newerAfter, queuedPendingAfter] = await Promise.all([
                    tx.sessionMessage.findFirst({
                        where: { sessionId, seq: { gt: expectedSeq } },
                        orderBy: { seq: "desc" },
                        select: { seq: true },
                    }),
                    tx.sessionPendingMessage.findFirst({
                        where: { sessionId, status: "queued" },
                        select: { id: true },
                    }),
                ]);
                if (newerAfter !== null) {
                    throw new ConditionalArchiveIdleTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: "seq_changed",
                        seq: newerAfter.seq,
                        pendingCount: 0,
                        pendingBlockedCount: 0,
                        pendingVersion: expectedPendingVersion,
                    });
                }
                if (activityCache.isSessionObservedActive(sessionId)) {
                    throw new ConditionalArchiveIdleTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: "active",
                        seq: expectedSeq,
                        pendingCount: 0,
                        pendingBlockedCount: 0,
                        pendingVersion: expectedPendingVersion,
                    });
                }
                if (queuedPendingAfter !== null) {
                    throw new ConditionalArchiveIdleTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: "pending_input_changed",
                        seq: expectedSeq,
                        pendingCount: 1,
                        pendingBlockedCount: 0,
                        pendingVersion: expectedPendingVersion,
                    });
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
                    accountId: session.accountId,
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

        activityCache.markSessionInactive(sessionId, res.accountId ?? userId, res.archivedAt);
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
            wasActive: false,
            alreadyArchived: res.alreadyArchived,
        });
    });
}
