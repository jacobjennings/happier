# Build Jake's fork

Build from a workspace based on `main@origin` in `jacobjennings/happier`.
These are local development builds, not upstream releases. Run commands from the
repository root using Bash and Docker on Linux x86-64. Android key generation
also requires OpenSSL and a JDK providing `keytool` on the host. No Expo account
is needed.
Do not run tests here. The scheduled runner on main owns tests.

Fork main last merged upstream `main` (`happier-dev/happier`) at
`04021cc6d859` (2026-11-25, UI 0.2.23, CLI and server 0.2.22).
`git log 04021cc6d859..main --no-merges` lists the fork's own commits.
The root `.node-version` names the Node release for every build below.

## Shared setup

The UI's existing Expo config owns identity overrides. Keep generated files,
credentials and logs under ignored `.project/`, never in a commit. Set
`RELAY_URL` to the HTTPS URL phones use to reach the relay, or leave it empty.
An empty value uses same-origin discovery on web. On Android, select the relay
in Settings before signing in (the built-in default remains upstream).
A harness job receives a synced copy of the workspace with no jj repository. Start
the job script with `export FORK_SOURCE_SHA=<full source commit>` from the operator's
workspace. Otherwise the recipe reads the commit from the jj workspace, and stops if
neither is available.

```bash
export RELAY_URL='' # Or https://your-relay.example.com
export SOURCE_SHA=${FORK_SOURCE_SHA:-$(jj log -r @- --no-graph -T 'commit_id')}
: "${SOURCE_SHA:?Set FORK_SOURCE_SHA to the full source commit, or run in a jj workspace}"
export UI_VERSION=$(python3 -c "import json; print(json.load(open('apps/ui/package.json'))['version'])")
export FORK_VERSION="${UI_VERSION}-jake.${SOURCE_SHA:0:12}"
export NODE_IMAGE="node:$(cat .node-version)-bookworm"
mkdir -p .project/fork-builds
cat > .project/fork-builds/local-config.cjs <<'CONFIG'
module.exports = {
  updates: { enabled: false },
  android: { googleServicesFile: '', versionCode: Number(process.env.FORK_ANDROID_VERSION_CODE || 2026102302) },
};
CONFIG

docker run --rm --user "$(id -u):$(id -g)" \
  -e HOME=/repo/.project/home \
  -e HAPPIER_INSTALL_SCOPE=ui,protocol,agents,cli-common,release-runtime,transfers,connection-supervisor,audio-stream-native,sherpa-native \
  -e ONNXRUNTIME_NODE_INSTALL_CUDA=skip \
  -e HAPPIER_UI_VENDOR_WEB_ASSETS=0 \
  -v "$PWD:/repo" -w /repo "$NODE_IMAGE" bash -c '
    set -e
    mkdir -p "$HOME"
    npm install --prefix .project/build-tools yarn@1.22.22
    export PATH="/repo/.project/build-tools/node_modules/.bin:$PATH"
    bash scripts/ci/yarn-install-with-retry.sh --frozen-lockfile --ignore-engines --network-timeout 600000 --non-interactive
    node apps/ui/tools/diffs/buildPierreWorker.mjs
  '
```

The local config disables upstream Expo OTA updates and removes upstream Firebase
configuration, whose Android package does not match our fork. Upstream push
notification credentials are not supplied. Keep the signing key and password
backed up privately before removing this workspace.

The install also sets `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`, as the repository's CI install
action does. Without it, `onnxruntime-node` downloads an optional CUDA binary from a GitHub
release asset that now returns 404, and the web export does not load that binary.

## Web

