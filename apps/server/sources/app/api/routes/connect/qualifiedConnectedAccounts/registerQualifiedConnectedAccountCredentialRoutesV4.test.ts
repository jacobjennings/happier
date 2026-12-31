import { formatSavedSecretCatalogFingerprintV1 } from "@happier-dev/protocol/account/settings/savedSecretCatalogV1";
import { formatSharedSavedSecretRefV1 } from "@happier-dev/protocol/account/settings/savedSecretReferenceV1";
import { deleteSavedSecretResourceInTx, listSavedSecretResourceMaterialsForAccountInTx, updateSavedSecretResourceInTx } from "@/app/account/savedSecrets/savedSecretResourceService";
import Fastify, { type FastifyRequest } from "fastify";
import {
    buildConnectedServiceCredentialRecord,
    encodeQualifiedConnectedAccountV4StructuredQueryValue,
    QUALIFIED_CONNECTED_ACCOUNT_V4_ROUTES,
    QualifiedConnectedAccountConfigurationTargetV4Schema,
    QualifiedConnectedAccountRefSchema,
    QualifiedConnectedAccountServiceRefSchema,
} from "@happier-dev/protocol";
import {
    serializerCompiler,
    validatorCompiler,
    ZodTypeProvider,
} from "fastify-type-provider-zod";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createActionExecutor } from "@happier-dev/protocol/actions";
import { executeConnectedServiceConfigurationActionV1 } from "@happier-dev/protocol/connect/execute-configuration-action";
import { PluginConnectedAccountAuthenticationModeV2Schema, type PluginConnectedAccountAuthenticationModeV2 } from "@happier-dev/protocol/connect/plugin-connected-account-authentication-v2";
import { computeCanonicalDomainSeparatedDigest } from "@happier-dev/protocol/crypto/canonicalDigest";
import {
    TEAM_CREDENTIAL_MANUAL_CONNECTED_ACCOUNT_DIRECT_CONTRACT_V1,
    computeTeamCredentialConnectedAccountSourceVersionV1,
    computeTeamCredentialSourceMemberKeyV1,
    matchesTeamCredentialSourceVersionBasisV1,
} from "@happier-dev/protocol/teams/credentials/directMaterialV1";
import { parseQualifiedConnectedAccountCredentialPlaintextV1 } from "@happier-dev/protocol/connect/legacyConnectedServiceCompatibility";
import { sealQualifiedConnectedAccountContentEnvelope } from "@happier-dev/protocol/connect/qualifiedConnectedAccountContentEnvelope";
import type { Fastify as HappierFastify } from "../../../types";
import { resolveConnectedServicesFeature } from "@/app/features/connectedServicesFeature";
import {
    registerQualifiedConnectedAccountCredentialRoutesV4,
} from "./registerQualifiedConnectedAccountCredentialRoutesV4";
import { connectRoutes } from "../connectRoutes";
import { db } from "@/storage/db";
import { inTx } from "@/storage/inTx";
import { resolveTeamCredentialSourceMemberCurrentnessInTx } from "@/app/teams/credentials/resourceSourceResolver";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";
import { createSignedAccountContentBinding } from "@/testkit/accountEncryption";
import { mutateQualifiedConnectedServiceCredential, readQualifiedConnectedAccountSourceIdentityInTx, readQualifiedConnectedServiceCredential } from "./credentialRepository";
import { createConnectedServiceCredentialRevision } from "../credentials/credentialRevision";
import { resolveLegacyServiceAccountTokenIdentityFields } from "./identity";

const service = {
    pluginId: "example.connected-accounts",
    localId: "service/with/path",
} as const;

const ref = { service, accountId: "provider/account" };
let accountId: string;

async function createCredential(withConfiguration = false) {
    const result = await mutateQualifiedConnectedServiceCredential({
        accountId,
        ref,
        authenticationModeId: "token",
        expectedCredentialRevision: null,
        content: { t: "plain", v: { token: "opaque" } },
        metadata: { scopes: [] },
        ...(withConfiguration ? {
            initialConfiguration: {
                expectedConfigurationRevision: null,
                replacementContentEnvelope: { t: "plain" as const, v: { region: "eu" } },
            },
        } : {}),
    });
    if (result.status !== "written") throw new Error("Expected qualified credential create");
    return result;
}

