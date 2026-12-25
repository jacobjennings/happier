import { z } from "zod";

import {
    loadOwnedSessionConditionalDeleteSnapshot,
    sessionDelete,
    sessionDeleteConditional,
} from "@/app/session/sessionDelete";
import { SESSION_TRANSCRIPT_SNAPSHOT_PATTERN } from "@/app/session/sessionTranscriptSnapshot";
import { type Fastify } from "../../types";

const decimalInteger = z.string().regex(/^(0|[1-9]\d*)$/).transform(Number);
const timestamp = decimalInteger.pipe(z.number().int().min(0).max(8_640_000_000_000_000));
const positiveTimestamp = timestamp.refine((value) => value > 0);
const counter = decimalInteger.pipe(z.number().int().min(0).max(2_147_483_647));
const transcriptSnapshotToken = z.string().regex(SESSION_TRANSCRIPT_SNAPSHOT_PATTERN);

const conditionalDeleteQuerySchema = z.object({
    expectedArchivedAt: positiveTimestamp,
    expectedActiveAt: positiveTimestamp,
    expectedUpdatedAt: positiveTimestamp,
    expectedSeq: counter,
    expectedMetadataVersion: counter,
    expectedAgentStateVersion: counter,
    expectedPendingVersion: counter,
    expectedMessageUpdatedAt: timestamp,
    expectedTranscriptSnapshot: transcriptSnapshotToken.optional(),
}).strict();

const conditionalDeleteSnapshotResponseSchema = z.object({
    snapshot: z.object({
        sessionId: z.string(),
        active: z.boolean(),
        archivedAt: z.number().int().nonnegative().nullable(),
        activeAt: z.number().int().nonnegative(),
        updatedAt: z.number().int().nonnegative(),
        seq: z.number().int().nonnegative(),
        metadataVersion: z.number().int().nonnegative(),
        agentStateVersion: z.number().int().nonnegative(),
        pendingVersion: z.number().int().nonnegative(),
        pendingCount: z.number().int().nonnegative(),
        pendingBlockedCount: z.number().int().nonnegative(),
        pendingOwnerCount: z.number().int().nonnegative(),
        hasPendingActivationRequest: z.boolean(),
        hasQueuedPendingMessages: z.boolean(),
        messageCount: z.number().int().nonnegative(),
        messageMaxSeq: z.number().int().nonnegative(),
        messageUpdatedAt: z.number().int().nonnegative(),
        transcriptSnapshot: transcriptSnapshotToken,
    }),
});

export function registerSessionDeleteRoute(app: Fastify) {
    app.delete('/v1/sessions/:sessionId', {
        schema: {
            params: z.object({ sessionId: z.string() }),
        },
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const deleted = await sessionDelete({ uid: request.userId }, request.params.sessionId);
        if (!deleted) {
            return reply.code(404).send({ error: 'Session not found or not owned by user' });
        }
        return reply.send({ success: true });
    });

    app.get('/v1/sessions/:sessionId/conditional-delete/snapshot', {
        schema: {
            params: z.object({ sessionId: z.string() }),
            response: {
                200: conditionalDeleteSnapshotResponseSchema,
                404: z.object({ error: z.string() }),
            },
        },
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const snapshot = await loadOwnedSessionConditionalDeleteSnapshot(
            { uid: request.userId },
            request.params.sessionId,
        );
        if (!snapshot) {
            return reply.code(404).send({ error: 'Session not found or not owned by user' });
        }
        return reply.send({ snapshot });
    });

    // Give retention its own URL so a rollback to an older relay cannot route
    // a conditional request to the interactive delete handler.
    app.delete('/v1/sessions/:sessionId/conditional-delete', {
        schema: {
            params: z.object({ sessionId: z.string() }),
            response: {
                200: z.object({ success: z.literal(true), conditional: z.literal(true) }),
                400: z.object({ error: z.string() }),
                404: z.object({ error: z.string() }),
                409: z.object({
                    error: z.string(),
                    code: z.literal('session-delete-precondition-failed'),
                }),
            },
        },
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const precondition = conditionalDeleteQuerySchema.safeParse(request.query);
        if (!precondition.success) {
            return reply.code(400).send({ error: 'Invalid conditional delete preconditions' });
        }

        const result = await sessionDeleteConditional(
            { uid: request.userId },
            request.params.sessionId,
            precondition.data,
        );
        if (result === 'not_found') {
            return reply.code(404).send({ error: 'Session not found or not owned by user' });
        }
        if (result === 'precondition_failed') {
            return reply.code(409).send({
                error: 'Session delete precondition failed',
                code: 'session-delete-precondition-failed',
            });
        }
        return reply.send({ success: true, conditional: true });
    });
}
