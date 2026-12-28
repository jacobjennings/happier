#!/usr/bin/env node

// @ts-check

import { execFile as execFileCallback } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  commandExists,
  execOrThrow,
  normalizeChannel,
  parseArgs,
  readVersionFromPackageJson,
  resolveRepoRoot,
} from './lib/binary-release.mjs';
import { createUiWebReleaseArtifacts } from './lib/ui-web-bundle.mjs';
import {
  formatBrowserIrohAssetVerification,
  verifyBrowserIrohAssets,
} from '../../../apps/ui/tools/iroh/browserIrohAssetPackaging.mjs';

const execFile = promisify(execFileCallback);

/**
 * Propagate the stack source-runtime preload so admitted child Node scripts
 * under `apps/stack` resolve `@happier-dev/*` from source even on a clean
 * checkout without built package `dist/` outputs. Non-stack children (including
 * Expo/Metro) ignore this preload.
 *
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
function withStackSourceRuntimeBootstrapEnv(repoRoot, env) {
  const bootstrapPath = join(repoRoot, 'apps', 'stack', 'bin', 'localSourceRuntimeBootstrap.mjs');
  const option = `--import=${JSON.stringify(bootstrapPath)}`;
  const existing = String(env.NODE_OPTIONS ?? '').trim();
  if (existing.includes(option)) return { ...env };
  return {
    ...env,
    NODE_OPTIONS: [existing, option].filter(Boolean).join(' '),
  };
}

/**
 * Strip any ambient plugin-UI inventory path and establish release defaults
 * without overriding caller-supplied release environment variables.
 *
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
function buildReleaseWebExportBaseEnv(repoRoot, env) {
  const { HAPPIER_UI_PLUGIN_ARTIFACT_INVENTORY: _ambientInventory, ...cleanEnv } = env;
  return withStackSourceRuntimeBootstrapEnv(repoRoot, {
    ...cleanEnv,
    CI: cleanEnv.CI ?? '1',
    EXPO_UNSTABLE_WEB_MODAL: '1',
  });
}

/**
 * Export the release web bundle through the finite source owner.
 *
 * Runs inside one admitted finite producer so authored-source capture, private
 * plugin-UI inventory preparation, and Metro export share one dependency
 * custody boundary and one immutable captured source tree. Later source edits
 * belong to the next explicit export.
 *
 * @param {{
 *   repoRoot: string,
 *   distDir: string,
 *   env?: NodeJS.ProcessEnv,
 *   expoExecImpl?: (input: {
 *     command: string,
 *     args: string[],
 *     cwd: string,
 *     env: NodeJS.ProcessEnv,
 *     repoRoot: string,
 *   }) => Promise<void>,
 * }} input
 */
export async function exportCapturedReleaseWebUi({
  repoRoot,
  distDir,
  env = process.env,
  expoExecImpl,
}) {
  const [
    { withSourceWebUiInputs },
    { withBuildInputDependencies },
    { prepareExpoCommandEnv, resolveExpoBin, applyExpoExportMaxWorkersArgs },
    { wantsExpoClearCache },
    { applyExpoNodeHeapEnv },
    { getDefaultAutostartPaths },
    { runSourceBuildCommand },
    { SOURCE_WEB_EXPORT_ADMISSION_CLASS },
    { assertWebArtifactPayload },
  ] = await Promise.all([
    import('../../../apps/stack/scripts/build/build_source_web_ui.mjs'),
    import('../../../scripts/workspaces/buildInputConvergence.mjs'),
    import('../../../apps/stack/scripts/utils/expo/command.mjs'),
    import('../../../apps/stack/scripts/utils/expo/expo.mjs'),
    import('../../../apps/stack/scripts/utils/expo/expoNodeHeapEnv.mjs'),
    import('../../../apps/stack/scripts/utils/paths/paths.mjs'),
    import('../../../apps/stack/scripts/utils/proc/runSourceBuildCommand.mjs'),
    import('../../../apps/stack/scripts/utils/dev_targets/remote_commands.mjs'),
    import('../../../apps/stack/scripts/runtime/shared/web_payload.mjs'),
  ]);

  const uiDir = join(repoRoot, 'apps', 'ui');
  const baseEnv = buildReleaseWebExportBaseEnv(repoRoot, env);

  await withBuildInputDependencies({ sourceDir: repoRoot, env: baseEnv }, async (dependencyEnv) => {
    const embeddedFeaturePolicyScript = join(
      repoRoot,
      'packages',
      'protocol',
      'scripts',
      'generate-embedded-feature-policies.mjs',
    );
    if (existsSync(embeddedFeaturePolicyScript)) {
      await execFile(process.execPath, [embeddedFeaturePolicyScript], {
        cwd: repoRoot,
        env: dependencyEnv,
      });
    }

    const { env: isolatedEnv, paths } = await prepareExpoCommandEnv({
      baseDir: getDefaultAutostartPaths(dependencyEnv).baseDir,
      kind: 'ui-export-release-bundle',
      projectDir: uiDir,
      baseEnv: {
        ...dependencyEnv,
        CI: dependencyEnv.CI ?? '1',
        EXPO_UNSTABLE_WEB_MODAL: '1',
      },
    });
    await withSourceWebUiInputs(
      { repoDir: repoRoot, baseDir: paths.stateDir, env: dependencyEnv, stdoutStream: process.stderr },
      async ({ inventoryPath, uiProjectDir }) => {
        const exportEnv = applyExpoNodeHeapEnv({
          ...isolatedEnv,
          CI: isolatedEnv.CI ?? '1',
          EXPO_UNSTABLE_WEB_MODAL: '1',
          HAPPIER_UI_PLUGIN_ARTIFACT_INVENTORY: inventoryPath,
        });
        const command = await resolveExpoBin(uiDir);
        const args = applyExpoExportMaxWorkersArgs(
          [
            'export',
            '--platform',
            'web',
            '--output-dir',
            distDir,
            ...(wantsExpoClearCache({ env: exportEnv }) ? ['-c'] : []),
          ],
          exportEnv,
        );
        if (expoExecImpl) {
          await expoExecImpl({ command, args, cwd: uiProjectDir, env: exportEnv, repoRoot });
          return;
        }
        await runSourceBuildCommand({
          repoDir: repoRoot,
          command,
          args,
          cwd: uiProjectDir,
          env: exportEnv,
          admissionClass: SOURCE_WEB_EXPORT_ADMISSION_CLASS,
          captureStdout: false,
          captureStderr: true,
          stdoutStream: process.stderr,
        });
      },
    );
  });

  await assertWebArtifactPayload({ payloadDir: distDir, entrypoint: 'index.html' });
}

