import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { DaemonProviderUsageRefreshRequestV1Schema, DaemonProviderUsageRefreshResponseV1Schema } from '@happier-dev/protocol/rpc/providers';
import { createProviderErrorV1 } from '@happier-dev/protocol/providers/errors';

import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import type { RpcHandlerContext } from '@/api/rpc/types';
import type { RuntimeProviderServices, RuntimeProviderUsageScope } from '@/providers/probe/runtimeServices';
import { readRequesterAccountActionContext } from '@/daemon/sessionEncryption/requesterAccountActionContext';
import { prepareProviderConnectionsCatalogForCli } from '@/providers/settings/hydrate';

export type MachineProviderUsageRefresh = Readonly<{
  refresh: RuntimeProviderServices['refreshUsage'];
  resolveInstalledScope(context: RpcHandlerContext): Promise<RuntimeProviderUsageScope | null>;
}>;

export function registerMachineProviderUsageRpcHandler(input: Readonly<{
  rpcHandlerManager: Pick<RpcHandlerManager, 'registerHandler'>;
  machineId: string;
  isEnabled(): boolean;
  usage: MachineProviderUsageRefresh;
}>): void {
  input.rpcHandlerManager.registerHandler(RPC_METHODS.DAEMON_PROVIDERS_USAGE_REFRESH, async (raw, context) => {
    const request = DaemonProviderUsageRefreshRequestV1Schema.parse(raw);
    const refuse = (code: 'provider_feature_disabled' | 'provider_not_enabled_on_machine'
      | 'provider_authorization_changed' | 'provider_catalog_unavailable') =>
      DaemonProviderUsageRefreshResponseV1Schema.parse({ status: 'error', error: createProviderErrorV1(code, request) });
    if (!input.isEnabled()) return refuse('provider_feature_disabled');
    if (request.machineId !== input.machineId) return refuse('provider_not_enabled_on_machine');
    if (!context) return refuse('provider_authorization_changed');

    const authorization = context.localActionContext?.externalActionExecutionAuthorization ?? context.callerInputAuthorization;
    let scope: RuntimeProviderUsageScope | null;
    if (authorization) {
      // The exact private requester reader arrives only from the admitted
      // Action. A transported binding alone cannot open Account material.
      const requester = readRequesterAccountActionContext(authorization);
      const binding = authorization.binding;
      if (!requester || binding.actionId !== 'providers.usage.refresh'
        || binding.machineId !== request.machineId
        || binding.accountId !== binding.custodianAccountId
        || (context.machineAdmission && (binding.installationId !== context.machineAdmission.installationId
          || binding.accountId !== context.machineAdmission.actorAccountId))) return refuse('provider_authorization_changed');
      const operation = requester.savedSecretOperationContext;
      const snapshot = operation.readSnapshot();
      if (!snapshot?.scopeKey || !await requester.isCurrent()) return refuse('provider_authorization_changed');
      const catalog = await prepareProviderConnectionsCatalogForCli({
        expectedScopeKey: snapshot.scopeKey, operationContext: operation, signal: context.signal,
      });
      if (catalog.status !== 'ready') return refuse('provider_catalog_unavailable');
      scope = { getAccountSettingsSnapshot: operation.readSnapshot, savedSecretOperationContext: operation,
        isAccountCurrent: () => operation.isCurrent(context.signal) };
    } else {
      const admission = context.machineAdmission;
      if (!admission || admission.machineId !== request.machineId || admission.actorAccountId !== admission.custodianAccountId) {
        return refuse('provider_authorization_changed');
      }
      scope = await input.usage.resolveInstalledScope(context);
    }
    if (!scope) return refuse('provider_authorization_changed');
    return DaemonProviderUsageRefreshResponseV1Schema.parse(await input.usage.refresh(request, context.signal, scope));
  });
}
