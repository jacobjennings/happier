import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  classifySourceCiPaths,
  findUnmatchedSourcePaths,
  matchesSourceCiGlob,
  resolveChangedSourcePaths,
  resolveWorkspaceSourceImpacts,
  resolveNotesOnlySourceCi,
  isReleaseMetadataOnlyChange,
} from './classify-source-ci-paths.mjs';

test('release metadata exemption compares only materializer-owned version fields', () => {
  const before = { name: '@happier-dev/app', version: '0.2.16', scripts: { build: 'vite build' }, dependencies: { react: '19.1.0' }, runtimeVersion: 'native-v1' };
  const after = { ...before, version: '0.2.17' };
  for (const path of ['apps/ui/package.json', 'apps/cli/package.json', 'apps/server/package.json', 'apps/website/package.json', 'apps/stack/package.json', 'packages/relay-server/package.json', 'apps/ui/src-tauri/tauri.conf.json']) {
    assert.equal(isReleaseMetadataOnlyChange({ path, before: JSON.stringify(before), after: JSON.stringify(after) }), true, path);
  }
  for (const changed of [
    { ...after, scripts: { build: 'other build' } },
    { ...after, dependencies: { react: '20.0.0' } },
    { ...after, runtimeVersion: 'native-v2' },
    { ...after, native: { enabled: true } },
    { ...after, version: null },
  ]) {
    assert.equal(isReleaseMetadataOnlyChange({ path: 'apps/ui/package.json', before: JSON.stringify(before), after: JSON.stringify(changed) }), false);
  }
  for (const path of ['package.json', 'packages/protocol/package.json', 'apps/ui/changelog.json', 'apps/ui/app.config.js', 'apps/ui/src-tauri/tauri.preview.conf.json']) {
    assert.equal(isReleaseMetadataOnlyChange({ path, before: JSON.stringify(before), after: JSON.stringify(after) }), false, path);
  }
  assert.equal(isReleaseMetadataOnlyChange({ path: 'apps/ui/package.json', before: '{}', after: JSON.stringify(after) }), false);
  assert.equal(isReleaseMetadataOnlyChange({ path: 'apps/ui/package.json', before: JSON.stringify(before), after: 'invalid json' }), false);
});

