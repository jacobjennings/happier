import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";

import { auth } from "@/app/auth/auth";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
import { eventRouter } from "@/app/events/eventRouter";
import { createSessionPublisherPresence } from "@/app/presence/sessionPublisherPresence";
import { activityCache } from "@/app/presence/sessionCache";
import { enqueuePendingMessage } from "@/app/session/pending/pendingMessageService";
import { createSessionMessage } from "@/app/session/sessionWriteService";
import { db } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";

import { createAppCloseTracker } from "../../testkit/appLifecycle";
import { withConditionalSessionChildReads, withLateConditionalSessionChild } from "./conditionalSessionSqliteTestkit";
import { sessionRoutes } from "./sessionRoutes";

const { trackApp, closeTrackedApps } = createAppCloseTracker();

function createTestApp() {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>();
    enableAuthentication(typed);
    sessionRoutes(typed);
    return trackApp(typed);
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

        const oldRequest = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-idle`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 2 },
        });
        expect(oldRequest.statusCode).toBe(404);
        const unfencedRequest = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 2 },
        });
        expect(unfencedRequest.statusCode).toBe(400);
        expect((await db.session.findUniqueOrThrow({ where: { id: session.id } })).archivedAt).toBeNull();

        const first = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 2, expectedPublisherGeneration: 0 },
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
            publisherGeneration: 0,
            wasActive: false,
            alreadyArchived: false,
        });

        // Simulate receipt loss: retrying the exact same command returns alreadyArchived: true with identical archivedAt.
        const retry = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 2, expectedPublisherGeneration: 0 },
        });
        expect(retry.statusCode).toBe(200);
        expect(retry.json()).toEqual({
            success: true,
            conditional: true,
            idle: true,
            archivedAt: firstBody.archivedAt,
            expectedSeq: 1,
            pendingVersion: 2,
            publisherGeneration: 0,
            wasActive: false,
            alreadyArchived: true,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.active).toBe(false);
        expect(stored.archivedAt?.getTime()).toBe(firstBody.archivedAt);
    });

    it("preserves an inactive predecessor when a replacement publisher opens and closes at the same sequence and queue version", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const machine = await db.machine.create({
            data: { id: randomUUID(), accountId: account.id, metadata: "{}" },
        });
        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: false,
                seq: 4,
                pendingVersion: 7,
                publisherGeneration: 1n,
            },
        });
        await db.accessKey.create({
            data: { accountId: account.id, machineId: machine.id, sessionId: session.id, data: "encrypted" },
        });

        const presence = createSessionPublisherPresence();
        const socket = {};
        const registration = await presence.registerPublisher({
            socket,
            binding: { accountId: account.id, machineId: machine.id, sessionId: session.id },
            completeActivitySnapshot: { state: "idle", activeCount: 0 },
        });
        expect(registration).toMatchObject({ status: "registered", publisherGeneration: 2n });
        expect(await presence.closePublisher({ socket })).toMatchObject({ status: "closed" });

        const response = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
            headers,
            payload: { expectedSeq: 4, expectedPendingVersion: 7, expectedPublisherGeneration: 1 },
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({
            reason: "publisher_generation_changed",
            seq: 4,
            pendingVersion: 7,
        });
        expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toMatchObject({
            active: false,
            archivedAt: null,
            seq: 4,
            pendingVersion: 7,
            publisherGeneration: 2n,
        });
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
            url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 0 },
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
            url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 3, expectedPublisherGeneration: 0 },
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
            url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 0 },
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
            url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 0 },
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

        expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toMatchObject({
            seq: 2,
            archivedAt: null,
        });
        expect(await db.sessionMessage.findMany({
            where: { sessionId: session.id },
            orderBy: { seq: "asc" },
            select: { seq: true },
        })).toEqual([{ seq: 1 }, { seq: 2 }]);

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
                runtimeActivityState: "idle",
                runtimeActivityActiveCount: 0,
                runtimeActivityObservedAt: BigInt(observedAt.getTime()),
                runtimeActivityRevision: 7n,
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
        const where = { sessionId: session.id };
        const beforeTranscript = await db.sessionMessage.findMany({ where, orderBy: { seq: "asc" } });
        const beforeQueue = await db.sessionPendingMessage.findMany({ where });
        const emitUpdateSpy = vi.spyOn(eventRouter, "emitUpdate");
        const request = () => app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 0 },
        });

        try {
            for (const conflict of [
                { child: "transcript", reason: "seq_changed", seq: 2, pendingCount: 0 },
                { child: "queued", reason: "pending_input_changed", seq: 1, pendingCount: 1 },
            ] as const) {
                const response = await withLateConditionalSessionChild(session.id, "archivedAt", conflict.child, request);
                expect(response.statusCode).toBe(409);
                expect(response.json()).toEqual({
                    error: "session-archive-precondition-failed",
                    reason: conflict.reason,
                    seq: conflict.seq,
                    pendingCount: conflict.pendingCount,
                    pendingBlockedCount: 0,
                    pendingVersion: 0,
                });
                expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toEqual(beforeSession);
                expect(await db.sessionMessage.findMany({ where, orderBy: { seq: "asc" } })).toEqual(beforeTranscript);
                expect(await db.sessionPendingMessage.findMany({ where })).toEqual(beforeQueue);
                expect(await db.account.findUniqueOrThrow({ where: { id: account.id }, select: { seq: true } })).toEqual(beforeAccount);
                expect(await db.accountChange.findMany({
                    where: { accountId: account.id },
                    orderBy: [{ cursor: "asc" }, { kind: "asc" }, { entityId: "asc" }],
                })).toEqual(beforeChanges);
                expect(emitUpdateSpy).not.toHaveBeenCalled();
            }

            // The same request commits once the simulated write is removed.
            const committedResponse = await request();
            expect(committedResponse.statusCode).toBe(200);
            expect(committedResponse.json()).toEqual({
                success: true,
                conditional: true,
                idle: true,
                archivedAt: expect.any(Number),
                expectedSeq: 1,
                pendingVersion: 0,
                publisherGeneration: 0,
                wasActive: false,
                alreadyArchived: false,
            });
            const storedAfterCommit = await db.session.findUniqueOrThrow({ where: { id: session.id } });
            expect(storedAfterCommit.archivedAt).not.toBeNull();
            expect(storedAfterCommit.runtimeActivityState).toBe("unknown");
            expect(storedAfterCommit.runtimeActivityRevision).toBe(8n);
            expect(emitUpdateSpy).toHaveBeenCalledTimes(1);
        } finally {
            emitUpdateSpy.mockRestore();
        }
    });

    it.each([
        { child: "queued", reason: "active", seq: 1, readsPresence: true },
        { child: "transcript", reason: "seq_changed", seq: 2, readsPresence: false },
    ] as const)("waits for both child reads before checking presence and returns $reason when a late $child row arrives", async ({
        child, reason, seq, readsPresence,
    }) => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: false,
                seq: 1,
                runtimeActivityState: "idle",
                runtimeActivityRevision: 7n,
            },
        });

        const events: string[] = [];
        const readPresence = activityCache.isSessionObservedActive.bind(activityCache);
        const presenceSpy = vi.spyOn(activityCache, "isSessionObservedActive").mockImplementation((sessionId, now) => {
            const active = readPresence(sessionId, now);
            if (sessionId === session.id) events.push(`presence:${active}`);
            return active;
        });

        try {
            const response = await withLateConditionalSessionChild(session.id, "archivedAt", child, () =>
                withConditionalSessionChildReads({
                    message: (readNumber) => {
                        if (readNumber === 2) events.push("transcript read");
                    },
                    pending: (readNumber) => {
                        if (readNumber !== 2) return;
                        // Inject an observed heartbeat without changing the Session row in SQLite.
                        activityCache["sessionCache"].set(`${session.id}:${account.id}`, {
                            active: true,
                            sessionId: session.id,
                            validUntil: Number.POSITIVE_INFINITY,
                        });
                        events.push("pending read");
                    },
                }, () => app.inject({
                    method: "POST",
                    url: `/v2/sessions/${session.id}/conditional-archive-stopped`,
                    headers: { authorization: `Bearer ${token}` },
                    payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 0 },
                })),
            );

            expect(response.statusCode).toBe(409);
            expect(response.json()).toEqual({
                error: "session-archive-precondition-failed",
                reason,
                seq,
                pendingCount: 0,
                pendingBlockedCount: 0,
                pendingVersion: 0,
            });
            expect(readPresence(session.id)).toBe(true);
            expect(events[0]).toBe("presence:false");
            expect(events.slice(1, 3).sort()).toEqual(["pending read", "transcript read"]);
            expect(events.slice(3)).toEqual(readsPresence ? ["presence:true"] : []);
            expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toEqual(session);
            expect(await db.sessionMessage.count({ where: { sessionId: session.id } })).toBe(0);
            expect(await db.sessionPendingMessage.count({ where: { sessionId: session.id } })).toBe(0);
        } finally {
            presenceSpy.mockRestore();
            activityCache.markSessionInactive(session.id, account.id, Date.now());
        }
    });

    it("rolls back idle archive when child or session state changes between initial reads and the guarded write", async () => {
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
            const casPendingConflict = await withConditionalSessionChildReads(
                {
                    pending: async (readNumber, tx) => {
                        if (readNumber !== 1) return;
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
                    },
                },
                () => app.inject({
                    method: "POST",
                    url: `/v2/sessions/${casSession.id}/conditional-archive-stopped`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 0 },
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
            expect(await db.sessionPendingMessage.count({ where: { sessionId: casSession.id } })).toBe(0);

            // Advance the generation after the precondition read. The archive CAS
            // must reject this even if the session is still inactive.
            const generationConflict = await withConditionalSessionChildReads(
                {
                    pending: async (readNumber, tx) => {
                        if (readNumber !== 1) return;
                        await tx.session.update({
                            where: { id: casSession.id },
                            data: { publisherGeneration: 1n },
                        });
                    },
                },
                () => app.inject({
                    method: "POST",
                    url: `/v2/sessions/${casSession.id}/conditional-archive-stopped`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 0 },
                }),
            );
            expect(generationConflict.statusCode).toBe(409);
            expect(generationConflict.json()).toMatchObject({
                reason: "publisher_generation_changed",
                seq: 1,
                pendingVersion: 0,
            });
            expect(await db.session.findUniqueOrThrow({ where: { id: casSession.id } })).toEqual(beforeCasSession);

            // 2. Mid-transaction child-only transcript insert between initial reads and guarded updateMany:
            // updateMany succeeds (count=1), then post-write verification rolls back both projection and archivedAt.
            const childOnlyConflict = await withConditionalSessionChildReads(
                {
                    pending: async (readNumber, tx) => {
                        if (readNumber !== 1) return;
                        await tx.sessionMessage.create({
                            data: {
                                sessionId: casSession.id,
                                seq: 2,
                                content: { t: "plain", v: { role: "agent", content: { type: "text", text: "midtx child transcript" } } },
                            },
                        });
                    },
                },
                () => app.inject({
                    method: "POST",
                    url: `/v2/sessions/${casSession.id}/conditional-archive-stopped`,
                    headers,
                    payload: { expectedSeq: 1, expectedPendingVersion: 0, expectedPublisherGeneration: 0 },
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

            expect(await db.sessionMessage.count({ where: { sessionId: casSession.id } })).toBe(0);
            expect(await db.sessionPendingMessage.count({ where: { sessionId: casSession.id } })).toBe(0);
            expect(emitUpdateSpy).not.toHaveBeenCalled();
        } finally {
            emitUpdateSpy.mockRestore();
        }
    });
});
