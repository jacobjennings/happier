import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildNpmExecArgs,
  computeNpxCacheHash,
  parseNpmMajorVersion,
  readPinnedNodeVersion,
} from './run-with-pinned-node.mjs';

const runnerPath = fileURLToPath(new URL('./run-with-pinned-node.mjs', import.meta.url));
const isWindows = process.platform === 'win32';

async function createFakeNodeShim(targetPath, version, reportedExecPath = targetPath) {
  const payload = JSON.stringify({ version, execPath: reportedExecPath });
  if (isWindows) {
    await writeFile(
      targetPath,
      `@echo off\r\nif "%~1"=="-e" (\r\n  echo PINNED_NODE_PROBE=${payload}\r\n  exit /b 0\r\n)\r\necho FAKE_NODE_RAN:%*\r\n`,
    );
  } else {
    await writeFile(
      targetPath,
      `#!/bin/sh\nif [ "$1" = "-e" ]; then\n  printf '\\nPINNED_NODE_PROBE=%s\\n' '${payload}'\n  exit 0\nfi\nprintf 'FAKE_NODE_RAN:%s\\n' "$*"\n`,
    );
    await chmod(targetPath, 0o755);
  }
}

async function createFixture(t, {
  pinnedVersion = '24.99.9',
  npmVersion = '12.2.3',
  mode = 'install',
  poisonCache = false,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'happier-pinned-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repoDir = join(root, 'repo');
  const cacheDir = join(root, 'npm-cache');
  await mkdir(repoDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await writeFile(join(repoDir, '.node-version'), `${pinnedVersion}\n`);

  const hash = computeNpxCacheHash(`node@${pinnedVersion}`);
  const npxEntryDir = join(cacheDir, '_npx', hash);
  const binName = isWindows ? 'node.cmd' : 'node';
  const expectedBinPath = join(npxEntryDir, 'node_modules', '.bin', binName);

  if (poisonCache) {
    await mkdir(join(npxEntryDir, 'node_modules', 'node'), { recursive: true });
    await writeFile(
      join(npxEntryDir, 'package.json'),
      JSON.stringify({ dependencies: { node: pinnedVersion }, _npx: { packages: [`node@${pinnedVersion}`] } }),
    );
    await writeFile(
      join(npxEntryDir, 'node_modules', 'node', 'package.json'),
      JSON.stringify({ name: 'node', version: pinnedVersion }),
    );
  }

  const fakeNodeTemplatePath = join(root, isWindows ? 'installed-node.cmd' : 'installed-node');
  await createFakeNodeShim(fakeNodeTemplatePath, pinnedVersion, expectedBinPath);

  const callsPath = join(root, 'npm-calls.jsonl');
  const npmCliPath = join(root, 'npm-cli.js');
  await writeFile(npmCliPath, `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const npxEntryDir = ${JSON.stringify(npxEntryDir)};
    const binPath = ${JSON.stringify(expectedBinPath)};
    const fakeNodeTemplatePath = ${JSON.stringify(fakeNodeTemplatePath)};
    const pinnedVersion = ${JSON.stringify(pinnedVersion)};
    const npmVersion = ${JSON.stringify(npmVersion)};
    const mode = ${JSON.stringify(mode)};
    fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({
      args,
      npxEntryExisted: fs.existsSync(npxEntryDir),
      ignoreScripts: process.env.npm_config_ignore_scripts ?? null,
      allowScriptsEnv: process.env.npm_config_allow_scripts ?? null,
    }) + '\\n');
    if (args[0] === '--version') {
      console.log(npmVersion);
      process.exit(0);
    }
    if (args[0] === 'config' && args[1] === 'get' && args[2] === 'cache') {
      console.log(${JSON.stringify(cacheDir)});
      process.exit(0);
    }
    if (args[0] === 'exec') {
      if (mode === 'fail') {
        console.error('npm error code ETARGET');
        console.error('npm error notarget No matching version found for node@' + pinnedVersion);
        process.exit(1);
      }
      if (mode === 'fallback-host') {
        console.log('added 2 packages in 1s');
        console.log('PINNED_NODE_PROBE=' + JSON.stringify({ version: '26.13.1', execPath: '/usr/bin/node' }));
        process.exit(0);
      }
      if (mode === 'reject-allow-scripts' && (args.includes('--allow-scripts=node') || process.env.npm_config_allow_scripts)) {
        process.exit(1);
      }
      fs.mkdirSync(path.dirname(binPath), { recursive: true });
      fs.copyFileSync(fakeNodeTemplatePath, binPath);
      if (process.platform !== 'win32') fs.chmodSync(binPath, 0o755);
      fs.writeFileSync(
        path.join(npxEntryDir, 'package.json'),
        JSON.stringify({ dependencies: { node: pinnedVersion }, _npx: { packages: ['node@' + pinnedVersion] } }),
      );
      console.log('added 2 packages in 1s');
      console.log('PINNED_NODE_PROBE=' + JSON.stringify({ version: pinnedVersion, execPath: binPath }));
      process.exit(0);
    }
    process.exit(99);
  `);

  const env = {
    ...process.env,
    npm_execpath: npmCliPath,
    npm_config_cache: cacheDir,
  };
  delete env.NPM_CONFIG_CACHE;

  return { root, repoDir, cacheDir, npxEntryDir, expectedBinPath, callsPath, env };
}

async function readCalls(callsPath) {
  try {
    const raw = await readFile(callsPath, 'utf8');
    return raw.trim().split('\n').filter(Boolean).map(JSON.parse);
  } catch {
    return [];
  }
}

test('npm 12 heals an incomplete npm exec cache, passes --allow-scripts=node, and reuses the verified binary', async (t) => {
  const { repoDir, callsPath, env } = await createFixture(t, {
    npmVersion: '12.2.3',
    poisonCache: true,
  });

  const setupRun = spawnSync(
    process.execPath,
    [runnerPath, '--repo', repoDir, '--label', 'release-web-capture:setup', '--', 'node', '--check-arg'],
    { env, encoding: 'utf8' },
  );
  assert.equal(setupRun.status, 0, setupRun.stderr);
  assert.match(setupRun.stderr, /Removing incomplete npm exec cache entry for node@24\.99\.9/);
  assert.match(setupRun.stderr, /\[pinned-node:release-web-capture:setup\] Node v24\.99\.9/);
  assert.match(setupRun.stdout, /FAKE_NODE_RAN:--check-arg/);

  const afterSetupCalls = await readCalls(callsPath);
  const execCall = afterSetupCalls.find((entry) => entry.args[0] === 'exec');
  assert.ok(execCall, 'expected npm exec invocation on npm 12');
  assert.equal(execCall.npxEntryExisted, false, 'incomplete _npx cache entry must be removed before npm exec');
  assert.ok(execCall.args.includes('--allow-scripts=node'), 'npm 12 must allow node package lifecycle script');
  assert.equal(execCall.ignoreScripts, 'false');

  const suiteRun = spawnSync(
    process.execPath,
    [runnerPath, '--repo', repoDir, '--label', 'release-web-capture:suite', '--', 'node', '--suite-arg'],
    { env, encoding: 'utf8' },
  );
  assert.equal(suiteRun.status, 0, suiteRun.stderr);
  assert.match(suiteRun.stderr, /\[pinned-node:release-web-capture:suite\] Node v24\.99\.9/);
  assert.match(suiteRun.stdout, /FAKE_NODE_RAN:--suite-arg/);

  const afterSuiteCalls = await readCalls(callsPath);
  assert.equal(
    afterSuiteCalls.filter((entry) => entry.args[0] === 'exec').length,
    1,
    'verified cached Node binary should be reused without re-running npm exec',
  );
});

test('npm 11 path omits --allow-scripts and clears inherited allow-scripts config', async (t) => {
  const { repoDir, callsPath, env } = await createFixture(t, {
    npmVersion: '11.19.1',
    mode: 'reject-allow-scripts',
  });
  env.npm_config_allow_scripts = 'node';

  const result = spawnSync(
    process.execPath,
    [runnerPath, '--repo', repoDir, '--label', 'npm11-check', '--', 'node', '--hello'],
    { env, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /\[pinned-node:npm11-check\] Node v24\.99\.9/);
  assert.match(result.stdout, /FAKE_NODE_RAN:--hello/);

  const calls = await readCalls(callsPath);
  const execCall = calls.find((entry) => entry.args[0] === 'exec');
  assert.ok(execCall);
  assert.ok(!execCall.args.includes('--allow-scripts=node'));
  assert.equal(execCall.allowScriptsEnv, null);
});

test('fails clearly when npm exec silently falls back to a mismatched host Node version', async (t) => {
  const { repoDir, env } = await createFixture(t, {
    npmVersion: '12.2.3',
    mode: 'fallback-host',
  });

  const result = spawnSync(
    process.execPath,
    [runnerPath, '--repo', repoDir, '--', 'node', '-v'],
    { env, encoding: 'utf8' },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Pinned Node v24\.99\.9 \(from \.node-version\) is unavailable/);
  assert.match(result.stderr, /resolved Node v26\.13\.1/);
});

test('fails clearly when npm exec cannot provision the pinned Node runtime', async (t) => {
  const { repoDir, env } = await createFixture(t, {
    npmVersion: '12.2.3',
    mode: 'fail',
  });

  const result = spawnSync(
    process.execPath,
    [runnerPath, '--repo', repoDir, '--', 'node', '-v'],
    { env, encoding: 'utf8' },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Pinned Node v24\.99\.9 \(from \.node-version\) is unavailable/);
  assert.match(result.stderr, /ETARGET/);
});

test('uses host Node directly without calling npm when process.versions.node matches .node-version', async (t) => {
  const { repoDir, callsPath, env } = await createFixture(t, {
    pinnedVersion: process.versions.node,
    npmVersion: '12.2.3',
    mode: 'fail',
  });

  const result = spawnSync(
    process.execPath,
    [runnerPath, '--repo', repoDir, '--label', 'host-match', '--', 'node', '-p', 'process.version'],
    { env, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `v${process.versions.node}`);
  assert.match(result.stderr, new RegExp(`\\[pinned-node:host-match\\] Node v${process.versions.node.replace(/\./g, '\\.')}`));
  assert.deepEqual(await readCalls(callsPath), []);
});

test('helper parsers validate .node-version and npm major selection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'happier-pinned-node-parse-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.throws(() => readPinnedNodeVersion(dir), /Failed to read/);
  await writeFile(join(dir, '.node-version'), 'v24\n');
  assert.throws(() => readPinnedNodeVersion(dir), /must pin an exact Node version/);

  assert.equal(parseNpmMajorVersion('12.2.3'), 12);
  assert.equal(parseNpmMajorVersion('11.19.1'), 11);
  assert.ok(buildNpmExecArgs('24.22.1', 12).includes('--allow-scripts=node'));
  assert.ok(!buildNpmExecArgs('24.22.1', 11).includes('--allow-scripts=node'));
});