```bash
docker run --rm --user "$(id -u):$(id -g)" \
  -e HOME=/repo/.project/home -e CI=1 -e APP_ENV=production \
  -e EXPO_APP_NAME='Happier (Jake)' -e EXPO_APP_VERSION="$FORK_VERSION" \
  -e EXPO_PUBLIC_HAPPY_SERVER_URL="$RELAY_URL" \
  -e EXPO_APP_LOCAL_CONFIG_PATH=/repo/.project/fork-builds/local-config.cjs \
  -e HAPPIER_UI_VENDOR_WEB_ASSETS=0 \
  -v "$PWD:/repo" -w /repo "$NODE_IMAGE" bash -c '
    set -e
    export PATH="/repo/.project/build-tools/node_modules/.bin:$PATH"
    node scripts/pipeline/release/build-ui-web-bundle.mjs --version "$EXPO_APP_VERSION"
  '
```

The export is `apps/ui/dist/`. The existing release script also validates the PWA,
precompresses assets and produces an archive and checksums in
`dist/release-assets/ui-web/`. Settings reads the Expo version, including `-jake`
and the source commit. An explicit relay URL is embedded at build time.

### Vendored web assets

The fork's Docker recipe and scripted deploy set `HAPPIER_UI_VENDOR_WEB_ASSETS=0`
during dependency installation. On a fresh checkout this keeps the optional
Monaco and Kokoro payloads out of the export. The [UI postinstall switch](../apps/ui/tools/resolveUiPostinstallTasks.mjs)
enables those payloads together with the Pierre diff worker and the native
WebView rebuilds.

The switch is all or nothing. Measured on the fork's web export, turning it on
adds about 51.7 MB of raw static files: Monaco 15.7 MB, Kokoro with ONNX
Runtime 34.9 MB and the Pierre worker pair 1.1 MB. The fork keeps it off to
leave that weight out of the export. The fork history does not record the
original reason, so the size is the documented one. After installation, both
recipes run the [Pierre worker builder](../apps/ui/tools/diffs/buildPierreWorker.mjs)
on its own, so the export ships `pierre-diff-worker.js` and
`pierre-diff-worker-wasm.js` without the rest. The scripted build fails if
either file is missing from the export.

- **Diffs.** The default renderer, **Diff renderer: Pierre**, needs that worker
  pair. Without it, a signed-in Pierre diff on the deployed site showed its
  file row with an empty body for 45 seconds, while every
  `/pierre-diff-worker.js` request returned 404. Review-comment diffs, such as
  Edit and Write cards in a session with a workspace, use the built-in
  renderer whatever the setting says. **Diff renderer: Happier**, in
  **Settings → Files & Source Control → Files display**, also avoids Pierre.
- **File editing.** Without Monaco, the code editor stays on its multiline
  text field. Basic edits still work, with plain text in place of Monaco's
  syntax highlighting and editor controls.
- **Local Neural speech.** The Kokoro worker script ships, but its runtime
  module and ONNX WebAssembly files are missing. The **Local neural (beta)**
  settings still open, and **Test TTS** fails within about a second with
  "TTS test failed" and `worker_load_failed:worker_error`. Choose another
  available speech provider for browser playback.
- **CanvasKit and native WebViews.** The export still copies the checked-in
  CanvasKit binary. Web QR codes and pixel avatars have their own web
  renderers. The CodeMirror, xterm, Tiptap and Mermaid rebuilds refresh native
  WebView assets. The browser uses Monaco for code editing and separate web
  implementations for the terminal, rich Markdown editor and Mermaid diagrams.

### Scripted web deployment and rollback

The fork's Linux operator command is `python3 scripts/fork/web.py deploy`.
Run it from a task workspace based on the current `main@origin`.
The command fetches origin, builds that main source through `harness run`, and
uses the existing web bundle builder. Application source must be unchanged.
The compute guest uses the Node release named in `.node-version` and Yarn
1.22.22, the same toolchain as the Docker recipe above. It downloads Node with
checksum verification and runs the existing dependency installer with the UI
postinstall scope. It skips ONNX Runtime's optional CUDA binary, which the web
export does not load, and sets `SHARP_IGNORE_GLOBAL_LIBVIPS=1` so Sharp uses its
prebuilt binary on a host that has a global libvips, such as wb1. No tests run.
Only this operator tooling and its guide may differ from fetched main, including
committed task changes. Modified application source is rejected before building.

