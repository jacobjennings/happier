import {
    ActionApprovalRequestCreatedResultSchema, isActionOutcomeUnknownErrorCodeV1, parseActionExecuteFailure,
    type ActionExecuteFailure,
} from '@happier-dev/protocol/actions/actionExecutionResult';
import type { ActionExecutorContext, ActionExecutorDeps, HostReviewedChildrenPlanV1 } from '@happier-dev/protocol/actions/executor/types';
import { readHostAdmittedReviewedParentV1 } from '@happier-dev/protocol/actions/actionExecutor';
import { withoutClientActionInput } from '@happier-dev/protocol/actions/clientDispatchV1';
import { ArtifactAccessGrantMutationResponseV1Schema } from '@happier-dev/protocol/artifacts/artifactAccessV1';
import { sameStrictJsonValue } from '@happier-dev/protocol/json/strictJsonValue';
import { MachineAccessMutationResultV1Schema } from '@happier-dev/protocol/machines/machineAccessV1';
import {
    ProjectSourcesMoveToTeamInputV1Schema, ProjectSourcesUpdateOutputV1Schema,
    type ProjectSourceV1, type ProjectSourcesMoveToTeamOutputV1,
} from '@happier-dev/protocol/projects/sources/projectSourceV1';

import type { LazyActionAccountContext } from '@/sync/ops/actions/actionAccountContext';
import {
    moveFailure, ProjectSourceTeamMoveReadFailure, projectSourceTeamMoveInputKey, readProjectSourceTeamMoveInventory,
    readProjectSourceTeamMoveSource,
    type ProjectSourceTeamMoveInventory, type ProjectSourceTeamMoveReadPorts,
} from './projectSourceTeamMovePreparation';

type MoveDeps = Required<Pick<ActionExecutorDeps, 'prepareHostReviewedChildren' | 'projectSourcesMoveToTeam'>> & Readonly<{
    buildApprovalPreview(raw: unknown, context: ActionExecutorContext, defaultPreview: unknown): Promise<unknown>;
}>;

class MoveStopped extends Error {
    constructor(readonly kind: 'held' | 'outcome_unknown', readonly failure?: ActionExecuteFailure) {
        super(failure?.errorCode ?? kind);
    }
}

function buildMove(inventory: ProjectSourceTeamMoveInventory, accountId: string) {
    const { input, source } = inventory;
    const team = { kind: 'team', teamId: input.teamId } as const;
    const account = { kind: 'account', accountId } as const;
    const sourceAddress = { serverId: input.serverId, sourceId: input.sourceId };
    const isOwnGrant = (grant: ProjectSourceV1['audience'][number]) => sameStrictJsonValue(grant.principal, account);
    const audience = source.audience.filter(grant => !isOwnGrant(grant));
    const machines = inventory.machines.map(machine => {
        const address = { serverId: input.serverId, machineId: machine.machineId };
        return {
            grant: { action: 'machines.access.grant.set', role: `machine:${machine.machineId}`,
                input: { ...address, principal: team, level: 'admin' } } as const,
            withdraw: machine.withdrawDirectGrant ? { action: 'machines.access.grant.remove',
                role: `withdraw-machine:${machine.machineId}`, input: { ...address, principal: account } } as const : null,
        };
    });
    const artifacts = inventory.artifacts.map(artifactId => ({
        grant: { action: 'artifact.access.grants.set', role: `artifact:${artifactId}`,
            input: { artifactId, principal: team, accessLevel: 'admin' } } as const,
        withdraw: { action: 'artifact.access.grants.remove', role: `withdraw-artifact:${artifactId}`,
            input: { artifactId, principal: account } } as const,
    }));
    const owner = { action: 'projects.sources.update', role: 'source-owner', input: {
        ...sourceAddress, expectedRevision: input.expectedRevision, patch: { owner: team },
    } } as const;
    const withdrawSource = audience.length === source.audience.length ? null : {
        action: 'projects.sources.update', role: 'withdraw-source-audience',
        input: { ...sourceAddress, expectedRevision: input.expectedRevision + 1, patch: { audience } },
    } as const;
    const children: HostReviewedChildrenPlanV1['children'] = [
        ...machines.flatMap(({ grant, withdraw }) => withdraw ? [grant, withdraw] : [grant]),
        ...artifacts.flatMap(({ grant, withdraw }) => [grant, withdraw]),
        owner, ...(withdrawSource ? [withdrawSource] : []),
    ];
    return { team, account, machines, artifacts, owner, withdrawSource, children };
}

