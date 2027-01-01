import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { definePlugin } from '@happier-dev/plugin-sdk';
import { PluginProjectionV2Schema } from '@happier-dev/protocol';
import { PluginMachineMaterializationExecutionOriginV1Schema } from '@happier-dev/protocol/machines/administration/pluginMachineExecutionOriginV1';
import { createPluginRegistrySourceDescriptorV1, createRegistryHostV1, listRegistrySourcesV1, projectPluginRegistrySourceDeclarationV1,
  REGISTRY_ACTION_OUTPUT_SCHEMAS_V1, RegistrySourceDescriptorV1Schema, type RegistryHttpV1, type RegistryPackagedSourceDescriptorV1 } from '@happier-dev/protocol/registries';
import { normalizePluginManifestV2 } from '@/plugins/manifest/normalize';
import { loadPluginsFromState } from '@/plugins/discovery/load/installed';
import { PluginStateFileV1Schema } from '@/plugins/store/state';
import { createPluginRuntimeOccurrenceId } from '@/plugins/runtime/runtimeSlots';
import { projectLoadedPluginContributes } from './fullProjection';
import { createMergedContributionRegistry, createResolvedContributionRegistry } from './createResolvedContributionRegistry';
import { buildPluginProjectionV2 } from './projection/v2';
import { normalizePluginInstalledUiDeclarations, normalizePluginUiProjection } from '../../../../../ui/sources/sync/domains/plugins/ui/projection';
import { readPluginUiExecutionOriginCandidates, unionPluginUiProjections } from '../../../../../ui/sources/sync/domains/plugins/ui/projectionUnion';
import { projectPluginRegistrySources } from '../../../../../ui/sources/registries/pluginRegistrySources';
import { readBundledPluginManifest } from './builtIn/locators';

