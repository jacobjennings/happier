import { withoutClientActionInput } from '@happier-dev/protocol/actions/clientDispatchV1';
import { readActionFailureEnvelope } from '@happier-dev/protocol/actions/executor/actionFailureEnvelope';
import type { ActionExecutorContext, ActionExecutorDeps } from '@happier-dev/protocol/actions/executor/types';
import type { ActionExecuteFailure } from '@happier-dev/protocol/actions/actionExecutionResult';
import { ProjectSourcesMoveToTeamInputV1Schema, type ProjectSourcesFailureV1,
    type ProjectSourcesMoveToTeamInputV1 } from '@happier-dev/protocol/projects/sources/projectSourceV1';
import { DeploymentDomainListResultV1Schema, DeploymentEnvironmentGetResultV1Schema, DeploymentEnvironmentListResultV1Schema,
    DeploymentReceiptListResultV1Schema, deploymentInProgressStates,
    type DeploymentEnvironmentHeaderV1 } from '@happier-dev/protocol/deployments/deploymentActionsV1';
import { ProjectDeploymentDefaultsFailureV1Schema, ProjectDeploymentDefaultsOutputV1Schema } from '@happier-dev/protocol/projects/projectDeploymentDefaultsV1';
import { WorkflowTriggerListResultV1Schema, type WorkflowTriggerSetV1 } from '@happier-dev/protocol/workflows/triggers/workflowTriggerActionsV1';
import { isDeploymentActionIdV1 } from '@happier-dev/protocol/deployments/deploymentActionIdsV1';
import { walkWorkflowBlocks } from '@happier-dev/protocol/workflows/workflowDefinitionEditV1';
import { MachineAccessGrantsListResultV1Schema } from '@happier-dev/protocol/machines/machineAccessV1';
import type { DeploymentDomainPlacementV1 } from '@happier-dev/protocol/deployments/deploymentDomainV1';
import { readDeploymentEnvironmentArtifactV1 } from '@happier-dev/deployment-protocol/v1';
import type { LazyActionAccountContext } from '@/sync/ops/actions/actionAccountContext';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { requestHomeDomain } from '@/sync/api/home/homeServerActionTransport';
import { homeDomainFailureCode } from '@/sync/api/home/homeDomainActions';
import { createProjectSourceActionDeps } from './projectSourceActions';
import { readProjectSourceTeamApiTokens } from './projectSourceTeamAuthority';
import { createDeploymentInventoryActions } from '@/sync/api/deployments/deploymentInventoryActions';

export type ProjectSourceTeamMoveReadPorts = Required<Pick<ActionExecutorDeps,
    'workflowAction' | 'machineAccessAction'>>;
export const moveFailure = (errorCode: string): ActionExecuteFailure => ({ ok: false, errorCode, error: errorCode });
export class ProjectSourceTeamMoveReadFailure extends Error {
    constructor(readonly result: ActionExecuteFailure | ProjectSourcesFailureV1) { super('project_source_move_read_failed'); }
}

type MachineRole = 'runtime' | 'build' | 'controller' | 'edge' | 'data' | 'backup' | 'cleanup';
const refuse: (code: string) => never = (code) => { throw new ProjectSourceTeamMoveReadFailure(moveFailure(code)); };

/** Both admission and dispatch use the same exact Source and revision contract. */
export async function readProjectSourceTeamMoveSource(account: LazyActionAccountContext,
    input: ProjectSourcesMoveToTeamInputV1, context: ActionExecutorContext) {
    const read = await createProjectSourceActionDeps(account).projectSourcesRead({ serverId: input.serverId, sourceId: input.sourceId }, context);
    if (!read.ok) return read;
    const source = read.source;
    if (source.id !== input.sourceId) return { ok: false, error: 'source_invalid' } as const;
    // Legacy metadata with only a creator cannot prove the Home implements ownership changes.
    if (!source.owner) return { ok: false, error: 'source_backend_unavailable' } as const;
    if (!read.canManage || source.owner.kind !== 'account' || source.owner.accountId !== account.accountId) {
        return { ok: false, error: 'source_access_denied' } as const;
    }
    if (source.revision !== input.expectedRevision) return { ok: false, error: 'source_conflict', current: source } as const;
    return read;
}

