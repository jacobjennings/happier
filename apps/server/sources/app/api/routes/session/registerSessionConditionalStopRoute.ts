import {
    SESSION_CONDITIONAL_STOP_PROTOCOL_HEADER,
    SESSION_CONDITIONAL_STOP_PROTOCOL_VERSION,
} from "@happier-dev/protocol";
import { z } from "zod";

import { checkSessionAccess, requireAccessLevel } from "@/app/share/accessControl";
import { markSessionParticipantsChanged } from "@/app/session/changeTracking/markSessionParticipantsChanged";
import { buildUpdateSessionUpdate, eventRouter } from "@/app/events/eventRouter";
import { activityCache } from "@/app/presence/sessionCache";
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
} from "@/app/session/conditionalSessionSnapshotGuard";
import { writeSessionRuntimeActivityProjectionInTx } from "@/app/session/runtimeActivity/writeProjection";
import { randomKeyNaked } from "@/utils/keys/randomKeyNaked";
import { type Fastify } from "../../types";

type ConditionalStopConflictReason =
    | ConditionalSessionSnapshotGuardFailureReason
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

const SESSION_CONDITIONAL_STOP_CONFLICT_SELECT = {
    ...CONDITIONAL_SESSION_SNAPSHOT_GUARD_SELECT,
    accountId: true,
    active: true,
    archivedAt: true,
    publisherGeneration: true,
} as const;

const SESSION_CONDITIONAL_STOP_SELECT = {
    id: true,
    ...SESSION_CONDITIONAL_STOP_CONFLICT_SELECT,
    lastViewedSessionSeq: true,
    pendingPermissionRequestCount: true,
    pendingUserActionRequestCount: true,
    runtimeActivityState: true,
    runtimeActivityActiveCount: true,
    runtimeActivityObservedAt: true,
    runtimeActivityRevision: true,
} as const;