function createTestApp(): HappierFastify {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed =
        app.withTypeProvider<ZodTypeProvider>() as HappierFastify;
    typed.decorate("authenticate", async (request: FastifyRequest) => {
        request.userId = accountId;
        const automation = request.headers["x-test-authority"] === "automation";
        request.authAuthority = automation ? "account_automation" : "present_user";
        request.authTokenKind = automation ? "api_token" : "account";
    });
    return typed;
}

describe("qualified Connected Account V4 credential routes", () => {
    const apps: HappierFastify[] = [];
    let harness: LightSqliteHarness;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-qualified-route-contract-",
            initEncrypt: true,
        });
    }, 120_000);
    beforeEach(async () => {
        const owner = await db.account.create({
            data: { publicKey: null, encryptionMode: "plain" },
            select: { id: true },
        });
        accountId = owner.id;
    });

    afterEach(async () => {
        await Promise.all(apps.splice(0).map(async (app) => {
            await app.close();
        }));
        await db.account.deleteMany();
    });
    afterAll(async () => {
        await harness?.close();
    });

    it("saves an admitted Account-direct credential with Saved Secret custody", async () => {
        const app = createTestApp();
        apps.push(app);
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        const manualDeclaration = {
            kind: "manual", id: "token", outcomeReconciliation: "none",
            fields: [{ id: "token", title: "Token", secret: true, schema: { type: "string", minLength: 1 } }],
        };
        const exportDeclaration = {
            directExport: { contractVersion: TEAM_CREDENTIAL_MANUAL_CONNECTED_ACCOUNT_DIRECT_CONTRACT_V1 },
        };
        const saveDeclaration = { accountDirectSave: { fieldKeys: { token: "apiKey" } } };
        const mode = PluginConnectedAccountAuthenticationModeV2Schema.parse({
            ...manualDeclaration, ...saveDeclaration, ...exportDeclaration,
        });
        const resourceId = "synthetic-resource";
        const secretRef = formatSharedSavedSecretRefV1(resourceId);
        const storedContent = (value: string) => ({ t: "plain" as const, v: { v: 1 as const, name: "Token", kind: "apiKey" as const, value } });
        const unexpectedTransport = async (): Promise<never> => { throw new Error("unexpected_action_transport"); };
        let selectedMode: PluginConnectedAccountAuthenticationModeV2 | null = null;
        let current = true;
        let retireDuringSeal = false;
        const contribution = {
            version: "example.connected-accounts:12",
            isCurrent: () => current,
        };
        let provenance: typeof contribution | undefined = contribution;
        const executor = createActionExecutor({
            executionRunStart: unexpectedTransport, executionRunList: unexpectedTransport, executionRunGet: unexpectedTransport,
            detachedExecutionRunSend: unexpectedTransport, executionRunStop: unexpectedTransport, executionRunAction: unexpectedTransport,
            executionRunWait: unexpectedTransport, sessionOpen: unexpectedTransport, sessionFork: unexpectedTransport,
            sessionRollback: unexpectedTransport, sessionSpawnNew: unexpectedTransport, pathsListRecent: unexpectedTransport,
            machinesList: unexpectedTransport, serversList: unexpectedTransport, reviewEnginesList: unexpectedTransport,
            agentsBackendsList: unexpectedTransport, agentsModelsList: unexpectedTransport, sessionSendMessage: unexpectedTransport,
            sessionPermissionRespond: unexpectedTransport, sessionUserActionAnswer: unexpectedTransport, sessionModeSet: unexpectedTransport,
            sessionModesList: unexpectedTransport, sessionList: unexpectedTransport, sessionActivityGet: unexpectedTransport,
            sessionRecentMessagesGet: unexpectedTransport, resetGlobalVoiceAgent: unexpectedTransport,
            daemonMemorySearch: unexpectedTransport, daemonMemoryGetWindow: unexpectedTransport, daemonMemoryEnsureUpToDate: unexpectedTransport,
            isActionApprovalRequired: () => false,
            connectedServiceAction: ({ actionId, input }) => executeConnectedServiceConfigurationActionV1({
                assertCurrent() {},
                credentialSave: {
                    createResourceId: () => resourceId,
                    open: async envelope => envelope.t === "plain" ? envelope.v : null,
                    readSelectedSecrets: async ([selection]) => {
                        const rows = await inTx(tx => listSavedSecretResourceMaterialsForAccountInTx(tx, accountId));
                        const row = rows.find(candidate => "resourceId" in candidate && candidate.entry.ref === selection?.ref);
                        if (!selection || !row || !("resourceId" in row) || row.storedContent?.t !== "plain") {
                            return { status: "unavailable" };
                        }
                        if (row.entry.revision !== selection.resourceRevision) return { status: "changed" };
                        return { status: "ready", valuesByRef: new Map([[selection.ref, row.storedContent.v.value]]) };
                    },
                    prepareSecretCreates: async secrets => secrets.map(secret => ({
                        resourceId, displayName: "Token", kind: "apiKey", encryptionMode: "plain",
                        storedContent: storedContent(secret.value),
                    })),
                    prepareSecretRotations: async secrets => {
                        const held = await db.savedSecretResource.findUniqueOrThrow({ where: { id: resourceId } });
                        return secrets.map(secret => ({ resourceId: secret.resourceId, expectedRevision: held.revision,
                            displayName: "Token", kind: "apiKey" as const, storedContent: storedContent(secret.value) }));
                    },
                    resolveMode: async () => selectedMode
                        ? { mode: selectedMode, ...(provenance ? { contribution: provenance } : {}) }
                        : null,
                    seal: async (payload) => {
                        if (retireDuringSeal) current = false;
                        return sealQualifiedConnectedAccountContentEnvelope({
                            kind: "credential", accountMode: "plain", payload, randomBytes: () => { throw new Error("unexpected_sealing"); },
                        });
                    },
                },
                async request({ method, path, body }) {
                    const response = await app.inject({ method, url: path, ...(body === undefined ? {} : {
                        headers: { "content-type": "application/json" }, payload: JSON.stringify(body),
                    }) });
                    const result: unknown = response.json();
                    if (response.statusCode >= 400) {
                        const code = (result as { error: string }).error;
                        throw Object.assign(new Error(code), { code });
                    }
                    return result;
                },
                async mutatePurposeBindings() { throw new Error("unexpected_settings_write"); },
                async resolveAgent() { throw new Error("unexpected_machine_lookup"); },
                async resetQuota() { throw new Error("unexpected_quota_reset"); },
            }, actionId, input),
        });
        const syntheticValue = "synthetic-action-save-fixture";
        const save = (expectedCredentialRevision?: string, token = syntheticValue, selectedRevision?: number) => executor.execute(
            "connectedServices.accounts.credentials.save",
            { account: ref, modeId: "token", ...(selectedRevision === undefined ? { fields: { token } } : {
                fields: {}, selectedSecrets: { token: { ref: secretRef, resourceRevision: selectedRevision } },
            }), ...(expectedCredentialRevision ? { expectedCredentialRevision } : {}) },
            { surface: "cli", authority: "present_user" },
        );
        const query = encodeURIComponent(encodeQualifiedConnectedAccountV4StructuredQueryValue(QualifiedConnectedAccountRefSchema, ref));
        const read = () => app.inject({ method: "GET", url: `/v4/connect/qualified/credential?ref=${query}` });

        expect(await save()).toMatchObject({ ok: false, errorCode: "connected_account_configuration_target_unavailable" });
        expect((await read()).statusCode).toBe(404);
        selectedMode = PluginConnectedAccountAuthenticationModeV2Schema.parse({ ...manualDeclaration, ...exportDeclaration });
        expect(await save()).toMatchObject({ ok: false, errorCode: "connected_account_configuration_target_unavailable" });
        expect((await read()).statusCode).toBe(404);
        selectedMode = mode;
        expect(await save(createConnectedServiceCredentialRevision())).toMatchObject({
            ok: false, errorCode: "connect_credential_mutation_superseded",
        });
        expect((await read()).statusCode).toBe(404);

        const identity = () => inTx(tx => readQualifiedConnectedAccountSourceIdentityInTx(tx, { accountId, ref }));
        const requireIdentity = async () => {
            const credential = await identity();
            if (!credential) throw new Error("Expected saved credential identity");
            return credential;
        };
        const sourceMember = {
            kind: "connected_account", service, connectedAccountId: ref.accountId,
        } as const;
        const teamSource = async () => {
            const credential = await requireIdentity();
            return inTx(tx => resolveTeamCredentialSourceMemberCurrentnessInTx(tx, {
                custodianAccountId: accountId,
                deliveryMode: "direct",
                source: { v: 1, kind: "connected_account", target: { kind: "account", account: ref },
                    credentialIncarnation: credential.incarnation },
                sourceMemberKey: computeTeamCredentialSourceMemberKeyV1(sourceMember),
            }));
        };
        const expectExportRefused = async () => {
            expect(await teamSource()).toEqual({ status: "unavailable", reason: "unsupported_direct_source" });
        };
        const replaceCurrent = async () => {
            expect((await save((await requireIdentity()).credentialRevision)).ok).toBe(true);
        };

        const created = await save();
        expect(created.ok).toBe(true);
        const stored = await read();
        expect(stored.statusCode).toBe(200);
        const snapshot = stored.json();
        expect(created).toEqual({ ok: true, result: {
            applied: true, account: ref, credentialRevision: snapshot.credentialRevision,
        } });
        const savedIdentity = await requireIdentity();
        expect(savedIdentity).toMatchObject({ contributionContractVersion: contribution.version,
            directExportContract: TEAM_CREDENTIAL_MANUAL_CONNECTED_ACCOUNT_DIRECT_CONTRACT_V1 });
        const resolvedSource = await teamSource();
        expect(resolvedSource).toMatchObject({ status: "current", directExportSupport: "supported" });
        if (resolvedSource.status !== "current" || resolvedSource.sourceVersion === null) {
            throw new Error("Expected Team direct source version");
        }
        const held = await db.savedSecretResource.findUniqueOrThrow({ where: { id: resourceId } });
        const runtimeSourceVersion = (occurrenceId: string, credentialRevision = snapshot.credentialRevision, revision = held.revision) => computeTeamCredentialConnectedAccountSourceVersionV1({
            sourceAccountId: ref.accountId,
            credentialIncarnation: savedIdentity.incarnation,
            sourceMember,
            credentialRevision,
            configurationRevision: null,
            heldSavedSecretFingerprints: [formatSavedSecretCatalogFingerprintV1({
                ref: secretRef, source: "shared_resource", revision,
            })!],
            authenticationModeId: mode.id,
            contributionContractVersion: computeCanonicalDomainSeparatedDigest(
                TEAM_CREDENTIAL_MANUAL_CONNECTED_ACCOUNT_DIRECT_CONTRACT_V1,
                [occurrenceId],
            ),
        });
        expect(matchesTeamCredentialSourceVersionBasisV1(
            runtimeSourceVersion(contribution.version), resolvedSource.sourceVersion,
        )).toBe(true);
        expect(matchesTeamCredentialSourceVersionBasisV1(
            runtimeSourceVersion("example.connected-accounts:11"), resolvedSource.sourceVersion,
        )).toBe(false);
        const payload = parseQualifiedConnectedAccountCredentialPlaintextV1({
            ref, authenticationModeId: "token", plaintext: snapshot.content.v,
        });
        // Compare fixture material without printing it if the comparison fails.
        expect(payload.secretRefs?.apiKey === secretRef && Object.keys(payload.values).length === 0).toBe(true);
        const readSecretValueMatches = async (value: string) => {
            const rows = await inTx(tx => listSavedSecretResourceMaterialsForAccountInTx(tx, accountId));
            const row = rows.find(candidate => "resourceId" in candidate && candidate.resourceId === resourceId);
            return row !== undefined && "storedContent" in row && row.storedContent?.t === "plain" && row.storedContent.v.value === value;
        };
        expect(await readSecretValueMatches(syntheticValue)).toBe(true);
        const deletion = await inTx(tx => deleteSavedSecretResourceInTx(tx, {
            accountId, resourceId, expectedRevision: held.revision, expectedSettingsVersion: 0,
            referenceCensus: { accountMode: "plain", profiles: { referenceGuardRevision: "absent", rows: [] } },
        }));
        expect(deletion).toEqual({ ok: false, error: "resource_in_use" });
        const selected = await save(snapshot.credentialRevision, undefined, held.revision);
        expect(selected.ok).toBe(true);
        const selectedSnapshot = (await read()).json();
        expect(selected).toEqual({ ok: true, result: {
            applied: true, account: ref, credentialRevision: selectedSnapshot.credentialRevision,
        } });
        expect((await db.savedSecretResource.findUniqueOrThrow({ where: { id: resourceId } })).revision).toBe(held.revision);

        const replacementValue = "synthetic-replacement-fixture";
        const replaced = await save(selectedSnapshot.credentialRevision, replacementValue);
        const nextRead = await read();
        expect(nextRead.statusCode).toBe(200);
        const next = nextRead.json();
        expect(next.credentialRevision).not.toBe(snapshot.credentialRevision);
        expect(replaced).toEqual({ ok: true, result: {
            applied: true, account: ref, credentialRevision: next.credentialRevision,
        } });
        expect(await teamSource()).toMatchObject({ status: "current", directExportSupport: "supported" });
        expect(await save(snapshot.credentialRevision, undefined, held.revision + 1)).toMatchObject({
            ok: false, errorCode: "connect_credential_mutation_superseded",
        });
        const afterStale = await read();
        expect(afterStale.statusCode).toBe(200);
        const retained = afterStale.json();
        expect(retained.credentialRevision).toBe(next.credentialRevision);
        const retainedPayload = parseQualifiedConnectedAccountCredentialPlaintextV1({
            ref, authenticationModeId: "token", plaintext: retained.content.v,
        });
        expect(retainedPayload.secretRefs?.apiKey === secretRef && Object.keys(retainedPayload.values).length === 0).toBe(true);
        const rotated = await db.savedSecretResource.findUniqueOrThrow({ where: { id: resourceId } });
        expect(rotated.revision).toBe(held.revision + 1);
        const rotatedSource = await teamSource();
        expect(rotatedSource.status === "current" && rotatedSource.sourceVersion === runtimeSourceVersion(
            contribution.version, next.credentialRevision, rotated.revision,
        )).toBe(true);
        expect(await readSecretValueMatches(replacementValue)).toBe(true);
        expect(await save(next.credentialRevision, undefined, held.revision)).toMatchObject({
            ok: false, errorCode: "connect_saved_secret_changed",
        });
        const afterSecretConflict = await db.savedSecretResource.findUniqueOrThrow({ where: { id: resourceId } });
        expect((await read()).json().credentialRevision).toBe(next.credentialRevision);
        expect(afterSecretConflict.revision === rotated.revision && afterSecretConflict.storedContent === rotated.storedContent).toBe(true);

        // Simulate another admitted rotation after the Action has captured a revision.
        const request = { resourceId, expectedRevision: rotated.revision, displayName: "Token", kind: "apiKey" as const };
        const independent = await inTx(tx => updateSavedSecretResourceInTx(tx, {
            accountId, ...request, storedContent: storedContent("synthetic-independent-rotation"),
        }));
        expect(independent.ok).toBe(true);
        const write = {
            ref, authenticationModeId: "token", content: next.content, metadata: next.metadata,
            expectedCredentialRevision: next.credentialRevision, expectedConfigurationRevision: null,
            savedSecretResourceIds: [resourceId],
        };
        const staleSelection = await app.inject({ method: "POST", url: "/v4/connect/qualified/credential", payload: {
            ...write, savedSecretCustody: { selected: [{ resourceId, expectedRevision: rotated.revision }] },
        } });
        expect(staleSelection.statusCode).toBe(409);
        expect(staleSelection.json()).toEqual({ error: "connect_saved_secret_changed" });
        const rotation = {
            ...write,
            savedSecretCustody: { rotations: [{ ...request, storedContent: storedContent("synthetic-stale-rotation") }] },
        };
        const post = await app.inject({ method: "POST", url: "/v4/connect/qualified/credential", payload: rotation });
        expect(post.statusCode).toBe(409);
        expect(post.json()).toEqual({ error: "connect_saved_secret_changed" });
        expect((await read()).json().credentialRevision).toBe(next.credentialRevision);
        expect((await db.savedSecretResource.findUniqueOrThrow({ where: { id: resourceId } })).revision).toBe(rotated.revision + 1);
        expect(await readSecretValueMatches("synthetic-independent-rotation")).toBe(true);

        const denied = await app.inject({ method: "POST", url: "/v4/connect/qualified/credential",
            headers: { "x-test-authority": "automation" }, payload: rotation });
        expect(denied.statusCode).toBe(403);
        expect(denied.json()).toEqual({ error: "present_user_required" });

        retireDuringSeal = true;
        await replaceCurrent();
        await expectExportRefused();

        retireDuringSeal = false;
        current = true;
        await replaceCurrent();
        expect(await teamSource()).toMatchObject({ status: "current", directExportSupport: "supported" });
        provenance = undefined;
        await replaceCurrent();
        await expectExportRefused();

        provenance = contribution;
        await replaceCurrent();
        selectedMode = PluginConnectedAccountAuthenticationModeV2Schema.parse({ ...manualDeclaration, ...saveDeclaration });
        await replaceCurrent();
        await expectExportRefused();
    });

    it("registers the complete atomic V4 route family before capability advertisement", async () => {
        const registered: Array<readonly [string, string]> = [];
        const app = createTestApp();
        apps.push(app);
        app.addHook("onRoute", (route) => {
            if (!route.url.startsWith("/v4/connect/qualified/")) return;
            const methods = Array.isArray(route.method)
                ? route.method
                : [route.method];
            for (const method of methods) {
                // Explicit HEAD handlers are part of the contract; Fastify's
                // automatic GET aliases are intentionally omitted.
                if (method !== "HEAD" || Array.isArray(route.method)) registered.push([method, route.url]);
            }
        });

        connectRoutes(app);
        await app.ready();

        expect(app.hasRoute({ method: 'HEAD', url: '/v4/connect/qualified/provider-account-usage/history/document' })).toBe(true);
        expect(resolveConnectedServicesFeature(process.env).capabilities
            ?.connectedServices?.qualifiedAccounts?.protocolVersion).toBe(4);

        expect(
            registered.sort(([leftMethod, leftPath], [rightMethod, rightPath]) =>
                `${leftMethod} ${leftPath}`.localeCompare(
                    `${rightMethod} ${rightPath}`,
                )),
        ).toEqual(
            [...QUALIFIED_CONNECTED_ACCOUNT_V4_ROUTES].sort(
                ([leftMethod, leftPath], [rightMethod, rightPath]) =>
                    `${leftMethod} ${leftPath}`.localeCompare(
                        `${rightMethod} ${rightPath}`,
                    ),
            ),
        );
    });


    it("decodes one percent-encoded structured service query through the shared codec", async () => {
        await createCredential();
        const otherService = await mutateQualifiedConnectedServiceCredential({
            accountId,
            ref: { service: { ...service, localId: "another-service" }, accountId: ref.accountId },
            authenticationModeId: "token",
            expectedCredentialRevision: null,
            content: { t: "plain", v: { token: "other-service-secret" } },
            metadata: { scopes: [] },
        });
        expect(otherService.status).toBe("written");
        const app = createTestApp();
        apps.push(app);
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        await app.ready();
        const encodedService = encodeQualifiedConnectedAccountV4StructuredQueryValue(
            QualifiedConnectedAccountServiceRefSchema, service,
        );
        const response = await app.inject({
            method: "GET",
            url: `/v4/connect/qualified/accounts?service=${encodeURIComponent(encodedService)}`,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().service).toEqual(service);
        expect(response.json().accounts).toEqual([
            expect.objectContaining({ ref }),
        ]);
    });

    it.each([
        "service=%7B%22pluginId%22%3A%22example.connected-accounts%22%7D",
        "service=%7B%22pluginId%22%3A%22example.connected-accounts%22%2C%22localId%22%3A%22one%22%7D&service=%7B%22pluginId%22%3A%22example.connected-accounts%22%2C%22localId%22%3A%22two%22%7D",
    ])("rejects malformed or duplicate structured service queries", async (query) => {
        const app = createTestApp();
        apps.push(app);
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        await app.ready();
        const response = await app.inject({
            method: "GET", url: `/v4/connect/qualified/accounts?${query}`,
        });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid-params" });
    });

    it("validates and persists a strict structured credential mutation", async () => {
        const app = createTestApp();
        apps.push(app);
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        await app.ready();
        const mutation = {
            ref, authenticationModeId: "token",
            expectedCredentialRevision: null,
            content: { t: "plain", v: { token: "opaque" } },
            metadata: {},
        };
        const response = await app.inject({
            method: "POST", url: "/v4/connect/qualified/credential", payload: mutation,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
            success: true,
            credentialRevision: expect.any(String),
            configurationRevision: null,
        });
        await expect(readQualifiedConnectedServiceCredential({ accountId, ref })).resolves.toMatchObject({
            status: "resolved",
            credential: {
                credentialRevision: response.json().credentialRevision,
                authenticationModeId: "token",
                content: mutation.content,
                metadata: { scopes: [] },
            },
        });
    });

    it("reads an exact credential and account configuration through structured identity queries", async () => {
        const created = await createCredential(true);
        const target = { kind: "account" as const, ref };
        const app = createTestApp();
        apps.push(app);
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        await app.ready();
        const credentialQuery = encodeQualifiedConnectedAccountV4StructuredQueryValue(QualifiedConnectedAccountRefSchema, ref);
        const credentialResponse = await app.inject({
            method: "GET", url: `/v4/connect/qualified/credential?ref=${encodeURIComponent(credentialQuery)}`,
        });
        expect(credentialResponse.statusCode).toBe(200);
        expect(credentialResponse.json()).toEqual({
            ref, revisionSemantics: "revisioned",
            credentialRevision: created.credentialRevision,
            authenticationModeId: "token",
            configurationRevision: created.configurationRevision,
            content: { t: "plain", v: { token: "opaque" } },
            metadata: { scopes: [] },
        });
        const targetQuery = encodeQualifiedConnectedAccountV4StructuredQueryValue(QualifiedConnectedAccountConfigurationTargetV4Schema, target);
        const configurationResponse = await app.inject({
            method: "GET", url: `/v4/connect/qualified/configuration?target=${encodeURIComponent(targetQuery)}`,
        });
        expect(configurationResponse.statusCode).toBe(200);
        expect(configurationResponse.json()).toEqual({
            target, authenticationModeId: "token", revisionSemantics: "revisioned",
            credentialRevision: created.credentialRevision,
            configurationRevision: created.configurationRevision,
            configurationContent: { t: "plain", v: { region: "eu" } },
        });
    });


    it("keeps an absent credential on the V4 not-found path", async () => {
        const app = createTestApp();
        apps.push(app);
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        await app.ready();
        const credentialQuery = encodeQualifiedConnectedAccountV4StructuredQueryValue(QualifiedConnectedAccountRefSchema, ref);
        const response = await app.inject({
            method: "GET", url: `/v4/connect/qualified/credential?ref=${encodeURIComponent(credentialQuery)}`,
        });
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: "connect_credential_not_found" });
    });

    it("keeps an unsupported credential health mutation distinct from not found", async () => {
        const profileId = "retained-invalid-binding";
        const identity = resolveLegacyServiceAccountTokenIdentityFields({
            serviceId: "openai-codex", profileId, credentialKind: "oauth",
        });
        const retainedRef = {
            service: { pluginId: identity.servicePluginId, localId: identity.serviceLocalId },
            accountId: identity.connectedAccountId,
        };
        const credentialRevision = createConnectedServiceCredentialRevision();
        // This retained legacy vector is parseable but bound to the wrong service/profile.
        // Corrupt native at-rest ciphertext has a distinct HTTP500 fail-closed contract.
        const record = buildConnectedServiceCredentialRecord({
            now: 1_000, serviceId: "github", profileId: "another-profile", kind: "oauth",
            oauth: {
                accessToken: "retained-secret", refreshToken: "retained-refresh", idToken: null,
                scope: null, tokenType: "Bearer", providerAccountId: null, providerEmail: null,
            },
        });
        await db.serviceAccountToken.create({
            data: {
                accountId, vendor: "openai-codex", profileId, ...identity,
                token: Buffer.from(JSON.stringify(record), "utf8"),
                metadata: { v: 3, storage: "plain_json_v1", kind: "oauth", credentialRevision },
            },
        });
        const app = createTestApp();
        apps.push(app);
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        await app.ready();
        const response = await app.inject({
            method: "PATCH", url: "/v4/connect/qualified/credential/health",
            payload: {
                ref: retainedRef, expectedCredentialRevision: credentialRevision,
                expectedConfigurationRevision: null,
                health: { v: 1, status: "needs_reauth", reconnectRequired: true, providerErrorCode: "invalid_grant" },
            },
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({ error: "connect_credential_unsupported_format" });
        expect(response.body).not.toContain("retained-secret");
        expect(await db.serviceAccountToken.count({ where: { accountId } })).toBe(1);
    });

    it("maps credential health storage-mode mismatch to invalid params", async () => {
        const created = await createCredential();
        // A retained plain envelope cannot become readable E2EE content when Account mode changes.
        await db.account.update({
            where: { id: accountId },
            data: { ...createSignedAccountContentBinding(), encryptionMode: "e2ee" },
        });
        const app = createTestApp();
        apps.push(app);
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        await app.ready();
        const response = await app.inject({
            method: "PATCH", url: "/v4/connect/qualified/credential/health",
            payload: {
                ref, expectedCredentialRevision: created.credentialRevision,
                expectedConfigurationRevision: null,
                health: { v: 1, status: "needs_reauth", reconnectRequired: true, providerErrorCode: "invalid_grant" },
            },
        });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid-params" });
        expect(await db.serviceAccountToken.count({ where: { accountId } })).toBe(1);
    });

    it("replaces account configuration through the credential/configuration CAS owner", async () => {
        const created = await createCredential(true);
        const target = { kind: "account" as const, ref };
        const app = createTestApp();
        apps.push(app);
        registerQualifiedConnectedAccountCredentialRoutesV4(app);
        await app.ready();
        const patch = {
            target,
            expectedCredentialRevision: created.credentialRevision,
            expectedConfigurationRevision: created.configurationRevision,
            replacementContentEnvelope: { t: "plain" as const, v: { region: "us" } },
        };
        const response = await app.inject({
            method: "PATCH", url: "/v4/connect/qualified/configuration", payload: patch,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
            success: true, credentialRevision: created.credentialRevision,
            configurationRevision: expect.any(String),
        });
        expect(response.json().configurationRevision).not.toBe(created.configurationRevision);
        const targetQuery = encodeQualifiedConnectedAccountV4StructuredQueryValue(QualifiedConnectedAccountConfigurationTargetV4Schema, target);
        const read = await app.inject({
            method: "GET", url: `/v4/connect/qualified/configuration?target=${encodeURIComponent(targetQuery)}`,
        });
        expect(read.statusCode).toBe(200);
        expect(read.json()).toMatchObject({
            target, credentialRevision: created.credentialRevision,
            configurationRevision: response.json().configurationRevision,
            configurationContent: patch.replacementContentEnvelope,
        });
        const stale = await app.inject({
            method: "PATCH", url: "/v4/connect/qualified/configuration", payload: patch,
        });
        expect(stale.statusCode).toBe(409);
        const afterStale = await app.inject({
            method: "GET", url: `/v4/connect/qualified/configuration?target=${encodeURIComponent(targetQuery)}`,
        });
        expect(afterStale.json()).toEqual(read.json());
    });
});