Set deployment targets in your shell or private operator environment file.
No host names or credentials are stored in the deploy script:

```bash
export HAPPIER_DEPLOY_SSH='root@your-relay.example.com'
export HAPPIER_DEPLOY_URL='https://your-relay.example.com'
export HAPPIER_DEPLOY_CREDENTIALS="$HOME/.happier/servers/your-server/access.key"
export HAPPIER_BUILD_HOST=cpu # Harness selects compute or browser by load
export HAPPIER_BROWSER_HOST=browser # Chromium and Node 22+ on the browser role
# Optional: export HAPPIER_BROWSER_GPU=igpu # Select the configured browser GPU
# Optional: export HAPPIER_DEPLOY_ROOT=/opt/happier
# Optional: export HAPPIER_ARTIFACT_TIMEOUT_SECONDS=14400 # Explicit harness job budget
python3 scripts/fork/web.py deploy
```

With `HAPPIER_BUILD_HOST=cpu`, the build uses `harness run cpu` and retrieves its
export from the host named in the harness CPU placement result. Explicit configured
roles remain supported and the default remains `compute`. The build retrieves its
export from the selected `HARNESS_HOSTS` role's SSH target
in `${HARNESS_CONFIG:-$HOME/.config/harness/config.env}`. The selected relay must
already have Docker Compose, tmux and the base relay
installation. The authenticated access.key must belong to this relay and is read
locally for HTTP checks. It is never passed to compute, SSH command arguments or
logs. The build uses same-origin relay discovery and embeds the full main commit
in `EXPO_APP_VERSION`, such as `0.2.23-jake.<40-character-commit>`.

The script records all active and archived session IDs before deployment. On the
relay, a separate tmux window in session `2` backs up the Compose directory,
`.env`, image pin, resolved configuration and container inspection beneath
`/opt/happier/backups/`. Backups remain root-only because they include secrets.
The complete web export is installed beneath `/opt/happier/web/` and selected
through `compose.override.yaml`. The generated override also sets relay log rotation
using the `logging` block in `scripts/fork/web-remote.sh`. The base Compose file,
image pin, master secret and data volume stay intact. Only the relay is recreated:

```bash
docker compose --env-file ../versions.env --env-file .env \
  -f compose.yaml -f compose.override.yaml up -d --no-deps --force-recreate relay
```

Output includes the backup path and the remote log path is
`~/fork-<commit>-<unique-suffix>.log`. The command verifies the full commit from
the served entry JavaScript, HTTP 200 with an app document on `/`, and
authenticated active and archived session listings. Missing prior IDs are checked
through the session-by-ID API because archiving may race the two listings.
The operator readiness deadline defaults to 120 seconds and can be changed with
`--ready-timeout SECONDS`. A failed check exits nonzero and leaves the export,
backup and log for investigation. There is no automatic rollback.
The command then checks the rendered login control through the harness browser
role and saves `.project/fork-web/login.png`. This uses the browser role's isolated
GPU configuration and a fresh Chromium profile. The observer waits for the visible
login control, rejects unmatched routes and unreachable-server panels, and captures
the page after fonts and layout settle. The historical `/welcome` path is not a
login route on current main. HTTP 200 alone cannot verify this SPA route.

The harness's read-only deployment probe prints exactly one full commit hash:

```bash
HAPPIER_DEPLOY_URL='https://your-relay.example.com' ./.harness-deploy
```

It derives identity from the JavaScript referenced by the served HTML, not the
local checkout or a deployment metadata file. A legacy build with only a short
commit marker fails this probe until a full-marker build is deployed.
When `HAPPIER_DEPLOY_URL` is unset, the probe sources the operator's harness config.
Set that variable there for scheduled deployment observations.

