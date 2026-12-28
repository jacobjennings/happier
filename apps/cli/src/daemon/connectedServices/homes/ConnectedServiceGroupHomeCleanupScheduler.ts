import { mkdir, readdir, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { AGENT_IDS } from '@happier-dev/agents';
import { ConnectedServiceIdSchema, readBuiltInLegacyConnectedAccountServiceKeyIngress } from '@happier-dev/protocol/connect/connected-service-bindings';
import type { ConnectedServiceId } from '@happier-dev/protocol';

import type { CatalogAgentId } from '@/agent/catalog/ids';
import {
  createPendingPathCleanupQueue,
  type PendingPathCleanupDecision,
  type PendingPathCleanupQueue,
  type PendingPathCleanupRetryExhaustedEvent,
} from '../cleanup/PendingPathCleanupQueue';
import type { ConnectedServiceRuntimeRegistry } from '../runtimeRegistry/registry';
import { resolveConnectedServiceGroupHomeDir } from './resolveConnectedServiceHomeDir';

type DeletedGroupCleanupTarget = Readonly<{
  serviceId: ConnectedServiceId;
  groupId: string;
  agentId: CatalogAgentId;
  path: string;
  cleanupAttempts?: number;
  lastCleanupError?: unknown;
}>;

type DeletedGroupCleanupResult = Readonly<{
  cleaned: boolean;
  pending?: boolean;
  path: string;
}>;

type GroupHomeTarget = Readonly<{
  serviceId: ConnectedServiceId;
  groupId: string;
  agentId: CatalogAgentId;
}>;

export type ConnectedServiceGroupDeletionAuthority = Readonly<{
  status: 'exists' | 'deleted' | 'unknown';
}>;

type GroupExists = (target: Readonly<{
  serviceId: ConnectedServiceId;
  groupId: string;
}>) => Promise<boolean>;

type ResolveGroupDeletionAuthority = (target: Readonly<{
  serviceId: ConnectedServiceId;
  groupId: string;
}>) => Promise<ConnectedServiceGroupDeletionAuthority>;

type RemoveGroupHomePath = (path: string, options: Readonly<{ recursive: true; force: true }>) => Promise<void>;

function targetKey(input: Readonly<{
  serviceId: ConnectedServiceId;
  groupId: string;
  agentId: CatalogAgentId;
}>): string {
  return `${input.serviceId}\0${input.groupId}\0${input.agentId}`;
}

async function readDirectoryNames(path: string): Promise<ReadonlyArray<string>> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

function parseAgentId(value: string): CatalogAgentId | null {
  return (AGENT_IDS as ReadonlyArray<string>).includes(value) ? value as CatalogAgentId : null;
}

function authorityFromLegacyGroupExists(exists: boolean): ConnectedServiceGroupDeletionAuthority {
  return exists ? { status: 'exists' } : { status: 'unknown' };
}

function hasNodeErrorCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code);
}

export class ConnectedServiceGroupHomeCleanupScheduler {
  private readonly cleanupQueue: PendingPathCleanupQueue<DeletedGroupCleanupTarget>;
  private readonly renamePath: typeof rename;
  private readonly nowMs: () => number;

  constructor(private readonly deps: Readonly<{
    activeServerDir: string;
    runtimeRegistry?: ConnectedServiceRuntimeRegistry;
    hasLiveTarget(input: Readonly<{
      serviceId: ConnectedServiceId;
      groupId: string;
      agentId: CatalogAgentId;
    }>): boolean;
    groupExists?: GroupExists;
    resolveGroupDeletionAuthority?: ResolveGroupDeletionAuthority;
    maxCleanupRetries?: number;
    removePath?: RemoveGroupHomePath;
    renamePath?: typeof rename;
    nowMs?: () => number;
    onRetryExhausted?: (event: PendingPathCleanupRetryExhaustedEvent<DeletedGroupCleanupTarget>) => void;
  }>) {
    this.renamePath = deps.renamePath ?? rename;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    const removePath: RemoveGroupHomePath = deps.removePath ?? (async (path) => {
      await this.quarantineGroupHome(path);
    });
    this.cleanupQueue = createPendingPathCleanupQueue<DeletedGroupCleanupTarget>({
      maxCleanupRetries: deps.maxCleanupRetries ?? 3,
      removePath,
      onRetryExhausted: deps.onRetryExhausted,
    });
  }

  private async quarantineGroupHome(path: string): Promise<void> {
    const quarantineRoot = join(dirname(path), '.quarantine');
    const entryBase = `${this.nowMs()}-${basename(path)}`;
    await mkdir(quarantineRoot, { recursive: true });
    for (let attempt = 0; ; attempt += 1) {
      const quarantinePath = join(quarantineRoot, attempt === 0 ? entryBase : `${entryBase}-${attempt}`);
      try {
        await this.renamePath(path, quarantinePath);
        return;
      } catch (error) {
        if (hasNodeErrorCode(error, 'ENOENT')) return;
        if (hasNodeErrorCode(error, 'EEXIST') || hasNodeErrorCode(error, 'ENOTEMPTY')) continue;
        throw error;
      }
    }
  }

