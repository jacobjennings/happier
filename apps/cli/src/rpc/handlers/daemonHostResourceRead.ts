import { computePluginUiArtifactSha256DigestV1 } from '@happier-dev/protocol/plugins/ui';
import { PluginError } from '@happier-dev/plugin-sdk';
import { ManagedServiceNativeLogResultV1Schema, type ManagedServiceNativeLogResultV1 } from '@happier-dev/protocol';
import type { MachineServiceLogsResourceContinuationV1Schema } from '@happier-dev/protocol/daemon/contributionRegistryProjection';
import {
    DaemonPluginUiResourceWatchCloseResponseSchema,
    DaemonPluginUiResourceWatchNextResponseSchema,
    DaemonPluginUiResourceWatchOpenResponseSchema,
} from '@happier-dev/protocol/daemon/contributionRegistryProjection';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import type { z } from 'zod/mini';

import type { RpcHandlerContext } from '@/api/rpc/types';
import { readRetainedVerifiedExternalActionRequester } from '@/daemon/agentIsolation/agentIsolationLaunchPolicy';
import type { PluginUiResourceWatchOwner } from '@/plugins/runtime/invocation/services/uiResourceWatch';

type Continuation = z.infer<typeof MachineServiceLogsResourceContinuationV1Schema>;
type Watches = Pick<PluginUiResourceWatchOwner, 'openHost' | 'next' | 'close'>;
type Observation = NonNullable<NonNullable<NonNullable<RpcHandlerContext['machineServiceLogsActionContext']>['machineServiceLogsResource']>['observation']>;

function serialize(value: ManagedServiceNativeLogResultV1) {
    const bytes = Buffer.from(JSON.stringify(value), 'utf8');
    return { bytes, digest: computePluginUiArtifactSha256DigestV1(bytes) };
}

/** Receiving adapter for the exact original logs Action admitted by the daemon. */
export async function invokeDaemonMachineServiceLogsResource(
    request: Continuation,
    rpc: RpcHandlerContext,
    watches?: Watches,
) {
    const authorization = rpc.callerInputAuthorization;
    const context = rpc.machineServiceLogsActionContext;
    const requester = readRetainedVerifiedExternalActionRequester(authorization);
    const executor = authorization?.requesterAccountExecutor;
    if (!requester || !executor || !context?.machineServiceLogsResource || authorization !== context.externalActionExecutionAuthorization) {
        throw new PluginError({ code: 'service_admission_unavailable' });
    }
    rpc.signal.throwIfAborted();
    const actionId = 'machines.services.logs.read';
    const { resource } = request.params;
    const read = async (observation?: Observation) => {
        const result = await executor.execute(actionId, resource.input, {
            ...context,
            machineServiceLogsResource: { expectedGeneration: resource.expectedGeneration, sourceRevision: resource.sourceRevision,
                ...(observation ? { observation } : {}) },
        });
        rpc.signal.throwIfAborted();
        if (!result.ok) throw new PluginError({ code: result.errorCode });
        const parsed = ManagedServiceNativeLogResultV1Schema.safeParse(result.result);
        if (!parsed.success) throw new PluginError({ code: 'service_unavailable' });
        return parsed.data;
    };
    if (request.method === RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ) {
        const { bytes, digest } = serialize(await read());
        return { ok: true as const, resource, digest, contentType: 'application/json' as const, bytesBase64: bytes.toString('base64') };
    }
    if (!watches) throw new PluginError({ code: 'service_admission_unavailable' });
    const scope = { hostAccountId: requester.authorization.binding.accountId, subscriptionId: request.params.subscriptionId, resource };
    switch (request.method) {
        case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN: {
            const opened = await watches.openHost({
                accountId: scope.hostAccountId, subscriptionId: scope.subscriptionId, resource,
                async bind(signal, emit, end) {
                    let subscription: Parameters<Observation['accept']>[0] | undefined;
                    const retire = () => end();
                    rpc.signal.addEventListener('abort', retire, { once: true });
                    try {
                        const result = await read({
                            signal,
                            retire,
                            emit(value) {
                                if (value.kind === 'unavailable') end({ code: 'unavailable', diagnostics: [value.reason] });
                                else if (value.kind === 'source-changed' || value.page.sourceRevision !== resource.sourceRevision) end();
                                else emit(serialize(value).digest);
                            },
                            accept(value) { subscription = value; },
                        });
                        if (result.kind === 'source-changed') throw new PluginError({ code: 'expired_resource' });
                        if (result.kind !== 'page' || !subscription) throw new PluginError({ code: 'service_unavailable' });
                        return { digest: serialize(result).digest, dispose: () => subscription?.dispose() };
                    } catch (error) {
                        await subscription?.dispose();
                        throw error;
                    } finally {
                        rpc.signal.removeEventListener('abort', retire);
                    }
                },
            });
            return DaemonPluginUiResourceWatchOpenResponseSchema.parse({ ok: true, ...opened });
        }
        case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_NEXT: {
            const result = await watches.next({ ...scope, signal: rpc.signal,
                ...(request.params.waitMs === undefined ? {} : { waitMs: request.params.waitMs }) });
            return DaemonPluginUiResourceWatchNextResponseSchema.parse({ ok: true, ...result });
        }
        case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_CLOSE:
            return DaemonPluginUiResourceWatchCloseResponseSchema.parse({ ok: true, closed: await watches.close(scope) });
    }
}
