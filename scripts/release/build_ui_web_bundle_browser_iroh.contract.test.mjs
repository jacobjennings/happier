import '../../packages/cli-common/registerSourceRuntime.mjs';

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  BROWSER_IROH_STAGED_FILES,
  BROWSER_IROH_WORKER_ASSET,
  materializeBrowserIrohAssets,
} from '../../apps/ui/tools/iroh/browserIrohAssetPackaging.mjs';

const [
  { createTempFixture },
  { prepareFiniteSourceWebFixture },
  { buildNativeAdmissionFixtureEnv, installNativeAdmissionFixture },
] = await Promise.all([
  import('../../apps/stack/scripts/testkit/core/temp_fixture.mjs'),
  import('../../apps/stack/scripts/testkit/core/source_web_fixture.mjs'),
  import('../../apps/stack/scripts/testkit/core/native_admission_fixture.mjs'),
]);

const execFileAsync = promisify(execFile);
const sourceRepoRoot = resolve(import.meta.dirname, '..', '..');

const STRIPPED_AMBIENT_ENV_KEYS = [
  'CI',
  'NODE_OPTIONS',
  'HAPPIER_UI_PLUGIN_ARTIFACT_INVENTORY',
  'HAPPIER_STACK_EXPO_SHARED_TMPDIR_BASE_DIR',
  'HAPPIER_STACK_EXPO_SHARED_TMPDIR_KEY',
  'HAPPIER_STACK_EXPO_CLEAR_CACHE',
  'HAPPIER_STACK_EXPO_EXPORT_MAX_WORKERS',
  'HAPPIER_STACK_EXPO_MAX_OLD_SPACE_SIZE_MB',
  'HAPPIER_UI_EXPORT_SOURCE_MAPS',
  'HAPPIER_STACK_ENV_FILE',
  'HAPPIER_STACK_REPO_DIR',
  'HAPPIER_REQUIRE_FEATURE_POLICY',
  'HAPPIER_EMBEDDED_POLICY_ENV',
  'EXPO_PUBLIC_HAPPIER_SERVER_URL',
  'EXPO_PUBLIC_RELEASE_MARKER',
  'EXPO_UNSTABLE_WEB_MODAL',
  'MINISIGN_SECRET_KEY',
  'MINISIGN_PASSPHRASE',
];

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

async function writeInstallablePwaDist(distDir, marker) {
  await mkdir(join(distDir, 'icons'), { recursive: true });
  await writeFile(
    join(distDir, 'index.html'),
    [
      '<!doctype html><html><head>',
      '<link rel="manifest" href="/manifest.webmanifest">',
      '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">',
      '</head><body><script src="./app.js"></script></body></html>\n',
    ].join(''),
    'utf8',
  );
  await writeFile(
    join(distDir, 'manifest.webmanifest'),
    `${JSON.stringify({
      name: 'Happier',
      short_name: 'Happier',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      ],
    })}\n`,
    'utf8',
  );
  await Promise.all([
    writeFile(join(distDir, 'icons', 'icon-192.png'), '192'),
    writeFile(join(distDir, 'icons', 'icon-512.png'), '512'),
    writeFile(join(distDir, 'icons', 'apple-touch-icon.png'), 'apple'),
    writeFile(
      join(distDir, 'app.js'),
      `globalThis.__RELEASE_MARKER__ = ${JSON.stringify(marker)};\n`,
      'utf8',
    ),
  ]);
}

