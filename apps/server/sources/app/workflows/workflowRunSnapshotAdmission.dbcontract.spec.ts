import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as privacyKit from "privacy-kit";
import { z } from "zod/mini";
import { ARTIFACT_PLAIN_DATA_KEY_MARKER, AutomationRunCauseSchema, deriveAutomationOccurrenceKeyV1, encodePlainArtifactStoredContent, EXTERNAL_ACTION_RESPONSE_MAX_SERIALIZED_BYTES } from "@happier-dev/protocol";
import {
    openWorkflowAcceptedSnapshotStoredEnvelopeV1,
    sealWorkflowAcceptedSnapshotStoredEnvelopeV1,
    serializeWorkflowStoredContentEnvelopeV1,
    type WorkflowDefinitionV1,
} from "@happier-dev/protocol/workflows";
import { WorkflowRunSummaryV1Schema } from "@happier-dev/protocol/workflows/workflowProgressV1";
import { WorkflowRunAutomationSummariesResultV1Schema, WorkflowRunReadStateSetResultV1Schema, WorkflowRunSourceSummariesResultV1Schema } from "@happier-dev/protocol/workflows/actionsV1";
import { db, initDbMysql, initDbPglite, initDbPostgres, shutdownDbPglite } from "@/storage/db";
import { inTx } from "@/storage/inTx";
import { registerWorkflowRunStorageRoutes } from "@/app/api/routes/automations/registerWorkflowRunStorageRoutes";
import { withAuthenticatedTestApp } from "@/app/api/testkit/sqliteFastify";
import { encodeAutomationRunCause } from "@/app/automations/automationRunCauseCodec";
import { materializeWorkflowAcceptedSnapshotFixture } from "@/testkit/workflowAcceptedSnapshot";
import { hashPasswordMaterial } from "@/app/auth/password/passwordMaterialVerifier";
import type { TeamOperationAuthenticationContext } from "@/app/teams/actorContext";
import { getWorkflowPublicationAudienceInTx } from "./workflowPublicationAudience";
import { cancelWorkflowRun, getWorkflowRun, resolveAutomationWorkflowAcceptedSnapshot } from "./workflowRunService";

const provider = process.env.HAPPIER_DB_PROVIDER;

const usesDisposablePglite = provider === "pglite" && process.env.HAPPIER_TEST_PGLITE_DATABASE_DIR !== undefined;

