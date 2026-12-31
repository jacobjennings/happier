import type { ActionExecutorContext, ActionExecutorDeps } from '@happier-dev/protocol/actions/executor/types';
import { getActionSpec } from '@happier-dev/protocol/actions/actionSpecs';
import { bindHomeDomainHttpRequestV1 } from '@happier-dev/protocol/actions/homeDomainHttpBinding';
import {
    DeploymentActionFailureV1Schema,
    DeploymentActionInputSchemasV1,
    DeploymentActionOutputSchemasV1,
    type DeploymentActionInputV1,
    type DeploymentActionOutputV1,
} from '@happier-dev/protocol/deployments/deploymentActionsV1';

import { homeDomainFailureCode } from '@/sync/api/home/homeDomainActions';
import { requestHomeDomain } from '@/sync/api/home/homeServerActionTransport';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import type { LazyActionAccountContext } from '@/sync/ops/actions/actionAccountContext';

type DeploymentInventoryAction = 'deployments.environments.list' | 'deployments.environments.get'
    | 'deployments.receipts.list' | 'deployments.domains.list';

/** The Home owns the inventory and its coverage. Use the existing Action's wire binding. */
export function createDeploymentInventoryActions(account: LazyActionAccountContext) {
    return async (actionId: DeploymentInventoryAction, input: DeploymentActionInputV1, context: ActionExecutorContext):
        ReturnType<NonNullable<ActionExecutorDeps['deploymentAction']>> => {
        const failure = (errorCode: string) => ({ ok: false as const, errorCode, error: errorCode });
        if (!areServerProfileIdentifiersEquivalent(input.serverId, account.serverId)) return failure('action_account_scope_changed');
        const spec = getActionSpec(actionId);
        if (!spec.serverTransport) return failure('unsupported_action');
        const target = { ...input, serverId: account.serverIdentityId ?? account.serverId };
        const bound = bindHomeDomainHttpRequestV1({ transport: spec.serverTransport,
            inputSchema: DeploymentActionInputSchemasV1[actionId], input: target });
        const result = await requestHomeDomain<DeploymentActionOutputV1>({
            scope: account.accountLifetime.scope, path: bound.path, method: bound.method, input: bound.body,
            schema: DeploymentActionOutputSchemasV1[actionId], effect: 'read', signal: context.signal, requestAuthority: account,
            errorSchema: { safeParse: value => {
                const parsed = DeploymentActionFailureV1Schema.safeParse({ ok: false, error: value });
                return parsed.success ? { success: true, data: parsed.data.error } : { success: false };
            } },
        });
        return result.ok ? result.value : failure(homeDomainFailureCode(result.failure));
    };
}
