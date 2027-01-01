import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { io as ioClient } from 'socket.io-client';
import tweetnacl from 'tweetnacl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
    buildAccountStoredContentCompatibilitySocketAuthV1, createActionExecutor,
    CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION, encodeBase64, encodePlainMachineStoredContent, MACHINE_PLAIN_DATA_KEY_MARKER,
} from '@happier-dev/protocol';
import { DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1 } from '@happier-dev/deployment-protocol';
import { EXTERNAL_ACTION_DAEMON_RPC_METHOD_V1, ExternalActionResponseEnvelopeV1Schema } from '@happier-dev/protocol/actions';
import { ActionsSettingsV1Schema } from '@happier-dev/protocol/actions/actionSettings';
import { ExternalActionRequestEnvelopeV1Schema } from '@happier-dev/protocol/actions/externalActionApi';
import { signMachineInstallationProof } from '@happier-dev/protocol/machines/identity/installationIdentity';
import { MachinePublishedMetadataV1Schema } from '@happier-dev/protocol/machines/machinePublishedContentV1';
import { ProjectSourcesReadOutputV1Schema } from '@happier-dev/protocol/projects/sources/projectSourceV1';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { sealExternalActionRequesterAccountContextV1 } from '@happier-dev/protocol/sessions/creation/sessionRequesterBootstrapV1';
import { SOCKET_RPC_EVENTS } from '@happier-dev/protocol/socketRpc';

import { auth } from '@/app/auth/auth';
import { eventRouter } from '@/app/events/eventRouter';
import { resolveServerFeaturePayload } from '@/app/features/catalog/resolveServerFeaturePayload';
import { serverFeatureRegistry } from '@/app/features/catalog/serverFeatureRegistry';
import { getOrCreateServerIdentityId } from '@/app/serverIdentity/serverIdentity';
import { startSocket } from '@/app/api/socket';
import { enableAuthentication } from '@/app/api/utils/enableAuthentication';
import { enableErrorHandlers } from '@/app/api/utils/enableErrorHandlers';
import { enableSchemaValidation } from '@/app/api/utils/enableSchemaValidation';
import { db } from '@/storage/db';
import { createLightSqliteHarness, type LightSqliteHarness } from '@/testkit/lightSqliteHarness';
import type { Fastify as AppFastify } from '../../types';
import { accountRoutes } from '../account/accountRoutes';
import { registerExternalActionRoutes } from '../actions/registerExternalActionRoutes';
import { artifactsRoutes } from '../artifacts/artifactsRoutes';
import { changesRoutes } from '../changes/changesRoutes';
import { machinesRoutes } from '../machines/machinesRoutes';
import { projectSourceRoutes } from '../projects/projectSourceRoutes';
import { deploymentRoutes } from './deploymentRoutes';

import { createCredentialedAccountArtifactStore } from '../../../../../../cli/src/api/artifacts/accountArtifactStore';
import { buildCurrentAccountStoredContentCompatibilityHttpHeaders } from '../../../../../../cli/src/api/clientCompatibility/cliClientCompatibility';
import { runWithServerHttpBaseUrl } from '../../../../../../cli/src/api/client/serverHttpBaseUrl';
import { mintExternalActionExecutionAuthorization, verifyExternalActionExecutionAuthorizationCurrent } from '../../../../../../cli/src/api/externalActionExecutionAuthorization';
import { authorizeMachineRpcRequest, verifyMachineRpcAdmissionCurrent } from '../../../../../../cli/src/api/machine/machineRpcAuthorization';
import { RpcHandlerManager } from '../../../../../../cli/src/api/rpc/RpcHandlerManager';
import { createDaemonExternalActionTargetResolver } from '../../../../../../cli/src/daemon/externalActions/daemonExternalActionTargetResolver';
import { prepareRequesterAccountActionContext } from '../../../../../../cli/src/daemon/sessionEncryption/requesterAccountActionProjection';
import { pluginReloadController } from '../../../../../../cli/src/plugins/runtime/reload/singleton';
import { resolveExecutablePluginRuntimeRegistry } from '../../../../../../cli/src/plugins/runtime/resolveExecutablePluginRuntimeRegistry';
import { registerDaemonContributionRegistryProjectionHandler } from '../../../../../../cli/src/rpc/handlers/daemonContributionRegistryProjection';
import { registerExternalActionRpcHandler } from '../../../../../../cli/src/rpc/handlers/externalAction';
import { createCliActionDeps } from '../../../../../../cli/src/session/actions/createCliActionDeps';

