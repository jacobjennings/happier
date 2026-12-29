import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { build } from 'vite';
import { describe, expect, it } from 'vitest';

function readProtocolSourceAliases(
    protocolDir: string,
    exportsMap: Readonly<Record<string, Readonly<{
        'happier-source'?: string;
    }>>>,
): readonly Readonly<{ find: string | RegExp; replacement: string }>[] {
    return Object.entries(exportsMap)
        .sort(([left], [right]) => right.length - left.length)
        .flatMap(([subpath, target]) => {
            const source = target['happier-source'];
            return source === undefined ? [] : [{
                find: subpath === '.' ? /^@happier-dev\/protocol$/u : `@happier-dev/protocol${subpath.slice(1)}`,
                replacement: resolve(protocolDir, source),
            }];
        });
}

describe('External Session takeover browser graph', () => {
    it('reaches the bounded runtime-descriptor Protocol leaf without the Protocol root', async () => {
        const sdkEntry = resolve(import.meta.dirname, './externalSessionTakeover.ts');
        const protocolDir = resolve(import.meta.dirname, '../../../protocol');
        const cliCommonRegistrationScope = resolve(
            import.meta.dirname,
            '../../../cli-common/src/plugins/registration/scope.ts',
        );
        const protocolRoot = resolve(protocolDir, './src/index.ts');
        const protocolAgentsLeaf = resolve(protocolDir, './src/plugins/agents.ts');
        const runtimeDescriptorLeaf = resolve(
            protocolDir,
            './src/sessions/metadata/runtimeDescriptorV1.ts',
        );
        const opaqueIdentifierLeaf = resolve(
            protocolDir,
            './src/strings/opaqueIdentifier.ts',
        );
        const emittedModules = new Set<string>();
        const protocolPackage = JSON.parse(readFileSync(
            resolve(protocolDir, './package.json'),
            'utf8',
        )) as { exports: Parameters<typeof readProtocolSourceAliases>[1] };

        expect(protocolPackage.exports).toHaveProperty(
            './sessions/metadata/runtime-descriptor',
            {
                'happier-source': './src/sessions/metadata/runtimeDescriptorV1.ts',
                types: './dist/sessions/metadata/runtimeDescriptorV1.d.ts',
                default: './dist/sessions/metadata/runtimeDescriptorV1.js',
            },
        );
        expect(protocolPackage.exports).toHaveProperty(
            './strings/opaqueIdentifier',
            {
                'happier-source': './src/strings/opaqueIdentifier.ts',
                types: './dist/strings/opaqueIdentifier.d.ts',
                default: './dist/strings/opaqueIdentifier.js',
            },
        );

        await build({
            configFile: false,
            logLevel: 'silent',
            resolve: {
                alias: [
                    {
                        find: '@happier-dev/cli-common/plugins/registration/scope',
                        replacement: cliCommonRegistrationScope,
                    },
                    ...readProtocolSourceAliases(protocolDir, protocolPackage.exports),
                ],
            },
            plugins: [{
                name: 'external-session-takeover-browser-graph',
                generateBundle() {
                    for (const id of this.getModuleIds()) emittedModules.add(id);
                },
            }],
            build: {
                minify: false,
                target: 'es2022',
                write: false,
                rollupOptions: {
                    input: sdkEntry,
                    preserveEntrySignatures: 'strict',
                    output: {
                        format: 'es',
                        inlineDynamicImports: true,
                    },
                },
            },
        });

        expect([...emittedModules]).not.toContain(protocolRoot);
        expect([...emittedModules]).not.toContain(protocolAgentsLeaf);
        expect([...emittedModules].filter((id) => (
            id.includes('node:') || id.includes('__vite-browser-external')
        ))).toEqual([]);
        expect([...emittedModules].filter((id) => (
            id === runtimeDescriptorLeaf
        ))).toHaveLength(1);
        expect([...emittedModules].filter((id) => (
            id === opaqueIdentifierLeaf
        ))).toHaveLength(1);
    }, 60_000);
});
