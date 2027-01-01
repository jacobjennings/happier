import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { coerceHappyMonorepoRootFromPath } from '../paths/paths.mjs';
import { collectWorkspacePackageJsonPaths } from './workspace_package_manifests.mjs';

const STACK_TOOLING_FALLBACK_PACKAGE_NAMES = ['typescript', 'tsx', 'prisma'];
const NODE_BACKED_BIN_FILE_EXTENSIONS = /\.(?:[cm]?[jt]sx?)$/i;
const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const WINDOWS_RENAME_MAX_RETRIES = 8;
const WINDOWS_RENAME_INITIAL_DELAY_MS = 25;
const WINDOWS_RENAME_MAX_DELAY_MS = 400;

const inFlightWritesByTargetPath = new Map();

function unique(values) {
  return [...new Set((values ?? []).map((value) => String(value ?? '').trim()).filter(Boolean))];
}

function createPackageRequire(dir) {
  try {
    return createRequire(join(resolve(dir), 'package.json'));
  } catch {
    return createRequire(import.meta.url);
  }
}

function resolvePackageBinRecord(packageJson) {
  const binField = packageJson?.bin;
  if (!binField) {
    return {};
  }
  if (typeof binField === 'string') {
    const packageName = typeof packageJson?.name === 'string' ? packageJson.name.trim() : '';
    return packageName ? { [packageName]: binField } : {};
  }
  if (typeof binField !== 'object') {
    return {};
  }
  return Object.fromEntries(
    Object.entries(binField)
      .map(([name, target]) => [String(name ?? '').trim(), typeof target === 'string' ? target.trim() : ''])
      .filter(([name, target]) => name && target),
  );
}

async function readPackageDependencyNames(dir) {
  const packageJsonPath = join(resolve(dir), 'package.json');
  if (!existsSync(packageJsonPath)) {
    return [];
  }
  try {
    const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf-8'));
    const sections = [packageJson?.dependencies, packageJson?.devDependencies, packageJson?.optionalDependencies];
    return unique(
      sections
        .filter((section) => section && typeof section === 'object')
        .flatMap((section) => Object.keys(section)),
    );
  } catch {
    return [];
  }
}

async function resolveWorkspaceToolCommandSpecs(dir, { outputBinDir = null } = {}) {
  const monorepoRoot = coerceHappyMonorepoRootFromPath(dir);
  const isolatedOutputBinDir = outputBinDir ? resolve(outputBinDir) : null;
  const resolutionRoots = unique([dir, monorepoRoot]);
  const candidatePackageNames = unique(
    [
      ...(await Promise.all(resolutionRoots.map((resolutionRoot) => readPackageDependencyNames(resolutionRoot)))).flat(),
      ...STACK_TOOLING_FALLBACK_PACKAGE_NAMES,
    ],
  );
  const specs = [];
  const seenEntries = new Set();

  for (const resolutionRoot of resolutionRoots) {
    const req = createPackageRequire(resolutionRoot);
    for (const packageName of candidatePackageNames) {
      let packageJsonPath = '';
      try {
        packageJsonPath = req.resolve(`${packageName}/package.json`);
      } catch {
        continue;
      }
      const packageDir = dirname(packageJsonPath);
      const packageJson = req(packageJsonPath);
      const binRecord = resolvePackageBinRecord(packageJson);
      const packageNodeModulesDir = dirname(packageDir);
      const binDir = isolatedOutputBinDir ?? join(packageNodeModulesDir, '.bin');
      for (const [commandName, relativeTarget] of Object.entries(binRecord)) {
        const targetPath = resolve(packageDir, relativeTarget);
        if (!existsSync(targetPath)) continue;
        const entryKey = `${binDir}:${commandName}`;
        if (seenEntries.has(entryKey)) continue;
        seenEntries.add(entryKey);
        specs.push({
          binDir,
          commandName,
          targetPath,
        });
      }
    }
  }

  if (monorepoRoot) {
    const workspaceBinDir = isolatedOutputBinDir ?? join(monorepoRoot, 'node_modules', '.bin');
    const candidatePackageNameSet = new Set(candidatePackageNames);
    for (const packageJsonPath of await collectWorkspacePackageJsonPaths(monorepoRoot)) {
      let packageJson = null;
      try {
        packageJson = JSON.parse(await readFile(packageJsonPath, 'utf-8'));
      } catch {
        continue;
      }
      const packageName = typeof packageJson?.name === 'string' ? packageJson.name.trim() : '';
      if (!candidatePackageNameSet.has(packageName)) continue;

      const packageDir = dirname(packageJsonPath);
      for (const [commandName, relativeTarget] of Object.entries(resolvePackageBinRecord(packageJson))) {
        const targetPath = resolve(packageDir, relativeTarget);
        if (!existsSync(targetPath)) continue;
        const entryKey = `${workspaceBinDir}:${commandName}`;
        if (seenEntries.has(entryKey)) continue;
        seenEntries.add(entryKey);
        specs.push({
          binDir: workspaceBinDir,
          commandName,
          targetPath,
        });
      }
    }
  }

  return specs;
}

