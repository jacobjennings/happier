import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { resolveNpmCommandInvocation, resolvePnpmCommandInvocation } from '../workspaces/execPnpmCommand.mjs';
import { withDependencyRefreshLock } from '../../apps/stack/scripts/utils/proc/dependency_refresh.mjs';

const repoDir = resolve(process.argv[2] ?? process.cwd());
const { packageManager } = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8'));
const pin = /^pnpm@(\d+\.\d+\.\d+)\+sha512\.([a-f0-9]{128})$/i.exec(packageManager ?? '');
if (!pin) throw new Error('Root packageManager must pin an exact pnpm version with SHA512 integrity');
const [, version, integrity] = pin;
const temporaryDir = mkdtempSync(join(tmpdir(), 'happier-setup-pnpm-'));

function run(invocation, stdio = 'inherit', cwd = repoDir, env = process.env) {
  return execFileSync(invocation.command, invocation.args, {
    cwd,
    env,
    stdio,
    encoding: 'utf8',
    ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

function resolvePackedArchiveFilename(packed, expectedVersion) {
  // npm 11 and earlier emit an array of tarball records; npm 12 emits an object
  // keyed by package name (for example { pnpm: { filename, ... } }).
  const records = Array.isArray(packed)
    ? packed
    : packed && typeof packed === 'object'
      ? (typeof packed.filename === 'string' ? [packed] : Object.values(packed))
      : [];
  const match = records.find(
    record => record && typeof record === 'object'
      && typeof record.filename === 'string'
      && record.filename.length > 0
      && !/[\\/]/.test(record.filename)
      && record.filename !== '.'
      && record.filename !== '..'
      && (record.name === undefined || record.name === 'pnpm')
      && (record.version === undefined || record.version === expectedVersion),
  );
  if (!match) {
    throw new Error(`npm pack did not report an archive filename for pnpm@${expectedVersion}`);
  }
  return match.filename;
}

function installedVersionMatches() {
  try {
    // Query outside the workspace so a different manager cannot switch itself
    // to the declared version and conceal the executable that is installed.
    return run(resolvePnpmCommandInvocation(['--version'], { preferPath: true }), 'pipe', temporaryDir).trim() === version;
  } catch {
    return false;
  }
}

try {
  // npm ships with Node even where Corepack does not (Node 25+). Verify the
  // registry archive against the root pin before running its native installer.
  const packed = JSON.parse(run(resolveNpmCommandInvocation([
    'pack', `pnpm@${version}`, '--ignore-scripts', '--json', '--pack-destination', temporaryDir,
  ], { npmExecPath: process.env.npm_execpath }), 'pipe'));
  const archivePath = join(temporaryDir, resolvePackedArchiveFilename(packed, version));
  const actualIntegrity = createHash('sha512').update(readFileSync(archivePath)).digest('hex');
  if (actualIntegrity !== integrity.toLowerCase()) throw new Error('pnpm archive integrity mismatch');
  if (!installedVersionMatches()) {
    // The existing dependency owner serializes cold setup with dependency
    // consumers. Warm launches must not replace pnpm's live node-gyp payload.
    await withDependencyRefreshLock({ installDir: repoDir }, async () => {
      if (!installedVersionMatches()) {
        // npm 12 blocks lifecycle scripts for local tarballs by default; allow
        // pnpm's native binary installer only after the SHA512 check succeeds.
        run(
          resolveNpmCommandInvocation(['install', '--global', archivePath], { npmExecPath: process.env.npm_execpath }),
          'inherit',
          repoDir,
          { ...process.env, npm_config_dangerously_allow_all_scripts: 'true' },
        );
      }
      if (!installedVersionMatches()) throw new Error(`Expected installed pnpm ${version}`);
    });
  }
  console.log(`pnpm ${version} ready; root archive integrity verified`);
} finally {
  rmSync(temporaryDir, { recursive: true, force: true });
}
