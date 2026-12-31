import { callLiveCliApprovalDecision } from '@happier-dev/sync-client';
import { getRandomBytes } from '@/platform/cryptoRandom';
import { areServerAccountScopesEqual, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { userRequestLeaseOwner } from '@/sync/runtime/connectivity/userRequestLease';
import { createEphemeralServerSocketClient } from './createEphemeralServerSocketClient';
import { createScopedSocketConnectParams } from './createScopedSocketConnectParams';
import { resolveServerAccountRequestContext } from './resolveServerAccountRequestContext';

export async function liveCliApprovalRpcWithServerAccountScope(params: Readonly<{
    accountScope: ServerAccountScope;
    token: string;
    originScope: string;
    artifactId: string;
    signal?: AbortSignal;
    onDispatched?: (dispatched?: boolean) => void;
}>) {
    const releaseRequestLease = userRequestLeaseOwner.acquire();
    try {
        const context = await resolveServerAccountRequestContext({
            serverId: params.accountScope.serverId, preferScoped: true, signal: params.signal,
        });
        if (context.scope !== 'scoped') throw new Error('Live approval requires an authenticated Home scope');
        let carrierCustodyTransferred = false;
        try {
            if (context.token !== params.token || !areServerAccountScopesEqual({
                serverId: context.targetServerId, accountId: context.targetAccountId,
            }, params.accountScope)) throw new Error('Live approval Home credentials changed');
            const socket = await createEphemeralServerSocketClient({
                ...createScopedSocketConnectParams(context, () => {
                    carrierCustodyTransferred = true;
                    return context.release;
                }),
                signal: params.signal,
            });
            try {
                return await callLiveCliApprovalDecision({ socket, scope: params.originScope,
                    artifactId: params.artifactId, signal: params.signal,
                    onDispatched: params.onDispatched, randomBytes: getRandomBytes });
            } finally {
                socket.disconnect();
            }
        } finally {
            if (!carrierCustodyTransferred) await context.release?.();
        }
    } finally {
        releaseRequestLease();
    }
}
