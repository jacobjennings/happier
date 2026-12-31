import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { renderPrismaCompatibleSqliteDatabaseUrl } from "@happier-dev/cli-common/firstPartyRuntime/server";
import { ARTIFACT_PLAIN_DATA_KEY_MARKER, encodePlainArtifactStoredContent } from "@happier-dev/protocol";
import {
    sealWorkflowAcceptedSnapshotStoredEnvelopeV1,
    sealWorkflowProgressStoredEnvelopeV1,
    serializeWorkflowStoredContentEnvelopeV1,
    type WorkflowDefinitionV1,
} from "@happier-dev/protocol/workflows";
import { db, initDbSqlite, shutdownDbClient } from "@/storage/db";
import { materializeWorkflowAcceptedSnapshotFixture } from "./workflowAcceptedSnapshot";

const definition: WorkflowDefinitionV1 = {
    version: 1, inputs: [], defaults: {},
    blocks: [{ kind: "wait", id: "review", document: { text: "Review the result", references: [], attachments: [] } }],
};

async function seed() {
    const [dataDir, outputPath, accountId, viewerId, sessionId, machineId] = process.argv.slice(2);
    if (!dataDir || !isAbsolute(dataDir) || basename(dataDir) !== "server-light-data"
        || !outputPath || !accountId || !viewerId || !sessionId || !machineId) {
        throw new Error("Expected the browser fixture's disposable Home directory and account/session IDs");
    }
    process.env.HAPPIER_DB_PROVIDER = "sqlite";
    process.env.DATABASE_URL = renderPrismaCompatibleSqliteDatabaseUrl({
        dbPath: join(dataDir, "happier-server-light.sqlite"), platform: process.platform,
    });
    await initDbSqlite();
    try {
        const session = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
        const accounts = await db.account.findMany({ where: { id: { in: [accountId, viewerId] } } });
        if (session.accountId !== accountId || accounts.length !== 2 || accounts.some(account => account.encryptionMode !== "plain")) {
            throw new Error("Expected two distinct plain browser fixture accounts and an owner Session");
        }

        const ownerRuns = await db.automationRun.count({ where: { accountId } });
        if (ownerRuns !== 0) throw new Error("Expected a fresh browser fixture account");

        const team = await db.team.create({ data: { name: "Workflow fixture Team",
            memberships: { create: [accountId, viewerId].map(member => ({ accountId: member, role: "member" })) } } });
        const artifact = await db.artifact.create({ data: {
            id: randomUUID(), accountId,
            header: Buffer.from(encodePlainArtifactStoredContent({ kind: "workflow-definition.v1" }), "base64"),
            body: Buffer.from(encodePlainArtifactStoredContent({ definition }), "base64"),
            dataEncryptionKey: Buffer.from(ARTIFACT_PLAIN_DATA_KEY_MARKER, "base64"),
        } });
        await db.artifactTeamGrant.create({ data: { artifactId: artifact.id, teamId: team.id,
            accessLevel: "view", createdByAccountId: accountId } });
        await db.machine.create({ data: { id: machineId, accountId, metadata: "{}" } });

        async function failure(kind: "shared" | "before-snapshot" | "peek", revision: number) {
            const runId = randomUUID();
            const finishedAt = new Date();
            const originSessionId = kind === "peek" ? sessionId : null;
            const origin = { kind: "direct" as const, ...(originSessionId ? { originSessionId } : {}) };
            const automation = kind === "before-snapshot" ? await db.automation.create({ data: {
                accountId, name: "Unavailable Workflow source", templateCiphertext: "{}",
            } }) : null;
            const acceptedSnapshot = kind === "before-snapshot" ? null : await materializeWorkflowAcceptedSnapshotFixture({
                definition,
                context: {
                    source: { kind: "inline" }, inputs: {}, machineId, origin,
                    executionTarget: { kind: "session" },
                    workspaceTarget: { project: { machineId, directory: "/repo", checkoutRootPath: "/repo" } },
                    authorization: { principal: { kind: "host" } },
                },
            });
            await db.automationRun.create({ data: {
                id: runId, accountId, originSessionId,
                ...(automation ? { originKind: "automation", automationId: automation.id,
                    causeKind: "manual", causeOccurredAt: finishedAt } : { originKind: "direct", causeKind: null }),
                ...(kind === "shared" ? { sourceArtifactId: artifact.id, visibleTeamId: team.id } : {}),
                workflowAcceptedSnapshotEnvelope: acceptedSnapshot === null ? null
                    : serializeWorkflowStoredContentEnvelopeV1(sealWorkflowAcceptedSnapshotStoredEnvelopeV1({
                        mode: "plain", acceptedSnapshot,
                        binding: { v: 1, purpose: "accepted_snapshot", accountId, runId },
                    })),
                workflowCustodyState: "settled", state: "failed", errorCode: "source_unavailable",
                scheduledAt: finishedAt, dueAt: finishedAt, finishedAt, revision,
                assignments: { create: { machineId, priority: 0 } },
            } });

            const holdId = acceptedSnapshot === null ? null : randomUUID();
            if (holdId) {
                const rootId = randomUUID();
                for (const row of [
                    { id: rootId, parentRecordId: null, sequence: 0n, blockId: "$root", blockKind: "root", lifecycle: "failed" },
                    { id: holdId, parentRecordId: rootId, sequence: 1n, blockId: "review", blockKind: "wait", lifecycle: "waiting_for_review" },
                ] as const) {
                    await db.workflowRunInvocation.create({ data: {
                        id: row.id, runId, parentRecordId: row.parentRecordId, sequence: row.sequence, memberOrdinal: 0n,
                        lifecycle: row.lifecycle,
                        contentEnvelope: serializeWorkflowStoredContentEnvelopeV1(sealWorkflowProgressStoredEnvelopeV1({
                            mode: "plain",
                            binding: { v: 1, purpose: "invocation_progress", accountId, runId, recordId: row.id,
                                sequence: row.sequence.toString(), parentRecordId: row.parentRecordId, memberOrdinal: "0", attempt: "0" },
                            progress: { kind: "happier.workflow-progress.v1", invocationPath: { blockId: row.blockId, scope: [] },
                                blockKind: row.blockKind, attempt: "0", logicalInvocationRecordId: row.id },
                        })),
                    } });
                }
            }
            return { runId, revision, failedAt: finishedAt.toISOString(), holdId };
        }
        const shared = await failure("shared", 7);
        const beforeSnapshot = await failure("before-snapshot", 3);
        const peek = await failure("peek", 11);
        await writeFile(outputPath, JSON.stringify({ shared, beforeSnapshot, peek }));
    } finally {
        await shutdownDbClient();
    }
}

void seed().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
