import {
    SavedSecretRevealOutcomeV1Schema,
    type SavedSecretRevealActivityInputV1,
    type SavedSecretRevealHistoryV1,
} from "@happier-dev/protocol/account/settings/savedSecretResourceActionsV1";
import {
    decodeKeysetCursorV1,
    encodeKeysetCursorV1,
    readKeysetCursorIdV1,
    readKeysetCursorTimeV1,
} from "@happier-dev/protocol/pagination/keysetCursorV1";

import type { Tx } from "@/storage/inTx";
import { qualifySavedSecretResourceManagement } from "./resourceManagement";

async function admitHistory(tx: Tx, input: Readonly<{ accountId: string; resourceId: string; expectedRevision?: number }>) {
    const resource = await tx.savedSecretResource.findUnique({
        where: { id: input.resourceId },
        select: { ownerAccountId: true, revision: true },
    });
    return qualifySavedSecretResourceManagement(resource, input);
}

/** Starts one reveal attempt or settles its exact pending record. */
export async function recordSavedSecretRevealInTx(
    tx: Tx,
    input: SavedSecretRevealActivityInputV1 & Readonly<{ accountId: string; resourceId: string }>,
) {
    const admitted = await admitHistory(tx, input);
    if (!admitted.ok) return admitted;
    const identity = { resourceId: input.resourceId, resourceRevision: input.expectedRevision };
    if (input.outcome === "requested") {
        const event = await tx.savedSecretRevealEvent.create({
            data: { ...identity, outcome: input.outcome },
            select: { id: true },
        });
        return { ok: true, value: { historyEntryId: event.id } } as const;
    }
    const where = { ...identity, id: input.historyEntryId };
    const updated = await tx.savedSecretRevealEvent.updateMany({
        where: { ...where, outcome: "requested" },
        data: { outcome: input.outcome },
    });
    if (!updated.count && !await tx.savedSecretRevealEvent.findFirst({
        where: { ...where, outcome: input.outcome },
        select: { id: true },
    })) return { ok: false, error: "resource_changed" } as const;
    return { ok: true, value: { historyEntryId: input.historyEntryId } } as const;
}

/** Reads one metadata page for the currently managed resource. */
export async function readSavedSecretRevealHistoryInTx(
    tx: Tx,
    input: Readonly<{ accountId: string; resourceId: string; cursor?: string }>,
) {
    const admitted = await admitHistory(tx, input);
    if (!admitted.ok) return admitted;

    const queryKey = `saved-secret-reveal:${input.resourceId}`;
    const cursor = input.cursor === undefined ? null : decodeKeysetCursorV1(input.cursor, queryKey);
    if (cursor && cursor.status !== "ok") return { ok: false, error: "invalid_cursor" } as const;
    const createdAt = cursor ? readKeysetCursorTimeV1(cursor.parts[0]) : null;
    const id = cursor ? readKeysetCursorIdV1(cursor.parts[1]) : null;
    if (cursor && (createdAt === null || id === null)) return { ok: false, error: "invalid_cursor" } as const;

    // Match the existing credential activity page size.
    const pageSize = 50;
    const rows = await tx.savedSecretRevealEvent.findMany({
        where: {
            resourceId: input.resourceId,
            ...(createdAt !== null && id !== null ? { OR: [
                { createdAt: { lt: new Date(createdAt) } },
                { createdAt: new Date(createdAt), id: { lt: id } },
            ] } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: pageSize + 1,
        select: { id: true, resourceRevision: true, createdAt: true, outcome: true },
    });
    const page = rows.slice(0, pageSize);
    const last = page.at(-1);
    const value: SavedSecretRevealHistoryV1 = {
        items: page.map(row => ({
            ...row,
            createdAt: row.createdAt.toISOString(),
            outcome: SavedSecretRevealOutcomeV1Schema.parse(row.outcome),
        })),
        nextCursor: last && rows.length > pageSize
            ? encodeKeysetCursorV1({ queryKey, parts: [last.createdAt.getTime(), last.id] })
            : null,
    };
    return { ok: true, value } as const;
}
