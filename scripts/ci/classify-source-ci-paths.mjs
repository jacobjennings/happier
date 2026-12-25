#!/usr/bin/env node
// @ts-check

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

import { collectInternalWorkspaceDependencyNames } from '../../apps/stack/scripts/utils/proc/workspace_dependencies.mjs';
import { buildReleaseNotesBundle } from '../pipeline/release/release-notes/project-release-notes.mjs';
import { DEFAULT_RELEASE_CI_LANES, verifyCanonicalCiEvidence } from '../pipeline/release/verify-existing-ci.mjs';

const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const NULL_SHA = '0000000000000000000000000000000000000000';
const MAX_UNMATCHED_OUTPUT_PATHS = 50;

/** @type {Readonly<Record<string, readonly string[]>>} */
export const SOURCE_CI_PATH_FILTERS = Object.freeze({
  changed: Object.freeze(['**']),
  documentation: Object.freeze([
    '**/*.md',
    '**/*.mdx',
  ]),
  all: Object.freeze([
    'package.json',
    'yarn.lock',
    '.yarnrc*',
    '.node-version',
    'tsconfig*.json',
    '.github/actions/enable-corepack-yarn/**',
    'scripts/ci/corepack-prepare-yarn-with-retry.sh',
    '.github/actions/install-yarn-dependencies/**',
    'scripts/workspaces/**',
  ]),
  ui: Object.freeze([
    'apps/ui/**',
    'apps/bootstrap/**',
    'package.json',
    'yarn.lock',
    'tsconfig*.json',
    'vitest.config.ts',
    'scripts/ci/install_sapling_ubuntu22.sh',
    'scripts/testing/featureTestGating*',
    'scripts/generateBuiltInPrompts.mjs',
    'scripts/generateBuiltInPrompts.test.mjs',
    'skills/happier-diagnose/**',
  ]),
  server: Object.freeze([
    'apps/server/**',
    'package.json',
    'yarn.lock',
    'tsconfig*.json',
    'scripts/testing/featureTestGating*',
  ]),
  cli: Object.freeze([
    'apps/cli/**',
    'scripts/install/**',
    'package.json',
    'yarn.lock',
    'tsconfig*.json',
    'scripts/ci/install_sapling_ubuntu22.sh',
    'scripts/testing/featureTestGating*',
    'scripts/ensureCliCommonDistModule.mjs',
    'scripts/ensureCliCommonDistModule.test.mjs',
  ]),
  stack: Object.freeze([
    'apps/stack/**',
    'scripts/install/**',
    'package.json',
    'yarn.lock',
    'tsconfig*.json',
  ]),
  ui_e2e: Object.freeze([
    'apps/ui/**',
    'apps/bootstrap/**',
    'apps/server/**',
    'apps/cli/**',
    'packages/cli-common/**',
    'packages/tests/**',
    'packages/protocol/**',
    'package.json',
    'yarn.lock',
  ]),
  network_transfer: Object.freeze([
    'apps/ui/sources/sync/**',
    'apps/ui/sources/agents/**',
    'apps/server/**',
    'apps/cli/src/api/**',
    'apps/cli/src/session/transport/**',
    'apps/cli/src/utils/proxy/socketIoProxy.ts',
    'packages/protocol/**',
    'packages/tests/**',
    '.github/workflows/tests.yml',
  ]),
  server_db_contract: Object.freeze([
    'apps/server/prisma/**',
    'apps/server/sources/migrations/**',
    'apps/server/sources/storage/**',
    '**/schema.prisma',
    'scripts/testing/featureTestGating*',
  ]),
  release_contracts: Object.freeze([
    '.github/**',
    'scripts/release/**',
    'scripts/pipeline/**',
    'packages/tests/src/testkit/process/**',
  ]),
  installers_smoke: Object.freeze([
    'packages/cli-common/src/service/**',
    'packages/cli-common/native/windows/**',
    'scripts/pipeline/release/build-windows-service-launcher.mjs',
    'apps/cli/src/daemon/service/**',
    '.github/actions/bootstrap-minisign/**',
    'apps/ui/src-tauri/**',
    'scripts/install/**',
    'scripts/release/installers/**',
    'scripts/release/installers_windows_payload_promotion.contract.test.mjs',
    'scripts/pipeline/release/lib/minisign*',
    'scripts/pipeline/tauri/**',
  ]),
  binary_smoke: Object.freeze([
    'apps/cli/**',
    'apps/server/**',
    'packages/cli-common/**',
    'packages/protocol/**',
    'scripts/pipeline/release/**',
  ]),
  cli_daemon_e2e: Object.freeze([
    'apps/cli/src/cli/commands/service/**',
    'apps/cli/src/daemon/**',
    'packages/cli-common/src/process/**',
    'packages/cli-common/src/service/**',
    'scripts/install/**',
  ]),
  e2e_core: Object.freeze([
    'apps/cli/**',
    'apps/server/**',
    'packages/protocol/**',
    'packages/tests/**',
    'package.json',
    'yarn.lock',
    'scripts/ci/install_sapling_ubuntu22.sh',
    'scripts/testing/featureTestGating*',
  ]),
  typecheck: Object.freeze([
    'apps/**',
    'packages/**',
    'scripts/**/*.ts',
    'scripts/**/*.tsx',
  ]),
});

