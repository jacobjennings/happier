import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as externalActionApi from '@happier-dev/protocol/actions/externalActionApi';
import * as externalActionLimits from '@happier-dev/protocol/actions/externalActionLimits';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireFromTest = createRequire(import.meta.url);

type PackageExportTarget = Readonly<{
    types?: string;
    default?: string;
}>;

function readProtocolExports(): Record<string, PackageExportTarget> {
    const raw = readFileSync(resolve(packageDir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { exports?: Record<string, PackageExportTarget> };
    return parsed.exports ?? {};
}

function findDuplicateJsonObjectKeys(raw: string, fileName: string): string[] {
    const sourceFile = ts.parseJsonText(fileName, raw);
    const duplicates: string[] = [];
    const visit = (node: ts.Node, path: readonly string[]): void => {
        if (ts.isObjectLiteralExpression(node)) {
            const seen = new Set<string>();
            for (const property of node.properties) {
                if (!ts.isPropertyAssignment(property)) continue;
                const key = ts.isStringLiteral(property.name) || ts.isIdentifier(property.name)
                    ? property.name.text
                    : property.name.getText(sourceFile);
                const fullKey = path.length > 0 ? `${path.join('.')}.${key}` : key;
                if (seen.has(key)) {
                    duplicates.push(fullKey);
                } else {
                    seen.add(key);
                }
                visit(property.initializer, [...path, key]);
            }
            return;
        }
        ts.forEachChild(node, (child) => {
            visit(child, path);
        });
    };
    visit(sourceFile, []);
    return duplicates;
}

describe('Protocol package runtime contracts', () => {
    it('declares each package.json object key once so export targets cannot drift', () => {
        const packageJsonPath = resolve(packageDir, 'package.json');
        const raw = readFileSync(packageJsonPath, 'utf8');
        expect(findDuplicateJsonObjectKeys(raw, packageJsonPath)).toEqual([]);
    });

    it('keeps external Action response limits under one browser-safe owner', () => {
        expect(externalActionApi.EXTERNAL_ACTION_RESPONSE_MAX_SERIALIZED_BYTES)
            .toBe(externalActionLimits.EXTERNAL_ACTION_RESPONSE_MAX_SERIALIZED_BYTES);
        expect(externalActionApi.measureExternalActionResultResponseEnvelopeUtf8BytesV1)
            .toBe(externalActionLimits.measureExternalActionResultResponseEnvelopeUtf8BytesV1);
        expect(externalActionApi.isExternalActionResultWithinResponseEnvelopeLimitV1)
            .toBe(externalActionLimits.isExternalActionResultWithinResponseEnvelopeLimitV1);
    });

    it('resolves every published default subpath to its emitted runtime entrypoint', () => {
        const protocolExports = readProtocolExports();
        expect(Object.keys(protocolExports).length).toBeGreaterThan(0);
        for (const [specifier, target] of Object.entries(protocolExports)) {
            expect(target.default, specifier).toMatch(/^\.\/dist\/.*\.js$/);
            expect(target.types, specifier).toMatch(/^\.\/dist\/.*\.d\.ts$/);
            const packageSpecifier = specifier === '.'
                ? '@happier-dev/protocol'
                : `@happier-dev/protocol${specifier.slice(1)}`;
            expect(requireFromTest.resolve(packageSpecifier), packageSpecifier)
                .toBe(resolve(packageDir, target.default ?? ''));
        }
    });

    it.each([
        { conditionArgs: ['--conditions=happier-source'], target: 'src/push/pushNotificationTest.ts' },
        { conditionArgs: [], target: 'dist/push/pushNotificationTest.js' },
    ])('loads the push diagnostic schema from $target through its package subpath', ({ conditionArgs, target }) => {
        // A plain Node process exercises the actual export conditions without Vitest's source aliases.
        execFileSync(process.execPath, [
            ...conditionArgs, '--input-type=module', '--eval', `
                import assert from 'node:assert/strict';
                import { PushNotificationTestResultSchema } from '@happier-dev/protocol/push/pushNotificationTest';

                assert.equal(import.meta.resolve('@happier-dev/protocol/push/pushNotificationTest'), process.argv[1]);
                assert.deepEqual(PushNotificationTestResultSchema.parse({ status: 'accepted' }), { status: 'accepted' });
            `, pathToFileURL(resolve(packageDir, target)).href,
        ], { cwd: packageDir });
    });

    it('emits current Follow, permission, and Board helpers through their declared public entrypoints', async () => {
        // Vitest aliases workspace imports to source. Load the export-map targets
        // directly to exercise what built-package consumers actually receive.
        const [protocol, board] = await Promise.all([
            import(pathToFileURL(requireFromTest.resolve('@happier-dev/protocol')).href),
            import(pathToFileURL(requireFromTest.resolve('@happier-dev/protocol/sessions/board')).href),
        ]);
        expect(protocol.buildSessionFollowSourceKeyPrepareRequestV1).toBeTypeOf('function');
        expect(protocol.pluginPermissionSubjectsEqualV1).toBeTypeOf('function');
        expect(board.bindSessionBoardMutationRequestV1).toBeTypeOf('function');
        expect(board.createSessionBoardFailureV1).toBeTypeOf('function');
    }, 60_000);
});
