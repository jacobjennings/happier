import { z } from "zod";

import { checkSessionAccess, requireAccessLevel } from "@/app/share/accessControl";
import { markSessionParticipantsChanged } from "@/app/session/changeTracking/markSessionParticipantsChanged";
import { buildUpdateSessionUpdate, eventRouter } from "@/app/events/eventRouter";
import { activityCache } from "@/app/presence/sessionCache";
import { inTx } from "@/storage/inTx";
import { didSessionActivityBadgeContributionChange } from "@/app/activity/accountActivityBadge";
import { refreshSessionParticipantBadgePushes } from "@/app/activity/refreshAccountActivityBadgePushes";
import { writeSessionRuntimeActivityProjectionInTx } from "@/app/session/runtimeActivity/writeProjection";
import { randomKeyNaked } from "@/utils/keys/randomKeyNaked";
import { type Fastify } from "../../types";

type ConditionalStopConflictReason =
    | "seq_changed"
    | "pending_input_changed"
    | "publisher_generation_changed"
    | "archived";

type ConditionalStopTxOutcome =
    | Readonly<{
        ok: true;
        accountId: string;
        seq: number;
        pendingVersion: number;
        publisherGeneration: number;
        wasActive: boolean;
        alreadyInactive: boolean;
        participantCursors: ReadonlyArray<{ accountId: string; cursor: number }>;
        badgeAttentionChanged: boolean;
        runtimeActivityProjection: Readonly<Record<string, unknown>>;
    }>
    | Readonly<{ ok: false; error: "not-found" }>
    | Readonly<{
        ok: false;
        error: "precondition-failed";
        reason: ConditionalStopConflictReason;
        seq: number;
        pendingCount: number;
        pendingBlockedCount: number;
        pendingVersion: number;
        publisherGeneration: number;
        archivedAt?: number;
    }>;

class ConditionalStopTxRollbackError extends Error {
    readonly outcome: ConditionalStopTxOutcome;

    constructor(outcome: ConditionalStopTxOutcome) {
        super("conditional-stop-tx-rollback");
        this.outcome = outcome;
    }
}

function readPublisherGenerationBigInt(value: unknown): bigint {
    if (typeof value === "bigint") {
        return value >= 0n ? value : 0n;
    }
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        return BigInt(value);
    }
    return 0n;
}

function toSafePublisherGenerationNumber(value: bigint): number {
    if (value <= 0n) return 0;
    if (value >= BigInt(Number.MAX_SAFE_INTEGER)) {
        return Number.MAX_SAFE_INTEGER;
    }
    return Number(value);
}