/** One captured Account and one inventory per Action admission. Its child port owns effect custody. */
export function createProjectSourceTeamMoveDeps(account: LazyActionAccountContext, ports: ProjectSourceTeamMoveReadPorts): MoveDeps {
    type PreparedMove = Readonly<{ inventory: ProjectSourceTeamMoveInventory; plan: ReturnType<typeof buildMove> }>;
    let preparation: Readonly<{ key: string; value: Promise<PreparedMove> }> | undefined;
    const prepare = (raw: unknown, context: ActionExecutorContext) => {
        const input = ProjectSourcesMoveToTeamInputV1Schema.parse(withoutClientActionInput(raw));
        const key = projectSourceTeamMoveInputKey(input);
        if (preparation && preparation.key !== key) throw new ProjectSourceTeamMoveReadFailure(moveFailure('plan_changed'));
        preparation ??= { key, value: readProjectSourceTeamMoveInventory(account, input, context, ports)
            .then(inventory => ({ inventory, plan: buildMove(inventory, account.accountId) })) };
        return preparation.value;
    };
    const preparationFailure = (error: unknown): ActionExecuteFailure => {
        if (error instanceof ProjectSourceTeamMoveReadFailure) {
            return 'errorCode' in error.result ? error.result : moveFailure(error.result.error);
        }
        if (account.invocationSignal?.aborted) return moveFailure('cancelled');
        return parseActionExecuteFailure(error) ?? moveFailure('source_backend_unavailable');
    };

    return {
        prepareHostReviewedChildren: async request => {
            if (request.actionId !== 'projects.sources.moveToTeam') return null;
            // A reverse dispatch can skip a second Ask, but cannot manufacture
            // the original review witness or a host-owned reviewed child plan.
            if (request.context.bypassApprovals && !request.context.presentUserApproval
                && !request.context.presentUserConfirmation) return null;
            try {
                const { plan } = await prepare(request.input, request.context);
                return { children: plan.children };
            } catch (error) { return preparationFailure(error); }
        },
        buildApprovalPreview: async (raw, context, defaultPreview) => {
            try {
                const { inventory } = await prepare(raw, context);
                return { ...(defaultPreview && typeof defaultPreview === 'object' ? defaultPreview : {}), moveToTeam: {
                    teamId: inventory.input.teamId, source: inventory.source, artifactIds: inventory.artifacts,
                    machines: inventory.machines, usedSecrets: inventory.usedSecrets,
                    environments: inventory.environments.map(({ environment, content, targetLinks, receipts }) => ({
                        environmentId: environment.id, name: content.name, revision: environment.revision, purpose: environment.purpose,
                        targetLinkIds: targetLinks.map(link => link.id), receiptIds: receipts.map(receipt => receipt.id),
                    })),
                    ciTokens: inventory.ciTokens.map(({ tokenId, label }) => ({ tokenId, label })),
                    triggers: inventory.triggers.map(({ automationId, triggerId, revision }) => ({ automationId, triggerId, revision })),
                } };
            } catch (error) { return preparationFailure(error); }
        },
        projectSourcesMoveToTeam: async (input, context): Promise<ProjectSourcesMoveToTeamOutputV1 | ActionExecuteFailure> => {
            const childOperations: Extract<ProjectSourcesMoveToTeamOutputV1, { kind: 'completed' }>['childOperations'] = [];
            const port = context.hostReviewedChild;
            const parent = readHostAdmittedReviewedParentV1(port);
            if (!port || parent?.actionId !== 'projects.sources.moveToTeam'
                || !sameStrictJsonValue(withoutClientActionInput(parent.input), input)) return { kind: 'held', childOperations };

            let source: ProjectSourceV1 | undefined;
            let changed = false;
            let childInFlight = false;
            const invoke = async (child: Required<Pick<HostReviewedChildrenPlanV1['children'][number], 'action' | 'role' | 'input'>>) => {
                account.assertCurrent();
                context.signal?.throwIfAborted();
                childInFlight = true;
                const result = await port.invoke(child);
                if (!result.ok) {
                    childInFlight = false;
                    const code = result.errorCode;
                    const unsettled = isActionOutcomeUnknownErrorCodeV1(code)
                        || code === 'invalid_action_output' || code === 'result_too_large';
                    throw new MoveStopped(unsettled ? 'outcome_unknown' : 'held', result);
                }
                if (ActionApprovalRequestCreatedResultSchema.safeParse(result.result).success) {
                    childInFlight = false;
                    throw new MoveStopped('held');
                }
                // Keep the effect uncertain until the action-specific receipt has been parsed.
                return result.result;
            };

            try {
                const { inventory, plan: move } = await prepare(input, context);
                const current = await readProjectSourceTeamMoveSource(account, input, context);
                if (!current.ok) return current;
                source = current.source;

                // These deployments need a binding rewrite, token reissue or trigger
                // reauthorization before the old Account's authority can be withdrawn.
                if (inventory.usedSecrets.length || inventory.ciTokens.length || inventory.triggers.length) {
                    return { kind: 'held', source, childOperations };
                }
                for (const { grant } of move.machines) {
                    const receipt = MachineAccessMutationResultV1Schema.parse(await invoke(grant));
                    if (receipt.kind === 'refused') { childInFlight = false; throw new MoveStopped('held', moveFailure(receipt.code)); }
                    if (receipt.kind !== 'saved' || !sameStrictJsonValue(receipt.grant, {
                        machineId: grant.input.machineId, principal: move.team, level: grant.input.level,
                    })) throw new MoveStopped('outcome_unknown');
                    childInFlight = false;
                    changed = true;
                    if (receipt.readiness !== 'ready') throw new MoveStopped('held');
                }
                const withdrawals: (typeof move.artifacts)[number]['withdraw'][] = [];
                for (const { grant, withdraw } of move.artifacts) {
                    const receipt = ArtifactAccessGrantMutationResponseV1Schema.parse(await invoke(grant));
                    if (receipt.artifactId !== grant.input.artifactId || !receipt.grants.some(row =>
                        row.accessLevel === 'admin' && sameStrictJsonValue(row.principal, move.team))) throw new MoveStopped('outcome_unknown');
                    childInFlight = false;
                    changed ||= receipt.changed;
                    if (receipt.preparation?.status === 'pending') throw new MoveStopped('held');
                    if (receipt.grants.some(row => sameStrictJsonValue(row.principal, move.account))) withdrawals.push(withdraw);
                }
                const owner = ProjectSourcesUpdateOutputV1Schema.parse(await invoke(move.owner));
                if (!owner.ok) {
                    return changed ? { kind: 'partial', source: owner.current ?? source, childOperations } : owner;
                }
                if (owner.source.id !== source.id || owner.source.revision !== input.expectedRevision + 1
                    || !sameStrictJsonValue(owner.source.owner, move.team)) throw new MoveStopped('outcome_unknown');
                childInFlight = false;
                source = owner.source;
                changed = true;
                for (const withdraw of withdrawals) {
                    const receipt = ArtifactAccessGrantMutationResponseV1Schema.parse(await invoke(withdraw));
                    if (receipt.artifactId !== withdraw.input.artifactId) throw new MoveStopped('outcome_unknown');
                    childInFlight = false;
                    if (receipt.preparation?.status === 'pending' || receipt.grants.some(row =>
                        sameStrictJsonValue(row.principal, move.account))) throw new MoveStopped('held');
                }
                for (const { withdraw } of move.machines) {
                    if (!withdraw) continue;
                    const receipt = MachineAccessMutationResultV1Schema.parse(await invoke(withdraw));
                    childInFlight = false;
                    if (receipt.kind !== 'removed') throw new MoveStopped('held');
                }
                if (move.withdrawSource) {
                    const receipt = ProjectSourcesUpdateOutputV1Schema.parse(await invoke(move.withdrawSource));
                    if (!receipt.ok) return { kind: 'partial', source: receipt.current ?? source, childOperations };
                    if (receipt.source.id !== source.id || receipt.source.revision !== source.revision + 1
                        || !sameStrictJsonValue(receipt.source.audience, move.withdrawSource.input.patch.audience)) {
                        throw new MoveStopped('outcome_unknown');
                    }
                    childInFlight = false;
                    source = receipt.source;
                }
                if (source.owner?.kind !== 'team' || source.owner.teamId !== input.teamId) throw new MoveStopped('outcome_unknown');
                return { kind: 'completed', source: { ...source, owner: source.owner }, childOperations };
            } catch (error) {
                if (error instanceof ProjectSourceTeamMoveReadFailure) return error.result;
                const kind = childInFlight || error instanceof MoveStopped && error.kind === 'outcome_unknown' ? 'outcome_unknown'
                    : changed ? 'partial' : 'held';
                if (kind === 'held' && error instanceof MoveStopped && error.failure) return error.failure;
                if (kind === 'held' && !source && !(error instanceof MoveStopped)) return preparationFailure(error);
                return { kind, ...(source ? { source } : {}), childOperations };
            }
        },
    };
}
