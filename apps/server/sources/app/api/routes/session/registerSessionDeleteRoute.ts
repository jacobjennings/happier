import { z } from "zod";

import { sessionDelete, sessionDeleteConditional } from "@/app/session/sessionDelete";
import { type Fastify } from "../../types";

const decimalInteger = z.string().regex(/^(0|[1-9]\d*)$/).transform(Number);
const timestamp = decimalInteger.pipe(z.number().int().min(0).max(8_640_000_000_000_000));
const positiveTimestamp = timestamp.refine((value) => value > 0);
const counter = decimalInteger.pipe(z.number().int().min(0).max(2_147_483_647));

const conditionalDeleteQuerySchema = z.object({
    expectedArchivedAt: positiveTimestamp,
    expectedActiveAt: positiveTimestamp,
    expectedUpdatedAt: positiveTimestamp,
    expectedSeq: counter,
    expectedMetadataVersion: counter,
    expectedAgentStateVersion: counter,
    expectedPendingVersion: counter,
    expectedMessageUpdatedAt: timestamp,
}).strict();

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
