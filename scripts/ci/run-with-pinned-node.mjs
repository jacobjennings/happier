import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildWindowsCmdShimInvocation,
  resolveNpmCommandInvocation,
} from '../workspaces/execPnpmCommand.mjs';

const PROBE_MARKER = 'PINNED_NODE_PROBE=';
const PROBE_SCRIPT = `process.stdout.write('\\n${PROBE_MARKER}' + JSON.stringify({ version: process.versions.node, execPath: process.execPath }) + '\\n')`;

export function readPinnedNodeVersion(repoDir) {
  const versionFile = join(repoDir, '.node-version');
  let raw;
  try {
    raw = readFileSync(versionFile, 'utf8');
  } catch (error) {
    throw new Error(`Failed to read ${versionFile}: ${error.message}`);
  }
  const version = raw.trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`${versionFile} must pin an exact Node version such as 24.22.1 (got ${JSON.stringify(version)})`);
  }
  return version;
}

export function parseNpmMajorVersion(rawVersion) {
  const normalized = String(rawVersion ?? '').trim();
  const match = /^v?(\d+)\.\d+\.\d+/.exec(normalized);
  if (!match) {
    throw new Error(`Unable to parse npm version from ${JSON.stringify(normalized)}`);
  }
  return Number.parseInt(match[1], 10);
}

export function computeNpxCacheHash(packageSpec) {
  return createHash('sha512').update(packageSpec).digest('hex').slice(0, 16);
}

export function buildNpmExecArgs(pinnedVersion, npmMajor) {
  const args = ['exec', '--yes'];
  // npm 12 blocks package lifecycle scripts by default, preventing node@<ver>'s
  // preinstall from downloading its platform binary. Passing --allow-scripts
  // breaks npm 11, so keep the npm 11 invocation untouched.
  if (npmMajor >= 12) {
    args.push('--allow-scripts=node');
  }
  args.push(`--package=node@${pinnedVersion}`, '--', 'node', '-e', PROBE_SCRIPT);
  return args;
}

export function buildNpmExecEnv(baseEnv = process.env, npmMajor = 12) {
  const env = { ...baseEnv };
  delete env.npm_config_ignore_scripts;
  delete env.NPM_CONFIG_IGNORE_SCRIPTS;
  env.npm_config_ignore_scripts = 'false';
  env.npm_config_update_notifier = 'false';
  if (npmMajor < 12) {
    delete env.npm_config_allow_scripts;
    delete env.NPM_CONFIG_ALLOW_SCRIPTS;
  }
  return env;
}

export function parseProbeOutput(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.startsWith(PROBE_MARKER)) continue;
    try {
      const parsed = JSON.parse(line.slice(PROBE_MARKER.length));
      if (parsed && typeof parsed.version === 'string' && typeof parsed.execPath === 'string' && parsed.execPath.length > 0) {
        return { version: parsed.version, execPath: parsed.execPath };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function prependPath(baseEnv, binDir, platform = process.platform) {
  if (!binDir) {
    return { ...baseEnv };
  }
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const separator = platform === 'win32' ? ';' : ':';
  const current = String(env[pathKey] ?? '');
  const parts = current ? current.split(separator) : [];
  if (parts[0] === binDir) {
    return env;
  }
  env[pathKey] = current ? `${binDir}${separator}${current}` : binDir;
  return env;
}

export function parseCliArgs(argv) {
  let repoDir = process.cwd();
  let label = '';
  let separatorIndex = -1;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      separatorIndex = index;
      break;
    }
    if (arg === '--repo') {
      const value = argv[index + 1];
      if (!value || value === '--') {
        throw new Error('Missing value for --repo');
      }
      repoDir = resolve(value);
      index += 1;
      continue;
    }
    if (arg.startsWith('--repo=')) {
      const value = arg.slice('--repo='.length);
      if (!value) throw new Error('Missing value for --repo');
      repoDir = resolve(value);
      continue;
    }
    if (arg === '--label') {
      const value = argv[index + 1];
      if (!value || value === '--') {
        throw new Error('Missing value for --label');
      }
      label = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--label=')) {
      label = arg.slice('--label='.length);
      if (!label) throw new Error('Missing value for --label');
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (separatorIndex < 0 || separatorIndex === argv.length - 1) {
    throw new Error('Usage: node scripts/ci/run-with-pinned-node.mjs [--repo <dir>] [--label <name>] -- <command> [args...]');
  }

  return {
    repoDir,
    label,
    command: argv[separatorIndex + 1],
    commandArgs: argv.slice(separatorIndex + 2),
  };
}

function summarizeFailureOutput(stdout, stderr) {
  const combined = [stderr, stdout]
    .map((text) => String(text ?? '').trim())
    .filter(Boolean)
    .join('\n');
  if (!combined) return '';
  const lines = combined.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.slice(-6).join(' | ');
}

function runInvocation(invocation, options = {}) {
  const { windowsVerbatimArguments, ...rest } = options;
  return spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...rest,
    ...(invocation.windowsVerbatimArguments || windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
  });
}

function resolveExecutableInvocation(executablePath, args, platform = process.platform, env = process.env) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(executablePath)) {
    return buildWindowsCmdShimInvocation(executablePath, args, { comspec: env.ComSpec ?? env.COMSPEC });
  }
  return { command: executablePath, args };
}