describe('Environment log watch access through Home and the daemon', () => {
    let harness: LightSqliteHarness;
    let app: AppFastify;
    let origin: string;
    let accountId: string;
    let token: string;
    let observeEnvironmentRead: ((url: string, accountId: string, status: number) => void) | undefined;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({ tempDirPrefix: 'happier-environment-log-access-', initAuth: true,
            initEncrypt: true, initFiles: true, env: {
                HAPPIER_FEATURE_ENCRYPTION__STORAGE_POLICY: 'optional',
                HAPPIER_FEATURE_E2EE__KEYLESS_ACCOUNTS_ENABLED: 'true',
            } });
        const account = await db.account.create({ data: { encryptionMode: 'plain' } });
        accountId = account.id;
        token = await auth.createToken(accountId, undefined, { kind: 'account', authority: 'present_user' });
        app = Fastify().withTypeProvider<ZodTypeProvider>();
        enableSchemaValidation(app);
        enableErrorHandlers(app);
        enableAuthentication(app);
        app.addHook('onResponse', async (request, reply) => {
            if (request.method === 'GET') observeEnvironmentRead?.(request.url, request.userId, reply.statusCode);
        });
        accountRoutes(app);
        artifactsRoutes(app);
        changesRoutes(app);
        deploymentRoutes(app);
        machinesRoutes(app);
        projectSourceRoutes(app);
        startSocket(app);
        registerExternalActionRoutes(app);
        await app.listen({ port: 0, host: '127.0.0.1' });
        const address = app.server.address();
        if (!address || typeof address === 'string') throw new Error('Expected the HTTP listener');
        origin = `http://127.0.0.1:${address.port}`;
    }, 120_000);

    afterAll(async () => {
        try { await app?.close(); } finally { eventRouter.clearIo(); await harness?.close(); }
    });

    it('preserves authorized native Environment log watches across Home audience changes', async () => {
        const serverId = await getOrCreateServerIdentityId();
        const machineId = randomUUID(), installationId = randomUUID();
        const installation = tweetnacl.sign.keyPair();
        const ownerHeaders = { authorization: `Bearer ${token}`, ...buildCurrentAccountStoredContentCompatibilityHttpHeaders() };
        const installationProof = signMachineInstallationProof({ payload: { version: 1, machineId, installationId, accountId },
            privateKey: installation.secretKey });
        const registered = await app.inject({ method: 'POST', url: '/v1/machines', headers: ownerHeaders,
            payload: { id: machineId, installationId, installationPublicKey: encodeBase64(installation.publicKey, 'base64url'),
                installationProof, dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER,
                metadata: encodePlainMachineStoredContent(MachinePublishedMetadataV1Schema.parse({
                    host: 'log-supplier', platform: process.platform, arch: process.arch,
                    homeDir: tmpdir(), happyHomeDir: harness.baseDir, happyCliVersion: '0.3.0',
                })) } });
        expect(registered.statusCode, registered.body).toBe(200);
        await db.machine.update({ where: { id: machineId }, data: { active: true, lastActiveAt: new Date(),
            operationProtocolCapabilitiesRevision: 1,
            operationProtocolCapabilities: { externalActionExecutionAuthorization: { protocolVersions: [1] } } } });

        const createPeer = async () => {
            const peer = await db.account.create({ data: { encryptionMode: 'plain' } });
            await db.machineAccountGrant.create({ data: { machineId, accountId: peer.id, accessLevel: 'view', createdByAccountId: accountId } });
            return { id: peer.id, token: await auth.createToken(peer.id, undefined, { kind: 'account', authority: 'present_user' }) };
        };
        const [withdrawn, retained] = await Promise.all([createPeer(), createPeer()]);
        const grant = (peer: typeof retained) => ({ principal: { kind: 'account' as const, accountId: peer.id }, level: 'view' as const });
        const audience = [grant(withdrawn), grant(retained)];
        const project = await db.projectSource.create({ data: { name: 'Log fixture', createdByAccountId: accountId, ownerAccountId: accountId, audience, attachments: [],
            repository: {
                provider: { id: 'happier.scm.forge.github/github', kind: 'github', displayName: 'GitHub', baseUrl: 'https://github.com' },
                repository: { nameWithOwner: 'fixture/logs', cloneUrl: 'https://github.com/fixture/logs.git', visibility: 'private' },
            } } });
        const ownerCredentials = { token, encryption: null } as const;
        const artifact = await runWithServerHttpBaseUrl(origin, () => createCredentialedAccountArtifactStore(ownerCredentials).create({
            header: { kind: DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1, title: 'Log fixture' }, body: '{}',
        }));
        const environment = await db.deploymentEnvironment.create({ data: { projectSourceId: project.id, createdByAccountId: accountId,
            controllerMachineId: machineId, purpose: 'standard', protection: 'nonProduction', deployerMode: 'managers',
            contentArtifactId: artifact.artifactId, contentHeaderVersion: artifact.revision.headerVersion,
            contentBodyVersion: artifact.revision.bodyVersion } });
        const patch = async (revision: number, change: { name?: string; audience?: typeof audience }) => {
            const response = await app.inject({ method: 'PATCH', url: `/v1/projects/sources/${project.id}`, headers: ownerHeaders,
                payload: { serverId, sourceId: project.id, expectedRevision: revision, patch: change } });
            expect(response.statusCode, response.body).toBe(200);
            return ProjectSourcesReadOutputV1Schema.parse(response.json());
        };

        const logPath = `/v1/deployments/environments/${environment.id}`;
        const reads = new Map<string, number>();
        observeEnvironmentRead = (url, actor, status) => {
            if (url.split('?')[0] === logPath && status === 200) reads.set(actor, (reads.get(actor) ?? 0) + 1);
        };
        const page = (text: string) => ({ kind: 'page' as const, page: { sourceRevision: 'stdout', text, nextCursor: null, truncated: false } });
        const producers: { emit: (value: ReturnType<typeof page>) => void; dispose: () => void }[] = [];
        const registry = await resolveExecutablePluginRuntimeRegistry({ happyHomeDir: harness.baseDir, pluginIds: [] });
        const registryLease = await pluginReloadController.acquireRuntimeRegistry({ resolveRuntimeRegistry: async () => registry });
        const daemon = ioClient(origin, { path: '/v1/updates/', transports: ['websocket'], autoConnect: false,
            reconnection: false, auth: { token, clientType: 'machine-scoped', machineId, installationId,
                installationPublicKey: encodeBase64(installation.publicKey, 'base64url'), installationProof,
                ...buildAccountStoredContentCompatibilitySocketAuthV1(CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION) } });
        try {
            const environmentId = environment.id, environmentInstanceId = `${environmentId}-fixture`, deploymentId = 'logs-fixture';
            const serviceId = `${environmentInstanceId}/web`;
            const running = { phase: 'running', readiness: 'not_reported', endpoint: null } as const;
            const service = await registryLease.registry.projectManagedServices.superviseProject({ kind: 'environment', serverId, machineId,
                environmentId, environmentInstanceId, deploymentId, serviceId, composeService: 'web',
                specIdentity: deploymentId, isCurrent: () => true,
                release: { environmentId, environmentInstanceId, deploymentId, machineId, installationId, rootPath: harness.baseDir,
                    manifestFingerprint: 'log-fixture', assertCurrent: async () => {}, commit: async () => {}, abort: async () => {} },
                nativeEffects: { keys: [{ kind: 'composeProject', dockerEndpoint: 'fixture-engine', projectName: environmentInstanceId }] },
                releaseObservation: async () => {},
                // Replace only the native engine's log and process observation ports.
                processSpec: { mode: { kind: 'native', observationOnly: true, builtinLifecycle: {
                    inspect: async () => running, observe: async () => ({ async dispose() {} }),
                    stop: async () => ({ ...running, phase: 'stopped' }),
                    async logs(request) {
                        if (request.kind === 'read') return page('first line');
                        const producer = { emit: request.emit, dispose: vi.fn() };
                        producers.push(producer);
                        return producer;
                    },
                } } },
            });
            const actionId = 'machines.services.logs.read';
            const target = { kind: 'machine', machineId } as const;
            const input = { serverId, machineId, serviceId };
            const resource = { hostRead: 'machines.services.logs', input, sourceRevision: 'stdout',
                expectedGeneration: service.instanceId } as const;
            const settings = ActionsSettingsV1Schema.parse({ v: 1, scopedApprovalPreferences: [
                { actionId, scope: { kind: 'environment', environmentId }, approvalRequiredSurfaces: [], approvalWaivedSurfaces: ['ui', 'cli'] },
                { actionId, scope: { kind: 'machine', machineId }, approvalRequiredSurfaces: [], approvalWaivedSurfaces: ['ui', 'cli'] },
            ] });
            const createExecutor = (credentials: typeof ownerCredentials) => {
                const executor = createActionExecutor(createCliActionDeps({
                    token: credentials.token, credentials, serverId, serverIdentityId: serverId, serverHttpBaseUrl: origin,
                    sessionId: '', mode: 'plain', ctx: null, machineActionDirectTargetTransport: {
                        machineId, invoke: async () => { throw new Error('Unexpected secondary Machine RPC'); },
                    },
                    resolveServerFeaturesSnapshot: () => ({ status: 'ready', provenance: 'authenticated',
                        features: resolveServerFeaturePayload(process.env, serverFeatureRegistry) }),
                }));
                return { execute: (...[id, args, ctx]: Parameters<typeof executor.execute>) =>
                    executor.execute(id, args, { ...ctx, actionsSettings: settings }) };
            };
            const manager = new RpcHandlerManager({ scopePrefix: machineId, localMachineId: machineId, encryptionMode: 'plain',
                authorizeRequest: request => authorizeMachineRpcRequest(request, { machineId,
                    resolveCustodianAccountId: async () => accountId, resolveInstallationId: () => installationId,
                    verifyMachineAdmission: admission => verifyMachineRpcAdmissionCurrent({ ...admission,
                        privateKey: installation.secretKey, daemonToken: token, serverHttpBaseUrl: origin }),
                }) });
            registerDaemonContributionRegistryProjectionHandler(manager);
            registerExternalActionRpcHandler(manager, { machineId, currentServerId: serverId, currentServerHttpBaseUrl: origin,
                resolveAccountId: async () => accountId, resolveInstallationId: () => installationId,
                externalActionMachineRequestPrivateKey: installation.secretKey,
                verifyExecutionAuthorization: request => verifyExternalActionExecutionAuthorizationCurrent({ ...request,
                    privateKey: installation.secretKey, installationId, serverHttpBaseUrl: origin }),
                prepareRequesterAccountContext: ({ authorization, signal }) => prepareRequesterAccountActionContext({
                    authorization, purpose: { kind: 'external_action' }, machineId, installationId,
                    installationPrivateKey: installation.secretKey, serverId, serverIdentityId: serverId, serverHttpBaseUrl: origin,
                    ownCredentials: ownerCredentials, signal, isCurrent: async () => !signal?.aborted,
                    isCustodyCurrent: async () => !signal?.aborted,
                    createExecutor: requester => createExecutor({ token: requester.credentials.token, encryption: null }),
                }),
                resolveTarget: createDaemonExternalActionTargetResolver({ credentials: ownerCredentials, serverApiUrl: origin }),
                executor: createExecutor(ownerCredentials),
                invokeResource: (method, raw, context) => manager.invokeLocal(method, raw, { rpcContext: context, signal: context.signal }),
            });
            daemon.on(SOCKET_RPC_EVENTS.REQUEST, (request, acknowledge) => {
                void runWithServerHttpBaseUrl(origin, () => manager.handleRequest(request)).then(acknowledge);
            });
            daemon.on('connect', () => manager.onSocketConnect(daemon));
            daemon.on('disconnect', () => manager.onSocketDisconnect());
            await new Promise<void>((resolve, reject) => {
                daemon.once('connect', resolve);
                daemon.once('connect_error', reject);
                daemon.connect();
            });
            expect(await manager.waitForRegisteredHandlers([EXTERNAL_ACTION_DAEMON_RPC_METHOD_V1], {
                timeoutMs: 60_000,
            })).toEqual({ status: 'ready' });

            const call = async (peer: typeof retained, method: typeof RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN
                | typeof RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_NEXT | typeof RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ,
            selectedResource: typeof resource = resource) => {
                const envelope = { v: 1 as const, requestId: randomUUID(), target, input: selectedResource.input,
                    resourceContinuation: { method, params: { machineId, resource: selectedResource,
                        ...(method === RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ ? {} : { subscriptionId: 'same-log-view' }) } } };
                const issued = await mintExternalActionExecutionAuthorization({ actionId, machineId, pat: peer.token,
                    serverHttpBaseUrl: origin, envelope: ExternalActionRequestEnvelopeV1Schema.parse(envelope) });
                if (!issued.ok) throw new Error(issued.code);
                expect(issued.authorization.binding).toMatchObject({
                    accountId: peer.id, custodianAccountId: accountId, installationId,
                    admittedMachineRole: peer.id === accountId ? 'manage' : 'use',
                });
                const executionAuthorization = sealExternalActionRequesterAccountContextV1({ authorization: issued.authorization,
                    credentials: { token: peer.token }, purpose: { kind: 'external_action' }, installationPublicKey: installation.publicKey,
                    randomBytes });
                const response = await app.inject({ method: 'POST', url: `/v1/actions/${actionId}`,
                    headers: { ...ownerHeaders, authorization: `Bearer ${peer.token}` },
                    payload: { v: 1, machineId, envelope, executionAuthorization } });
                expect(response.statusCode, response.body).toBe(200);
                return ExternalActionResponseEnvelopeV1Schema.parse(response.json()).execution;
            };
            const open = RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN;
            const next = RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_NEXT;
            const read = RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ;
            await expect(call(withdrawn, open)).resolves.toMatchObject({ ok: true });
            await expect(call(retained, open)).resolves.toMatchObject({ ok: true });
            const [first, second] = producers;
            if (!first || !second) throw new Error('Expected two independent native producers');
            const beforeRename = [reads.get(withdrawn.id) ?? 0, reads.get(retained.id) ?? 0] as const;
            first.emit(page('queued before rename'));
            second.emit(page('queued before rename'));
            const renamed = await patch(project.revision, { name: 'Renamed log fixture' });
            if (!renamed.ok) throw new Error(renamed.error);
            await vi.waitFor(() => {
                expect(reads.get(withdrawn.id)).toBeGreaterThan(beforeRename[0]);
                expect(reads.get(retained.id)).toBeGreaterThan(beforeRename[1]);
            });
            for (const peer of [withdrawn, retained]) {
                await expect(call(peer, next)).resolves.toMatchObject({ ok: true, result: { status: 'event', event: { kind: 'invalidated' } } });
            }
            const beforeWithdrawal = reads.get(retained.id) ?? 0;
            first.emit(page('queued before withdrawal'));
            await patch(renamed.source.revision, { audience: [grant(retained)] });
            await vi.waitFor(() => {
                expect(first.dispose).toHaveBeenCalledTimes(1);
                expect(reads.get(retained.id)).toBeGreaterThan(beforeWithdrawal);
            });
            expect(second.dispose).not.toHaveBeenCalled();
            await expect(call(withdrawn, next)).resolves.toMatchObject({ ok: true, result: {
                status: 'event', event: { kind: 'error', code: 'unavailable', diagnostics: ['denied'] },
            } });
            second.emit(page('peer keeps following'));
            await expect(call(retained, next)).resolves.toMatchObject({ ok: true, result: { status: 'event', event: { kind: 'invalidated' } } });
            await expect(call(withdrawn, read)).resolves.toMatchObject({ ok: false, errorCode: 'deployment_unavailable' });
            await expect(call(retained, read)).resolves.toMatchObject({ ok: true });
            expect(await db.machineAccountGrant.count({ where: { machineId, accountId: { in: [withdrawn.id, retained.id] } } })).toBe(2);

            const adopted = await registryLease.registry.projectManagedServices.superviseMachine({
                serverId, machineId, isCurrent: () => true, releaseObservation: async () => {},
                watch: { v: 1, watchId: 'adopted-log-fixture', name: 'Adopted log fixture', lifecyclePurpose: 'infrastructure',
                    adapter: { pluginId: 'happier.fixture', localId: 'logs' }, nativeResourceId: 'adopted-fixture' },
                lifecycle: { inspect: async () => running, stop: async () => ({ status: 'stopped' }) },
            });
            const adoptedResource = { ...resource, input: { ...input, serviceId: adopted.serviceId },
                expectedGeneration: adopted.instanceId };
            await expect(call({ id: accountId, token }, read, adoptedResource)).resolves.toMatchObject({ ok: true });
            await expect(call(retained, read, adoptedResource)).resolves.toMatchObject({ ok: false, errorCode: 'service_unavailable' });
        } finally {
            observeEnvironmentRead = undefined;
            daemon.close();
            await registryLease.release();
            await pluginReloadController.shutdown();
        }
    }, 120_000);
});
