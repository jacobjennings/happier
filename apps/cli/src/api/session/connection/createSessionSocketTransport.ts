import { io, type Socket } from 'socket.io-client';
import {
    ConnectedServiceIdSchema,
    CONNECTED_SERVICE_READER_SUPPORT_SOCKET_AUTH_FIELD,
    SESSION_PUBLISHER_BINDING_EVENT,
    SessionPublisherBindingEventSchema,
} from '@happier-dev/protocol';
import { readProcessInstanceFingerprintSync } from '@happier-dev/cli-common/processInstance';

import {
    computeManagedConnectionBackoffMs,
    DEFAULT_MANAGED_CONNECTION_POLICY,
    type ManagedConnectionTransport,
} from '@happier-dev/connection-supervisor';

import type { ClientToServerEvents, ServerToClientEvents } from '@/api/types';
import { createSocketTransportAdapter } from '@/api/connection/createSocketTransportAdapter';
import { configuration } from '@/configuration';
import { ensureSessionMachineAccessKeyBinding } from '@/api/session/ensureSessionMachineAccessKeyBinding';
import { beginSessionPublisherConnection, bindSessionPublisherConnection } from '@/daemon/sessionPublisherStopFence';
import { logger } from '@/ui/logger';
import { getSocketIoProxyOptions } from '@/utils/proxy/socketIoProxy';
import { delayUnrefAbortable } from '@/utils/time';
import { normalizeServerHttpBaseUrl, resolveServerHttpBaseUrl } from '@/session/transport/http/serverHttpBaseUrl';
import { resolveSessionControlSocketConnectTimeoutMs } from '@/session/transport/shared/sessionTimeouts';

async function attestPublisherBinding(
    connectionAttempt: Awaited<ReturnType<typeof beginSessionPublisherConnection>>,
    publisherGeneration: number,
    signal: AbortSignal,
): Promise<void> {
    const { backoffMinMs, backoffMaxMs, jitterRatio } = DEFAULT_MANAGED_CONNECTION_POLICY;
    for (let attempt = 1; !signal.aborted; attempt += 1) {
        try {
            await bindSessionPublisherConnection(connectionAttempt, publisherGeneration, signal);
            return;
        } catch (error) {
            if (signal.aborted) return;
            logger.warnFile('[API] Failed to attest local session publisher binding', error);
        }
        await delayUnrefAbortable(computeManagedConnectionBackoffMs({
            attempt, minMs: backoffMinMs, maxMs: backoffMaxMs, jitterRatio,
        }), signal);
    }
}

export function createSessionSocketTransport(params: Readonly<{
    token: string;
    sessionId: string;
    machineId?: string;
    serverUrl?: string;
    transports?: string[];
    env?: NodeJS.ProcessEnv;
}>): Readonly<{
    socket: Socket<ServerToClientEvents, ClientToServerEvents>;
    transport: ManagedConnectionTransport;
}> {
    const serverUrl = params.serverUrl
        ? normalizeServerHttpBaseUrl(params.serverUrl)
        : resolveServerHttpBaseUrl();
    const transports = params.transports ?? configuration.socketIoTransports;
    const env = params.env ?? process.env;

    const socket = io(serverUrl, {
        ...(transports ? { transports } : null),
        auth: {
            [CONNECTED_SERVICE_READER_SUPPORT_SOCKET_AUTH_FIELD]: ConnectedServiceIdSchema.options,
            token: params.token,
            clientType: 'session-scoped' as const,
            sessionId: params.sessionId,
            ...(params.machineId ? { machineId: params.machineId } : null),
        },
        path: '/v1/updates',
        reconnection: false,
        withCredentials: true,
        autoConnect: false,
        ...getSocketIoProxyOptions({ targetUrl: serverUrl, env }),
    });

    const socketTransport = createSocketTransportAdapter(socket, {
        connectTimeoutMs: resolveSessionControlSocketConnectTimeoutMs(),
    });
    const transportLifetime = new AbortController();
    let connectionAttempt: Awaited<ReturnType<typeof beginSessionPublisherConnection>> | undefined;
    let latestAttestation: { generation: number; controller: AbortController } | undefined;
    socket.on('disconnect', () => transportLifetime.abort());
    socket.on(SESSION_PUBLISHER_BINDING_EVENT, (payload) => {
        const parsed = SessionPublisherBindingEventSchema.safeParse(payload);
        if (transportLifetime.signal.aborted || !connectionAttempt || !parsed.success || parsed.data.sessionId !== params.sessionId) return;
        const generation = parsed.data.publisherGeneration;
        if (latestAttestation && latestAttestation.generation >= generation) return;
        latestAttestation?.controller.abort();
        const controller = new AbortController();
        latestAttestation = { generation, controller };
        // The relay deduplicates generation events. Retry this local write without reconnecting.
        void attestPublisherBinding(connectionAttempt, generation, AbortSignal.any([transportLifetime.signal, controller.signal]));
    });
    const transport: ManagedConnectionTransport = {
        ...socketTransport,
        async connect(): Promise<void> {
            if (socket.connected) return;
            await ensureSessionMachineAccessKeyBinding({
                serverUrl,
                token: params.token,
                sessionId: params.sessionId,
                machineId: params.machineId,
            });
            transportLifetime.signal.throwIfAborted();
            connectionAttempt = await beginSessionPublisherConnection({
                sessionId: params.sessionId,
                pid: process.pid,
                processInstanceFingerprint: readProcessInstanceFingerprintSync(process.pid),
            }, transportLifetime.signal);
            transportLifetime.signal.throwIfAborted();
            await socketTransport.connect();
        },
        async disconnect(options): Promise<void> {
            transportLifetime.abort();
            await socketTransport.disconnect(options);
        },
        async destroy(): Promise<void> {
            transportLifetime.abort();
            await socketTransport.destroy();
        },
    };

    return { socket, transport };
}