async function writeCommandShim({ binDir, commandName, targetPath, ...publishOptions }) {
  const platform = publishOptions.platform ?? process.platform;
  const launchMode = await resolveCommandTargetLaunchMode(targetPath);
  await mkdir(binDir, { recursive: true });
  const unixShimPath = join(binDir, commandName);
  const unixBody = [
    '#!/bin/sh',
    launchMode === 'node'
      ? `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(targetPath)} "$@"`
      : `exec ${JSON.stringify(targetPath)} "$@"`,
    '',
  ].join('\n');
  await publishShimFileAtomically(unixShimPath, unixBody, {
    ...publishOptions,
    executable: true,
    platform,
  });

  if (platform === 'win32') {
    const cmdShimPath = join(binDir, `${commandName}.cmd`);
    const cmdBody = [
      '@echo off',
      launchMode === 'node'
        ? `${JSON.stringify(process.execPath)} ${JSON.stringify(targetPath)} %*`
        : /^(?:\.cmd|\.bat)$/i.test(extname(targetPath))
        ? `call ${JSON.stringify(targetPath)} %*`
        : `${JSON.stringify(targetPath)} %*`,
      '',
    ].join('\r\n');
    await publishShimFileAtomically(cmdShimPath, cmdBody, {
      ...publishOptions,
      executable: false,
      platform,
    });
  }
}

function normalizeTargetLockKey(targetPath, platform) {
  const resolvedPath = resolve(targetPath);
  return platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
}

function serializeTargetWrite(targetPath, platform, operation) {
  const key = normalizeTargetLockKey(targetPath, platform);
  const previous = inFlightWritesByTargetPath.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  inFlightWritesByTargetPath.set(key, next);
  const cleanup = () => {
    if (inFlightWritesByTargetPath.get(key) === next) {
      inFlightWritesByTargetPath.delete(key);
    }
  };
  next.then(cleanup, cleanup);
  return next;
}

function isPublishedShimCurrent(existing, contents, { executable, platform }) {
  if (!existing || existing.contents !== contents) {
    return false;
  }
  // Windows/NTFS synthesizes POSIX execute bits solely from executable
  // filename extensions (.exe/.cmd/.bat/.com); extensionless shell shims
  // always stat as 0o100666 even after chmod(0o755).
  if (executable && platform !== 'win32') {
    return (existing.mode & 0o111) !== 0;
  }
  return true;
}

