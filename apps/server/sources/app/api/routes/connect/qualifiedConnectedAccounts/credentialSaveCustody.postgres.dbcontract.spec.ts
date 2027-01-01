import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { formatSharedSavedSecretRefV1 } from "@happier-dev/protocol/account/settings/savedSecretReferenceV1";
import { projectQualifiedConnectedAccountCredentialPlaintextV1 } from "@happier-dev/protocol/connect/legacyConnectedServiceCompatibility";
import {
    QualifiedConnectedAccountCredentialMutationSuccessV4Schema,
    QualifiedConnectedAccountCredentialSnapshotV4Schema,
    QualifiedConnectedAccountRefSchema,
    encodeQualifiedConnectedAccountV4StructuredQueryValue,
} from "@happier-dev/protocol";

import { listSavedSecretResourceMaterialsForAccountInTx, updateSavedSecretResourceInTx } from "@/app/account/savedSecrets/savedSecretResourceService";
import { createAuthenticatedTestApp } from "@/app/api/testkit/sqliteFastify";
import { afterAccountChangePublication } from "@/app/changes/markAccountChanged";
import { initEncrypt } from "@/modules/encrypt";
import { db, initDbPostgres } from "@/storage/db";
import { inTx, type Tx } from "@/storage/inTx";
import { databaseLatch } from "@/testkit/postgresAccountCursorContention";
import { registerQualifiedConnectedAccountCredentialRoutesV4 } from "./registerQualifiedConnectedAccountCredentialRoutesV4";

const credentialPath = "/v4/connect/qualified/credential";

