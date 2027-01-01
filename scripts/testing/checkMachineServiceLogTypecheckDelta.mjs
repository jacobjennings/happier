import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { mapUnchangedLine } from './lib/compilerBaseline.mjs';

const repo = process.cwd();
const before = '28c2782b6baed02f77b8b78edd3c382a65c47bfc';
const after = 'd70e14cbcfcc7ce970593787dc178a4a5599d424';
const packages = ['packages/protocol', 'apps/cli', 'apps/ui'];

function git(args, cwd = repo) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd();
}

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal || result.status === null) throw new Error(`${command} interrupted: ${result.signal}`);
  return result.status;
}

function mustRun(command, args, cwd, env) {
  const status = run(command, args, cwd, env);
  if (status !== 0) throw new Error(`${command} exited ${status} in ${cwd}`);
}

function checkout(revision) {
  return resolve(repo, '../machine-service-log-typecheck', revision);
}

function prepare(revision) {
  const cwd = checkout(revision);
  mkdirSync(resolve(cwd, '..'), { recursive: true });
  git(['worktree', 'add', '--detach', cwd, revision]);
  const env = {
    ...process.env,
    CI: '1',
    HAPPIER_INSTALL_SCOPE: 'ui',
    SHARP_IGNORE_GLOBAL_LIBVIPS: '1',
    ONNXRUNTIME_NODE_INSTALL_CUDA: 'skip',
    REDISMS_DISABLE_POSTINSTALL: '1',
  };
  mustRun('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], cwd, env);
  mustRun(process.execPath, ['packages/protocol/scripts/generate-embedded-feature-policies.mjs'], cwd);
  mustRun(process.execPath, ['apps/stack/scripts/utils/dev_targets/remote_dependency_bootstrap.mjs',
    '--adopt-installed', `--repo-dir=${cwd}`], cwd);
}

function collect(revision, pkg) {
  const cwd = checkout(revision);
  if (git(['rev-parse', 'HEAD'], cwd) !== revision) throw new Error(`Unexpected typecheck revision in ${cwd}`);
  console.log(`Typecheck ${pkg} at ${revision}`);
  const status = run('./apps/stack/bin/hstack-exec', ['--local', '--', 'pnpm', '--dir', pkg, 'run', 'typecheck'], cwd);
  const { projects, diagnosticsByPath, globalDiagnostics } = JSON.parse(readFileSync(
    resolve(cwd, pkg, 'node_modules/.cache/typecheck/diagnostics.json'), 'utf8',
  ));
  const rows = Object.entries(diagnosticsByPath).flatMap(([file, items]) =>
    items.map(({ line, code }) => ({ file, line, code })));
  if (!Array.isArray(projects) || !projects.length || globalDiagnostics !== 0
    || ![0, 1, 2].includes(status) || (status === 0) !== (rows.length === 0)) {
    throw new Error(`Incomplete or non-location compiler diagnostics for ${pkg} at ${revision}`);
  }
  return { projects, rows };
}

const key = ({ file, line, code }) => `${file}:${line} TS${code}`;

function compare(pkg) {
  const baseline = collect(before, pkg);
  const candidate = collect(after, pkg);
  if (JSON.stringify(baseline.projects) !== JSON.stringify(candidate.projects)) {
    throw new Error(`Compiler project inventory differs for ${pkg}`);
  }
  const previous = new Map();
  const hunks = new Map();
  for (const row of baseline.rows) {
    if (!hunks.has(row.file)) {
      hunks.set(row.file, git(['diff', '--no-ext-diff', '--no-color', '--no-renames',
        '--unified=0', before, after, '--', row.file]));
    }
    const line = mapUnchangedLine(row.line, hunks.get(row.file));
    if (line !== null) previous.set(key({ ...row, line }), key(row));
    else previous.set(`removed ${key(row)}`, key(row));
  }
  const current = new Set(candidate.rows.map(key));
  const added = [...current].filter(location => !previous.has(location)).sort();
  const removed = [...new Set([...previous.entries()].filter(([location]) => !current.has(location))
    .map(([, original]) => original))].sort();
  console.log(`${pkg}: ${added.length} added, ${removed.length} removed diagnostic locations`);
  for (const location of added) console.log(`+ ${location}`);
  for (const location of removed) console.log(`- ${location}`);
  return added.length;
}

switch (process.argv[2]) {
  case 'prepare':
    prepare(before);
    prepare(after);
    break;
  case 'compare': {
    git(['merge-base', '--is-ancestor', after, 'HEAD']);
    console.log(`Scheduled checkout: ${git(['rev-parse', 'HEAD'])}`);
    const additions = packages.map(compare);
    if (additions.some(count => count > 0)) process.exitCode = 1;
    break;
  }
  default:
    throw new Error('Expected prepare or compare');
}
