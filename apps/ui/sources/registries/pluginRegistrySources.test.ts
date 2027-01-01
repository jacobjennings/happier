import { expect, it } from 'vitest';
import { projectPluginRegistrySourceDeclarationV1 } from '@happier-dev/protocol/registries';
import { normalizePluginInstalledUiDeclarations } from '@/sync/domains/plugins/ui/projection';
import { unionPluginUiProjections } from '@/sync/domains/plugins/ui/projectionUnion';
import { projectPluginRegistrySources } from './pluginRegistrySources';

type PluginRegistrySourceDefinition = Parameters<typeof projectPluginRegistrySourceDeclarationV1>[0]['definition'];

const pluginId = 'com.acme.sources';
const origin = (machineId: string) => ({ serverIdentityId: 'srv_registry_sources', materializationRef: {
    machineId, pluginId, materializationId: machineId,
} });
const memberWith = (machineId: string, pluginVersion: string, definitions: readonly PluginRegistrySourceDefinition[]) => ({
    machineId, serverId: 'srv_registry_sources', phase: 'current' as const,
    interactionEnabled: true, selectableExecutionOrigins: [origin(machineId)],
    projection: { ...normalizePluginInstalledUiDeclarations({}, undefined, { id: pluginId, displayName: 'Acme sources',
        version: pluginVersion, enabled: true, occurrenceId: machineId, source: { kind: 'path', locator: `/plugins/${machineId}` } },
    definitions.map(definition => ({
        ...projectPluginRegistrySourceDeclarationV1({ pluginId, pluginVersion, definition }),
        occurrenceId: machineId, executionOrigin: origin(machineId),
    }))), generation: 1 },
});
const member = (machineId: string, url = `https://github.com/acme/${machineId}`) => memberWith(machineId, '1.0.0', [{
    id: 'skills', title: 'Team skills', format: 'git', kinds: ['skill'], url,
}]);

it.each([false, true])('keeps matching offline suppliers of the chosen source and refuses unresolved conflicts (reversed: %s)', reverse => {
    const members = [member('first'), member('second'), {
        ...member('retained', 'https://github.com/acme/second'), phase: 'retainedOffline' as const, interactionEnabled: false,
    }];
    if (reverse) members.reverse();
    const conflict = unionPluginUiProjections(members).pluginUiProjection;
    expect(() => projectPluginRegistrySources(conflict)).toThrow();
    const selected = unionPluginUiProjections(members, new Map([[pluginId, origin('second')]])).pluginUiProjection;
    const { sources } = projectPluginRegistrySources(selected);
    expect(sources).toMatchObject([{ url: 'https://github.com/acme/second',
        origin: { kind: 'plugin', suppliers: expect.arrayContaining(['second', 'retained']) } }]);
    const source = sources[0];
    if (source?.origin.kind !== 'plugin') throw new Error('Expected a plugin-owned source');
    expect(source.origin.suppliers).not.toContain('first');
});

it.each([false, true])('rebuilds only matching suppliers when an unselected retained declaration changes (reversed: %s)', reverse => {
    const current = member('current', 'https://github.com/acme/current');
    const retained = { ...member('retained', 'https://github.com/acme/current'),
        phase: 'retainedOffline' as const, interactionEnabled: false };
    const project = (offline: typeof retained) => projectPluginRegistrySources(unionPluginUiProjections(
        reverse ? [offline, current] : [current, offline],
    ).pluginUiProjection).sources;
    expect(project(retained)).toMatchObject([{ url: 'https://github.com/acme/current',
        origin: { kind: 'plugin', suppliers: expect.arrayContaining(['current', 'retained']) } }]);
    const refreshed = { ...retained, projection: member('retained', 'https://github.com/acme/other').projection };
    expect(project(refreshed)).toMatchObject([{ url: 'https://github.com/acme/current',
        origin: { kind: 'plugin', suppliers: ['current'] } }]);
});

