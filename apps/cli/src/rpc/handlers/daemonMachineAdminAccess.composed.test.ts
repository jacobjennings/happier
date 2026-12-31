import { expect, it } from 'vitest';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { resolveMachineRpcRoutePolicy } from '@happier-dev/protocol/machines/peer/mediation/rpc/routePolicyV1';
import type { RpcHandlerContext, RpcHandlerMap } from '@/api/rpc/types';
import { createMachineAdminAccessObserver } from '@/machines/adminAccess/observeMachineAdminAccess';
import { createCliMachineResourceActionDeps } from '@/session/actions/cliActionDeps/machineResources';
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
  let metadata: Record<string, unknown> = { adminAccess: policy };
  let metadataVersion = 3;
  const observer = createMachineAdminAccessObserver({
    platform: 'darwin',
    execFile: async (_file, [flag]) => ({ stdout: flag === '-u' ? '501' : 'fixture-user' }),
    onChanged: async () => {},
  });
  registerDaemonMachineAdminAccessRpcHandlers({ registerHandler(method, handler) { handlers.set(method, handler); } }, {
    target: () => target,
    observer,
    captureMetadataPort: () => ({
      read: async () => ({ status: 'ready', metadata, metadataVersion }),
      compareAndSwap: async input => {
        if (input.expectedMetadataVersion !== metadataVersion) return { status: 'conflict', metadata, metadataVersion };
        metadata = input.metadata;
        return { status: 'applied', metadata, metadataVersion: ++metadataVersion };
      },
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
  let ingress = context;
  const cli = createCliMachineResourceActionDeps({ token: 'fixture' }, {
    projectHomeId: target.serverId,
    projectHomeAdmission: async () => null,
    projectAccountAdmission: async () => null,
    assertProjectRequesterCurrent: async () => {},
    withProjectHome: operation => operation(),
    deploymentStorage: async () => { throw new Error('Unexpected deployment read'); },
    executionRunActionFailure: code => ({ ok: false, errorCode: code, error: code }),
    // Replace the authenticated Home transport and its admission stamp.
    callMachineAction: async ({ method, request }) => {
      const handler = handlers.get(method);
      if (!handler) throw new Error('Missing registered administrator access method');
      return handler(request, ingress);
    },
  });
  const caller = { surface: 'cli', authority: 'present_user' } as const;
  await expect(cli.machineAdminAccessAction!({ actionId: inspectMethod, input: operand, context: caller })).resolves.toMatchObject({
    observation: { daemonUid: 501, daemonUsername: 'fixture-user' },
  });
  await expect(handlers.get(inspectMethod)!({ ...operand, machineId: 'other' }, context))
    .rejects.toMatchObject({ rpcErrorCode: 'RPC_FORBIDDEN' });
  const desired = { version: 1, mode: 'ask', administratorUsername: 'fixture-admin' } as const;
  const request = { ...operand, expectedMetadataVersion: 3, expectedAdminAccess: policy, adminAccess: desired, comparison: 'revision' as const };
  const set = () => cli.machineAdminAccessAction!({ actionId: setMethod, input: request, context: caller });
  await expect(set()).rejects.toMatchObject({ rpcErrorCode: 'RPC_FORBIDDEN' });
  expect(metadata).toEqual({ adminAccess: policy });
  ingress = { ...context, machineAdmission: { ...context.machineAdmission!, role: 'manage' } };
  await expect(set()).resolves.toMatchObject({ status: 'applied', policy: desired, metadataVersion: 4 });
  expect(metadata).toEqual({ adminAccess: desired });
  await expect(set()).resolves.toMatchObject({ status: 'conflict', policy: desired, metadataVersion: 4 });
});
