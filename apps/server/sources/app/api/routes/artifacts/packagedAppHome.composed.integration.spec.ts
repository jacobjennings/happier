import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { io as ioClient } from 'socket.io-client';
import tweetnacl from 'tweetnacl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    ArtifactHttpReadV1Schema, CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION,
    MACHINE_PLAIN_DATA_KEY_MARKER, buildAccountStoredContentCompatibilitySocketAuthV1, createActionExecutor,
    encodeBase64, encodePlainMachineStoredContent, signAccountContentKeyBindingV1,
} from '@happier-dev/protocol';
import { createMachineDataEncryptionKeyV1 } from '@happier-dev/protocol/machines/machineStoredContent';
import { openExternalActionResponseV2, sealExternalActionRequestV2 } from '@happier-dev/protocol/actions/externalActionEncryption';
import { EXTERNAL_ACTION_DAEMON_RPC_METHOD_V1, ExternalActionResponseEnvelopeV1Schema } from '@happier-dev/protocol/actions';
import { REGISTRY_ACTION_OUTPUT_SCHEMAS_V1 } from '@happier-dev/protocol/registries';
import { SOCKET_RPC_EVENTS } from '@happier-dev/protocol/socketRpc';
import { DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1, DeploymentEnvironmentContentV1Schema } from '@happier-dev/deployment-protocol';
import { createCliActionDeps } from '../../../../../../cli/src/session/actions/createCliActionDeps';
import { RpcHandlerManager } from '../../../../../../cli/src/api/rpc/RpcHandlerManager';
import { authorizeMachineRpcRequest, verifyMachineRpcAdmissionCurrent } from '../../../../../../cli/src/api/machine/machineRpcAuthorization';
import { runWithServerHttpBaseUrl } from '../../../../../../cli/src/api/client/serverHttpBaseUrl';
import { findCompiledActionCliCommand } from '../../../../../../cli/src/cli/actions/compiledCommands';
import { runCompiledActionCliCommand } from '../../../../../../cli/src/cli/actions/executeCommand';
import { buildCurrentAccountStoredContentCompatibilityHttpHeaders } from '../../../../../../cli/src/api/clientCompatibility/cliClientCompatibility';
import { auth } from '@/app/auth/auth';
import { getOrCreateServerIdentityId } from '@/app/serverIdentity/serverIdentity';
import { enableAuthentication } from '@/app/api/utils/enableAuthentication';
import { enableSchemaValidation } from '@/app/api/utils/enableSchemaValidation';
import { enableErrorHandlers } from '@/app/api/utils/enableErrorHandlers';
import { startSocket } from '@/app/api/socket';
import { registerExternalActionRoutes } from '../actions/registerExternalActionRoutes';
import { registerExternalActionRpcHandler } from '../../../../../../cli/src/rpc/handlers/externalAction';
import { createDaemonExternalActionTargetResolver } from '../../../../../../cli/src/daemon/externalActions/daemonExternalActionTargetResolver';
import { buildInstallationProofForMachine } from '../../../../../../cli/src/daemon/identity/proof';
import { createExternalActionAuthorizedRequestHeaders, mintExternalActionExecutionAuthorization,
    verifyExternalActionExecutionAuthorizationCurrent } from '../../../../../../cli/src/api/externalActionExecutionAuthorization';
