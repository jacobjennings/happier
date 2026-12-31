import {
    DeploymentEnvironmentGetResultV1Schema, type DeploymentEnvironmentGetInputV1,
} from '@happier-dev/protocol/deployments/deploymentActionsV1';
import type { RegistryAppUpdateAdmissionV1 } from '@happier-dev/protocol/registries';
import { readProjectSourceInTx } from '@/app/projects/sources/projectSourceService';
import { readCurrentServerIdentityId } from '@/app/serverIdentity/serverIdentity';
import type { TeamOperationAuthenticationContext } from '@/app/teams/actorContext';
import { inReadSnapshot, type Tx } from '@/storage/inTx';
import { portableQueryChunks } from '@/storage/portableQueryChunks';

type Reader = Readonly<{ accountId: string; serverId: string; authentication: TeamOperationAuthenticationContext }>;
const unavailable = { ok: false, error: 'deployment_unavailable' } as const;

function readSource(tx: Tx, reader: Reader, sourceId: string) {
    return readProjectSourceInTx(tx, reader.accountId, { serverId: reader.serverId, sourceId }, reader.authentication);
}

/** The Home owns live Environment selection and projects the existing v0.3 read contract. */
export function readDeploymentEnvironment(input: DeploymentEnvironmentGetInputV1, reader: Reader, expectedRevision?: number) {
    return inReadSnapshot(async tx => {
        if (await readCurrentServerIdentityId(process.env, tx) !== reader.serverId) return unavailable;
        const row = await tx.deploymentEnvironment.findFirst({ where: { id: input.environmentId, deletedAt: null } });
        if (!row) return unavailable;
        const source = await readSource(tx, reader, row.projectSourceId);
        if (!source.ok) return unavailable;
        if (expectedRevision !== undefined && row.revision !== expectedRevision) return { ok: false, error: 'deployment_conflict' } as const;
        if (input.includeRetainedTargetLinkCleanup) return { ok: false, error: 'unsupported_action' } as const;

        // The finite check consumes only the Environment pin. Ordinary metadata reads include link headers.
        const links = expectedRevision === undefined ? await tx.deploymentTargetLink.findMany({
            where: { environmentId: row.id }, include: { machines: { orderBy: { position: 'asc' } } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }) : [];
        const result = DeploymentEnvironmentGetResultV1Schema.safeParse({
            ok: true,
            environment: {
                v: 1, id: row.id, serverId: reader.serverId, projectSourceId: row.projectSourceId, revision: row.revision,
                owner: source.source.owner ?? { kind: 'account', accountId: source.source.createdByAccountId },
                protection: row.protection, purpose: row.purpose, deployerMode: row.deployerMode,
                controllerMachineId: row.controllerMachineId, buildMachineId: row.buildMachineId ?? undefined,
                ingress: row.edgeMachineId ? { kind: 'edgeCaddy', edgeMachineId: row.edgeMachineId } : undefined,
                runtimeTargetLinkId: row.runtimeTargetLinkId ?? undefined,
                previewTemplateEnvironmentId: row.previewTemplateEnvironmentId ?? undefined,
                previewRepositoryId: row.previewRepositoryId ?? undefined,
                previewPullRequestId: row.previewPullRequestId ?? undefined,
                previewTargetLinkId: row.previewTargetLinkId ?? undefined,
                contentArtifactId: row.contentArtifactId, contentHeaderVersion: row.contentHeaderVersion, contentBodyVersion: row.contentBodyVersion,
                capabilities: { role: 'reader', read: true, deploy: false, manage: false, manageBindings: false, manageTargets: false, delete: false },
                createdByAccountId: row.createdByAccountId, createdAtMs: row.createdAt.getTime(), updatedAtMs: row.updatedAt.getTime(),
            },
            targetLinks: links.map(link => ({
                v: 1, id: link.id, environmentId: link.environmentId, revision: link.revision, role: link.role,
                source: link.sourceKind === 'plugin'
                    ? { kind: 'plugin', contribution: { pluginId: link.pluginId, localId: link.contributionLocalId } }
                    : { kind: 'host', id: link.hostTargetId },
                targetKind: link.targetKind, state: link.state,
                machines: link.machines.map(member => member.machineId),
                members: link.machines.map(({ machineId, installationId, state }) => ({ machineId, installationId, state })),
                machineId: link.machineId ?? undefined, installationId: link.installationId ?? undefined,
                activeDeploymentId: link.activeDeploymentId ?? undefined, predecessorTargetLinkId: link.predecessorTargetLinkId ?? undefined,
                contentArtifactId: link.contentArtifactId, contentHeaderVersion: link.contentHeaderVersion, contentBodyVersion: link.contentBodyVersion,
                createdByAccountId: link.createdByAccountId, createdAtMs: link.createdAt.getTime(), updatedAtMs: link.updatedAt.getTime(),
                deletedAtMs: link.deletedAt?.getTime(), detachedAtMs: link.detachedAt?.getTime(),
            })),
        });
        return result.success ? result.data : unavailable;
    });
}

/** A signed update can open only an exact current content reference of a readable selected Environment. */
export async function readRegistryAppArtifactRevisionInTx(
    tx: Tx, reader: Reader, admission: RegistryAppUpdateAdmissionV1, artifactId: string,
): Promise<Readonly<{ headerVersion: number; bodyVersion: number }> | undefined> {
    for (const demands of portableQueryChunks({ values: admission.environments, bindingsPerValue: 2, fixedBindings: 1 })) {
        const candidates = await tx.deploymentEnvironment.findMany({
            where: { deletedAt: null, contentArtifactId: artifactId,
                OR: demands.map(({ environmentId, expectedRevision }) => ({ id: environmentId, revision: expectedRevision })) },
            select: { projectSourceId: true, contentHeaderVersion: true, contentBodyVersion: true,
                contentArtifact: { select: { headerVersion: true, bodyVersion: true } } },
        });
        for (const candidate of candidates) {
            const { headerVersion, bodyVersion } = candidate.contentArtifact;
            if (headerVersion !== candidate.contentHeaderVersion || bodyVersion !== candidate.contentBodyVersion) continue;
            if ((await readSource(tx, reader, candidate.projectSourceId)).ok) return { headerVersion, bodyVersion };
        }
    }
}
