import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";

import { auth } from "@/app/auth/auth";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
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
    enableAuthentication(typed);
    sessionRoutes(typed);
    return trackApp(typed);
}

describe("sessionRoutes conditional stop fence (SQLite integration)", () => {
    let harness: LightSqliteHarness;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-session-conditional-stop-sqlite-",
            initAuth: true,
            initEncrypt: true,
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
            requestedAction: "queue",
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
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.active).toBe(true);
        expect(stored.archivedAt).toBeNull();
        expect(stored.pendingCount).toBe(1);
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
                machineId: machine.id,
                encryptionMode: "plain",
                metadata: "{}",
                active: true,
                lastActiveAt: activeAt,
                publisherGeneration: 1n,
                publisherGenerationLastActiveAt: activeAt,
                seq: 0,
            },
        });

        const promptWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "prompt" } } },
        });
        expect(promptWrite.ok).toBe(true);

        const firstStop = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-stop`,
            headers,
            payload: { expectedSeq: 1, expectedPendingVersion: 0 },
        });
        expect(firstStop.statusCode).toBe(200);
        expect(firstStop.json()).toEqual({
            success: true,
            conditional: true,
            seq: 1,
            pendingVersion: 0,
            wasActive: true,
            alreadyInactive: false,
        });

        const storedAfterStop = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(storedAfterStop.active).toBe(false);
        expect(storedAfterStop.archivedAt).toBeNull();
        expect(storedAfterStop.publisherGeneration).toBe(2n);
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
            payload: { expectedSeq: 1, expectedPendingVersion: 0 },
        });
        expect(retryStop.statusCode).toBe(200);
        expect(retryStop.json()).toEqual({
            success: true,
            conditional: true,
            seq: 1,
            pendingVersion: 0,
            wasActive: false,
            alreadyInactive: true,
        });
    });
});
