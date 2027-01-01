import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { ActionOperationSnapshotV1Schema, canAdvanceActionOperationSnapshotV1 } from '@happier-dev/protocol/actions/operations/v1';
import { MachineRebootResultV1Schema, type ActionOperationSnapshotV1 } from '@happier-dev/protocol/actions';
import { z } from 'zod/mini';

import {
  publishProtectedLocalStateFileIfAbsent,
  readProtectedLocalStateFile,
  removeProtectedLocalStateFile,
} from '@/utils/fs/protectedLocalState';

import type { ActionOperationQueryScope } from './actionOperationTypes';

const recordSchema = z.strictObject({
  version: z.literal(1),
  inputIdentity: z.string(),
  snapshot: ActionOperationSnapshotV1Schema,
});

type Record = z.infer<typeof recordSchema>;

export function createRebootDispatchCustody(directory: string, binding: Readonly<{ serverId: string; installationId: string }>) {
  function pathFor(scope: ActionOperationQueryScope, requestId: string) {
    const name = createHash('sha256').update(JSON.stringify([
      binding.serverId, binding.installationId, scope.accountId, scope.machineId, requestId,
    ])).digest('hex');
    return join(directory, name);
  }

  async function read(path: string): Promise<Record | null> {
    const content = await readProtectedLocalStateFile(path).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    });
    return content === null ? null : recordSchema.parse(JSON.parse(content));
  }

  function recordPath(snapshot: ActionOperationSnapshotV1): string {
    if (!snapshot.requestId) throw new Error('Reboot has no Action request identity');
    return pathFor(snapshot.scope, snapshot.requestId);
  }

  async function publish(path: string, snapshot: ActionOperationSnapshotV1, inputIdentity: string): Promise<void> {
    const record = recordSchema.parse({ version: 1, snapshot, inputIdentity });
    if (!await publishProtectedLocalStateFileIfAbsent(path, JSON.stringify(record))) {
      throw new Error('Reboot dispatch custody already exists');
    }
  }

  return {
    async read(scope: ActionOperationQueryScope, requestId: string): Promise<Record | null> {
      const path = pathFor(scope, requestId);
      const pending = await read(path);
      if (!pending) return null;
      const { snapshot } = pending;
      if (snapshot.actionId !== 'machines.reboot' || snapshot.requestId !== requestId
        || snapshot.scope.accountId !== scope.accountId || snapshot.scope.machineId !== scope.machineId
        || snapshot.state !== 'running' || snapshot.observation?.code !== 'action_outcome_unknown'
        || snapshot.domainRef?.kind !== 'machineReboot' || !snapshot.domainRef.basis?.dispatchStarted
        || snapshot.domainRef.machineId !== scope.machineId || snapshot.domainRef.installationId !== binding.installationId) {
        throw new Error('Invalid retained reboot dispatch');
      }
      // Dispatch is already established. Withhold an unusable acknowledgement
      // while keeping the original operation and its uncertain outcome.
      const acknowledged = await read(`${path}.ack`).catch(() => null);
      if (!acknowledged) return pending;
      const settled = acknowledged.snapshot;
      const accepted = MachineRebootResultV1Schema.safeParse(settled.result);
      if (settled.state !== 'succeeded' || !canAdvanceActionOperationSnapshotV1(snapshot, settled)
        || settled.requestId !== requestId
        || acknowledged.inputIdentity !== pending.inputIdentity
        || !accepted.success || accepted.data.kind !== 'accepted'
        || accepted.data.operation.operationId !== snapshot.operationId
        || accepted.data.bootedAt !== snapshot.domainRef.basis.bootedAt) return pending;
      return acknowledged;
    },
    async retainDispatch(snapshot: ActionOperationSnapshotV1, inputIdentity: string): Promise<void> {
      await publish(recordPath(snapshot), snapshot, inputIdentity);
    },
    async acknowledge(snapshot: ActionOperationSnapshotV1, inputIdentity: string): Promise<void> {
      // Keep dispatch evidence intact even if acknowledging it fails.
      await publish(`${recordPath(snapshot)}.ack`, snapshot, inputIdentity);
    },
    async clearRefusedDispatch(snapshot: ActionOperationSnapshotV1): Promise<void> {
      await removeProtectedLocalStateFile(recordPath(snapshot));
    },
  };
}

export type RebootDispatchCustody = ReturnType<typeof createRebootDispatchCustody>;