it.each([false, true])('keeps agreed remote sources while withholding an unselected conflicting packaged app (reversed: %s)', reverse => {
    const app: PluginRegistrySourceDefinition = {
        id: 'apps', title: 'Packaged apps', format: 'happier-catalog', kinds: ['app'], packageContent: { path: 'apps.json' },
    };
    const skills: PluginRegistrySourceDefinition = {
        id: 'skills', title: 'Team skills', format: 'git', kinds: ['skill'], url: 'https://github.com/acme/shared',
    };
    const mcp: PluginRegistrySourceDefinition = {
        id: 'mcp', title: 'Team MCP', format: 'mcp-registry', kinds: ['mcpServer'], url: 'https://mcp.acme.example',
    };
    const members = [
        { ...memberWith('a-stale-offline', '1.0.0', [app, { ...skills, url: 'https://github.com/acme/stale' }, mcp]),
            phase: 'retainedOffline' as const, interactionEnabled: false, selectableExecutionOrigins: undefined },
        memberWith('b-first', '1.0.0', [app, skills, mcp]),
        memberWith('c-second', '2.0.0', [app, skills, mcp]),
        { ...memberWith('d-matching-offline', '1.0.0', [app, skills, mcp]),
            phase: 'retainedOffline' as const, interactionEnabled: false, selectableExecutionOrigins: undefined },
    ];
    if (reverse) members.reverse();
    const conflict = unionPluginUiProjections(members).pluginUiProjection;
    expect(conflict?.registrySourcesById[`${pluginId}/apps`]).toMatchObject({ hostCompatibility: 'conflict', hostOrigin: null });
    expect(conflict?.registrySourcesById[`${pluginId}/skills`]).toMatchObject({ hostCompatibility: 'conflict', hostOrigin: null, remoteReadAgreed: true });
    expect(conflict?.registrySourcesById[`${pluginId}/mcp`]).toMatchObject({ hostCompatibility: 'conflict', hostOrigin: null, remoteReadAgreed: true });
    const { sources } = projectPluginRegistrySources(conflict);
    expect(sources.some(source => source.id === `${pluginId}/apps`)).toBe(false);
    expect(sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: `${pluginId}/skills`, url: 'https://github.com/acme/shared',
            origin: { kind: 'plugin', pluginId, localId: 'skills', suppliers: ['b-first', 'c-second', 'd-matching-offline'] } }),
        expect.objectContaining({ id: `${pluginId}/mcp`, url: 'https://mcp.acme.example',
            origin: { kind: 'plugin', pluginId, localId: 'mcp', suppliers: ['a-stale-offline', 'b-first', 'c-second', 'd-matching-offline'] } }),
    ]));

    const selected = unionPluginUiProjections(members, new Map([[pluginId, origin('c-second')]])).pluginUiProjection;
    expect(projectPluginRegistrySources(selected).sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: `${pluginId}/apps`, packageContent: expect.objectContaining({ pluginVersion: '2.0.0', occurrenceId: 'c-second' }),
            origin: { kind: 'plugin', pluginId, localId: 'apps', suppliers: ['c-second'] } }),
        expect.objectContaining({ id: `${pluginId}/skills`, url: 'https://github.com/acme/shared',
            origin: { kind: 'plugin', pluginId, localId: 'skills', suppliers: ['b-first', 'c-second', 'd-matching-offline'] } }),
    ]));
});

it('still refuses a remote source omitted by one selectable installation during a packaged conflict', () => {
    const app: PluginRegistrySourceDefinition = {
        id: 'apps', title: 'Packaged apps', format: 'happier-catalog', kinds: ['app'], packageContent: { path: 'apps.json' },
    };
    const skills: PluginRegistrySourceDefinition = {
        id: 'skills', title: 'Team skills', format: 'git', kinds: ['skill'], url: 'https://github.com/acme/shared',
    };
    const conflict = unionPluginUiProjections([
        memberWith('first', '1.0.0', [app, skills]),
        memberWith('second', '2.0.0', [app]),
    ]).pluginUiProjection;
    expect(conflict?.registrySourcesById[`${pluginId}/skills`]).toMatchObject({ hostCompatibility: 'conflict' });
    expect(() => projectPluginRegistrySources(conflict)).toThrow();
});
