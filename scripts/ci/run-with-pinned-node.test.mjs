import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('./run-with-pinned-node.mjs', import.meta.url));
const pin = '24.99.9';

async function fixture(t, mode, version = pin) {
  const cwd = await mkdtemp(join(tmpdir(), 'happier-pinned-node-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, '.node-version'), `${version}\n`);

  const npmCache = join(cwd, 'npm-cache');
  const oldEntry = join(npmCache, '_npx', 'f2fa98fc662f78e6');
  await mkdir(oldEntry, { recursive: true });
  const oldManifest = join(oldEntry, 'package.json');
  const manifest = JSON.stringify({ _npx: { packages: [`node@${pin}`] } });
  await writeFile(oldManifest, manifest);

  const runtimeRoot = join(npmCache, 'node-linux-x64');
  const installedNode = join(runtimeRoot, 'bin', 'node');
  await mkdir(join(runtimeRoot, 'bin'), { recursive: true });
  await writeFile(installedNode, '#!/bin/sh\nprintf "wrapped command: %s\\n" "$*"\n');
  await chmod(installedNode, 0o755);

  const npmCli = join(cwd, 'npm-cli.js');
  await writeFile(npmCli, `
    const args = process.argv.slice(2);
    if (args[0] !== 'exec' || !args.includes('--package=node-linux-x64@${pin}') ||
        !args.includes('--ignore-scripts') || args.includes('--allow-scripts=node')) {
      console.error('Unexpected npm invocation: ' + JSON.stringify(args));
      process.exit(2);
    }
    if (${JSON.stringify(mode)} === 'missing') {
      console.error('npm error code ETARGET');
      process.exit(1);
    }
    const version = ${JSON.stringify(mode)} === 'fallback' ? process.versions.node : ${JSON.stringify(pin)};
    console.log('PINNED_NODE_PROBE=' + JSON.stringify({ version, execPath: ${JSON.stringify(installedNode)} }));
  `);

  const env = {
    ...process.env,
    npm_execpath: npmCli,
    npm_config_cache: npmCache,
    npm_package_config_node_gyp_nodedir: '',
    TAR_OPTIONS: '--warning=no-unknown-keyword',
  };
  return {
    runtimeRoot,
    run(label, command = ['node', '--example-argument']) {
      return spawnSync(process.execPath, [launcher, '--label', label, '--', ...command], {
        cwd, env, encoding: 'utf8',
      });
    },
    async oldCacheIsPreserved() {
      assert.equal(await readFile(oldManifest, 'utf8'), manifest);
    },
  };
}

const linuxX64 = process.platform === 'linux' && process.arch === 'x64';

test('setup and suite use the pinned Node without deleting the incomplete npm exec cache', { skip: !linuxX64 }, async (t) => {
  const { run, runtimeRoot, oldCacheIsPreserved } = await fixture(t, 'installed');
  const inspectEnvironment = ['sh', '-ec', 'node --version; printf "%s\\n" "$npm_package_config_node_gyp_nodedir" "$TAR_OPTIONS"'];
  const setup = run('release-web-capture:setup', inspectEnvironment);
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(setup.stderr, /\[pinned-node:release-web-capture:setup\] Node v24\.99\.9/);
  assert.deepEqual(setup.stdout.trimEnd().split('\n'), [
    'wrapped command: --version',
    runtimeRoot,
    '--warning=no-unknown-keyword --no-same-owner',
  ]);

  const suite = run('release-web-capture:suite', inspectEnvironment);
  assert.equal(suite.status, 0, suite.stderr);
  assert.match(suite.stderr, /\[pinned-node:release-web-capture:suite\] Node v24\.99\.9/);
  assert.deepEqual(suite.stdout.trimEnd().split('\n'), [
    'wrapped command: --version',
    '',
    '--warning=no-unknown-keyword',
  ]);
  await oldCacheIsPreserved();
});

test('fails before the command when npm exec returns the wrong Node', { skip: !linuxX64 }, async (t) => {
  const { run } = await fixture(t, 'fallback');
  const result = run('suite');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Pinned Node v24\.99\.9 \(from \.node-version\) is unavailable.*resolved Node v/);
  assert.equal(result.stdout, '');
});

test('reports npm failure when the pinned runtime is unavailable', { skip: !linuxX64 }, async (t) => {
  const { run } = await fixture(t, 'missing');
  const result = run('suite');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Pinned Node v24\.99\.9 \(from \.node-version\) is unavailable/);
  assert.match(result.stderr, /ETARGET/);
  assert.equal(result.stdout, '');
});

test('uses the current Node directly when it matches the pin', async (t) => {
  const { run } = await fixture(t, 'missing', process.versions.node);
  const result = run('host-match', ['node', '-p', 'process.version']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), process.version);
  assert.ok(result.stderr.includes(`[pinned-node:host-match] Node ${process.version}`));
});
