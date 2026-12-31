import { z } from "zod/mini";
import {
    SAVED_SECRET_REVEAL_ACTIVITY_PATH,
    SAVED_SECRET_REVEAL_HISTORY_PATH,
    SavedSecretResourceActionErrorV1Schema,
    SavedSecretRevealActivityInputV1Schema,
    SavedSecretRevealActivityReceiptV1Schema,
    SavedSecretRevealHistoryInputV1Schema,
    SavedSecretRevealHistoryV1Schema,
} from "@happier-dev/protocol/account/settings/savedSecretResourceActionsV1";
import { parseSavedSecretRefV1 } from "@happier-dev/protocol/account/settings/savedSecretReferenceV1";

import { readSavedSecretRevealHistoryInTx, recordSavedSecretRevealInTx } from "@/app/account/savedSecrets/revealHistory";
import type { Fastify } from "@/app/api/types";
import { PresentUserRequiredResponseSchema, requirePresentUser } from "@/app/api/utils/requirePresentUser";
import { inReadSnapshot, inTx } from "@/storage/inTx";

const errorStatus = { forbidden: 403, resource_not_found: 404, resource_changed: 409, invalid_cursor: 400 } as const;

export function registerSavedSecretRevealHistoryRoutes(app: Fastify): void {
    const errors = {
        400: SavedSecretResourceActionErrorV1Schema,
        403: z.union([PresentUserRequiredResponseSchema, SavedSecretResourceActionErrorV1Schema]),
        404: SavedSecretResourceActionErrorV1Schema,
        409: SavedSecretResourceActionErrorV1Schema,
    };
    app.post(SAVED_SECRET_REVEAL_ACTIVITY_PATH, {
        preHandler: [app.authenticate, requirePresentUser],
        schema: { body: SavedSecretRevealActivityInputV1Schema, response: { ...errors, 200: SavedSecretRevealActivityReceiptV1Schema } },
    }, async (request, reply) => {
        const ref = parseSavedSecretRefV1(request.body.ref);
        if (ref.kind !== "shared_resource") return reply.code(400).send({ error: "invalid_resource" });
        const result = await inTx(tx => recordSavedSecretRevealInTx(tx, {
            ...request.body, accountId: request.userId, resourceId: ref.resourceId,
        }), { isolationLevel: "Serializable" });
        if (!result.ok) return reply.code(errorStatus[result.error]).send({ error: result.error });
        return reply.send(result.value);
    });
    app.post(SAVED_SECRET_REVEAL_HISTORY_PATH, {
        preHandler: [app.authenticate, requirePresentUser],
        schema: { body: SavedSecretRevealHistoryInputV1Schema, response: { ...errors, 200: SavedSecretRevealHistoryV1Schema } },
    }, async (request, reply) => {
        const ref = parseSavedSecretRefV1(request.body.ref);
        if (ref.kind !== "shared_resource") return reply.code(400).send({ error: "invalid_resource" });
        const result = await inReadSnapshot(tx => readSavedSecretRevealHistoryInTx(tx, {
            cursor: request.body.cursor, accountId: request.userId, resourceId: ref.resourceId,
        }));
        if (!result.ok) return reply.code(errorStatus[result.error]).send({ error: result.error });
        return reply.send(result.value);
    });
}
