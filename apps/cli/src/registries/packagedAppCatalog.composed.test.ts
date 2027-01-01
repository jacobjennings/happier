import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createActionExecutor, PluginManifestV2Schema } from '@happier-dev/protocol';
import { REGISTRY_ACTION_OUTPUT_SCHEMAS_V1 as output, RegistryFetchResponseV1Schema,
    type RegistryFetchRequestV1 } from '@happier-dev/protocol/registries';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import type { DeploymentTemplateRefV1 } from '@happier-dev/protocol/deployments/storedAppInputV1';
import type { PromptLibraryStackActionPortV1 } from '@happier-dev/protocol/prompts/library/promptLibraryCatalogV1';
import { reloadConfiguration } from '@/configuration';
import { registerMachineRegistriesRpcHandlers } from '@/api/machine/rpcHandlers.registries';
import type { RpcHandler } from '@/api/rpc/types';
import { createLocalPathPluginDistributionIdentity, createPluginTrustRecord } from '@/plugins/store/install/trustIdentity';
import { createPluginRegistryStateStore } from '@/plugins/store/registry/currentState';
import { prepareOwnedImmutablePluginGeneration } from '@/plugins/store/registry/generationStore';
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
            const manifestRelativePath = '.happier-plugin/plugin.json';
            const manifestPath = join(root, manifestRelativePath);
            await mkdir(join(root, '.happier-plugin'), { recursive: true });
            await writeFile(join(root, 'daemon.mjs'), 'export function activate() { throw new Error("Catalog reads do not activate"); }');
            const registry = createPluginRegistryStateStore({
                happyHomeDir: home,
                // No running plugin executor in this fixture. The installation transaction is real.
                runtimeLifecycle: { prepare: async () => ({ abort: async () => {}, adopt: async () => {} }) },
            });
            const distribution = await createLocalPathPluginDistributionIdentity(root);
            const trust = createPluginTrustRecord({ pluginId, distribution, approvedAtMs: 1 });
            const manifest = createPluginManifestV2Fixture({
                id: pluginId, contributes: { registrySources: [
                    { id: 'apps', title: 'Packaged apps', format: 'happier-catalog', kinds: ['app'], packageContent: { path: ' apps.json' } },
                    { id: 'skills', title: 'Remote skills', format: 'git', kinds: ['skill'], url: 'https://github.com/acme/skills' },
                    { id: 'mcp', title: 'Remote MCP', format: 'mcp-registry', kinds: ['mcpServer'], url: 'https://registry.example' },
                ] },
            });
            const app = { schemaVersion: 1, title: 'App', compose: {
                document: 'services:\n  web:\n    image: nginx:1\n', profiles: [], services: ['web'],
            }, variables: [], generatedSecrets: [], domains: [], volumes: [] };
            const installCatalog = async (apps: readonly unknown[], version = '1.0.0', path = ' apps.json') => {
                const registrySources = manifest.contributes?.registrySources?.map(source => source.id === 'apps'
                    ? { ...source, packageContent: { path } } : source);
                const candidate = { ...manifest, version, contributes: { ...manifest.contributes, registrySources } };
                await writeFile(manifestPath, JSON.stringify(candidate));
                await writeFile(join(root, path), JSON.stringify({ schemaVersion: 1, apps }));
                const preparedGeneration = await prepareOwnedImmutablePluginGeneration({
                    paths: registry.paths, pluginId, sourceRootPath: root, manifestRelativePath, distribution,
                    updatePolicy: 'allowed', createdAtMs: Date.now(),
                });
                try {
                    const result = await registry.install({
                        pluginId, trust, updatePolicy: 'allowed', optionalAccess: [],
                        approvedAuthorityManifest: PluginManifestV2Schema.parse(candidate), preparedGeneration,
                        catalogRecord: {
                            source: { kind: 'path', locator: root, trustPolicy: 'local_trusted', installPolicy: 'link', resolvedPath: root, manifestPath },
                            compatibility: { status: 'compatible', diagnostics: [] },
                            install: { mode: 'link', manifestVersion: version, installedPath: null },
                            state: { enabled: true },
                        },
                    });
                    expect(result.status).toBe('committed');
                } finally {
                    await preparedGeneration.cleanup();
                }
                const { materializations } = await registry.readAvailabilityInventory();
                const installation = materializations.find(entry => entry.pluginId === pluginId);
                if (!installation) throw new Error('Expected a committed package materialization');
                return installation;
            };
            await writeFile(join(root, 'apps.json'), JSON.stringify({ schemaVersion: 1, apps: [] }));
            const installation = await installCatalog(['steady', 'changed', 'removed'].map(itemId => ({ itemId, app })));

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
                expect.objectContaining({ id: sourceId, packageContent: expect.objectContaining({ path: ' apps.json' }) }),
                expect.objectContaining({ id: `${pluginId}/skills`, url: 'https://github.com/acme/skills' }),
                expect.objectContaining({ id: `${pluginId}/mcp`, url: 'https://registry.example' }),
            ]));
            const handlers = new Map<string, RpcHandler>();
            registerMachineRegistriesRpcHandlers({
                rpcHandlerManager: { registerHandler: (method, handler) => { handlers.set(method, handler); } },
                createHost: signal => createCliRegistryHostV1({ port, signal }),
            });
            const fetchFromMachine = async (request: RegistryFetchRequestV1) => {
                const handler = handlers.get(RPC_METHODS.DAEMON_REGISTRIES_FETCH);
                if (!handler) throw new Error('Missing Machine Registry receiver');
                return RegistryFetchResponseV1Schema.parse(await handler(request));
            };
            const listed = await fetchFromMachine({ op: 'list', sourceId, kind: 'app' });
            expect(listed).toMatchObject({ op: 'list', page: { items: [
                { itemId: 'steady' }, { itemId: 'changed' }, { itemId: 'removed' },
            ] } });
            const pins = new Map<string, DeploymentTemplateRefV1>();
            for (const itemId of ['steady', 'changed', 'removed']) {
                const response = await fetchFromMachine({ op: 'read', sourceId, kind: 'app', itemId });
                if (response.op !== 'read') throw new Error('Expected a Machine item read');
                const { item } = response;
                if (item.payload.kind !== 'app' || item.payload.state !== 'ready' || !item.summary.version) throw new Error('Expected an admitted packaged app');
                expect(item.payload.ref).toMatchObject({
                    kind: 'packageContent', occurrenceId: installation.materializationId, pluginVersion: installation.version,
                });
                pins.set(itemId, { sourceId, itemId, version: item.summary.version, ref: item.payload.ref });
            }

            const commit = '1'.repeat(40);
            const skillMarkdown = '---\nname: review\ndescription: Review changes\n---\nReview the changes.\n';
            const mcp = { server: { name: 'com.acme/review', description: 'Review changes', version: '1.0.0',
                remotes: [{ type: 'streamable-http', url: 'https://mcp.example/review' }] } };
            vi.stubGlobal('fetch', async (input: URL | string) => {
                const url = new URL(input);
                if (url.origin === 'https://api.github.com' && url.pathname === '/repos/acme/skills/commits/HEAD') return Response.json({ sha: commit });
                if (url.origin === 'https://api.github.com' && url.pathname === `/repos/acme/skills/git/trees/${commit}`) {
                    return Response.json({ sha: '2'.repeat(40), tree: [
                        { path: 'review', type: 'tree', mode: '040000', sha: '3'.repeat(40) },
                        { path: 'review/SKILL.md', type: 'blob', mode: '100644', sha: '4'.repeat(40), size: skillMarkdown.length },
                    ] });
                }
                if (url.href === `https://raw.githubusercontent.com/acme/skills/${commit}/review/SKILL.md`) return new Response(skillMarkdown);
                if (url.origin === 'https://registry.example' && url.pathname === '/v0.1/servers') {
                    return Response.json({ servers: [mcp], metadata: { count: 1 } });
                }
                if (url.origin === 'https://registry.example' && url.pathname === '/v0.1/servers/com.acme%2Freview/versions/1.0.0') {
                    return Response.json(mcp);
                }
                throw new Error(`Unexpected registry transport request: ${url.href}`);
            });
            for (const remote of [
                { kind: 'skill', sourceId: `${pluginId}/skills`, itemId: 'review', version: commit },
                { kind: 'mcpServer', sourceId: `${pluginId}/mcp`, itemId: 'com.acme/review', version: '1.0.0' },
            ] as const) {
                const { kind, sourceId, itemId, version } = remote;
                expect(await fetchFromMachine({ op: 'list', kind, sourceId })).toMatchObject({
                    op: 'list', page: { status: { state: 'ok' }, items: [{ itemId, version }] },
                });
                expect(await fetchFromMachine({ op: 'read', kind, sourceId, itemId, version })).toMatchObject({
                    op: 'read', item: { summary: { itemId, version }, payload: { kind } },
                });
            }

            const replacement = await installCatalog([
                { itemId: 'steady', app }, { itemId: 'changed', app: { ...app, title: 'New title' } },
            ], '1.1.0', 'relocated.json');
            const demands = [...pins.keys()].map(environmentId => ({ environmentId, expectedRevision: 1 }));
            const readEnvironment = vi.fn(async ({ environmentId }: { environmentId: string }) => ({
                content: { template: { templateRef: pins.get(environmentId)! } },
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
            expect(checked.results[1]?.upstream).toMatchObject({ latest: {
                path: 'relocated.json', pluginVersion: '1.1.0', occurrenceId: replacement.materializationId,
            } });
            expect(readEnvironment.mock.calls).toEqual(demands.map(demand => [demand]));
            await checker.runBackgroundAutoUpdateCheck();
            expect(readEnvironment).toHaveBeenCalledTimes(3);
            const missingDemand = await executor.execute('registries.updates.check', { kind: 'app', keys: ['steady'] }, { surface: 'cli' });
            expect(missingDemand.ok).toBe(false);
        } finally {
            vi.unstubAllGlobals();
            vi.unstubAllEnvs();
            reloadConfiguration();
        }
    });
});