async function writeFixtureBrowserIrohInputs(inputsRoot) {
  const generatedDir = join(inputsRoot, 'generated');
  await mkdir(generatedDir, { recursive: true });
  const workerBundlePath = join(inputsRoot, 'happier-iroh-worker.js');
  const noticesPath = join(inputsRoot, 'THIRD-PARTY-NOTICES.txt');
  const sbomPath = join(inputsRoot, 'sbom.cdx.json');
  await Promise.all([
    writeFile(
      join(generatedDir, 'happier_iroh_wasm.js'),
      'export default function init() { return "fixture-wasm-glue"; }\n',
      'utf8',
    ),
    writeFile(
      join(generatedDir, 'happier_iroh_wasm_bg.wasm'),
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    ),
    writeFile(workerBundlePath, 'self.onconnect = () => {};\n', 'utf8'),
    writeFile(noticesPath, 'Fixture third-party notices\n', 'utf8'),
    writeFile(
      sbomPath,
      '{"bomFormat":"CycloneDX","specVersion":"1.5","components":[]}\n',
      'utf8',
    ),
  ]);
  return { generatedDir, workerBundlePath, noticesPath, sbomPath };
}

function readTarEntries(archivePath) {
  const raw = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
  return raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function extractTarTextEntry(archivePath, entries, expectedSuffix) {
  const match = entries.find((entry) => entry.replace(/^\.\//u, '') === expectedSuffix);
  assert.ok(match, `expected archive ${archivePath} to contain ${expectedSuffix}; entries=${entries.join(', ')}`);
  return execFileSync('tar', ['-xOzf', archivePath, match], { encoding: 'utf8' });
}

function assertTarballContainsBundle(archivePath, version, expectedMarker) {
  const bundleRootName = `happier-ui-web-v${version}-web-any`;
  const entries = readTarEntries(archivePath);
  const normalized = new Set(entries.map((entry) => entry.replace(/^\.\//u, '')));
  assert.ok(normalized.has(`${bundleRootName}/index.html`), 'expected archive to include index.html');
  assert.ok(normalized.has(`${bundleRootName}/app.js`), 'expected archive to include app.js');
  for (const stagedFile of BROWSER_IROH_STAGED_FILES) {
    assert.ok(
      normalized.has(`${bundleRootName}/vendor/iroh/${stagedFile}`),
      `expected archive to include vendor/iroh/${stagedFile}`,
    );
  }
  const appJs = extractTarTextEntry(archivePath, entries, `${bundleRootName}/app.js`);
  assert.ok(
    appJs.includes(expectedMarker),
    `expected archived app.js to contain ${JSON.stringify(expectedMarker)}, got: ${appJs}`,
  );
}

async function createReleaseWebBundleFixture(t) {
  const fixture = await createTempFixture(t, { prefix: 'happier-release-web-bundle-' });
  const root = realpathSync(fixture.root);
  const repoDir = join(root, 'repo');
  const stackStorageDir = join(root, 'stack-storage');
  const stackHomeDir = join(root, 'stack-home');
  const observationsPath = join(root, 'observations.jsonl');
  const irohInputsRoot = join(root, 'iroh-inputs');

  const { uiSource } = await prepareFiniteSourceWebFixture({ sourceRepo: sourceRepoRoot, repoDir });
  // The capture inventories authored module inputs. The release entry point
  // also launches Stack bin files, which are outside that inventory.
  await cp(join(sourceRepoRoot, 'apps/stack/bin'), join(repoDir, 'apps/stack/bin'), { recursive: true });

  // Give the fixture UI package a release version while preserving the minimal dependency manifest.
  const uiPackageJsonPath = join(repoDir, 'apps', 'ui', 'package.json');
  const uiPackage = JSON.parse(await readFile(uiPackageJsonPath, 'utf8'));
  await writeFile(
    uiPackageJsonPath,
    `${JSON.stringify({
      ...uiPackage,
      version: '0.3.0-fixture',
      dependencies: { ...uiPackage.dependencies, '@happier-dev/protocol': '0.0.0' },
    }, null, 2)}\n`,
    'utf8',
  );

  const featurePolicySourceDir = join(sourceRepoRoot, '.github', 'feature-policy');
  if (existsSync(featurePolicySourceDir)) {
    await cp(featurePolicySourceDir, join(repoDir, '.github', 'feature-policy'), { recursive: true });
  }

  const irohInputs = await writeFixtureBrowserIrohInputs(irohInputsRoot);
  const expoPayload = join(root, 'expo-payload');
  await writeInstallablePwaDist(expoPayload, '');

  // External Expo CLI boundary: observes the real cwd, args, inventory, and env passed to Metro,
  // then materializes a valid installable PWA export into --output-dir.
  const externalExpoScript = join(root, 'external-expo.mjs');
  await writeFile(
    externalExpoScript,
    `import { appendFileSync, cpSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--output-dir');
const rawOutputDir = outIdx >= 0 ? argv[outIdx + 1] : null;
const outputDir = rawOutputDir ? resolve(rawOutputDir) : null;
const cwd = realpathSync(process.cwd());
const rawInventoryPath = process.env.HAPPIER_UI_PLUGIN_ARTIFACT_INVENTORY ?? null;
const inventoryPath = rawInventoryPath && existsSync(rawInventoryPath) ? realpathSync(rawInventoryPath) : null;

let compiledPluginIds = null;
let compiledPluginSurface = null;
if (inventoryPath) {
  const inventorySource = readFileSync(inventoryPath, 'utf8');
  const artifacts = runInNewContext(
    inventorySource.replaceAll('export const ', 'const ') + '\\nBUNDLED_PLUGIN_UI_APP_ARTIFACTS',
    { require: (specifier) => specifier },
  );
  compiledPluginIds = Array.isArray(artifacts) ? artifacts.map((entry) => entry?.pluginId ?? null) : null;
  const assetPath = artifacts?.[0]?.files?.[0]?.asset;
  if (typeof assetPath === 'string' && existsSync(assetPath)) {
    const mod = { exports: {} };
    runInNewContext(readFileSync(assetPath, 'utf8'), { module: mod, exports: mod.exports });
    compiledPluginSurface = typeof mod.exports.renderSurface === 'function' ? mod.exports.renderSurface() : null;
  }
}

const layoutPath = join(cwd, 'sources', 'app', '_layout.tsx');
const capturedLayout = existsSync(layoutPath) ? readFileSync(layoutPath, 'utf8') : null;
const policyPath = join(cwd, '../../packages/protocol/src/features/embeddedFeaturePolicies.generated.ts');
const embeddedPolicySource = existsSync(policyPath) ? readFileSync(policyPath, 'utf8') : null;
const irohPresentBeforeExport = outputDir ? existsSync(join(outputDir, 'vendor', 'iroh')) : null;

appendFileSync(
  ${JSON.stringify(observationsPath)},
  JSON.stringify({
    step: 'expo-export',
    cwd,
    argv,
    outputDir,
    rawInventoryPath,
    inventoryPath,
    compiledPluginIds,
    compiledPluginSurface,
    capturedLayout,
    embeddedPolicySource,
    irohPresentBeforeExport,
    env: {
      CI: process.env.CI ?? null,
      EXPO_UNSTABLE_WEB_MODAL: process.env.EXPO_UNSTABLE_WEB_MODAL ?? null,
      APP_ENV: process.env.APP_ENV ?? null,
      EXPO_UPDATES_CHANNEL: process.env.EXPO_UPDATES_CHANNEL ?? null,
      EXPO_APP_SCHEME: process.env.EXPO_APP_SCHEME ?? null,
      EXPO_PUBLIC_SENTRY_RELEASE: process.env.EXPO_PUBLIC_SENTRY_RELEASE ?? null,
      EXPO_PUBLIC_RELEASE_MARKER: process.env.EXPO_PUBLIC_RELEASE_MARKER ?? null,
      EXPO_PUBLIC_HAPPIER_SERVER_URL: process.env.EXPO_PUBLIC_HAPPIER_SERVER_URL ?? null,
      HAPPIER_EMBEDDED_POLICY_ENV: process.env.HAPPIER_EMBEDDED_POLICY_ENV ?? null,
      __UNSAFE_EXPO_HOME_DIRECTORY: process.env.__UNSAFE_EXPO_HOME_DIRECTORY ?? null,
      TMPDIR: process.env.TMPDIR ?? null,
      NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
    },
  }) + '\\n',
);

if (!outputDir) {
  throw new Error('external Expo boundary expected --output-dir');
}
cpSync(${JSON.stringify(expoPayload)}, outputDir, { recursive: true });
writeFileSync(
  join(outputDir, 'app.js'),
  'globalThis.__RELEASE_MARKER__ = ' + JSON.stringify(process.env.EXPO_PUBLIC_RELEASE_MARKER ?? 'default-release-marker') + ';\\n',
  'utf8',
);
`,
    'utf8',
  );

  const workspaceToolBinDir = join(repoDir, '.project', 'tmp', 'workspace-tool-bins');
  await mkdir(workspaceToolBinDir, { recursive: true });
  const expoUnixShim = join(workspaceToolBinDir, 'expo');
  await writeFile(
    expoUnixShim,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(externalExpoScript)} "$@"\n`,
    'utf8',
  );
  await chmod(expoUnixShim, 0o755);
  if (process.platform === 'win32') {
    await writeFile(
      join(workspaceToolBinDir, 'expo.cmd'),
      `@echo off\r\n"${process.execPath}" "${externalExpoScript}" %*\r\n`,
      'utf8',
    );
  }

  // External browser-Iroh producer boundary: records packaging order/target and stages the
  // fixture bytes through the real browserIrohAssetPackaging owner.
  const irohProducerPath = join(repoDir, 'apps', 'ui', 'tools', 'iroh', 'buildBrowserIrohAssets.mjs');
  await writeFile(
    irohProducerPath,
    `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { materializeBrowserIrohAssets } from './browserIrohAssetPackaging.mjs';

const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--output-dir');
const rawOutputDir = outIdx >= 0 ? argv[outIdx + 1] : '';
const outputDir = resolve(rawOutputDir);
const indexHtmlExists = existsSync(join(outputDir, 'index.html'));
const appJsPath = join(outputDir, 'app.js');
const appJs = existsSync(appJsPath) ? readFileSync(appJsPath, 'utf8') : null;

appendFileSync(
  ${JSON.stringify(observationsPath)},
  JSON.stringify({
    step: 'iroh-packaging',
    outputDir,
    indexHtmlExists,
    appJs,
    envCi: process.env.CI ?? null,
  }) + '\\n',
);

materializeBrowserIrohAssets({
  outputRoot: outputDir,
  generatedDir: ${JSON.stringify(irohInputs.generatedDir)},
  workerBundlePath: ${JSON.stringify(irohInputs.workerBundlePath)},
  noticesPath: ${JSON.stringify(irohInputs.noticesPath)},
  sbomPath: ${JSON.stringify(irohInputs.sbomPath)},
});
`,
    'utf8',
  );

  // Isolate Linux native host admission so this test never contacts the runner host's
  // admission broker or depends on host memory headroom.
  if (process.platform === 'linux') {
    const native = await installNativeAdmissionFixture({ root });
    const availableMemoryKiB = 64 * 1024 * 1024;
    await native.setMemoryObservation({ availableMemoryKiB, totalMemoryKiB: availableMemoryKiB });

    const fixtureLauncherPath = join(repoDir, 'apps', 'stack', 'bin', 'hstack-exec');
    await writeFile(
      fixtureLauncherPath,
      `#!/bin/sh\nexec /bin/sh ${shellQuote(native.launcher)} "$@"\n`,
      'utf8',
    );
    await chmod(fixtureLauncherPath, 0o755);
  }

  const cleanEnv = { ...process.env };
  for (const key of STRIPPED_AMBIENT_ENV_KEYS) {
    delete cleanEnv[key];
  }
  const baseEnv = buildNativeAdmissionFixtureEnv(cleanEnv);
  baseEnv.HAPPIER_STACK_STORAGE_DIR = stackStorageDir;
  baseEnv.HAPPIER_STACK_STACK = 'release-contract';
  baseEnv.HAPPIER_STACK_HOME_DIR = stackHomeDir;
  baseEnv.LC_ALL = 'C';
  baseEnv.LANG = 'C';
  if (process.platform === 'linux') baseEnv.HAPPIER_DEV_TARGET_EXECUTION = '1';

  const entryScript = join(repoDir, 'scripts', 'pipeline', 'release', 'build-ui-web-bundle.mjs');
  const expectedStateRoot = join(stackStorageDir, 'release-contract', 'ui-export-release-bundle');

  return {
    root,
    repoDir,
    expectedStateRoot,
    irohInputs,
    uiSource,
    async clearObservations() {
      await rm(observationsPath, { force: true });
    },
    async readObservations() {
      if (!existsSync(observationsPath)) return [];
      const raw = await readFile(observationsPath, 'utf8');
      return raw
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    async run(args, envOverrides = {}) {
      const env = { ...baseEnv, ...envOverrides };
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete env[key];
      }
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [entryScript, ...args], {
          cwd: repoDir,
          env,
          signal: t.signal,
        });
        return { status: 0, stdout, stderr };
      } catch (error) {
        return {
          status: typeof error?.code === 'number' ? error.code : 1,
          stdout: String(error?.stdout ?? ''),
          stderr: String(error?.stderr ?? (error instanceof Error ? error.message : String(error))),
        };
      }
    },
  };
}

test('release ui web bundle end-to-end packaging contract', async (t) => {
  const fixture = await createReleaseWebBundleFixture(t);

  await t.test(
    'fresh build with explicit relative --dist-dir isolates captured Metro cwd and inventory, preserves release env, and packages browser Iroh assets after export',
    async () => {
      await fixture.clearObservations();

      const ambientInventoryPath = join(fixture.root, 'ambient-inventory.js');
      await writeFile(
        ambientInventoryPath,
        'export const BUNDLED_PLUGIN_UI_APP_ARTIFACTS = [{ pluginId: "happier.ambient-leak", files: [] }];\n',
        'utf8',
      );

      const livePolicyPath = join(fixture.repoDir, 'packages/protocol/src/features/embeddedFeaturePolicies.generated.ts');
      const livePolicySentinel = 'export const DEFAULT_EMBEDDED_FEATURE_POLICY_ENV = "live-sentinel" as const;\n';
      await writeFile(livePolicyPath, livePolicySentinel, 'utf8');

      const outDir = join(fixture.root, 'out-explicit-dist');
      const runResult = await fixture.run(
        ['--channel', 'production', '--dist-dir', 'dist/custom-release-out', '--out-dir', outDir],
        {
          HAPPIER_UI_PLUGIN_ARTIFACT_INVENTORY: ambientInventoryPath,
          APP_ENV: 'production',
          EXPO_UPDATES_CHANNEL: 'production',
          EXPO_APP_SCHEME: 'happier',
          EXPO_PUBLIC_SENTRY_RELEASE: 'happier-web@0.3.0-fixture',
          EXPO_PUBLIC_RELEASE_MARKER: 'release-production-marker',
          EXPO_PUBLIC_HAPPIER_SERVER_URL: 'https://app.happier.dev',
          HAPPIER_STACK_EXPO_CLEAR_CACHE: '1',
          HAPPIER_STACK_EXPO_EXPORT_MAX_WORKERS: '2',
          HAPPIER_UI_EXPORT_SOURCE_MAPS: '1',
        },
      );

      assert.equal(
        runResult.status,
        0,
        `expected release build to succeed; stderr:\n${runResult.stderr}\nstdout:\n${runResult.stdout}`,
      );

      const result = JSON.parse(runResult.stdout);
      assert.equal(result.channel, 'stable');
      assert.equal(result.version, '0.3.0-fixture');
      assert.equal(result.artifacts.length, 1);

      const observations = await fixture.readObservations();
      assert.deepEqual(
        observations.map((entry) => entry.step),
        ['expo-export', 'iroh-packaging'],
        'finite web export must complete before browser Iroh assets are staged into the output root',
      );

      const [expoObs, irohObs] = observations;
      const liveUiDir = realpathSync(join(fixture.repoDir, 'apps', 'ui'));
      const expectedDistDir = resolve(fixture.repoDir, 'dist', 'custom-release-out');

      // Reject live checkout cwd and verify captured workspace isolation + cleanup.
      assert.notEqual(
        expoObs.cwd,
        liveUiDir,
        'Metro must run in the captured UI project root, never the live checkout apps/ui directory',
      );
      assert.ok(
        expoObs.cwd.startsWith(fixture.expectedStateRoot),
        `expected Metro cwd under ${fixture.expectedStateRoot}, got ${expoObs.cwd}`,
      );
      assert.ok(
        expoObs.cwd.endsWith(join('source-web', 'workspace', 'apps', 'ui')),
        `expected Metro cwd at captured source-web workspace, got ${expoObs.cwd}`,
      );
      assert.equal(expoObs.capturedLayout, fixture.uiSource);
      assert.equal(existsSync(expoObs.cwd), false, 'captured source workspace must be removed after Metro finishes');
      assert.equal(
        existsSync(join(liveUiDir, 'sources', 'app', '_layout.tsx')),
        true,
        'live checkout source must remain untouched',
      );

      // Reject ambient plugin-UI inventory and verify compiled captured plugin artifact handoff.
      assert.notEqual(
        expoObs.rawInventoryPath,
        ambientInventoryPath,
        'Metro must not receive the caller ambient HAPPIER_UI_PLUGIN_ARTIFACT_INVENTORY',
      );
      assert.notEqual(
        expoObs.inventoryPath,
        realpathSync(ambientInventoryPath),
        'Metro must not resolve the ambient plugin-UI inventory',
      );
      assert.ok(
        expoObs.inventoryPath?.startsWith(fixture.expectedStateRoot),
        `expected captured inventory under ${fixture.expectedStateRoot}, got ${expoObs.inventoryPath}`,
      );
      assert.ok(
        expoObs.inventoryPath?.endsWith(join('source-web', 'inputs', 'inventory.js')),
        `expected captured inventory.js path, got ${expoObs.inventoryPath}`,
      );
      assert.deepEqual(expoObs.compiledPluginIds, ['happier.admission-fixture']);
      assert.equal(expoObs.compiledPluginSurface, 'captured-plugin-input');

      // Verify release env is preserved (not overwritten by Stack web export defaults).
      assert.equal(expoObs.env.CI, '1');
      assert.equal(expoObs.env.EXPO_UNSTABLE_WEB_MODAL, '1');
      assert.equal(expoObs.env.APP_ENV, 'production');
      assert.equal(expoObs.env.EXPO_UPDATES_CHANNEL, 'production');
      assert.equal(expoObs.env.EXPO_APP_SCHEME, 'happier');
      assert.equal(expoObs.env.EXPO_PUBLIC_SENTRY_RELEASE, 'happier-web@0.3.0-fixture');
      assert.equal(expoObs.env.EXPO_PUBLIC_RELEASE_MARKER, 'release-production-marker');
      assert.equal(expoObs.env.EXPO_PUBLIC_HAPPIER_SERVER_URL, 'https://app.happier.dev');
      assert.equal(expoObs.env.HAPPIER_EMBEDDED_POLICY_ENV, 'production');
      assert.match(expoObs.embeddedPolicySource ?? '', /DEFAULT_EMBEDDED_FEATURE_POLICY_ENV\s*=\s*"production"/u);
      assert.equal(await readFile(livePolicyPath, 'utf8'), livePolicySentinel);
      assert.ok(
        expoObs.env.__UNSAFE_EXPO_HOME_DIRECTORY?.startsWith(fixture.expectedStateRoot),
        `expected isolated Expo home under ${fixture.expectedStateRoot}, got ${expoObs.env.__UNSAFE_EXPO_HOME_DIRECTORY}`,
      );
      assert.ok(
        expoObs.env.TMPDIR?.startsWith(fixture.expectedStateRoot),
        `expected isolated TMPDIR under ${fixture.expectedStateRoot}, got ${expoObs.env.TMPDIR}`,
      );
      assert.match(String(expoObs.env.NODE_OPTIONS ?? ''), /--max-old-space-size=\d+/u);

      // Verify exact output root and Expo CLI arguments.
      assert.equal(expoObs.outputDir, expectedDistDir);
      assert.deepEqual(expoObs.argv.slice(0, 5), ['export', '--platform', 'web', '--output-dir', expectedDistDir]);
      assert.ok(expoObs.argv.includes('-c'), 'release export should honor HAPPIER_STACK_EXPO_CLEAR_CACHE');
      assert.ok(
        !expoObs.argv.includes('--source-maps'),
        'release export must not enable source maps from ambient HAPPIER_UI_EXPORT_SOURCE_MAPS',
      );
      const maxWorkersIdx = expoObs.argv.indexOf('--max-workers');
      assert.ok(
        maxWorkersIdx !== -1 && expoObs.argv[maxWorkersIdx + 1] === '2',
        `expected --max-workers 2 in Expo args, got ${JSON.stringify(expoObs.argv)}`,
      );

      // Verify packaging order and shared source-tree hygiene.
      assert.equal(expoObs.irohPresentBeforeExport, false);
      assert.equal(irohObs.outputDir, expectedDistDir);
      assert.equal(irohObs.indexHtmlExists, true);
      assert.ok(String(irohObs.appJs ?? '').includes('release-production-marker'));
      assert.equal(irohObs.envCi, '1');
      assert.equal(
        existsSync(join(fixture.repoDir, 'apps', 'ui', 'public', 'vendor', 'iroh')),
        false,
        'browser Iroh assets must never be staged into apps/ui/public',
      );

      // Verify the packaged tarball consumes the intended dist and staged browser Iroh assets.
      assertTarballContainsBundle(result.artifacts[0].path, '0.3.0-fixture', 'release-production-marker');
    },
  );

  await t.test(
    'fresh build without --dist-dir owns and cleans up a temporary output root and preserves explicit CI',
    async () => {
      await fixture.clearObservations();

      const outDir = join(fixture.root, 'out-temp-dist');
      const runResult = await fixture.run(['--channel', 'stable', '--out-dir', outDir], {
        CI: 'true',
        EXPO_PUBLIC_RELEASE_MARKER: 'temp-dist-marker',
      });

      assert.equal(
        runResult.status,
        0,
        `expected temporary-dist release build to succeed; stderr:\n${runResult.stderr}\nstdout:\n${runResult.stdout}`,
      );

      const result = JSON.parse(runResult.stdout);
      const observations = await fixture.readObservations();
      assert.deepEqual(
        observations.map((entry) => entry.step),
        ['expo-export', 'iroh-packaging'],
      );

      const [expoObs, irohObs] = observations;
      const expectedTempPrefix = join(fixture.repoDir, 'dist', 'release-work', 'ui-web-dist-');
      assert.equal(expoObs.outputDir, irohObs.outputDir);
      assert.ok(
        expoObs.outputDir?.startsWith(expectedTempPrefix),
        `expected owned temporary output root under ${expectedTempPrefix}, got ${expoObs.outputDir}`,
      );
      assert.notEqual(expoObs.outputDir, join(fixture.repoDir, 'apps', 'ui', 'dist'));
      assert.equal(expoObs.env.CI, 'true');
      assert.equal(irohObs.envCi, 'true');
      assert.ok(!expoObs.argv.includes('-c'), 'clear-cache flag must not be passed when unset');
      assert.equal(
        existsSync(expoObs.outputDir),
        false,
        'release owner must remove its temporary output directory after materializing the archive',
      );

      assertTarballContainsBundle(result.artifacts[0].path, '0.3.0-fixture', 'temp-dist-marker');
    },
  );

  await t.test(
    '--skip-build packages a verified prebuilt dist without invoking Expo or browser Iroh production and fails closed on missing or stale assets',
    async () => {
      const prebuiltDistDir = join(fixture.root, 'prebuilt-dist');
      await writeInstallablePwaDist(prebuiltDistDir, 'prebuilt-skip-build-marker');
      materializeBrowserIrohAssets({
        outputRoot: prebuiltDistDir,
        ...fixture.irohInputs,
      });

      await fixture.clearObservations();
      const outDir = join(fixture.root, 'out-skip-build');
      const okRun = await fixture.run([
        '--channel',
        'preview',
        '--skip-build',
        '--dist-dir',
        prebuiltDistDir,
        '--out-dir',
        outDir,
      ]);

      assert.equal(
        okRun.status,
        0,
        `expected --skip-build on verified dist to succeed; stderr:\n${okRun.stderr}\nstdout:\n${okRun.stdout}`,
      );
      assert.deepEqual(
        await fixture.readObservations(),
        [],
        '--skip-build must not invoke Expo export or browser Iroh production',
      );

      const okResult = JSON.parse(okRun.stdout);
      assertTarballContainsBundle(okResult.artifacts[0].path, '0.3.0-fixture', 'prebuilt-skip-build-marker');

      // Missing vendor/iroh directory must fail closed.
      const missingIrohDir = join(fixture.root, 'prebuilt-missing-iroh');
      await cp(prebuiltDistDir, missingIrohDir, { recursive: true });
      await rm(join(missingIrohDir, 'vendor', 'iroh'), { recursive: true, force: true });
      const missingRun = await fixture.run([
        '--channel',
        'preview',
        '--skip-build',
        '--dist-dir',
        missingIrohDir,
        '--out-dir',
        join(fixture.root, 'out-skip-missing'),
      ]);
      assert.notEqual(missingRun.status, 0, '--skip-build must fail when vendor/iroh is missing');
      assert.match(missingRun.stderr, /browser Iroh assets are not packaged/i);
      assert.deepEqual(await fixture.readObservations(), []);

      // Incomplete vendor/iroh directory (missing worker asset) must fail closed.
      const staleMissingWorkerDir = join(fixture.root, 'prebuilt-stale-missing-worker');
      await cp(prebuiltDistDir, staleMissingWorkerDir, { recursive: true });
      await rm(join(staleMissingWorkerDir, 'vendor', 'iroh', BROWSER_IROH_WORKER_ASSET), { force: true });
      const staleMissingRun = await fixture.run([
        '--channel',
        'preview',
        '--skip-build',
        '--dist-dir',
        staleMissingWorkerDir,
        '--out-dir',
        join(fixture.root, 'out-skip-stale-missing'),
      ]);
      assert.notEqual(staleMissingRun.status, 0, '--skip-build must fail when a required browser Iroh asset is missing');
      assert.match(staleMissingRun.stderr, /happier-iroh-worker\.js is not present/i);
      assert.deepEqual(await fixture.readObservations(), []);

      // Stale vendor/iroh directory (unexpected extra file) must fail closed.
      const staleExtraFileDir = join(fixture.root, 'prebuilt-stale-extra-file');
      await cp(prebuiltDistDir, staleExtraFileDir, { recursive: true });
      await writeFile(join(staleExtraFileDir, 'vendor', 'iroh', 'unexpected.txt'), 'stale\n', 'utf8');
      const staleExtraRun = await fixture.run([
        '--channel',
        'preview',
        '--skip-build',
        '--dist-dir',
        staleExtraFileDir,
        '--out-dir',
        join(fixture.root, 'out-skip-stale-extra'),
      ]);
      assert.notEqual(staleExtraRun.status, 0, '--skip-build must fail when vendor/iroh contains unexpected files');
      assert.match(staleExtraRun.stderr, /unexpected\.txt is present but was not produced by the build/i);
      assert.deepEqual(await fixture.readObservations(), []);
    },
  );
});
