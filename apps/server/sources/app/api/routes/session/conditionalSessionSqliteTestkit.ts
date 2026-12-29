import { randomUUID } from "node:crypto";

import { db } from "@/storage/db";
import type { Tx } from "@/storage/inTx";

type ChildReadHook = (readNumber: number, tx: Tx) => void | Promise<void>;

/** Observe completed Prisma child reads before their results reach the route. */
export async function withConditionalSessionChildReads<T>(
    hooks: Readonly<{ message?: ChildReadHook; pending?: ChildReadHook }>,
    run: () => Promise<T>,
): Promise<T> {
    const transaction = db.$transaction;
    db.$transaction = new Proxy(transaction, {
        apply(target, receiver, args) {
            const callback: unknown = args[0];
            if (typeof callback !== "function") return Reflect.apply(target, receiver, args);

            return Reflect.apply(target, receiver, [async (tx: Tx) => {
                const message = hooks.message ? observeFindFirst(tx.sessionMessage, hooks.message, tx) : tx.sessionMessage;
                const pending = hooks.pending ? observeFindFirst(tx.sessionPendingMessage, hooks.pending, tx) : tx.sessionPendingMessage;
                const observedTx = new Proxy(tx, {
                    get(target, key, receiver) {
                        if (key === "sessionMessage") return message;
                        if (key === "sessionPendingMessage") return pending;
                        const value = Reflect.get(target, key, receiver);
                        return typeof value === "function" ? value.bind(target) : value;
                    },
                });
                return await (callback as (tx: Tx) => Promise<unknown>)(observedTx);
            }, args[1]]);
        },
    });
    try {
        return await run();
    } finally {
        db.$transaction = transaction;
    }
}

function observeFindFirst<T extends { findFirst: (...args: never[]) => unknown }>(delegate: T, afterRead: ChildReadHook, tx: Tx): T {
    let reads = 0;
    const findFirst = new Proxy(delegate.findFirst, {
        async apply(target, _receiver, args) {
            const readNumber = ++reads;
            const result: unknown = await Reflect.apply(target, delegate, args);
            await afterRead(readNumber, tx);
            return result;
        },
    });
    return new Proxy(delegate, {
        get(target, key, receiver) {
            if (key === "findFirst") return findFirst;
            const value = Reflect.get(target, key, receiver);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}

type LateChild = "transcript" | "queued";

/** Insert a child row at the exact write boundary in the same SQLite transaction. */
export async function withLateConditionalSessionChild<T>(
    sessionId: string,
    update: "active" | "archivedAt",
    child: LateChild,
    run: () => Promise<T>,
): Promise<T> {
    const trigger = `late_child_${randomUUID().replace(/-/g, "")}`;
    const session = sessionId.replace(/'/g, "''");
    const changed = update === "active"
        ? 'OLD."active" = 1 AND NEW."active" = 0 AND NEW."publisherGenerationLastActiveAt" IS NULL'
        : 'OLD."archivedAt" IS NULL AND NEW."archivedAt" IS NOT NULL';
    const insert = child === "transcript"
        ? `INSERT INTO "SessionMessage" ("id", "sessionId", "seq", "content", "rowRevision", "createdAt", "updatedAt")
           VALUES ('${trigger}', NEW."id", 2, '{"t":"plain","v":{"role":"agent","content":{"type":"text","text":"late transcript"}}}', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`
        : `INSERT INTO "SessionPendingMessage" ("id", "sessionId", "localId", "automated", "content", "status", "requestedAction", "position", "createdAt", "updatedAt")
           VALUES ('${trigger}', NEW."id", '${trigger}', 0, '{"t":"plain","v":{"role":"user","content":{"type":"text","text":"late queued"}}}', 'queued', '{"v":1,"kind":"enqueue"}', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`;

    await db.$executeRawUnsafe(`
        CREATE TRIGGER "${trigger}"
        AFTER UPDATE OF "${update}" ON "Session"
        WHEN OLD."id" = '${session}' AND ${changed}
        BEGIN ${insert} END;
    `);
    try {
        return await run();
    } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigger}"`);
    }
}
