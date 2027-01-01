import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { decodeBase64, encodeBase64 } from 'privacy-kit';
import tweetnacl from 'tweetnacl';
import { computeContentPublicKeyFingerprint, sealEncryptedDataKeyEnvelopeV1, sealSessionDataKeyBundleV0 } from '@happier-dev/protocol';
import { computeMachineOwnerEnvelopeFingerprintV1 } from '@happier-dev/protocol/machines/machineOwnerEnvelopeFingerprintV1';
import { ARTIFACT_PLAIN_DATA_KEY_MARKER, encodePlainArtifactStoredContent,
    MACHINE_PLAIN_DATA_KEY_MARKER, encodePlainMachineStoredContent } from '@happier-dev/protocol';
import {
    DEPLOYMENT_DOMAIN_ARTIFACT_STORED_KIND_V1, DEPLOYMENT_ENVIRONMENT_ARTIFACT_STORED_KIND_V1,
    DEPLOYMENT_RECEIPT_ARTIFACT_STORED_KIND_V1, DEPLOYMENT_TARGET_LINK_ARTIFACT_STORED_KIND_V1,
} from '@happier-dev/protocol';
import { createDeploymentEnvironmentDetailV1 } from '@happier-dev/deployment-protocol/testing/v1';
import { deploymentRoutes } from '@/app/api/routes/deployments/deploymentRoutes';
import { artifactsRoutes } from '@/app/api/routes/artifacts/artifactsRoutes';
import { registerMachineAccessRoutes } from '@/app/api/routes/machines/machineAccessRoutes';
import { projectSourceRoutes } from '@/app/api/routes/projects/projectSourceRoutes';
import { withAuthenticatedTestApp } from '@/app/api/testkit/sqliteFastify';
import { getOrCreateServerIdentityId } from '@/app/serverIdentity/serverIdentity';
import { db } from '@/storage/db';
import { createSignedAccountContentBinding } from '@/testkit/accountEncryption';
import { createLightSqliteHarness } from '@/testkit/lightSqliteHarness';
import { createHomeGovernanceHarness, installHomeGovernanceBoundaries } from '../../../../../ui/sources/dev/testkit/harness/homeGovernanceHarness';
import { standardCleanup } from '../../../../../ui/sources/dev/testkit/cleanup/standardCleanup';
import { loadSyncSingletonForTests } from '../../../../../ui/sources/dev/testkit/harness/syncSingletonLoader';

vi.mock('react-native', async () => (await import('../../../../../ui/sources/dev/testkit/mocks/reactNative')).createReactNativeWebMock());

const homes = createHomeGovernanceHarness();
installHomeGovernanceBoundaries(homes);
await loadSyncSingletonForTests();
const { createDefaultActionExecutor } = await import('../../../../../ui/sources/sync/ops/actions/defaultActionExecutor');