test('metadata child requires version-only materialization, a full exact baseline and valid projections', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'happier-notes-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init');
  git('config', 'user.name', 'CI fixture');
  git('config', 'user.email', 'ci@example.test');
  mkdirSync(join(root, 'apps/ui'), { recursive: true });
  writeFileSync(join(root, 'apps/ui/package.json'), JSON.stringify({ version: '0.2.16' }));
  const versionedFiles = ['apps/cli/package.json', 'apps/server/package.json', 'apps/website/package.json', 'apps/stack/package.json', 'packages/relay-server/package.json'];
  for (const path of versionedFiles) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify({ version: '0.2.16', scripts: { build: 'build' } }));
  }
  mkdirSync(join(root, 'apps/ui/src-tauri'), { recursive: true });
  writeFileSync(join(root, 'apps/ui/src-tauri/tauri.conf.json'), JSON.stringify({ version: '0.2.16', identifier: 'dev.happier.app' }));
  writeFileSync(join(root, 'apps/ui/app.config.js'), 'module.exports = { expo: { version: require("./package.json").version, runtimeVersion: "native-v1" } };\n');
  const notes = '## Release 2026-10-08.1 - 2026-10-08\n\n<!-- happier-release-note-projections:v1\n' + JSON.stringify({ expo: { message: 'Approved update.' }, appStore: { whatsNew: 'Approved update.' }, playStore: { whatsNew: 'Approved update.' } }) + '\n-->\n\nApproved update.\n';
  writeFileSync(join(root, 'apps/ui/CHANGELOG.md'), notes);
  git('add', 'apps', 'packages');
  git('commit', '-m', 'baseline');
  const baseSha = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'apps/ui/CHANGELOG.md'), notes + '\nAnother correction.\n');
  git('add', 'apps/ui/CHANGELOG.md');
  git('commit', '-m', 'notes');
  const sourceSha = git('rev-parse', 'HEAD');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const selections = Object.fromEntries(['run_ui', 'run_server', 'run_cli', 'run_stack', 'run_ui_e2e', 'run_server_db_contract', 'run_release_contracts', 'run_installers_smoke', 'run_binary_smoke', 'run_cli_daemon_e2e', 'run_e2e_core', 'run_typecheck'].map((id) => [id, 'false']));
  const summary = { schemaVersion: 1, runId: '42', sourceSha: baseSha, failures: [], lanes: ['ci_plan', 'trusted_ref_guard', 'ui-unit', 'ui-integration', 'ui', 'shared-packages-unit', 'server', 'cli', 'stack', 'typecheck', 'e2e-core'].map((id) => ({ id, result: 'success', outputs: id === 'ci_plan' ? selections : {} })) };
  const run = { id: 42, path: '.github/workflows/tests.yml', head_sha: baseSha, head_branch: 'dev', event: 'push', status: 'completed', conclusion: 'success', head_repository: { full_name: 'happier-dev/happier' } };
  // GitHub is the genuine external boundary; Git, projection and CI admission remain real.
  writeFileSync(join(bin, 'gh'), '#!/usr/bin/env node\n' + `const fs = require('node:fs'); const args = process.argv.slice(2);\nif (args[0] === 'api') console.log(JSON.stringify(args[1].includes('workflows') ? {workflow_runs:[${JSON.stringify(run)}]} : ${JSON.stringify(run)}));\nelse fs.writeFileSync(args[args.indexOf('--dir')+1]+'/ci-summary.json', ${JSON.stringify(JSON.stringify(summary))});\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  t.after(() => { process.env.PATH = previousPath; });
  const input = { repoRoot: root, repository: 'happier-dev/happier', sourceBranch: 'dev', baseSha, sourceSha };
  assert.deepEqual(await resolveNotesOnlySourceCi(input), { notesOnly: true, baseSha, baseRunId: '42' });
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./classify-source-ci-paths.mjs', import.meta.url)), '--notes-only'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: input.repository, CI_BASE_SHA: baseSha, CI_SOURCE_SHA: sourceSha, CI_SOURCE_BRANCH: 'dev' },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^notes_only=true\n/);
  assert.match(cli.stdout, new RegExp(`notes_base_sha=${baseSha}`));

  const missingLane = structuredClone(summary);
  missingLane.lanes = missingLane.lanes.filter((lane) => lane.id !== 'cli');
  const ghFixture = join(bin, 'gh');
  const workingFixture = readFileSync(ghFixture, 'utf8');
  writeFileSync(ghFixture, workingFixture.replace(JSON.stringify(JSON.stringify(summary)), JSON.stringify(JSON.stringify(missingLane))));
  assert.equal((await resolveNotesOnlySourceCi(input)).notesOnly, false);
  writeFileSync(ghFixture, workingFixture);
  writeFileSync(ghFixture, workingFixture.replaceAll(JSON.stringify(run), JSON.stringify({ ...run, head_sha: 'f'.repeat(40) })));
  assert.equal((await resolveNotesOnlySourceCi(input)).notesOnly, false, 'stale baseline run cannot attest the base SHA');
  writeFileSync(ghFixture, workingFixture);
  assert.equal((await resolveNotesOnlySourceCi({ ...input, baseSha: 'f'.repeat(40) })).notesOnly, false, 'unavailable Git baseline selects ordinary lanes');

  writeFileSync(join(root, 'apps/ui/package.json'), JSON.stringify({ version: '0.2.17' }));
  git('add', 'apps/ui/package.json'); git('commit', '-m', 'version');
  assert.equal((await resolveNotesOnlySourceCi({ ...input, sourceSha: git('rev-parse', 'HEAD') })).notesOnly, true);

  // Exercise the actual materializer and its complete write set, including Tauri.
  const bumpScript = fileURLToPath(new URL('../pipeline/release/bump-version.mjs', import.meta.url));
  for (const component of ['app', 'cli', 'server', 'website', 'stack']) {
    const bump = spawnSync(process.execPath, [bumpScript, '--component', component, '--bump', 'patch'], { cwd: root, encoding: 'utf8' });
    assert.equal(bump.status, 0, bump.stderr);
  }
  git('add', 'apps', 'packages'); git('commit', '-m', 'materialized versions');
  assert.equal((await resolveNotesOnlySourceCi({ ...input, sourceSha: git('rev-parse', 'HEAD') })).notesOnly, true);

  for (const [path, mutate] of [
    ['apps/ui/package.json', (value) => ({ ...value, dependencies: { react: '20.0.0' } })],
    ['apps/cli/package.json', (value) => ({ ...value, scripts: { build: 'unreviewed' } })],
    ['apps/ui/package.json', (value) => ({ ...value, runtimeVersion: 'native-v2' })],
    ['apps/ui/src-tauri/tauri.conf.json', (value) => ({ ...value, identifier: 'other.app' })],
    ['apps/ui/src-tauri/tauri.conf.json', (value) => ({ ...value, version: '9.9.9' })],
  ]) {
    const previous = readFileSync(join(root, path), 'utf8');
    writeFileSync(join(root, path), JSON.stringify(mutate(JSON.parse(previous))));
    git('add', 'apps', 'packages'); git('commit', '-m', `source input ${path}`);
    assert.equal((await resolveNotesOnlySourceCi({ ...input, sourceSha: git('rev-parse', 'HEAD') })).notesOnly, false, path);
    writeFileSync(join(root, path), previous);
  }
  writeFileSync(join(root, 'apps/ui/app.config.js'), 'module.exports = { expo: { runtimeVersion: "native-v2" } };\n');
  git('add', 'apps', 'packages'); git('commit', '-m', 'native runtime configuration');
  assert.equal((await resolveNotesOnlySourceCi({ ...input, sourceSha: git('rev-parse', 'HEAD') })).notesOnly, false);
  writeFileSync(join(root, 'apps/ui/app.config.js'), 'module.exports = { expo: { version: require("./package.json").version, runtimeVersion: "native-v1" } };\n');
  writeFileSync(join(root, 'apps/ui/changelog.json'), '{}');
  git('add', 'apps', 'packages'); git('commit', '-m', 'generated runtime');
  assert.equal((await resolveNotesOnlySourceCi({ ...input, sourceSha: git('rev-parse', 'HEAD') })).notesOnly, false);

  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho \'{"workflow_runs":[]}\'\n');
  assert.equal((await resolveNotesOnlySourceCi(input)).notesOnly, false);
  writeFileSync(join(root, 'apps/ui/CHANGELOG.md'), notes.replace('Approved update.', ''));
  git('add', 'apps/ui/CHANGELOG.md'); git('commit', '-m', 'invalid notes');
  const invalidSha = git('rev-parse', 'HEAD');
  const versionSha = git('rev-parse', 'HEAD^');
  await assert.rejects(resolveNotesOnlySourceCi({ ...input, sourceSha: invalidSha, baseSha: versionSha }), /projection|message/);
});

test('unknown executable source fails closed while known source and documentation stay selective', () => {
  assert.deepEqual(findUnmatchedSourcePaths({
    changedPaths: [
      'apps/ui/sources/example.ts',
      'scripts/postinstall/shouldRunPostinstall.cjs',
      'docs/ci.md',
    ],
    classifiedPaths: ['apps/ui/sources/example.ts'],
    documentationPaths: ['docs/ci.md'],
  }), ['scripts/postinstall/shouldRunPostinstall.cjs']);

  assert.deepEqual(findUnmatchedSourcePaths({
    changedPaths: ['apps/ui/sources/example.ts', 'docs/ci.md'],
    classifiedPaths: ['apps/ui/sources/example.ts'],
    documentationPaths: ['docs/ci.md'],
  }), []);

  assert.deepEqual(findUnmatchedSourcePaths({
    changedPaths: ['README.md', 'docs/ci.md'],
    classifiedPaths: [],
    documentationPaths: ['README.md', 'docs/ci.md'],
  }), []);
});

test('workspace dependency closure selects only product consumers of changed packages', () => {
  const manifests = [
    { directory: 'packages/protocol', name: '@happier-dev/protocol', dependencies: [] },
    { directory: 'packages/ui-only', name: '@happier-dev/ui-only', dependencies: ['@happier-dev/protocol'] },
    { directory: 'packages/cli-only', name: '@happier-dev/cli-only', dependencies: [] },
    { directory: 'apps/ui', name: '@happier-dev/app', dependencies: ['@happier-dev/ui-only'] },
    { directory: 'apps/server', name: '@happier-dev/server', dependencies: ['@happier-dev/protocol'] },
    { directory: 'apps/cli', name: '@happier-dev/cli', dependencies: ['@happier-dev/cli-only'] },
    { directory: 'apps/stack', name: '@happier-dev/stack', dependencies: ['@happier-dev/cli-only'] },
  ];

  assert.deepEqual(resolveWorkspaceSourceImpacts({
    changedPaths: ['packages/ui-only/src/render.ts'],
    manifests,
  }), {
    ui: true,
    server: false,
    cli: false,
    stack: false,
    sharedPackages: true,
    unknownWorkspacePaths: [],
  });

  assert.deepEqual(resolveWorkspaceSourceImpacts({
    changedPaths: ['packages/protocol/src/message.ts'],
    manifests,
  }), {
    ui: true,
    server: true,
    cli: false,
    stack: false,
    sharedPackages: true,
    unknownWorkspacePaths: [],
  });
});

test('workspace dependency closure fails closed for a new unmapped package directory', () => {
  assert.deepEqual(resolveWorkspaceSourceImpacts({
    changedPaths: ['packages/new-runtime/src/index.ts'],
    manifests: [
      { directory: 'apps/ui', name: '@happier-dev/app', dependencies: [] },
      { directory: 'apps/server', name: '@happier-dev/server', dependencies: [] },
      { directory: 'apps/cli', name: '@happier-dev/cli', dependencies: [] },
      { directory: 'apps/stack', name: '@happier-dev/stack', dependencies: [] },
    ],
  }), {
    ui: false,
    server: false,
    cli: false,
    stack: false,
    sharedPackages: false,
    unknownWorkspacePaths: ['packages/new-runtime/src/index.ts'],
  });
});

test('source-CI glob matcher preserves dot-file matching and exact lane boundaries', () => {
  for (const [pattern, path, expected] of [
    ['**', '.github/workflows/tests.yml', true],
    ['**/*.md', 'README.md', true],
    ['**/*.md', '.agents/skills/happier-testing/SKILL.md', true],
    ['**/*.md', 'docs/ci.mdx', false],
    ['**/schema.prisma', 'schema.prisma', true],
    ['**/schema.prisma', 'apps/server/prisma/schema.prisma', true],
    ['apps/ui/**', 'apps/ui/.eslintrc.js', true],
    ['apps/ui/**', 'apps/ui-other/index.ts', false],
    ['.github/**', '.github/workflows/tests.yml', true],
    ['tsconfig*.json', 'tsconfig.base.json', true],
    ['tsconfig*.json', 'apps/cli/tsconfig.json', false],
    ['scripts/**/*.ts', 'scripts/check.ts', true],
    ['scripts/**/*.ts', 'scripts/a/b/check.ts', true],
    ['scripts/testing/featureTestGating*', 'scripts/testing/featureTestGating.mjs', true],
  ]) {
    assert.equal(matchesSourceCiGlob(path, pattern), expected, `${pattern} vs ${path}`);
  }
});

test('non-default branch pushes compare before..sha and transfer large changed-path sets by file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'happier-push-range-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-b', 'dev');
  git('config', 'user.name', 'CI fixture');
  git('config', 'user.email', 'ci@example.test');
  mkdirSync(join(root, 'apps/cli/src'), { recursive: true });
  mkdirSync(join(root, 'apps/ui/sources'), { recursive: true });
  mkdirSync(join(root, 'apps/server/sources'), { recursive: true });
  mkdirSync(join(root, 'apps/stack/src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: ['apps/ui', 'apps/server', 'apps/cli', 'apps/stack'] }));
  writeFileSync(join(root, 'apps/ui/package.json'), JSON.stringify({ name: '@happier-dev/app' }));
  writeFileSync(join(root, 'apps/server/package.json'), JSON.stringify({ name: '@happier-dev/server' }));
  writeFileSync(join(root, 'apps/cli/package.json'), JSON.stringify({ name: '@happier-dev/cli' }));
  writeFileSync(join(root, 'apps/stack/package.json'), JSON.stringify({ name: '@happier-dev/stack' }));
  git('add', '.');
  git('commit', '-m', 'dev base');

  git('checkout', '-b', 'main');
  mkdirSync(join(root, 'docs/bulk'), { recursive: true });
  for (let index = 0; index < 30; index += 1) {
    writeFileSync(join(root, `docs/bulk/doc-${index}.md`), `# doc ${index}\n`);
  }
  writeFileSync(join(root, 'apps/ui/sources/feature.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-m', 'earlier main divergence from dev');
  const beforeSha = git('rev-parse', 'HEAD');

  writeFileSync(join(root, 'apps/cli/src/recover.ts'), 'export const recovered = true;\n');
  git('add', 'apps/cli/src/recover.ts');
  git('commit', '-m', 'cli fix on main');
  const headSha = git('rev-parse', 'HEAD');

  const resolved = resolveChangedSourcePaths({
    repoRoot: root,
    eventName: 'push',
    baseSha: beforeSha,
    sourceSha: headSha,
    sourceBranch: 'main',
    defaultBranch: 'dev',
  });
  assert.deepEqual(resolved.paths, ['apps/cli/src/recover.ts']);
  assert.equal(resolved.comparison, `${beforeSha}..${headSha}`);

  const scriptPath = fileURLToPath(new URL('./classify-source-ci-paths.mjs', import.meta.url));
  const changedPathsFile = join(root, 'changed-paths.json');
  const changesOut = join(root, 'changes-output');
  const unmatchedOut = join(root, 'unmatched-output');
  const resolveCli = spawnSync(
    process.execPath,
    [scriptPath, '--resolve-changes', '--changed-paths-out', changedPathsFile, '--github-output', changesOut],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT_NAME: 'push',
        CI_BASE_SHA: beforeSha,
        CI_SOURCE_SHA: headSha,
        CI_SOURCE_BRANCH: 'main',
        CI_DEFAULT_BRANCH: 'dev',
      },
    },
  );
  assert.equal(resolveCli.status, 0, resolveCli.stderr);
  assert.deepEqual(JSON.parse(readFileSync(changedPathsFile, 'utf8')), ['apps/cli/src/recover.ts']);
  const changesOutputs = Object.fromEntries(readFileSync(changesOut, 'utf8').trim().split('\n').map((line) => line.split('=')));
  assert.equal(changesOutputs.cli, 'true');
  assert.equal(changesOutputs.ui, 'false');
  assert.equal(changesOutputs.changed_paths_file, changedPathsFile);

  const largePaths = Array.from({ length: 800 }, (_, index) => `docs/bulk/doc-${index}-${'x'.repeat(160)}.md`);
  for (const path of largePaths) writeFileSync(join(root, path), '# Bulk documentation\n');
  git('add', 'docs/bulk');
  git('commit', '-m', 'large documentation update on main');
  const largeHeadSha = git('rev-parse', 'HEAD');
  const largeDiff = spawnSync(process.execPath, [scriptPath, '--resolve-changes', '--changed-paths-out', changedPathsFile], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, EVENT_NAME: 'push', CI_BASE_SHA: beforeSha, CI_SOURCE_SHA: largeHeadSha },
  });
  assert.equal(largeDiff.status, 0, largeDiff.stderr);
  const changedPathsJson = readFileSync(changedPathsFile, 'utf8');
  assert.ok(Buffer.byteLength(changedPathsJson) > 128 * 1024);
  largePaths.push('apps/cli/src/recover.ts');
  assert.deepEqual(JSON.parse(changedPathsJson), largePaths.sort());
  const unmatchedCli = spawnSync(
    process.execPath,
    [scriptPath, '--github-output', unmatchedOut],
    { cwd: root, encoding: 'utf8', env: { ...process.env, CHANGED_PATHS_FILE: changedPathsFile } },
  );
  assert.equal(unmatchedCli.status, 0, unmatchedCli.stderr);
  const unmatchedOutputs = Object.fromEntries(readFileSync(unmatchedOut, 'utf8').trim().split('\n').map((line) => line.split('=')));
  assert.equal(unmatchedOutputs.all, 'false');
  assert.equal(unmatchedOutputs.cli, 'true');
  assert.equal(unmatchedOutputs.ui, 'false');
  assert.equal(classifySourceCiPaths(largePaths).filterBooleans.cli, true);

  const unavailableBase = spawnSync(process.execPath, [scriptPath, '--resolve-changes', '--changed-paths-out', changedPathsFile], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, EVENT_NAME: 'push', CI_BASE_SHA: '1'.repeat(40), CI_SOURCE_SHA: largeHeadSha },
  });
  assert.notEqual(unavailableBase.status, 0);
  assert.match(unavailableBase.stderr, /Cannot resolve source CI push base/);
  assert.equal(readFileSync(changedPathsFile, 'utf8'), changedPathsJson);
});
