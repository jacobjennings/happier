import { mkdir, readFile, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname } from 'node:path';
import { Server } from 'socket.io';
import { expect, it, vi } from 'vitest';

import { readProcessInstanceFingerprintSync } from '@happier-dev/cli-common/processInstance';
import { SESSION_PUBLISHER_BINDING_EVENT } from '@happier-dev/protocol';

import { reloadConfiguration } from '@/configuration';
import { withSessionPublisherStopFence } from '@/daemon/sessionPublisherStopFence';
import { createDeferred } from '@/testkit/async/deferred';
import { withTempDir } from '@/testkit/fs/tempDir';

import { createSessionSocketTransport } from './createSessionSocketTransport';

vi.mock('node:fs/promises', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs/promises')>();
    return { ...fs, mkdir: vi.fn(fs.mkdir), readFile: vi.fn(fs.readFile), rename: vi.fn(fs.rename) };
});

it('recovers the publisher stop fence on the same socket after one local write failure', async () => {
    await withTempDir('publisher-attestation-', async (happyHomeDir) => {
        const http = createServer();
        const relay = new Server(http, { path: '/v1/updates' });
        const sessionId = 'publisher-attestation';
        const processInstanceFingerprint = readProcessInstanceFingerprintSync(process.pid);
        if (!processInstanceFingerprint) throw new Error('Missing process instance fingerprint');
        const transports: ReturnType<typeof createSessionSocketTransport>[] = [];
        const stopEffect = vi.fn(async () => {});
        const stop = (expectedPublisherGeneration: number) => withSessionPublisherStopFence({
            happyHomeDir, sessionId, pid: process.pid, processInstanceFingerprint, expectedPublisherGeneration,
        }, stopEffect);

        vi.stubEnv('HAPPIER_HOME_DIR', happyHomeDir);
        reloadConfiguration();
        try {
            await new Promise<void>((resolve, reject) => {
                http.once('error', reject);
                http.listen(0, '127.0.0.1', resolve);
            });
            const address = http.address();
            if (!address || typeof address === 'string') throw new Error('Missing loopback address');
            const serverUrl = `http://127.0.0.1:${address.port}`;
            async function openRunner() {
                const runner = createSessionSocketTransport({
                    token: 'test-token', sessionId, serverUrl,
                    transports: ['websocket'],
                });
                transports.push(runner);
                await runner.transport.connect();
                const relaySocket = relay.sockets.sockets.get(runner.socket.id ?? '');
                if (!relaySocket) throw new Error('Runner socket did not connect to the relay');
                return { ...runner, relaySocket };
            }

            const previous = await openRunner();
            const current = await openRunner();
            const currentSocketId = current.socket.id;

            // Deliver the old event after the newer socket has made the disk record pending.
            vi.mocked(readFile).mockClear();
            previous.relaySocket.emit(SESSION_PUBLISHER_BINDING_EVENT, { sessionId, publisherGeneration: 1 });
            await vi.waitFor(() => expect(vi.mocked(readFile).mock.calls.some(([path]) =>
                typeof path === 'string' && basename(path) === 'binding.json',
            )).toBe(true));
            expect(await stop(1)).toEqual({ ok: false, reason: 'publisher_generation_unattested' });

            // Fail the publication's atomic rename and enqueue a Stop while the binding is pending.
            const pendingStop = createDeferred<Awaited<ReturnType<typeof stop>>>();
            const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
            let failPublication = true;
            vi.mocked(rename).mockImplementation(async (source, target) => {
                if (failPublication && typeof target === 'string' && basename(target) === 'binding.json') {
                    failPublication = false;
                    const stopWhilePending = stop(2);
                    const bindingDirectory = dirname(target);
                    // Stop has entered the filesystem. Hold later attempts outside the lock
                    // until it reads the pending record, even if the retry timer fires first.
                    vi.mocked(mkdir).mockImplementation(async (path, options) => {
                        if (path === bindingDirectory) await stopWhilePending;
                        return fs.mkdir(path, options);
                    });
                    pendingStop.resolve(stopWhilePending);
                    throw Object.assign(new Error('Injected binding publication failure'), { code: 'EIO' });
                }
                await fs.rename(source, target);
            });
            current.relaySocket.emit(SESSION_PUBLISHER_BINDING_EVENT, { sessionId, publisherGeneration: 2 });
            expect(await pendingStop.promise).toEqual({ ok: false, reason: 'publisher_generation_unattested' });
            expect(stopEffect).not.toHaveBeenCalled();

            await vi.waitFor(async () => {
                expect(await stop(1)).toEqual({ ok: false, reason: 'publisher_generation_mismatch' });
            }, { timeout: 5_000 });
            expect(stopEffect).not.toHaveBeenCalled();
            expect(current.socket.connected).toBe(true);
            expect(current.socket.id).toBe(currentSocketId);
            expect(await stop(2)).toEqual({ ok: true, value: undefined });
            expect(stopEffect).toHaveBeenCalledTimes(1);
        } finally {
            for (const { transport } of transports) {
                await transport.disconnect();
                await transport.destroy();
            }
            await relay.close();
            vi.mocked(mkdir).mockReset();
            vi.mocked(rename).mockReset();
            vi.unstubAllEnvs();
            reloadConfiguration();
        }
    });
});
