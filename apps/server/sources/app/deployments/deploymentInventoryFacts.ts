import type { Deployment, DeploymentDomain, DeploymentTargetLink, DeploymentTargetLinkMachine } from '@prisma/client';
import { DeploymentAcceptedExecutionV1Schema, DeploymentTeardownProofV1Schema } from '@happier-dev/protocol/deployments/deploymentActionsV1';
import {
    DeploymentDomainCapturedPlacementsV1Schema, type DeploymentDomainPlacementV1,
} from '@happier-dev/protocol/deployments/deploymentDomainV1';
import type { Tx } from '@/storage/inTx';
import { portableQueryChunks } from '@/storage/portableQueryChunks';

type Receipt = Pick<Deployment, 'acceptedControllerMachineId' | 'acceptedControllerInstallationId'
    | 'acceptedBuildMachineId' | 'acceptedBuildInstallationId'>;

export function readDeploymentAcceptedExecution(receipt: Receipt) {
    if ((receipt.acceptedBuildMachineId === null) !== (receipt.acceptedBuildInstallationId === null)) return null;
    const parsed = DeploymentAcceptedExecutionV1Schema.safeParse({
        v: 1,
        controller: { machineId: receipt.acceptedControllerMachineId, installationId: receipt.acceptedControllerInstallationId },
        ...(receipt.acceptedBuildMachineId === null ? {} : {
            builder: { machineId: receipt.acceptedBuildMachineId, installationId: receipt.acceptedBuildInstallationId },
        }),
    });
    return parsed.success ? parsed.data : null;
}

/** Project exact retained custody without installation keys or execution proofs. */
export function readDeploymentDomainPlacements(
    domain: Pick<DeploymentDomain, 'id' | 'environmentId' | 'targetLinkId' | 'capturedPlacements'>,
    serverId: string,
): DeploymentDomainPlacementV1[] | null {
    const parsed = DeploymentDomainCapturedPlacementsV1Schema.safeParse(domain.capturedPlacements);
    if (!parsed.success || !parsed.data.length || parsed.data.some(({ placement, desired }) => placement.serverId !== serverId
        || placement.environmentId !== domain.environmentId || (desired && placement.targetLinkId !== domain.targetLinkId)
        || placement.domainId !== domain.id)) return null;
    return parsed.data.map(({ placement, content, desired, listener, dockerEngineId, retireSharedTunnel, environmentContent, targetLinkContent }) =>
        ({ placement, content, desired, listener, dockerEngineId, retireSharedTunnel, environmentContent, targetLinkContent }));
}

type Link = DeploymentTargetLink & { machines: DeploymentTargetLinkMachine[] };

export function isRetainedDeploymentLink(link: Link, environmentDeletedAt: Date | null) {
    return environmentDeletedAt !== null || link.deletedAt !== null || link.detachedAt !== null || link.state === 'detached';
}

/** A retained link with no proved cleanup needs an addressable Machine subject. */
export function hasUnplacedRetainedDeploymentLink(
    links: readonly Link[], environmentDeletedAt: Date | null, completed: ReadonlySet<string>,
): boolean {
    return links.some(link => isRetainedDeploymentLink(link, environmentDeletedAt) && !completed.has(link.id)
        && link.machines.length === 0 && (!link.machineId || !link.installationId));
}

function isOwnServerLink(link: Link) {
    return link.sourceKind === 'host' && link.targetKind === 'ownServer';
}

/** Follow receipt history within this Environment to match the subjects the teardown writer used. */
function readRuntimePredecessorIds(links: readonly Link[], runtime: Link | undefined): ReadonlySet<string> {
    const visited = new Set<string>();
    if (!runtime || !isOwnServerLink(runtime)) return visited;
    const predecessors = new Map(links.map(link => [link.id, link.predecessorTargetLinkId]));
    let id = runtime.predecessorTargetLinkId;
    while (id && id !== runtime.id && !visited.has(id) && predecessors.has(id)) {
        visited.add(id);
        id = predecessors.get(id) ?? null;
    }
    return visited;
}

/** The latest admitted teardown must still describe the disposed link and its installations. */
export async function readCompletedRetainedDeploymentLinkIdsInTx(
    tx: Tx, environment: { deletedAt: Date | null; runtimeTargetLinkId: string | null },
    links: readonly Link[], receipts: readonly Deployment[],
): Promise<string[]> {
    const latest = new Map<string, Deployment>();
    for (const receipt of receipts) {
        const existing = latest.get(receipt.targetLinkId);
        if (!existing || receipt.requestedAt > existing.requestedAt
            || (receipt.requestedAt.getTime() === existing.requestedAt.getTime() && receipt.id > existing.id)) {
            latest.set(receipt.targetLinkId, receipt);
        }
    }
    const runtime = links.find(link => link.id === environment.runtimeTargetLinkId && !isRetainedDeploymentLink(link, environment.deletedAt));
    const predecessors = readRuntimePredecessorIds(links, runtime);
    const runtimeInstallations = new Map(runtime?.machines.map(member => [member.machineId, member.installationId]));
    const completed: string[] = [];
    const candidates = links.flatMap(link => {
        if (!isRetainedDeploymentLink(link, environment.deletedAt) || link.activeDeploymentId
            || link.id === environment.runtimeTargetLinkId) return [];
        // Upstream disposition records transferred own-server custody before clearing the selected runtime.
        if (link.state === 'none' && link.deletedAt && !link.detachedAt && isOwnServerLink(link) && link.machines.length) {
            completed.push(link.id);
            return [];
        }
        const receipt = latest.get(link.id);
        if (!receipt) {
            if (link.state === 'configured') completed.push(link.id);
            return [];
        }
        if (receipt.operation !== 'teardown' || receipt.state !== 'succeeded' || !receipt.settledAt) return [];
        const accepted = readDeploymentAcceptedExecution(receipt);
        if (!accepted) return [];
        const proof = DeploymentTeardownProofV1Schema.safeParse(receipt.teardownProof);
        // Account-placed plugin targets run on the controller captured by this receipt.
        const placed = link.machines.length ? link.machines
            : link.machineId && link.installationId ? [{ machineId: link.machineId, installationId: link.installationId }]
            : link.sourceKind === 'plugin' && link.machineId === null && link.installationId === null ? [accepted.controller] : [];
        const members = isOwnServerLink(link) && runtime?.hostTargetId === link.hostTargetId && predecessors.has(link.id)
            ? placed.filter(member => runtimeInstallations.get(member.machineId) !== member.installationId)
            : placed;
        const state = link.detachedAt ? 'detached' : link.state;
        const disposition = link.deletedAt === null ? 0 : 1;
        if (!proof.success || proof.data.targetLinkRevision + 1 + disposition !== link.revision
            || (state !== 'detached' && state !== (proof.data.retainedProviderResource ? 'provisioned' : 'configured'))
            || members.length !== proof.data.machines.length
            || members.some(member => !proof.data.machines.some(item => item.machineId === member.machineId
                && item.installationId === member.installationId))) return [];
        return [{ id: link.id, members }];
    });
    const current = new Map<string, string | null>();
    for (const ids of portableQueryChunks({ values: [...new Set(candidates.flatMap(item => item.members.map(member => member.machineId)))], bindingsPerValue: 1 })) {
        const rows = await tx.machine.findMany({ where: { id: { in: [...ids] }, revokedAt: null, replacedByMachineId: null },
            select: { id: true, installationId: true } });
        for (const row of rows) current.set(row.id, row.installationId);
    }
    for (const item of candidates) if (item.members.every(member => current.get(member.machineId) === member.installationId)) {
        completed.push(item.id);
    }
    return completed;
}
