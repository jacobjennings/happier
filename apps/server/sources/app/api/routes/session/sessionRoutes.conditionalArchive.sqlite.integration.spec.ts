import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";

import { auth } from "@/app/auth/auth";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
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

describe("sessionRoutes conditional archive fence (SQLite integration)", () => {
    let harness: LightSqliteHarness;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-session-conditional-archive-sqlite-",
            initAuth: true,
            initEncrypt: true,
        });
    }, 120_000);

    afterEach(async () => {
        await closeTrackedApps();
        harness.resetEnv();
        await db.sessionMessage.deleteMany();
        await db.machine.deleteMany();
        await db.session.deleteMany();
        await db.account.deleteMany();
    });

    afterAll(async () => {
        await harness.close();
    });

    it("rejects conditional archive with 409 and preserves an active session when a new message lands first", async () => {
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
            content: { t: "plain", v: { role: "agent", content: { type: "text", text: "late reply" } } },
        });
        expect(replyWrite.ok).toBe(true);

        const response = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive`,
            headers,
            payload: { expectedSeq: 1, allowActive: true },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
            error: "session-archive-precondition-failed",
            seq: 2,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.active).toBe(true);
        expect(stored.archivedAt).toBeNull();
        expect(stored.seq).toBe(2);
    });

    it("atomically retires an active silent session, fences late publisher writes, and stays idempotent on retry", async () => {
        const app = createTestApp();
        const account = await db.account.create({ data: { publicKey: `pk-${randomUUID()}` } });
        const token = await auth.createToken(account.id);
        const headers = { authorization: `Bearer ${token}` };
        const committedFence = new Date();

        const machine = await db.machine.create({
            data: {
                id: `m-${randomUUID()}`,
                accountId: account.id,
                metadata: "{}",
                active: true,
            },
        });
        const session = await db.session.create({
            data: {
                tag: `tag-${randomUUID()}`,
                accountId: account.id,
                encryptionMode: "plain",
                metadata: JSON.stringify({ machineId: machine.id }),
                active: true,
                lastActiveAt: committedFence,
                publisherGeneration: BigInt(1),
                publisherGenerationLastActiveAt: committedFence,
                seq: 0,
            },
        });

        const promptWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "user", content: { type: "text", text: "prompt" } } },
        });
        expect(promptWrite.ok).toBe(true);

        const archiveResponse = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive`,
            headers,
            payload: { expectedSeq: 1, allowActive: true },
        });
        expect(archiveResponse.statusCode).toBe(200);
        const archivedBody = archiveResponse.json();
        expect(archivedBody).toEqual({
            success: true,
            conditional: true,
            archivedAt: expect.any(Number),
            wasActive: true,
            alreadyArchived: false,
        });

        const stored = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(stored.active).toBe(false);
        expect(stored.archivedAt).not.toBeNull();
        expect(stored.publisherGeneration).toBe(BigInt(2));
        expect(stored.publisherGenerationLastActiveAt).toBeNull();
        expect(stored.seq).toBe(1);

        const fencedWrite = await createSessionMessage({
            actorUserId: account.id,
            sessionId: session.id,
            content: { t: "plain", v: { role: "agent", content: { type: "text", text: "post-fence event" } } },
            trustedPublisherFence: {
                accountId: account.id,
                machineId: machine.id,
                sessionId: session.id,
                committedFence,
            },
        });
        expect(fencedWrite).toEqual({ ok: false, error: "forbidden" });

        const retryResponse = await app.inject({
            method: "POST",
            url: `/v2/sessions/${session.id}/conditional-archive`,
            headers,
            payload: { expectedSeq: 1, allowActive: true },
        });
        expect(retryResponse.statusCode).toBe(200);
        expect(retryResponse.json()).toEqual({
            success: true,
            conditional: true,
            archivedAt: archivedBody.archivedAt,
            wasActive: false,
            alreadyArchived: true,
        });
    });
});
