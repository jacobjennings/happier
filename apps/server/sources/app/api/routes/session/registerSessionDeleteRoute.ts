import { z } from "zod";

import {
    sessionDelete,
    sessionDeleteConditional,
    type SessionDeleteArchivedPrecondition,
} from "@/app/session/sessionDelete";
import { type Fastify } from "../../types";

const REQUIRED_CONDITIONAL_KEYS = [
    'expectedArchivedAt',
    'expectedActiveAt',
    'expectedUpdatedAt',
    'expectedSeq',
    'expectedMetadataVersion',
    'expectedAgentStateVersion',
    'expectedPendingVersion',
] as const;

const ALLOWED_CONDITIONAL_KEYS = new Set<string>([
    'conditional',
    ...REQUIRED_CONDITIONAL_KEYS,
]);

type ParsedDeleteQuery =
    | Readonly<{ mode: 'unconditional' }>
    | Readonly<{ mode: 'invalid' }>
    | Readonly<{ mode: 'conditional'; precondition: SessionDeleteArchivedPrecondition }>;

function parseStrictNonNegativeInt(raw: unknown): number | null {
    if (typeof raw !== 'string' || !/^(0|[1-9]\d*)$/.test(raw)) {
        return null;
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return null;
    }
    return parsed;
}

export function parseSessionDeleteQuery(query: Record<string, unknown> | undefined): ParsedDeleteQuery {
    const entries = Object.entries(query ?? {}).filter(([, value]) => value !== undefined);
    const conditionalKeys = entries
        .map(([key]) => key)
        .filter((key) => key === 'conditional' || key.startsWith('expected'));

    if (conditionalKeys.length === 0) {
        return { mode: 'unconditional' };
    }

    if (conditionalKeys.some((key) => !ALLOWED_CONDITIONAL_KEYS.has(key))) {
        return { mode: 'invalid' };
    }

    const rawConditional = query?.conditional;
    if (rawConditional !== '1' && rawConditional !== 'true') {
        return { mode: 'invalid' };
    }

    const expectedArchivedAt = parseStrictNonNegativeInt(query?.expectedArchivedAt);
    const expectedActiveAt = parseStrictNonNegativeInt(query?.expectedActiveAt);
    const expectedUpdatedAt = parseStrictNonNegativeInt(query?.expectedUpdatedAt);
    const expectedSeq = parseStrictNonNegativeInt(query?.expectedSeq);
    const expectedMetadataVersion = parseStrictNonNegativeInt(query?.expectedMetadataVersion);
    const expectedAgentStateVersion = parseStrictNonNegativeInt(query?.expectedAgentStateVersion);
    const expectedPendingVersion = parseStrictNonNegativeInt(query?.expectedPendingVersion);

    if (
        expectedArchivedAt === null || expectedArchivedAt <= 0
        || expectedActiveAt === null || expectedActiveAt <= 0
        || expectedUpdatedAt === null || expectedUpdatedAt <= 0
        || expectedSeq === null
        || expectedMetadataVersion === null
        || expectedAgentStateVersion === null
        || expectedPendingVersion === null
    ) {
        return { mode: 'invalid' };
    }

    return {
        mode: 'conditional',
        precondition: {
            expectedArchivedAt,
            expectedActiveAt,
            expectedUpdatedAt,
            expectedSeq,
            expectedMetadataVersion,
            expectedAgentStateVersion,
            expectedPendingVersion,
        },
    };
}

export function registerSessionDeleteRoute(app: Fastify) {
    app.delete('/v1/sessions/:sessionId', {
        schema: {
            params: z.object({
                sessionId: z.string(),
            }),
            querystring: z.record(z.string(), z.unknown()).optional(),
            response: {
                200: z.object({
                    success: z.literal(true),
                    conditional: z.literal(true).optional(),
                }),
                400: z.object({
                    error: z.string(),
                }),
                404: z.object({
                    error: z.string(),
                }),
                409: z.object({
                    error: z.string(),
                    code: z.literal('session-delete-precondition-failed'),
                }),
            },
        },
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;
        const parsedQuery = parseSessionDeleteQuery(request.query);

        if (parsedQuery.mode === 'invalid') {
            return reply.code(400).send({ error: 'Invalid conditional delete preconditions' });
        }

        if (parsedQuery.mode === 'conditional') {
            const result = await sessionDeleteConditional({ uid: userId }, sessionId, parsedQuery.precondition);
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
        }

        const deleted = await sessionDelete({ uid: userId }, sessionId);

        if (!deleted) {
            return reply.code(404).send({ error: 'Session not found or not owned by user' });
        }

        return reply.send({ success: true });
    });
}