import { prepareRequesterAccountActionContext } from '../../../../../../cli/src/daemon/sessionEncryption/requesterAccountActionProjection';
import { createCredentialedAccountArtifactStore } from '../../../../../../cli/src/api/artifacts/accountArtifactStore';
import { createCliRegistryHostV1 } from '../../../../../../cli/src/registries/createCliRegistryHost';
import { writeCommittedLocalPathPluginFixture } from '../../../../../../cli/src/plugins/store/state.testkit';
import { createPluginManifestV2Fixture } from '../../../../../../cli/src/plugins/testkit/manifestV2Fixture';
import { configuration } from '../../../../../../cli/src/configuration';
import type { Fastify as AppFastify } from '@/app/api/types';
import { accountRoutes } from '../account/accountRoutes';
import { artifactsRoutes } from './artifactsRoutes';
import { deploymentRoutes } from '../deployments/deploymentRoutes';
import { featuresRoutes } from '../features/featuresRoutes';
import { machinesRoutes } from '../machines/machinesRoutes';
import { eventRouter } from '@/app/events/eventRouter';
import { resolveServerFeaturePayload } from '@/app/features/catalog/resolveServerFeaturePayload';
import { serverFeatureRegistry } from '@/app/features/catalog/serverFeatureRegistry';
import { createLightSqliteHarness } from '@/testkit/lightSqliteHarness';
import { applyEnvValues, restoreEnv, snapshotEnv } from '@/testkit/env';
import type { StoredCredentials } from '../../../../../../cli/src/persistence';
import { encrypt } from '../../../../../../cli/src/api/encryption';
import { db, initDbMysql, initDbPglite, initDbPostgres, shutdownDbClient, shutdownDbPglite } from '@/storage/db';
import { applyLightDefaultEnv, ensureHandyMasterSecret } from '@/flavors/light/env';
import { initEncrypt } from '@/modules/encrypt';
import { initFilesLocalFromEnv, loadFiles } from '@/storage/blob/files';

const provider = process.env.HAPPIER_DB_PROVIDER ?? 'sqlite';

