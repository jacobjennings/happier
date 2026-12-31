import { readDeploymentEnvironmentArtifactV1 } from '@happier-dev/deployment-protocol/v1';
import {
    DEPLOYMENT_DOMAIN_ARTIFACT_KIND_V1, DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1,
    DEPLOYMENT_RECEIPT_ARTIFACT_KIND_V1, DEPLOYMENT_TARGET_LINK_ARTIFACT_KIND_V1, readDeploymentBindingSavedSecretRevisionsV1,
} from '@happier-dev/protocol';
import { deploymentInProgressStates } from '@happier-dev/protocol/deployments/deploymentActionsV1';
import type { DeploymentArtifactContentReferenceV1 } from '@happier-dev/protocol/deployments/deploymentActionsV1';
import type { ProjectSourceOwnerV1, ProjectSourceV1 } from '@happier-dev/protocol/projects/sources/projectSourceV1';
import {
    listArtifactAccessGrantsInTx, projectPlainArtifactSharingResourceV1,
    readArtifactForCallerInTx, readArtifactRecipientCensusInTx,
} from '@/app/artifacts/artifactAccessService';
import { hasUnplacedRetainedDeploymentLink, isRetainedDeploymentLink, readCompletedRetainedDeploymentLinkIdsInTx, readDeploymentAcceptedExecution, readDeploymentDomainPlacements } from '@/app/deployments/deploymentInventoryFacts';
import { listMachineAccessGrantsInTx } from '@/app/machines/machineAccess';
import { readProjectDeploymentDefaultsReferenceInTx } from '@/app/projects/projectDeploymentDefaultsReference';
import { readCurrentServerIdentityId } from '@/app/serverIdentity/serverIdentity';
import { readResourceGrantPrincipalAudienceInTx } from '@/app/teams/resourceGrantAccess';
import type { Tx } from '@/storage/inTx';
import { portableQueryChunks } from '@/storage/portableQueryChunks';

type TeamOwner = Extract<ProjectSourceOwnerV1, { kind: 'team' }>;

