import { expect, it, onTestFinished, vi } from 'vitest';
import type { PluginInvocationContext } from '@happier-dev/plugin-sdk';
import { ingestPluginManifestV2 } from '@happier-dev/protocol/plugins/manifest/ingest';

import machineServicesManifest from '../../../../../assets/bundled-plugin-manifests/machine-services.json';
import { systemdRuntime } from '../../../../../../../packages/plugins/machine-services/src/systemd';
import { createSystemdJournalFile } from '../../../../../../../packages/plugins/machine-services/src/testkit/systemdJournalFile';
import { resolveManifestHostAccessRequestsForQualifiedContribution } from '@/plugins/runtime/hostAccess/manifestRequests';
import { createManagedServiceNativeLogs, MANAGED_SERVICE_NATIVE_LOG_PAGE_BYTES } from '@/plugins/runtime/invocation/services/managedServiceNativeLogs';
import { createProductionPluginInvocationServiceOwners } from '@/plugins/runtime/invocation/services/production';

it.skipIf(process.env.HAPPIER_TEST_SYSTEMD_JOURNAL !== '1')('admits the bundled systemd journal and observes append and replacement through daemon services', async () => {
    const manifest = ingestPluginManifestV2(machineServicesManifest);
    if (!manifest.ok) throw new Error(`Machine services manifest was refused: ${JSON.stringify(manifest.diagnostics)}`);
    const journal = createSystemdJournalFile(MANAGED_SERVICE_NATIVE_LOG_PAGE_BYTES);
    const lifetime = new AbortController();
    const owners = createProductionPluginInvocationServiceOwners({ loggerSink: { write() {} }, exec: {
        // Select the scheduled host's real tool and isolate its input file.
        resolveExecutable: async () => ({ command: '/usr/bin/journalctl', args: [`--file=${journal.file}`] }),
        resolvePath: async () => { throw new Error('The journal read does not use a Workspace'); },
    } });
    const seed = { plugin: { id: manifest.manifest.id, version: manifest.manifest.version },
        contribution: { id: 'systemd', qualifiedId: `${manifest.manifest.id}/projectNativeAdapters/systemd` },
        occurrenceId: 'journal-source', correlationId: 'journal-source', surface: 'cli' as const,
        signal: lifetime.signal, isOccurrenceCurrent: () => !lifetime.signal.aborted };
    const hostAccessRequests = resolveManifestHostAccessRequestsForQualifiedContribution({ manifest: manifest.manifest,
        pluginId: seed.plugin.id, contribution: seed.contribution });
    if (!hostAccessRequests) throw new Error('Native adapter HostAccess was refused');
    const operation = { filesystemRoots: { pluginData: journal.directory, projects: new Map<string, string>() }, hostAccessRequests };
    const services = owners.createOperationServices(seed, { ...operation, executionKind: 'machine_native' });
    const context: PluginInvocationContext = { plugin: seed.plugin, contribution: seed.contribution,
        signal: seed.signal, surface: seed.surface, invokedAtMs: 0, services };
    const instance = { adapter: { pluginId: manifest.manifest.id, localId: 'systemd' }, nativeResourceId: `system/${journal.unit}` };
    const nativeLogs = systemdRuntime.nativeServiceLifecycle!.logs!;
    const secret = 'fixture-value-to-mask';
    const logs = createManagedServiceNativeLogs({ signal: lifetime.signal, maxBytes: MANAGED_SERVICE_NATIVE_LOG_PAGE_BYTES,
        isCurrent: seed.isOccurrenceCurrent, redactedValues: () => [secret],
        invoke: request => request.kind === 'read' ? nativeLogs(instance, request, context) : nativeLogs(instance, request, context) });
    onTestFinished(async () => {
        lifetime.abort();
        try { await logs.dispose(); } finally {
            try { await owners.dispose(); } finally { journal.dispose(); }
        }
    });
    const ordinary = owners.createOperationServices(seed, operation);
    await expect(ordinary.fs.observeMachinePath({ absolutePath: journal.file }, () => {}))
        .rejects.toMatchObject({ code: 'plugin_fs_machine_context_required' });
    const first = await logs.read();
    if (first.kind !== 'page') throw new Error(`Native journal read returned ${first.kind}`);
    expect(first.page).toMatchObject({ truncated: true, text: expect.stringMatching(/entry 22:[\s\S]+entry 23:/u) });

    const emit = vi.fn();
    const subscription = await logs.watch({ emit });
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(first));
    journal.append(`after page boundary ${secret}`);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'page', page: expect.objectContaining({ sourceRevision: first.page.sourceRevision,
            text: expect.stringContaining('after page boundary [REDACTED]') }),
    })));
    const appended = await logs.read();
    expect(appended).toMatchObject({ kind: 'page', page: { sourceRevision: first.page.sourceRevision,
        text: expect.stringContaining('after page boundary [REDACTED]') } });
    journal.replace('replacement must not reach the original watch');
    await vi.waitFor(() => expect(emit).toHaveBeenLastCalledWith({ kind: 'source-changed', sourceRevision: expect.any(String) }));
    expect(emit.mock.calls.flat().some(value => value.kind === 'page' && value.page.text.includes('replacement must not'))).toBe(false);
    await subscription.dispose();

    const oversized = 'x'.repeat(MANAGED_SERVICE_NATIVE_LOG_PAGE_BYTES) + ' remaining bytes';
    journal.append(oversized);
    const partial = await logs.read();
    if (partial.kind !== 'page' || !partial.page.nextCursor) throw new Error('Expected a continuation for the oversized journal record');
    expect(partial.page).toMatchObject({ text: 'x'.repeat(MANAGED_SERVICE_NATIVE_LOG_PAGE_BYTES), truncated: true });
    await expect(logs.read({ cursor: partial.page.nextCursor })).resolves.toMatchObject({
        kind: 'page', page: { sourceRevision: partial.page.sourceRevision, text: ' remaining bytes\n' },
    });
});
