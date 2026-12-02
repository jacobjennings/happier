import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { readStartupCommandArgs } from '@/cli/parseArgs';

import {
  acquireSingleFlightLock,
  CLI_UPDATE_CHECK_INTERVAL_MS,
  CLI_UPDATE_CHECK_LOCK_TTL_MS,
  compareVersions,
  doesVersionMatchReleaseRing,
  formatUpdateNotice,
  readUpdateCache,
  resolveCliUpdateCachePath,
  resolveCliUpdateCheckLockPath,
  shouldNotifyUpdate,
  spawnDetachedNode,
  writeUpdateCache,
} from '@happier-dev/cli-common/update';
import { resolveManagedCliToolNameForRing } from '@happier-dev/cli-common/firstPartyRuntime';
import {
  resolvePublicReleaseRingLabelForId,
  type PublicReleaseRingId,
} from '@happier-dev/release-runtime/releaseRings';

const DEFAULT_INTERVAL_MS = CLI_UPDATE_CHECK_INTERVAL_MS;
const DEFAULT_CHECK_LOCK_TTL_MS = CLI_UPDATE_CHECK_LOCK_TTL_MS;

function envNumber(env: NodeJS.ProcessEnv, key: string): number | null {
  const raw = String(env[key] ?? '').trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function updateChecksEnabled(env: NodeJS.ProcessEnv): boolean {
  return String(env.HAPPIER_CLI_UPDATE_CHECK ?? '1').trim() !== '0';
}

function resolveSelfChannelArgs(ring: PublicReleaseRingId): string[] {
  if (ring === 'preview') return ['--preview'];
  if (ring === 'publicdev') return ['--dev'];
  return [];
}

function resolveUpdateCommand(ring: PublicReleaseRingId): string {
  return `${resolveManagedCliToolNameForRing(ring)} self update`;
}

function isVersionInvocation(argv: string[]): boolean {
  return argv.includes('--version') || argv.includes('-v');
}

function resolveUpdateCheckEntrypoint(cliRootDir: string): string {
  const normalizedRoot = String(cliRootDir ?? '').trim();
  const packageDistEntrypoint = join(normalizedRoot, 'package-dist', 'index.mjs');
  if (existsSync(packageDistEntrypoint)) {
    return packageDistEntrypoint;
  }
  return join(normalizedRoot, 'dist', 'index.mjs');
}

export function maybeAutoUpdateNotice(params: Readonly<{
  argv: string[];
  isTTY: boolean;
  homeDir: string;
  cliRootDir: string;
  env: NodeJS.ProcessEnv;
  publicReleaseRing?: PublicReleaseRingId;
  nowMs?: number;
  notifyIntervalMs?: number;
  checkIntervalMs?: number;
  spawnDetached?: (args: { script: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }) => unknown;
}>): void {
  const env = params.env;
  if (!updateChecksEnabled(env)) return;
  if (!params.isTTY) return;
  if (String(env.HAPPIER_CLI_UPDATE_CHECK_SPAWNED ?? '').trim() === '1') return;
  if (isVersionInvocation(params.argv)) return;

  const cmd = readStartupCommandArgs(params.argv)[0] ?? 'help';
  const now = params.nowMs ?? Date.now();
  const publicReleaseRing = params.publicReleaseRing ?? 'stable';

  const cachePath = resolveCliUpdateCachePath({
    happierHomeDir: params.homeDir,
    channelLabel: resolvePublicReleaseRingLabelForId(publicReleaseRing),
  });
  const cached = readUpdateCache(cachePath);
  const checkedAt = typeof cached?.checkedAt === 'number' ? cached.checkedAt : 0;

  const checkInterval =
    params.checkIntervalMs ??
    envNumber(env, 'HAPPIER_CLI_UPDATE_CHECK_INTERVAL_MS') ??
    DEFAULT_INTERVAL_MS;
  const notifyInterval =
    params.notifyIntervalMs ??
    envNumber(env, 'HAPPIER_CLI_UPDATE_NOTIFY_INTERVAL_MS') ??
    DEFAULT_INTERVAL_MS;

  const shouldCheck = !checkedAt || (Number.isFinite(checkInterval) && now - checkedAt > checkInterval);

  const latest = typeof cached?.latest === 'string' ? cached.latest : null;
  const current = typeof cached?.current === 'string' ? cached.current : null;
  const effectiveCurrent = current
    ?? (typeof cached?.runtimeVersion === 'string' ? cached.runtimeVersion : null)
    ?? (typeof cached?.invokerVersion === 'string' ? cached.invokerVersion : null);
  const candidateIsNewer = !latest || !effectiveCurrent || compareVersions(latest, effectiveCurrent) > 0;
  const updateAvailable = Boolean(cached?.updateAvailable) && candidateIsNewer;
  const notifiedAt = typeof cached?.notifiedAt === 'number' ? cached.notifiedAt : null;
  const candidateMatchesChannel = !latest || doesVersionMatchReleaseRing(latest, publicReleaseRing);

  const shouldNotify = shouldNotifyUpdate({
    isTTY: params.isTTY,
    cmd,
    updateAvailable: updateAvailable && candidateMatchesChannel,
    latest,
    notifiedAt,
    notifyIntervalMs: notifyInterval,
    nowMs: now,
  });

  if (shouldNotify && cached) {
    const from = current || cached.runtimeVersion || cached.invokerVersion || 'current';
    const msg = formatUpdateNotice({
      toolName: resolveManagedCliToolNameForRing(publicReleaseRing),
      from,
      to: latest ?? 'latest',
      updateCommand: resolveUpdateCommand(publicReleaseRing),
    });
    console.error(msg);
    writeUpdateCache(cachePath, { ...cached, notifiedAt: now });
  }

  if (!shouldCheck) return;
  maybeRefreshCliUpdateCacheInBackground({
    homeDir: params.homeDir,
    cliRootDir: params.cliRootDir,
    env,
    publicReleaseRing,
    nowMs: now,
    checkIntervalMs: checkInterval,
    ...(params.spawnDetached ? { spawnDetached: params.spawnDetached } : {}),
  });
}

/**
 * Starts the one background `self check --quiet` for the ring when its cached check is stale, under
 * the per-ring single-flight lock (plan R13 S-1). Used by the terminal notice and by doctor repair;
 * never writes the cache itself (`self check` is its only writer) and never throws.
 */
export function maybeRefreshCliUpdateCacheInBackground(params: Readonly<{
  homeDir: string;
  cliRootDir: string;
  env: NodeJS.ProcessEnv;
  publicReleaseRing: PublicReleaseRingId;
  nowMs?: number;
  checkIntervalMs?: number;
  spawnDetached?: (args: { script: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }) => unknown;
}>): void {
  const env = params.env;
  if (!updateChecksEnabled(env)) return;
  if (String(env.HAPPIER_CLI_UPDATE_CHECK_SPAWNED ?? '').trim() === '1') return;
  const now = params.nowMs ?? Date.now();
  const channelLabel = resolvePublicReleaseRingLabelForId(params.publicReleaseRing);
  const cached = readUpdateCache(resolveCliUpdateCachePath({ happierHomeDir: params.homeDir, channelLabel }));
  const checkedAt = typeof cached?.checkedAt === 'number' ? cached.checkedAt : 0;
  const checkInterval =
    params.checkIntervalMs ??
    envNumber(env, 'HAPPIER_CLI_UPDATE_CHECK_INTERVAL_MS') ??
    DEFAULT_INTERVAL_MS;
  const shouldCheck = !checkedAt || (Number.isFinite(checkInterval) && now - checkedAt > checkInterval);
  if (!shouldCheck) return;

  const entry = resolveUpdateCheckEntrypoint(params.cliRootDir);
  const spawnImpl = params.spawnDetached ?? spawnDetachedNode;
  const lockTtlMs = envNumber(env, 'HAPPIER_CLI_UPDATE_CHECK_LOCK_TTL_MS') ?? DEFAULT_CHECK_LOCK_TTL_MS;
  const lockPath = resolveCliUpdateCheckLockPath({ happierHomeDir: params.homeDir, channelLabel });
  if (!acquireSingleFlightLock({ lockPath, nowMs: now, ttlMs: lockTtlMs, pid: process.pid })) return;
  try {
    spawnImpl({
      script: entry,
      args: ['self', 'check', '--quiet', ...resolveSelfChannelArgs(params.publicReleaseRing)],
      cwd: params.cliRootDir,
      env: { ...env, HAPPIER_CLI_UPDATE_CHECK_SPAWNED: '1' },
    });
  } catch {
    // Best-effort: update checks must never crash the CLI.
  }
}
