import { z } from "zod";

import { checkSessionAccess, requireAccessLevel } from "@/app/share/accessControl";
import { markSessionParticipantsChanged } from "@/app/session/changeTracking/markSessionParticipantsChanged";
import { buildUpdateSessionUpdate, eventRouter } from "@/app/events/eventRouter";
import { inTx } from "@/storage/inTx";
import { didSessionActivityBadgeContributionChange } from "@/app/activity/accountActivityBadge";
import { refreshSessionParticipantBadgePushes } from "@/app/activity/refreshAccountActivityBadgePushes";
import { activityCache } from "@/app/presence/sessionCache";
import { writeSessionRuntimeActivityProjectionInTx } from "@/app/session/runtimeActivity/writeProjection";
import { randomKeyNaked } from "@/utils/keys/randomKeyNaked";
import { type Fastify } from "../../types";

type ConditionalArchiveTxOutcome =
    | { ok: false; error: "not-found" }
    | { ok: false; error: "session-active" }
    | { ok: false; error: "precondition-failed"; seq: number }
    | {
        ok: true;
        archivedAt: number;
        wasActive: boolean;
        alreadyArchived: boolean;
        accountId: string | undefined;
        participantCursors: readonly { accountId: string; cursor: number }[];
        badgeAttentionChanged: boolean;
        runtimeActivityProjection: Record<string, unknown>;
    };

class ConditionalArchiveTxRollbackError extends Error {
    constructor(readonly outcome: ConditionalArchiveTxOutcome) {
        super("conditional-archive-tx-rollback");
    }
}