/** Consume current destination grants and exact retained references in the Source CAS transaction. */
export async function hasProjectSourceOwnerContinuityInTx(tx: Tx, input: Readonly<{
    actorAccountId: string; serverId: string; source: ProjectSourceV1; owner: TeamOwner;
}>): Promise<boolean> {
    const { actorAccountId, serverId, source, owner } = input;
    const [defaults, environments] = await Promise.all([
        readProjectDeploymentDefaultsReferenceInTx(tx, source.id),
        tx.deploymentEnvironment.findMany({ where: { projectSourceId: source.id },
            include: { targetLinks: { include: { machines: true } }, deployments: true, domains: true } }),
    ]);
    if (!defaults.ok) return false;
    const homeIdentity = environments.some(environment => environment.domains.length)
        ? await readCurrentServerIdentityId(process.env, tx) : null;
    const machines = new Map<string, Set<string>>();
    function requireMachine(machineId: string | null, installationId?: string | null) {
        if (!machineId) return;
        const installations = machines.get(machineId) ?? new Set<string>();
        if (installationId) installations.add(installationId);
        machines.set(machineId, installations);
    }
    const references: {
        reference: DeploymentArtifactContentReferenceV1;
        kind: string;
        liveEnvironmentCapture?: 'empty' | 'missing';
    }[] = [];
    if (defaults.content) references.push({ reference: defaults.content, kind: 'project-deployment-defaults.v1' });
    const active = new Set(deploymentInProgressStates());
    for (const environment of environments) {
        const live = environment.deletedAt === null;
        const storedCapture = environment.referencedSavedSecretRevisions;
        const captures = live ? readDeploymentBindingSavedSecretRevisionsV1(storedCapture) : null;
        if (live && ((storedCapture !== null && captures === null) || captures?.length)) return false;
        references.push({ reference: environment, kind: DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1,
            ...(live ? { liveEnvironmentCapture: captures === null ? 'missing' as const : 'empty' as const } : {}) });
        const completed = new Set(await readCompletedRetainedDeploymentLinkIdsInTx(tx, environment, environment.targetLinks, environment.deployments));
        if (hasUnplacedRetainedDeploymentLink(environment.targetLinks, environment.deletedAt, completed)) return false;
        for (const link of environment.targetLinks) {
            references.push({ reference: link, kind: DEPLOYMENT_TARGET_LINK_ARTIFACT_KIND_V1 });
            if (isRetainedDeploymentLink(link, environment.deletedAt) && completed.has(link.id)) continue;
            requireMachine(link.machineId, link.installationId);
            for (const member of link.machines) requireMachine(member.machineId, member.installationId);
        }
        for (const receipt of environment.deployments) {
            if (!environment.targetLinks.some(link => link.id === receipt.targetLinkId)) return false;
            references.push({ reference: receipt, kind: DEPLOYMENT_RECEIPT_ARTIFACT_KIND_V1 });
            if (!active.has(receipt.state)) continue;
            const execution = readDeploymentAcceptedExecution(receipt);
            if (!execution) return false;
            requireMachine(execution.controller.machineId, execution.controller.installationId);
            if (execution.builder) requireMachine(execution.builder.machineId, execution.builder.installationId);
        }
        const targetLinkIds = new Set(environment.targetLinks.map(link => link.id));
        for (const domain of environment.domains) {
            if (!targetLinkIds.has(domain.targetLinkId)) return false;
            references.push({ reference: domain, kind: DEPLOYMENT_DOMAIN_ARTIFACT_KIND_V1 });
            const placements = homeIdentity ? readDeploymentDomainPlacements(domain, homeIdentity) : null;
            if (!placements) return false;
            for (const { placement, content, environmentContent, targetLinkContent } of placements) {
                if (!targetLinkIds.has(placement.targetLinkId)) return false;
                requireMachine(placement.machineId, placement.installationId);
                references.push({ reference: content, kind: DEPLOYMENT_DOMAIN_ARTIFACT_KIND_V1 });
                if (environmentContent) references.push({ reference: environmentContent, kind: DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1 });
                if (targetLinkContent) references.push({ reference: targetLinkContent, kind: DEPLOYMENT_TARGET_LINK_ARTIFACT_KIND_V1 });
            }
        }
        if (live) {
            requireMachine(environment.controllerMachineId);
            requireMachine(environment.buildMachineId);
            requireMachine(environment.edgeMachineId);
            if (environment.runtimeTargetLinkId && !environment.targetLinks.some(link =>
                link.id === environment.runtimeTargetLinkId && !isRetainedDeploymentLink(link, environment.deletedAt))) return false;
        }
    }
    for (const ids of portableQueryChunks({ values: [...machines.keys()], bindingsPerValue: 1 })) {
        const current = await tx.machine.findMany({ where: { id: { in: [...ids] }, revokedAt: null, replacedByMachineId: null },
            select: { id: true, installationId: true } });
        if (current.length !== ids.length) return false;
        for (const machine of current) {
            if (!machine.installationId || [...machines.get(machine.id)!].some(installation => installation !== machine.installationId)) return false;
            const access = await listMachineAccessGrantsInTx(tx, { actorAccountId, machineId: machine.id });
            if ('kind' in access || !access.grants.some(grant => grant.principal.kind === 'team'
                && grant.principal.teamId === owner.teamId && grant.level === 'admin' && grant.readiness === 'ready')) return false;
        }
    }

    const attachments = (source.attachments ?? []).map(attachment => attachment.purpose === 'context' ? attachment.entry.ref : attachment.ref);
    if (attachments.some(ref => ref.serverId !== undefined && ref.serverId !== serverId)) return false;
    const artifactIds = new Set([...references.map(item => item.reference.contentArtifactId), ...attachments.map(ref => ref.artifactId)]);
    if (!artifactIds.size) return true;
    const audience = new Set((await Promise.all([owner, ...source.audience.map(grant => grant.principal)].map(principal =>
        readResourceGrantPrincipalAudienceInTx(tx, { ownerAccountId: actorAccountId, principal })))).flat());
    for (const artifactId of artifactIds) {
        const grants = await listArtifactAccessGrantsInTx(tx, { actorAccountId, artifactId });
        if (!grants.ok || !grants.value.grants.some(grant => grant.principal.kind === 'team'
            && grant.principal.teamId === owner.teamId && grant.accessLevel === 'admin')) return false;
        const census = await readArtifactRecipientCensusInTx(tx, { actorAccountId, artifactId });
        if (!census.ok) return false;
        const recipients = new Map(census.value.recipients.map(recipient => [recipient.recipientAccountId, recipient]));
        for (const accountId of audience) {
            const recipient = recipients.get(accountId);
            if (!recipient || (census.value.encryptionMode === 'e2ee' && (!recipient.encryptedDataKey
                || (census.value.provenanceDataEncryptionKey !== null && !recipient.encryptedProvenanceDataKey)))) return false;
        }
    }
    for (const { reference, kind, liveEnvironmentCapture } of references) {
        const opened = await readArtifactForCallerInTx(tx, { actorAccountId, artifactId: reference.contentArtifactId,
            expectedRevision: { headerVersion: reference.contentHeaderVersion, bodyVersion: reference.contentBodyVersion },
            ...(liveEnvironmentCapture ? {} : { projection: 'headers' as const }),
        });
        if (!opened.ok || opened.artifact.kindHint !== kind || opened.artifact.publicAudience !== 'none') return false;
        if (liveEnvironmentCapture) {
            const artifact = opened.artifact;
            if (artifact.encryptionMode === 'e2ee') {
                // The stored capture describes the bindings at this exact opaque content revision.
                if (liveEnvironmentCapture !== 'empty') return false;
                continue;
            }
            if (!artifact.body) return false;
            const document = projectPlainArtifactSharingResourceV1({ ...artifact, body: artifact.body });
            if (!document?.revision || !document.body) return false;
            const content = readDeploymentEnvironmentArtifactV1(reference, {
                artifactId: document.artifactId, header: document.header, revision: document.revision, body: document.body,
            });
            if (!content.ok || content.content.bindings.some(binding => binding.source.kind === 'secret')) return false;
        }
    }
    return true;
}
