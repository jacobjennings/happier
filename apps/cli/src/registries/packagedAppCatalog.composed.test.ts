import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createActionExecutor } from '@happier-dev/protocol';
import { REGISTRY_ACTION_OUTPUT_SCHEMAS_V1 as output } from '@happier-dev/protocol/registries';
import type { DeploymentTemplateRefV1 } from '@happier-dev/protocol/deployments/storedAppInputV1';
import type { PromptLibraryStackActionPortV1 } from '@happier-dev/protocol/prompts/library/promptLibraryCatalogV1';
import { reloadConfiguration } from '@/configuration';
import { writeCommittedLocalPathPluginFixture } from '@/plugins/store/state.testkit';
import { createPluginManifestV2Fixture } from '@/plugins/testkit/manifestV2Fixture';
import { createUnavailableActionTransportDeps } from '@/testkit/actionTransportDeps';
import { withTempDir } from '@/testkit/fs/tempDir';
import { createCliRegistryHostV1 } from './createCliRegistryHost';
import { createRegistryUpdateCheck } from './updates/registryUpdateTracker';

it('lists and reads installed package apps through the Machine host and checks only selected Environment pins', async () => {
    await withTempDir('happier-app-catalog-', async dir => {
        const home = join(dir, 'home');
        vi.stubEnv('HAPPIER_HOME_DIR', home);
        reloadConfiguration();
        try {
            const pluginId = 'acme.apps';
            const sourceId = `${pluginId}/apps`;
            const root = join(dir, 'plugin');
            const manifestPath = join(root, '.happier-plugin/plugin.json');
            await mkdir(join(root, '.happier-plugin'), { recursive: true });
            await writeFile(join(root, 'daemon.mjs'), 'export function activate() { throw new Error("Catalog reads do not activate"); }');
            const manifest = createPluginManifestV2Fixture({
                id: pluginId, contributes: { registrySources: [
                    { id: 'apps', title: 'Packaged apps', format: 'happier-catalog', kinds: ['app'], packageContent: { path: 'apps.json' } },
                    { id: 'skills', title: 'Remote skills', format: 'git', kinds: ['skill'], url: 'https://github.com/acme/skills' },
                    { id: 'mcp', title: 'Remote MCP', format: 'mcp-registry', kinds: ['mcpServer'], url: 'https://registry.example/v0/servers' },
                ] },
            });
            const app = { schemaVersion: 1, title: 'App', compose: {
                document: 'services:\n  web:\n    image: nginx:1\n', profiles: [], services: ['web'],
            }, variables: [], generatedSecrets: [], domains: [], volumes: [] };
            const installCatalog = async (apps: readonly unknown[], version = '1.0.0') => {
                await writeFile(manifestPath, JSON.stringify({ ...manifest, version }));
                await writeFile(join(root, 'apps.json'), JSON.stringify({ schemaVersion: 1, apps }));
                await writeCommittedLocalPathPluginFixture({ happyHomeDir: home, pluginId, sourceRootPath: root, plugin: {
                    source: { kind: 'path', locator: root, trustPolicy: 'local_trusted', installPolicy: 'link', resolvedPath: root, manifestPath },
                    compatibility: { status: 'compatible', diagnostics: [] },
                    install: { mode: 'link', manifestVersion: version, installedPath: null },
                    state: { enabled: true },
                } });
            };
            await installCatalog(['steady', 'changed', 'removed'].map(itemId => ({ itemId, app })));

            const port: PromptLibraryStackActionPortV1 = {
                serverId: 'home', assertCurrent: () => {},
                readCatalog: async () => ({ catalog: { status: 'ready', rows: [
                    { revision: 1, record: { key: 'registry-sources', value: { v: 2, sources: [], disabledSourceIds: [] } } },
                ], tombstones: [], diagnostics: [] } }),
                writeRecord: async () => { throw new Error('Unexpected Account write'); },
            };
            const host = createCliRegistryHostV1({ port });
            const { sources } = output['registries.sources.list'].parse(await host.execute('registries.sources.list', {}));
            expect(sources).toEqual(expect.arrayContaining([
                expect.objectContaining({ id: sourceId, packageContent: expect.objectContaining({ path: 'apps.json' }) }),
                expect.objectContaining({ id: `${pluginId}/skills`, url: 'https://github.com/acme/skills' }),
                expect.objectContaining({ id: `${pluginId}/mcp`, url: 'https://registry.example/v0/servers' }),
            ]));
            const listed = output['registries.items.list'].parse(await host.execute('registries.items.list', { sourceIds: [sourceId], kind: 'app' }));
            expect(listed.pages[0]?.items.map(item => item.itemId)).toEqual(['steady', 'changed', 'removed']);
            const pins = new Map<string, DeploymentTemplateRefV1>();
            for (const itemId of ['steady', 'changed', 'removed']) {
                const { item } = output['registries.items.read'].parse(await host.execute('registries.items.read', { sourceId, kind: 'app', itemId }));
                if (item.payload.kind !== 'app' || item.payload.state !== 'ready' || !item.summary.version) throw new Error('Expected an admitted packaged app');
                expect(item.payload.ref.kind).toBe('packageContent');
                pins.set(itemId, { sourceId, itemId, version: item.summary.version, ref: item.payload.ref });
            }

            await installCatalog([{ itemId: 'steady', app }, { itemId: 'changed', app: { ...app, title: 'New title' } }], '1.1.0');
            const demands = [...pins.keys()].map(environmentId => ({ environmentId, expectedRevision: 1 }));
            const readEnvironment = vi.fn(async (environmentId: string) => ({
                environment: { id: environmentId, revision: 1 }, content: { template: { templateRef: pins.get(environmentId)! } },
            }));
            const checker = createRegistryUpdateCheck({ trackers: [], readEnvironment,
                ctx: host.fetchContext, readSources: host.readSources });
            const receiver = createCliRegistryHostV1({ port, updates: checker.checkNow });
            const executor = createActionExecutor({ ...createUnavailableActionTransportDeps(),
                registryActionExecute: ({ actionId, input }) => receiver.execute(actionId, input) });
            const result = await executor.execute('registries.updates.check', {
                kind: 'app', environments: demands,
            }, { surface: 'cli' });
            expect(result.ok).toBe(true);
            if (!result.ok) throw new Error(result.error);
            const checked = output['registries.updates.check'].parse(result.result);
            expect(checked.results.map(({ kind, key, upstream }) => [kind, key, upstream.state])).toEqual([
                ['app', 'steady', 'current'], ['app', 'changed', 'update_available'], ['app', 'removed', 'removed_from_source'],
            ]);
            expect(readEnvironment.mock.calls).toEqual([['steady'], ['changed'], ['removed']]);
            await checker.runBackgroundAutoUpdateCheck();
            expect(readEnvironment).toHaveBeenCalledTimes(3);
        } finally {
            vi.unstubAllEnvs();
            reloadConfiguration();
        }
    });
});