export function registerSessionArchiveRoutes(app: Fastify) {
    app.post("/v2/sessions/:sessionId/archive", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string() }),
            response: {
                200: z.object({ success: z.literal(true), archivedAt: z.number() }),
                403: z.object({ error: z.literal("Forbidden") }),
                404: z.object({ error: z.literal("Session not found") }),
                409: z.object({ error: z.literal("session-active") }),
            },
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;

        const access = await checkSessionAccess(userId, sessionId);
        if (!access || !requireAccessLevel(access, "admin")) {
            return reply.code(403).send({ error: "Forbidden" });
        }

        const res = await inTx(async (tx) => {
            const session = await tx.session.findUnique({
                where: { id: sessionId },
                select: {
                    id: true,
                    seq: true,
                    pendingOwnerCount: true,
                    pendingCount: true,
                    pendingBlockedCount: true,
                    lastViewedSessionSeq: true,
                    pendingPermissionRequestCount: true,
                    pendingUserActionRequestCount: true,
                    active: true,
                    archivedAt: true,
                    runtimeActivityState: true,
                    runtimeActivityActiveCount: true,
                    runtimeActivityObservedAt: true,
                    runtimeActivityRevision: true,
                },
            });
            if (!session) {
                return { ok: false as const, error: "not-found" as const };
            }
            if (session.active) {
                return { ok: false as const, error: "session-active" as const };
            }

            const activityResult = await writeSessionRuntimeActivityProjectionInTx({
                tx,
                sessionId,
                completeSnapshot: { state: "unknown", activeCount: 0 },
            });
            if (activityResult.status === "rejected") {
                return { ok: false as const, error: "not-found" as const };
            }
            const updated = await tx.session.update({
                where: { id: sessionId },
                data: { archivedAt: new Date() },
                select: { archivedAt: true },
            });
            const runtimeActivityProjection = activityResult.status === "applied"
                ? {
                    runtimeActivityState: activityResult.projection.state,
                    runtimeActivityRevision: activityResult.projection.revision,
                    runtimeActivityActiveCount: activityResult.projection.activeCount,
                    runtimeActivityObservedAt: activityResult.projection.observedAt,
                }
                : {};

            const participantCursors = await markSessionParticipantsChanged({ tx, sessionId });

            const archivedAt = updated.archivedAt?.getTime();
            if (!archivedAt) {
                return { ok: false as const, error: "not-found" as const };
            }
            return {
                ok: true as const,
                archivedAt,
                participantCursors,
                badgeAttentionChanged: didSessionActivityBadgeContributionChange(session, {
                    ...session,
                    archivedAt: new Date(archivedAt),
                    ...runtimeActivityProjection,
                }),
                runtimeActivityProjection,
            };
        });

        if (!res.ok) {
            if (res.error === "not-found") return reply.code(404).send({ error: "Session not found" });
            if (res.error === "session-active") return reply.code(409).send({ error: "session-active" });
            return reply.code(404).send({ error: "Session not found" });
        }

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
        return reply.send({ success: true, archivedAt: res.archivedAt });
    });

    app.post("/v2/sessions/:sessionId/conditional-archive", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string() }),
            body: z.object({
                expectedSeq: z.number().int().nonnegative(),
                allowActive: z.boolean().optional(),
            }).strict(),
            response: {
                200: z.object({
                    success: z.literal(true),
                    conditional: z.literal(true),
                    archivedAt: z.number(),
                    wasActive: z.boolean(),
                    alreadyArchived: z.boolean(),
                }),
                403: z.object({ error: z.literal("Forbidden") }),
                404: z.object({ error: z.literal("Session not found") }),
                409: z.union([
                    z.object({ error: z.literal("session-active") }),
                    z.object({
                        error: z.literal("session-archive-precondition-failed"),
                        seq: z.number().int().nonnegative(),
                    }),
                ]),
            },
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;
        const { expectedSeq } = request.body;
        const allowActive = request.body.allowActive === true;

        const access = await checkSessionAccess(userId, sessionId);
        if (!access || !requireAccessLevel(access, "admin")) {
            return reply.code(403).send({ error: "Forbidden" });
        }

        let res: ConditionalArchiveTxOutcome;
        try {
            res = await inTx(async (tx): Promise<ConditionalArchiveTxOutcome> => {
                const session = await tx.session.findUnique({
                    where: { id: sessionId },
                    select: {
                        id: true,
                        accountId: true,
                        seq: true,
                        pendingOwnerCount: true,
                        pendingCount: true,
                        pendingBlockedCount: true,
                        lastViewedSessionSeq: true,
                        pendingPermissionRequestCount: true,
                        pendingUserActionRequestCount: true,
                        active: true,
                        archivedAt: true,
                        runtimeActivityState: true,
                        runtimeActivityActiveCount: true,
                        runtimeActivityObservedAt: true,
                        runtimeActivityRevision: true,
                    },
                });
                if (!session) {
                    return { ok: false, error: "not-found" };
                }

                const newerBefore = await tx.sessionMessage.findFirst({
                    where: { sessionId, seq: { gt: expectedSeq } },
                    orderBy: { seq: "desc" },
                    select: { seq: true },
                });
                const currentSeq = typeof session.seq === "number" ? session.seq : 0;
                if (currentSeq !== expectedSeq || newerBefore !== null) {
                    return {
                        ok: false,
                        error: "precondition-failed",
                        seq: Math.max(currentSeq, newerBefore?.seq ?? 0),
                    };
                }

                if (session.archivedAt !== null) {
                    if (!session.active) {
                        return {
                            ok: true,
                            archivedAt: session.archivedAt.getTime(),
                            wasActive: false,
                            alreadyArchived: true,
                            accountId: session.accountId,
                            participantCursors: [],
                            badgeAttentionChanged: false,
                            runtimeActivityProjection: {},
                        };
                    }
                    if (!allowActive) {
                        return { ok: false, error: "session-active" };
                    }
                    const deactivated = await tx.session.updateMany({
                        where: { id: sessionId, seq: expectedSeq, active: true },
                        data: { active: false, publisherGeneration: { increment: 1 }, publisherGenerationLastActiveAt: null },
                    });
                    if (deactivated.count !== 1) {
                        const current = await tx.session.findUnique({
                            where: { id: sessionId },
                            select: { seq: true, active: true, archivedAt: true },
                        });
                        if (!current) {
                            throw new ConditionalArchiveTxRollbackError({ ok: false, error: "not-found" });
                        }
                        if (current.seq !== expectedSeq) {
                            throw new ConditionalArchiveTxRollbackError({
                                ok: false,
                                error: "precondition-failed",
                                seq: current.seq,
                            });
                        }
                        if (current.archivedAt !== null && !current.active) {
                            throw new ConditionalArchiveTxRollbackError({
                                ok: true,
                                archivedAt: current.archivedAt.getTime(),
                                wasActive: false,
                                alreadyArchived: true,
                                accountId: session.accountId,
                                participantCursors: [],
                                badgeAttentionChanged: false,
                                runtimeActivityProjection: {},
                            });
                        }
                        throw new ConditionalArchiveTxRollbackError({
                            ok: false,
                            error: "precondition-failed",
                            seq: current.seq,
                        });
                    }
                    const newerAfterDeactivate = await tx.sessionMessage.findFirst({
                        where: { sessionId, seq: { gt: expectedSeq } },
                        orderBy: { seq: "desc" },
                        select: { seq: true },
                    });
                    if (newerAfterDeactivate !== null) {
                        throw new ConditionalArchiveTxRollbackError({
                            ok: false,
                            error: "precondition-failed",
                            seq: newerAfterDeactivate.seq,
                        });
                    }
                    const participantCursors = await markSessionParticipantsChanged({ tx, sessionId });
                    return {
                        ok: true,
                        archivedAt: session.archivedAt.getTime(),
                        wasActive: true,
                        alreadyArchived: true,
                        accountId: session.accountId,
                        participantCursors,
                        badgeAttentionChanged: false,
                        runtimeActivityProjection: {},
                    };
                }

                if (session.active && !allowActive) {
                    return { ok: false, error: "session-active" };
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
                    if (activityResult.reason === "archived") {
                        const current = await tx.session.findUnique({
                            where: { id: sessionId },
                            select: { seq: true, active: true, archivedAt: true },
                        });
                        if (!current) return { ok: false, error: "not-found" };
                        const newerNow = await tx.sessionMessage.findFirst({
                            where: { sessionId, seq: { gt: expectedSeq } },
                            orderBy: { seq: "desc" },
                            select: { seq: true },
                        });
                        if (current.seq !== expectedSeq || newerNow !== null) {
                            return {
                                ok: false,
                                error: "precondition-failed",
                                seq: Math.max(current.seq, newerNow?.seq ?? 0),
                            };
                        }
                        if (current.archivedAt !== null && !current.active) {
                            return {
                                ok: true,
                                archivedAt: current.archivedAt.getTime(),
                                wasActive: false,
                                alreadyArchived: true,
                                accountId: session.accountId,
                                participantCursors: [],
                                badgeAttentionChanged: false,
                                runtimeActivityProjection: {},
                            };
                        }
                        return { ok: false, error: "session-active" };
                    }
                    return { ok: false, error: "not-found" };
                }

                const archivedAtDate = new Date();
                let wasActive = session.active;
                let transitioned = await tx.session.updateMany({
                    where: {
                        id: sessionId,
                        seq: expectedSeq,
                        archivedAt: null,
                        active: wasActive,
                    },
                    data: {
                        archivedAt: archivedAtDate,
                        ...(wasActive ? { active: false, publisherGeneration: { increment: 1 }, publisherGenerationLastActiveAt: null } : {}),
                    },
                });
                if (transitioned.count !== 1) {
                    const current = await tx.session.findUnique({
                        where: { id: sessionId },
                        select: { seq: true, active: true, archivedAt: true },
                    });
                    if (!current) {
                        throw new ConditionalArchiveTxRollbackError({ ok: false, error: "not-found" });
                    }
                    if (current.seq !== expectedSeq) {
                        throw new ConditionalArchiveTxRollbackError({
                            ok: false,
                            error: "precondition-failed",
                            seq: current.seq,
                        });
                    }
                    if (current.archivedAt !== null) {
                        const newerNow = await tx.sessionMessage.findFirst({
                            where: { sessionId, seq: { gt: expectedSeq } },
                            orderBy: { seq: "desc" },
                            select: { seq: true },
                        });
                        if (newerNow !== null) {
                            throw new ConditionalArchiveTxRollbackError({
                                ok: false,
                                error: "precondition-failed",
                                seq: Math.max(current.seq, newerNow.seq),
                            });
                        }
                        if (!current.active) {
                            throw new ConditionalArchiveTxRollbackError({
                                ok: true,
                                archivedAt: current.archivedAt.getTime(),
                                wasActive: false,
                                alreadyArchived: true,
                                accountId: session.accountId,
                                participantCursors: [],
                                badgeAttentionChanged: false,
                                runtimeActivityProjection: {},
                            });
                        }
                        throw new ConditionalArchiveTxRollbackError({ ok: false, error: "session-active" });
                    }
                    if (current.active && !allowActive) {
                        throw new ConditionalArchiveTxRollbackError({ ok: false, error: "session-active" });
                    }
                    wasActive = current.active;
                    transitioned = await tx.session.updateMany({
                        where: {
                            id: sessionId,
                            seq: expectedSeq,
                            archivedAt: null,
                            active: wasActive,
                        },
                        data: {
                            archivedAt: archivedAtDate,
                            ...(wasActive ? { active: false, publisherGeneration: { increment: 1 }, publisherGenerationLastActiveAt: null } : {}),
                        },
                    });
                    if (transitioned.count !== 1) {
                        const afterRetry = await tx.session.findUnique({
                            where: { id: sessionId },
                            select: { seq: true },
                        });
                        throw new ConditionalArchiveTxRollbackError({
                            ok: false,
                            error: "precondition-failed",
                            seq: afterRetry?.seq ?? current.seq,
                        });
                    }
                }

                const newerAfter = await tx.sessionMessage.findFirst({
                    where: { sessionId, seq: { gt: expectedSeq } },
                    orderBy: { seq: "desc" },
                    select: { seq: true },
                });
                if (newerAfter !== null) {
                    throw new ConditionalArchiveTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        seq: newerAfter.seq,
                    });
                }

                const runtimeActivityProjection = activityResult.status === "applied"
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
                    wasActive,
                    alreadyArchived: false,
                    accountId: session.accountId,
                    participantCursors,
                    badgeAttentionChanged: didSessionActivityBadgeContributionChange(session, {
                        ...session,
                        active: false,
                        archivedAt: archivedAtDate,
                        ...runtimeActivityProjection,
                    }),
                    runtimeActivityProjection,
                };
            });
        } catch (err) {
            if (err instanceof ConditionalArchiveTxRollbackError) {
                res = err.outcome;
            } else {
                throw err;
            }
        }

        if (!res.ok) {
            if (res.error === "not-found") return reply.code(404).send({ error: "Session not found" });
            if (res.error === "session-active") return reply.code(409).send({ error: "session-active" });
            return reply.code(409).send({
                error: "session-archive-precondition-failed",
                seq: res.seq,
            });
        }

        if (res.wasActive) {
            activityCache.markSessionInactive(sessionId, res.accountId ?? userId, res.archivedAt);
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
                    {
                        archivedAt: res.archivedAt,
                        ...(res.wasActive ? { active: false } : {}),
                        ...res.runtimeActivityProjection,
                    },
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
            archivedAt: res.archivedAt,
            wasActive: res.wasActive,
            alreadyArchived: res.alreadyArchived,
        });
    });

    app.post("/v2/sessions/:sessionId/unarchive", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string() }),
            response: {
                200: z.object({ success: z.literal(true), archivedAt: z.null() }),
                403: z.object({ error: z.literal("Forbidden") }),
                404: z.object({ error: z.literal("Session not found") }),
            },
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;

        const access = await checkSessionAccess(userId, sessionId);
        if (!access || !requireAccessLevel(access, "admin")) {
            return reply.code(403).send({ error: "Forbidden" });
        }

        const res = await inTx(async (tx) => {
            const session = await tx.session.findUnique({
                where: { id: sessionId },
                select: {
                    id: true,
                    seq: true,
                    pendingOwnerCount: true,
                    pendingCount: true,
                    pendingBlockedCount: true,
                    lastViewedSessionSeq: true,
                    pendingPermissionRequestCount: true,
                    pendingUserActionRequestCount: true,
                    active: true,
                    archivedAt: true,
                },
            });
            if (!session) {
                return { ok: false as const };
            }
            if (session.archivedAt === null) {
                return {
                    ok: true as const,
                    participantCursors: [],
                    badgeAttentionChanged: false,
                };
            }

            const transitioned = await tx.session.updateMany({
                where: { id: sessionId, archivedAt: session.archivedAt },
                data: { archivedAt: null },
            });
            if (transitioned.count !== 1) {
                const current = await tx.session.findUnique({
                    where: { id: sessionId },
                    select: { archivedAt: true },
                });
                if (!current) return { ok: false as const };
                if (current.archivedAt === null) {
                    return {
                        ok: true as const,
                        participantCursors: [],
                        badgeAttentionChanged: false,
                    };
                }
                throw new Error("Concurrent session unarchive did not converge");
            }
            const participantCursors = await markSessionParticipantsChanged({ tx, sessionId });
            return {
                ok: true as const,
                participantCursors,
                badgeAttentionChanged: didSessionActivityBadgeContributionChange(session, {
                    ...session,
                    archivedAt: null,
                }),
            };
        });

        if (!res.ok) {
            return reply.code(404).send({ error: "Session not found" });
        }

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
                { archivedAt: null },
            );
            eventRouter.emitUpdate({
                userId: accountId,
                payload,
                recipientFilter: { type: "all-interested-in-session", sessionId },
            });
        }));
        return reply.send({ success: true, archivedAt: null });
    });
}
