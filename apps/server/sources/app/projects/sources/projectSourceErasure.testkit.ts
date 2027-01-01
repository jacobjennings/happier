import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { decodeBase64 } from 'privacy-kit';
import { deriveArtifactStoredKindV1 } from '@happier-dev/protocol/artifacts/artifactKindV1';
import { ARTIFACT_PLAIN_DATA_KEY_MARKER, encodePlainArtifactStoredContent } from '@happier-dev/protocol';

import { listDeploymentDomains, listDeploymentReceipts, listSourceDeploymentEnvironments, readDeploymentEnvironment } from '@/app/deployments/deploymentEnvironmentRead';
import { deleteAccountForErasure } from '@/app/plugins/data/accountDataErase';
import { readProjectDeploymentDefaultsInTx } from '@/app/projects/projectDeploymentDefaultsService';
import { getOrCreateServerIdentityId } from '@/app/serverIdentity/serverIdentity';
import { db } from '@/storage/db';
import { inTx } from '@/storage/inTx';

import { createProjectSourceInTx, updateProjectSourceInTx } from './projectSourceService';

export async function expectProjectSourceErasureContract() {
    const serverId = await getOrCreateServerIdentityId();
    const creator = await db.account.create({ data: { encryptionMode: 'plain', homeRole: 'member' } });
    const survivor = await db.account.create({ data: { encryptionMode: 'plain', homeRole: 'owner' } });
    const team = await db.team.create({ data: { name: 'Builders' } });
    await db.teamMembership.createMany({ data: [
        { teamId: team.id, accountId: creator.id, role: 'admin' },
        { teamId: team.id, accountId: survivor.id, role: 'owner' },
    ] });
    const authentication = { authenticationAuthority: 'present_user' } as const;
    const reader = { accountId: survivor.id, serverId, authentication };
    const owner = { kind: 'team', teamId: team.id } as const;
    async function createSource(name: string) {
        const result = await inTx(tx => createProjectSourceInTx(tx, creator.id, {
            serverId, requestKey: randomUUID(), name,
            repository: {
                provider: { id: 'github', kind: 'github', displayName: 'GitHub', baseUrl: 'https://github.com' },
                repository: { nameWithOwner: 'acme/app', cloneUrl: 'https://github.com/acme/app.git', visibility: 'private' },
                protocol: 'https',
            },
        }, authentication));
        if (!result.ok) throw new Error(result.error);
        return result.source;
    }
    async function moveSource(source: Awaited<ReturnType<typeof createSource>>) {
        expect(await inTx(tx => updateProjectSourceInTx(tx, creator.id, {
            serverId, sourceId: source.id, expectedRevision: source.revision, patch: { owner },
        }, authentication))).toMatchObject({ ok: true, source: { owner, revision: source.revision + 1 } });
    }
    async function artifact(accountId: string, kind: string) {
        const saved = await db.artifact.create({ data: {
            id: randomUUID(), accountId, kind: deriveArtifactStoredKindV1({ kind }),
            dataEncryptionKey: decodeBase64(ARTIFACT_PLAIN_DATA_KEY_MARKER),
            header: decodeBase64(encodePlainArtifactStoredContent({ kind })),
            body: decodeBase64(encodePlainArtifactStoredContent({ body: '{}' })),
            headerVersion: 1, bodyVersion: 1,
        } });
        return { contentArtifactId: saved.id, contentHeaderVersion: 1, contentBodyVersion: 1 };
    }

    const accountSource = await createSource('Account owned');
    const accountContent = await artifact(creator.id, 'project-deployment-defaults.v1');
    await db.projectDeploymentDefaults.create({ data: { projectSourceId: accountSource.id, ...accountContent } });

    const movedSource = await createSource('Moved without deployment');
    await db.projectDeploymentDefaults.create({ data: { projectSourceId: movedSource.id, revision: 3 } });
    await moveSource(movedSource);

    const deployedSource = await createSource('Moved with retained deployment');
    await moveSource(deployedSource);
    const teamContent = await artifact(survivor.id, 'project-deployment-defaults.v1');
    await db.projectDeploymentDefaults.create({ data: { projectSourceId: deployedSource.id, revision: 4, ...teamContent } });
    const installationId = randomUUID();
    const machine = await db.machine.create({ data: { id: randomUUID(), accountId: survivor.id, installationId, metadata: '{}' } });
    const environment = await db.deploymentEnvironment.create({ data: {
        projectSourceId: deployedSource.id, createdByAccountId: creator.id, controllerMachineId: machine.id,
        protection: 'nonProduction', purpose: 'standard', deployerMode: 'chosen',
        ...await artifact(survivor.id, 'deployment-environment.v1'),
    } });
    await db.deploymentEnvironmentDeployer.create({ data: {
        environmentId: environment.id, principalKind: 'account', principalId: survivor.id, createdByAccountId: creator.id,
    } });
    const link = await db.deploymentTargetLink.create({ data: {
        environmentId: environment.id, createdByAccountId: creator.id, role: 'runtime', state: 'configured',
        sourceKind: 'host', hostTargetId: 'ownServer', targetKind: 'ownServer',
        machines: { create: { machineId: machine.id, installationId, position: 0, state: 'active' } },
        ...await artifact(survivor.id, 'deployment-target-link.v1'),
    } });
    const receipt = await db.deployment.create({ data: {
        environmentId: environment.id, targetLinkId: link.id, requestedByAccountId: creator.id,
        requestKey: 'initial-deploy', actionOperationId: 'deploy-operation', operation: 'deploy', state: 'succeeded',
        ...await artifact(survivor.id, 'deployment-receipt.v1'),
    } });
    const domainId = randomUUID();
    const domainContent = await artifact(survivor.id, 'deployment-domain.v1');
    await db.deploymentDomain.create({ data: {
        id: domainId, environmentId: environment.id, targetLinkId: link.id, createdByAccountId: creator.id, state: 'active',
        ...domainContent,
        capturedPlacements: [{
            placement: { serverId, accountId: survivor.id, environmentId: environment.id, targetLinkId: link.id,
                domainId, machineId: machine.id, installationId, actionOperationId: 'domain-operation',
                requestId: 'domain-request', nativeServer: 'retained-edge' },
            listener: 'public', desired: true, content: domainContent, installationPublicKey: 'fixture-key',
        }],
    } });

    expect(await deleteAccountForErasure({ accountId: creator.id })).toEqual({ status: 'deleted' });
    expect(await db.account.findUnique({ where: { id: creator.id } })).toBeNull();
    expect(await db.projectSource.findUnique({ where: { id: accountSource.id } })).toBeNull();
    expect(await db.projectDeploymentDefaults.findUnique({ where: { projectSourceId: accountSource.id } })).toBeNull();
    expect(await db.artifact.findUnique({ where: { id: accountContent.contentArtifactId } })).toBeNull();

    expect(await inTx(tx => readProjectDeploymentDefaultsInTx(tx, survivor.id,
        { serverId, projectSourceId: movedSource.id }, authentication))).toMatchObject({
        ok: true, sourceRevision: movedSource.revision + 1, revision: 3, content: null,
    });
    expect(await inTx(tx => readProjectDeploymentDefaultsInTx(tx, survivor.id,
        { serverId, projectSourceId: deployedSource.id }, authentication))).toMatchObject({
        ok: true, sourceRevision: deployedSource.revision + 1, revision: 4, content: teamContent,
    });
    expect(await db.projectSource.findUnique({ where: { id: movedSource.id } })).toMatchObject({ createdByAccountId: null });
    expect(await listSourceDeploymentEnvironments({ projectSourceId: deployedSource.id }, reader)).toMatchObject({
        ok: true, items: [{ id: environment.id, owner, createdByAccountId: null, controllerMachineId: machine.id }],
    });
    expect(await listDeploymentReceipts({ environmentId: environment.id }, reader)).toMatchObject({
        ok: true, items: [{ id: receipt.id, targetLinkId: link.id, requestedByAccountId: null }],
    });
    expect(await readDeploymentEnvironment({ serverId, environmentId: environment.id }, reader)).toMatchObject({
        ok: true, targetLinks: [{ id: link.id, environmentId: environment.id, createdByAccountId: null }],
    });
    expect(await listDeploymentDomains({ environmentId: environment.id }, reader)).toMatchObject({
        ok: true, domains: [{ id: domainId, targetLinkId: link.id, createdByAccountId: null }],
    });
    expect(await db.deploymentEnvironmentDeployer.findMany({ where: { environmentId: environment.id } }))
        .toMatchObject([{ principalId: survivor.id, createdByAccountId: null }]);
}
