import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildPluginWorkspaceTestInvocations,
  collectPluginWorkspaceTestPackageReport,
} from './pluginWorkspaceTestPackages.ts';
import { collectWorkspaceManifests, type WorkspacePackageJsonInput } from './workspaceManifests.ts';

function workspaceManifest(
  packageDirectory: string,
  packageJson: Readonly<Record<string, unknown>>,
): Readonly<{ packageJsonPath: string; packageJsonText: string }> {
  return {
    packageJsonPath: `/repo/${packageDirectory}/package.json`,
    packageJsonText: JSON.stringify(packageJson),
  };
}

function workspaces(...workspacePackageJsons: WorkspacePackageJsonInput[]) {
  return collectWorkspaceManifests({ rootDir: '/repo', workspacePackageJsons });
}

test('derives every tested plugin workspace from workspace metadata rather than a maintained package list', () => {
  const inputs = {
    testFilePaths: ['packages/plugins/alpha/src/alpha.test.ts', 'packages/plugins/beta/src/beta.spec.ts'],
    workspaces: workspaces(
      workspaceManifest('packages/plugins/alpha', {
        name: '@happier-dev/plugins-alpha',
        scripts: { test: 'pnpm run test:local', typecheck: 'pnpm run typecheck:local' },
      }),
      workspaceManifest('packages/plugins/beta', {
        name: '@happier-dev/plugins-beta',
        scripts: { test: 'pnpm run test:local', typecheck: 'pnpm run typecheck:local' },
      }),
      workspaceManifest('packages/plugin-sdk', {
        name: '@happier-dev/plugin-sdk',
        scripts: { test: 'pnpm run test:local', typecheck: 'pnpm run typecheck:local' },
      }),
      workspaceManifest('packages/plugins/no-tests', {
        name: '@happier-dev/plugins-no-tests',
      }),
      workspaceManifest('packages/plugins/typecheck-only', {
        name: '@happier-dev/plugins-typecheck-only',
        scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
      }),
    ),
  };
  const report = collectPluginWorkspaceTestPackageReport(inputs);

  assert.deepEqual(report.packages, [
    {
      packageName: '@happier-dev/plugins-alpha',
      workspaceDirectory: 'packages/plugins/alpha',
    },
    {
      packageName: '@happier-dev/plugins-beta',
      workspaceDirectory: 'packages/plugins/beta',
    },
  ]);
  assert.deepEqual(report.issues, []);
  assert.deepEqual(buildPluginWorkspaceTestInvocations(report.packages), [
    {
      args: ['--filter', '@happier-dev/plugins-alpha', '--silent', 'run', 'test'],
      packageName: '@happier-dev/plugins-alpha',
    },
    {
      args: ['--filter', '@happier-dev/plugins-beta', '--silent', 'run', 'test'],
      packageName: '@happier-dev/plugins-beta',
    },
  ]);
  const typecheck = collectPluginWorkspaceTestPackageReport({ ...inputs, scriptName: 'typecheck' });
  assert.deepEqual(typecheck.issues, []);
  assert.deepEqual(typecheck.packages.map(({ packageName }) => packageName), [
    '@happier-dev/plugins-alpha',
    '@happier-dev/plugins-beta',
    '@happier-dev/plugins-typecheck-only',
  ]);
});

test('fails wiring when a plugin workspace has no executable test script', () => {
  const report = collectPluginWorkspaceTestPackageReport({
    testFilePaths: ['packages/plugins/alpha/src/alpha.test.ts', 'packages/plugins/missing-test/src/example.test.ts'],
    workspaces: workspaces(
      workspaceManifest('packages/plugins/alpha', {
        name: '@happier-dev/plugins-alpha',
        scripts: { test: 'pnpm run test:local', typecheck: 'pnpm run typecheck:local' },
      }),
      workspaceManifest('packages/plugins/missing-test', {
        name: '@happier-dev/plugins-missing-test',
        scripts: { test: '  ', typecheck: 'tsc --noEmit' },
      }),
    ),
  });

  assert.deepEqual(report.packages, [
    {
      packageName: '@happier-dev/plugins-alpha',
      workspaceDirectory: 'packages/plugins/alpha',
    },
  ]);
  assert.deepEqual(report.issues, [
    'Plugin workspace packages/plugins/missing-test must define a non-empty test script.',
  ]);
});

test('fails wiring when a plugin workspace has no executable typecheck script', () => {
  const report = collectPluginWorkspaceTestPackageReport({
    testFilePaths: ['packages/plugins/missing-typecheck/src/example.test.ts'],
    workspaces: workspaces(
      workspaceManifest('packages/plugins/missing-typecheck', {
        name: '@happier-dev/plugins-missing-typecheck',
        scripts: { test: 'pnpm run test:local' },
      }),
    ),
  });

  assert.deepEqual(report.packages, []);
  assert.deepEqual(report.issues, [
    'Plugin workspace packages/plugins/missing-typecheck must define a non-empty typecheck script.',
  ]);
});

test('does not allow an empty plugin workspace selection to pass', () => {
  const report = collectPluginWorkspaceTestPackageReport({
    testFilePaths: [],
    workspaces: workspaces(
      workspaceManifest('packages/plugin-sdk', {
        name: '@happier-dev/plugin-sdk',
        scripts: { test: 'pnpm run test:local', typecheck: 'pnpm run typecheck:local' },
      }),
    ),
  });

  assert.deepEqual(report.packages, []);
  assert.deepEqual(report.issues, [
    'No plugin workspace packages were found from root workspace metadata.',
  ]);
});