To restore the exact previous mounted web export, choose the backup path printed
by deployment and its expected full commit or version. First inspect the action:

```bash
python3 scripts/fork/web.py rollback \
  --backup /opt/happier/backups/fork-<commit>-<unique-suffix> \
  --expect '<ui-version>-jake.<previous-commit>' --dry-run
```

The dry run checks the selected backup, compares the base configuration and
validates Compose over read-only SSH. It performs no build, upload or service
mutation. Remove `--dry-run`
to execute. Rollback backs up the currently active configuration first, refuses
if the base Compose file, image pin or secret environment differs from the
selected backup, restores its override, and recreates only the relay. A backup
without an override restores the bundled upstream UI. In that case pass the
expected upstream version with `--expect`. It runs the same HTTP, entry-JavaScript
and authenticated session checks. Short legacy fork versions are supported for
rollback verification, but `.harness-deploy` still requires a full commit marker.
Exports and backups are retained. Never use `down -v`.

If a server source change is also needed, the root Dockerfile already has a
source-backed target:

```bash
docker build --target relay-server-local-source \
  --build-arg SENTRY_RELEASE="$SOURCE_SHA" \
  --build-arg EXPO_PUBLIC_HAPPY_SERVER_URL="$RELAY_URL" \
  -t "happier-relay:jake-${SOURCE_SHA:0:12}" .
```

That target embeds `/opt/happier/ui-web` and builds both server and UI from this
checkout. The ordinary `relay-server` target downloads signed upstream artifacts,
so it does not build our source. The optional source image command above does
not apply the local Expo version override. Use the mounted export for the fork
UI identity. Image building alone does not authorize live deployment.

## Workstation CLI from the same source

Build the CLI on the harness compute role from the same unchanged source used
for the deployment. The package version is read from `apps/cli/package.json`.
It can differ from the UI version, so record the full source commit as well.
The existing npm pack pipeline bundles workspace dependencies without publishing
anything to the npm registry:

```bash
harness run compute --keep --timeout 14400 -- bash -lc '
  set -euo pipefail
  export CI=1 REDISMS_DISABLE_POSTINSTALL=1 ONNXRUNTIME_NODE_INSTALL_CUDA=skip
  export TMPDIR="$PWD/.project/cli-tmp"
  mkdir -p "$TMPDIR"
  export HAPPIER_INSTALL_SCOPE=cli,protocol,agents,cli-common,release-runtime,transfers,connection-supervisor
  bash scripts/ci/yarn-install-with-retry.sh --frozen-lockfile --ignore-engines --network-timeout 600000 --non-interactive
  node scripts/pipeline/npm/release-packages.mjs --channel production --publish-cli true --publish-stack false --publish-server false --mode pack --run-tests false --allow-missing-windows-service-launcher
'
```

The Linux workstation tarball carries no Windows service launcher. The launcher,
`happier-service-launcher.exe`, is a native Windows binary that only an MSVC build
on a Windows runner can produce (`scripts/pipeline/release/build-windows-service-launcher.mjs`),
and release packaging receives it as a CI artifact. This workstation can run without
it: its daemon runs as a Linux service unit, and the launcher is used only by
Windows background-service installs. The `--allow-missing-windows-service-launcher`
flag lets this local pack proceed when the launcher file is absent. It skips only
that absence check, so a launcher that is present is still validated. The flag is
refused with `--mode pack+publish`, and upstream release packaging never passes it,
so published CLI and stack packages still require the launcher. Do not install this
tarball on a Windows host to run a background service. The Windows installer stages
the launcher from the package and fails closed when the file is missing.

Keep CLI temporary files on the package filesystem because postpack atomically
renames its patched archive. The harness normally removes completed run folders,
so retain artifact-producing runs until their outputs have been retrieved.

