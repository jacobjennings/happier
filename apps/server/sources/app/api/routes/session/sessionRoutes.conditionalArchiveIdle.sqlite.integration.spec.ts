import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";

import { auth } from "@/app/auth/auth";
import { enableContentTypeParsers } from "@/app/api/api";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
import { activityCache } from "@/app/presence/sessionCache";
import { enqueuePendingMessage } from "@/app/session/pending/pendingMessageService";
import { createSessionMessage } from "@/app/session/sessionWriteService";
import { db } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";

import { createAppCloseTracker } from "../../testkit/appLifecycle";
import { sessionRoutes } from "./sessionRoutes";

const { trackApp, closeTrackedApps } = createAppCloseTracker();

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
});
