import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";

import { auth } from "@/app/auth/auth";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
import { eventRouter } from "@/app/events/eventRouter";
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

function createTestApp() {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>() as any;
    enableAuthentication(typed);
    sessionRoutes(typed);
    return trackApp(typed);
}

async function withTransactionPreflightPendingReadHook<T>(
    onFirstPendingReadCompleted: (tx: any) => Promise<void>,
    run: () => Promise<T>,
): Promise<T> {
    const originalTransaction = db.$transaction;
    let hookFired = false;

    (db as any).$transaction = (fnOrOps: any, opts?: any) => {
        if (typeof fnOrOps !== "function") {
            return (originalTransaction as any)(fnOrOps, opts);
        }
        return (originalTransaction as any)(async (realTx: any) => {
            const proxiedTx = new Proxy(realTx, {
                get(target, prop, receiver) {
                    if (prop === "sessionPendingMessage") {
                        const delegate = Reflect.get(target, prop, receiver);
                        return new Proxy(delegate, {
                            get(dTarget, dProp, dReceiver) {
                                if (dProp === "findFirst") {
                                    return async (...args: any[]) => {
                                        const result = await dTarget.findFirst(...args);
                                        if (!hookFired) {
                                            hookFired = true;
                                            await onFirstPendingReadCompleted(realTx);
                                        }
                                        return result;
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

describe("sessionRoutes conditional stop fence (SQLite integration)", () => {
    let harness: LightSqliteHarness;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-session-conditional-stop-sqlite-",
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
        await db.accessKey.deleteMany();
        await db.machine.deleteMany();
        await db.session.deleteMany();
        await db.account.deleteMany();
    });

    afterAll(async () => {
        await harness.close();
    });

    it("rejects conditional stop with 409 seq_changed and preserves an active session when a new message lands first", async () => {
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
                seq: 0,
            },
        });

        const promptWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "prompt" } } },
        });
        expect(promptWrite.ok).toBe(true);

        const replyWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "agent", content: { type: "text", text: "turn advanced" } } },
        });
        expect(replyWrite.ok).toBe(true);

        const response = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers,
            payload: { expectedSeq: 1 },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
            error: "session-stop-precondition-failed",
            reason: "seq_changed",
            seq: 2,
            pendingCount: 0,
            pendingBlockedCount: 0,
            pendingVersion: 0,
            publisherGeneration: 0,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.active).toBe(true);
        expect(stored.archivedAt).toBeNull();
    });

    it("rejects conditional stop with 409 pending_input_changed and preserves queued work when pending input is admitted before stop", async () => {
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
                seq: 0,
            },
        });

        const promptWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "prompt" } } },
        });
        expect(promptWrite.ok).toBe(true);

        const queued = await enqueuePendingMessage({
            actorUserId: account.id,
            sessionId: session.id,
            localId: `pending-${randomUUID()}`,
            requestedAction: { v: 1, kind: "enqueue" },
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "new owner input" } } },
        });
        expect(queued.ok).toBe(true);

        const response = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0 },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({
            error: "session-stop-precondition-failed",
            reason: "pending_input_changed",
            seq: 1,
            pendingCount: 1,
            pendingBlockedCount: 0,
            publisherGeneration: 0,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.active).toBe(true);
        expect(stored.archivedAt).toBeNull();
        expect(stored.pendingCount).toBe(1);
    });

    it("rejects conditional stop with 409 publisher_generation_changed and preserves the live turn when publisherGeneration advances", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const activeAt = new Date();

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: true,
                lastActiveAt: activeAt,
                publisherGeneration: 2n,
                publisherGenerationLastActiveAt: activeAt,
                seq: 1,
            },
        });

        const response = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
            error: "session-stop-precondition-failed",
            reason: "publisher_generation_changed",
            seq: 1,
            pendingCount: 0,
            pendingBlockedCount: 0,
            pendingVersion: 0,
            publisherGeneration: 2,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.active).toBe(true);
        expect(stored.publisherGeneration).toBe(2n);
        expect(stored.publisherGenerationLastActiveAt).not.toBeNull();
    });

    it("allows conditional stop when only historical discarded pending rows exist and rejects pendingActivationRequestId", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const activeAt = new Date();

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: true,
                lastActiveAt: activeAt,
                publisherGeneration: 1n,
                publisherGenerationLastActiveAt: activeAt,
                pendingActivationRequestId: "activation-req-1",
                seq: 1,
            },
        });

        await db.sessionPendingMessage.create({
            data: {
                sessionId: session.id,
                localId: `discarded-${randomUUID()}`,
                content: { t: "plain", v: { role: "user", content: { type: "text", text: "old discarded" } } },
                requestedAction: { v: 1, kind: "enqueue" },
                status: "discarded",
                position: 1,
                discardedAt: new Date(),
                discardedReason: "test_discard",
            },
        });

        const blockedByActivation = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
        });
        expect(blockedByActivation.statusCode).toBe(409);
        expect(blockedByActivation.json()).toMatchObject({
            error: "session-stop-precondition-failed",
            reason: "pending_input_changed",
            publisherGeneration: 1,
        });

        await db.session.update({
            where: { id: session.id },
            data: { pendingActivationRequestId: null },
        });

        const allowedWithDiscardedRow = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
        });
        expect(allowedWithDiscardedRow.statusCode).toBe(200);
        expect(allowedWithDiscardedRow.json()).toEqual({
            success: true,
            conditional: true,
            seq: 1,
            pendingVersion: 0,
            publisherGeneration: 1,
            wasActive: true,
            alreadyInactive: false,
        });
    });

    it("deactivates a matching stalled session, fences subsequent publisher writes, and supports idempotent retry", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const machine = await db.machine.create({
            data: {
                id: `machine-${randomUUID()}`,
                accountId: account.id,
                metadata: "{}",
                active: true,
            },
        });
        const activeAt = new Date();
        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: true,
                lastActiveAt: activeAt,
                publisherGeneration: 1n,
                publisherGenerationLastActiveAt: activeAt,
                seq: 0,
            },
        });
        await db.accessKey.create({
            data: {
                accountId: account.id,
                machineId: machine.id,
                sessionId: session.id,
                data: "{}",
            },
        });

        const promptWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "prompt" } } },
            trustedPublisherFence: {
                accountId: account.id,
                machineId: machine.id,
                sessionId: session.id,
                committedFence: activeAt,
            },
        });
        expect(promptWrite.ok).toBe(true);

        const detailBeforeStop = await app.inject({
            method: "GET",
            url: `/v2/sessions/${session.id}`,
            headers,
        });
        expect(detailBeforeStop.statusCode).toBe(200);
        expect(detailBeforeStop.json().session).toMatchObject({
            id: session.id,
            seq: 1,
            pendingVersion: 0,
            publisherGeneration: 1,
        });

        const firstStop = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
        });
        expect(firstStop.statusCode).toBe(200);
        expect(firstStop.json()).toEqual({
            success: true,
            conditional: true,
            seq: 1,
            pendingVersion: 0,
            publisherGeneration: 1,
            wasActive: true,
            alreadyInactive: false,
        });

        const storedAfterStop = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(storedAfterStop.active).toBe(false);
        expect(storedAfterStop.archivedAt).toBeNull();
        expect(storedAfterStop.publisherGeneration).toBe(1n);
        expect(storedAfterStop.publisherGenerationLastActiveAt).toBeNull();

        const fencedWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "agent", content: { type: "text", text: "stale publisher write" } } },
            trustedPublisherFence: {
                accountId: account.id,
                machineId: machine.id,
                sessionId: session.id,
                committedFence: activeAt,
            },
        });
        expect(fencedWrite).toEqual({ ok: false, error: "forbidden" });

        const retryStop = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
        });
        expect(retryStop.statusCode).toBe(200);
        expect(retryStop.json()).toEqual({
            success: true,
            conditional: true,
            seq: 1,
            pendingVersion: 0,
            publisherGeneration: 1,
            wasActive: false,
            alreadyInactive: true,
        });
    });

    it("rejects archived sessions with 409 archived, unauthorized callers with 403, and unknown body fields with 400", async () => {
        const app = createTestApp();
        const owner = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const other = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const ownerHeaders = { authorization: `Bearer ${await auth.createToken(owner.id)}` };
        const otherHeaders = { authorization: `Bearer ${await auth.createToken(other.id)}` };
        const archivedAt = new Date();

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: owner.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: false,
                archivedAt,
                publisherGeneration: 3n,
                seq: 2,
            },
        });

        const forbidden = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers: otherHeaders,
            payload: { expectedSeq: 2 },
        });
        expect(forbidden.statusCode).toBe(403);
        expect(forbidden.json()).toEqual({ error: "Forbidden" });

        const unknownField = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers: ownerHeaders,
            payload: { expectedSeq: 2, unknownPrecondition: 1 },
        });
        expect(unknownField.statusCode).toBe(400);

        const archived = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers: ownerHeaders,
            payload: { expectedSeq: 2 },
        });
        expect(archived.statusCode).toBe(409);
        expect(archived.json()).toEqual({
            error: "session-stop-precondition-failed",
            reason: "archived",
            seq: 2,
            pendingCount: 0,
            pendingBlockedCount: 0,
            pendingVersion: 0,
            publisherGeneration: 3,
            archivedAt: archivedAt.getTime(),
        });
    });

    it("rolls back conditional stop when a late transcript or queued pending child row lands after the guarded write", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const activeAt = new Date();

        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: true,
                lastActiveAt: activeAt,
                publisherGeneration: 1n,
                publisherGenerationLastActiveAt: activeAt,
                runtimeActivityState: "active",
                runtimeActivityActiveCount: 1,
                runtimeActivityObservedAt: BigInt(activeAt.getTime()),
                runtimeActivityRevision: 5n,
                seq: 1,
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
                discardedAt: activeAt,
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
        const triggerName = `hap_s5nx_stop_late_child_${randomUUID().replace(/-/g, "")}`;

        try {
            await db.$executeRawUnsafe(`
                CREATE TRIGGER "${triggerName}"
                AFTER UPDATE OF "active" ON "Session"
                WHEN OLD."id" = '${escapeSqlLiteral(session.id)}'
                  AND OLD."active" = 1
                  AND NEW."active" = 0
                  AND NEW."publisherGenerationLastActiveAt" IS NULL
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
                url: `/v2/sessions/${session.id}/conditional-stop`,
                headers,
                payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
            });
            expect(lateMessageResponse.statusCode).toBe(409);
            expect(lateMessageResponse.json()).toEqual({
                error: "session-stop-precondition-failed",
                reason: "seq_changed",
                seq: 2,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
                publisherGeneration: 1,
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
                AFTER UPDATE OF "active" ON "Session"
                WHEN OLD."id" = '${escapeSqlLiteral(session.id)}'
                  AND OLD."active" = 1
                  AND NEW."active" = 0
                  AND NEW."publisherGenerationLastActiveAt" IS NULL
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
                url: `/v2/sessions/${session.id}/conditional-stop`,
                headers,
                payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
            });
            expect(latePendingResponse.statusCode).toBe(409);
            expect(latePendingResponse.json()).toEqual({
                error: "session-stop-precondition-failed",
                reason: "pending_input_changed",
                seq: 1,
                pendingCount: 1,
                pendingBlockedCount: 0,
                pendingVersion: 0,
                publisherGeneration: 1,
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
                url: `/v2/sessions/${session.id}/conditional-stop`,
                headers,
                payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
            });
            expect(committedResponse.statusCode).toBe(200);
            expect(committedResponse.json()).toEqual({
                success: true,
                conditional: true,
                seq: 1,
                pendingVersion: 0,
                publisherGeneration: 1,
                wasActive: true,
                alreadyInactive: false,
            });
            const storedAfterCommit = await db.session.findUniqueOrThrow({ where: { id: session.id } });
            expect(storedAfterCommit.active).toBe(false);
            expect(storedAfterCommit.publisherGenerationLastActiveAt).toBeNull();
            expect(storedAfterCommit.runtimeActivityState).toBe("unknown");
            expect(storedAfterCommit.runtimeActivityRevision).toBe(6n);
            expect(emitUpdateSpy).toHaveBeenCalledTimes(1);
        } finally {
            await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}"`);
            emitUpdateSpy.mockRestore();
        }
    });

    it("rolls back conditional stop when child or session state changes between initial reads and the guarded write, and preserves committed work", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const activeAt = new Date();
        const emitUpdateSpy = vi.spyOn(eventRouter, "emitUpdate");

        try {
            // 1. Mid-transaction CAS failure: pending row + counters change between initial reads and guarded updateMany.
            const casSession = await db.session.create({
                data: {
                    tag: `tag-${randomUUID()}`,
                    accountId: account.id,
                    encryptionMode: "plain",
                    metadata: "{}",
                    active: true,
                    lastActiveAt: activeAt,
                    publisherGeneration: 1n,
                    publisherGenerationLastActiveAt: activeAt,
                    runtimeActivityState: "active",
                    runtimeActivityActiveCount: 1,
                    runtimeActivityObservedAt: BigInt(activeAt.getTime()),
                    runtimeActivityRevision: 5n,
                    seq: 1,
                },
            });
            const beforeCasSession = await db.session.findUniqueOrThrow({ where: { id: casSession.id } });
            const casPendingConflict = await withTransactionPreflightPendingReadHook(
                async (tx) => {
                    await tx.sessionPendingMessage.create({
                        data: {
                            sessionId: casSession.id,
                            authorAccountId: account.id,
                            localId: `midtx-queued-${randomUUID()}`,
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
                },
                async () => await app.inject({
                    method: "POST",
                    url: `/v2/sessions/${casSession.id}/conditional-stop`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
                }),
            );
            expect(casPendingConflict.statusCode).toBe(409);
            expect(casPendingConflict.json()).toEqual({
                error: "session-stop-precondition-failed",
                reason: "pending_input_changed",
                seq: 1,
                pendingCount: 1,
                pendingBlockedCount: 0,
                pendingVersion: 1,
                publisherGeneration: 1,
            });
            expect(await db.session.findUniqueOrThrow({ where: { id: casSession.id } })).toEqual(beforeCasSession);

            // 2. Mid-transaction child-only transcript insert between initial reads and guarded updateMany:
            // updateMany succeeds (count=1), then post-write verification rolls back the stop mutation.
            const childOnlyConflict = await withTransactionPreflightPendingReadHook(
                async (tx) => {
                    await tx.sessionMessage.create({
                        data: {
                            sessionId: casSession.id,
                            seq: 2,
                            content: { t: "plain", v: { role: "agent", content: { type: "text", text: "midtx child transcript" } } },
                        },
                    });
                },
                async () => await app.inject({
                    method: "POST",
                    url: `/v2/sessions/${casSession.id}/conditional-stop`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
                }),
            );
            expect(childOnlyConflict.statusCode).toBe(409);
            expect(childOnlyConflict.json()).toEqual({
                error: "session-stop-precondition-failed",
                reason: "seq_changed",
                seq: 2,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
                publisherGeneration: 1,
            });
            expect(await db.session.findUniqueOrThrow({ where: { id: casSession.id } })).toEqual(beforeCasSession);

            // 3. In-flight production enqueuePendingMessage commits after route access check before inTx:
            // stop rejects with 409 and preserves both the active session and the committed queued message.
            const queuedLocalId = `inflight-queued-${randomUUID()}`;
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
                    url: `/v2/sessions/${casSession.id}/conditional-stop`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
                }),
            );
            expect(inflightPendingConflict.statusCode).toBe(409);
            expect(inflightPendingConflict.json()).toEqual({
                error: "session-stop-precondition-failed",
                reason: "pending_input_changed",
                seq: 1,
                pendingCount: 1,
                pendingBlockedCount: 0,
                pendingVersion: 1,
                publisherGeneration: 1,
            });
            const storedPendingSession = await db.session.findUniqueOrThrow({ where: { id: casSession.id } });
            expect(storedPendingSession.active).toBe(true);
            expect(storedPendingSession.publisherGenerationLastActiveAt?.getTime()).toBe(activeAt.getTime());
            expect(storedPendingSession.pendingCount).toBe(1);
            expect(storedPendingSession.pendingVersion).toBe(1);
            expect(await db.sessionPendingMessage.findMany({ where: { sessionId: casSession.id } })).toMatchObject([
                { localId: queuedLocalId, status: "queued" },
            ]);

            // 4. In-flight production createSessionMessage commits after route access check before inTx:
            // stop rejects with 409 and preserves both the active session and the committed transcript message.
            const transcriptSession = await db.session.create({
                data: {
                    tag: `tag-${randomUUID()}`,
                    accountId: account.id,
                    encryptionMode: "plain",
                    metadata: "{}",
                    active: true,
                    lastActiveAt: activeAt,
                    publisherGeneration: 1n,
                    publisherGenerationLastActiveAt: activeAt,
                    seq: 1,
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
                    url: `/v2/sessions/${transcriptSession.id}/conditional-stop`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 1 },
                }),
            );
            expect(inflightTranscriptConflict.statusCode).toBe(409);
            expect(inflightTranscriptConflict.json()).toEqual({
                error: "session-stop-precondition-failed",
                reason: "seq_changed",
                seq: 2,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
                publisherGeneration: 1,
            });
            const storedTranscriptSession = await db.session.findUniqueOrThrow({ where: { id: transcriptSession.id } });
            expect(storedTranscriptSession.active).toBe(true);
            expect(storedTranscriptSession.seq).toBe(2);
            expect(storedTranscriptSession.publisherGenerationLastActiveAt?.getTime()).toBe(activeAt.getTime());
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