/**
 * Run the finite release web export inside one admitted producer process so
 * capture, plugin-UI preparation, and Metro share one admission envelope and
 * dependency custody without holding custody across admission waits.
 *
 * @param {{
 *   repoRoot: string,
 *   distDir: string,
 *   env?: NodeJS.ProcessEnv,
 * }} input
 */
async function exportReleaseWebUi({ repoRoot, distDir, env = process.env }) {
  const [{ runSourceBuildCommand }, { SOURCE_WEB_EXPORT_ADMISSION_CLASS }] = await Promise.all([
    import('../../../apps/stack/scripts/utils/proc/runSourceBuildCommand.mjs'),
    import('../../../apps/stack/scripts/utils/dev_targets/remote_commands.mjs'),
  ]);
  const workerEnv = buildReleaseWebExportBaseEnv(repoRoot, env);
  await runSourceBuildCommand({
    repoDir: repoRoot,
    scriptPath: fileURLToPath(import.meta.url),
    args: ['--export-worker', JSON.stringify({ repoRoot, distDir })],
    cwd: repoRoot,
    env: workerEnv,
    admissionClass: SOURCE_WEB_EXPORT_ADMISSION_CLASS,
    captureStdout: false,
    captureStderr: true,
    stdoutStream: process.stderr,
  });
}

async function main() {
  const exportWorkerIndex = process.argv.indexOf('--export-worker');
  if (exportWorkerIndex !== -1) {
    const payload = JSON.parse(String(process.argv[exportWorkerIndex + 1] ?? ''));
    console.log = (...values) => console.error(...values);
    await exportCapturedReleaseWebUi({
      repoRoot: resolve(String(payload.repoRoot ?? resolveRepoRoot())),
      distDir: resolve(String(payload.distDir ?? '')),
      env: process.env,
    });
    return;
  }

  const repoRoot = resolveRepoRoot();
  const { kv, flags } = parseArgs(process.argv.slice(2));

  if (!commandExists('tar')) {
    throw new Error('[release] tar is required to build the ui web bundle artifact');
  }

  const channel = normalizeChannel(kv.get('--channel'));
  const version = String(kv.get('--version') ?? '').trim()
    || readVersionFromPackageJson(join(repoRoot, 'apps', 'ui', 'package.json'));

  const outDir = String(kv.get('--out-dir') ?? '').trim() || join(repoRoot, 'dist', 'release-assets', 'ui-web');
  const requestedDistDir = String(kv.get('--dist-dir') ?? '').trim();
  const skipBuild = flags.has('--skip-build');
  const ownsTemporaryDist = !skipBuild && !requestedDistDir;
  let distDir = requestedDistDir
    ? resolve(repoRoot, requestedDistDir)
    : join(repoRoot, 'apps', 'ui', 'dist');

  if (ownsTemporaryDist) {
    const releaseWorkDir = join(repoRoot, 'dist', 'release-work');
    await mkdir(releaseWorkDir, { recursive: true });
    distDir = await mkdtemp(join(releaseWorkDir, 'ui-web-dist-'));
  }

  let result;
  try {
    if (!skipBuild) {
      await exportReleaseWebUi({
        repoRoot,
        distDir,
        env: { ...process.env, CI: process.env.CI ?? '1', EXPO_UNSTABLE_WEB_MODAL: '1' },
      });

      // Lane 06 A8: the browser Iroh SharedWorker and the generated wasm-bindgen
      // boundary are staged into THIS build's web output, after the export
      // produced it. They are never staged into a source tree the export copies:
      // Tauri/desktop and native exports read that same tree, keep the native Iroh
      // implementation, and must not inherit a browser wasm endpoint. The producer
      // verifies the bytes it wrote and fails the release if they do not match.
      await execOrThrow(
        process.execPath,
        ['apps/ui/tools/iroh/buildBrowserIrohAssets.mjs', '--output-dir', distDir],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            CI: process.env.CI ?? '1',
          },
        },
      );
    } else {
      // `--skip-build` consumes the caller's prebuilt web output as-is: no wasm
      // toolchain, no writes. It is still read and checked, because bytes the
      // build did not produce would be served exactly as readily as ones it did.
      const verification = verifyBrowserIrohAssets({ outputRoot: distDir });
      if (verification.status !== 'ok') {
        throw new Error(`[release] ${formatBrowserIrohAssetVerification(verification)}`);
      }
    }

    result = await createUiWebReleaseArtifacts({
      version,
      distDir,
      outDir,
    });
  } finally {
    if (ownsTemporaryDist) {
      await rm(distDir, { recursive: true, force: true });
    }
  }

  console.log(JSON.stringify({ ...result, channel }, null, 2));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