Retrieve `dist/release-assets/cli/cli-<version>.tgz` from the completed compute
run. Jake's workstation installer lives in
`jake-homelab/artifacts/happier/install-source-cli.sh`. Pass the full source
commit and the local tarball path. It installs under a commit-specific prefix
and selects its commands through `~/.local/bin` links. Existing installed
package files remain available to the running daemon and sessions.

Capture `happier daemon status` before and after installation, confirm
`happier --version` and `happier session send --help`, and send a harmless
message to an existing session. Installing the CLI does not require a daemon
restart. A daemon still running from the previous install is a separate runtime
and must be reported as such. Its existing service continues to reference that
installation until deliberately updated.

When the task explicitly requires a daemon transition, follow the tracked
workstation unit and transition procedure in `jake-homelab/lxc/happier.md`.
Record active session IDs before restarting, preserve the unit's
`KillMode=process`, and select the installed source prefix in its tracked
`ExecStart` before reloading and restarting the service once. Confirm the new
daemon's start time and command line, then check an existing session's reply.
Do not restart session runners or use `--kill-sessions` for this transition.

## Explicit project grouping (fork development)

The fork source supports grouping sessions from separate jj workspaces under one
project header. This requires a CLI/daemon and web app built from source containing
this change. Deployment and installed-runtime verification are separate steps.

```bash
happier session create --project-path /absolute/main/checkout --path /absolute/task/workspace
happier session create --project-path /absolute/main/checkout --project-label 'My project' --path /absolute/other/workspace
```

`--project-path` is an absolute path on the session's machine. It controls list
grouping only. The runner still uses `--path`, and session rows retain their own
task title and path. The optional `--project-label` names the project header,
otherwise the header uses the project path's basename. A saved custom workspace
label takes precedence. Session folders continue to use the resulting project
workspace scope.

Upstream's **Group Git worktrees by repository** setting (Settings → Session,
on by default) groups sessions whose CLI recorded `sessionRepositoryV1` under
their main repository. An explicit project path is the stated grouping and takes
precedence over that derived one. Sessions without the flag follow the upstream
setting, and fall back to folder-based grouping when no repository was observed.
A jj workspace backed by a Git worktree of the project checkout gets the same
header either way. The explicit path remains the only grouping for workspaces
that are not Git worktrees, and the only source of a project label. The
development warm-cache correction preserves the grouping hint across reloads and
refreshes older v1/v2 session-list projections once. Startup and network refresh
share the same cached-metadata projection. Organization and saved labels are
retained. Deploy a source containing that correction before certifying reload
behavior.

The shared `session.spawn_new` Action accepts `projectPath` and `projectLabel`.
The daemon spawn request carries `projectGroupV1: { v: 1, path, label? }` and the
runner writes that optional metadata at creation. Existing sessions need no
migration. Older UIs ignore the field and continue grouping by the task path.
Older daemons may ignore the presentation hint, so install the matching daemon
before relying on it. This hint grants no filesystem or execution authority.

## Android APK

Use package `com.jacobjennings.happier` and scheme `happier-jake` alongside the
store app. A new signing key cannot update the installed store app in place.
Using its package ID requires uninstalling it first, with possible local-data
loss. Future fork upgrades require this same key and a larger `versionCode`.

Create a reusable Android build environment. This follows upstream Dagger's SDK
image and the repository Node pin without requiring its Expo account or EAS
credentials.

