import { randomUUID } from "node:crypto";

import { canonicalSessionDraftAddressV1, SESSION_DRAFT_SOCKET_EVENT } from "@happier-dev/protocol";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";

import {
    mutateSessionDraft,
    readSessionDraft,
    SESSION_DRAFT_ACCOUNT_CHANGE_ENTITY_PREFIX,
    sessionDraftPhysicalKey,
} from "@/app/account/sessionDrafts/sessionDraftService";
import { enableContentTypeParsers } from "@/app/api/api";
import { featuresRoutes } from "@/app/api/routes/features/featuresRoutes";
import { enableAuthentication } from "@/app/api/utils/enableAuthentication";
import { auth } from "@/app/auth/auth";
import { markAccountChanged } from "@/app/changes/markAccountChanged";
import { eventRouter } from "@/app/events/eventRouter";
import { db } from "@/storage/db";
import { inTx } from "@/storage/inTx";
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

type ConditionalDeleteSnapshotPayload = {
    sessionId: string;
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
    hasPendingActivationRequest: boolean;
    hasQueuedPendingMessages: boolean;
    messageCount: number;
    messageMaxSeq: number;
    messageUpdatedAt: number;
    transcriptSnapshot: string;
};

function buildConditionalDeleteQuery(
    snapshot: V2SessionSnapshot,
    messageUpdatedAt: number,
    transcriptSnapshot?: string,
): string {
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
    if (transcriptSnapshot !== undefined) {
        params.set("expectedTranscriptSnapshot", transcriptSnapshot);
    }
    return params.toString();
}

function buildQueryFromSnapshot(snapshot: ConditionalDeleteSnapshotPayload): string {
    const params = new URLSearchParams({
        expectedArchivedAt: String(snapshot.archivedAt),
        expectedActiveAt: String(snapshot.activeAt),
        expectedUpdatedAt: String(snapshot.updatedAt),
        expectedSeq: String(snapshot.seq),
        expectedMetadataVersion: String(snapshot.metadataVersion),
        expectedAgentStateVersion: String(snapshot.agentStateVersion),
        expectedPendingVersion: String(snapshot.pendingVersion),
        expectedMessageUpdatedAt: String(snapshot.messageUpdatedAt),
        expectedTranscriptSnapshot: snapshot.transcriptSnapshot,
    });
    return params.toString();
}