describe('Answering client against fork Home Source receivers', () => {
    let harness: Awaited<ReturnType<typeof createLightSqliteHarness>>;
    beforeAll(async () => {
        harness = await createLightSqliteHarness({ tempDirPrefix: 'source-move-home-', initEncrypt: true });
    }, 180_000);
    afterEach(async () => { await homes.reset(); standardCleanup(); });
    afterAll(async () => { if (harness) await harness.close(); });

    it.each(['empty', 'missing', 'malformed', 'nonempty', 'missingRecipient', 'staleArtifact'] as const)(
        'checks %s custody for an encrypted Environment at the Home Source revision update', async scenario => {
            const serverId = await getOrCreateServerIdentityId();
            const ownerBinding = createSignedAccountContentBinding();
            const memberBinding = createSignedAccountContentBinding();
            const owner = await db.account.create({ data: { encryptionMode: 'e2ee', ...ownerBinding } });
            const member = await db.account.create({ data: { encryptionMode: 'e2ee', ...memberBinding } });
            const team = await db.team.create({ data: { name: 'Encrypted project' } });
            await db.teamMembership.createMany({ data: [
                { teamId: team.id, accountId: owner.id, role: 'owner' },
                { teamId: team.id, accountId: member.id, role: 'member' },
            ] });
            const teamOwner = { kind: 'team', teamId: team.id } as const;
            const source = await db.projectSource.create({ data: {
                createdByAccountId: owner.id, ownerAccountId: owner.id, name: 'App', audience: [], attachments: [],
                repository: { provider: { id: 'github', kind: 'github', displayName: 'GitHub', baseUrl: 'https://github.com' },
                    repository: { nameWithOwner: 'acme/app', cloneUrl: 'https://github.com/acme/app.git', visibility: 'private' },
                    protocol: 'https' },
            } });
            const wrap = (dataKey: Uint8Array, recipientPublicKey: Uint8Array) =>
                new Uint8Array(sealEncryptedDataKeyEnvelopeV1({ dataKey, recipientPublicKey, randomBytes: tweetnacl.randomBytes }));
            const recipient = { recipientAccountId: member.id,
                recipientContentPublicKeyFingerprint: computeContentPublicKeyFingerprint(memberBinding.contentPublicKey) };
            const machineKey = tweetnacl.randomBytes(32);
            const machineEnvelope = wrap(machineKey, ownerBinding.contentPublicKey);
            const machine = await db.machine.create({ data: {
                id: crypto.randomUUID(), installationId: crypto.randomUUID(), accountId: owner.id, dataEncryptionKey: machineEnvelope,
                metadata: encodeBase64(await sealSessionDataKeyBundleV0({ host: 'builder', platform: 'linux' }, machineKey)),
            } });
            await db.machineTeamGrant.create({ data: { machineId: machine.id, teamId: team.id, accessLevel: 'admin', createdByAccountId: owner.id } });
            await db.machineKeyEnvelope.create({ data: {
                machineId: machine.id, ...recipient, machineOwnerEnvelopeFingerprint: computeMachineOwnerEnvelopeFingerprintV1(machineEnvelope),
                encryptedDataKey: wrap(machineKey, memberBinding.contentPublicKey),
            } });

            const contentKey = tweetnacl.randomBytes(32);
            const detail = createDeploymentEnvironmentDetailV1();
            const artifact = await db.artifact.create({ data: {
                id: crypto.randomUUID(), accountId: owner.id, kind: DEPLOYMENT_ENVIRONMENT_ARTIFACT_STORED_KIND_V1,
                dataEncryptionKey: wrap(contentKey, ownerBinding.contentPublicKey),
                header: new Uint8Array(await sealSessionDataKeyBundleV0({ kind: 'deployment-environment.v1', title: 'App' }, contentKey)),
                body: new Uint8Array(await sealSessionDataKeyBundleV0({ body: JSON.stringify(detail.content) }, contentKey)),
                headerVersion: 1, bodyVersion: 1,
            } });
            await db.artifactTeamGrant.create({ data: { artifactId: artifact.id, teamId: team.id, accessLevel: 'admin', createdByAccountId: owner.id } });
            if (scenario !== 'missingRecipient') await db.artifactKeyEnvelope.create({ data: {
                artifactId: artifact.id, ...recipient, encryptedDataKey: wrap(contentKey, memberBinding.contentPublicKey),
            } });
            // The fork has no Environment creation receiver. Pin the stored row to the upstream
            // createDeploymentEnvironmentForSourceInTx at 3d0ffa407d4, which writes [] with the exact Artifact reference.
            const capture = scenario === 'malformed' ? { captures: [] }
                : scenario === 'nonempty' ? [{ resourceId: 'deployment-secret', revision: 1 }] : [];
            await db.deploymentEnvironment.create({ data: {
                projectSourceId: source.id, createdByAccountId: owner.id, controllerMachineId: machine.id,
                protection: 'nonProduction', purpose: 'standard', deployerMode: 'managers',
                contentArtifactId: artifact.id, contentHeaderVersion: artifact.headerVersion,
                contentBodyVersion: scenario === 'staleArtifact' ? artifact.bodyVersion + 1 : artifact.bodyVersion,
                ...(scenario === 'missing' ? {} : { referencedSavedSecretRevisions: capture }),
            } });

            await withAuthenticatedTestApp(app => projectSourceRoutes(app), async app => {
                const result = await app.inject({ method: 'PATCH', url: `/v1/projects/sources/${source.id}`,
                    headers: { 'x-test-user-id': owner.id },
                    payload: { serverId, sourceId: source.id, expectedRevision: 1, patch: { owner: teamOwner } },
                });
                if (scenario === 'empty') {
                    expect(result.statusCode, result.body).toBe(200);
                    expect(result.json()).toMatchObject({ ok: true, source: { id: source.id, owner: teamOwner, revision: 2 } });
                } else {
                    expect(result.statusCode, result.body).toBe(503);
                    expect(result.json()).toEqual({ ok: false, error: 'source_backend_unavailable' });
                }
                expect(await db.projectSource.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject(scenario === 'empty'
                    ? { ownerTeamId: team.id, ownerAccountId: null, revision: 2 }
                    : { ownerTeamId: null, ownerAccountId: owner.id, revision: 1 });
            });
        },
    );

    it.each(['complete', 'transferredPredecessor', 'fleetTeardown', 'pluginTeardown', 'wrongTeardownInstallation',
        'staleTeardownProof', 'reinstalledTeardownController', 'missing', 'partial', 'unknownDomain', 'unknownTarget',
        'stale', 'unavailable'] as const)(
        'settles %s inventory and continuity through the fork Home', async scenario => {
            const hasTeardown = scenario === 'fleetTeardown' || scenario === 'pluginTeardown'
                || scenario === 'wrongTeardownInstallation' || scenario === 'staleTeardownProof'
                || scenario === 'reinstalledTeardownController';
            const completes = scenario === 'complete' || scenario === 'transferredPredecessor'
                || scenario === 'fleetTeardown' || scenario === 'pluginTeardown';
            const homeIdentity = await getOrCreateServerIdentityId();
            const account = await db.account.create({ data: { encryptionMode: 'plain' } });
            const member = await db.account.create({ data: { encryptionMode: 'plain' } });
            const team = await db.team.create({ data: { name: 'Builders' } });
            await db.teamMembership.createMany({ data: [
                { teamId: team.id, accountId: account.id, role: 'owner' },
                { teamId: team.id, accountId: member.id, role: 'member' },
            ] });
            const teamOwner = { kind: 'team', teamId: team.id } as const;
            const source = await db.projectSource.create({ data: {
                createdByAccountId: account.id, ownerAccountId: account.id, name: 'App', audience: [], attachments: [],
                repository: { provider: { id: 'github', kind: 'github', displayName: 'GitHub', baseUrl: 'https://github.com' },
                    repository: { nameWithOwner: 'acme/app', cloneUrl: 'https://github.com/acme/app.git', visibility: 'private' },
                    protocol: 'https' },
            } });
            const createMachine = () => db.machine.create({ data: {
                id: crypto.randomUUID(), installationId: crypto.randomUUID(), accountId: account.id,
                metadata: encodePlainMachineStoredContent({ host: 'builder', platform: 'linux', happyCliVersion: 'test',
                    homeDir: '/home/test', happyHomeDir: '/home/test/.happier' }),
                daemonState: encodePlainMachineStoredContent({ status: 'offline' }),
                dataEncryptionKey: decodeBase64(MACHINE_PLAIN_DATA_KEY_MARKER),
            } });
            const machine = await createMachine();
            const domainMachine = await createMachine();
            async function artifact(storedKind: string, kind: string, body: unknown) {
                const saved = await db.artifact.create({ data: {
                    id: crypto.randomUUID(), accountId: account.id, kind: storedKind,
                    dataEncryptionKey: decodeBase64(ARTIFACT_PLAIN_DATA_KEY_MARKER),
                    header: decodeBase64(encodePlainArtifactStoredContent({ kind, title: 'App' })),
                    body: decodeBase64(encodePlainArtifactStoredContent({ body: JSON.stringify(body) })),
                    headerVersion: 1, bodyVersion: 1,
                } });
                return { contentArtifactId: saved.id, contentHeaderVersion: saved.headerVersion, contentBodyVersion: saved.bodyVersion };
            }
            const detail = createDeploymentEnvironmentDetailV1();
            const environmentContent = await artifact(DEPLOYMENT_ENVIRONMENT_ARTIFACT_STORED_KIND_V1, 'deployment-environment.v1', detail.content);
            const environment = await db.deploymentEnvironment.create({ data: {
                projectSourceId: source.id, createdByAccountId: account.id, controllerMachineId: machine.id,
                protection: 'nonProduction', purpose: 'standard', deployerMode: 'managers',
                ...environmentContent,
            } });
            const link = await db.deploymentTargetLink.create({ data: {
                environmentId: environment.id, createdByAccountId: account.id, role: 'runtime', state: 'configured',
                sourceKind: 'host', hostTargetId: 'ownServer', targetKind: 'ownServer',
                machines: { create: { machineId: machine.id, installationId: machine.installationId!, position: 0, state: 'active' } },
                ...await artifact(DEPLOYMENT_TARGET_LINK_ARTIFACT_STORED_KIND_V1, 'deployment-target-link.v1', {}),
            } });
            const receipt = await db.deployment.create({ data: {
                environmentId: environment.id, targetLinkId: link.id, requestedByAccountId: account.id,
                requestKey: 'initial-deploy', actionOperationId: 'deploy-operation', operation: 'deploy', state: 'succeeded',
                ...await artifact(DEPLOYMENT_RECEIPT_ARTIFACT_STORED_KIND_V1, 'deployment-receipt.v1', {}),
            } });
            const detachedAt = new Date();
            const detachedLink = await db.deploymentTargetLink.create({ data: {
                // The fork stores detachment in detachedAt, with a separate V1 link state.
                environmentId: environment.id, createdByAccountId: account.id, role: 'runtime', state: 'none',
                sourceKind: 'host', hostTargetId: 'ownServer', targetKind: 'ownServer', detachedAt,
                machines: { create: { machineId: machine.id, installationId: machine.installationId!, position: 0, state: 'active' } },
                contentArtifactId: link.contentArtifactId, contentHeaderVersion: link.contentHeaderVersion,
                contentBodyVersion: link.contentBodyVersion,
            } });

            const domainContent = await artifact(DEPLOYMENT_DOMAIN_ARTIFACT_STORED_KIND_V1, 'deployment-domain.v1', {});
            const retainedDomainContent = await artifact(DEPLOYMENT_DOMAIN_ARTIFACT_STORED_KIND_V1, 'deployment-domain.v1', {});
            const domainId = crypto.randomUUID();
            const domain = await db.deploymentDomain.create({ data: {
                id: domainId, environmentId: environment.id, targetLinkId: link.id, createdByAccountId: account.id,
                state: 'active', capturedPlacements: scenario === 'unknownDomain' ? [] : [{
                    placement: { serverId: homeIdentity, accountId: account.id, environmentId: environment.id,
                        targetLinkId: detachedLink.id, domainId, machineId: domainMachine.id, installationId: domainMachine.installationId!,
                        actionOperationId: 'domain-operation', requestId: 'domain-request', nativeServer: 'retained-edge' },
                    desired: false, listener: 'public', content: retainedDomainContent, installationPublicKey: 'fixture-key',
                }],
                ...domainContent,
            } });
            const retained = await db.deploymentEnvironment.create({ data: {
                projectSourceId: source.id, createdByAccountId: account.id, controllerMachineId: machine.id,
                protection: 'nonProduction', purpose: 'standard', deployerMode: 'managers', deletedAt: new Date(),
                ...environmentContent,
            } });

            const historicalMachine = scenario === 'transferredPredecessor' || hasTeardown ? await createMachine() : null;
            const linkContent = { contentArtifactId: link.contentArtifactId, contentHeaderVersion: link.contentHeaderVersion,
                contentBodyVersion: link.contentBodyVersion };
            if (scenario === 'transferredPredecessor' && historicalMachine) {
                // Deleting the Environment clears the selected runtime pointer. Its transferred predecessor keeps the tombstone.
                await db.deploymentTargetLink.create({ data: {
                    environmentId: retained.id, createdByAccountId: account.id, role: 'runtime', state: 'none',
                    sourceKind: 'host', hostTargetId: 'ownServer', targetKind: 'ownServer', deletedAt: retained.deletedAt, revision: 2,
                    machines: { create: { machineId: historicalMachine.id, installationId: historicalMachine.installationId!,
                        position: 0, state: 'active' } },
                    ...linkContent,
                } });
            }
            if (scenario === 'unknownTarget' || hasTeardown) {
                const fleet = scenario === 'fleetTeardown';
                const targetEnvironment = fleet ? environment : retained;
                const target = await db.deploymentTargetLink.create({ data: {
                    environmentId: targetEnvironment.id, createdByAccountId: account.id,
                    state: hasTeardown ? 'configured' : 'provisioned',
                    ...(hasTeardown ? { deletedAt: new Date(), revision: 3 } : {}),
                    ...(fleet ? {
                        role: 'runtime', sourceKind: 'host', hostTargetId: 'ownServer', targetKind: 'ownServer',
                        machines: { create: [machine, historicalMachine!].map((member, position) => ({
                            machineId: member.id, installationId: member.installationId!, position, state: 'active',
                        })) },
                    } : {
                        role: 'data', sourceKind: 'plugin', pluginId: 'fixture-plugin',
                        contributionLocalId: 'fixture-target', targetKind: 'fixture-storage',
                    }),
                    ...linkContent,
                } });
                if (fleet) {
                    await db.deploymentTargetLink.update({ where: { id: link.id }, data: { predecessorTargetLinkId: target.id } });
                    await db.deploymentEnvironment.update({ where: { id: environment.id }, data: { runtimeTargetLinkId: link.id } });
                }
                if (historicalMachine) {
                    const proofInstallationId = scenario === 'wrongTeardownInstallation'
                        ? crypto.randomUUID() : historicalMachine.installationId;
                    await db.deployment.create({ data: {
                        environmentId: targetEnvironment.id, targetLinkId: target.id, requestedByAccountId: account.id,
                        requestKey: 'retained-teardown', actionOperationId: 'retained-teardown-operation', operation: 'teardown',
                        state: 'succeeded', startedAt: new Date(), settledAt: new Date(),
                        acceptedControllerMachineId: historicalMachine.id,
                        acceptedControllerInstallationId: historicalMachine.installationId,
                        teardownProof: {
                            targetLinkRevision: scenario === 'staleTeardownProof' ? 2 : 1,
                            machines: [{ machineId: historicalMachine.id, installationId: proofInstallationId }],
                            workloadAbsent: true, retainedProviderResource: false,
                            steps: ['admit', 'settleDeploy', 'removeTarget', 'removeDomain', 'removeRelease', 'withdrawBindings', 'verify'],
                        },
                        contentArtifactId: receipt.contentArtifactId, contentHeaderVersion: receipt.contentHeaderVersion,
                        contentBodyVersion: receipt.contentBodyVersion,
                    } });
                    if (scenario === 'reinstalledTeardownController') {
                        await db.machine.update({ where: { id: historicalMachine.id }, data: { installationId: crypto.randomUUID() } });
                    }
                }
            }

            await withAuthenticatedTestApp(app => {
                projectSourceRoutes(app);
                deploymentRoutes(app);
                registerMachineAccessRoutes(app);
                artifactsRoutes(app);
            }, async app => {
                const serverId = await homes.addHome({ name: 'Fork Home', serverUrl: 'https://fork-home.test',
                    serverIdentityId: homeIdentity, accountId: account.id, teamsEnabled: true, currentAccount: true });
                const sourcePath = `/v1/projects/sources/${source.id}`;
                const environmentsPath = '/v1/deployments/environments';
                const mutations: string[] = [];
                const forward = (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string) => {
                    homes.answer(serverId, `${method} ${path}`, { select: async (input, request) => {
                        const url = new URL(request.url);
                        if (method === 'PUT' || method === 'PATCH') mutations.push(path);
                        if (scenario === 'missing' && path === environmentsPath) return { status: 404 };
                        const result = await app.inject({ method, url: url.pathname + url.search,
                            headers: { ...Object.fromEntries(new Headers(request.init?.headers)), 'x-test-user-id': account.id, ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}) },
                            ...(method === 'GET' ? {} : { payload: JSON.stringify(input) }),
                        });
                        const body = result.json();
                        if (scenario === 'partial' && path === environmentsPath && result.statusCode === 200) {
                            return { body: { ...body, coverage: 'partial' } };
                        }
                        return { status: result.statusCode, body };
                    } });
                };
                forward('GET', sourcePath);
                forward('PATCH', sourcePath);
                forward('GET', environmentsPath);
                forward('GET', `/v1/projects/${source.id}/deployment-defaults`);
                for (const { id } of [environment, retained]) {
                    forward('GET', `${environmentsPath}/${id}`);
                    forward('GET', `${environmentsPath}/${id}/deployments`);
                    forward('GET', `${environmentsPath}/${id}/domains`);
                }
                forward('POST', '/v1/artifacts/read');
                for (const { id } of [machine, domainMachine]) {
                    forward('GET', `/v1/machines/${id}/access`);
                    forward('PUT', `/v1/machines/${id}/access`);
                }
                for (const { contentArtifactId } of [environment, link, receipt, domain, retainedDomainContent]) {
                    forward('GET', `/v1/artifacts/${contentArtifactId}`);
                    forward('GET', `/v1/artifacts/${contentArtifactId}/access/grants`);
                    forward('PUT', `/v1/artifacts/${contentArtifactId}/access/grants`);
                }
                homes.answer(serverId, '/v1/auth/api-tokens/list', { body: { tokens: [] } });
                homes.answer(serverId, '/v3/automations', { body: { automations: [], nextCursor: null } });

                const input = { serverId, sourceId: source.id, expectedRevision: scenario === 'stale' ? 2 : 1,
                    teamId: team.id, requestKey: 'move-to-builders' };
                if (scenario === 'unavailable') {
                    // A direct receiver call cannot commit a transfer whose destination grants are missing.
                    const result = await app.inject({ method: 'PATCH', url: sourcePath, headers: { 'x-test-user-id': account.id },
                        payload: { serverId: homeIdentity, sourceId: source.id, expectedRevision: 1, patch: { owner: teamOwner } } });
                    expect(result.statusCode).toBe(503);
                    expect(result.json()).toEqual({ ok: false, error: 'source_backend_unavailable' });
                } else {
                    const result = await createDefaultActionExecutor().executeConfirmed('projects.sources.moveToTeam', input, { serverId });
                    if (completes) {
                        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, result: { kind: 'completed',
                            source: { id: source.id, revision: 2, owner: teamOwner } } });
                        expect(homes.requests.some(request => request.path.startsWith(`${environmentsPath}/${retained.id}?`))).toBe(true);
                        expect(await db.machineTeamGrant.findUnique({ where: { machineId_teamId: { machineId: machine.id, teamId: team.id } } }))
                            .toMatchObject({ accessLevel: 'admin' });
                        expect(await db.machineTeamGrant.findUnique({ where: { machineId_teamId: { machineId: domainMachine.id, teamId: team.id } } }))
                            .toMatchObject({ accessLevel: 'admin' });
                        expect(await db.artifactTeamGrant.count({ where: { teamId: team.id, accessLevel: 'admin' } })).toBe(5);
                        expect(await db.artifactTeamGrant.findUnique({ where: { artifactId_teamId: {
                            artifactId: retainedDomainContent.contentArtifactId, teamId: team.id,
                        } } })).toMatchObject({ accessLevel: 'admin' });
                        if (historicalMachine) {
                            expect(homes.requests.some(request => request.path.startsWith(`/v1/machines/${historicalMachine.id}/access`))).toBe(false);
                            expect(await db.machineTeamGrant.findUnique({ where: {
                                machineId_teamId: { machineId: historicalMachine.id, teamId: team.id },
                            } })).toBeNull();
                        }
                        const stale = await app.inject({ method: 'PATCH', url: sourcePath, headers: { 'x-test-user-id': account.id },
                            payload: { serverId: homeIdentity, sourceId: source.id, expectedRevision: 1, patch: { owner: teamOwner } } });
                        expect(stale.statusCode).toBe(409);
                        expect(stale.json()).toMatchObject({ ok: false, error: 'source_conflict', current: { revision: 2 } });
                        await db.teamMembership.updateMany({ where: { teamId: team.id, accountId: account.id }, data: { status: 'suspended' } });
                        const url = `${sourcePath}?serverId=${homeIdentity}`;
                        const creatorRead = await app.inject({ method: 'GET', url, headers: { 'x-test-user-id': account.id } });
                        expect(creatorRead.statusCode).toBe(404);
                        const memberRead = await app.inject({ method: 'GET', url, headers: { 'x-test-user-id': member.id } });
                        expect(memberRead.json()).toMatchObject({ ok: true, canManage: false, source: { owner: teamOwner } });
                    } else {
                        const expectedCode = scenario === 'stale' ? 'source_conflict'
                            : scenario === 'missing' ? 'unsupported_action' : 'deployment_content_unavailable';
                        expect(result).toMatchObject({ ok: false, errorCode: expectedCode });
                        expect(homes.requests.some(request => request.path.split('?')[0] === environmentsPath))
                            .toBe(scenario !== 'stale');
                        expect(mutations).toEqual([]);
                        expect(await db.machineTeamGrant.count({ where: { teamId: team.id } })).toBe(0);
                        expect(await db.artifactTeamGrant.count({ where: { teamId: team.id } })).toBe(0);
                    }
                }
                expect(await db.projectSource.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject(completes
                    ? { ownerTeamId: team.id, ownerAccountId: null, revision: 2 }
                    : { ownerTeamId: null, ownerAccountId: account.id, revision: 1 });
            });
        },
    );
});
