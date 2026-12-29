import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";

import { auth } from "@/app/auth/auth";
import { enableContentTypeParsers } from "@/app/api/api";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
import { eventRouter } from "@/app/events/eventRouter";
import { activityCache } from "@/app/presence/sessionCache";
import { enqueuePendingMessage } from "@/app/session/pending/pendingMessageService";
import { createSessionMessage } from "@/app/session/sessionWriteService";
import { db } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";

import { createAppCloseTracker } from "../../testkit/appLifecycle";
import { sessionRoutes } from "./sessionRoutes";

const { trackApp, closeTrackedApps } = createAppCloseTracker();

function escapeSqlLiteral(value: string): string {
    return value.replace(/'/g, "''");
}

function setObservedActiveInCache(sessionId: string, accountId: string): void {
    (activityCache as any).sessionCache.set(`${sessionId}:${accountId}`, {
        validUntil: Date.now() + 30_000,
        sessionId,
        active: true,
    });
}

function createTestApp() {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>() as any;
    enableContentTypeParsers(typed);
    enableAuthentication(typed);
    sessionRoutes(typed);
    return trackApp(typed);
}

async function withTransactionChildReadObserver<T>(
    hooks: Readonly<{
        onMessageFindFirst?: (phase: "preflight" | "postWrite", runQuery: () => Promise<any>, tx: any) => Promise<any>;
        onPendingFindFirst?: (phase: "preflight" | "postWrite", runQuery: () => Promise<any>, tx: any) => Promise<any>;
    }>,
    run: () => Promise<T>,
): Promise<T> {
    const originalTransaction = db.$transaction;

    (db as any).$transaction = (fnOrOps: any, opts?: any) => {
        if (typeof fnOrOps !== "function") {
            return (originalTransaction as any)(fnOrOps, opts);
        }
        return (originalTransaction as any)(async (realTx: any) => {
            let messageFindFirstCalls = 0;
            let pendingFindFirstCalls = 0;
            const proxiedTx = new Proxy(realTx, {
                get(target, prop, receiver) {
                    if (prop === "sessionMessage" && hooks.onMessageFindFirst) {
                        const delegate = Reflect.get(target, prop, receiver);
                        return new Proxy(delegate, {
                            get(dTarget, dProp, dReceiver) {
                                if (dProp === "findFirst") {
                                    return async (...args: any[]) => {
                                        messageFindFirstCalls += 1;
                                        const phase = messageFindFirstCalls === 1 ? "preflight" : "postWrite";
                                        return await hooks.onMessageFindFirst!(phase, () => dTarget.findFirst(...args), realTx);
                                    };
                                }
                                const val = Reflect.get(dTarget, dProp, dReceiver);
                                return typeof val === "function" ? val.bind(dTarget) : val;
                            },
                        });
                    }
                    if (prop === "sessionPendingMessage" && hooks.onPendingFindFirst) {
                        const delegate = Reflect.get(target, prop, receiver);
                        return new Proxy(delegate, {
                            get(dTarget, dProp, dReceiver) {
                                if (dProp === "findFirst") {
                                    return async (...args: any[]) => {
                                        pendingFindFirstCalls += 1;
                                        const phase = pendingFindFirstCalls === 1 ? "preflight" : "postWrite";
                                        return await hooks.onPendingFindFirst!(phase, () => dTarget.findFirst(...args), realTx);
                                    };
                                }
                                const val = Reflect.get(dTarget, dProp, dReceiver);
                                return typeof val === "function" ? val.bind(dTarget) : val;
                            },
                        });
                    }
                    const val = Reflect.get(target, prop, receiver);
                    return typeof val === "function" ? val.bind(target) : val;
                },
            });
            return await fnOrOps(proxiedTx);
        }, opts);
    };

    try {
        return await run();
    } finally {
        (db as any).$transaction = originalTransaction;
    }
}

async function withBeforeNextTransactionHook<T>(
    onBeforeTransaction: () => Promise<void>,
    run: () => Promise<T>,
): Promise<T> {
    const originalTransaction = db.$transaction;
    let hookFired = false;

    (db as any).$transaction = async (fnOrOps: any, opts?: any) => {
        if (!hookFired && typeof fnOrOps === "function") {
            hookFired = true;
            await onBeforeTransaction();
        }
        return await (originalTransaction as any)(fnOrOps, opts);
    };

    try {
        return await run();
    } finally {
        (db as any).$transaction = originalTransaction;
    }
}

describe("sessionRoutes conditional-archive-idle fence (SQLite integration)", () => {
    let harness: LightSqliteHarness;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-session-conditional-archive-idle-sqlite-",
            initAuth: true,
            initEncrypt: true,
            env: { HAPPIER_FEATURE_ENCRYPTION__STORAGE_POLICY: "optional" },
        });
    }, 120_000);

    afterEach(async () => {
        await closeTrackedApps();
        harness.resetEnv();
        await db.sessionPendingMessage.deleteMany();
        await db.sessionMessage.deleteMany();
        await db.machine.deleteMany();
        await db.session.deleteMany();
        await db.account.deleteMany();
    });

    afterAll(async () => {
        await harness.close();
    });

    it("archives a matching inactive predecessor and is idempotent after receipt loss", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: false,
                seq: 0,
            },
        });

        const promptWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "prompt" } } },
        });
        expect(promptWrite.ok).toBe(true);

        // Historically discarded pending rows must not block archival when pendingVersion matches.
        await db.sessionPendingMessage.create({
            data: {
                sessionId: session.id,
                authorAccountId: account.id,
                localId: `discarded-${randomUUID()}`,
                content: { t: "plain", v: { role: "user", content: { type: "text", text: "old discarded" } } },
                status: "discarded",
                requestedAction: { v: 1, kind: "enqueue" },
                position: 0,
                discardedAt: new Date(),
                discardedReason: "owner_cancelled",
            },
        });
        await db.session.update({
            where: { id: session.id },
            data: { pendingVersion: 2 },
        });

        const first = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-idle`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 2 },
        });
        expect(first.statusCode).toBe(200);
        const firstBody = first.json();
        expect(firstBody).toEqual({
            success: true,
            conditional: true,
            idle: true,
            archivedAt: expect.any(Number),
            expectedSeq: 1,
            pendingVersion: 2,
            wasActive: false,
            alreadyArchived: false,
        });

        // Simulate receipt loss: retrying the exact same command returns alreadyArchived: true with identical archivedAt.
        const retry = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-idle`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 2 },
        });
        expect(retry.statusCode).toBe(200);
        expect(retry.json()).toEqual({
            success: true,
            conditional: true,
            idle: true,
            archivedAt: firstBody.archivedAt,
            expectedSeq: 1,
            pendingVersion: 2,
            wasActive: false,
            alreadyArchived: true,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.active).toBe(false);
        expect(stored.archivedAt?.getTime()).toBe(firstBody.archivedAt);
    });

    it("rejects late pending input at unchanged seq with 409 pending_input_changed and keeps pending input intact", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: false,
                seq: 0,
            },
        });

        const promptWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "prompt" } } },
        });
        expect(promptWrite.ok).toBe(true);

        const localId = `pending-${randomUUID()}`;
        const queued = await enqueuePendingMessage({
            actorUserId: account.id,
            sessionId: session.id,
            localId,
            requestedAction: { v: 1, kind: "enqueue" },
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "late pending prompt" } } },
        });
        expect(queued.ok).toBe(true);

        const response = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-idle`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0 },
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
            error: "session-archive-precondition-failed",
            reason: "pending_input_changed",
            seq: 1,
            pendingCount: 1,
            pendingBlockedCount: 0,
            pendingVersion: 1,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.archivedAt).toBeNull();
        expect(stored.seq).toBe(1);
        const pendingRows = await db.sessionPendingMessage.findMany({ where: { sessionId: session.id } });
        expect(pendingRows).toHaveLength(1);
        expect(pendingRows[0]?.localId).toBe(localId);
        expect(pendingRows[0]?.status).toBe("queued");
    });

    it("rejects blocked pending queue entries even when pendingVersion matches", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: false,
                seq: 1,
                pendingVersion: 3,
                pendingCount: 1,
                pendingBlockedCount: 1,
                pendingOwnerCount: 1,
            },
        });
        await db.sessionPendingMessage.create({
            data: {
                sessionId: session.id,
                authorAccountId: account.id,
                localId: `blocked-${randomUUID()}`,
                content: { t: "plain", v: { role: "user", content: { type: "text", text: "blocked input" } } },
                status: "queued",
                deliveryState: "blocked",
                deliveryBlockedReason: "provider_busy",
                requestedAction: { v: 1, kind: "enqueue" },
                position: 0,
            },
        });

        const response = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-idle`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 3 },
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
            error: "session-archive-precondition-failed",
            reason: "pending_input_changed",
            seq: 1,
            pendingCount: 1,
            pendingBlockedCount: 1,
            pendingVersion: 3,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.archivedAt).toBeNull();
    });

    it("rejects same-seq reactivation with 409 active and preserves the predecessor", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: true,
                seq: 1,
                pendingVersion: 0,
            },
        });

        const response = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-idle`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0 },
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
            error: "session-archive-precondition-failed",
            reason: "active",
            seq: 1,
            pendingCount: 0,
            pendingBlockedCount: 0,
            pendingVersion: 0,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.active).toBe(true);
        expect(stored.archivedAt).toBeNull();
        activityCache.markSessionInactive(session.id, account.id, Date.now());
    });

    it("rejects advanced seq with 409 seq_changed and preserves ordinary archive/unarchive behavior", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: false,
                seq: 0,
            },
        });

        await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "first" } } },
        });
        await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "agent", content: { type: "text", text: "second" } } },
        });

        const stale = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-idle`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0 },
        });
        expect(stale.statusCode).toBe(409);
        expect(stale.json()).toEqual({
            error: "session-archive-precondition-failed",
            reason: "seq_changed",
            seq: 2,
            pendingCount: 0,
            pendingBlockedCount: 0,
            pendingVersion: 0,
        });

        // Ordinary archive and unarchive remain intact.
        const ordinaryArchive = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/archive`,
            headers,
        });
        expect(ordinaryArchive.statusCode).toBe(200);
        expect(ordinaryArchive.json()).toEqual({
            success: true,
            archivedAt: expect.any(Number),
        });

        const ordinaryUnarchive = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/unarchive`,
            headers,
        });
        expect(ordinaryUnarchive.statusCode).toBe(200);
        expect(ordinaryUnarchive.json()).toEqual({
            success: true,
            archivedAt: null,
        });
    });

    it("rolls back runtime activity projection and archive timestamp when a late transcript or queued pending child row lands after the guarded write", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const observedAt = new Date();

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: false,
                archivedAt: null,
                runtimeActivityState: "idle",
                runtimeActivityActiveCount: 0,
                runtimeActivityObservedAt: BigInt(observedAt.getTime()),
                runtimeActivityRevision: 7n,
                seq: 1,
                pendingVersion: 0,
            },
        });
        await db.sessionMessage.create({
            data: {
                sessionId: session.id,
                seq: 1,
                content: { t: "plain", v: { role: "user", content: { type: "text", text: "prompt" } } },
            },
        });
        const discardedLocalId = `discarded-${randomUUID()}`;
        await db.sessionPendingMessage.create({
            data: {
                sessionId: session.id,
                authorAccountId: account.id,
                localId: discardedLocalId,
                content: { t: "plain", v: { role: "user", content: { type: "text", text: "historical discarded" } } },
                requestedAction: { v: 1, kind: "enqueue" },
                status: "discarded",
                position: 0,
                discardedAt: observedAt,
                discardedReason: "owner_cancelled",
            },
        });

        const beforeSession = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        const beforeAccount = await db.account.findUniqueOrThrow({ where: { id: account.id }, select: { seq: true } });
        const beforeChanges = await db.accountChange.findMany({
            where: { accountId: account.id },
            orderBy: [{ cursor: "asc" }, { kind: "asc" }, { entityId: "asc" }],
        });
        const emitUpdateSpy = vi.spyOn(eventRouter, "emitUpdate");
        const triggerName = `hap_s5nx_archive_late_child_${randomUUID().replace(/-/g, "")}`;

        try {
            await db.$executeRawUnsafe(`
                CREATE TRIGGER "${triggerName}"
                AFTER UPDATE OF "archivedAt" ON "Session"
                WHEN OLD."id" = '${escapeSqlLiteral(session.id)}'
                  AND OLD."archivedAt" IS NULL
                  AND NEW."archivedAt" IS NOT NULL
                  AND NEW."runtimeActivityState" = 'unknown'
                  AND NEW."runtimeActivityRevision" = 8
                BEGIN
                  INSERT INTO "SessionMessage" ("id", "sessionId", "seq", "content", "rowRevision", "createdAt", "updatedAt")
                  VALUES (
                    'late-msg-${escapeSqlLiteral(triggerName)}',
                    NEW."id",
                    2,
                    '{"t":"plain","v":{"role":"agent","content":{"type":"text","text":"late transcript"}}}',
                    0,
                    CURRENT_TIMESTAMP,
                    CURRENT_TIMESTAMP
                  );
                END;
            `);

            const lateMessageResponse = await app.inject({
                method: "POST",
                url: `/v2/sessions/${session.id}/conditional-archive-idle`,
                headers,
                payload: { expectedSeq: 1, expectedPendingVersion: 0 },
            });
            expect(lateMessageResponse.statusCode).toBe(409);
            expect(lateMessageResponse.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason: "seq_changed",
                seq: 2,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
            });
            expect(emitUpdateSpy).not.toHaveBeenCalled();
            expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toEqual(beforeSession);
            expect(await db.account.findUniqueOrThrow({ where: { id: account.id }, select: { seq: true } })).toEqual(beforeAccount);
            expect(await db.accountChange.findMany({
                where: { accountId: account.id },
                orderBy: [{ cursor: "asc" }, { kind: "asc" }, { entityId: "asc" }],
            })).toEqual(beforeChanges);

            await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}"`);
            await db.$executeRawUnsafe(`
                CREATE TRIGGER "${triggerName}"
                AFTER UPDATE OF "archivedAt" ON "Session"
                WHEN OLD."id" = '${escapeSqlLiteral(session.id)}'
                  AND OLD."archivedAt" IS NULL
                  AND NEW."archivedAt" IS NOT NULL
                  AND NEW."runtimeActivityState" = 'unknown'
                  AND NEW."runtimeActivityRevision" = 8
                BEGIN
                  INSERT INTO "SessionPendingMessage" ("id", "sessionId", "localId", "automated", "content", "status", "requestedAction", "position", "createdAt", "updatedAt")
                  VALUES (
                    'late-pending-${escapeSqlLiteral(triggerName)}',
                    NEW."id",
                    'late-pending-local-${escapeSqlLiteral(triggerName)}',
                    0,
                    '{"t":"plain","v":{"role":"user","content":{"type":"text","text":"late queued"}}}',
                    'queued',
                    '{"v":1,"kind":"enqueue"}',
                    1,
                    CURRENT_TIMESTAMP,
                    CURRENT_TIMESTAMP
                  );
                END;
            `);

            const latePendingResponse = await app.inject({
                method: "POST",
                url: `/v2/sessions/${session.id}/conditional-archive-idle`,
                headers,
                payload: { expectedSeq: 1, expectedPendingVersion: 0 },
            });
            expect(latePendingResponse.statusCode).toBe(409);
            expect(latePendingResponse.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason: "pending_input_changed",
                seq: 1,
                pendingCount: 1,
                pendingBlockedCount: 0,
                pendingVersion: 0,
            });
            expect(emitUpdateSpy).not.toHaveBeenCalled();
            expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toEqual(beforeSession);
            expect(await db.sessionPendingMessage.findMany({ where: { sessionId: session.id } })).toMatchObject([
                { localId: discardedLocalId, status: "discarded" },
            ]);

            // Positive control: dropping only the trigger lets the exact same request commit.
            await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}"`);
            const committedResponse = await app.inject({
                method: "POST",
                url: `/v2/sessions/${session.id}/conditional-archive-idle`,
                headers,
                payload: { expectedSeq: 1, expectedPendingVersion: 0 },
            });
            expect(committedResponse.statusCode).toBe(200);
            expect(committedResponse.json()).toEqual({
                success: true,
                conditional: true,
                idle: true,
                archivedAt: expect.any(Number),
                expectedSeq: 1,
                pendingVersion: 0,
                wasActive: false,
                alreadyArchived: false,
            });
            const storedAfterCommit = await db.session.findUniqueOrThrow({ where: { id: session.id } });
            expect(storedAfterCommit.archivedAt).not.toBeNull();
            expect(storedAfterCommit.runtimeActivityState).toBe("unknown");
            expect(storedAfterCommit.runtimeActivityRevision).toBe(8n);
            expect(emitUpdateSpy).toHaveBeenCalledTimes(1);
        } finally {
            await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}"`);
            emitUpdateSpy.mockRestore();
        }
    });

    it("reads observed presence after both post-write child reads and gives sequence conflict precedence over active presence", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const observedAt = new Date();

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: false,
                archivedAt: null,
                runtimeActivityState: "idle",
                runtimeActivityActiveCount: 0,
                runtimeActivityObservedAt: BigInt(observedAt.getTime()),
                runtimeActivityRevision: 7n,
                seq: 1,
                pendingVersion: 0,
            },
        });
        await db.sessionMessage.create({
            data: {
                sessionId: session.id,
                seq: 1,
                content: { t: "plain", v: { role: "user", content: { type: "text", text: "prompt" } } },
            },
        });

        const beforeSession = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        const emitUpdateSpy = vi.spyOn(eventRouter, "emitUpdate");
        const triggerName = `hap_s5nx_archive_presence_order_${randomUUID().replace(/-/g, "")}`;
        const events: string[] = [];
        const originalIsSessionObservedActive = activityCache.isSessionObservedActive.bind(activityCache);
        const presenceSpy = vi.spyOn(activityCache, "isSessionObservedActive").mockImplementation((sid, now) => {
            const active = originalIsSessionObservedActive(sid, now);
            events.push(`isSessionObservedActive:${active}`);
            return active;
        });

        try {
            // 1. Presence flips active only while awaiting the second post-write child read (pending rows).
            events.length = 0;
            const activeAfterBothReads = await withTransactionChildReadObserver(
                {
                    onMessageFindFirst: async (phase, runQuery) => {
                        const result = await runQuery();
                        events.push(`${phase}:sessionMessage.findFirst:end`);
                        return result;
                    },
                    onPendingFindFirst: async (phase, runQuery) => {
                        const result = await runQuery();
                        if (phase === "postWrite") {
                            await new Promise((resolve) => setTimeout(resolve, 15));
                            setObservedActiveInCache(session.id, account.id);
                        }
                        events.push(`${phase}:sessionPendingMessage.findFirst:end`);
                        return result;
                    },
                },
                async () => await app.inject({
                    method: "POST",
                    url: `/v2/sessions/${session.id}/conditional-archive-idle`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0 },
                }),
            );
            expect(activeAfterBothReads.statusCode).toBe(409);
            expect(activeAfterBothReads.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason: "active",
                seq: 1,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
            });
            const postMsgEndIdx = events.indexOf("postWrite:sessionMessage.findFirst:end");
            const postPendingEndIdx = events.indexOf("postWrite:sessionPendingMessage.findFirst:end");
            const postPresenceIdx = events.lastIndexOf("isSessionObservedActive:true");
            expect(postMsgEndIdx).toBeGreaterThan(-1);
            expect(postPendingEndIdx).toBeGreaterThan(-1);
            expect(postPresenceIdx).toBeGreaterThan(postMsgEndIdx);
            expect(postPresenceIdx).toBeGreaterThan(postPendingEndIdx);
            expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toEqual(beforeSession);
            expect(emitUpdateSpy).not.toHaveBeenCalled();

            // 2. When a late queued pending row also lands, post-write presence after both reads still takes precedence over pending_input_changed.
            activityCache.markSessionInactive(session.id, account.id, Date.now());
            events.length = 0;
            await db.$executeRawUnsafe(`
                CREATE TRIGGER "${triggerName}"
                AFTER UPDATE OF "archivedAt" ON "Session"
                WHEN OLD."id" = '${escapeSqlLiteral(session.id)}'
                  AND OLD."archivedAt" IS NULL
                  AND NEW."archivedAt" IS NOT NULL
                BEGIN
                  INSERT INTO "SessionPendingMessage" ("id", "sessionId", "localId", "automated", "content", "status", "requestedAction", "position", "createdAt", "updatedAt")
                  VALUES (
                    'late-pending-order-${escapeSqlLiteral(triggerName)}',
                    NEW."id",
                    'late-pending-order-local-${escapeSqlLiteral(triggerName)}',
                    0,
                    '{"t":"plain","v":{"role":"user","content":{"type":"text","text":"late queued"}}}',
                    'queued',
                    '{"v":1,"kind":"enqueue"}',
                    1,
                    CURRENT_TIMESTAMP,
                    CURRENT_TIMESTAMP
                  );
                END;
            `);
            const activeBeatsPending = await withTransactionChildReadObserver(
                {
                    onMessageFindFirst: async (phase, runQuery) => {
                        const result = await runQuery();
                        events.push(`${phase}:sessionMessage.findFirst:end`);
                        return result;
                    },
                    onPendingFindFirst: async (phase, runQuery) => {
                        const result = await runQuery();
                        if (phase === "postWrite") {
                            await new Promise((resolve) => setTimeout(resolve, 15));
                            setObservedActiveInCache(session.id, account.id);
                        }
                        events.push(`${phase}:sessionPendingMessage.findFirst:end`);
                        return result;
                    },
                },
                async () => await app.inject({
                    method: "POST",
                    url: `/v2/sessions/${session.id}/conditional-archive-idle`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0 },
                }),
            );
            expect(activeBeatsPending.statusCode).toBe(409);
            expect(activeBeatsPending.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason: "active",
                seq: 1,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
            });
            expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toEqual(beforeSession);
            expect(emitUpdateSpy).not.toHaveBeenCalled();

            // 3. When a late transcript row also lands while presence flips active, seq_changed takes precedence over active.
            activityCache.markSessionInactive(session.id, account.id, Date.now());
            events.length = 0;
            await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}"`);
            await db.$executeRawUnsafe(`
                CREATE TRIGGER "${triggerName}"
                AFTER UPDATE OF "archivedAt" ON "Session"
                WHEN OLD."id" = '${escapeSqlLiteral(session.id)}'
                  AND OLD."archivedAt" IS NULL
                  AND NEW."archivedAt" IS NOT NULL
                BEGIN
                  INSERT INTO "SessionMessage" ("id", "sessionId", "seq", "content", "rowRevision", "createdAt", "updatedAt")
                  VALUES (
                    'late-msg-order-${escapeSqlLiteral(triggerName)}',
                    NEW."id",
                    2,
                    '{"t":"plain","v":{"role":"agent","content":{"type":"text","text":"late transcript"}}}',
                    0,
                    CURRENT_TIMESTAMP,
                    CURRENT_TIMESTAMP
                  );
                END;
            `);
            const seqBeatsActive = await withTransactionChildReadObserver(
                {
                    onMessageFindFirst: async (phase, runQuery) => {
                        const result = await runQuery();
                        events.push(`${phase}:sessionMessage.findFirst:end`);
                        return result;
                    },
                    onPendingFindFirst: async (phase, runQuery) => {
                        const result = await runQuery();
                        if (phase === "postWrite") {
                            await new Promise((resolve) => setTimeout(resolve, 15));
                            setObservedActiveInCache(session.id, account.id);
                        }
                        events.push(`${phase}:sessionPendingMessage.findFirst:end`);
                        return result;
                    },
                },
                async () => await app.inject({
                    method: "POST",
                    url: `/v2/sessions/${session.id}/conditional-archive-idle`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0 },
                }),
            );
            expect(seqBeatsActive.statusCode).toBe(409);
            expect(seqBeatsActive.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason: "seq_changed",
                seq: 2,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
            });
            expect(events).toContain("postWrite:sessionMessage.findFirst:end");
            expect(events).toContain("postWrite:sessionPendingMessage.findFirst:end");
            expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toEqual(beforeSession);
            expect(emitUpdateSpy).not.toHaveBeenCalled();
        } finally {
            await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}"`);
            activityCache.markSessionInactive(session.id, account.id, Date.now());
            presenceSpy.mockRestore();
            emitUpdateSpy.mockRestore();
        }
    });

    it("rolls back idle archive when child or session state changes between initial reads and the guarded write, and preserves committed work", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const observedAt = new Date();
        const emitUpdateSpy = vi.spyOn(eventRouter, "emitUpdate");

        try {
            // 1. Mid-transaction CAS failure after writeSessionRuntimeActivityProjectionInTx:
            // pending row + counters change between preflight reads and guarded updateMany -> rolls back projection write.
            const casSession = await db.session.create({
                data: {
                    tag: `tag-${randomUUID()}`,
                    accountId: account.id,
                    encryptionMode: "plain",
                    metadata: "{}",
                    active: false,
                    archivedAt: null,
                    runtimeActivityState: "idle",
                    runtimeActivityActiveCount: 0,
                    runtimeActivityObservedAt: BigInt(observedAt.getTime()),
                    runtimeActivityRevision: 7n,
                    seq: 1,
                    pendingVersion: 0,
                },
            });
            const beforeCasSession = await db.session.findUniqueOrThrow({ where: { id: casSession.id } });
            let casHookFired = false;
            const casPendingConflict = await withTransactionChildReadObserver(
                {
                    onPendingFindFirst: async (phase, runQuery, tx) => {
                        const result = await runQuery();
                        if (phase === "preflight" && !casHookFired) {
                            casHookFired = true;
                            await tx.sessionPendingMessage.create({
                                data: {
                                    sessionId: casSession.id,
                                    authorAccountId: account.id,
                                    localId: `midtx-archive-queued-${randomUUID()}`,
                                    content: { t: "plain", v: { role: "user", content: { type: "text", text: "midtx queued" } } },
                                    requestedAction: { v: 1, kind: "enqueue" },
                                    status: "queued",
                                    position: 1,
                                },
                            });
                            await tx.session.update({
                                where: { id: casSession.id },
                                data: {
                                    pendingCount: 1,
                                    pendingOwnerCount: 1,
                                    pendingVersion: 1,
                                },
                            });
                        }
                        return result;
                    },
                },
                async () => await app.inject({
                    method: "POST",
                    url: `/v2/sessions/${casSession.id}/conditional-archive-idle`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0 },
                }),
            );
            expect(casPendingConflict.statusCode).toBe(409);
            expect(casPendingConflict.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason: "pending_input_changed",
                seq: 1,
                pendingCount: 1,
                pendingBlockedCount: 0,
                pendingVersion: 1,
            });
            expect(await db.session.findUniqueOrThrow({ where: { id: casSession.id } })).toEqual(beforeCasSession);

            // 2. Mid-transaction child-only transcript insert between initial reads and guarded updateMany:
            // updateMany succeeds (count=1), then post-write verification rolls back both projection and archivedAt.
            let childOnlyFired = false;
            const childOnlyConflict = await withTransactionChildReadObserver(
                {
                    onPendingFindFirst: async (phase, runQuery, tx) => {
                        const result = await runQuery();
                        if (phase === "preflight" && !childOnlyFired) {
                            childOnlyFired = true;
                            await tx.sessionMessage.create({
                                data: {
                                    sessionId: casSession.id,
                                    seq: 2,
                                    content: { t: "plain", v: { role: "agent", content: { type: "text", text: "midtx child transcript" } } },
                                },
                            });
                        }
                        return result;
                    },
                },
                async () => await app.inject({
                    method: "POST",
                    url: `/v2/sessions/${casSession.id}/conditional-archive-idle`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0 },
                }),
            );
            expect(childOnlyConflict.statusCode).toBe(409);
            expect(childOnlyConflict.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason: "seq_changed",
                seq: 2,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
            });
            expect(await db.session.findUniqueOrThrow({ where: { id: casSession.id } })).toEqual(beforeCasSession);

            // 3. In-flight production enqueuePendingMessage commits after route access check before inTx:
            // archive rejects with 409 and preserves both the unarchived session and committed queued row.
            const queuedLocalId = `inflight-archive-queued-${randomUUID()}`;
            const inflightPendingConflict = await withBeforeNextTransactionHook(
                async () => {
                    const enqueued = await enqueuePendingMessage({
                        actorUserId: account.id,
                        sessionId: casSession.id,
                        localId: queuedLocalId,
                        requestedAction: { v: 1, kind: "enqueue" },
                        content: { t: "plain", v: { role: "user", content: { type: "text", text: "in-flight queued" } } },
                    });
                    expect(enqueued.ok).toBe(true);
                },
                async () => await app.inject({
                    method: "POST",
                    url: `/v2/sessions/${casSession.id}/conditional-archive-idle`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0 },
                }),
            );
            expect(inflightPendingConflict.statusCode).toBe(409);
            expect(inflightPendingConflict.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason: "pending_input_changed",
                seq: 1,
                pendingCount: 1,
                pendingBlockedCount: 0,
                pendingVersion: 1,
            });
            const storedPendingSession = await db.session.findUniqueOrThrow({ where: { id: casSession.id } });
            expect(storedPendingSession.archivedAt).toBeNull();
            expect(storedPendingSession.runtimeActivityState).toBe("idle");
            expect(storedPendingSession.runtimeActivityRevision).toBe(7n);
            expect(storedPendingSession.pendingCount).toBe(1);
            expect(storedPendingSession.pendingVersion).toBe(1);
            expect(await db.sessionPendingMessage.findMany({ where: { sessionId: casSession.id } })).toMatchObject([
                { localId: queuedLocalId, status: "queued" },
            ]);

            // 4. In-flight production createSessionMessage commits after route access check before inTx:
            // archive rejects with 409 and preserves both the unarchived session and committed transcript row.
            const transcriptSession = await db.session.create({
                data: {
                    tag: `tag-${randomUUID()}`,
                    accountId: account.id,
                    encryptionMode: "plain",
                    metadata: "{}",
                    active: false,
                    archivedAt: null,
                    runtimeActivityState: "idle",
                    runtimeActivityActiveCount: 0,
                    runtimeActivityObservedAt: BigInt(observedAt.getTime()),
                    runtimeActivityRevision: 7n,
                    seq: 1,
                    pendingVersion: 0,
                },
            });
            const inflightTranscriptConflict = await withBeforeNextTransactionHook(
                async () => {
                    const written = await createSessionMessage({
                        actorUserId: account.id,
                        sessionId: transcriptSession.id,
                        content: { t: "plain", v: { role: "agent", content: { type: "text", text: "in-flight transcript" } } },
                    });
                    expect(written.ok).toBe(true);
                },
                async () => await app.inject({
                    method: "POST",
                    url: `/v2/sessions/${transcriptSession.id}/conditional-archive-idle`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0 },
                }),
            );
            expect(inflightTranscriptConflict.statusCode).toBe(409);
            expect(inflightTranscriptConflict.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason: "seq_changed",
                seq: 2,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
            });
            const storedTranscriptSession = await db.session.findUniqueOrThrow({ where: { id: transcriptSession.id } });
            expect(storedTranscriptSession.archivedAt).toBeNull();
            expect(storedTranscriptSession.runtimeActivityState).toBe("idle");
            expect(storedTranscriptSession.runtimeActivityRevision).toBe(7n);
            expect(storedTranscriptSession.seq).toBe(2);
            expect(await db.sessionMessage.findMany({
                where: { sessionId: transcriptSession.id },
                orderBy: { seq: "asc" },
            })).toMatchObject([{ seq: 2 }]);
            expect(emitUpdateSpy).not.toHaveBeenCalled();
        } finally {
            emitUpdateSpy.mockRestore();
        }
    });
});
