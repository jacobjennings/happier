import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const releasePackagesScript = resolve(repoRoot, 'scripts', 'pipeline', 'npm', 'release-packages.mjs');
const launcherRelPath = 'apps/cli/node_modules/@happier-dev/cli-common/native/windows/bin/windows-x64/happier-service-launcher.exe';
const packedCliRelPath = 'dist/release-assets/cli/cli-1.2.3.tgz';
const publishMarkerRelPath = 'publish-invoked.txt';

const PACK_HELPER_STUB = [
  "import { mkdirSync, writeFileSync } from 'node:fs';",
  "import { resolve } from 'node:path';",
  "const args = process.argv.slice(2);",
  "const destIndex = args.indexOf('--dest-dir');",
  "const destDir = destIndex >= 0 ? resolve(args[destIndex + 1]) : process.cwd();",
  "mkdirSync(destDir, { recursive: true });",
  "const tarballPath = resolve(destDir, 'cli-packed.tgz');",
  "writeFileSync(tarballPath, 'cli', 'utf8');",
  "console.log(tarballPath);",
].join('\n') + '\n';

const PUBLISH_STUB = [
  "import { writeFileSync } from 'node:fs';",
  "import { resolve } from 'node:path';",
  `writeFileSync(resolve(process.cwd(), '${publishMarkerRelPath}'), 'published', 'utf8');`,
].join('\n') + '\n';

function writeText(root, relPath, value) {
  const filePath = resolve(root, relPath);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, value, 'utf8');
}

function createFixtureRepo() {
  const tempRepo = mkdtempSync(path.join(tmpdir(), 'happier-release-launcher-gate-'));
  const fakeBinDir = resolve(tempRepo, 'bin');
  writeText(tempRepo, 'package.json', `${JSON.stringify({ name: 'tmp-root', private: true }, null, 2)}\n`);
  writeText(tempRepo, 'apps/cli/package.json', `${JSON.stringify({ name: '@happier-dev/cli', version: '1.2.3' }, null, 2)}\n`);
  writeText(tempRepo, 'apps/cli/build.mjs', 'process.exit(0);\n');
  writeText(tempRepo, 'apps/cli/scripts/bundleWorkspaceDeps.mjs', 'process.exit(0);\n');
  writeText(tempRepo, 'apps/cli/scripts/packTarball.mjs', PACK_HELPER_STUB);
  writeText(tempRepo, 'scripts/pipeline/npm/publish-tarball.mjs', PUBLISH_STUB);
  writeText(tempRepo, 'bin/yarn', '#!/bin/sh\nexit 0\n');
  chmodSync(resolve(fakeBinDir, 'yarn'), 0o755);
  return { tempRepo, fakeBinDir };
}

function runReleasePackages({ tempRepo, fakeBinDir, mode, allowMissingLauncher }) {
  const args = [
    releasePackagesScript,
    '--repo-root',
    tempRepo,
    '--channel',
    'production',
    '--publish-cli',
    'true',
    '--publish-stack',
    'false',
    '--publish-server',
    'false',
    '--mode',
    mode,
    '--run-tests',
    'false',
  ];
  if (allowMissingLauncher) {
    args.push('--allow-missing-windows-service-launcher');
  }
  return spawnSync(process.execPath, args, {
    cwd: tempRepo,
    env: { ...process.env, PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}` },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
}

test('pack without the opt-out refuses a missing bundled Windows service launcher', () => {
  const { tempRepo, fakeBinDir } = createFixtureRepo();
  try {
    const result = runReleasePackages({ tempRepo, fakeBinDir, mode: 'pack', allowMissingLauncher: false });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Windows service launcher is missing from the bundled npm package/u);
    assert.equal(existsSync(resolve(tempRepo, packedCliRelPath)), false);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});

test('the pack opt-out builds a launcher-less CLI tarball without publishing it', () => {
  const { tempRepo, fakeBinDir } = createFixtureRepo();
  try {
    const result = runReleasePackages({ tempRepo, fakeBinDir, mode: 'pack', allowMissingLauncher: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(resolve(tempRepo, packedCliRelPath)), true);
    assert.equal(existsSync(resolve(tempRepo, publishMarkerRelPath)), false);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});

test('the pack opt-out is refused for pack+publish so published packages keep the launcher check', () => {
  const { tempRepo, fakeBinDir } = createFixtureRepo();
  try {
    const result = runReleasePackages({ tempRepo, fakeBinDir, mode: 'pack+publish', allowMissingLauncher: true });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--allow-missing-windows-service-launcher/u);
    assert.equal(existsSync(resolve(tempRepo, packedCliRelPath)), false);
    assert.equal(existsSync(resolve(tempRepo, publishMarkerRelPath)), false);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});

test('the pack opt-out only skips a missing launcher and still rejects a present invalid one', () => {
  const { tempRepo, fakeBinDir } = createFixtureRepo();
  try {
    writeText(tempRepo, launcherRelPath, 'not a windows launcher');
    const result = runReleasePackages({ tempRepo, fakeBinDir, mode: 'pack', allowMissingLauncher: true });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /is not the expected x64 GUI PE/u);
    assert.equal(existsSync(resolve(tempRepo, packedCliRelPath)), false);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});