// Narrow outputs of bump-version.mjs and npm/set-preview-versions.mjs, not a
// package.json exemption. Dependency, script, native and runtime fields stay source.
const MATERIALIZED_VERSION_FILES = new Set([
  'apps/ui/package.json', 'apps/cli/package.json', 'apps/server/package.json',
  'apps/website/package.json', 'apps/stack/package.json', 'packages/relay-server/package.json',
  'apps/ui/src-tauri/tauri.conf.json',
]);

/** @param {string} rawPath */
function normalizeRepoPath(rawPath) {
  return rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
}

/** @param {string} value */
function isCommitSha(value) {
  return /^[0-9a-f]{40}$/u.test(value);
}

/**
 * Compile a repository-relative glob pattern with dot-matching semantics
 * (`**`, `**\/`, `/**`, `*`, `?`) without external dependencies.
 *
 * @param {string} pattern
 */
export function compileSourceCiGlob(pattern) {
  const normalized = normalizeRepoPath(pattern);
  if (normalized === '**') return /^.+$/u;
  let source = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized.startsWith('**/', index)) {
      source += '(?:.*/)?';
      index += 2;
      continue;
    }
    if (normalized.startsWith('/**', index) && index + 3 === normalized.length) {
      source += '/.*';
      index += 2;
      continue;
    }
    if (normalized.startsWith('**', index)) {
      source += '.*';
      index += 1;
      continue;
    }
    const ch = normalized[index];
    if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else if (/[.+^${}()|[\]\\]/u.test(ch)) source += `\\${ch}`;
    else source += ch;
  }
  source += '$';
  return new RegExp(source, 'u');
}

/** @param {string} filePath @param {string} pattern */
export function matchesSourceCiGlob(filePath, pattern) {
  return compileSourceCiGlob(pattern).test(normalizeRepoPath(filePath));
}

/**
 * Evaluate the canonical source-CI path filters against a changed-path list.
 *
 * @param {readonly string[]} changedPaths
 * @param {Readonly<Record<string, readonly string[]>>} [filters]
 */
export function classifySourceCiPaths(changedPaths, filters = SOURCE_CI_PATH_FILTERS) {
  const normalizedPaths = [...new Set(changedPaths.map(normalizeRepoPath).filter(Boolean))].sort();
  /** @type {Record<string, string[]>} */
  const filterMatches = {};
  /** @type {Record<string, boolean>} */
  const filterBooleans = {};
  for (const [name, patterns] of Object.entries(filters)) {
    const matchers = patterns.map(compileSourceCiGlob);
    const matched = normalizedPaths.filter((path) => matchers.some((matcher) => matcher.test(path)));
    filterMatches[name] = matched;
    filterBooleans[name] = matched.length > 0;
  }
  const documentationPaths = filterMatches.documentation ?? [];
  const classifiedPaths = [...new Set(
    Object.entries(filterMatches)
      .filter(([name]) => name !== 'changed' && name !== 'documentation')
      .flatMap(([, paths]) => paths),
  )].sort();
  return {
    changedPaths: normalizedPaths,
    filterMatches,
    filterBooleans,
    documentationPaths,
    classifiedPaths,
  };
}

