import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";

import { enableContentTypeParsers } from "@/app/api/api";
import { featuresRoutes } from "@/app/api/routes/features/featuresRoutes";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
import { auth } from "@/app/auth/auth";
import { db } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";

import { sessionPendingRoutes } from "./pendingRoutes";
import { registerSessionArchiveRoutes } from "./registerSessionArchiveRoutes";
import { registerSessionDeleteRoute } from "./registerSessionDeleteRoute";
import { registerSessionListingRoutes } from "./registerSessionListingRoutes";
import { registerSessionMessageRoutes } from "./registerSessionMessageRoutes";
import { registerSessionPatchRoute } from "./registerSessionPatchRoute";

type V2SessionSnapshot = {
    id: string;
    active: boolean;
    archivedAt: number | null;
    activeAt: number;
    updatedAt: number;
    seq: number;
    metadataVersion: number;
    agentStateVersion: number;
    pendingVersion: number;
    pendingCount: number;
    pendingBlockedCount: number;
    pendingOwnerCount: number;
};

function buildConditionalDeleteQuery(snapshot: V2SessionSnapshot, messageUpdatedAt: number): string {
    const params = new URLSearchParams({
        expectedArchivedAt: String(snapshot.archivedAt),
        expectedActiveAt: String(snapshot.activeAt),
        expectedUpdatedAt: String(snapshot.updatedAt),
        expectedSeq: String(snapshot.seq),
        expectedMetadataVersion: String(snapshot.metadataVersion),
        expectedAgentStateVersion: String(snapshot.agentStateVersion),
        expectedPendingVersion: String(snapshot.pendingVersion),
        expectedMessageUpdatedAt: String(messageUpdatedAt),
    });
    return params.toString();
}

