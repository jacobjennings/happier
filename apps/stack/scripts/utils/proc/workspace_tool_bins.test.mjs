import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { resolveWorkspaceToolBinDirs } from './workspace_tool_bins.mjs';

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

async function createSingleToolMonorepoFixture(t, prefix, { packageName, commandName, binRelativePath }) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  await mkdir(join(root, 'apps', 'ui'), { recursive: true });
  await mkdir(join(root, 'apps', 'cli'), { recursive: true });
  await mkdir(join(root, 'apps', 'server'), { recursive: true });
  await writeJson(join(root, 'package.json'), { private: true });
  await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  await writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  await writeJson(join(root, 'apps', 'ui', 'package.json'), { name: '@happier-dev/app', private: true });
  await writeJson(join(root, 'apps', 'server', 'package.json'), { name: '@happier-dev/server', private: true });
  await writeJson(join(root, 'apps', 'cli', 'package.json'), {
    name: '@happier-dev/cli',
    private: true,
    devDependencies: {
      [packageName]: '1.0.0',
    },
  });

  const pkgDir = join(root, 'node_modules', packageName);
  const targetPath = join(pkgDir, binRelativePath);
  await mkdir(join(pkgDir, 'bin'), { recursive: true });
  await writeJson(join(pkgDir, 'package.json'), {
    name: packageName,
    version: '1.0.0',
    bin: {
      [commandName]: `./${binRelativePath}`,
    },
  });
  await writeFile(targetPath, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(commandName)});\n`, 'utf-8');

  return {
    root,
    componentDir: join(root, 'apps', 'cli'),
    binDir: join(root, '.project', 'tmp', 'workspace-tool-bins'),
    targetPath,
  };
}

test('resolveWorkspaceToolBinDirs publishes default shims outside package-manager-owned installed bins', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hstack-workspace-tool-bins-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  await mkdir(join(root, 'apps', 'ui'), { recursive: true });
  await mkdir(join(root, 'apps', 'cli'), { recursive: true });
  await mkdir(join(root, 'apps', 'server'), { recursive: true });
  await writeJson(join(root, 'package.json'), { private: true });
  await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  await writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  await writeJson(join(root, 'apps', 'ui', 'package.json'), {
    name: '@happier-dev/app',
    private: true,
    devDependencies: {
      typescript: '5.9.3',
    },
  });
  await writeJson(join(root, 'apps', 'cli', 'package.json'), { name: '@happier-dev/cli', private: true });
  await writeJson(join(root, 'apps', 'server', 'package.json'), { name: '@happier-dev/server', private: true });

  const typescriptDir = join(root, 'node_modules', 'typescript');
  const targetPath = join(typescriptDir, 'bin', 'tsc');
  await mkdir(join(typescriptDir, 'bin'), { recursive: true });
  await mkdir(join(root, 'node_modules', '.bin'), { recursive: true });
  await writeJson(join(typescriptDir, 'package.json'), {
    name: 'typescript',
    version: '5.9.3',
    bin: {
      tsc: './bin/tsc',
    },
  });
  const originalTarget = '#!/usr/bin/env node\nconsole.log("real tsc");\n';
  await writeFile(targetPath, originalTarget, 'utf-8');
  await chmod(targetPath, 0o755);
  await symlink('../typescript/bin/tsc', join(root, 'node_modules', '.bin', 'tsc'));

  const binDirs = await resolveWorkspaceToolBinDirs(join(root, 'apps', 'ui'));
  const isolatedBinDir = join(root, '.project', 'tmp', 'workspace-tool-bins');

  assert.deepEqual(binDirs, [isolatedBinDir]);
  assert.equal(await readFile(targetPath, 'utf-8'), originalTarget);
  assert.equal(await readlink(join(root, 'node_modules', '.bin', 'tsc')), '../typescript/bin/tsc');
  const shimPath = join(isolatedBinDir, 'tsc');
  assert.match(await readFile(shimPath, 'utf-8'), new RegExp(process.execPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const firstShimStat = await stat(shimPath, { bigint: true });
  await delay(5);
  await resolveWorkspaceToolBinDirs(join(root, 'apps', 'ui'));
  const secondShimStat = await stat(shimPath, { bigint: true });
  assert.equal(secondShimStat.ino, firstShimStat.ino, 'an identical valid shim must remain read-only');
  assert.equal(secondShimStat.mtimeNs, firstShimStat.mtimeNs, 'an identical valid shim must not be republished');
});

test('resolveWorkspaceToolBinDirs tolerates concurrent isolated shim refreshes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hstack-workspace-tool-bins-concurrent-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  await mkdir(join(root, 'apps', 'server'), { recursive: true });
  await mkdir(join(root, 'apps', 'ui'), { recursive: true });
  await mkdir(join(root, 'apps', 'cli'), { recursive: true });
  await writeJson(join(root, 'package.json'), { private: true });
  await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  await writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  await writeJson(join(root, 'apps', 'ui', 'package.json'), { name: '@happier-dev/app', private: true });
  await writeJson(join(root, 'apps', 'cli', 'package.json'), { name: '@happier-dev/cli', private: true });
  await writeJson(join(root, 'apps', 'server', 'package.json'), {
    name: '@happier-dev/server',
    private: true,
    devDependencies: {
      typescript: '5.9.3',
    },
  });

  const typescriptDir = join(root, 'node_modules', 'typescript');
  await mkdir(join(typescriptDir, 'bin'), { recursive: true });
  await writeJson(join(typescriptDir, 'package.json'), {
    name: 'typescript',
    version: '5.9.3',
    bin: {
      tsc: './bin/tsc',
      tsserver: './bin/tsserver',
    },
  });
  await writeFile(join(typescriptDir, 'bin', 'tsc'), '#!/usr/bin/env node\nconsole.log("tsc");\n', 'utf-8');
  await writeFile(join(typescriptDir, 'bin', 'tsserver'), '#!/usr/bin/env node\nconsole.log("tsserver");\n', 'utf-8');
  await chmod(join(typescriptDir, 'bin', 'tsc'), 0o755);
  await chmod(join(typescriptDir, 'bin', 'tsserver'), 0o755);

  const binDir = join(root, '.project', 'tmp', 'workspace-tool-bins');
  let removing = true;
  const removeLoop = (async () => {
    while (removing) {
      await Promise.all([
        rm(join(binDir, 'tsc'), { force: true }),
        rm(join(binDir, 'tsserver'), { force: true }),
      ]);
      await delay(0);
    }
  })();

  try {
    await Promise.all(Array.from({ length: 64 }, () => resolveWorkspaceToolBinDirs(join(root, 'apps', 'server'))));
  } finally {
    removing = false;
    await removeLoop;
  }

  await resolveWorkspaceToolBinDirs(join(root, 'apps', 'server'));

  assert.match(await readFile(join(binDir, 'tsc'), 'utf-8'), /bin\/tsc/);
  assert.match(await readFile(join(binDir, 'tsserver'), 'utf-8'), /bin\/tsserver/);
});

test('resolveWorkspaceToolBinDirs exposes bins from workspace dependencies whose package manifests are not exported', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hstack-workspace-tool-bins-internal-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const componentDir = join(root, 'packages', 'consumer');
  const toolDir = join(root, 'packages', 'workspace-tool');
  await mkdir(join(root, 'apps', 'ui'), { recursive: true });
  await mkdir(join(root, 'apps', 'cli'), { recursive: true });
  await mkdir(join(root, 'apps', 'server'), { recursive: true });
  await mkdir(componentDir, { recursive: true });
  await mkdir(join(toolDir, 'dist'), { recursive: true });
  await writeJson(join(root, 'package.json'), {
    private: true,
  });
  await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n', 'utf-8');
  await writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf-8');
  await writeJson(join(root, 'apps', 'ui', 'package.json'), { name: '@happier-dev/app' });
  await writeJson(join(root, 'apps', 'cli', 'package.json'), { name: '@happier-dev/cli' });
  await writeJson(join(root, 'apps', 'server', 'package.json'), { name: '@happier-dev/server' });
  await writeJson(join(componentDir, 'package.json'), {
    name: '@happier-dev/consumer',
    dependencies: {
      '@happier-dev/workspace-tool': '0.0.0',
    },
  });
  await writeJson(join(toolDir, 'package.json'), {
    name: '@happier-dev/workspace-tool',
    exports: {
      '.': './dist/index.js',
    },
    bin: {
      'workspace-tool': './dist/bin.js',
    },
  });
  await writeFile(join(toolDir, 'dist', 'index.js'), 'export {};\n', 'utf-8');
  await writeFile(join(toolDir, 'dist', 'bin.js'), '#!/usr/bin/env node\n', 'utf-8');

  const binDirs = await resolveWorkspaceToolBinDirs(componentDir);
  const binDir = join(root, '.project', 'tmp', 'workspace-tool-bins');

  assert.deepEqual(binDirs, [binDir]);
  assert.match(await readFile(join(binDir, 'workspace-tool'), 'utf-8'), /workspace-tool\/dist\/bin\.js/);
});

test('resolveWorkspaceToolBinDirs can publish isolated shims without mutating installed workspace bins', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hstack-workspace-tool-bins-isolated-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const componentDir = join(root, 'packages', 'consumer');
  const toolDir = join(root, 'packages', 'workspace-tool');
  const installedBinDir = join(root, 'node_modules', '.bin');
  const isolatedBinDir = join(root, 'sandbox', 'node_modules', '.bin');
  await mkdir(join(root, 'apps', 'ui'), { recursive: true });
  await mkdir(join(root, 'apps', 'cli'), { recursive: true });
  await mkdir(join(root, 'apps', 'server'), { recursive: true });
  await mkdir(componentDir, { recursive: true });
  await mkdir(join(toolDir, 'dist'), { recursive: true });
  await mkdir(installedBinDir, { recursive: true });
  await writeJson(join(root, 'package.json'), {
    private: true,
  });
  await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n', 'utf-8');
  await writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf-8');
  await writeJson(join(root, 'apps', 'ui', 'package.json'), { name: '@happier-dev/app' });
  await writeJson(join(root, 'apps', 'cli', 'package.json'), { name: '@happier-dev/cli' });
  await writeJson(join(root, 'apps', 'server', 'package.json'), { name: '@happier-dev/server' });
  await writeJson(join(componentDir, 'package.json'), {
    name: '@happier-dev/consumer',
    dependencies: {
      '@happier-dev/workspace-tool': '0.0.0',
    },
  });
  await writeJson(join(toolDir, 'package.json'), {
    name: '@happier-dev/workspace-tool',
    bin: {
      'workspace-tool': './dist/bin.js',
    },
  });
  await writeFile(join(toolDir, 'dist', 'bin.js'), '#!/usr/bin/env node\n', 'utf-8');
  await writeFile(join(installedBinDir, 'workspace-tool'), 'installed-shim\n', 'utf-8');

  const binDirs = await resolveWorkspaceToolBinDirs(componentDir, {
    outputBinDir: isolatedBinDir,
  });

  assert.deepEqual(binDirs, [isolatedBinDir]);
  assert.equal(await readFile(join(installedBinDir, 'workspace-tool'), 'utf-8'), 'installed-shim\n');
  assert.match(
    await readFile(join(isolatedBinDir, 'workspace-tool'), 'utf-8'),
    /workspace-tool\/dist\/bin\.js/,
  );
});

test('resolveWorkspaceToolBinDirs skips republishing identical extensionless Windows shims while preserving POSIX executable checks', async (t) => {
  const { componentDir, binDir, targetPath } = await createSingleToolMonorepoFixture(
    t,
    'hstack-workspace-tool-bins-win-mode-',
    {
      packageName: 'oxfmt',
      commandName: 'oxfmt',
      binRelativePath: 'bin/oxfmt.js',
    },
  );

  await resolveWorkspaceToolBinDirs(componentDir, { platform: 'win32' });

  const unixShimPath = join(binDir, 'oxfmt');
  const cmdShimPath = join(binDir, 'oxfmt.cmd');
  const unixShimBody = await readFile(unixShimPath, 'utf-8');
  const cmdShimBody = await readFile(cmdShimPath, 'utf-8');
  assert.ok(unixShimBody.startsWith('#!/bin/sh\n'));
  assert.ok(unixShimBody.includes(JSON.stringify(targetPath)));
  assert.ok(cmdShimBody.startsWith('@echo off\r\n'));
  assert.ok(cmdShimBody.includes(JSON.stringify(targetPath)));

  let winRenameCalls = 0;
  let winWriteCalls = 0;
  await resolveWorkspaceToolBinDirs(componentDir, {
    platform: 'win32',
    lstatImpl: async (path) => {
      const realStat = await lstat(path);
      return {
        isFile: () => realStat.isFile(),
        mode: path === unixShimPath ? 0o100666 : realStat.mode,
      };
    },
    renameImpl: async (from, to) => {
      winRenameCalls += 1;
      return await rename(from, to);
    },
    writeFileImpl: async (...args) => {
      winWriteCalls += 1;
      return await writeFile(...args);
    },
  });
  assert.equal(winRenameCalls, 0, 'Windows extensionless shim with 0o100666 mode and matching body must not be republished');
  assert.equal(winWriteCalls, 0, 'Windows extensionless shim with 0o100666 mode and matching body must not allocate temp files');

  let posixRenameCalls = 0;
  let posixChmodCalls = 0;
  await resolveWorkspaceToolBinDirs(componentDir, {
    platform: 'linux',
    lstatImpl: async (path) => {
      const realStat = await lstat(path);
      return {
        isFile: () => realStat.isFile(),
        mode: path === unixShimPath ? 0o100644 : realStat.mode,
      };
    },
    chmodImpl: async (path, mode) => {
      posixChmodCalls += 1;
      return await chmod(path, mode);
    },
    renameImpl: async (from, to) => {
      posixRenameCalls += 1;
      return await rename(from, to);
    },
  });
  assert.equal(posixRenameCalls, 1, 'POSIX shim missing execute bits must still be republished');
  assert.equal(posixChmodCalls, 1, 'POSIX shim republishing must restore 0o755 execute bits');
});

test('resolveWorkspaceToolBinDirs serializes concurrent in-process Windows shim publication without duplicate renames', async (t) => {
  const { componentDir, binDir } = await createSingleToolMonorepoFixture(
    t,
    'hstack-workspace-tool-bins-win-serial-',
    {
      packageName: 'prisma',
      commandName: 'prisma',
      binRelativePath: 'bin/prisma.js',
    },
  );

  const activeByDest = new Map();
  const renameCountByDest = new Map();
  const renameImpl = async (from, to) => {
    assert.equal(activeByDest.get(to) ?? 0, 0, `concurrent in-process rename observed for ${to}`);
    activeByDest.set(to, (activeByDest.get(to) ?? 0) + 1);
    try {
      await delay(5);
      renameCountByDest.set(to, (renameCountByDest.get(to) ?? 0) + 1);
      return await rename(from, to);
    } finally {
      activeByDest.set(to, (activeByDest.get(to) ?? 1) - 1);
    }
  };

  await Promise.all(
    Array.from({ length: 12 }, () => resolveWorkspaceToolBinDirs(componentDir, {
      platform: 'win32',
      renameImpl,
    })),
  );

  assert.equal(renameCountByDest.get(join(binDir, 'prisma')), 1);
  assert.equal(renameCountByDest.get(join(binDir, 'prisma.cmd')), 1);
  assert.deepEqual((await readdir(binDir)).sort(), ['prisma', 'prisma.cmd']);
});

test('resolveWorkspaceToolBinDirs accepts concurrent Windows EPERM when another publisher already wrote identical valid shims', async (t) => {
  const { componentDir, binDir, targetPath } = await createSingleToolMonorepoFixture(
    t,
    'hstack-workspace-tool-bins-win-race-',
    {
      packageName: 'happier',
      commandName: 'happier',
      binRelativePath: 'bin/happier.mjs',
    },
  );

  const unixShimPath = join(binDir, 'happier');
  let concurrentPublished = false;
  const deletedPaths = [];
  const waits = [];

  await resolveWorkspaceToolBinDirs(componentDir, {
    platform: 'win32',
    lstatImpl: async (path) => {
      if (path === unixShimPath && !concurrentPublished) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      const realStat = await lstat(path);
      return {
        isFile: () => realStat.isFile(),
        mode: path === unixShimPath ? 0o100666 : realStat.mode,
      };
    },
    renameImpl: async (from, to) => {
      if (to === unixShimPath) {
        const body = await readFile(from, 'utf-8');
        await writeFile(to, body, 'utf-8');
        concurrentPublished = true;
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
      }
      return await rename(from, to);
    },
    rmImpl: async (path, options) => {
      deletedPaths.push(path);
      return await rm(path, options);
    },
    waitImpl: async (ms) => {
      waits.push(ms);
    },
  });

  assert.equal(deletedPaths.includes(unixShimPath), false, 'live shim must never be unlinked');
  assert.deepEqual(waits, [], 'concurrent publication matching desired contents must settle without waiting');
  assert.ok((await readFile(unixShimPath, 'utf-8')).includes(JSON.stringify(targetPath)));
  assert.deepEqual((await readdir(binDir)).sort(), ['happier', 'happier.cmd']);
});

test('resolveWorkspaceToolBinDirs retries transient Windows EPERM atomically without unlinking the live shim', async (t) => {
  const { componentDir, binDir, targetPath } = await createSingleToolMonorepoFixture(
    t,
    'hstack-workspace-tool-bins-win-retry-',
    {
      packageName: 'prisma',
      commandName: 'prisma',
      binRelativePath: 'bin/prisma.js',
    },
  );

  const unixShimPath = join(binDir, 'prisma');
  await mkdir(binDir, { recursive: true });
  await writeFile(unixShimPath, '#!/bin/sh\necho stale\n', 'utf-8');

  let attempts = 0;
  const deletedPaths = [];
  const waits = [];

  await resolveWorkspaceToolBinDirs(componentDir, {
    platform: 'win32',
    renameImpl: async (from, to) => {
      if (to === unixShimPath) {
        assert.equal(existsSync(to), true, 'live shim must remain continuously present during retryable replacement');
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error('EPERM: transient contention'), { code: 'EPERM' });
        }
        if (attempts === 2) {
          throw Object.assign(new Error('EBUSY: transient contention'), { code: 'EBUSY' });
        }
      }
      return await rename(from, to);
    },
    rmImpl: async (path, options) => {
      deletedPaths.push(path);
      return await rm(path, options);
    },
    waitImpl: async (ms) => {
      waits.push(ms);
    },
  });

  assert.equal(attempts, 3);
  assert.deepEqual(waits, [25, 50]);
  assert.equal(deletedPaths.includes(unixShimPath), false, 'live shim must never be unlinked during retry');
  assert.ok((await readFile(unixShimPath, 'utf-8')).includes(JSON.stringify(targetPath)));
  assert.deepEqual((await readdir(binDir)).sort(), ['prisma', 'prisma.cmd']);
});

test('resolveWorkspaceToolBinDirs surfaces EPERM and preserves the existing shim when a Windows handle remains genuinely held on stale content', async (t) => {
  const { componentDir, binDir } = await createSingleToolMonorepoFixture(
    t,
    'hstack-workspace-tool-bins-win-locked-',
    {
      packageName: 'oxfmt',
      commandName: 'oxfmt',
      binRelativePath: 'bin/oxfmt.js',
    },
  );

  const unixShimPath = join(binDir, 'oxfmt');
  const staleBody = '#!/bin/sh\necho stale\n';
  await mkdir(binDir, { recursive: true });
  await writeFile(unixShimPath, staleBody, 'utf-8');

  const deletedPaths = [];
  const waits = [];

  await assert.rejects(
    resolveWorkspaceToolBinDirs(componentDir, {
      platform: 'win32',
      maxRetries: 3,
      renameImpl: async (from, to) => {
        if (to === unixShimPath) {
          throw Object.assign(new Error(`EPERM: handle held, rename '${from}' -> '${to}'`), { code: 'EPERM' });
        }
        return await rename(from, to);
      },
      rmImpl: async (path, options) => {
        deletedPaths.push(path);
        return await rm(path, options);
      },
      waitImpl: async (ms) => {
        waits.push(ms);
      },
    }),
    { code: 'EPERM' },
  );

  assert.deepEqual(waits, [25, 50, 100]);
  assert.equal(deletedPaths.includes(unixShimPath), false, 'genuinely held live shim must not be unlinked');
  assert.equal(await readFile(unixShimPath, 'utf-8'), staleBody, 'existing live shim must remain intact for active consumers');
  assert.deepEqual((await readdir(binDir)).sort(), ['oxfmt'], 'temp sibling must be cleaned up on failure');
});