/**
 * Resolve changed repository paths for the current CI event without relying on
 * repository default-branch heuristics for non-default branch pushes.
 *
 * @param {{
 *   repoRoot: string;
 *   eventName: string;
 *   baseSha?: string;
 *   sourceSha?: string;
 *   sourceBranch?: string;
 *   defaultBranch?: string;
 *   prNumber?: string;
 *   prBaseSha?: string;
 *   prHeadSha?: string;
 *   repository?: string;
 * }} input
 */
export function resolveChangedSourcePaths(input) {
  const runGit = (/** @type {string[]} */ args) => spawnSync('git', args, {
    cwd: input.repoRoot,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
  const gitOrThrow = (/** @type {string[]} */ args, /** @type {string} */ label) => {
    const result = runGit(args);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || `git ${label} failed`);
    return result.stdout;
  };
  const parseNullPaths = (/** @type {string} */ raw) => (
    [...new Set(raw.split('\0').filter(Boolean).map(normalizeRepoPath))].sort()
  );
  const hasCommit = (/** @type {string} */ ref) => (
    Boolean(ref) && runGit(['cat-file', '-e', `${ref}^{commit}`]).status === 0
  );
  const hasMergeBase = (/** @type {string} */ left, /** @type {string} */ right) => (
    runGit(['merge-base', left, right]).status === 0
  );
  const allTrackedFiles = (/** @type {string} */ reason) => ({
    paths: parseNullPaths(gitOrThrow(['ls-files', '-z'], 'ls-files')),
    comparison: `all-tracked:${reason}`,
  });

  const eventName = String(input.eventName ?? '').trim();
  const baseSha = String(input.baseSha ?? '').trim();
  const sourceSha = String(input.sourceSha ?? '').trim();
  const sourceBranch = String(input.sourceBranch ?? '').trim();
  const defaultBranch = String(input.defaultBranch ?? '').trim();
  const prNumber = String(input.prNumber ?? '').trim();
  const prBaseSha = String(input.prBaseSha ?? '').trim();
  const prHeadSha = String(input.prHeadSha ?? '').trim();
  const repository = String(input.repository ?? '').trim();
  const headRef = isCommitSha(sourceSha) && hasCommit(sourceSha) ? sourceSha : 'HEAD';

  if (eventName === 'push') {
    if (isCommitSha(baseSha) && baseSha !== NULL_SHA) {
      if (!hasCommit(baseSha)) {
        runGit(['fetch', '--no-tags', '--depth=1', 'origin', baseSha]);
      }
      if (hasCommit(baseSha)) {
        return {
          paths: parseNullPaths(gitOrThrow(['diff', '--no-renames', '--name-only', '-z', `${baseSha}..${headRef}`], 'diff')),
          comparison: `${baseSha}..${headRef}`,
        };
      }
      process.stderr.write(`Base commit ${baseSha} is unavailable locally; failing closed to all tracked files.\n`);
      return allTrackedFiles('missing-push-base');
    }
    if (baseSha === NULL_SHA && defaultBranch && sourceBranch && sourceBranch !== defaultBranch) {
      const remoteDefault = `refs/remotes/origin/${defaultBranch}`;
      if (hasCommit(remoteDefault) && hasMergeBase(remoteDefault, headRef)) {
        return {
          paths: parseNullPaths(gitOrThrow(['diff', '--no-renames', '--name-only', '-z', `${remoteDefault}...${headRef}`], 'diff')),
          comparison: `${remoteDefault}...${headRef}`,
        };
      }
    }
    return allTrackedFiles(baseSha === NULL_SHA ? 'initial-branch-push' : 'missing-push-base');
  }

  if (eventName === 'pull_request') {
    if (isCommitSha(prBaseSha) && isCommitSha(prHeadSha) && hasCommit(prBaseSha) && hasCommit(prHeadSha) && hasMergeBase(prBaseSha, prHeadSha)) {
      return {
        paths: parseNullPaths(gitOrThrow(['diff', '--no-renames', '--name-only', '-z', `${prBaseSha}...${prHeadSha}`], 'diff')),
        comparison: `${prBaseSha}...${prHeadSha}`,
      };
    }
    if (hasCommit('HEAD^1') && hasCommit('HEAD^2') && hasMergeBase('HEAD^1', 'HEAD^2')) {
      return {
        paths: parseNullPaths(gitOrThrow(['diff', '--no-renames', '--name-only', '-z', 'HEAD^1...HEAD^2'], 'diff')),
        comparison: 'HEAD^1...HEAD^2',
      };
    }
    if (repository && /^[0-9]+$/u.test(prNumber)) {
      const listing = spawnSync(
        'gh',
        ['api', '--paginate', '--slurp', `repos/${repository}/pulls/${prNumber}/files`],
        { cwd: input.repoRoot, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER_BYTES },
      );
      if (!listing.error && listing.status === 0) {
        const pages = JSON.parse(listing.stdout);
        /** @type {string[]} */
        const apiPaths = [];
        for (const page of Array.isArray(pages) ? pages : []) {
          for (const entry of Array.isArray(page) ? page : []) {
            if (typeof entry?.filename === 'string' && entry.filename) apiPaths.push(normalizeRepoPath(entry.filename));
            if (typeof entry?.previous_filename === 'string' && entry.previous_filename) apiPaths.push(normalizeRepoPath(entry.previous_filename));
          }
        }
        return {
          paths: [...new Set(apiPaths)].sort(),
          comparison: `pr-api:#${prNumber}`,
        };
      }
    }
    process.stderr.write('PR base/head commits are unavailable; failing closed to all tracked files.\n');
    return allTrackedFiles('missing-pr-range');
  }

  if (hasCommit('HEAD^1')) {
    return {
      paths: parseNullPaths(gitOrThrow(['diff', '--no-renames', '--name-only', '-z', 'HEAD^1..HEAD'], 'diff')),
      comparison: 'HEAD^1..HEAD',
    };
  }
  return allTrackedFiles('no-parent-commit');
}

/** @param {{path: string; before: string; after: string}} input */
export function isReleaseMetadataOnlyChange({ path, before, after }) {
  if (path === 'apps/ui/CHANGELOG.md') return true;
  if (!MATERIALIZED_VERSION_FILES.has(path)) return false;
  try {
    const previous = JSON.parse(before);
    const next = JSON.parse(after);
    if (!previous || !next || Array.isArray(previous) || Array.isArray(next)
      || typeof previous.version !== 'string' || !previous.version.trim()
      || typeof next.version !== 'string' || !next.version.trim()) return false;
    const { version: previousVersion, ...previousSource } = previous;
    const { version: nextVersion, ...nextSource } = next;
    return isDeepStrictEqual(previousSource, nextSource);
  } catch {
    return false;
  }
}

/**
 * The shortcut covers approved notes and materialized version fields only.
 * Exact-head CI still owns projections and versioned production build validation.
 * Missing baseline evidence leaves the ordinary complete push lane selection in force.
 * @param {{repoRoot: string; repository: string; sourceBranch: string; baseSha: string; sourceSha: string}} input
 */
export async function resolveNotesOnlySourceCi(input) {
  const broad = { notesOnly: false, baseSha: '', baseRunId: '' };
  if (!/^[0-9a-f]{40}$/u.test(input.baseSha) || /^0+$/u.test(input.baseSha) || !/^[0-9a-f]{40}$/u.test(input.sourceSha) || input.baseSha === input.sourceSha) return broad;
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: input.repoRoot, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER_BYTES });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || 'Cannot resolve notes-only source range');
    return result.stdout;
  };
  const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', input.baseSha, input.sourceSha], { cwd: input.repoRoot, encoding: 'utf8' });
  if (ancestry.status !== 0) {
    process.stderr.write('Notes-only CI unavailable; source baseline is unavailable or not an ancestor. Selecting the full source lanes.\n');
    return broad;
  }
  const paths = git('diff', '--name-only', '-z', input.baseSha, input.sourceSha).split('\0').filter(Boolean);
  if (paths.length === 0) return broad;
  try {
    for (const path of paths) {
      if (path === 'apps/ui/CHANGELOG.md') continue;
      if (!isReleaseMetadataOnlyChange({
        path,
        before: git('show', `${input.baseSha}:${path}`),
        after: git('show', `${input.sourceSha}:${path}`),
      })) return broad;
    }
    if (paths.includes('apps/ui/src-tauri/tauri.conf.json')) {
      const tauri = JSON.parse(git('show', `${input.sourceSha}:apps/ui/src-tauri/tauri.conf.json`));
      const ui = JSON.parse(git('show', `${input.sourceSha}:apps/ui/package.json`));
      if (tauri.version !== ui.version) return broad;
    }
  } catch {
    // Missing/removed manifests cannot establish unchanged executable source.
    return broad;
  }
  const changelog = git('show', `${input.sourceSha}:apps/ui/CHANGELOG.md`);
  const releaseIds = [...changelog.matchAll(/^## Release ([a-z0-9][a-z0-9._-]*) - \d{4}-\d{2}-\d{2}$/gmu)].map((match) => match[1]);
  if (releaseIds.length === 0) throw new Error('Notes-only source has no canonical release-note section');
  const ui = JSON.parse(git('show', `${input.sourceSha}:apps/ui/package.json`));
  for (const releaseId of releaseIds) buildReleaseNotesBundle(changelog, { releaseId, sourceSha: input.sourceSha, componentVersions: { ui: ui.version } });
  try {
    const listing = spawnSync('gh', ['api', `repos/${input.repository}/actions/workflows/tests.yml/runs?head_sha=${input.baseSha}&event=push&status=success&per_page=1`], { encoding: 'utf8' });
    if (listing.error) throw listing.error;
    if (listing.status !== 0) throw new Error(listing.stderr || 'Cannot discover baseline CI');
    const baseline = JSON.parse(listing.stdout).workflow_runs?.[0];
    if (!baseline) throw new Error('No successful canonical push CI for the unchanged source');
    const baseRunId = String(baseline.id);
    await verifyCanonicalCiEvidence({ repository: input.repository, sourceSha: input.baseSha, sourceBranch: input.sourceBranch, runId: baseRunId, requiredLanes: [...DEFAULT_RELEASE_CI_LANES], allowNotesOnly: false });
    return { notesOnly: true, baseSha: input.baseSha, baseRunId };
  } catch (error) {
    process.stderr.write(`Notes-only CI unavailable; selecting the full source lanes: ${error instanceof Error ? error.message : String(error)}\n`);
    return broad;
  }
}

/**
 * Fail closed for changed paths that the source-CI lane filters do not own.
 * Documentation is the only intentionally lane-less category; any other
 * unmatched path selects the broad source suite so a new executable source
 * location cannot silently receive a successful CI attestation.
 *
 * @param {{ changedPaths: string[]; classifiedPaths: string[]; documentationPaths: string[] }} input
 */
export function findUnmatchedSourcePaths({ changedPaths, classifiedPaths, documentationPaths }) {
  const known = new Set([...classifiedPaths, ...documentationPaths]);
  return [...new Set(changedPaths)].filter((path) => !known.has(path)).sort();
}

/**
 * @typedef {{ directory: string; name: string; dependencies: string[] }} WorkspaceManifest
 */

/**
 * Resolve product impact from the actual workspace dependency graph instead of
 * duplicating package-to-consumer guesses in workflow YAML.
 *
 * @param {{ changedPaths: string[]; manifests: WorkspaceManifest[] }} input
 */
export function resolveWorkspaceSourceImpacts({ changedPaths, manifests }) {
  const normalizedManifests = manifests
    .map((manifest) => ({
      ...manifest,
      directory: manifest.directory.replaceAll('\\', '/').replace(/\/$/, ''),
    }))
    .sort((left, right) => right.directory.length - left.directory.length);
  const manifestByName = new Map(normalizedManifests.map((manifest) => [manifest.name, manifest]));
  const changedWorkspaceNames = new Set();
  const unknownWorkspacePaths = [];
  let sharedPackages = false;

  for (const rawPath of changedPaths) {
    const path = normalizeRepoPath(rawPath);
    const owner = normalizedManifests.find((manifest) => path === manifest.directory || path.startsWith(`${manifest.directory}/`));
    if (owner) {
      changedWorkspaceNames.add(owner.name);
      if (owner.directory.startsWith('packages/') || owner.directory === 'apps/bootstrap') sharedPackages = true;
      continue;
    }
    if (path.startsWith('packages/') || path.startsWith('apps/')) unknownWorkspacePaths.push(path);
  }

  /** @param {string} rootName */
  const productDependsOnChange = (rootName) => {
    const pending = [rootName];
    const visited = new Set();
    while (pending.length > 0) {
      const name = pending.pop();
      if (!name || visited.has(name)) continue;
      visited.add(name);
      if (changedWorkspaceNames.has(name)) return true;
      const manifest = manifestByName.get(name);
      if (!manifest) continue;
      for (const dependency of manifest.dependencies) {
        if (manifestByName.has(dependency)) pending.push(dependency);
      }
    }
    return false;
  };

  return {
    ui: productDependsOnChange('@happier-dev/app'),
    server: productDependsOnChange('@happier-dev/server'),
    cli: productDependsOnChange('@happier-dev/cli'),
    stack: productDependsOnChange('@happier-dev/stack'),
    sharedPackages,
    unknownWorkspacePaths: [...new Set(unknownWorkspacePaths)].sort(),
  };
}

/** @param {string} repoRoot */
async function loadWorkspaceManifests(repoRoot) {
  const rootPackage = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8'));
  const workspaceDirectories = Array.isArray(rootPackage.workspaces)
    ? rootPackage.workspaces
    : rootPackage.workspaces?.packages;
  if (!Array.isArray(workspaceDirectories) || workspaceDirectories.some((directory) => typeof directory !== 'string')) {
    throw new Error('package.json workspaces.packages must be an array of explicit workspace directories');
  }
  const workspaces = await Promise.all(workspaceDirectories.map(async (directory) => {
    const manifest = JSON.parse(await readFile(resolve(repoRoot, directory, 'package.json'), 'utf8'));
    if (typeof manifest.name !== 'string' || !manifest.name) throw new Error(`${directory}/package.json must define a workspace name`);
    return { directory, manifest };
  }));
  const workspacePackageNames = new Set(workspaces.map(({ manifest }) => manifest.name));
  return workspaces.map(({ directory, manifest }) => ({
    directory,
    name: manifest.name,
    dependencies: collectInternalWorkspaceDependencyNames(manifest, manifest.name, { workspacePackageNames }),
  }));
}

/** @param {string | undefined} raw @param {string} label */
function parsePathList(raw, label) {
  if (!raw) return [];
  const value = JSON.parse(raw);
  if (!Array.isArray(value) || value.some((path) => typeof path !== 'string')) {
    throw new Error(`${label} must be a JSON array of paths`);
  }
  return value;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'github-output': { type: 'string', default: '' },
      'notes-only': { type: 'boolean', default: false },
      'resolve-changes': { type: 'boolean', default: false },
      'changed-paths-out': { type: 'string', default: '' },
      'changed-paths-file': { type: 'string', default: '' },
    },
    allowPositionals: false,
  });
  const githubOutput = String(values['github-output'] ?? '').trim();

  if (values['notes-only']) {
    const result = await resolveNotesOnlySourceCi({ repoRoot: process.cwd(), repository: String(env.GITHUB_REPOSITORY ?? ''), sourceBranch: String(env.CI_SOURCE_BRANCH ?? ''), sourceSha: String(env.CI_SOURCE_SHA ?? ''), baseSha: String(env.CI_BASE_SHA ?? '') });
    const output = `notes_only=${result.notesOnly}\nnotes_base_sha=${result.baseSha}\nnotes_base_run_id=${result.baseRunId}\n`;
    if (githubOutput) await appendFile(githubOutput, output, 'utf8');
    else process.stdout.write(output);
    return result;
  }

  if (values['resolve-changes']) {
    const resolved = resolveChangedSourcePaths({
      repoRoot: process.cwd(),
      eventName: String(env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? ''),
      baseSha: String(env.CI_BASE_SHA ?? ''),
      sourceSha: String(env.CI_SOURCE_SHA ?? env.GITHUB_SHA ?? ''),
      sourceBranch: String(env.CI_SOURCE_BRANCH ?? env.GITHUB_REF_NAME ?? ''),
      defaultBranch: String(env.CI_DEFAULT_BRANCH ?? ''),
      prNumber: String(env.CI_PR_NUMBER ?? ''),
      prBaseSha: String(env.CI_PR_BASE_SHA ?? ''),
      prHeadSha: String(env.CI_PR_HEAD_SHA ?? ''),
      repository: String(env.GITHUB_REPOSITORY ?? ''),
    });
    const classified = classifySourceCiPaths(resolved.paths);
    const changedPathsOut = String(values['changed-paths-out'] || env.CHANGED_PATHS_OUT || '').trim();
    if (changedPathsOut) {
      await mkdir(dirname(changedPathsOut), { recursive: true });
      await writeFile(changedPathsOut, `${JSON.stringify(classified.changedPaths)}\n`, 'utf8');
    }
    const matchedFilters = Object.entries(classified.filterBooleans)
      .filter(([, matched]) => matched)
      .map(([name]) => name);
    process.stderr.write(
      `Source CI changes (${resolved.comparison}): ${classified.changedPaths.length} changed file(s); filters=[${matchedFilters.join(', ')}]\n`,
    );
    const lines = [
      ...Object.entries(classified.filterBooleans).map(([name, matched]) => `${name}=${matched}`),
      `changed_count=${classified.changedPaths.length}`,
      ...(changedPathsOut ? [`changed_paths_file=${changedPathsOut}`] : []),
      '',
    ];
    const output = lines.join('\n');
    if (githubOutput) await appendFile(githubOutput, output, 'utf8');
    else process.stdout.write(output);
    return { ...classified, comparison: resolved.comparison, changedPathsFile: changedPathsOut };
  }

  const changedPathsFile = String(values['changed-paths-file'] || env.CHANGED_PATHS_FILE || '').trim();
  /** @type {string[]} */
  let changedPaths;
  /** @type {string[]} */
  let documentationPaths;
  /** @type {string[]} */
  let classifiedPaths;
  if (changedPathsFile) {
    changedPaths = parsePathList(await readFile(changedPathsFile, 'utf8'), 'CHANGED_PATHS_FILE');
    const classified = classifySourceCiPaths(changedPaths);
    changedPaths = classified.changedPaths;
    documentationPaths = classified.documentationPaths;
    classifiedPaths = classified.classifiedPaths;
  } else {
    changedPaths = parsePathList(env.CHANGED_PATHS_JSON, 'CHANGED_PATHS_JSON');
    documentationPaths = parsePathList(env.DOCUMENTATION_PATHS_JSON, 'DOCUMENTATION_PATHS_JSON');
    classifiedPaths = Object.entries(env)
      .filter(([key]) => key.startsWith('CLASSIFIED_PATHS_'))
      .flatMap(([key, raw]) => parsePathList(raw, key));
  }
  const unmatchedPaths = findUnmatchedSourcePaths({ changedPaths, classifiedPaths, documentationPaths });
  const workspaceImpacts = resolveWorkspaceSourceImpacts({
    changedPaths,
    manifests: await loadWorkspaceManifests(process.cwd()),
  });
  const failClosedPaths = [...new Set([
    ...unmatchedPaths,
    ...workspaceImpacts.unknownWorkspacePaths,
  ])].sort();
  if (failClosedPaths.length > 0) {
    const sample = failClosedPaths.slice(0, MAX_UNMATCHED_OUTPUT_PATHS).join(', ');
    process.stderr.write(
      `Unmatched source CI paths (${failClosedPaths.length}): ${sample}${failClosedPaths.length > MAX_UNMATCHED_OUTPUT_PATHS ? ', ...' : ''}\n`,
    );
  }
  const output = [
    `all=${failClosedPaths.length > 0}`,
    `ui=${workspaceImpacts.ui}`,
    `server=${workspaceImpacts.server}`,
    `cli=${workspaceImpacts.cli}`,
    `stack=${workspaceImpacts.stack}`,
    `shared_packages=${workspaceImpacts.sharedPackages}`,
    `unmatched_count=${failClosedPaths.length}`,
    `unmatched_paths=${JSON.stringify(failClosedPaths.slice(0, MAX_UNMATCHED_OUTPUT_PATHS))}`,
    '',
  ].join('\n');
  if (githubOutput) await appendFile(githubOutput, output, 'utf8');
  else process.stdout.write(output);
  return failClosedPaths;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
