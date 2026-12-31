import { io, type Socket } from 'socket.io-client';
import {
    ConnectedServiceIdSchema,
    CONNECTED_SERVICE_READER_SUPPORT_SOCKET_AUTH_FIELD,
    SESSION_PUBLISHER_BINDING_EVENT,
    SessionPublisherBindingEventSchema,
} from '@happier-dev/protocol';
import { readProcessInstanceFingerprintSync } from '@happier-dev/cli-common/processInstance';

import type { ManagedConnectionTransport } from '@happier-dev/connection-supervisor';

import type { ClientToServerEvents, ServerToClientEvents } from '@/api/types';
import { createSocketTransportAdapter } from '@/api/connection/createSocketTransportAdapter';
import { configuration } from '@/configuration';
import { ensureSessionMachineAccessKeyBinding } from '@/api/session/ensureSessionMachineAccessKeyBinding';
import { beginSessionPublisherConnection, bindSessionPublisherConnection } from '@/daemon/sessionPublisherStopFence';
import { logger } from '@/ui/logger';
import { getSocketIoProxyOptions } from '@/utils/proxy/socketIoProxy';
import { normalizeServerHttpBaseUrl, resolveServerHttpBaseUrl } from '@/session/transport/http/serverHttpBaseUrl';
import { resolveSessionControlSocketConnectTimeoutMs } from '@/session/transport/shared/sessionTimeouts';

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
    socket.on(SESSION_PUBLISHER_BINDING_EVENT, (payload) => {
        const parsed = SessionPublisherBindingEventSchema.safeParse(payload);
        if (!connectionAttempt || !parsed.success || parsed.data.sessionId !== params.sessionId) return;
        void bindSessionPublisherConnection(connectionAttempt, parsed.data.publisherGeneration).catch((error) => {
            logger.warn('[API] Failed to attest local session publisher binding', error);
        });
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