```bash
mkdir -p .project/fork-builds/toolchain
cat > .project/fork-builds/toolchain/Dockerfile <<'DOCKER'
ARG NODE_IMAGE
FROM ${NODE_IMAGE} AS node
FROM ghcr.io/cirruslabs/android-sdk:34
COPY --from=node /usr/local/ /usr/local/
RUN sdkmanager "platforms;android-36" "build-tools;36.0.0" "ndk;27.1.12297006" "cmake;3.22.1"
RUN chmod -R a+rwX /opt/android-sdk-linux
DOCKER
docker build --build-arg NODE_IMAGE="$NODE_IMAGE" -t happier-fork-android:local .project/fork-builds/toolchain

# Generate once only. Reuse and privately back up both files.
(
  set -e
  umask 077
  mkdir -p .project/fork-builds/signing
  test ! -e .project/fork-builds/signing/jake.jks
  test ! -e .project/fork-builds/signing/password
  openssl rand -hex 32 > .project/fork-builds/signing/password
  keytool -genkeypair -keystore .project/fork-builds/signing/jake.jks \
    -storetype PKCS12 -alias jake -keyalg RSA -keysize 3072 -validity 10000 \
    -dname 'CN=Jacob Jennings' \
    -storepass:file .project/fork-builds/signing/password \
    -keypass:file .project/fork-builds/signing/password
)

cat > .project/fork-builds/unsigned.gradle <<'GRADLE'
gradle.beforeProject { p ->
    p.plugins.withId('com.android.application') {
        p.androidComponents.finalizeDsl { android ->
            android.buildTypes.release.signingConfig = null
        }
    }
}
GRADLE
export FORK_ANDROID_VERSION_CODE=2026102302

docker run --rm --user "$(id -u):$(id -g)" \
  -e HOME=/repo/.project/home -e GRADLE_USER_HOME=/repo/.project/gradle \
  -e CI=1 -e APP_ENV=production -e NODE_ENV=production \
  -e EXPO_APP_NAME='Happier (Jake)' -e EXPO_APP_VERSION="$FORK_VERSION" \
  -e EXPO_ANDROID_PACKAGE=com.jacobjennings.happier \
  -e EXPO_APP_SCHEME=happier-jake -e FORK_ANDROID_VERSION_CODE \
  -e EXPO_PUBLIC_HAPPY_SERVER_URL="$RELAY_URL" \
  -e EXPO_APP_LOCAL_CONFIG_PATH=/repo/.project/fork-builds/local-config.cjs \
  -e HAPPIER_UI_VENDOR_WEB_ASSETS=0 -e EXPO_UNSTABLE_WEB_MODAL=1 \
  -e HAPPIER_ANDROID_BUILD_ARCHS=arm64-v8a \
  -e HAPPIER_ANDROID_GRADLE_JVMARGS="-Xmx4096m -XX:MaxMetaspaceSize=1024m -Dfile.encoding=UTF-8" \
  -e SENTRY_DISABLE_AUTO_UPLOAD=true \
  -v "$PWD:/repo" -w /repo happier-fork-android:local bash -c '
    set -e
    export PATH="/repo/.project/build-tools/node_modules/.bin:$PATH"
    node apps/ui/scripts/ensureWorkspacePackagesBuilt.mjs
    yarn --cwd apps/ui expo prebuild --platform android --no-install
    cd apps/ui/android
    ./gradlew -I /repo/.project/fork-builds/unsigned.gradle :app:assembleRelease -x lintVitalRelease -x lintVitalAnalyzeRelease
    cd /repo
    tools="$ANDROID_HOME/build-tools/36.0.0"
    "$tools/zipalign" -P 16 -f 4 \
      apps/ui/android/app/build/outputs/apk/release/app-release-unsigned.apk \
      .project/fork-builds/aligned.apk
    "$tools/apksigner" sign --ks .project/fork-builds/signing/jake.jks \
      --ks-key-alias jake --ks-pass file:.project/fork-builds/signing/password \
      --out .project/fork-builds/happier-jake.apk .project/fork-builds/aligned.apk
    "$tools/apksigner" verify --verbose --print-certs .project/fork-builds/happier-jake.apk
    "$tools/zipalign" -c -P 16 4 .project/fork-builds/happier-jake.apk
    "$tools/aapt" dump badging .project/fork-builds/happier-jake.apk | head -1
  '
```