describe.skipIf(process.env.HAPPIER_DB_PROVIDER !== "postgres")("Account-direct Saved Secret custody on PostgreSQL", () => {
    let connected = false;

    beforeAll(async () => {
        const testUrl = process.env.HAPPIER_TEST_POSTGRES_DATABASE_URL;
        if (!testUrl || process.env.DATABASE_URL !== testUrl) throw new Error("Use the disposable PostgreSQL DB-contract harness");
        vi.stubEnv("HANDY_MASTER_SECRET", "credential-custody-disposable-contract-master");
        initDbPostgres();
        await db.$connect();
        connected = true;
        await initEncrypt();
    });

    afterAll(async () => {
        if (connected) await db.$disconnect();
        vi.unstubAllEnvs();
    });

    it("orders an independent Saved Secret rotation before the waiting credential save and accepts a fresh retry", async () => {
        const { id: accountId } = await db.account.create({ data: { encryptionMode: "plain" } });
        const app = createAuthenticatedTestApp();
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        const headers = { "x-test-user-id": accountId };
        const ref = { service: { pluginId: "example.credential-save", localId: "fixture" }, accountId: "postgres-fixture" };
        const authenticationModeId = "manual";
        const resourceId = randomUUID();
        const resource = { resourceId, displayName: "Token", kind: "apiKey" as const };
        const contents = (value: string) => ({
            t: "plain" as const, v: { v: 1 as const, name: resource.displayName, kind: resource.kind, value },
        });
        const credential = {
            ref, authenticationModeId, metadata: { scopes: [] },
            content: {
                t: "plain" as const,
                v: projectQualifiedConnectedAccountCredentialPlaintextV1({
                    ref, authenticationModeId, now: Date.now(),
                    payload: { v: 1, values: {}, secretRefs: { apiKey: formatSharedSavedSecretRefV1(resourceId) } },
                }),
            },
            savedSecretResourceIds: [resourceId],
        };
        const query = encodeQualifiedConnectedAccountV4StructuredQueryValue(QualifiedConnectedAccountRefSchema, ref);
        const readCredential = async () => {
            const response = await app.inject({ method: "GET", url: `${credentialPath}?ref=${encodeURIComponent(query)}`, headers });
            expect(response.statusCode).toBe(200);
            const parsed = QualifiedConnectedAccountCredentialSnapshotV4Schema.safeParse(response.json());
            if (!parsed.success) throw new Error("Invalid credential readback");
            return parsed.data;
        };
        const readPublications = async (tx: Pick<Tx, "account" | "accountChange">) => ({
            seq: (await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { seq: true } })).seq,
            changes: await tx.accountChange.findMany({ where: { accountId }, orderBy: { cursor: "asc" } }),
        });
        const readResource = async () => {
            const entries = await inTx(tx => listSavedSecretResourceMaterialsForAccountInTx(tx, accountId));
            const saved = entries.find(entry => "resourceId" in entry && entry.resourceId === resourceId);
            if (!saved || !("resourceId" in saved) || saved.storedContent?.t !== "plain" || saved.entry.revision === null) {
                throw new Error("Expected Saved Secret resource readback");
            }
            return { revision: saved.entry.revision, value: saved.storedContent.v.value };
        };
        const initialValue = randomBytes(24).toString("hex");
        const independentValue = randomBytes(24).toString("hex");
        const replacementValue = randomBytes(24).toString("hex");
        try {
            const created = await app.inject({ method: "POST", url: credentialPath, headers, payload: {
                ...credential, expectedCredentialRevision: null,
                savedSecretCustody: { creates: [{ ...resource, encryptionMode: "plain", storedContent: contents(initialValue) }] },
            } });
            expect(created.statusCode).toBe(200);
            const before = await readCredential();
            const originalResource = await readResource();
            expect(originalResource.value === initialValue).toBe(true);
            const beforePublications = await readPublications(db);
            const save = async (expectedRevision: number) => await app.inject({
                method: "POST", url: credentialPath, headers, payload: {
                    ...credential, expectedCredentialRevision: before.credentialRevision, expectedConfigurationRevision: null,
                    savedSecretCustody: { rotations: [{ ...resource, expectedRevision, storedContent: contents(replacementValue) }] },
                },
            });

            const locked = databaseLatch();
            const finish = databaseLatch();
            let holderPid: number | undefined;
            let independentPublications: Awaited<ReturnType<typeof readPublications>> | undefined;
            const holder = inTx(async tx => {
                const independent = await updateSavedSecretResourceInTx(tx, {
                    ...resource, accountId, expectedRevision: originalResource.revision, storedContent: contents(independentValue),
                });
                expect(independent.ok).toBe(true);
                afterAccountChangePublication(tx, async publicationTx => {
                    independentPublications = await readPublications(publicationTx);
                });
                [{ pid: holderPid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
                locked.release();
                await finish.promise;
            }, { isolationLevel: "ReadCommitted" });
            let pending: ReturnType<typeof save> | undefined;
            try {
                await Promise.race([locked.promise, holder.then(() => { throw new Error("Resource writer did not reach its barrier"); })]);
                pending = save(originalResource.revision);
                void pending.catch(() => {});
                await expect.poll(async () => {
                    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: boolean }>>`
                        SELECT EXISTS (
                            SELECT 1 FROM pg_stat_activity
                            WHERE datname = current_database() AND ${holderPid}::int = ANY(pg_blocking_pids(pid))
                        ) AS waiting
                    `;
                    return waiting;
                }).toBe(true);
            } finally {
                finish.release();
                await Promise.allSettled(pending ? [holder, pending] : [holder]);
            }

            await holder;
            if (!pending || !independentPublications) throw new Error("Contention evidence did not reach commit");
            const refused = await pending;
            expect(refused.statusCode).toBe(409);
            expect(isDeepStrictEqual(refused.json(), { error: "connect_saved_secret_changed" })).toBe(true);
            expect(isDeepStrictEqual(await readCredential(), before)).toBe(true);
            const afterRefusal = await readResource();
            expect(afterRefusal.revision).toBe(originalResource.revision + 1);
            expect(afterRefusal.value === independentValue).toBe(true);
            expect(independentPublications.seq).toBeGreaterThan(beforePublications.seq);
            expect(isDeepStrictEqual(await readPublications(db), independentPublications)).toBe(true);

            const fresh = await save(afterRefusal.revision);
            expect(fresh.statusCode).toBe(200);
            const receipt = QualifiedConnectedAccountCredentialMutationSuccessV4Schema.safeParse(fresh.json());
            if (!receipt.success) throw new Error("Invalid credential save receipt");
            const afterFresh = await readCredential();
            expect(afterFresh.credentialRevision === receipt.data.credentialRevision).toBe(true);
            expect(afterFresh.credentialRevision !== before.credentialRevision).toBe(true);
            const replaced = await readResource();
            expect(replaced.revision).toBe(afterRefusal.revision + 1);
            expect(replaced.value === replacementValue).toBe(true);
            expect((await readPublications(db)).seq).toBeGreaterThan(independentPublications.seq);
        } finally {
            await app.close();
        }
    });
});