describe(`packaged app Home authority with ${provider}`, () => {
    let baseDir: string;
    let app: AppFastify;
    let origin: string;
    let closeDatabase: (() => Promise<void>) | undefined;
    const originalEnv = snapshotEnv();
    const context = { surface: 'cli', authority: 'present_user', bypassApprovals: true } as const;

    beforeAll(async () => {
        applyEnvValues({
            HAPPIER_FEATURE_ENCRYPTION__STORAGE_POLICY: 'optional',
            HAPPIER_FEATURE_E2EE__KEYLESS_ACCOUNTS_ENABLED: 'true',
        });
        if (provider === 'sqlite') {
            const harness = await createLightSqliteHarness({
                tempDirPrefix: 'happier-packaged-app-home-', initAuth: true, initEncrypt: true, initFiles: true,
            });
            baseDir = harness.baseDir;
            closeDatabase = harness.close;
        } else {
            if (provider === 'pglite') {
                const directory = process.env.HAPPIER_TEST_PGLITE_DATABASE_DIR;
                if (!directory || process.env.HAPPIER_SERVER_LIGHT_DB_DIR !== directory
                    || process.env.HAPPY_SERVER_LIGHT_DB_DIR !== directory) {
                    throw new Error('Use the disposable PGlite DB-contract directory');
                }
                await initDbPglite();
                closeDatabase = shutdownDbPglite;
            } else if (provider === 'postgres' || provider === 'mysql') {
                const disposableUrl = provider === 'postgres' ? process.env.HAPPIER_TEST_POSTGRES_DATABASE_URL
                    : process.env.HAPPIER_TEST_MYSQL_DATABASE_URL;
                if (!disposableUrl || process.env.DATABASE_URL !== disposableUrl) {
                    throw new Error('Use the disposable provider DB-contract harness');
                }
                if (provider === 'postgres') initDbPostgres();
                else await initDbMysql();
                closeDatabase = shutdownDbClient;
            } else {
                throw new Error(`Unexpected database provider: ${provider}`);
            }
            await db.$connect();
            baseDir = await mkdtemp(join(tmpdir(), 'happier-packaged-app-home-'));
            applyEnvValues({ HAPPIER_SERVER_LIGHT_DATA_DIR: baseDir, HAPPY_SERVER_LIGHT_DATA_DIR: baseDir,
                HAPPIER_SERVER_LIGHT_FILES_DIR: join(baseDir, 'files'), HAPPY_SERVER_LIGHT_FILES_DIR: join(baseDir, 'files') });
            applyLightDefaultEnv(process.env);
            await ensureHandyMasterSecret(process.env);
            await auth.init();
            await initEncrypt();
            initFilesLocalFromEnv(process.env);
            await loadFiles();
        }
        app = Fastify().withTypeProvider<ZodTypeProvider>();
        enableSchemaValidation(app);
        enableErrorHandlers(app);
        enableAuthentication(app);
        accountRoutes(app);
        artifactsRoutes(app);
        deploymentRoutes(app);
        featuresRoutes(app);
        machinesRoutes(app);
        startSocket(app);
        registerExternalActionRoutes(app);
        await app.listen({ port: 0, host: '127.0.0.1' });
        const address = app.server.address();
        if (!address || typeof address === 'string') throw new Error('Expected the HTTP listener');
        origin = `http://127.0.0.1:${address.port}`;
    }, 120_000);

    afterAll(async () => {
        try {
            await app?.close();
        } finally {
            eventRouter.clearIo();
            try {
                await closeDatabase?.();
            } finally {
                if (baseDir && provider !== 'sqlite') await rm(baseDir, { recursive: true, force: true });
                restoreEnv(originalEnv);
            }
        }
    });

    it.each(['plain', 'e2ee'] as const)('checks packaged apps through Home for a %s Account', async mode => {
        const serverId = await getOrCreateServerIdentityId();
        const signing = mode === 'e2ee' ? tweetnacl.sign.keyPair() : null;
        const content = signing ? tweetnacl.box.keyPair() : null;
        const signature = signing && content ? signAccountContentKeyBindingV1({
            accountSigningSecretKey: signing.secretKey, contentPublicKey: content.publicKey,
        }) : null;
        const account = await db.account.create({ data: {
            encryptionMode: mode,
            ...(signing && content && signature ? {
                publicKey: Buffer.from(signing.publicKey).toString('hex'),
                contentPublicKey: new Uint8Array(content.publicKey),
                contentPublicKeySig: new Uint8Array(signature),
            } : {}),
        } });
        const accountId = account.id;
        const token = await auth.createToken(accountId, undefined, { kind: 'account', authority: 'present_user' });
        const material = content ? { type: 'dataKey' as const, machineKey: content.secretKey } : null;
        const credentials: StoredCredentials = content && material
            ? { token, encryption: { ...material, publicKey: content.publicKey } }
            : { token, encryption: null };
        const machineKey = content && material ? createMachineDataEncryptionKeyV1({
            material, dataKeyPublicKey: content.publicKey, randomBytes: tweetnacl.randomBytes,
        }) : null;
        const machineId = randomUUID(), installationId = randomUUID();
        const installation = tweetnacl.sign.keyPair();
        const identity = { version: 1 as const, installationId, createdAt: Date.now(),
            publicKey: encodeBase64(installation.publicKey, 'base64url'), privateKey: encodeBase64(installation.secretKey, 'base64url') };
        const socketProof = buildInstallationProofForMachine({ identity, machineId, token });
        const registrationProof = content
            ? buildInstallationProofForMachine({ identity, machineId, token, contentPublicKey: content.publicKey })
            : socketProof;
        const headers = { authorization: `Bearer ${token}`, ...buildCurrentAccountStoredContentCompatibilityHttpHeaders() };
        const metadata = { host: 'catalog-supplier', platform: process.platform, arch: process.arch,
            homeDir: tmpdir(), happyCliVersion: '0.3.0' };
        const registered = await app.inject({ method: 'POST', url: '/v1/machines', headers,
            payload: { id: machineId, installationId, installationPublicKey: registrationProof.installationPublicKey,
                installationProof: registrationProof.installationProof,
                ...(machineKey && content && signature ? {
                    dataEncryptionKey: encodeBase64(machineKey.dataEncryptionKey, 'base64'),
                    metadata: encodeBase64(encrypt(machineKey.encryptionKey, 'dataKey', metadata), 'base64'),
                    contentPublicKey: encodeBase64(content.publicKey, 'base64'),
                    contentPublicKeySig: encodeBase64(signature, 'base64'),
                    contentPublicKeyFingerprint: registrationProof.contentPublicKeyFingerprint,
                } : { dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER, metadata: encodePlainMachineStoredContent(metadata) }) } });
        expect(registered.statusCode, registered.body).toBe(200);
        await db.machine.update({ where: { id: machineId }, data: { active: true, lastActiveAt: new Date(),
            operationProtocolCapabilitiesRevision: 1,
            operationProtocolCapabilities: { externalActionExecutionAuthorization: { protocolVersions: [1] } } } });

        const pluginId = `fixture.home-catalog-${mode}`, sourceId = `${pluginId}/apps`;
        const root = await mkdtemp(join(baseDir, 'packaged-app-'));
        const manifestPath = join(root, '.happier-plugin/plugin.json');
        await mkdir(dirname(manifestPath));
        await writeFile(join(root, 'daemon.mjs'), 'export function activate() { throw new Error("read-only catalog"); }');
        const manifest = createPluginManifestV2Fixture({ id: pluginId, contributes: { registrySources: [
            { id: 'apps', title: 'Packaged apps', format: 'happier-catalog', kinds: ['app'], packageContent: { path: 'apps.json' } },
        ] } });
        const compose = { document: 'services:\n  web:\n    image: nginx:1\n', profiles: [], services: ['web'] };
        const template = { schemaVersion: 1, title: 'Fixture App', compose, variables: [], generatedSecrets: [], domains: [], volumes: [] };
        const writeCatalog = async (version: string, apps: readonly unknown[]) => {
            await writeFile(manifestPath, JSON.stringify({ ...manifest, version }));
            await writeFile(join(root, 'apps.json'), JSON.stringify({ schemaVersion: 1, apps }));
            await writeCommittedLocalPathPluginFixture({ happyHomeDir: configuration.happyHomeDir, pluginId, sourceRootPath: root, plugin: {
                source: { kind: 'path', locator: root, trustPolicy: 'local_trusted', installPolicy: 'link', resolvedPath: root, manifestPath },
                compatibility: { status: 'compatible', diagnostics: [] },
                install: { mode: 'link', manifestVersion: version, installedPath: null },
                state: { enabled: true },
            } });
        };
        const createExecutor = (operationContext?: Parameters<typeof createCliActionDeps>[0]['savedSecretOperationContext']) =>
            createActionExecutor(createCliActionDeps({ token, credentials, serverId, serverIdentityId: serverId,
                serverHttpBaseUrl: origin, sessionId: '', mode: 'plain', ctx: null,
                savedSecretOperationContext: operationContext,
                resolveServerFeaturesSnapshot: () => ({ status: 'ready', provenance: 'authenticated',
                    features: resolveServerFeaturePayload(process.env, serverFeatureRegistry) }) }));
        const actionId = 'registries.updates.check';
        const checkOutput = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1[actionId];
        const target = { kind: 'machine', machineId } as const;
        const manager = new RpcHandlerManager({ scopePrefix: machineId, localMachineId: machineId,
            ...(machineKey ? { encryptionMode: 'e2ee', encryptionKey: machineKey.encryptionKey, encryptionVariant: machineKey.encryptionVariant }
                : { encryptionMode: 'plain' }),
            authorizeRequest: request => authorizeMachineRpcRequest(request, { machineId,
                resolveCustodianAccountId: async () => accountId, resolveInstallationId: () => installationId,
                verifyMachineAdmission: input => verifyMachineRpcAdmissionCurrent({ ...input,
                    privateKey: installation.secretKey, daemonToken: token, serverHttpBaseUrl: origin }),
            }) });
        registerExternalActionRpcHandler(manager, { machineId, currentServerId: serverId, currentServerHttpBaseUrl: origin,
            resolveAccountId: async () => accountId, resolveInstallationId: () => installationId,
            externalActionMachineRequestPrivateKey: installation.secretKey,
            verifyExecutionAuthorization: input => verifyExternalActionExecutionAuthorizationCurrent({ ...input,
                privateKey: installation.secretKey, installationId, serverHttpBaseUrl: origin }),
            prepareRequesterAccountContext: ({ authorization, signal }) => prepareRequesterAccountActionContext({
                authorization, purpose: { kind: 'external_action' }, machineId, installationId,
                installationPrivateKey: installation.secretKey, serverId, serverIdentityId: serverId, serverHttpBaseUrl: origin,
                ownCredentials: credentials, signal, isCurrent: async () => !signal?.aborted,
                isCustodyCurrent: async () => !signal?.aborted,
                createExecutor: requester => createExecutor(requester.savedSecretOperationContext),
            }),
            resolveTarget: createDaemonExternalActionTargetResolver({ credentials, serverApiUrl: origin }),
            executor: createExecutor(),
        });
        const daemon = ioClient(origin, { path: '/v1/updates/', transports: ['websocket'], autoConnect: false,
            reconnection: false, auth: { token, clientType: 'machine-scoped', machineId, installationId,
                installationPublicKey: socketProof.installationPublicKey, installationProof: socketProof.installationProof,
                ...buildAccountStoredContentCompatibilitySocketAuthV1(CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION) } });
        daemon.on(SOCKET_RPC_EVENTS.REQUEST, (request, acknowledge) => {
            void runWithServerHttpBaseUrl(origin, () => manager.handleRequest(request)).then(acknowledge);
        });
        daemon.on('connect', () => manager.onSocketConnect(daemon));
        daemon.on('disconnect', () => manager.onSocketDisconnect());
        try {
            await new Promise<void>((resolve, reject) => {
                daemon.once('connect', resolve);
                daemon.once('connect_error', reject);
                daemon.connect();
            });
            expect(await manager.waitForRegisteredHandlers([EXTERNAL_ACTION_DAEMON_RPC_METHOD_V1], {
                timeoutMs: 60_000,
            })).toEqual({ status: 'ready' });
            const labels = ['steady', 'changed', 'removed'];
            await writeCatalog('1.0.0', labels.map(itemId => ({ itemId, app: template })));
            const artifacts = createCredentialedAccountArtifactStore(credentials);
            const project = await db.projectSource.create({ data: { name: 'Catalog fixture',
                repository: {
                    provider: { id: 'happier.scm.forge.github/github', kind: 'github', displayName: 'GitHub', baseUrl: 'https://github.com' },
                    repository: { nameWithOwner: 'fixture/apps', cloneUrl: 'https://github.com/fixture/apps.git', visibility: 'private' },
                    protocol: 'https',
                }, audience: [], attachments: [], createdByAccountId: accountId, ownerAccountId: accountId } });
            const registry = runWithServerHttpBaseUrl(origin, () => createCliRegistryHostV1({ credentials }));
            const rows = [];
            for (const itemId of labels) {
                const { item } = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
                    await runWithServerHttpBaseUrl(origin, () => registry.execute('registries.items.read', { kind: 'app', sourceId, itemId })));
                if (item.payload.kind !== 'app' || item.payload.state !== 'ready') throw new Error('Expected an installed app pin');
                const definition = { kind: 'stored', contentRevision: 1, composeDigest: `sha256:${'0'.repeat(64)}` } as const;
                const content = DeploymentEnvironmentContentV1Schema.parse({ name: itemId, retainPreviousDeployments: 1,
                    definition: { ...definition, ...compose }, bindings: [],
                    template: { definition, services: compose.services,
                        templateRef: { sourceId, itemId, version: item.summary.version, ref: item.payload.ref } },
                });
                const artifact = await runWithServerHttpBaseUrl(origin, () => artifacts.create({
                    header: { kind: DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1, title: itemId }, body: JSON.stringify(content),
                }));
                rows.push(await db.deploymentEnvironment.create({ data: { projectSourceId: project.id, createdByAccountId: accountId,
                    controllerMachineId: machineId, purpose: 'standard', protection: 'nonProduction', deployerMode: 'managers',
                    contentArtifactId: artifact.artifactId, contentHeaderVersion: artifact.revision.headerVersion,
                    contentBodyVersion: artifact.revision.bodyVersion } }));
            }
            await writeCatalog('1.1.0', [{ itemId: 'steady', app: template }, { itemId: 'changed', app: { ...template, title: 'Changed' } }]);
            const environments = rows.map(row => ({ environmentId: row.id, expectedRevision: row.revision }));
            const input = { kind: 'app', environments } as const;
            const expected = rows.map((row, index) => [row.id, ['current', 'update_available', 'removed_from_source'][index]]);
            const assertPayload = (result: unknown) =>
                expect(checkOutput.parse(result).results.map(row => [row.key, row.upstream.state])).toEqual(expected);
            const cli = runWithServerHttpBaseUrl(origin, () => createExecutor());
            const command = findCompiledActionCliCommand(['registries', 'updates', 'check']);
            if (!command) throw new Error('Expected compiled registry update CLI command');
            const exitCode = process.exitCode;
            let stdout = '';
            const capture = vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encodingOrCallback, callback) => {
                stdout += String(chunk);
                const completed = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
                completed?.();
                return true;
            });
            try {
                process.exitCode = 0;
                await runCompiledActionCliCommand({ command, argv: ['registries', 'updates', 'check',
                    '--input-json', JSON.stringify(input), '--server-id', serverId, '--json'], deps: {
                    readCredentialsForServerIdFn: async id => id === serverId ? credentials : null,
                    getServerProfileFn: async id => ({ id, name: 'Test Home', serverUrl: origin, webappUrl: origin,
                        createdAt: 0, updatedAt: 0, lastUsedAt: 0 }),
                } });
                expect(process.exitCode).toBe(0);
                const envelope: unknown = JSON.parse(stdout.trim());
                expect(envelope).toMatchObject({ ok: true });
                if (!envelope || typeof envelope !== 'object' || !('data' in envelope)) throw new Error('Expected CLI results');
                assertPayload(envelope.data);
            } finally {
                capture.mockRestore();
                process.exitCode = exitCode;
            }
            const bind = (requestId = randomUUID()) => ({ serverIdentityId: serverId, accountId, actionId, requestId, target,
                authentication: { kind: 'account' as const, tokenEpoch: account.tokenEpoch } });
            const seal = (binding: ReturnType<typeof bind>, selection: typeof environments) => {
                const selected = { kind: 'app', environments: selection } as const;
                return material ? sealExternalActionRequestV2({
                    binding, input: selected, material, randomBytes: tweetnacl.randomBytes,
                }) : { v: 1 as const, requestId: binding.requestId, target, input: selected };
            };
            const send = (payload: ReturnType<typeof seal>) =>
                app.inject({ method: 'POST', url: `/v1/actions/${actionId}`, headers, payload });
            const binding = bind();
            const envelope = seal(binding, environments);
            const response = await send(envelope);
            expect(response.statusCode, response.body).toBe(200);
            const execution = envelope.v === 2 && material
                ? openExternalActionResponseV2({ envelope: response.json(), binding, material, request: envelope })
                : ExternalActionResponseEnvelopeV1Schema.parse(response.json()).execution;
            expect(execution, JSON.stringify(execution)).toMatchObject({ ok: true });
            if (!execution?.ok) throw new Error('Expected Account Machine Action results');
            assertPayload(execution.result);

            if (material) {
                const mismatchedBinding = bind();
                const protectedRequest = sealExternalActionRequestV2({
                    binding: mismatchedBinding, input, material, randomBytes: tweetnacl.randomBytes,
                });
                const otherSelection = sealExternalActionRequestV2({
                    binding: mismatchedBinding, input: { kind: 'app', environments: environments.slice(1) },
                    material, randomBytes: tweetnacl.randomBytes,
                });
                const registryAppUpdateAdmission = otherSelection.registryAppUpdateAdmission;
                if (!registryAppUpdateAdmission) throw new Error('Expected a Home-readable Environment selection');
                const refused = await send({ ...protectedRequest, registryAppUpdateAdmission });
                expect(refused.statusCode, refused.body).toBe(400);
                expect(refused.json()).toEqual({ error: 'invalid_request', code: 'invalid_encrypted_envelope',
                    requestId: mismatchedBinding.requestId });
            }

            const issue = async (selection: typeof environments) => {
                const issued = await mintExternalActionExecutionAuthorization({ actionId, machineId, pat: token, serverHttpBaseUrl: origin,
                    envelope: seal(bind(), selection) });
                if (!issued.ok) throw new Error(issued.code);
                return issued.authorization;
            };
            const [first, unrelated] = rows;
            if (!first || !unrelated) throw new Error('Expected two distinct Environment pins');
            const environmentPath = (id: string) => `/v1/deployments/environments/${id}?serverId=${serverId}`;
            const signedGet = (authorization: Awaited<ReturnType<typeof issue>>, path: string, effectActionId = actionId as string) =>
                app.inject({ method: 'GET', url: path, headers: createExternalActionAuthorizedRequestHeaders({
                    authorization, effectActionId, target, method: 'GET', path, installationId, privateKey: installation.secretKey,
                }) });
            const selected = await issue([environments[0]!]);
            expect((await signedGet(selected, environmentPath(first.id), 'deployments.environments.get')).statusCode).toBe(200);
            expect((await signedGet(selected, environmentPath(unrelated.id), 'deployments.environments.get')).statusCode).toBe(404);
            const admittedArtifact = await signedGet(selected, `/v1/artifacts/${first.contentArtifactId}`);
            expect(admittedArtifact.statusCode, admittedArtifact.body).toBe(200);
            expect(ArtifactHttpReadV1Schema.parse(admittedArtifact.json())).toMatchObject({
                id: first.contentArtifactId, encryptionMode: mode,
                headerVersion: first.contentHeaderVersion, bodyVersion: first.contentBodyVersion,
            });
            expect((await signedGet(selected, `/v1/artifacts/${unrelated.contentArtifactId}`)).statusCode).toBe(404);
            const staleSelection = [{ environmentId: first.id, expectedRevision: first.revision + 1 }];
            const staleCli = await runWithServerHttpBaseUrl(origin,
                () => cli.execute(actionId, { kind: 'app', environments: staleSelection }, context));
            expect(staleCli).toMatchObject({ ok: false, errorCode: 'deployment_conflict' });
            const stale = await issue(staleSelection);
            expect((await signedGet(stale, environmentPath(first.id), 'deployments.environments.get')).json())
                .toMatchObject({ ok: false, error: 'deployment_conflict' });
            expect((await signedGet(stale, `/v1/artifacts/${first.contentArtifactId}`)).statusCode).toBe(404);

            const mismatched = await db.deploymentEnvironment.update({ where: { id: unrelated.id }, data: {
                revision: { increment: 1 }, contentBodyVersion: { increment: 1 },
            } });
            const currentEnvironment = await issue([{ environmentId: mismatched.id, expectedRevision: mismatched.revision }]);
            expect((await signedGet(currentEnvironment, environmentPath(mismatched.id), 'deployments.environments.get')).statusCode).toBe(200);
            expect((await app.inject({ method: 'GET', url: `/v1/artifacts/${mismatched.contentArtifactId}`, headers })).statusCode).toBe(200);
            expect((await signedGet(currentEnvironment, `/v1/artifacts/${mismatched.contentArtifactId}`)).statusCode).toBe(404);

            const outsider = await db.account.create({ data: { encryptionMode: 'plain' } });
            await db.projectSource.update({ where: { id: project.id }, data: { ownerAccountId: outsider.id } });
            expect((await app.inject({ method: 'GET', url: environmentPath(first.id), headers })).statusCode).toBe(404);
            expect((await app.inject({ method: 'GET', url: `/v1/artifacts/${first.contentArtifactId}`, headers })).statusCode).toBe(200);
            expect((await signedGet(selected, environmentPath(first.id), 'deployments.environments.get')).statusCode).toBe(404);
            expect((await signedGet(selected, `/v1/artifacts/${first.contentArtifactId}`)).statusCode).toBe(404);
            expect(await db.deployment.count({ where: { environmentId: { in: rows.map(row => row.id) } } })).toBe(0);
        } finally {
            daemon.close();
        }
    }, 120_000);
});