describe("conditional session deletion over authenticated HTTP and SQLite", () => {
    let harness: LightSqliteHarness;
    let origin: string;
    const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-conditional-delete-",
            initAuth: true,
        });
        enableContentTypeParsers(app);
        app.setValidatorCompiler(validatorCompiler);
        app.setSerializerCompiler(serializerCompiler);
        enableAuthentication(app);
        featuresRoutes(app as any);
        registerSessionListingRoutes(app);
        registerSessionArchiveRoutes(app);
        registerSessionMessageRoutes(app);
        registerSessionPatchRoute(app);
        sessionPendingRoutes(app);
        registerSessionDeleteRoute(app);
        origin = await app.listen({ host: "127.0.0.1", port: 0 });
    }, 180_000);

    afterAll(async () => {
        await app.close();
        await harness?.close();
    });

    async function createArchivedSessionFixture() {
        const account = await db.account.create({ data: { publicKey: randomUUID() } });
        const token = await auth.createToken(account.id);
        const archivedAt = new Date(Date.now() - 10 * 86_400_000);
        const session = await db.session.create({
            data: {
                accountId: account.id,
                tag: randomUUID(),
                metadata: JSON.stringify({ host: "host", tag: "harness:proj:task" }),
                metadataVersion: 1,
                agentStateVersion: 0,
                seq: 1,
                active: false,
                archivedAt,
                lastActiveAt: archivedAt,
            },
        });
        const message = await db.sessionMessage.create({
            data: {
                id: randomUUID(),
                sessionId: session.id,
                seq: 1,
                content: { t: "encrypted", c: "initial-ciphertext" },
            },
        });
        const detail = await fetch(`${origin}/v2/sessions/${session.id}`, {
            headers: { authorization: `Bearer ${token}` },
        });
        expect(detail.status).toBe(200);
        const body = (await detail.json()) as { session: V2SessionSnapshot };
        return {
            token,
            sessionId: session.id,
            deleteQuery: buildConditionalDeleteQuery(body.session, message.updatedAt.getTime()),
        };
    }

    it("advertises conditional session deletion capability on /v1/features", async () => {
        const response = await fetch(`${origin}/v1/features`);
        expect(response.status).toBe(200);
        const payload = (await response.json()) as {
            capabilities?: { session?: { conditionalDelete?: { protocolVersion?: number } } };
        };
        expect(payload.capabilities?.session?.conditionalDelete).toEqual({ protocolVersion: 1 });
    });

    it("deletes an unchanged archived inactive session with no pending state atomically", async () => {
        const { token, sessionId, deleteQuery } = await createArchivedSessionFixture();

        const response = await fetch(
            `${origin}/v1/sessions/${sessionId}/conditional-delete?${deleteQuery}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ success: true, conditional: true });

        const surviving = await db.session.findUnique({ where: { id: sessionId } });
        expect(surviving).toBeNull();
        const messages = await db.sessionMessage.findMany({ where: { sessionId } });
        expect(messages).toHaveLength(0);
    });

    it("keeps unconditional interactive DELETE compatible for active or archived sessions", async () => {
        const account = await db.account.create({ data: { publicKey: randomUUID() } });
        const token = await auth.createToken(account.id);
        const session = await db.session.create({
            data: {
                accountId: account.id,
                tag: randomUUID(),
                metadata: "{}",
                active: true,
                archivedAt: null,
            },
        });

        const response = await fetch(`${origin}/v1/sessions/${session.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ success: true });
        expect(await db.session.findUnique({ where: { id: session.id } })).toBeNull();

        const missing = await fetch(`${origin}/v1/sessions/${session.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${token}` },
        });
        expect(missing.status).toBe(404);
        expect(await missing.json()).toEqual({ error: "Session not found or not owned by user" });
    });

    it("rejects conditional deletion with 409 when a follow-up message races deletion", async () => {
        const { token, sessionId, deleteQuery } = await createArchivedSessionFixture();

        const followup = await fetch(`${origin}/v2/sessions/${sessionId}/messages`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                ciphertext: "followup-ciphertext",
                localId: `followup-${randomUUID()}`,
            }),
        });
        expect(followup.status).toBe(200);

        const deleted = await fetch(
            `${origin}/v1/sessions/${sessionId}/conditional-delete?${deleteQuery}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(deleted.status).toBe(409);
        expect(await deleted.json()).toEqual({
            error: "Session delete precondition failed",
            code: "session-delete-precondition-failed",
        });

        const surviving = await db.session.findUnique({ where: { id: sessionId } });
        expect(surviving).not.toBeNull();
        expect(surviving?.seq).toBe(2);
        const messages = await db.sessionMessage.findMany({ where: { sessionId }, orderBy: { seq: "asc" } });
        expect(messages.map((row) => row.seq)).toEqual([1, 2]);
    });

    it("rejects conditional deletion with 409 when unarchive races deletion", async () => {
        const { token, sessionId, deleteQuery } = await createArchivedSessionFixture();

        const unarchive = await fetch(`${origin}/v2/sessions/${sessionId}/unarchive`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
        });
        expect(unarchive.status).toBe(200);

        const deleted = await fetch(
            `${origin}/v1/sessions/${sessionId}/conditional-delete?${deleteQuery}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(deleted.status).toBe(409);
        expect(await deleted.json()).toEqual({
            error: "Session delete precondition failed",
            code: "session-delete-precondition-failed",
        });

        const surviving = await db.session.findUnique({ where: { id: sessionId } });
        expect(surviving).not.toBeNull();
        expect(surviving?.archivedAt).toBeNull();
    });

    it("rejects conditional deletion with 409 when a pending enqueue races deletion", async () => {
        const { token, sessionId, deleteQuery } = await createArchivedSessionFixture();

        const enqueue = await fetch(`${origin}/v2/sessions/${sessionId}/pending`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                ciphertext: "pending-ciphertext",
                localId: `pending-${randomUUID()}`,
            }),
        });
        expect(enqueue.status).toBe(200);

        const deleted = await fetch(
            `${origin}/v1/sessions/${sessionId}/conditional-delete?${deleteQuery}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(deleted.status).toBe(409);
        expect(await deleted.json()).toEqual({
            error: "Session delete precondition failed",
            code: "session-delete-precondition-failed",
        });

        const surviving = await db.session.findUnique({ where: { id: sessionId } });
        expect(surviving).not.toBeNull();
        expect(surviving?.pendingCount).toBe(1);
        const pendingRows = await db.sessionPendingMessage.findMany({ where: { sessionId } });
        expect(pendingRows).toHaveLength(1);
    });

    it("rejects conditional deletion with 409 when metadata version or activity state changes", async () => {
        const { token, sessionId, deleteQuery } = await createArchivedSessionFixture();

        const patched = await fetch(`${origin}/v2/sessions/${sessionId}`, {
            method: "PATCH",
            headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                metadata: { ciphertext: "updated-metadata", expectedVersion: 1 },
            }),
        });
        expect(patched.status).toBe(200);

        const deletedAfterPatch = await fetch(
            `${origin}/v1/sessions/${sessionId}/conditional-delete?${deleteQuery}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(deletedAfterPatch.status).toBe(409);
        expect(await db.session.findUnique({ where: { id: sessionId } })).not.toBeNull();

        const second = await createArchivedSessionFixture();
        await db.session.update({
            where: { id: second.sessionId },
            data: { active: true, lastActiveAt: new Date() },
        });
        const deletedAfterActive = await fetch(
            `${origin}/v1/sessions/${second.sessionId}/conditional-delete?${second.deleteQuery}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${second.token}` },
            },
        );
        expect(deletedAfterActive.status).toBe(409);
        expect(await db.session.findUnique({ where: { id: second.sessionId } })).not.toBeNull();
    });

    it("keeps an in-place transcript update even when the session snapshot is unchanged", async () => {
        const { token, sessionId, deleteQuery } = await createArchivedSessionFixture();
        const [message] = await db.sessionMessage.findMany({ where: { sessionId } });
        await db.sessionMessage.update({
            where: { id: message.id },
            data: {
                content: { t: "encrypted", c: "updated-ciphertext" },
                updatedAt: new Date(message.updatedAt.getTime() + 1),
                rowRevision: { increment: 1 },
            },
        });

        const response = await fetch(`${origin}/v1/sessions/${sessionId}/conditional-delete?${deleteQuery}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(409);
        expect(await db.session.findUnique({ where: { id: sessionId } })).not.toBeNull();
        expect(await db.sessionMessage.findUnique({ where: { id: message.id } })).toMatchObject({
            content: { t: "encrypted", c: "updated-ciphertext" },
        });
    });

    it("fails closed with 400 on incomplete conditional parameters and 404 for non-owners", async () => {
        const { token, sessionId, deleteQuery } = await createArchivedSessionFixture();
        const otherAccount = await db.account.create({ data: { publicKey: randomUUID() } });
        const otherToken = await auth.createToken(otherAccount.id);

        const partial = await fetch(
            `${origin}/v1/sessions/${sessionId}/conditional-delete?expectedSeq=1`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(partial.status).toBe(400);

        const nonOwner = await fetch(
            `${origin}/v1/sessions/${sessionId}/conditional-delete?${deleteQuery}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${otherToken}` },
            },
        );
        expect(nonOwner.status).toBe(404);
        expect(await db.session.findUnique({ where: { id: sessionId } })).not.toBeNull();
    });
});
