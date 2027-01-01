#!/usr/bin/env bash
set -euo pipefail

# Last integrated v0.3 Home and daemon before guarded recovery advertised epoch 3.
predecessor=c9299d957ccd59ef58d77e7f04164355d7c5a41e
predecessor_root="$PWD/.harness-recovery-predecessor"
corrected_root="$PWD/.harness-recovery-corrected-rollback"
startup_repair=809e36d8f5e4e6aab8a678c41413b6ed1f229122
startup_path=packages/protocol/src/local/services/index.ts
reader_repair=d1f4935e0b0d70066b920fc246b696280f283cb3
reader_path=packages/protocol/src/machines/operationProtocolCapabilitiesV1.ts
current_revision=$(git rev-parse HEAD)
git merge-base --is-ancestor "$predecessor" "$current_revision"
git merge-base --is-ancestor "$startup_repair" "$current_revision"
git merge-base --is-ancestor "$reader_repair" "$current_revision"

record_identity() {
  local role=$1 revision=$2 root=$3
  node --input-type=module - "$role" "$revision" "$root" "${4:-}" "${5:-}" <<'JS'
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const [role, revision, root, startupRepair, readerRepair] = process.argv.slice(2);
const version = (app) => JSON.parse(readFileSync(join(root, 'apps', app, 'package.json'), 'utf8')).version;
console.log(JSON.stringify({
  role, revision, ...(startupRepair ? { startupRepair } : {}), ...(readerRepair ? { readerRepair } : {}),
  cli: version('cli'), home: version('server'), node: process.version,
}));
JS
}

prepare_source() (
  cd "$1"
  CI=1 HAPPIER_INSTALL_SCOPE=none SHARP_IGNORE_GLOBAL_LIBVIPS=1 ONNXRUNTIME_NODE_INSTALL_CUDA=skip REDISMS_DISABLE_POSTINSTALL=1 \
    pnpm install --frozen-lockfile --prefer-offline
  node packages/protocol/scripts/generate-embedded-feature-policies.mjs
  node apps/stack/scripts/utils/dev_targets/remote_dependency_bootstrap.mjs --adopt-installed --repo-dir="$PWD"
)

record_identity current "$current_revision" "$PWD"
mkdir "$predecessor_root" "$corrected_root"
git archive "$predecessor" | tar -xf - -C "$predecessor_root"
git archive "$predecessor" | tar -xf - -C "$corrected_root"
# Both V5 source launches need the same type-only export correction. Keep the
# original capability reader in the failure witness.
for root in "$predecessor_root" "$corrected_root"; do
  git diff --unified=0 "$startup_repair^" "$startup_repair" -- "$startup_path" \
    | patch --batch --forward --fuzz=0 --strip=1 --directory="$root"
done
# The corrected Home adds only the reader repair. Its admission schema stays V5.
git diff --unified=0 "$reader_repair^" "$reader_repair" -- "$reader_path" \
  | patch --batch --forward --fuzz=0 --strip=1 --directory="$corrected_root"
record_identity predecessor "$predecessor" "$predecessor_root" "$startup_repair"
record_identity corrected-rollback "$predecessor" "$corrected_root" "$startup_repair" "$reader_repair"
prepare_source "$predecessor_root"
prepare_source "$corrected_root"