function escapeSqlLiteral(value: string): string {
    return value.replace(/'/g, "''");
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

    async function fetchOwnerSnapshot(token: string, sessionId: string): Promise<ConditionalDeleteSnapshotPayload> {
        const response = await fetch(`${origin}/v1/sessions/${sessionId}/conditional-delete/snapshot`, {
            headers: { authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as { snapshot: ConditionalDeleteSnapshotPayload };
        return body.snapshot;
    }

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
        const ownerSnapshot = await fetchOwnerSnapshot(token, session.id);
        return {
            token,
            sessionId: session.id,
            deleteQuery: buildConditionalDeleteQuery(body.session, message.updatedAt.getTime()),
            snapshotDeleteQuery: buildQueryFromSnapshot(ownerSnapshot),
            ownerSnapshot,
        };
    }

    it("advertises conditional session deletion and transcript snapshot capabilities on /v1/features", async () => {
        const response = await fetch(`${origin}/v1/features`);
        expect(response.status).toBe(200);
        const payload = (await response.json()) as {
            capabilities?: {
                session?: {
                    conditionalDelete?: { protocolVersion?: number };
                    conditionalDeleteTranscriptSnapshot?: { protocolVersion?: number };
                };
            };
        };
        expect(payload.capabilities?.session?.conditionalDelete).toEqual({ protocolVersion: 1 });
        expect(payload.capabilities?.session?.conditionalDeleteTranscriptSnapshot).toEqual({ protocolVersion: 1 });
    });

    it("deletes an unchanged archived inactive session with no pending state atomically (v1 Harness contract)", async () => {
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

    it("preserves the session on stale snapshot after a same-millisecond in-place edit and succeeds with a fresh snapshot", async () => {
        const { token, sessionId, ownerSnapshot, snapshotDeleteQuery } = await createArchivedSessionFixture();
        const [message] = await db.sessionMessage.findMany({ where: { sessionId } });
        const exactSameUpdatedAt = message.updatedAt;

        // Simulate an in-place sessionWriteService update that increments rowRevision
        // within the exact same stored millisecond while Session.seq/updatedAt stay unchanged.
        await db.sessionMessage.update({
            where: { id: message.id },
            data: {
                content: { t: "encrypted", c: "same-ms-updated-ciphertext" },
                updatedAt: exactSameUpdatedAt,
                rowRevision: { increment: 1 },
            },
        });

        const staleResponse = await fetch(
            `${origin}/v1/sessions/${sessionId}/conditional-delete?${snapshotDeleteQuery}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(staleResponse.status).toBe(409);
        expect(await staleResponse.json()).toEqual({
            error: "Session delete precondition failed",
            code: "session-delete-precondition-failed",
        });
        expect(await db.session.findUnique({ where: { id: sessionId } })).not.toBeNull();
        expect(await db.sessionMessage.findUnique({ where: { id: message.id } })).toMatchObject({
            content: { t: "encrypted", c: "same-ms-updated-ciphertext" },
            rowRevision: 1n,
        });

        const refreshedSnapshot = await fetchOwnerSnapshot(token, sessionId);
        expect(refreshedSnapshot.messageUpdatedAt).toBe(ownerSnapshot.messageUpdatedAt);
        expect(refreshedSnapshot.transcriptSnapshot).not.toBe(ownerSnapshot.transcriptSnapshot);

        const freshResponse = await fetch(
            `${origin}/v1/sessions/${sessionId}/conditional-delete?${buildQueryFromSnapshot(refreshedSnapshot)}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(freshResponse.status).toBe(200);
        expect(await freshResponse.json()).toEqual({ success: true, conditional: true });
        expect(await db.session.findUnique({ where: { id: sessionId } })).toBeNull();
        expect(await db.sessionMessage.findMany({ where: { sessionId } })).toHaveLength(0);
    });

    it("detects a same-millisecond in-place edit on an earlier row even when another row has a higher rowRevision", async () => {
        const account = await db.account.create({ data: { publicKey: randomUUID() } });
        const token = await auth.createToken(account.id);
        const sharedTime = new Date(Date.now() - 1_000);
        const session = await db.session.create({
            data: {
                accountId: account.id,
                tag: randomUUID(),
                metadata: "{}",
                metadataVersion: 1,
                agentStateVersion: 0,
                seq: 2,
                active: false,
                archivedAt: sharedTime,
                lastActiveAt: sharedTime,
            },
        });
        const firstMessage = await db.sessionMessage.create({
            data: {
                id: randomUUID(),
                sessionId: session.id,
                seq: 1,
                content: { t: "encrypted", c: "msg-1-v0" },
                updatedAt: sharedTime,
                rowRevision: 0n,
            },
        });
        await db.sessionMessage.create({
            data: {
                id: randomUUID(),
                sessionId: session.id,
                seq: 2,
                content: { t: "encrypted", c: "msg-2-v5" },
                updatedAt: sharedTime,
                rowRevision: 5n,
            },
        });

        const initialSnapshot = await fetchOwnerSnapshot(token, session.id);
        await db.sessionMessage.update({
            where: { id: firstMessage.id },
            data: {
                content: { t: "encrypted", c: "msg-1-v1" },
                updatedAt: sharedTime,
                rowRevision: { increment: 1 },
            },
        });

        const staleResponse = await fetch(
            `${origin}/v1/sessions/${session.id}/conditional-delete?${buildQueryFromSnapshot(initialSnapshot)}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(staleResponse.status).toBe(409);
        expect(await db.session.findUnique({ where: { id: session.id } })).not.toBeNull();
    });

    it("binds empty transcript snapshots to the session and fails closed on non-owner snapshot reads or malformed tokens", async () => {
        const account = await db.account.create({ data: { publicKey: randomUUID() } });
        const token = await auth.createToken(account.id);
        const otherAccount = await db.account.create({ data: { publicKey: randomUUID() } });
        const otherToken = await auth.createToken(otherAccount.id);
        const archivedAt = new Date(Date.now() - 1_000);

        const sessionA = await db.session.create({
            data: {
                accountId: account.id,
                tag: randomUUID(),
                metadata: "{}",
                seq: 0,
                active: false,
                archivedAt,
                lastActiveAt: archivedAt,
            },
        });
        const sessionB = await db.session.create({
            data: {
                accountId: account.id,
                tag: randomUUID(),
                metadata: "{}",
                seq: 0,
                active: false,
                archivedAt,
                lastActiveAt: archivedAt,
            },
        });

        const nonOwnerSnapshot = await fetch(`${origin}/v1/sessions/${sessionA.id}/conditional-delete/snapshot`, {
            headers: { authorization: `Bearer ${otherToken}` },
        });
        expect(nonOwnerSnapshot.status).toBe(404);
        expect(await nonOwnerSnapshot.json()).toEqual({ error: "Session not found or not owned by user" });

        const snapA = await fetchOwnerSnapshot(token, sessionA.id);
        const snapB = await fetchOwnerSnapshot(token, sessionB.id);
        expect(snapA.messageCount).toBe(0);
        expect(snapA.messageUpdatedAt).toBe(0);
        expect(snapA.transcriptSnapshot).not.toBe(snapB.transcriptSnapshot);

        const wrongSessionToken = await fetch(
            `${origin}/v1/sessions/${sessionA.id}/conditional-delete?${buildQueryFromSnapshot({
                ...snapA,
                transcriptSnapshot: snapB.transcriptSnapshot,
            })}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(wrongSessionToken.status).toBe(409);

        const malformedToken = await fetch(
            `${origin}/v1/sessions/${sessionA.id}/conditional-delete?${buildQueryFromSnapshot({
                ...snapA,
                transcriptSnapshot: "not-a-valid-snapshot",
            })}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(malformedToken.status).toBe(400);

        const matchingEmptyDelete = await fetch(
            `${origin}/v1/sessions/${sessionA.id}/conditional-delete?${buildQueryFromSnapshot(snapA)}`,
            {
                method: "DELETE",
                headers: { authorization: `Bearer ${token}` },
            },
        );
        expect(matchingEmptyDelete.status).toBe(200);
        expect(await db.session.findUnique({ where: { id: sessionA.id } })).toBeNull();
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

    it("rolls back session, related rows, drafts, and account changes without emitting notifications on a late abort after deletion work starts", async () => {
        const ownerAccount = await db.account.create({ data: { publicKey: randomUUID() } });
        const sharedAccount = await db.account.create({ data: { publicKey: randomUUID() } });
        const ownerToken = await auth.createToken(ownerAccount.id);
        const archivedAt = new Date(Date.now() - 10 * 86_400_000);

        const machine = await db.machine.create({
            data: {
                id: randomUUID(),
                accountId: ownerAccount.id,
                metadata: JSON.stringify({ host: "synthetic-machine" }),
                active: false,
            },
        });

        const session = await db.session.create({
            data: {
                accountId: ownerAccount.id,
                tag: randomUUID(),
                metadata: JSON.stringify({ host: "host", tag: "harness:happier:hap-brk" }),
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
                content: { t: "encrypted", c: "rollback-message-ciphertext" },
            },
        });

        await db.usageReport.create({
            data: {
                key: `synthetic-usage-${randomUUID()}`,
                accountId: ownerAccount.id,
                sessionId: session.id,
                data: { tokens: { total: 42 }, cost: { total: 0.01 } },
            },
        });

        await db.accessKey.create({
            data: {
                accountId: ownerAccount.id,
                machineId: machine.id,
                sessionId: session.id,
                data: "synthetic-access-key-ciphertext",
                dataVersion: 1,
            },
        });

        await db.sessionShare.create({
            data: {
                sessionId: session.id,
                sharedByUserId: ownerAccount.id,
                sharedWithUserId: sharedAccount.id,
                accessLevel: "view",
            },
        });

        const draftAddress = { kind: "session" as const, sessionId: session.id };
        const ownerDraftMutation = await mutateSessionDraft({
            accountId: ownerAccount.id,
            address: draftAddress,
            expectedRevision: "absent",
            content: { t: "encrypted", c: "owner-draft-ciphertext" },
        });
        expect(ownerDraftMutation).toMatchObject({ status: "updated", record: { revision: 0 } });

        const sharedDraftMutation = await mutateSessionDraft({
            accountId: sharedAccount.id,
            address: draftAddress,
            expectedRevision: "absent",
            content: { t: "encrypted", c: "shared-draft-ciphertext" },
        });
        expect(sharedDraftMutation).toMatchObject({ status: "updated", record: { revision: 0 } });

        // Seed a pre-existing session AccountChange row for the owner so rollback covers both
        // updating an existing AccountChange (owner) and creating a new AccountChange (shared recipient).
        await inTx((tx) => markAccountChanged(tx, {
            accountId: ownerAccount.id,
            kind: "session",
            entityId: session.id,
        }));

        const detail = await fetch(`${origin}/v2/sessions/${session.id}`, {
            headers: { authorization: `Bearer ${ownerToken}` },
        });
        expect(detail.status).toBe(200);
        const detailBody = (await detail.json()) as { session: V2SessionSnapshot };
        const deleteQuery = buildConditionalDeleteQuery(detailBody.session, message.updatedAt.getTime());

        const draftKey = sessionDraftPhysicalKey(draftAddress);
        expect(draftKey).toBeTruthy();
        const draftChangeEntityId = `${SESSION_DRAFT_ACCOUNT_CHANGE_ENTITY_PREFIX}${canonicalSessionDraftAddressV1(draftAddress)}`;

        const beforeSession = await db.session.findUniqueOrThrow({ where: { id: session.id } });
        const beforeMessages = await db.sessionMessage.findMany({ where: { sessionId: session.id }, orderBy: { seq: "asc" } });
        const beforeUsageReports = await db.usageReport.findMany({ where: { sessionId: session.id }, orderBy: { id: "asc" } });
        const beforeAccessKeys = await db.accessKey.findMany({ where: { sessionId: session.id }, orderBy: { id: "asc" } });
        const beforeShares = await db.sessionShare.findMany({ where: { sessionId: session.id }, orderBy: { id: "asc" } });
        const beforeOwnerDraftRow = await db.userKVStore.findUniqueOrThrow({
            where: { accountId_key: { accountId: ownerAccount.id, key: draftKey! } },
        });
        const beforeSharedDraftRow = await db.userKVStore.findUniqueOrThrow({
            where: { accountId_key: { accountId: sharedAccount.id, key: draftKey! } },
        });
        const beforeOwnerAccount = await db.account.findUniqueOrThrow({
            where: { id: ownerAccount.id },
            select: { seq: true },
        });
        const beforeSharedAccount = await db.account.findUniqueOrThrow({
            where: { id: sharedAccount.id },
            select: { seq: true },
        });
        const beforeOwnerChanges = await db.accountChange.findMany({
            where: { accountId: ownerAccount.id },
            orderBy: [{ cursor: "asc" }, { kind: "asc" }, { entityId: "asc" }],
        });
        const beforeSharedChanges = await db.accountChange.findMany({
            where: { accountId: sharedAccount.id },
            orderBy: [{ cursor: "asc" }, { kind: "asc" }, { entityId: "asc" }],
        });

        const triggerName = `hap_brk_late_abort_${randomUUID().replace(/-/g, "")}`;
        const emitUpdateSpy = vi.spyOn(eventRouter, "emitUpdate");
        const emitEphemeralSpy = vi.spyOn(eventRouter, "emitEphemeral");

        try {
            // Fire only after transactional account-change writes, draft tombstones, and child deletes
            // (SessionMessage, UsageReport, AccessKey) have executed inside the active SQLite transaction.
            // Mutating Session here forces deleteSessionTree's final guarded session.deleteMany to return
            // count === 0 and throw SessionDeleteConditionLostError, exercising real SQLite rollback.
            await db.$executeRawUnsafe(`
                CREATE TRIGGER "${triggerName}"
                AFTER DELETE ON "AccessKey"
                WHEN OLD."sessionId" = '${escapeSqlLiteral(session.id)}'
                  AND NOT EXISTS (SELECT 1 FROM "SessionMessage" WHERE "sessionId" = OLD."sessionId")
                  AND NOT EXISTS (SELECT 1 FROM "UsageReport" WHERE "sessionId" = OLD."sessionId")
                  AND NOT EXISTS (SELECT 1 FROM "AccessKey" WHERE "sessionId" = OLD."sessionId")
                  AND EXISTS (
                    SELECT 1 FROM "UserKVStore"
                    WHERE "accountId" = '${escapeSqlLiteral(ownerAccount.id)}'
                      AND "key" = '${escapeSqlLiteral(draftKey!)}'
                      AND "value" IS NULL
                      AND "version" = ${beforeOwnerDraftRow.version + 1}
                  )
                  AND EXISTS (
                    SELECT 1 FROM "UserKVStore"
                    WHERE "accountId" = '${escapeSqlLiteral(sharedAccount.id)}'
                      AND "key" = '${escapeSqlLiteral(draftKey!)}'
                      AND "value" IS NULL
                      AND "version" = ${beforeSharedDraftRow.version + 1}
                  )
                  AND EXISTS (
                    SELECT 1 FROM "Account"
                    WHERE "id" = '${escapeSqlLiteral(ownerAccount.id)}'
                      AND "seq" = ${beforeOwnerAccount.seq + 2}
                  )
                  AND EXISTS (
                    SELECT 1 FROM "Account"
                    WHERE "id" = '${escapeSqlLiteral(sharedAccount.id)}'
                      AND "seq" = ${beforeSharedAccount.seq + 2}
                  )
                  AND EXISTS (
                    SELECT 1 FROM "AccountChange"
                    WHERE "accountId" = '${escapeSqlLiteral(ownerAccount.id)}'
                      AND "kind" = 'session'
                      AND "entityId" = OLD."sessionId"
                      AND "cursor" > ${beforeOwnerAccount.seq}
                  )
                  AND EXISTS (
                    SELECT 1 FROM "AccountChange"
                    WHERE "accountId" = '${escapeSqlLiteral(sharedAccount.id)}'
                      AND "kind" = 'session'
                      AND "entityId" = OLD."sessionId"
                      AND "cursor" > ${beforeSharedAccount.seq}
                  )
                  AND EXISTS (
                    SELECT 1 FROM "AccountChange"
                    WHERE "accountId" = '${escapeSqlLiteral(ownerAccount.id)}'
                      AND "kind" = 'account'
                      AND "entityId" = '${escapeSqlLiteral(draftChangeEntityId)}'
                      AND "cursor" > ${beforeOwnerAccount.seq}
                  )
                  AND EXISTS (
                    SELECT 1 FROM "AccountChange"
                    WHERE "accountId" = '${escapeSqlLiteral(sharedAccount.id)}'
                      AND "kind" = 'account'
                      AND "entityId" = '${escapeSqlLiteral(draftChangeEntityId)}'
                      AND "cursor" > ${beforeSharedAccount.seq}
                  )
                BEGIN
                  UPDATE "Session"
                  SET "active" = 1, "seq" = "seq" + 1
                  WHERE "id" = OLD."sessionId";
                END;
            `);

            const abortedResponse = await fetch(
                `${origin}/v1/sessions/${session.id}/conditional-delete?${deleteQuery}`,
                {
                    method: "DELETE",
                    headers: { authorization: `Bearer ${ownerToken}` },
                },
            );
            expect(abortedResponse.status).toBe(409);
            expect(await abortedResponse.json()).toEqual({
                error: "Session delete precondition failed",
                code: "session-delete-precondition-failed",
            });

            expect(emitUpdateSpy).not.toHaveBeenCalled();
            expect(emitEphemeralSpy).not.toHaveBeenCalled();

            expect(await db.session.findUnique({ where: { id: session.id } })).toEqual(beforeSession);
            expect(await db.sessionMessage.findMany({ where: { sessionId: session.id }, orderBy: { seq: "asc" } })).toEqual(beforeMessages);
            expect(await db.usageReport.findMany({ where: { sessionId: session.id }, orderBy: { id: "asc" } })).toEqual(beforeUsageReports);
            expect(await db.accessKey.findMany({ where: { sessionId: session.id }, orderBy: { id: "asc" } })).toEqual(beforeAccessKeys);
            expect(await db.sessionShare.findMany({ where: { sessionId: session.id }, orderBy: { id: "asc" } })).toEqual(beforeShares);

            expect(await db.userKVStore.findUnique({
                where: { accountId_key: { accountId: ownerAccount.id, key: draftKey! } },
            })).toEqual(beforeOwnerDraftRow);
            expect(await db.userKVStore.findUnique({
                where: { accountId_key: { accountId: sharedAccount.id, key: draftKey! } },
            })).toEqual(beforeSharedDraftRow);
            expect(await readSessionDraft({ accountId: ownerAccount.id, address: draftAddress })).toMatchObject({
                status: "present",
                record: { revision: 0, content: { t: "encrypted", c: "owner-draft-ciphertext" } },
            });
            expect(await readSessionDraft({ accountId: sharedAccount.id, address: draftAddress })).toMatchObject({
                status: "present",
                record: { revision: 0, content: { t: "encrypted", c: "shared-draft-ciphertext" } },
            });

            expect(await db.account.findUniqueOrThrow({
                where: { id: ownerAccount.id },
                select: { seq: true },
            })).toEqual(beforeOwnerAccount);
            expect(await db.account.findUniqueOrThrow({
                where: { id: sharedAccount.id },
                select: { seq: true },
            })).toEqual(beforeSharedAccount);
            expect(await db.accountChange.findMany({
                where: { accountId: ownerAccount.id },
                orderBy: [{ cursor: "asc" }, { kind: "asc" }, { entityId: "asc" }],
            })).toEqual(beforeOwnerChanges);
            expect(await db.accountChange.findMany({
                where: { accountId: sharedAccount.id },
                orderBy: [{ cursor: "asc" }, { kind: "asc" }, { entityId: "asc" }],
            })).toEqual(beforeSharedChanges);

            // Positive control: removing only the late-abort trigger lets the exact same conditional
            // DELETE commit, proving the prior 409 was not a preflight mismatch and that notification
            // spies observe real post-commit emissions.
            await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}"`);

            const committedResponse = await fetch(
                `${origin}/v1/sessions/${session.id}/conditional-delete?${deleteQuery}`,
                {
                    method: "DELETE",
                    headers: { authorization: `Bearer ${ownerToken}` },
                },
            );
            expect(committedResponse.status).toBe(200);
            expect(await committedResponse.json()).toEqual({ success: true, conditional: true });

            expect(await db.session.findUnique({ where: { id: session.id } })).toBeNull();
            expect(await db.sessionMessage.findMany({ where: { sessionId: session.id } })).toHaveLength(0);
            expect(await db.usageReport.findMany({ where: { sessionId: session.id } })).toHaveLength(0);
            expect(await db.accessKey.findMany({ where: { sessionId: session.id } })).toHaveLength(0);
            expect(await db.sessionShare.findMany({ where: { sessionId: session.id } })).toHaveLength(0);
            expect(await db.userKVStore.findUnique({
                where: { accountId_key: { accountId: ownerAccount.id, key: draftKey! } },
            })).toMatchObject({ value: null, version: beforeOwnerDraftRow.version + 1 });
            expect(await db.userKVStore.findUnique({
                where: { accountId_key: { accountId: sharedAccount.id, key: draftKey! } },
            })).toMatchObject({ value: null, version: beforeSharedDraftRow.version + 1 });
            expect(await db.account.findUniqueOrThrow({
                where: { id: ownerAccount.id },
                select: { seq: true },
            })).toEqual({ seq: beforeOwnerAccount.seq + 2 });
            expect(await db.account.findUniqueOrThrow({
                where: { id: sharedAccount.id },
                select: { seq: true },
            })).toEqual({ seq: beforeSharedAccount.seq + 2 });

            expect(emitUpdateSpy).toHaveBeenCalledTimes(2);
            expect(emitUpdateSpy).toHaveBeenCalledWith(expect.objectContaining({
                userId: ownerAccount.id,
                payload: expect.objectContaining({
                    body: expect.objectContaining({ t: "delete-session", sid: session.id }),
                }),
            }));
            expect(emitUpdateSpy).toHaveBeenCalledWith(expect.objectContaining({
                userId: sharedAccount.id,
                payload: expect.objectContaining({
                    body: expect.objectContaining({ t: "delete-session", sid: session.id }),
                }),
            }));

            expect(emitEphemeralSpy).toHaveBeenCalledTimes(2);
            expect(emitEphemeralSpy).toHaveBeenCalledWith(expect.objectContaining({
                userId: ownerAccount.id,
                payload: expect.objectContaining({
                    type: SESSION_DRAFT_SOCKET_EVENT,
                    status: "deleted",
                    revision: beforeOwnerDraftRow.version + 1,
                }),
            }));
            expect(emitEphemeralSpy).toHaveBeenCalledWith(expect.objectContaining({
                userId: sharedAccount.id,
                payload: expect.objectContaining({
                    type: SESSION_DRAFT_SOCKET_EVENT,
                    status: "deleted",
                    revision: beforeSharedDraftRow.version + 1,
                }),
            }));
        } finally {
            await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${triggerName}"`);
            emitUpdateSpy.mockRestore();
            emitEphemeralSpy.mockRestore();
        }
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
