import { expect, it } from 'vitest';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { resolveMachineRpcRoutePolicy } from '@happier-dev/protocol/machines/peer/mediation/rpc/routePolicyV1';
import type { RpcHandlerContext, RpcHandlerMap } from '@/api/rpc/types';
import { createMachineAdminAccessObserver } from '@/machines/adminAccess/observeMachineAdminAccess';
import { registerDaemonMachineAdminAccessRpcHandlers } from './daemonMachineAdminAccess';

it('admits Use for observation and Manage for the exact installed administrator policy owner', async () => {
  const target = { serverId: 'home', machineId: 'machine', installationId: 'installation', custodianAccountId: 'owner' };
  const context: RpcHandlerContext = {
    signal: new AbortController().signal,
    machineAdmission: { machineId: target.machineId, installationId: target.installationId,
      custodianAccountId: target.custodianAccountId, actorAccountId: 'owner', role: 'use', encryptionMode: 'plain' },
    verifyMachineAdmissionCurrent: async () => true,
  };
  const handlers: RpcHandlerMap = new Map();
  const policy = { version: 1, mode: 'none' } as const;
  const metadata = { adminAccess: policy };
  const observer = createMachineAdminAccessObserver({
    platform: 'darwin',
    execFile: async (_file, [flag]) => ({ stdout: flag === '-u' ? '501' : 'fixture-user' }),
    onChanged: async () => {},
  });
  registerDaemonMachineAdminAccessRpcHandlers({ registerHandler(method, handler) { handlers.set(method, handler); } }, {
    target: () => target,
    observer,
    captureMetadataPort: () => ({
      read: async () => ({ status: 'ready', metadata, metadataVersion: 3 }),
      compareAndSwap: async () => { throw new Error('An unchanged policy must not be written'); },
    }),
    // No operation correlation or desired policy change is requested in this test.
    runActionOperation: async () => { throw new Error('Unexpected native operation'); },
    reconcile: async () => { throw new Error('Unexpected host mutation'); },
  });

  const inspectMethod = RPC_METHODS.MACHINE_ADMIN_ACCESS_INSPECT;
  const setMethod = RPC_METHODS.MACHINE_ADMIN_ACCESS_SET;
  expect(resolveMachineRpcRoutePolicy(inspectMethod)).toMatchObject({ actionSpecId: 'machines.setup.adminAccess.inspect',
    sharedMachineAccess: 'use' });
  expect(resolveMachineRpcRoutePolicy(setMethod)).toMatchObject({ actionSpecId: 'machines.setup.adminAccess.set',
    routeClass: 'server_required', sharedMachineAccess: 'manage' });
  const operand = { serverId: target.serverId, machineId: target.machineId };
  await expect(handlers.get(inspectMethod)!(operand, context)).resolves.toMatchObject({
    observation: { daemonUid: 501, daemonUsername: 'fixture-user' },
  });
  await expect(handlers.get(inspectMethod)!({ ...operand, machineId: 'other' }, context))
    .rejects.toMatchObject({ rpcErrorCode: 'RPC_FORBIDDEN' });
  const set = handlers.get(setMethod)!;
  const request = { ...operand, expectedMetadataVersion: 3, expectedAdminAccess: policy, adminAccess: policy, comparison: 'revision' };
  await expect(set(request, context)).rejects.toMatchObject({ rpcErrorCode: 'RPC_FORBIDDEN' });
  await expect(set(request, { ...context, machineAdmission: { ...context.machineAdmission!, role: 'manage' } }))
    .resolves.toMatchObject({ status: 'unchanged', policy, metadataVersion: 3 });
});