  private hasLiveTarget(target: GroupHomeTarget): boolean {
    const serviceKey = readBuiltInLegacyConnectedAccountServiceKeyIngress(target.serviceId);
    return this.deps.runtimeRegistry?.listTargets().some(runtimeTarget => (
      runtimeTarget.agentId === target.agentId
      && runtimeTarget.activeBindings.some(binding => (
        binding.serviceId === serviceKey && binding.groupId === target.groupId
      ))
    )) === true || this.deps.hasLiveTarget(target);
  }

  private async resolveDeletionAuthority(
    target: GroupHomeTarget,
  ): Promise<ConnectedServiceGroupDeletionAuthority | null> {
    if (this.deps.resolveGroupDeletionAuthority) {
      return await this.deps.resolveGroupDeletionAuthority(target);
    }
    if (this.deps.groupExists) {
      return authorityFromLegacyGroupExists(await this.deps.groupExists(target));
    }
    return null;
  }

  private decideCleanup(
    target: GroupHomeTarget,
    authority: ConnectedServiceGroupDeletionAuthority | null,
    isPending: boolean,
  ): PendingPathCleanupDecision {
    if (authority?.status === 'exists') return 'drop';
    if (authority?.status === 'unknown') return isPending ? 'keep' : 'drop';
    return this.hasLiveTarget(target) ? 'keep' : 'remove';
  }

  private async processGroupHome(
    input: GroupHomeTarget,
    resolveAuthority: (target: GroupHomeTarget) => Promise<ConnectedServiceGroupDeletionAuthority | null>,
  ): Promise<DeletedGroupCleanupResult> {
    const path = resolveConnectedServiceGroupHomeDir({
      activeServerDir: this.deps.activeServerDir,
      serviceId: input.serviceId,
      groupId: input.groupId,
      agentId: input.agentId,
    });
    const decision = await this.cleanupQueue.processTarget(
      targetKey(input),
      { ...input, path },
      async (target, isPending) => this.decideCleanup(target, await resolveAuthority(target), isPending),
    );
    if (decision === 'keep') return { cleaned: false, pending: true, path };
    return { cleaned: decision === 'remove', path };
  }

  async scheduleDeletedGroupCleanup(input: Readonly<{
    serviceId: ConnectedServiceId;
    groupId: string;
    agentId: CatalogAgentId;
  }>): Promise<DeletedGroupCleanupResult> {
    return await this.processGroupHome(input, async () => ({ status: 'deleted' }));
  }

  private async listExistingGroupHomeTargets(): Promise<ReadonlyArray<GroupHomeTarget>> {
    const homesRoot = join(this.deps.activeServerDir, 'daemon', 'connected-services', 'homes');
    const targets: GroupHomeTarget[] = [];
    for (const serviceDirName of await readDirectoryNames(homesRoot)) {
      const serviceId = ConnectedServiceIdSchema.safeParse(serviceDirName);
      if (!serviceId.success) continue;
      const groupsRoot = join(homesRoot, serviceDirName, '__groups');
      for (const groupId of await readDirectoryNames(groupsRoot)) {
        const groupRoot = join(groupsRoot, groupId);
        for (const agentDirName of await readDirectoryNames(groupRoot)) {
          const agentId = parseAgentId(agentDirName);
          if (!agentId) continue;
          targets.push({ serviceId: serviceId.data, groupId, agentId });
        }
      }
    }
    return targets;
  }

  async reconcileDeletedGroupHomes(input: Readonly<{
    groupExists?: GroupExists;
    resolveGroupDeletionAuthority?: ResolveGroupDeletionAuthority;
  }>): Promise<ReadonlyArray<DeletedGroupCleanupResult>> {
    const resolveGroupDeletionAuthority = input.resolveGroupDeletionAuthority ?? this.deps.resolveGroupDeletionAuthority;
    const groupExists = input.groupExists ?? this.deps.groupExists;
    if (!resolveGroupDeletionAuthority && !groupExists) return [];
    const results: DeletedGroupCleanupResult[] = [];
    for (const target of await this.listExistingGroupHomeTargets()) {
      const result = await this.processGroupHome(
        target,
        async (candidate) => resolveGroupDeletionAuthority
          ? await resolveGroupDeletionAuthority(candidate)
          : authorityFromLegacyGroupExists(await groupExists!(candidate)),
      );
      if (result.cleaned || result.pending) results.push(result);
    }
    return results;
  }

  async cleanupPendingDeletedGroupHomes(): Promise<ReadonlyArray<Readonly<{ cleaned: true; path: string }>>> {
    return await this.cleanupQueue.drainPending({
      decide: async (target, isPending) => this.decideCleanup(
        target,
        await this.resolveDeletionAuthority(target),
        isPending,
      ),
      toCleanedResult: (target) => ({ cleaned: true, path: target.path }),
    });
  }
}