function createTempSiblingPath(targetPath) {
  return `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function publishShimFileAtomically(
  targetPath,
  contents,
  {
    executable = false,
    platform = process.platform,
    chmodImpl = chmod,
    lstatImpl = lstat,
    readFileImpl = readFile,
    renameImpl = rename,
    rmImpl = rm,
    writeFileImpl = writeFile,
    waitImpl = wait,
    maxRetries = WINDOWS_RENAME_MAX_RETRIES,
  } = {},
) {
  return await serializeTargetWrite(targetPath, platform, async () => {
    const readExisting = () => readRegularTextFile(targetPath, { lstatImpl, readFileImpl });
    const existing = await readExisting();
    if (isPublishedShimCurrent(existing, contents, { executable, platform })) {
      return;
    }

    const tempPath = createTempSiblingPath(targetPath);
    let published = false;
    try {
      await writeFileImpl(
        tempPath,
        contents,
        executable && platform !== 'win32' ? { encoding: 'utf-8', mode: 0o755 } : 'utf-8',
      );
      if (executable && platform !== 'win32') {
        await chmodImpl(tempPath, 0o755);
      }

      let retry = 0;
      while (true) {
        try {
          await renameImpl(tempPath, targetPath);
          published = true;
          return;
        } catch (error) {
          if (platform !== 'win32' || !WINDOWS_TRANSIENT_RENAME_CODES.has(error?.code)) {
            throw error;
          }

          const current = await readExisting();
          if (isPublishedShimCurrent(current, contents, { executable, platform })) {
            return;
          }

          if (retry >= maxRetries) {
            throw error;
          }

          if (current && (current.mode & 0o200) === 0) {
            await chmodImpl(targetPath, 0o666).catch(() => {});
          }

          await waitImpl(
            Math.min(WINDOWS_RENAME_INITIAL_DELAY_MS * (2 ** retry), WINDOWS_RENAME_MAX_DELAY_MS),
          );
          retry += 1;

          const currentAfterWait = await readExisting();
          if (isPublishedShimCurrent(currentAfterWait, contents, { executable, platform })) {
            return;
          }
        }
      }
    } finally {
      if (!published) {
        await rmImpl(tempPath, { force: true }).catch(() => {});
      }
    }
  });
}

async function readRegularTextFile(path, { lstatImpl = lstat, readFileImpl = readFile } = {}) {
  try {
    const fileStat = await lstatImpl(path);
    if (!fileStat.isFile()) {
      return null;
    }
    return {
      contents: await readFileImpl(path, 'utf-8'),
      mode: fileStat.mode,
    };
  } catch {
    return null;
  }
}

async function resolveCommandTargetLaunchMode(targetPath) {
  if (NODE_BACKED_BIN_FILE_EXTENSIONS.test(targetPath)) {
    return 'node';
  }

  try {
    const source = await readFile(targetPath, 'utf-8');
    const firstLine = source.split(/\r?\n/, 1)[0] ?? '';
    if (/^#!.*\bnode(?:\s|$)/i.test(firstLine)) {
      return 'node';
    }
  } catch {
    // Fall through to direct execution if we cannot inspect the target.
  }

  return 'direct';
}

async function ensureWorkspaceToolBins(dir, options = {}) {
  const { outputBinDir = null, ...publishOptions } = options;
  const commandSpecs = await resolveWorkspaceToolCommandSpecs(dir, { outputBinDir });
  if (commandSpecs.length === 0) {
    return [];
  }

  for (const spec of commandSpecs) {
    await writeCommandShim({
      binDir: spec.binDir,
      commandName: spec.commandName,
      targetPath: spec.targetPath,
      ...publishOptions,
    });
  }
  return unique(commandSpecs.map((spec) => spec.binDir));
}

export async function resolveWorkspaceToolBinDirs(dir, { outputBinDir = null, ...publishOptions } = {}) {
  // Installed package-manager bins are read-only inputs. Stack-owned shims live in one
  // checkout-local ignored directory so long-lived crawlers never observe us replacing
  // Yarn-owned symlinks while resolving commands.
  const workspaceToolBinRoot = coerceHappyMonorepoRootFromPath(dir) ?? resolve(dir);
  const isolatedOutputBinDir = resolve(
    outputBinDir ?? join(workspaceToolBinRoot, '.project', 'tmp', 'workspace-tool-bins'),
  );
  const createdBinDirs = await ensureWorkspaceToolBins(dir, {
    ...publishOptions,
    outputBinDir: isolatedOutputBinDir,
  });
  return unique([isolatedOutputBinDir, ...createdBinDirs]).filter((candidate) => existsSync(candidate));
}
