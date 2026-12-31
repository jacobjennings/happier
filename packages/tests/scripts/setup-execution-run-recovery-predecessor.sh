#!/usr/bin/env bash
set -euo pipefail

# Last integrated v0.3 Home and daemon before guarded recovery advertised epoch 3.
predecessor=c9299d957ccd59ef58d77e7f04164355d7c5a41e
predecessor_root="$PWD/.harness-recovery-predecessor"
current_revision=$(git rev-parse HEAD)
git merge-base --is-ancestor "$predecessor" "$current_revision"

record_identity() {
  local role=$1 revision=$2 root=$3
  node --input-type=module - "$role" "$revision" "$root" <<'JS'
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const [role, revision, root] = process.argv.slice(2);
const version = (app) => JSON.parse(readFileSync(join(root, 'apps', app, 'package.json'), 'utf8')).version;
console.log(JSON.stringify({ role, revision, cli: version('cli'), home: version('server'), node: process.version }));
JS
}

record_identity current "$current_revision" "$PWD"
mkdir "$predecessor_root"
git archive "$predecessor" | tar -xf - -C "$predecessor_root"
record_identity predecessor "$predecessor" "$predecessor_root"
cd "$predecessor_root"

CI=1 HAPPIER_INSTALL_SCOPE=none SHARP_IGNORE_GLOBAL_LIBVIPS=1 ONNXRUNTIME_NODE_INSTALL_CUDA=skip REDISMS_DISABLE_POSTINSTALL=1 \
  pnpm install --frozen-lockfile --prefer-offline
node packages/protocol/scripts/generate-embedded-feature-policies.mjs
node apps/stack/scripts/utils/dev_targets/remote_dependency_bootstrap.mjs --adopt-installed --repo-dir="$PWD"