This produces an ARM64 release APK with its JavaScript bundled, without Metro or
EAS. Heap settings and lint exclusions match upstream APK profiles in
`apps/ui/eas.json`. The Gradle init file removes Expo's default debug signing from this generated
release build. `apksigner` applies our key after alignment. No tests are invoked.
Install on an ARM64 Android device with:

```bash
adb install -r .project/fork-builds/happier-jake.apk
```

Select the relay in the app's server settings. Native signing, package ID and
version must be checked from the APK, not inferred from a successful command.

## Recorded build

Built in `/home/jakej/ws/happier/hap-97q` from source commit
`681a473a08a1c9cf9ed7a7bc3b88dcb41aaafac8`, the fetched `main@origin`
containing Android-selection fix `ac650983` and steering work `e252b9fb`.
Only this guide changes tracked source. The version is
`0.2.19-jake.681a473a08a1`. These artifacts use empty `RELAY_URL`.
This record predates the 2026-11-28 upstream merge: it used Node 22.14.0 and
UI 0.2.19. The Android recipe has not been rebuilt on the merged source, which
adds upstream native modules and moves the Node pin to `.node-version`.

- Web: `.project/fork-builds/681a473a08a1/web/` (89,824,762 payload bytes) and
  `.project/fork-builds/681a473a08a1/ui-web/happier-ui-web-v0.2.19-jake.681a473a08a1-web-any.tar.gz`
  (65,181,907 bytes). The export/release command exited 0.
  Log: `.project/fork-builds/681a473a08a1/web.log`.
- APK: `.project/fork-builds/681a473a08a1/happier-jake-681a473a08a1.apk`,
  ARM64, package `com.jacobjennings.happier`, version code `2026102302`,
  188,463,393 bytes. SHA256:
  `a05fb2dd3525a31e4bdaaf6aa532a298e2eb22e569264cd202e2f6f06eddb107`.
  Gradle reported `BUILD SUCCESSFUL`.
  Log: `.project/fork-builds/681a473a08a1/android.log`.
- `apksigner verify` verified signatures v2 and v3 with one signer,
  `CN=Jacob Jennings`. `zipalign -c -P 16 4` succeeded. `aapt dump badging`
  confirmed the package and fork version. Log:
  `.project/fork-builds/681a473a08a1/apk-verification.log`.
- Key: `.project/fork-builds/signing/jake.jks`. Password file:
  `.project/fork-builds/signing/password`. Both are mode 0600 and ignored by jj.
  **The orchestrator must back these up outside the workspace before cleanup.**

The first Android attempt exposed an init-hook scoping mistake. A later attempt
failed with Gradle's default 2 GiB heap. Both are corrected in the commands above.
No tests, device installation, or optional full relay image build ran.
Device launch remains unverified.


## Recorded initial web deployment

The initial `681a473a08a1` export was installed outside the task workspace at
`/opt/happier/web/681a473a08a1`. The override was installed at
`/opt/happier/relay/compose.override.yaml`, with its source tracked in
`jake-homelab/artifacts/happier/compose.override.yaml`. The base Compose file,
image pin, master secret and data-volume mount were preserved. tmux was installed
from the relay host's apt repository, and backup and deployment ran in session `2`.

The pre-deployment backup is
`/opt/happier/backups/hap-97q-681a473a08a1-20261024T043449Z`.
It contains sensitive configuration and remains root-only. Retain the export and
backup. Use the scripted rollback procedure above for subsequent deployments.
This initial backup selects the bundled upstream UI because it predates the fork
override.

Public HTTP checks returned 200 for `/` and `/welcome`. All three entry-point
JavaScript files returned 200 and contained `0.2.19-jake.681a473a08a1`.
Authenticated `/v2/sessions` and `/v2/sessions/archived` requests returned 200.
All 20 pre-deployment session IDs remained in those lists, with 11 then archived.
Browser automation was unavailable during this initial deployment. These HTTP
checks did not establish that `/welcome` rendered a login page.
No Android device was installed or changed.