/** One demanded, Source-scoped inventory for this Action invocation and its review. */
export async function readProjectSourceTeamMoveInventory(account: LazyActionAccountContext, raw: unknown,
    context: ActionExecutorContext, ports: ProjectSourceTeamMoveReadPorts) {
    const input = ProjectSourcesMoveToTeamInputV1Schema.parse(withoutClientActionInput(raw));
    account.assertCurrent();
    context.signal?.throwIfAborted();
    if (account.credentialAuthorityKind !== 'account') refuse('action_forbidden');
    const read = await readProjectSourceTeamMoveSource(account, input, context);
    if (!read.ok) throw new ProjectSourceTeamMoveReadFailure(read);
    const source = read.source;
    const deploymentAction = createDeploymentInventoryActions(account);
    const headers: DeploymentEnvironmentHeaderV1[] = [];
    let cursor: string | undefined;
    do {
        const response = await deploymentAction('deployments.environments.list', {
            serverId: input.serverId, projectSourceId: source.id, includeDeleted: true, ...(cursor ? { cursor } : {}),
        }, context);
        if ('errorCode' in response) throw new ProjectSourceTeamMoveReadFailure(response);
        const page = DeploymentEnvironmentListResultV1Schema.parse(response);
        if (!page.ok) refuse(page.error);
        if (page.coverage !== 'complete') refuse('deployment_content_unavailable');
        if (page.items.some(header => header.projectSourceId !== source.id
            || !areServerProfileIdentifiersEquivalent(header.serverId, input.serverId))) refuse('deployment_invalid');
        headers.push(...page.items);
        cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const environments = await Promise.all(headers.map(async header => {
        const response = await deploymentAction('deployments.environments.get', { serverId: input.serverId,
            environmentId: header.id, includeRetainedTargetLinkCleanup: true }, context);
        if ('errorCode' in response) throw new ProjectSourceTeamMoveReadFailure(response);
        const detail = DeploymentEnvironmentGetResultV1Schema.parse(response);
        if (!detail.ok) return refuse(detail.error);
        if (!detail.retainedTargetLinkCleanupCompleteIds) return refuse('deployment_content_unavailable');
        if (detail.environment.id !== header.id || detail.environment.projectSourceId !== source.id
            || !areServerProfileIdentifiersEquivalent(detail.environment.serverId, input.serverId)) return refuse('deployment_invalid');
        if (detail.environment.revision !== header.revision) return refuse('deployment_conflict');
        if (detail.targetLinks.some(link => link.environmentId !== header.id)) return refuse('deployment_invalid');
        const targetLinkIds = new Set(detail.targetLinks.map(link => link.id));
        const domainArtifactIds: string[] = [];
        const domainPlacements: DeploymentDomainPlacementV1[] = [];
        let domainCursor: string | null = null;
        do {
            const response = await deploymentAction('deployments.domains.list', { serverId: input.serverId,
                environmentId: header.id, ...(domainCursor ? { cursor: domainCursor } : {}) }, context);
            if ('errorCode' in response) throw new ProjectSourceTeamMoveReadFailure(response);
            const page = DeploymentDomainListResultV1Schema.parse(response);
            if (!page.ok) return refuse(page.error);
            if (page.environmentId !== header.id) return refuse('deployment_invalid');
            if (page.revision !== detail.environment.revision) return refuse('deployment_conflict');
            for (const domain of page.domains) {
                if (domain.environmentId !== header.id || !targetLinkIds.has(domain.targetLinkId)) {
                    return refuse('deployment_invalid');
                }
                if (!domain.placements?.length) return refuse('deployment_content_unavailable');
                domainArtifactIds.push(domain.contentArtifactId);
                for (const placement of domain.placements) {
                    if (!targetLinkIds.has(placement.placement.targetLinkId)) return refuse('deployment_invalid');
                    domainPlacements.push(placement);
                    domainArtifactIds.push(placement.content.contentArtifactId);
                    if (placement.environmentContent) domainArtifactIds.push(placement.environmentContent.contentArtifactId);
                    if (placement.targetLinkContent) domainArtifactIds.push(placement.targetLinkContent.contentArtifactId);
                }
            }
            domainCursor = page.nextCursor;
        } while (domainCursor);
        const receipts = [];
        let receiptCursor: string | undefined;
        do {
            const response = await deploymentAction('deployments.receipts.list', { serverId: input.serverId,
                environmentId: header.id, ...(receiptCursor ? { cursor: receiptCursor } : {}) }, context);
            if ('errorCode' in response) throw new ProjectSourceTeamMoveReadFailure(response);
            const page = DeploymentReceiptListResultV1Schema.parse(response);
            if (!page.ok) return refuse(page.error);
            if (page.items.some(receipt => receipt.environmentId !== header.id)) return refuse('deployment_invalid');
            receipts.push(...page.items);
            receiptCursor = page.nextCursor ?? undefined;
        } while (receiptCursor);
        return { ...detail, retainedTargetLinkCleanupCompleteIds: detail.retainedTargetLinkCleanupCompleteIds, receipts, domainArtifactIds, domainPlacements };
    }));
    const defaults = await requestHomeDomain({ scope: account.accountLifetime.scope,
        path: `/v1/projects/${encodeURIComponent(source.id)}/deployment-defaults?serverId=${encodeURIComponent(account.serverIdentityId ?? input.serverId)}`,
        method: 'GET', input: undefined, schema: ProjectDeploymentDefaultsOutputV1Schema,
        errorSchema: ProjectDeploymentDefaultsFailureV1Schema.shape.error, effect: 'read', signal: context.signal, requestAuthority: account });
    if (!defaults.ok) refuse(homeDomainFailureCode(defaults.failure));
    if (!defaults.value.ok) refuse(defaults.value.error);
    if (defaults.value.sourceRevision !== source.revision || defaults.value.projectSourceId !== source.id) refuse('source_conflict');
    const attachmentIds = (source.attachments ?? []).map(attachment => {
        const ref = attachment.purpose === 'context' ? attachment.entry.ref : attachment.ref;
        if (ref.serverId && !areServerProfileIdentifiersEquivalent(ref.serverId, input.serverId)) return refuse('artifact_unavailable');
        return ref.artifactId;
    });
    const artifacts = [...new Set([...attachmentIds, ...environments.flatMap(detail => [
        detail.environment.contentArtifactId, ...detail.domainArtifactIds,
        ...detail.targetLinks.map(link => link.contentArtifactId),
        ...detail.receipts.flatMap(receipt => receipt.contentArtifactId ?? []),
    ]), ...(defaults.value.content ? [defaults.value.content.contentArtifactId] : [])])];
    // Only Environment bodies supply Move operands. The existing sharing writer
    // opens every other Artifact when it prepares that grant's recipients.
    const environmentArtifactIds = [...new Set(environments.map(detail => detail.environment.contentArtifactId))];
    const documents = environmentArtifactIds.length
        ? await account.readArtifactContents(environmentArtifactIds, { signal: context.signal }) : [];
    const opened = new Map(documents.map((document, index) => {
        if (document.status !== 'fulfilled') return refuse('deployment_content_unavailable');
        return [environmentArtifactIds[index]!, document.value] as const;
    }));
    const machines = new Map<string, Set<MachineRole>>();
    const activeReceiptStates = new Set(deploymentInProgressStates());
    const usedSecrets = new Map<string, Readonly<{ ref: string; resourceRevision: number }>>();
    const addMachine = (machineId: string | undefined, role: MachineRole) => {
        if (!machineId) return;
        const roles = machines.get(machineId) ?? new Set<MachineRole>();
        roles.add(role); machines.set(machineId, roles);
    };
    const details = environments.map(detail => {
        const content = readDeploymentEnvironmentArtifactV1(detail.environment, opened.get(detail.environment.contentArtifactId) ?? null);
        if (!content.ok) return refuse(content.error);
        const environment = detail.environment;
        if (environment.deletedAtMs === undefined) {
            addMachine(environment.controllerMachineId, 'controller');
            addMachine(environment.buildMachineId, 'build');
            if (environment.ingress?.kind === 'edgeCaddy') addMachine(environment.ingress.edgeMachineId, 'edge');
            // Backup executes on this Environment's existing controller/runtime placement;
            // destination configuration is opaque provider data, never a Machine selector.
            if (content.content.backup && !('notNeeded' in content.content.backup)) addMachine(environment.controllerMachineId, 'backup');
        }
        for (const link of detail.targetLinks) {
            const retained = environment.deletedAtMs !== undefined || link.deletedAtMs !== undefined || link.detachedAtMs !== undefined;
            if (retained && detail.retainedTargetLinkCleanupCompleteIds.includes(link.id)) continue;
            for (const machineId of [...link.machines, ...(link.machineId ? [link.machineId] : [])]) {
                addMachine(machineId, link.role);
                if (retained) addMachine(machineId, 'cleanup');
            }
        }
        for (const { placement } of detail.domainPlacements) addMachine(placement.machineId, 'edge');
        for (const receipt of detail.receipts) {
            if (!activeReceiptStates.has(receipt.state)) continue;
            addMachine(receipt.acceptedExecution?.controller.machineId, 'controller');
            addMachine(receipt.acceptedExecution?.builder?.machineId, 'build');
        }
        for (const binding of environment.deletedAtMs === undefined ? content.content.bindings : []) if (binding.source.kind === 'secret') {
            const reference = { ref: binding.source.ref, resourceRevision: binding.source.resourceRevision };
            usedSecrets.set(JSON.stringify([reference.ref, reference.resourceRevision]), reference);
        }
        return { ...detail, content: content.content };
    });
    for (const detail of details) if (detail.environment.purpose === 'preview' && detail.environment.deletedAtMs === undefined) {
        const template = details.find(candidate => candidate.environment.id === detail.environment.previewTemplateEnvironmentId);
        if (!template || template.environment.purpose !== 'standard'
            || !template.targetLinks.some(link => link.id === detail.environment.previewTargetLinkId)) refuse('deployment_invalid');
    }
    const machineAccess = await Promise.all([...machines].map(async ([machineId, roles]) => {
        const response = await ports.machineAccessAction({ actionId: 'machines.access.grants.list',
            input: { serverId: input.serverId, machineId }, context, signal: context.signal });
        const failure = readActionFailureEnvelope(response);
        if (failure) throw new ProjectSourceTeamMoveReadFailure(failure);
        const access = MachineAccessGrantsListResultV1Schema.parse(response);
        if ('kind' in access) return refuse(access.code);
        if (access.machineId !== machineId || !access.canManage) return refuse('access_denied');
        return { machineId, roles: [...roles], withdrawDirectGrant: access.ownDirectGrant && access.custodian.accountId !== account.accountId };
    }));
    const tokens = await readProjectSourceTeamApiTokens({ account, hasDeployments: headers.length > 0, context });
    if ('errorCode' in tokens) throw new ProjectSourceTeamMoveReadFailure(tokens);
    const triggerSets: WorkflowTriggerSetV1[] = [];
    if (headers.length) {
        const triggerResponse = await ports.workflowAction({ actionId: 'workflow.trigger.list', input: { scope: 'account_all' }, context, signal: context.signal });
        const failure = readActionFailureEnvelope(triggerResponse);
        if (failure) throw new ProjectSourceTeamMoveReadFailure(failure);
        if (!triggerResponse) refuse('source_unavailable');
        triggerSets.push(...WorkflowTriggerListResultV1Schema.parse(triggerResponse).sets);
    }
    if (triggerSets.some(set => set.health !== 'available')) refuse('source_unavailable');
    // This fork exposes authored trigger sets, without the upstream child review receipt.
    // Inline workflows can rule themselves out. A referenced workflow or deployment
    // Action needs continuity evidence before a transfer may proceed.
    const triggers = triggerSets.flatMap(set => {
        if (!set.triggers.length) return [];
        const definition = set.context?.inlineDefinition;
        if (definition && !walkWorkflowBlocks(definition.blocks).some(block => block.kind === 'workflow'
            || block.kind === 'action' && isDeploymentActionIdV1(block.actionId))) return [];
        return set.triggers.map(trigger => ({ automationId: set.automationId, triggerId: trigger.id, revision: set.revision }));
    });
    account.assertCurrent();
    context.signal?.throwIfAborted();
    return { input, source, environments: details, artifacts, machines: machineAccess, usedSecrets: [...usedSecrets.values()],
        ciTokens: tokens.tokens, triggers, defaults: defaults.value };
}
export type ProjectSourceTeamMoveInventory = Awaited<ReturnType<typeof readProjectSourceTeamMoveInventory>>;
export function projectSourceTeamMoveInputKey(input: ProjectSourcesMoveToTeamInputV1): string {
    return JSON.stringify([input.serverId, input.sourceId, input.expectedRevision, input.teamId, input.requestKey]);
}