interface ConditionalStopSessionRow extends ConditionalSessionSnapshotRow {
    readonly accountId: string;
    readonly active: boolean;
    readonly archivedAt: Date | null;
    readonly publisherGeneration: bigint;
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

async function evaluateConditionalStopPreconditionInTx(params: Readonly<{
    tx: Tx;
    sessionId: string;
    session: ConditionalStopSessionRow;
    expectedSeq: number;
    expectedPendingVersion?: number;
    expectedPublisherGenerationBigInt?: bigint;
}>): Promise<ConditionalStopTxOutcome | null> {
    const {
        tx,
        sessionId,
        session,
        expectedSeq,
        expectedPendingVersion,
        expectedPublisherGenerationBigInt,
    } = params;
    const snapshot = readConditionalSessionSnapshotSummary(session);
    const currentPublisherGenerationBigInt = readPublisherGenerationBigInt(session.publisherGeneration);
    const currentPublisherGeneration = toSafePublisherGenerationNumber(currentPublisherGenerationBigInt);

    if (session.archivedAt !== null) {
        return {
            ok: false,
            error: "precondition-failed",
            reason: "archived",
            seq: snapshot.seq,
            pendingCount: snapshot.pendingCount,
            pendingBlockedCount: snapshot.pendingBlockedCount,
            pendingVersion: snapshot.pendingVersion,
            publisherGeneration: currentPublisherGeneration,
            archivedAt: session.archivedAt.getTime(),
        };
    }

    const guard = await evaluateConditionalSessionSnapshotGuardInTx({
        tx,
        sessionId,
        session,
        expectedSeq,
        ...(expectedPendingVersion !== undefined ? { expectedPendingVersion } : {}),
    });
    if (!guard.ok) {
        return {
            ok: false,
            error: "precondition-failed",
            reason: guard.failure.reason,
            seq: guard.failure.seq,
            pendingCount: guard.failure.pendingCount,
            pendingBlockedCount: guard.failure.pendingBlockedCount,
            pendingVersion: guard.failure.pendingVersion,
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
            seq: guard.snapshot.seq,
            pendingCount: guard.snapshot.pendingCount,
            pendingBlockedCount: guard.snapshot.pendingBlockedCount,
            pendingVersion: guard.snapshot.pendingVersion,
            publisherGeneration: currentPublisherGeneration,
        };
    }

    if (!session.active) {
        return {
            ok: true,
            accountId: session.accountId,
            seq: expectedSeq,
            pendingVersion: guard.snapshot.pendingVersion,
            publisherGeneration: currentPublisherGeneration,
            wasActive: false,
            alreadyInactive: true,
            participantCursors: [],
            badgeAttentionChanged: false,
            runtimeActivityProjection: {},
        };
    }

    return null;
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
                        ...CONDITIONAL_SESSION_SNAPSHOT_GUARD_FAILURE_REASONS,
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
                501: z.object({ error: z.literal("conditional_stop_unsupported") }),
            },
        },
    }, async (request, reply) => {
        // Protocol v1 shares the body shape and follows a successful POST with an unfenced stop.
        if (request.headers[SESSION_CONDITIONAL_STOP_PROTOCOL_HEADER] !== String(SESSION_CONDITIONAL_STOP_PROTOCOL_VERSION)) {
            return reply.code(501).send({ error: "conditional_stop_unsupported" });
        }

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
                    select: SESSION_CONDITIONAL_STOP_SELECT,
                });
                if (!session) {
                    return { ok: false, error: "not-found" };
                }

                const preflightOutcome = await evaluateConditionalStopPreconditionInTx({
                    tx,
                    sessionId,
                    session,
                    expectedSeq,
                    ...(expectedPendingVersion !== undefined ? { expectedPendingVersion } : {}),
                    ...(expectedPublisherGenerationBigInt !== undefined
                        ? { expectedPublisherGenerationBigInt }
                        : {}),
                });
                if (preflightOutcome !== null) {
                    return preflightOutcome;
                }

                const snapshot = readConditionalSessionSnapshotSummary(session);
                const currentPublisherGeneration = toSafePublisherGenerationNumber(
                    readPublisherGenerationBigInt(session.publisherGeneration),
                );

                // Deactivate and clear publisherGenerationLastActiveAt (matching closeBinding)
                // BEFORE updating runtime activity so we hold the session row lock and leave
                // publisherGeneration unchanged for idempotent retries of the same snapshot.
                const deactivated = await tx.session.updateMany({
                    where: {
                        ...buildConditionalSessionSnapshotWhereGuard({
                            sessionId,
                            expectedSeq,
                            ...(expectedPendingVersion !== undefined ? { expectedPendingVersion } : {}),
                        }),
                        archivedAt: null,
                        active: true,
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
                        select: SESSION_CONDITIONAL_STOP_CONFLICT_SELECT,
                    });
                    if (!current) {
                        throw new ConditionalStopTxRollbackError({ ok: false, error: "not-found" });
                    }
                    const conflictOutcome = await evaluateConditionalStopPreconditionInTx({
                        tx,
                        sessionId,
                        session: current,
                        expectedSeq,
                        ...(expectedPendingVersion !== undefined ? { expectedPendingVersion } : {}),
                        ...(expectedPublisherGenerationBigInt !== undefined
                            ? { expectedPublisherGenerationBigInt }
                            : {}),
                    });
                    if (conflictOutcome !== null) {
                        throw new ConditionalStopTxRollbackError(conflictOutcome);
                    }
                    const currentSnapshot = readConditionalSessionSnapshotSummary(current);
                    throw new ConditionalStopTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: "seq_changed",
                        seq: currentSnapshot.seq,
                        pendingCount: currentSnapshot.pendingCount,
                        pendingBlockedCount: currentSnapshot.pendingBlockedCount,
                        pendingVersion: currentSnapshot.pendingVersion,
                        publisherGeneration: toSafePublisherGenerationNumber(
                            readPublisherGenerationBigInt(current.publisherGeneration),
                        ),
                    });
                }

                const postWriteGuard = await verifyConditionalSessionSnapshotPostWriteInTx({
                    tx,
                    sessionId,
                    expectedSeq,
                    pendingVersion: snapshot.pendingVersion,
                });
                if (!postWriteGuard.ok) {
                    throw new ConditionalStopTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: postWriteGuard.failure.reason,
                        seq: postWriteGuard.failure.seq,
                        pendingCount: postWriteGuard.failure.pendingCount,
                        pendingBlockedCount: postWriteGuard.failure.pendingBlockedCount,
                        pendingVersion: postWriteGuard.failure.pendingVersion,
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
                        select: SESSION_CONDITIONAL_STOP_CONFLICT_SELECT,
                    });
                    if (!current) {
                        throw new ConditionalStopTxRollbackError({ ok: false, error: "not-found" });
                    }
                    const currentSnapshot = readConditionalSessionSnapshotSummary(current);
                    throw new ConditionalStopTxRollbackError({
                        ok: false,
                        error: "precondition-failed",
                        reason: current.archivedAt !== null ? "archived" : "seq_changed",
                        seq: currentSnapshot.seq,
                        pendingCount: currentSnapshot.pendingCount,
                        pendingBlockedCount: currentSnapshot.pendingBlockedCount,
                        pendingVersion: currentSnapshot.pendingVersion,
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
                    pendingVersion: snapshot.pendingVersion,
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
