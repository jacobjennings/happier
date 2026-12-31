import {
    DaemonMachineServiceLogsResourceReadResponseSchema,
    DaemonPluginUiResourceWatchOpenResponseSchema,
    DaemonPluginUiResourceWatchNextResponseSchema,
    DaemonPluginUiResourceWatchCloseResponseSchema,
} from '@happier-dev/protocol/daemon/contributionRegistryProjection';
import type { MachineServiceLogsResourceContinuationV1Schema, PluginUiMachineServiceLogsReadReferenceV1Schema } from '@happier-dev/protocol/daemon/contributionRegistryProjection';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { ManagedServiceNativeLogResultV1Schema } from '@happier-dev/protocol';
import { decodeBase64 } from '@happier-dev/protocol/crypto/base64';
import type { z } from 'zod/mini';

import { randomUUID } from '@/platform/randomUUID';
import type { ServerAccountScopeLifetime } from '@/sync/domains/scope/serverAccountScope';
import { captureLazyActionAccountContext } from './actions/actionAccountContext';
import { executeOriginalAccountMachineAction } from '@/sync/api/externalActionAccountTransport';

export type MachineServiceLogsReference = z.infer<typeof PluginUiMachineServiceLogsReadReferenceV1Schema>;
type Continuation = z.infer<typeof MachineServiceLogsResourceContinuationV1Schema>;
type Operands = Pick<Parameters<typeof executeOriginalAccountMachineAction>[0], 'resourceContinuation' | 'machineServiceLogsGeneration'>;
type MachineInput = Readonly<{ serverId: string; machineId: string }>;

export function isMachineServiceLogsSourceChanged(code: string): boolean {
    return code === 'service_generation_changed' || code === 'expired_resource';
}

export async function executeMachineServiceRead(
    lifetime: ServerAccountScopeLifetime,
    actionId: 'machines.services.list' | 'machines.services.logs.read',
    input: MachineInput,
    signal?: AbortSignal,
    operands?: Operands,
) {
    const account = await captureLazyActionAccountContext(input.serverId, signal);
    try {
        if (account.accountId !== lifetime.scope.accountId || !lifetime.isCurrent()) {
            return { ok: false as const, errorCode: 'action_account_scope_changed', error: 'action_account_scope_changed' };
        }
        const result = await executeOriginalAccountMachineAction({
            account, actionId, input, machineId: input.machineId, requestId: randomUUID(), ...operands,
            ...(signal ? { signal } : {}),
        });
        if (!lifetime.isCurrent()) return { ok: false as const, errorCode: 'action_account_scope_changed', error: 'action_account_scope_changed' };
        return result;
    } finally {
        account.dispose();
    }
}

export function createMachineServiceLogsTransport(lifetime: ServerAccountScopeLifetime, resource: MachineServiceLogsReference) {
    const target = { machineId: resource.input.machineId, resource };
    const invoke = (request: Continuation, signal?: AbortSignal) =>
        executeMachineServiceRead(lifetime, 'machines.services.logs.read', resource.input, signal, { resourceContinuation: request });
    return {
        async read(signal: AbortSignal) {
            const execution = await invoke({ method: RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ, params: target }, signal);
            if (!execution.ok) throw Object.assign(new Error(execution.errorCode), { code: execution.errorCode });
            const response = DaemonMachineServiceLogsResourceReadResponseSchema.parse(execution.result);
            return ManagedServiceNativeLogResultV1Schema.parse(JSON.parse(new TextDecoder().decode(decodeBase64(response.bytesBase64, 'base64'))));
        },
        async open(subscriptionId: string, signal?: AbortSignal) {
            const execution = await invoke({ method: RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN, params: { ...target, subscriptionId } }, signal);
            const result = execution.ok ? DaemonPluginUiResourceWatchOpenResponseSchema.parse(execution.result)
                : { ok: false as const, code: execution.errorCode, reason: 'stale_occurrence' as const };
            return { supported: true as const, result };
        },
        async next(subscriptionId: string, signal: AbortSignal) {
            const request = { method: RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_NEXT, params: { ...target, subscriptionId } } as const;
            const execution = await invoke(request, signal).catch(() => null);
            if (!execution || (!execution.ok && execution.errorCode === 'outcome_uncertain')) {
                return { supported: false as const, reason: signal.aborted ? 'aborted' as const : 'error' as const };
            }
            if (execution.ok) return { supported: true as const, result: DaemonPluginUiResourceWatchNextResponseSchema.parse(execution.result) };
            const code = execution.errorCode;
            if (code === 'plugin_resource_subscription_unknown') {
                return { supported: true as const, result: { ok: false as const, code, reason: 'unknown_subscription' as const } };
            }
            return { supported: true as const, result: {
                ok: true as const, status: 'event' as const,
                event: { version: 1 as const, subscriptionId, kind: 'error' as const,
                    code: isMachineServiceLogsSourceChanged(code) ? 'expired_resource' as const : 'unavailable' as const,
                    diagnostics: [code] },
            } };
        },
        async close(subscriptionId: string) {
            const execution = await invoke({ method: RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_CLOSE, params: { ...target, subscriptionId } });
            if (execution.ok) DaemonPluginUiResourceWatchCloseResponseSchema.parse(execution.result);
        },
    };
}
