import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Disposable, PluginInvocationContext } from '@happier-dev/plugin-sdk';
import type { ExecService, PluginProcessResult, PluginProcessTerminationRequest } from '@happier-dev/plugin-sdk/exec';
import type { ManagedServiceNativeLogReadV1 } from '@happier-dev/plugin-sdk/managed-services';
import { computePluginUiArtifactSha256DigestV1 } from '@happier-dev/protocol/plugins/ui';

import { MANAGED_SERVICE_NATIVE_LOG_PAGE_BYTES as maxBytes } from '../../../../../cli/src/plugins/runtime/invocation/services/managedServiceNativeLogBudget';
import { systemdRuntime } from '../../../../../../packages/plugins/machine-services/src/systemd';

const runFile = promisify(execFile);
const unit = 'happier-journal-fixture.service';
const machine = '2233445566778899aabbccddeeff0011';
const boot = '112233445566778899aabbccddeeff00';
const digest = (value: unknown) =>
    computePluginUiArtifactSha256DigestV1(new TextEncoder().encode(JSON.stringify(value)));

/** The only process substitution redirects journalctl to a private journal file. */
export function createSystemdJournalFixture() {
    const directory = mkdtempSync(join(tmpdir(), 'happier-service-journal-'));
    const file = join(directory, 'service.journal');
    const lifetime = new AbortController();
    let sequence = 0;
    const append = (...lines: string[]) => {
        const input = lines.map(line => {
            const index = ++sequence;
            return `__REALTIME_TIMESTAMP=${1_800_000_000_000_000 + index}\n__MONOTONIC_TIMESTAMP=${index}\n`
                + `_MACHINE_ID=${machine}\n_BOOT_ID=${boot}\n_SYSTEMD_UNIT=${unit}\nMESSAGE=${line}\n\n`;
        }).join('');
        execFileSync('/usr/lib/systemd/systemd-journal-remote', ['--split-mode=none', `--output=${file}`, '-'], { input, stdio: 'pipe' });
        // The offline importer can write via mmap without the notification
        // journald emits for followers. Notify the same filesystem boundary.
        const now = new Date();
        utimesSync(file, now, now);
    };
    try {
        append('oldest journal line', ...Array.from({ length: 24 }, (_, index) => `entry ${index}: ${'x'.repeat(maxBytes / 16)}`));
    } catch (error) {
        rmSync(directory, { recursive: true });
        throw error;
    }
    const argsFor = (args: readonly string[] = []) => [`--file=${file}`, ...args];
    const exec: Pick<ExecService, 'run' | 'spawn'> = {
        async run(request, options) {
            const { stdout, stderr } = await runFile('journalctl', argsFor(request.args), {
                encoding: 'buffer', signal: options?.signal, env: { ...process.env, ...request.env },
            });
            return { stdout, stderr, stdoutTruncated: false, stderrTruncated: false,
                termination: { observed: { kind: 'exit', exitCode: 0 }, requestedBy: { kind: 'none' } } };
        },
        async spawn(request, options) {
            options?.signal?.throwIfAborted();
            const child = spawn('journalctl', argsFor(request.args), { env: { ...process.env, ...request.env }, stdio: ['ignore', 'pipe', 'pipe'] });
            const stderr: Buffer[] = [];
            child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
            let requestedBy: PluginProcessTerminationRequest = { kind: 'none' };
            const stop = (reason: 'abort' | 'dispose') => {
                if (requestedBy.kind === 'none' && child.exitCode === null && child.signalCode === null) {
                    requestedBy = { kind: reason };
                    child.kill();
                }
            };
            const abort = () => stop('abort');
            options?.signal?.addEventListener('abort', abort, { once: true });
            const done = new Promise<PluginProcessResult>((resolve, reject) => {
                child.once('error', reject);
                child.once('close', (exitCode, signal) => resolve({
                    termination: { requestedBy, observed: signal ? { kind: 'signal', signal } : { kind: 'exit', exitCode: exitCode ?? 1 } },
                    stdout: new Uint8Array(), stderr: Buffer.concat(stderr), stdoutTruncated: false, stderrTruncated: false,
                }));
            }).finally(() => options?.signal?.removeEventListener('abort', abort));
            return {
                async write() { throw new Error('journalctl has no stdin'); },
                async closeStdin() {},
                wait: () => done,
                onOutput(listener) {
                    let sequence = 0;
                    const receive = (data: Buffer) => listener({ sequence: ++sequence, stream: 'stdout', data });
                    child.stdout.on('data', receive);
                    return { dispose() { child.stdout.off('data', receive); } };
                },
                async dispose() { stop('dispose'); await done; },
            };
        },
    };
    const fs: Pick<PluginInvocationContext['services']['fs'], 'observeMachinePath'> = {
        async observeMachinePath({ absolutePath }, emit, options) {
            if (absolutePath !== file) throw new Error('Unexpected journal path');
            const read = async () => {
                const info = await stat(absolutePath);
                return { identity: `${info.dev}:${info.ino}`, size: info.size };
            };
            const watcher = watch(absolutePath, { signal: options?.signal }, () => {
                void read().then(value => emit({ kind: 'changed', ...value }),
                    () => emit({ kind: 'unavailable', code: 'fixture_journal_unavailable', retryable: false }));
            });
            try { return { ...await read(), read, dispose: () => watcher.close() }; }
            catch (error) { watcher.close(); throw error; }
        },
    };
    // Only these SDK IO ports are consumed by the actual systemd adapter.
    const context = { signal: lifetime.signal, services: { exec, fs } } as PluginInvocationContext;
    const logs = systemdRuntime.nativeServiceLifecycle!.logs!;
    const instance = { adapter: { pluginId: 'happier.machine.services', localId: 'systemd' }, nativeResourceId: `system/${unit}` };
    type ActiveWatch = { subscription?: Disposable; digest: ReturnType<typeof digest> | null; wake?: () => void };
    const watches = new Map<string, ActiveWatch>();
    const close = async (id: string) => {
        const active = watches.get(id);
        if (!active) return;
        watches.delete(id);
        active.wake?.();
        await active.subscription?.dispose();
    };
    return {
        append,
        read: (cursor?: ManagedServiceNativeLogReadV1['cursor']) =>
            logs(instance, { kind: 'read', maxBytes, signal: lifetime.signal, ...(cursor ? { cursor } : {}) }, context),
        async open(id: string, sourceRevision: string) {
            await close(id);
            const active: ActiveWatch = { digest: null };
            active.subscription = await logs(instance, { kind: 'watch', maxBytes, signal: lifetime.signal, emit(value) {
                if (value.kind !== 'page' || value.page.sourceRevision !== sourceRevision) return;
                active.digest = digest(value);
                active.wake?.();
            } }, context);
            watches.set(id, active);
        },
        async nextDigest(id: string, previous: ReturnType<typeof digest>) {
            const active = watches.get(id);
            if (!active) throw new Error('Journal watch is missing');
            while (watches.get(id) === active) {
                if (active.digest && active.digest !== previous) return active.digest;
                await new Promise<void>(resolve => { active.wake = resolve; });
            }
            throw new Error('Journal watch closed before it observed an append');
        },
        close,
        async dispose() {
            lifetime.abort();
            try { await Promise.all([...watches.keys()].map(close)); }
            finally { rmSync(directory, { recursive: true }); }
        },
    };
}
