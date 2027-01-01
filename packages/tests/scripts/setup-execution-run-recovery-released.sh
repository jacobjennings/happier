#!/usr/bin/env bash
set -euo pipefail

# Immutable stable archives and Linux x64 digests from the component release manifests.
version=0.2.17
revision=a2c45c86804b24e60ac0b76146a3ef36dfcaa15b
cli_sha=969328ed5296119d18e3ca48839e0baafb5d05d1ed7047afacfbac064fd8cbc4
release_url=https://github.com/happier-dev/happier/releases/download
root="$PWD/.harness-recovery-released"
mkdir -p "$root"

cli_archive="happier-v$version-linux-x64.tar.gz"
server_archive="happier-server-v$version-linux-x64.tar.gz"
curl --fail --silent --show-error --location "$release_url/cli-v$version/$cli_archive" -o "$root/$cli_archive"
printf '%s  %s\n' "$cli_sha" "$root/$cli_archive" | sha256sum --check
tar -xzf "$root/$cli_archive" -C "$root"

# The released Home launcher checks both the manifest provenance and archive digest.
curl --fail --silent --show-error --location "$release_url/server-v$version/linux-x64.json" -o "$root/server-linux-x64.json"
curl --fail --silent --show-error --location "$release_url/server-v$version/$server_archive" -o "$root/$server_archive"

printf 'Current source %s (Node %s)\n' "$(git rev-parse HEAD)" "$(node --version)"
printf 'Released CLI cli-v%s, Home server-v%s, source %s (Linux x64)\n' "$version" "$version" "$revision"