describe('declarative registry sources', () => {
  it('keeps remote sources available when packaged catalogs lack a selected installation', async () => {
    const pluginId = 'com.acme.apps';
    const origin = (machineId: string) => PluginMachineMaterializationExecutionOriginV1Schema.parse({
      serverIdentityId: 'srv_registry_sources', materializationRef: { machineId, pluginId, materializationId: machineId },
    });
    const appDef = {
      id: 'apps', title: 'App catalog', format: 'happier-catalog' as const, kinds: ['app' as const], packageContent: { path: 'apps.json' },
    };
    const skillDef = {
      id: 'skills', title: 'Team skills', format: 'git' as const, kinds: ['skill' as const], url: 'https://github.com/acme/skills',
    };
    const mcpDef = {
      id: 'mcp', title: 'Team MCP', format: 'mcp-registry' as const, kinds: ['mcpServer' as const], url: 'https://mcp.acme.example',
    };
    const member = (machineId: string, pluginVersion: string, includePackagedApp = true) => ({
      machineId, serverId: 'srv_registry_sources', phase: 'current' as const, interactionEnabled: true,
      selectableExecutionOrigins: [origin(machineId)],
      projection: { ...normalizePluginInstalledUiDeclarations({}, undefined, {
        id: pluginId, displayName: 'Acme apps', version: pluginVersion, enabled: true, occurrenceId: machineId,
        source: { kind: 'path', locator: `/plugins/${machineId}` },
        ...(machineId === 'first' ? { executionTarget: { default: 'installation' as const } } : {}),
      }, (includePackagedApp ? [appDef, skillDef, mcpDef] : [skillDef, mcpDef]).map(definition => ({
        ...projectPluginRegistrySourceDeclarationV1({ pluginId, pluginVersion, definition }),
        occurrenceId: machineId, executionOrigin: origin(machineId),
      }))), generation: 1 },
    });
    const members = [member('first', '1.0.0'), member('second', '2.0.0')];
    const conflict = unionPluginUiProjections(members).pluginUiProjection;
    expect(conflict?.registrySourcesById[`${pluginId}/apps`]).toMatchObject({ hostCompatibility: 'conflict' });
    expect(conflict?.registrySourcesById[`${pluginId}/skills`]).toMatchObject({ hostCompatibility: 'conflict', hostOrigin: null, remoteReadAgreed: true });
    expect(conflict?.registrySourcesById[`${pluginId}/mcp`]).toMatchObject({ hostCompatibility: 'conflict', hostOrigin: null, remoteReadAgreed: true });

    const remoteOnlyMembers = [member('first', '1.0.0', false), member('second', '2.0.0', false)];
    const remoteOnly = unionPluginUiProjections(remoteOnlyMembers).pluginUiProjection;
    expect(projectPluginRegistrySources(remoteOnly).sources.map(source => source.id)).toEqual(
      expect.arrayContaining([`${pluginId}/skills`, `${pluginId}/mcp`]),
    );
    expect(readPluginUiExecutionOriginCandidates({ projection: remoteOnly, pluginId, members: remoteOnlyMembers })
      .declaredDefaultOrigins).toEqual([]);

    let activeProjection = conflict;
    const commit = 'a'.repeat(40);
    const treeSha = 'b'.repeat(40);
    const dirSha = 'c'.repeat(40);
    const blobSha = 'd'.repeat(40);
    const builtInSkillMd = '---\nname: review\ndescription: Built-in review\n---\nCheck diffs.\n';
    const pluginSkillMd = '---\nname: deploy\ndescription: Team deploy\n---\nDeploy safely.\n';
    const builtInMcpServer = {
      name: 'io.official/docs', title: 'Official Docs', description: 'Built-in MCP', version: '1.0.0',
      remotes: [{ type: 'streamable-http', url: 'https://docs.example/mcp' }],
    };
    const pluginMcpServer = {
      name: 'com.acme/ops', title: 'Acme Ops', description: 'Plugin MCP', version: '1.0.0',
      remotes: [{ type: 'streamable-http', url: 'https://ops.acme.example/mcp' }],
    };
    const http: RegistryHttpV1 = {
      getText: async url => {
        if (url === 'https://skills.sh') return { ok: true, fetchedAt: 1, value: '<a href="/vercel-labs/skills/review">review</a>' };
        if (url === `https://raw.githubusercontent.com/vercel-labs/skills/${commit}/skills/review/SKILL.md`) return { ok: true, fetchedAt: 1, value: builtInSkillMd };
        if (url === `https://raw.githubusercontent.com/acme/skills/${commit}/deploy/SKILL.md`) return { ok: true, fetchedAt: 1, value: pluginSkillMd };
        throw new Error(`Unexpected text URL: ${url}`);
      },
      getJson: async url => {
        if (url === 'https://api.github.com/repos/vercel-labs/skills/commits/HEAD' || url === 'https://api.github.com/repos/acme/skills/commits/HEAD') {
          return { ok: true, fetchedAt: 1, value: { sha: commit } };
        }
        if (url === `https://api.github.com/repos/vercel-labs/skills/git/trees/${commit}?recursive=1`) {
          return { ok: true, fetchedAt: 1, value: { sha: treeSha, tree: [
            { path: 'skills/review', type: 'tree', mode: '040000', sha: dirSha },
            { path: 'skills/review/SKILL.md', type: 'blob', mode: '100644', sha: blobSha, size: builtInSkillMd.length },
          ] } };
        }
        if (url === `https://api.github.com/repos/acme/skills/git/trees/${commit}?recursive=1`) {
          return { ok: true, fetchedAt: 1, value: { sha: treeSha, tree: [
            { path: 'deploy', type: 'tree', mode: '040000', sha: dirSha },
            { path: 'deploy/SKILL.md', type: 'blob', mode: '100644', sha: blobSha, size: pluginSkillMd.length },
          ] } };
        }
        if (url === 'https://registry.modelcontextprotocol.io/v0.1/servers?limit=100&version=latest') {
          return { ok: true, fetchedAt: 1, value: { servers: [{ server: builtInMcpServer }], metadata: { count: 1 } } };
        }
        if (url === 'https://registry.modelcontextprotocol.io/v0.1/servers/io.official%2Fdocs/versions/latest') {
          return { ok: true, fetchedAt: 1, value: { server: builtInMcpServer } };
        }
        if (url === 'https://mcp.acme.example/v0.1/servers?limit=100&version=latest') {
          return { ok: true, fetchedAt: 1, value: { servers: [{ server: pluginMcpServer }], metadata: { count: 1 } } };
        }
        if (url === 'https://mcp.acme.example/v0.1/servers/com.acme%2Fops/versions/latest') {
          return { ok: true, fetchedAt: 1, value: { server: pluginMcpServer } };
        }
        throw new Error(`Unexpected JSON URL: ${url}`);
      },
      getBytes: async url => { throw new Error(`Unexpected bytes URL: ${url}`); },
    };
    const packageReads: string[] = [];
    const packageContent = {
      read: async (source: RegistryPackagedSourceDescriptorV1) => {
        packageReads.push(`${source.packageContent.pluginVersion}:${source.packageContent.occurrenceId}`);
        return { fetchedAt: 1, text: JSON.stringify({ schemaVersion: 1, apps: [{
          itemId: 'web', app: { schemaVersion: 1, title: `App ${source.packageContent.pluginVersion}`, compose: {
            document: 'services:\n  web:\n    image: nginx:1\n', profiles: [], services: ['web'],
          }, variables: [], generatedSecrets: [], domains: [], volumes: [] },
        }] }) };
      },
    };
    const host = createRegistryHostV1({
      host: 'node', http, packageContent,
      readSources: async () => listRegistrySourcesV1({
        record: { v: 2, sources: [], disabledSourceIds: [] },
        pluginSources: projectPluginRegistrySources(activeProjection).sources,
      }),
    });

    const { sources } = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.sources.list'].parse(
      await host.execute('registries.sources.list', {}),
    );
    expect(sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'builtin:skills-sh' }),
      expect.objectContaining({ id: 'builtin:mcp-registry' }),
      expect.objectContaining({ id: `${pluginId}/skills`, origin: { kind: 'plugin', pluginId, localId: 'skills', suppliers: ['first', 'second'] } }),
      expect.objectContaining({ id: `${pluginId}/mcp`, origin: { kind: 'plugin', pluginId, localId: 'mcp', suppliers: ['first', 'second'] } }),
    ]));
    expect(sources.some(source => source.id === `${pluginId}/apps`)).toBe(false);

    const skillPages = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', { kind: 'skill', sourceIds: ['builtin:skills-sh', `${pluginId}/skills`] }),
    ).pages;
    expect(skillPages).toMatchObject([
      { sourceId: 'builtin:skills-sh', status: { state: 'ok' }, items: [{ itemId: 'vercel-labs/skills/review', title: 'review' }] },
      { sourceId: `${pluginId}/skills`, status: { state: 'ok' }, items: [{ itemId: 'deploy', title: 'deploy' }] },
    ]);
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'skill', sourceId: 'builtin:skills-sh', itemId: 'vercel-labs/skills/review' }),
    )).toMatchObject({ item: { summary: { sourceId: 'builtin:skills-sh', itemId: 'vercel-labs/skills/review', title: 'review' } } });
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/skills`, itemId: 'deploy' }),
    )).toMatchObject({ item: { summary: { sourceId: `${pluginId}/skills`, itemId: 'deploy', title: 'deploy' } } });

    const mcpPages = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', { kind: 'mcpServer', sourceIds: ['builtin:mcp-registry', `${pluginId}/mcp`] }),
    ).pages;
    expect(mcpPages).toMatchObject([
      { sourceId: 'builtin:mcp-registry', status: { state: 'ok' }, items: [{ itemId: 'io.official/docs', title: 'Official Docs' }] },
      { sourceId: `${pluginId}/mcp`, status: { state: 'ok' }, items: [{ itemId: 'com.acme/ops', title: 'Acme Ops' }] },
    ]);
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'mcpServer', sourceId: 'builtin:mcp-registry', itemId: 'io.official/docs' }),
    )).toMatchObject({ item: { summary: { sourceId: 'builtin:mcp-registry', itemId: 'io.official/docs', title: 'Official Docs' } } });
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'mcpServer', sourceId: `${pluginId}/mcp`, itemId: 'com.acme/ops' }),
    )).toMatchObject({ item: { summary: { sourceId: `${pluginId}/mcp`, itemId: 'com.acme/ops', title: 'Acme Ops' } } });

    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', { kind: 'app', sourceIds: [`${pluginId}/apps`] }),
    ).pages).toEqual([]);
    await expect(host.execute('registries.items.read', { kind: 'app', sourceId: `${pluginId}/apps`, itemId: 'web' }))
      .rejects.toMatchObject({ status: { state: 'invalid_source' } });
    expect(packageReads).toEqual([]);

    const selected = unionPluginUiProjections(members, new Map([[pluginId, origin('second')]])).pluginUiProjection;
    activeProjection = selected;
    expect(projectPluginRegistrySources(selected).sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `${pluginId}/apps`, packageContent: expect.objectContaining({ pluginVersion: '2.0.0', occurrenceId: 'second' }), origin: expect.objectContaining({ suppliers: ['second'] }) }),
      expect.objectContaining({ id: `${pluginId}/skills`, origin: expect.objectContaining({ suppliers: ['first', 'second'] }) }),
      expect.objectContaining({ id: `${pluginId}/mcp`, origin: expect.objectContaining({ suppliers: ['first', 'second'] }) }),
    ]));
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', { kind: 'app', sourceIds: [`${pluginId}/apps`] }),
    ).pages).toMatchObject([{ sourceId: `${pluginId}/apps`, status: { state: 'ok' }, items: [{ itemId: 'web', title: 'App 2.0.0' }] }]);
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'app', sourceId: `${pluginId}/apps`, itemId: 'web' }),
    )).toMatchObject({
      item: {
        summary: { itemId: 'web', title: 'App 2.0.0', version: '2.0.0' },
        payload: { kind: 'app', state: 'ready', ref: { kind: 'packageContent', pluginVersion: '2.0.0', occurrenceId: 'second' } },
      },
    });
    expect(packageReads).toEqual(['2.0.0:second', '2.0.0:second']);
  });

  it('isolates offline-only and disputed remote sources from Account inventory until an exact supplier is selected', async () => {
    const pluginId = 'com.acme.isolated';
    type SourceDefinition = Parameters<typeof projectPluginRegistrySourceDeclarationV1>[0]['definition'];
    const origin = (machineId: string) => PluginMachineMaterializationExecutionOriginV1Schema.parse({
      serverIdentityId: 'srv_registry_sources', materializationRef: { machineId, pluginId, materializationId: machineId },
    });
    const appDef: SourceDefinition = {
      id: 'apps', title: 'App catalog', format: 'happier-catalog', kinds: ['app'], packageContent: { path: 'apps.json' },
    };
    const skillDef: SourceDefinition = {
      id: 'skills', title: 'Team skills', format: 'git', kinds: ['skill'], url: 'https://github.com/acme/skills',
    };
    const mcpDef: SourceDefinition = {
      id: 'mcp', title: 'Team MCP', format: 'mcp-registry', kinds: ['mcpServer'], url: 'https://mcp.acme.example',
    };
    const offlineExtraDef: SourceDefinition = {
      id: 'offline-extra', title: 'Offline extra skills', format: 'git', kinds: ['skill'], url: 'https://github.com/acme/offline-extra',
    };
    const disputedDef = (url: string): SourceDefinition => ({
      id: 'disputed', title: 'Disputed skills', format: 'git', kinds: ['skill'], url,
    });
    const firstOnlyDef: SourceDefinition = {
      id: 'first-only', title: 'First-only skills', format: 'git', kinds: ['skill'], url: 'https://github.com/acme/first-only',
    };
    const member = (machineId: string, pluginVersion: string, definitions: readonly SourceDefinition[], offline = false) => ({
      machineId, serverId: 'srv_registry_sources',
      phase: offline ? 'retainedOffline' as const : 'current' as const,
      interactionEnabled: !offline,
      selectableExecutionOrigins: offline ? undefined : [origin(machineId)],
      projection: { ...normalizePluginInstalledUiDeclarations({}, undefined, {
        id: pluginId, displayName: 'Acme isolated', version: pluginVersion, enabled: true, occurrenceId: machineId,
        source: { kind: 'path', locator: `/plugins/${machineId}` },
      }, definitions.map(definition => ({
        ...projectPluginRegistrySourceDeclarationV1({ pluginId, pluginVersion, definition }),
        occurrenceId: machineId, executionOrigin: origin(machineId),
      }))), generation: 1 },
    });
    const members = [
      member('a-offline', '1.0.0', [appDef, skillDef, mcpDef, offlineExtraDef, disputedDef('https://github.com/acme/disputed-second')], true),
      member('b-first', '1.0.0', [appDef, skillDef, mcpDef, disputedDef('https://github.com/acme/disputed-first'), firstOnlyDef]),
      member('c-second', '2.0.0', [appDef, skillDef, mcpDef, disputedDef('https://github.com/acme/disputed-second')]),
    ];

    const conflict = unionPluginUiProjections(members).pluginUiProjection;
    expect(conflict?.registrySourcesById[`${pluginId}/skills`]).toMatchObject({ hostCompatibility: 'conflict', hostOrigin: null, remoteReadAgreed: true });
    expect(conflict?.registrySourcesById[`${pluginId}/mcp`]).toMatchObject({ hostCompatibility: 'conflict', hostOrigin: null, remoteReadAgreed: true });
    for (const id of ['apps', 'offline-extra', 'disputed', 'first-only']) {
      expect(conflict?.registrySourcesById[`${pluginId}/${id}`]).toMatchObject({ hostCompatibility: 'conflict', hostOrigin: null });
      expect(conflict?.registrySourcesById[`${pluginId}/${id}`]?.remoteReadAgreed).toBeUndefined();
    }

    let activeProjection = conflict;
    const commit = 'a'.repeat(40);
    const treeSha = 'b'.repeat(40);
    const dirSha = 'c'.repeat(40);
    const blobSha = 'd'.repeat(40);
    const builtInSkillMd = '---\nname: review\ndescription: Built-in review\n---\nCheck diffs.\n';
    const gitRepos: Readonly<Record<string, Readonly<{ skill: string; md: string }>>> = {
      skills: { skill: 'deploy', md: '---\nname: deploy\ndescription: Team deploy\n---\nDeploy safely.\n' },
      'disputed-first': { skill: 'first-skill', md: '---\nname: first-skill\ndescription: First disputed skill\n---\nFrom first.\n' },
      'disputed-second': { skill: 'second-skill', md: '---\nname: second-skill\ndescription: Second disputed skill\n---\nFrom second.\n' },
      'first-only': { skill: 'only-first', md: '---\nname: only-first\ndescription: First-only skill\n---\nOnly on first.\n' },
      'offline-extra': { skill: 'offline-skill', md: '---\nname: offline-skill\ndescription: Offline extra skill\n---\nOnly on offline.\n' },
    };
    const builtInMcpServer = {
      name: 'io.official/docs', title: 'Official Docs', description: 'Built-in MCP', version: '1.0.0',
      remotes: [{ type: 'streamable-http', url: 'https://docs.example/mcp' }],
    };
    const pluginMcpServer = {
      name: 'com.acme/ops', title: 'Acme Ops', description: 'Plugin MCP', version: '1.0.0',
      remotes: [{ type: 'streamable-http', url: 'https://ops.acme.example/mcp' }],
    };
    const fetchedUrls: string[] = [];
    const http: RegistryHttpV1 = {
      getText: async url => {
        fetchedUrls.push(url);
        if (url === 'https://skills.sh') return { ok: true, fetchedAt: 1, value: '<a href="/vercel-labs/skills/review">review</a>' };
        if (url === `https://raw.githubusercontent.com/vercel-labs/skills/${commit}/skills/review/SKILL.md`) return { ok: true, fetchedAt: 1, value: builtInSkillMd };
        const rawMatch = /^https:\/\/raw\.githubusercontent\.com\/acme\/([^/]+)\/([a-f0-9]{40})\/([^/]+)\/SKILL\.md$/.exec(url);
        if (rawMatch && rawMatch[2] === commit) {
          const repo = gitRepos[rawMatch[1]!];
          if (repo && repo.skill === rawMatch[3]) return { ok: true, fetchedAt: 1, value: repo.md };
        }
        throw new Error(`Unexpected text URL: ${url}`);
      },
      getJson: async url => {
        fetchedUrls.push(url);
        if (url === 'https://api.github.com/repos/vercel-labs/skills/commits/HEAD') return { ok: true, fetchedAt: 1, value: { sha: commit } };
        if (url === `https://api.github.com/repos/vercel-labs/skills/git/trees/${commit}?recursive=1`) {
          return { ok: true, fetchedAt: 1, value: { sha: treeSha, tree: [
            { path: 'skills/review', type: 'tree', mode: '040000', sha: dirSha },
            { path: 'skills/review/SKILL.md', type: 'blob', mode: '100644', sha: blobSha, size: builtInSkillMd.length },
          ] } };
        }
        const commitMatch = /^https:\/\/api\.github\.com\/repos\/acme\/([^/]+)\/commits\/HEAD$/.exec(url);
        if (commitMatch && gitRepos[commitMatch[1]!]) return { ok: true, fetchedAt: 1, value: { sha: commit } };
        const treeMatch = /^https:\/\/api\.github\.com\/repos\/acme\/([^/]+)\/git\/trees\/([a-f0-9]{40})\?recursive=1$/.exec(url);
        if (treeMatch && treeMatch[2] === commit) {
          const repo = gitRepos[treeMatch[1]!];
          if (repo) {
            return { ok: true, fetchedAt: 1, value: { sha: treeSha, tree: [
              { path: repo.skill, type: 'tree', mode: '040000', sha: dirSha },
              { path: `${repo.skill}/SKILL.md`, type: 'blob', mode: '100644', sha: blobSha, size: repo.md.length },
            ] } };
          }
        }
        if (url === 'https://registry.modelcontextprotocol.io/v0.1/servers?limit=100&version=latest') {
          return { ok: true, fetchedAt: 1, value: { servers: [{ server: builtInMcpServer }], metadata: { count: 1 } } };
        }
        if (url === 'https://registry.modelcontextprotocol.io/v0.1/servers/io.official%2Fdocs/versions/latest') {
          return { ok: true, fetchedAt: 1, value: { server: builtInMcpServer } };
        }
        if (url === 'https://mcp.acme.example/v0.1/servers?limit=100&version=latest') {
          return { ok: true, fetchedAt: 1, value: { servers: [{ server: pluginMcpServer }], metadata: { count: 1 } } };
        }
        if (url === 'https://mcp.acme.example/v0.1/servers/com.acme%2Fops/versions/latest') {
          return { ok: true, fetchedAt: 1, value: { server: pluginMcpServer } };
        }
        throw new Error(`Unexpected JSON URL: ${url}`);
      },
      getBytes: async url => { throw new Error(`Unexpected bytes URL: ${url}`); },
    };
    const packageReads: string[] = [];
    const packageContent = {
      read: async (source: RegistryPackagedSourceDescriptorV1) => {
        packageReads.push(`${source.packageContent.pluginVersion}:${source.packageContent.occurrenceId}`);
        return { fetchedAt: 1, text: JSON.stringify({ schemaVersion: 1, apps: [{
          itemId: 'web', app: { schemaVersion: 1, title: `App ${source.packageContent.pluginVersion}`, compose: {
            document: 'services:\n  web:\n    image: nginx:1\n', profiles: [], services: ['web'],
          }, variables: [], generatedSecrets: [], domains: [], volumes: [] },
        }] }) };
      },
    };
    const host = createRegistryHostV1({
      host: 'node', http, packageContent,
      readSources: async () => listRegistrySourcesV1({
        record: { v: 2, sources: [], disabledSourceIds: [] },
        pluginSources: projectPluginRegistrySources(activeProjection).sources,
      }),
    });

    const { sources } = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.sources.list'].parse(
      await host.execute('registries.sources.list', {}),
    );
    expect(sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'builtin:skills-sh' }),
      expect.objectContaining({ id: 'builtin:mcp-registry' }),
      expect.objectContaining({ id: `${pluginId}/skills`, origin: { kind: 'plugin', pluginId, localId: 'skills', suppliers: ['a-offline', 'b-first', 'c-second'] } }),
      expect.objectContaining({ id: `${pluginId}/mcp`, origin: { kind: 'plugin', pluginId, localId: 'mcp', suppliers: ['a-offline', 'b-first', 'c-second'] } }),
    ]));
    for (const id of ['apps', 'offline-extra', 'disputed', 'first-only']) {
      expect(sources.some(source => source.id === `${pluginId}/${id}`)).toBe(false);
    }

    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', {
        kind: 'skill',
        sourceIds: ['builtin:skills-sh', `${pluginId}/skills`, `${pluginId}/offline-extra`, `${pluginId}/disputed`, `${pluginId}/first-only`],
      }),
    ).pages).toMatchObject([
      { sourceId: 'builtin:skills-sh', status: { state: 'ok' }, items: [{ itemId: 'vercel-labs/skills/review', title: 'review' }] },
      { sourceId: `${pluginId}/skills`, status: { state: 'ok' }, items: [{ itemId: 'deploy', title: 'deploy' }] },
    ]);
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'skill', sourceId: 'builtin:skills-sh', itemId: 'vercel-labs/skills/review' }),
    )).toMatchObject({ item: { summary: { sourceId: 'builtin:skills-sh', itemId: 'vercel-labs/skills/review', title: 'review' } } });
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/skills`, itemId: 'deploy' }),
    )).toMatchObject({ item: { summary: { sourceId: `${pluginId}/skills`, itemId: 'deploy', title: 'deploy' } } });

    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', { kind: 'mcpServer', sourceIds: ['builtin:mcp-registry', `${pluginId}/mcp`] }),
    ).pages).toMatchObject([
      { sourceId: 'builtin:mcp-registry', status: { state: 'ok' }, items: [{ itemId: 'io.official/docs', title: 'Official Docs' }] },
      { sourceId: `${pluginId}/mcp`, status: { state: 'ok' }, items: [{ itemId: 'com.acme/ops', title: 'Acme Ops' }] },
    ]);
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'mcpServer', sourceId: 'builtin:mcp-registry', itemId: 'io.official/docs' }),
    )).toMatchObject({ item: { summary: { sourceId: 'builtin:mcp-registry', itemId: 'io.official/docs', title: 'Official Docs' } } });
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'mcpServer', sourceId: `${pluginId}/mcp`, itemId: 'com.acme/ops' }),
    )).toMatchObject({ item: { summary: { sourceId: `${pluginId}/mcp`, itemId: 'com.acme/ops', title: 'Acme Ops' } } });

    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', { kind: 'skill', sourceIds: [`${pluginId}/offline-extra`, `${pluginId}/disputed`, `${pluginId}/first-only`] }),
    ).pages).toEqual([]);
    await expect(host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/offline-extra`, itemId: 'offline-skill' }))
      .rejects.toMatchObject({ status: { state: 'invalid_source' } });
    await expect(host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/disputed`, itemId: 'second-skill' }))
      .rejects.toMatchObject({ status: { state: 'invalid_source' } });
    await expect(host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/first-only`, itemId: 'only-first' }))
      .rejects.toMatchObject({ status: { state: 'invalid_source' } });
    expect(fetchedUrls.some(url => url.includes('offline-extra') || url.includes('disputed-') || url.includes('first-only'))).toBe(false);
    expect(packageReads).toEqual([]);

    // Exact supplier selection restores only the selected supplier's declarations.
    activeProjection = unionPluginUiProjections(members, new Map([[pluginId, origin('c-second')]])).pluginUiProjection;
    const secondSources = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.sources.list'].parse(
      await host.execute('registries.sources.list', {}),
    ).sources;
    expect(secondSources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `${pluginId}/apps`, packageContent: expect.objectContaining({ pluginVersion: '2.0.0', occurrenceId: 'c-second' }),
        origin: { kind: 'plugin', pluginId, localId: 'apps', suppliers: ['c-second'] } }),
      expect.objectContaining({ id: `${pluginId}/disputed`, url: 'https://github.com/acme/disputed-second',
        origin: { kind: 'plugin', pluginId, localId: 'disputed', suppliers: ['a-offline', 'c-second'] } }),
    ]));
    expect(secondSources.some(source => source.id === `${pluginId}/offline-extra` || source.id === `${pluginId}/first-only`)).toBe(false);
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', { kind: 'skill', sourceIds: [`${pluginId}/disputed`, `${pluginId}/offline-extra`, `${pluginId}/first-only`] }),
    ).pages).toMatchObject([{ sourceId: `${pluginId}/disputed`, status: { state: 'ok' }, items: [{ itemId: 'second-skill', title: 'second-skill' }] }]);
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/disputed`, itemId: 'second-skill' }),
    )).toMatchObject({ item: { summary: { sourceId: `${pluginId}/disputed`, itemId: 'second-skill', title: 'second-skill' } } });
    await expect(host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/offline-extra`, itemId: 'offline-skill' }))
      .rejects.toMatchObject({ status: { state: 'invalid_source' } });
    await expect(host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/first-only`, itemId: 'only-first' }))
      .rejects.toMatchObject({ status: { state: 'invalid_source' } });
    expect(fetchedUrls.some(url => url.includes('offline-extra') || url.includes('disputed-first') || url.includes('first-only'))).toBe(false);

    activeProjection = unionPluginUiProjections(members, new Map([[pluginId, origin('b-first')]])).pluginUiProjection;
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', { kind: 'skill', sourceIds: [`${pluginId}/disputed`, `${pluginId}/first-only`, `${pluginId}/offline-extra`] }),
    ).pages).toMatchObject([
      { sourceId: `${pluginId}/disputed`, status: { state: 'ok' }, items: [{ itemId: 'first-skill', title: 'first-skill' }] },
      { sourceId: `${pluginId}/first-only`, status: { state: 'ok' }, items: [{ itemId: 'only-first', title: 'only-first' }] },
    ]);
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/disputed`, itemId: 'first-skill' }),
    )).toMatchObject({ item: { summary: { sourceId: `${pluginId}/disputed`, itemId: 'first-skill', title: 'first-skill' } } });
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/first-only`, itemId: 'only-first' }),
    )).toMatchObject({ item: { summary: { sourceId: `${pluginId}/first-only`, itemId: 'only-first', title: 'only-first' } } });
    await expect(host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/offline-extra`, itemId: 'offline-skill' }))
      .rejects.toMatchObject({ status: { state: 'invalid_source' } });
    expect(fetchedUrls.some(url => url.includes('offline-extra'))).toBe(false);

    activeProjection = unionPluginUiProjections(members, new Map([[pluginId, origin('a-offline')]])).pluginUiProjection;
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.list'].parse(
      await host.execute('registries.items.list', { kind: 'skill', sourceIds: [`${pluginId}/offline-extra`, `${pluginId}/first-only`] }),
    ).pages).toMatchObject([{ sourceId: `${pluginId}/offline-extra`, status: { state: 'ok' }, items: [{ itemId: 'offline-skill', title: 'offline-skill' }] }]);
    expect(REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.items.read'].parse(
      await host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/offline-extra`, itemId: 'offline-skill' }),
    )).toMatchObject({ item: { summary: { sourceId: `${pluginId}/offline-extra`, itemId: 'offline-skill', title: 'offline-skill' } } });
    await expect(host.execute('registries.items.read', { kind: 'skill', sourceId: `${pluginId}/first-only`, itemId: 'only-first' }))
      .rejects.toMatchObject({ status: { state: 'invalid_source' } });
  });

  it('composes authored sources into strict daemon and Account projections, keeps all suppliers, and retires removed sources', async () => {
    const pluginId = 'com.acme.skills';
    const authored = definePlugin({ id: pluginId, version: '1.0.0', entrypoints: { daemon: './daemon.mjs' }, machineRecipes: {
      fonts: {
        revision: '1', title: 'Fonts', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        steps: [{ id: 'fonts', kind: 'package', manager: 'apt', packages: [{ name: 'fonts-dejavu-core' }] }],
      },
    }, registrySources: {
      apps: { title: 'Packaged apps', format: 'happier-catalog', kinds: ['app'], packageContent: { path: 'apps.json' } },
      team: { title: 'Team skills', format: 'git', kinds: ['skill'], url: 'https://github.com/acme/skills' },
    } });
    const pluginRoot = await mkdtemp(join(tmpdir(), 'happier-registry-source-declarations-'));
    onTestFinished(() => rm(pluginRoot, { recursive: true, force: true }));
    const manifestRelativePath = '.happier-plugin/plugin.json';
    const manifestPath = join(pluginRoot, manifestRelativePath);
    await mkdir(join(pluginRoot, '.happier-plugin'));
    await writeFile(manifestPath, JSON.stringify(authored.manifest));
    // Declaration discovery must never evaluate the plugin's executable leaf.
    await writeFile(join(pluginRoot, 'daemon.mjs'), 'throw new Error("Registry source discovery must be inert");\n');
    const manifest = normalizePluginManifestV2(readBundledPluginManifest({ manifestRelativePath }, pluginRoot));
    const state = PluginStateFileV1Schema.parse({ t: 'happier_plugin_state_v1', schemaVersion: 1, plugins: {
      [pluginId]: {
        source: { kind: 'path', locator: pluginRoot, trustPolicy: 'local_trusted', installPolicy: 'link', resolvedPath: pluginRoot, manifestPath },
        compatibility: { status: 'compatible', diagnostics: [] },
        install: { mode: 'link', manifestVersion: '1.0.0', installedPath: null },
        state: { enabled: true },
      },
    } });
    const loadResult = await loadPluginsFromState(state);
    expect(loadResult.diagnosticsByPluginId[pluginId]).toEqual([]);
    expect(loadResult.loadedPlugins[0]?.manifest).toEqual(manifest);
    const inputs = projectLoadedPluginContributes({ loadResult, provenance: 'external' });
    const registry = createMergedContributionRegistry({
      ...inputs, occurrenceIdsByPluginId: { [pluginId]: createPluginRuntimeOccurrenceId(pluginId) },
    }, {});
    const projection = PluginProjectionV2Schema.parse(buildPluginProjectionV2({ registry, generation: 1 }));
    expect(projection.familiesById.registrySources?.entriesById[`${pluginId}/team`]?.definition).toMatchObject({ id: 'team', format: 'git' });
    expect(projection.familiesById.machineRecipes?.entriesById[`${pluginId}/fonts`]?.definition).toMatchObject({ id: 'fonts', revision: '1' });
    expect(projection.installedPackagesById[pluginId]?.enabled).toBe(true);
    const origin = (machineId: string) => PluginMachineMaterializationExecutionOriginV1Schema.parse({ serverIdentityId: 'srv_registry_sources',
      materializationRef: { machineId, materializationId: `${machineId}:install`, pluginId } });
    const member = (machineId: string) => ({ machineId, serverId: 'home', phase: 'current' as const, interactionEnabled: true,
      projection: normalizePluginUiProjection(PluginProjectionV2Schema.parse(buildPluginProjectionV2({ registry, generation: 1,
        pluginExecutionOriginsByPluginId: { [pluginId]: origin(machineId) } }))) });
    const supplierA = member('supplier-a');
    expect(supplierA.projection.registrySourcesById[`${pluginId}/team`]).toBeDefined();
    const union = unionPluginUiProjections([supplierA, { ...member('supplier-b'), phase: 'retainedOffline' as const, interactionEnabled: false }],
      new Map([[pluginId, origin('supplier-a')]]));
    expect(union.pluginUiProjection?.registrySourcesById[`${pluginId}/team`]).toBeDefined();
    const sources = listRegistrySourcesV1({ record: { v: 2, sources: [], disabledSourceIds: [] }, pluginSources: projectPluginRegistrySources(union.pluginUiProjection).sources });
    const source = sources.find(source => source.id === `${pluginId}/team`);
    expect(RegistrySourceDescriptorV1Schema.parse(source)).toMatchObject({ removable: false,
      origin: { kind: 'plugin', pluginId, localId: 'team', suppliers: ['supplier-a', 'supplier-b'] } });
    expect(RegistrySourceDescriptorV1Schema.parse(sources.find(candidate => candidate.kinds.some(kind => kind === 'app')
      && candidate.origin.kind === 'plugin'))).toMatchObject({
      packageContent: { pluginId, pluginVersion: '1.0.0', path: 'apps.json' },
      origin: { kind: 'plugin', suppliers: ['supplier-a', 'supplier-b'] },
    });
    expect(registry.registrySources?.filter(entry => entry.definition.id === 'team').map(entry => createPluginRegistrySourceDescriptorV1({
      pluginId: entry.pluginId, definition: entry.definition, suppliers: [],
    }))).toEqual([{ ...source, origin: { kind: 'plugin', pluginId, localId: 'team', suppliers: [] } }]);
    expect(PluginProjectionV2Schema.safeParse({ ...projection, familiesById: { ...projection.familiesById,
      registrySources: { family: 'registrySources', entriesById: { wrong: { ...projection.familiesById.registrySources?.entriesById[`${pluginId}/team`], id: 'wrong' } } },
    } }).success).toBe(false);
    const installedRecord = state.plugins[pluginId];
    if (!installedRecord) throw new Error('Fixture plugin must be installed');
    const disabled = projectLoadedPluginContributes({ loadResult: await loadPluginsFromState({ ...state, plugins: {
      [pluginId]: { ...installedRecord, state: { enabled: false } },
    } }), provenance: 'external' });
    expect(createResolvedContributionRegistry(disabled).registrySources).toEqual([]);
    const uninstalled = projectLoadedPluginContributes({ loadResult: await loadPluginsFromState({ ...state, plugins: {} }), provenance: 'external' });
    const removed = PluginProjectionV2Schema.parse(buildPluginProjectionV2({ registry: createResolvedContributionRegistry(uninstalled), generation: 2 }));
    expect(removed.familiesById.machineRecipes?.entriesById[`${pluginId}/fonts`]).toBeUndefined();
    expect(projectPluginRegistrySources(unionPluginUiProjections([{ ...member('supplier-a'), projection: normalizePluginUiProjection(removed) }]).pluginUiProjection).sources).toEqual([]);
  });
});
