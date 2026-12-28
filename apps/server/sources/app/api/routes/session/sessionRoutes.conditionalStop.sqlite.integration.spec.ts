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
});