export function probeNodeBinary(nodePath, { platform = process.platform, env = process.env, allowPathLookup = false } = {}) {
  if (!nodePath || (!allowPathLookup && !existsSync(nodePath))) {
    return null;
  }
  const invocation = resolveExecutableInvocation(nodePath, ['-e', PROBE_SCRIPT], platform, env);
  const result = runInvocation(invocation, { env });
  if (result.error || result.status !== 0) {
    return null;
  }
  return parseProbeOutput(result.stdout);
}

function resolveNodeBinDir(execPath, fallbackBinDir, platform = process.platform) {
  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const execDir = dirname(execPath);
  if (existsSync(join(execDir, nodeName))) {
    return execDir;
  }
  return fallbackBinDir;
}

function matchesPinnedNodeEntry(entryDir, pinnedVersion) {
  const expectedSpec = `node@${pinnedVersion}`;
  try {
    const pkg = JSON.parse(readFileSync(join(entryDir, 'package.json'), 'utf8'));
    if (Array.isArray(pkg?._npx?.packages)) {
      return pkg._npx.packages.length === 1 && pkg._npx.packages[0] === expectedSpec;
    }
    const deps = pkg?.dependencies;
    if (deps && typeof deps === 'object') {
      const keys = Object.keys(deps);
      if (keys.length === 1 && keys[0] === 'node') {
        const declared = String(deps.node ?? '').trim();
        if (declared === pinnedVersion || declared === `=${pinnedVersion}`) {
          return true;
        }
        try {
          const installed = JSON.parse(readFileSync(join(entryDir, 'node_modules', 'node', 'package.json'), 'utf8'));
          return installed?.name === 'node' && installed?.version === pinnedVersion;
        } catch {
          return false;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function inspectAndHealNpxCache(cacheDir, pinnedVersion, {
  platform = process.platform,
  env = process.env,
  log = (message) => process.stderr.write(`${message}\n`),
} = {}) {
  if (!cacheDir) return null;
  const npxDir = join(cacheDir, '_npx');
  if (!existsSync(npxDir)) return null;

  const expectedSpec = `node@${pinnedVersion}`;
  const expectedHash = computeNpxCacheHash(expectedSpec);
  const binName = platform === 'win32' ? 'node.cmd' : 'node';

  const candidateDirs = new Set();
  const expectedDir = join(npxDir, expectedHash);
  if (existsSync(expectedDir)) {
    candidateDirs.add(expectedDir);
  }
  try {
    for (const entry of readdirSync(npxDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const entryDir = join(npxDir, entry.name);
      if (candidateDirs.has(entryDir)) continue;
      if (matchesPinnedNodeEntry(entryDir, pinnedVersion)) {
        candidateDirs.add(entryDir);
      }
    }
  } catch {
    // Ignore unreadable cache directory listings; expectedDir was already checked.
  }

  let healthy = null;
  for (const entryDir of candidateDirs) {
    const binShimPath = join(entryDir, 'node_modules', '.bin', binName);
    const probe = probeNodeBinary(binShimPath, { platform, env });
    if (probe && probe.version === pinnedVersion) {
      if (!healthy) {
        healthy = {
          version: probe.version,
          execPath: probe.execPath,
          binDir: resolveNodeBinDir(probe.execPath, dirname(binShimPath), platform),
          source: 'npx-cache',
        };
      }
      continue;
    }
    log(`[pinned-node] Removing incomplete npm exec cache entry for ${expectedSpec}: ${entryDir}`);
    rmSync(entryDir, { recursive: true, force: true });
  }

  return healthy;
}

function queryNpmSingleLine(args, { repoDir, env, platform, processExecPath, description }) {
  const invocation = resolveNpmCommandInvocation(args, {
    npmExecPath: env.npm_execpath,
    platform,
    processExecPath,
    comspec: env.ComSpec ?? env.COMSPEC,
  });
  const result = runInvocation(invocation, {
    cwd: repoDir,
    env: { ...env, npm_config_update_notifier: 'false' },
  });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message : summarizeFailureOutput(result.stdout, result.stderr);
    throw new Error(`Failed to ${description} (exit ${result.status ?? 'error'})${detail ? `: ${detail}` : ''}`);
  }
  const lines = String(result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? '';
}

export function resolveNpmCacheDir({ repoDir, env = process.env, platform = process.platform, processExecPath = process.execPath }) {
  const fromEnv = String(env.npm_config_cache ?? env.NPM_CONFIG_CACHE ?? '').trim();
  if (fromEnv) {
    return resolve(repoDir, fromEnv);
  }
  const reported = queryNpmSingleLine(['config', 'get', 'cache'], {
    repoDir,
    env,
    platform,
    processExecPath,
    description: 'resolve npm cache directory',
  });
  if (!reported || reported === 'undefined') {
    throw new Error('npm config get cache did not return a cache directory');
  }
  return resolve(repoDir, reported);
}

export function resolvePinnedNode({
  repoDir = process.cwd(),
  env = process.env,
  platform = process.platform,
  currentVersion = process.versions.node,
  currentExecPath = process.execPath,
  log = (message) => process.stderr.write(`${message}\n`),
} = {}) {
  const pinnedVersion = readPinnedNodeVersion(repoDir);

  if (currentVersion === pinnedVersion) {
    const pathNode = probeNodeBinary(platform === 'win32' ? 'node.exe' : 'node', {
      platform,
      env,
      allowPathLookup: true,
    });
    const binDir = pathNode && pathNode.version === pinnedVersion
      ? null
      : resolveNodeBinDir(currentExecPath, dirname(currentExecPath), platform);
    return {
      version: pinnedVersion,
      execPath: currentExecPath,
      binDir,
      source: 'host',
      npmVersion: null,
    };
  }

  const npmVersion = queryNpmSingleLine(['--version'], {
    repoDir,
    env,
    platform,
    processExecPath: currentExecPath,
    description: `query npm version while activating Node v${pinnedVersion}`,
  });
  const npmMajor = parseNpmMajorVersion(npmVersion);

  const cacheDir = resolveNpmCacheDir({
    repoDir,
    env,
    platform,
    processExecPath: currentExecPath,
  });

  const cached = inspectAndHealNpxCache(cacheDir, pinnedVersion, { platform, env, log });
  if (cached) {
    return {
      ...cached,
      npmVersion,
    };
  }

  const npmExecArgs = buildNpmExecArgs(pinnedVersion, npmMajor);
  const npmExecEnv = buildNpmExecEnv(env, npmMajor);
  const invocation = resolveNpmCommandInvocation(npmExecArgs, {
    npmExecPath: env.npm_execpath,
    platform,
    processExecPath: currentExecPath,
    comspec: env.ComSpec ?? env.COMSPEC,
  });
  const result = runInvocation(invocation, {
    cwd: repoDir,
    env: npmExecEnv,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message : summarizeFailureOutput(result.stdout, result.stderr);
    throw new Error(
      `Pinned Node v${pinnedVersion} (from .node-version) is unavailable: npm ${npmVersion} exec failed (exit ${result.status ?? 'error'})${detail ? `: ${detail}` : ''}`,
    );
  }

  const probe = parseProbeOutput(result.stdout);
  if (!probe) {
    const detail = summarizeFailureOutput(result.stdout, result.stderr);
    throw new Error(
      `Pinned Node v${pinnedVersion} (from .node-version) is unavailable: npm ${npmVersion} exec did not report a Node runtime${detail ? `: ${detail}` : ''}`,
    );
  }
  if (probe.version !== pinnedVersion) {
    throw new Error(
      `Pinned Node v${pinnedVersion} (from .node-version) is unavailable: npm ${npmVersion} exec resolved Node v${probe.version} (${probe.execPath}) instead of v${pinnedVersion}`,
    );
  }

  const verified = probeNodeBinary(probe.execPath, { platform, env });
  if (!verified || verified.version !== pinnedVersion) {
    throw new Error(
      `Pinned Node v${pinnedVersion} (from .node-version) is unavailable: verified binary check failed for ${probe.execPath}`,
    );
  }

  const expectedBinDir = join(cacheDir, '_npx', computeNpxCacheHash(`node@${pinnedVersion}`), 'node_modules', '.bin');
  const binDir = resolveNodeBinDir(probe.execPath, expectedBinDir, platform);

  return {
    version: pinnedVersion,
    execPath: probe.execPath,
    binDir,
    source: 'npm-exec',
    npmVersion,
  };
}

export function runCli(argv = process.argv.slice(2)) {
  const { repoDir, label, command, commandArgs } = parseCliArgs(argv);
  const runtime = resolvePinnedNode({ repoDir });
  const prefix = label ? `[pinned-node:${label}]` : '[pinned-node]';
  process.stderr.write(`${prefix} Node v${runtime.version} (${runtime.execPath})\n`);

  const childEnv = prependPath(process.env, runtime.binDir);
  const effectiveInvocation = resolveExecutableInvocation(
    command === 'node' ? runtime.execPath : command,
    commandArgs,
    process.platform,
    childEnv,
  );
  const result = spawnSync(effectiveInvocation.command, effectiveInvocation.args, {
    stdio: 'inherit',
    env: childEnv,
    ...(effectiveInvocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });

  if (result.error) {
    throw new Error(`Failed to execute ${effectiveInvocation.command}: ${result.error.message}`);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return;
  }
  process.exit(result.status ?? 1);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli();
  } catch (error) {
    process.stderr.write(`[pinned-node] ${error.message}\n`);
    process.exit(1);
  }
}