export function registerSessionConditionalStopRoute(app: Fastify) {
    app.post("/v2/sessions/:sessionId/conditional-stop", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string() }),
            body: z.object({
                expectedSeq: z.number().int().min(0),
                expectedPendingVersion: z.number().int().min(0).optional(),
                expectedPublisherGeneration: z.number().int().min(0).safe().optional(),
            }).strict(),
            response: {
                200: z.object({
                    success: z.literal(true),
                    conditional: z.literal(true),
                    seq: z.number().int().min(0),
                    pendingVersion: z.number().int().min(0),
                    publisherGeneration: z.number().int().min(0).safe(),
                    wasActive: z.boolean(),
                    alreadyInactive: z.boolean(),
                }),
                403: z.object({ error: z.literal("Forbidden") }),
                404: z.object({ error: z.literal("Session not found") }),
                409: z.object({
                    error: z.literal("session-stop-precondition-failed"),
                    reason: z.enum([
                        "seq_changed",
                        "pending_input_changed",
                        "publisher_generation_changed",
                        "archived",
                    ]),
                    seq: z.number().int().min(0),
                    pendingCount: z.number().int().min(0),
                    pendingBlockedCount: z.number().int().min(0),
                    pendingVersion: z.number().int().min(0),
                    publisherGeneration: z.number().int().min(0).safe(),
                    archivedAt: z.number().int().min(0).optional(),
                }),
            },
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;
        const { expectedSeq, expectedPendingVersion, expectedPublisherGeneration } = request.body;
        const expectedPublisherGenerationBigInt = expectedPublisherGeneration !== undefined
            ? BigInt(expectedPublisherGeneration)
            : undefined;

        const access = await checkSessionAccess(userId, sessionId);
        if (!access || !requireAccessLevel(access, "admin")) {
            return reply.code(403).send({ error: "Forbidden" });
        }

        let res: ConditionalStopTxOutcome;
        try {
            res = await inTx(async (tx): Promise<ConditionalStopTxOutcome> => {
                const session = await tx.session.findUnique({
                    where: { id: sessionId },
                    select: {
                        id: true,
                        accountId: true,
                        seq: true,
                        pendingOwnerCount: true,
                        pendingCount: true,
                        pendingBlockedCount: true,
                        pendingVersion: true,
                        pendingActivationRequestId: true,
                        publisherGeneration: true,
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

                const currentSeq = typeof session.seq === "number" ? session.seq : 0;
                const pendingOwnerCount = typeof session.pendingOwnerCount === "number" ? session.pendingOwnerCount : 0;
                const pendingCount = typeof session.pendingCount === "number" ? session.pendingCount : 0;
                const pendingBlockedCount = typeof session.pendingBlockedCount === "number" ? session.pendingBlockedCount : 0;
                const pendingVersion = typeof session.pendingVersion === "number" ? session.pendingVersion : 0;
                const currentPublisherGenerationBigInt = readPublisherGenerationBigInt(session.publisherGeneration);
                const currentPublisherGeneration = toSafePublisherGenerationNumber(currentPublisherGenerationBigInt);

                if (session.archivedAt !== null) {
                    return {
                        ok: false,
                        error: "precondition-failed",
                        reason: "archived",
                        seq: currentSeq,
                        pendingCount,
                        pendingBlockedCount,
                        pendingVersion,
                        publisherGeneration: currentPublisherGeneration,
                        archivedAt: session.archivedAt.getTime(),
                    };
                }

                const newerBefore = await tx.sessionMessage.findFirst({
                    where: { sessionId, seq: { gt: expectedSeq } },
                    orderBy: { seq: "desc" },
                    select: { seq: true },
                });
                if (currentSeq !== expectedSeq || newerBefore !== null) {
                    return {
                        ok: false,
                        error: "precondition-failed",
                        reason: "seq_changed",
                        seq: Math.max(currentSeq, newerBefore?.seq ?? 0),
                        pendingCount,
                        pendingBlockedCount,
                        pendingVersion,
                        publisherGeneration: currentPublisherGeneration,
                    };
                }

                const pendingRowBefore = await tx.sessionPendingMessage.findFirst({
                    where: { sessionId, status: "queued" },
                    select: { id: true },
                });
                if (
                    pendingCount > 0
                    || pendingBlockedCount > 0
                    || pendingOwnerCount > 0
                    || session.pendingActivationRequestId !== null
                    || pendingRowBefore !== null
                    || (expectedPendingVersion !== undefined && pendingVersion !== expectedPendingVersion)
                ) {
                    return {
                        ok: false,
                        error: "precondition-failed",
                        reason: "pending_input_changed",
                        seq: currentSeq,
                        pendingCount: Math.max(pendingCount, pendingRowBefore ? 1 : 0),
                        pendingBlockedCount,
                        pendingVersion,
                        publisherGeneration: currentPublisherGeneration,
                    };
                }

                if (
                    expectedPublisherGenerationBigInt !== undefined
                    && currentPublisherGenerationBigInt !== expectedPublisherGenerationBigInt
                ) {
                    return {
                        ok: false,
                        error: "precondition-failed",
                        reason: "publisher_generation_changed",
                        seq: currentSeq,
                        pendingCount,
                        pendingBlockedCount,
                        pendingVersion,
                        publisherGeneration: currentPublisherGeneration,
                    };
                }

                if (!session.active) {
                    return {
                        ok: true,
                        accountId: session.accountId,
                        seq: expectedSeq,
                        pendingVersion,
                        publisherGeneration: currentPublisherGeneration,
                        wasActive: false,
                        alreadyInactive: true,
                        participantCursors: [],
                        badgeAttentionChanged: false,
                        runtimeActivityProjection: {},
                    };
                }

                // Deactivate and clear publisherGenerationLastActiveAt (matching closeBinding)
                // BEFORE updating runtime activity so we hold the session row lock and leave
                // publisherGeneration unchanged for idempotent retries of the same snapshot.
                const deactivated = await tx.session.updateMany({
                    where: {
                        id: sessionId,
                        seq: expectedSeq,
                        archivedAt: null,
                        active: true,
                        pendingCount: 0,
                        pendingBlockedCount: 0,
                        pendingOwnerCount: 0,
                        pendingActivationRequestId: null,
                        ...(expectedPendingVersion !== undefined ? { pendingVersion: expectedPendingVersion } : {}),
                        ...(expectedPublisherGenerationBigInt !== undefined
                            ? { publisherGeneration: expectedPublisherGenerationBigInt }
                            : {}),
                    },
                    data: {
                        active: false,
                        publisherGenerationLastActiveAt: null,
                    },
                });
                if (deactivated.count !== 1) {
                    const current = await tx.session.findUnique({
                        where: { id: sessionId },
                        select: {
                            accountId: true,
                            seq: true,
                            active: true,
                            archivedAt: true,
                            pendingOwnerCount: true,
                            pendingCount: true,
                            pendingBlockedCount: true,
                            pendingVersion: true,
                            pendingActivationRequestId: true,
                            publisherGeneration: true,
                        },
                    });
                    if (!current) {
                        throw new ConditionalStopTxRollbackError({ ok: false, error: "not-found" });
                    }
                    const currentGenBigInt = readPublisherGenerationBigInt(current.publisherGeneration);
                    const currentGen = toSafePublisherGenerationNumber(currentGenBigInt);
                    if (current.archivedAt !== null) {
                        throw new ConditionalStopTxRollbackError({
                            ok: false,
                            error: "precondition-failed",
                            reason: "archived",
                            seq: current.seq,
                            pendingCount: current.pendingCount,
                            pendingBlockedCount: current.pendingBlockedCount,
                            pendingVersion: current.pendingVersion,
                            publisherGeneration: currentGen,
                            archivedAt: current.archivedAt.getTime(),
                        });
                    }
                    const newerNow = await tx.sessionMessage.findFirst({
                        where: { sessionId, seq: { gt: expectedSeq } },
                        orderBy: { seq: "desc" },
                        select: { seq: true },
                    });
                    if (current.seq !== expectedSeq || newerNow !== null) {
                        throw new ConditionalStopTxRollbackError({
                            ok: false,
                            error: "precondition-failed",
                            reason: "seq_changed",
                            seq: Math.max(current.seq, newerNow?.seq ?? 0),
                            pendingCount: current.pendingCount,
                            pendingBlockedCount: current.pendingBlockedCount,
                            pendingVersion: current.pendingVersion,
                            publisherGeneration: currentGen,
                        });
                    }
                    const pendingRowNow = await tx.sessionPendingMessage.findFirst({
                        where: { sessionId, status: "queued" },
                        select: { id: true },
                    });
                    if (
                        current.pendingCount > 0
                        || current.pendingBlockedCount > 0
                        || current.pendingOwnerCount > 0
                        || current.pendingActivationRequestId !== null
                        || pendingRowNow !== null
                        || (expectedPendingVersion !== undefined && current.pendingVersion !== expectedPendingVersion)
                    ) {
                        throw new ConditionalStopTxRollbackError({
                            ok: false,
                            error: "precondition-failed",
                            reason: "pending_input_changed",
                            seq: current.seq,
                            pendingCount: Math.max(current.pendingCount, pendingRowNow ? 1 : 0),
                            pendingBlockedCount: current.pendingBlockedCount,
                            pendingVersion: current.pendingVersion,
                            publisherGeneration: currentGen,
                        });
                    }
                    if (
                        expectedPublisherGenerationBigInt !== undefined
                        && currentGenBigInt !== expectedPublisherGenerationBigInt
                    ) {
                        throw new ConditionalStopTxRollbackError({
                            ok: false,
                            error: "precondition-failed",
                            reason: "publisher_generation_changed",
                            seq: current.seq,
                            pendingCount: current.pendingCount,
                            pendingBlockedCount: current.pendingBlockedCount,
                            pendingVersion: current.pendingVersion,
                            publisherGeneration: currentGen,
                        });
                    }
                    if (!current.active) {
                        throw new ConditionalStopTxRollbackError({
                            ok: true,
                            accountId: current.accountId,
                            seq: expectedSeq,
                            pendingVersion: current.pendingVersion,
                            publisherGeneration: currentGen,
                            wasActive: false,
                            alreadyInactive: true,
                            participantCursors: [],
                            badgeAttentionChanged: false,
                            runtimeActivityProjection: {},
                        });
                    }
                    throw new ConditionalStopTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: "seq_changed",
                        seq: current.seq,
                        pendingCount: current.pendingCount,
                        pendingBlockedCount: current.pendingBlockedCount,
                        pendingVersion: current.pendingVersion,
                        publisherGeneration: currentGen,
                    });
                }

                const newerAfter = await tx.sessionMessage.findFirst({
                    where: { sessionId, seq: { gt: expectedSeq } },
                    orderBy: { seq: "desc" },
                    select: { seq: true },
                });
                if (newerAfter !== null) {
                    throw new ConditionalStopTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: "seq_changed",
                        seq: newerAfter.seq,
                        pendingCount,
                        pendingBlockedCount,
                        pendingVersion,
                        publisherGeneration: currentPublisherGeneration,
                    });
                }

                const pendingRowAfter = await tx.sessionPendingMessage.findFirst({
                    where: { sessionId, status: "queued" },
                    select: { id: true },
                });
                if (pendingRowAfter !== null) {
                    throw new ConditionalStopTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: "pending_input_changed",
                        seq: expectedSeq,
                        pendingCount: Math.max(pendingCount, 1),
                        pendingBlockedCount,
                        pendingVersion,
                        publisherGeneration: currentPublisherGeneration,
                    });
                }

                const activityResult = await writeSessionRuntimeActivityProjectionInTx({
                    tx,
                    sessionId,
                    completeSnapshot: { state: "unknown", activeCount: 0 },
                });
                if (activityResult.status === "rejected") {
                    if (activityResult.reason === "not_found") {
                        throw new ConditionalStopTxRollbackError({ ok: false, error: "not-found" });
                    }
                    const current = await tx.session.findUnique({
                        where: { id: sessionId },
                        select: {
                            seq: true,
                            archivedAt: true,
                            pendingCount: true,
                            pendingBlockedCount: true,
                            pendingVersion: true,
                            publisherGeneration: true,
                        },
                    });
                    if (!current) {
                        throw new ConditionalStopTxRollbackError({ ok: false, error: "not-found" });
                    }
                    throw new ConditionalStopTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: current.archivedAt !== null ? "archived" : "seq_changed",
                        seq: current.seq,
                        pendingCount: current.pendingCount,
                        pendingBlockedCount: current.pendingBlockedCount,
                        pendingVersion: current.pendingVersion,
                        publisherGeneration: toSafePublisherGenerationNumber(
                            readPublisherGenerationBigInt(current.publisherGeneration),
                        ),
                        ...(current.archivedAt !== null ? { archivedAt: current.archivedAt.getTime() } : {}),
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

                return {
                    ok: true,
                    accountId: session.accountId,
                    seq: expectedSeq,
                    pendingVersion,
                    publisherGeneration: currentPublisherGeneration,
                    wasActive: true,
                    alreadyInactive: false,
                    participantCursors,
                    badgeAttentionChanged: didSessionActivityBadgeContributionChange(session, {
                        ...session,
                        active: false,
                        ...runtimeActivityProjection,
                    }),
                    runtimeActivityProjection,
                };
            });
        } catch (error) {
            if (error instanceof ConditionalStopTxRollbackError) {
                res = error.outcome;
            } else {
                throw error;
            }
        }

        if (!res.ok) {
            if (res.error === "not-found") {
                return reply.code(404).send({ error: "Session not found" });
            }
            return reply.code(409).send({
                error: "session-stop-precondition-failed",
                reason: res.reason,
                seq: res.seq,
                pendingCount: res.pendingCount,
                pendingBlockedCount: res.pendingBlockedCount,
                pendingVersion: res.pendingVersion,
                publisherGeneration: res.publisherGeneration,
                ...(res.archivedAt !== undefined ? { archivedAt: res.archivedAt } : {}),
            });
        }

        if (res.wasActive) {
            activityCache.markSessionInactive(sessionId, res.accountId, Date.now());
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
                { active: false, ...res.runtimeActivityProjection },
            );
            eventRouter.emitUpdate({
                userId: accountId,
                payload,
                recipientFilter: { type: "all-interested-in-session", sessionId },
            });
        }));

        return reply.send({
            success: true,
            conditional: true,
            seq: res.seq,
            pendingVersion: res.pendingVersion,
            publisherGeneration: res.publisherGeneration,
            wasActive: res.wasActive,
            alreadyInactive: res.alreadyInactive,
        });
    });
}
