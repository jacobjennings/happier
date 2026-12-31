import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

import { resolveNpmCommandInvocation } from '../workspaces/execPnpmCommand.mjs';

const probeMarker = 'PINNED_NODE_PROBE=';
const probeScript = `console.log('${probeMarker}' + JSON.stringify({
  version: process.versions.node, execPath: process.execPath
}))`;

function resolvePinnedNode(version) {
  if (process.versions.node === version) return { executable: process.execPath };

  // The Linux x64 capture runner can use the package that already contains the
  // binary. The node@version wrapper needs preinstall and can leave a stale
  // npm exec entry without a binary when npm blocks lifecycle scripts.
  const unavailable = `Pinned Node v${version} (from .node-version) is unavailable`;
  const npm = resolveNpmCommandInvocation([
    'exec', '--yes', '--ignore-scripts', `--package=node-linux-x64@${version}`,
    '--', 'node', '-e', probeScript,
  ], { npmExecPath: process.env.npm_execpath });
  const probe = spawnSync(npm.command, npm.args, {
    encoding: 'utf8',
    windowsVerbatimArguments: npm.windowsVerbatimArguments,
  });
  if (probe.error) throw new Error(`${unavailable}: ${probe.error.message}`);
  if (probe.status !== 0) {
    const detail = [probe.stderr.trim(), probe.stdout.trim()].filter(Boolean).join('\n');
    throw new Error(`${unavailable}: npm exec failed (${probe.signal ?? `exit ${probe.status}`})${detail ? `\n${detail}` : ''}`);
  }

  const line = probe.stdout.split(/\r?\n/).findLast((line) => line.startsWith(probeMarker));
  if (!line) throw new Error(`${unavailable}: npm exec did not report a Node runtime`);

  const runtime = JSON.parse(line.slice(probeMarker.length));
  if (runtime.version !== version) {
    throw new Error(`${unavailable}: npm exec resolved Node v${runtime.version} (${runtime.execPath})`);
  }
  return { executable: runtime.execPath, headersRoot: dirname(dirname(runtime.execPath)) };
}

try {
  const [labelFlag, label, separator, command, ...args] = process.argv.slice(2);
  if (labelFlag !== '--label' || !label || separator !== '--' || !command) {
    throw new Error('Usage: node scripts/ci/run-with-pinned-node.mjs --label <name> -- <command> [args...]');
  }

  const version = readFileSync('.node-version', 'utf8').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('.node-version must contain an exact Node version');
  const { executable: node, headersRoot } = resolvePinnedNode(version);
  process.stderr.write(`[pinned-node:${label}] Node v${version} (${node})\n`);

  const env = { ...process.env };
  // Harness exports its disposable cache beside the scheduled checkout and
  // removes that run directory after collecting results.
  const scheduledCache = resolve('..', 'cache', 'xdg');
  if (env.XDG_CACHE_HOME === scheduledCache && !env.HAPPIER_WORKSPACE_CAPTURE_ROOT) {
    env.HAPPIER_WORKSPACE_CAPTURE_ROOT = join(scheduledCache, 'workspace-captures');
  }
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = [dirname(node), env[pathKey]].filter(Boolean).join(delimiter);
  if (label.endsWith(':setup') && process.platform === 'linux') {
    if (headersRoot) {
      // Use the bundled headers to skip node-gyp's archive extraction.
      // pnpm preserves npm_config_nodedir but rebuilds npm_package_* for each package.
      env.npm_config_nodedir = headersRoot;
      process.stderr.write(`[pinned-node:${label}] Bundled Node headers (${headersRoot})\n`);
    }
    // GNU tar lifecycle scripts also need to extract as the build user on
    // runners whose install namespace cannot represent archive owners.
    env.TAR_OPTIONS = [env.TAR_OPTIONS, '--no-same-owner'].filter(Boolean).join(' ');
  }
  const child = spawnSync(command === 'node' ? node : command, args, { stdio: 'inherit', env });
  if (child.error) throw child.error;
  if (child.signal) process.kill(process.pid, child.signal);
  process.exitCode = child.status ?? 1;
} catch (error) {
  process.stderr.write(`[pinned-node] ${error.message}\n`);
  process.exitCode = 1;
}