describe.skipIf(provider !== "postgres" && provider !== "mysql" && !usesDisposablePglite)("Scheduled Workflow Team publication", () => {
    const accountIds: string[] = [];
    const teamIds: string[] = [];
    let connected = false;
    let pgliteInitialized = false;

    beforeAll(async () => {
        if (provider === "pglite") {
            const directory = process.env.HAPPIER_TEST_PGLITE_DATABASE_DIR;
            if (!directory || process.env.HAPPIER_SERVER_LIGHT_DB_DIR !== directory || process.env.HAPPY_SERVER_LIGHT_DB_DIR !== directory) {
                throw new Error("Use the disposable PGlite DB-contract directory");
            }
            await initDbPglite();
            pgliteInitialized = true;
        } else {
            const disposableUrl = provider === "mysql"
                ? process.env.HAPPIER_TEST_MYSQL_DATABASE_URL : process.env.HAPPIER_TEST_POSTGRES_DATABASE_URL;
            if (!disposableUrl || process.env.DATABASE_URL !== disposableUrl) {
                throw new Error("Use the disposable provider DB-contract harness");
            }
            if (provider === "mysql") await initDbMysql(); else initDbPostgres();
        }
        await db.$connect();
        connected = true;
    });
    afterEach(async () => {
        if (!connected) return;
        await db.automationRun.deleteMany({ where: { accountId: { in: accountIds } } });
        await db.automation.deleteMany({ where: { accountId: { in: accountIds } } });
        await db.artifact.deleteMany({ where: { accountId: { in: accountIds } } });
        await db.team.deleteMany({ where: { id: { in: teamIds } } });
        await db.machine.deleteMany({ where: { accountId: { in: accountIds } } });
        await db.account.deleteMany({ where: { id: { in: accountIds } } });
        accountIds.length = 0;
        teamIds.length = 0;
    });
    afterAll(async () => {
        if (pgliteInitialized) await shutdownDbPglite();
        else if (connected) await db.$disconnect();
    });

    async function fixture() {
        const owner = await db.account.create({ data: { encryptionMode: "plain" } });
        const viewer = await db.account.create({ data: { encryptionMode: "plain" } });
        accountIds.push(owner.id, viewer.id);
        const team = await db.team.create({ data: { name: "Scheduled Workflow audience" } });
        teamIds.push(team.id);
        await db.teamMembership.createMany({ data: [owner, viewer].map(account => ({
            teamId: team.id, accountId: account.id, role: "member" as const,
        })) });
        const definition: WorkflowDefinitionV1 = { version: 1, inputs: [], defaults: {}, blocks: [
            { kind: "wait", id: "answer", document: { text: "Answer", references: [], attachments: [] }, result: { kind: "text" } },
        ] };
        const artifact = await db.artifact.create({ data: { id: randomUUID(), accountId: owner.id,
            header: new Uint8Array(privacyKit.decodeBase64(encodePlainArtifactStoredContent({ kind: "workflow-definition.v1" }))),
            body: new Uint8Array(privacyKit.decodeBase64(encodePlainArtifactStoredContent({ definition }))),
            dataEncryptionKey: new Uint8Array(privacyKit.decodeBase64(ARTIFACT_PLAIN_DATA_KEY_MARKER)),
        } });
        await db.artifactTeamGrant.create({ data: { artifactId: artifact.id, teamId: team.id,
            accessLevel: "view", createdByAccountId: owner.id } });
        const machine = await db.machine.create({ data: { id: randomUUID(), accountId: owner.id, metadata: "{}" } });
        const automation = await db.automation.create({ data: { accountId: owner.id, name: "Scheduled Team workflow",
            workflowDefinitionId: artifact.id, targetType: null, templateCiphertext: "{}" } });
        const trigger = await db.automationTrigger.create({ data: { automationId: automation.id, kind: "schedule",
            scheduleKind: "interval", everyMs: 60_000 } });
        const occurredAt = Date.now();
        const runId = randomUUID();
        const definitionEnvelope = JSON.stringify({ t: "plain", v: { definition, source: { definitionId: artifact.id, revision: "1" } } });
        await db.automationRun.create({ data: { id: runId, accountId: owner.id, originKind: "automation", automationId: automation.id,
            ...encodeAutomationRunCause(AutomationRunCauseSchema.parse({ kind: "trigger", triggerId: trigger.id, triggerKind: "schedule", triggerRevision: 0,
                occurrenceKey: deriveAutomationOccurrenceKeyV1({ triggerId: trigger.id,
                    evidence: { v: 1, kind: "schedule", scheduledFor: occurredAt } }),
                occurredAt, evidence: { scheduledFor: occurredAt } })),
            state: "claimed", scheduledAt: new Date(occurredAt), dueAt: new Date(occurredAt),
            claimedByMachineId: machine.id, attempt: 1, workflowCustodyState: "pending", executionInputEnvelope: definitionEnvelope,
            assignments: { create: { machineId: machine.id, priority: 0 } },
        } });
        const snapshot = await materializeWorkflowAcceptedSnapshotFixture({ definition, context: {
            source: { kind: "automation", automationId: automation.id }, inputs: {}, machineId: machine.id,
            executionTarget: { kind: "session" }, workspaceTarget: { project: { machineId: machine.id, directory: "/repo", checkoutRootPath: "/repo" } },
            authorization: { principal: { kind: "host" } },
        } });
        const binding = { v: 1 as const, purpose: "accepted_snapshot" as const, accountId: owner.id, runId };
        const acceptedEnvelope = serializeWorkflowStoredContentEnvelopeV1(sealWorkflowAcceptedSnapshotStoredEnvelopeV1({
            mode: "plain", binding, acceptedSnapshot: snapshot,
        }));
        const request = { accountId: owner.id, runId, automationId: automation.id, machineId: machine.id,
            expectedAttempt: 1, expectedRevision: 0, definitionEnvelope, acceptedEnvelope, sourceArtifactId: artifact.id,
            authentication: { authenticationAuthority: "present_user" as const },
            accountCurrentness: { mode: "plain" as const, version: owner.seq, contentKeyFingerprint: null },
        };
        return { owner, viewer, team, artifact, binding, snapshot, request };
    }

    it("acknowledges the owner's exact failure while preserving a Team-visible invocation hold", async () => {
        const f = await fixture();
        const { runId, automationId } = f.request;
        const { run } = await resolveAutomationWorkflowAcceptedSnapshot({ ...f.request, visibleTeamId: f.team.id });
        const finishedAt = new Date("2026-10-23T10:00:00.123Z");
        const failed = await db.automationRun.update({ where: { id: runId }, data: { state: "failed", finishedAt },
            select: { revision: true, updatedAt: true, finishedAt: true, attentionSeenFailureAt: true } });
        expect(failed.attentionSeenFailureAt).toBeNull();
        const failedAt = finishedAt.toISOString();
        const cursor = async (accountId: string) => (await db.accountChange.findUniqueOrThrow({
            where: { accountId_kind_entityId: { accountId, kind: "account", entityId: `workflow-run:${runId}` } },
        })).cursor;
        const ownerBefore = await cursor(f.owner.id);
        const viewerBefore = await cursor(f.viewer.id);

        await withAuthenticatedTestApp(registerWorkflowRunStorageRoutes, async app => {
            const send = (accountId: string, payload: Record<string, unknown>) => app.inject({ method: "POST",
                url: "/v3/automations/runs/workflow-storage", headers: { "x-test-user-id": accountId }, payload });
            const read = async (accountId: string, payload: Record<string, unknown>): Promise<unknown> => {
                const response = await send(accountId, payload);
                expect(response.statusCode, response.body).toBe(200);
                return response.json();
            };
            const pageByteLimit = EXTERNAL_ACTION_RESPONSE_MAX_SERIALIZED_BYTES;
            const attention = async (accountId: string) => {
                const response = await read(accountId, { operation: "list", pageByteLimit,
                    request: { runId, attention: "required", projection: "membership" } });
                return z.object({ runs: z.array(WorkflowRunSummaryV1Schema) }).parse(response).runs;
            };
            const sourceSummary = async (accountId: string) => WorkflowRunSourceSummariesResultV1Schema.parse(
                await read(accountId, { operation: "summaries", pageByteLimit,
                    request: { sourceArtifactIds: [f.artifact.id], recent: 1 } })).summaries[0];
            const automationSummary = async (accountId: string) => WorkflowRunAutomationSummariesResultV1Schema.parse(
                await read(accountId, { operation: "summaries", pageByteLimit, request: { automationIds: [automationId] } })).automationSummaries[0];

            expect(await attention(f.owner.id)).toMatchObject([{ id: runId, failureUnseen: true, heldCount: 0 }]);
            expect(await attention(f.viewer.id)).toEqual([]);
            expect(await sourceSummary(f.viewer.id)).toMatchObject({ needsYouCount: 0,
                lastRun: { runId, failureUnseen: false, invocationAttentionRequired: false } });
            expect(await automationSummary(f.owner.id)).toMatchObject({ lastRun: { id: runId, failureUnseen: true } });
            expect(await automationSummary(f.viewer.id)).toMatchObject({ lastRun: { id: runId,
                failureUnseen: false, invocationAttentionRequired: false } });

            const invocation = await db.workflowRunInvocation.create({ data: { runId, sequence: 0n, memberOrdinal: 0n,
                lifecycle: "waiting_for_review", contentEnvelope: "unopened-private-progress" } });
            const acknowledge = { operation: "read_state.set", runId, revision: run.revision, failedAt };
            for (const [accountId, payload, status, error] of [
                [f.viewer.id, acknowledge, 403, "run_access_denied"],
                [f.owner.id, { ...acknowledge, revision: run.revision + 1 }, 409, "currentness_conflict"],
                [f.owner.id, { ...acknowledge, failedAt: new Date(0).toISOString() }, 409, "currentness_conflict"],
            ] as const) {
                const refusal = await send(accountId, payload);
                expect(refusal.statusCode, refusal.body).toBe(status);
                expect(refusal.json()).toEqual({ error });
            }
            expect(await attention(f.owner.id)).toMatchObject([{ failureUnseen: true, invocationAttentionRequired: true }]);
            expect(await cursor(f.owner.id)).toBe(ownerBefore);

            const result = { runId, attentionSeenFailureAt: failedAt };
            expect(WorkflowRunReadStateSetResultV1Schema.parse(await read(f.owner.id, acknowledge))).toEqual(result);
            const cursorAfter = await cursor(f.owner.id);
            expect(cursorAfter).toBeGreaterThan(ownerBefore);
            expect(await read(f.owner.id, acknowledge)).toEqual(result);
            expect(await cursor(f.owner.id)).toBe(cursorAfter);
            expect(await cursor(f.viewer.id)).toBe(viewerBefore);
            const held = { id: runId, state: "failed", revision: run.revision, attentionRequired: true,
                failureUnseen: false, invocationAttentionRequired: true, heldCount: 1 };
            expect(await attention(f.owner.id)).toMatchObject([{ ...held, attentionSeenFailureAt: failedAt }]);
            expect(await attention(f.viewer.id)).toMatchObject([{ ...held, attentionSeenFailureAt: null }]);
            expect(await sourceSummary(f.owner.id)).toMatchObject({ needsYouCount: 1, needsYouRunId: runId,
                lastRun: { runId, failureUnseen: false, invocationAttentionRequired: true } });
            expect(await automationSummary(f.owner.id)).toMatchObject({ lastRun: { id: runId,
                failureUnseen: false, invocationAttentionRequired: true } });
            expect(await automationSummary(f.viewer.id)).toMatchObject({ lastRun: { id: runId,
                failureUnseen: false, invocationAttentionRequired: true } });
            expect(await db.workflowRunInvocation.findUniqueOrThrow({ where: { id: invocation.id } })).toEqual(invocation);
            expect(await db.automationRun.findUniqueOrThrow({ where: { id: runId },
                select: { revision: true, updatedAt: true, finishedAt: true, attentionSeenFailureAt: true } }))
                .toEqual({ ...failed, attentionSeenFailureAt: finishedAt });

            await db.workflowRunInvocation.delete({ where: { id: invocation.id } });
            expect(await attention(f.owner.id)).toEqual([]);
            expect(await sourceSummary(f.owner.id)).toMatchObject({ needsYouCount: 0, needsYouRunId: null });
        });
    });

    it.each(["explicit", "omitted", "private"] as const)("resolves and publishes a scheduled snapshot with %s Team choice", async choice => {
        const f = await fixture();
        if (choice === "private") await db.artifactTeamGrant.delete({ where: {
            artifactId_teamId: { artifactId: f.artifact.id, teamId: f.team.id },
        } });
        // No Session share, wake or retained Run already admits this recipient.
        expect((await inTx(tx => getWorkflowPublicationAudienceInTx(tx, {
            accountId: f.owner.id, runIds: [f.request.runId],
        }))).accountIds).toEqual([f.owner.id]);
        const request = { ...f.request, ...(choice === "omitted" ? {} : { visibleTeamId: choice === "private" ? null : f.team.id }) };
        const created = await resolveAutomationWorkflowAcceptedSnapshot(request);
        expect(created).toMatchObject({ disposition: "created", run: { visibleTeamId: choice === "private" ? null : f.team.id } });
        expect(WorkflowRunSummaryV1Schema.parse(created.run)).toEqual(created.run);
        const stored = await getWorkflowRun({ accountId: f.owner.id, runId: request.runId });
        expect(openWorkflowAcceptedSnapshotStoredEnvelopeV1({ mode: "plain", binding: f.binding,
            envelope: JSON.parse(stored.acceptedEnvelope!) })).toMatchObject({ kind: "available", content: f.snapshot });
        // The exact consumer rejects a mis-bound producer envelope.
        expect(openWorkflowAcceptedSnapshotStoredEnvelopeV1({ mode: "plain", binding: { ...f.binding, runId: randomUUID() },
            envelope: JSON.parse(stored.acceptedEnvelope!) })).not.toMatchObject({ kind: "available" });
        if (choice === "explicit") {
            const otherTeam = await db.team.create({ data: { name: "Another viewable Team" } });
            teamIds.push(otherTeam.id);
            await db.teamMembership.create({ data: { teamId: otherTeam.id, accountId: f.owner.id, role: "member" } });
            await db.artifactTeamGrant.create({ data: { artifactId: f.artifact.id, teamId: otherTeam.id,
                accessLevel: "view", createdByAccountId: f.owner.id } });
            // A lost-response rejoin keeps its frozen Team even if current
            // grants would now require an explicit choice for a new Run.
            expect(await resolveAutomationWorkflowAcceptedSnapshot(f.request))
                .toMatchObject({ disposition: "existing", run: { visibleTeamId: f.team.id } });
            await expect(resolveAutomationWorkflowAcceptedSnapshot({ ...request, visibleTeamId: otherTeam.id }))
                .rejects.toMatchObject({ code: "currentness_conflict" });
        }
        expect(await resolveAutomationWorkflowAcceptedSnapshot(request)).toMatchObject({ disposition: "existing" });
        const cursor = () => db.accountChange.findUnique({ where: { accountId_kind_entityId: {
            accountId: f.viewer.id, kind: "account", entityId: `workflow-run:${request.runId}`,
        } } });
        const acceptedChange = await cursor();
        if (choice === "private") expect(acceptedChange).toBeNull(); else expect(acceptedChange).not.toBeNull();
        expect(await cancelWorkflowRun({ accountId: f.owner.id, runId: request.runId, expectedRevision: created.run.revision }))
            .toMatchObject({ run: { state: "cancelled", workflowCustodyState: "settled" } });
        if (choice === "private") expect(await cursor()).toBeNull();
        else {
            expect((await cursor())!.cursor).toBeGreaterThan(acceptedChange!.cursor);
            expect(await getWorkflowRun({ accountId: f.viewer.id, runId: request.runId })).toMatchObject({ run: { state: "cancelled" } });
        }
    });

    it("carries qualified authentication into the first prospective Team census", async () => {
        const f = await fixture();
        await db.team.update({ where: { id: f.team.id }, data: { authenticationPolicy: {
            v: 1, mode: "restricted", accepted: [{ kind: "home_method", methodId: "email_password" }],
        } } });
        await db.accountIdentity.create({ data: { accountId: f.owner.id, provider: "email",
            providerUserId: `${randomUUID()}@example.test`, profile: {} } });
        await db.accountPasswordCredential.create({ data: { accountId: f.owner.id, credential: {
            v: 1, kind: "plain_password_hash", hash: await hashPasswordMaterial(new TextEncoder().encode("workflow fixture password")),
        } } });
        const authentication = { env: {
            HAPPIER_FEATURE_AUTH_EMAIL_PASSWORD__ENABLED: "1", HAPPIER_FEATURE_E2EE__KEYLESS_ACCOUNTS_ENABLED: "1",
            HAPPIER_FEATURE_ENCRYPTION__STORAGE_POLICY: "optional",
        }, authenticationAuthority: "present_user", authenticationEvidence: [{ kind: "home_method", methodId: "email_password" }] } satisfies TeamOperationAuthenticationContext;
        await expect(resolveAutomationWorkflowAcceptedSnapshot({ ...f.request, visibleTeamId: f.team.id,
            authentication: { ...authentication, authenticationEvidence: [] } })).rejects.toMatchObject({ code: "run_access_denied" });
        expect(await resolveAutomationWorkflowAcceptedSnapshot({ ...f.request, visibleTeamId: f.team.id, authentication }))
            .toMatchObject({ disposition: "created", run: { visibleTeamId: f.team.id } });
    });

    it("refuses a revoked prospective Team grant without freezing or publishing the snapshot", async () => {
        const f = await fixture();
        await db.artifactTeamGrant.delete({ where: { artifactId_teamId: { artifactId: f.artifact.id, teamId: f.team.id } } });
        await expect(resolveAutomationWorkflowAcceptedSnapshot({ ...f.request, visibleTeamId: f.team.id }))
            .rejects.toMatchObject({ code: "visible_team_not_granted" });
        expect(await db.automationRun.findUniqueOrThrow({ where: { id: f.request.runId } }))
            .toMatchObject({ workflowAcceptedSnapshotEnvelope: null, sourceArtifactId: null, visibleTeamId: null, revision: 0 });
        expect(await db.accountChange.count({ where: { entityId: `workflow-run:${f.request.runId}` } })).toBe(0);
    });
});
