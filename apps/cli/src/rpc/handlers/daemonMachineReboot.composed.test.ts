import { PassThrough, Writable } from 'node:stream';
import { expect, it } from 'vitest';
import { computeActionInputApprovalDigestV1 } from '@happier-dev/protocol/actions/decisionAuthority';
import { createActionExecutor, MachineRebootResultV1Schema } from '@happier-dev/protocol/actions';
import type { MachineAdminAccessV1 } from '@happier-dev/protocol/machines/adminAccessV1';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { resolveMachineRpcRoutePolicy } from '@happier-dev/protocol/machines/peer/mediation/rpc/routePolicyV1';
import type { RpcHandlerContext, RpcHandlerMap } from '@/api/rpc/types';
import { createHostActionOperationRuntime } from '@/daemon/actionOperations/createHostActionOperationRuntime';
import { createDaemonAdmissionDrain } from '@/daemon/lifecycle/admissionDrain';
import { createManagedActivityInventory } from '@/daemon/lifecycle/managedActivity';
import { createMachineRebootAction } from '@/daemon/lifecycle/machineReboot';
import { createMachineNativeEffectAdmission } from '@/daemon/local/services/launch/machineNativeEffectAdmission';
import { runMachineSetupEffectInternal } from '@/machines/setup/effectInternal';
import type { MachineElevationSpawn } from '@/machines/adminAccess/runElevatedEffect';
import { createCliMachineResourceActionDeps } from '@/session/actions/cliActionDeps/machineResources';
import { registerDaemonMachineRebootRpcHandler } from './daemonMachineReboot';

it.each(['acknowledged', 'acknowledgement lost'] as const)('dispatches one reviewed reboot when %s', async acknowledgement => {
  const target = { serverId: 'home', machineId: 'machine', installationId: 'installation', custodianAccountId: 'owner' };
  const request = { serverId: target.serverId, machineId: target.machineId, expectedInstallationId: target.installationId };
  const scope = { accountId: 'owner', machineId: target.machineId };
  const operations = createHostActionOperationRuntime({ machineId: target.machineId, resolveAccountId: async () => scope.accountId });
  let busy = false;
  let targetAvailable = true;
  let adminPolicy: MachineAdminAccessV1 = { version: 1, mode: 'preauthorized' };
  const inventory = createManagedActivityInventory({ producers: [operations.activity, {
    read: () => ({ coverage: 'complete', items: busy
      ? [{ category: 'setup', ownerRef: 'different-operation', attribution: { kind: 'unknown' }, state: 'active' }] : [] }),
    subscribe: () => () => {},
  }] });
  const drain = createDaemonAdmissionDrain();
  const commands: string[][] = [];
  let droppedAcknowledgements = 0;
  const spawn: MachineElevationSpawn = launch => {
    // No child process exists. The ordinary elevation framing and privileged
    // interpreter run in memory with a closed native-command boundary.
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const args = launch.args.slice(launch.args.indexOf('effect-internal') + 1);
    const effectOutput = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        // The interpreter writes one JSON record per write. Lose only the
        // terminal reply after the recording OS boundary reports success.
        const record = JSON.parse(chunk.toString('utf8'));
        if (acknowledgement === 'acknowledgement lost' && record.type === 'result' && record.result.status === 'applied') {
          droppedAcknowledgements++;
          callback();
        } else {
          stdout.write(chunk, callback);
        }
      },
    });
    const settled = runMachineSetupEffectInternal(args, {
      stdin, stdout: effectOutput, platform: 'linux', readUid: () => 0,
      readNativeInit: async () => 'systemd\n',
      runNative: async command => { commands.push([command.executable, ...command.args]); return { code: 0, stdout: '', stderr: '' }; },
    }).then(code => ({ code, signal: null })).finally(() => { stdout.end(); stderr.end(); });
    return { stdin, stdout, stderr, settled, terminate: async () => { stdin.end(); } };
  };
  const effect = createMachineRebootAction({ target: () => targetAvailable ? target : null, inventory, admissionDrain: drain,
    nativeAdmission: createMachineNativeEffectAdmission(), readBootedAt: () => 1000, operations,
    captureElevation: () => ({
      installationId: target.installationId, installedCli: '/fixture/happier', spawn,
      readPolicy: async () => adminPolicy,
      observe: async () => ({ version: 1, observedAt: 1000, daemonUid: 1001, daemonUsername: 'fixture-daemon',
        daemonIdentity: 'nonRoot', rootEquivalentGroups: [], passwordlessSudoToRoot: 'allowed',
        managedDropIn: 'valid', tailscaledOperator: { authorization: 'unknown' } }),
    }),
  });
  const daemon = createActionExecutor({ machineReboot: effect });
  const ingress: RpcHandlerContext = {
    signal: new AbortController().signal, callerAuthority: 'present_user',
    machineAdmission: { machineId: target.machineId, installationId: target.installationId,
      custodianAccountId: 'owner', actorAccountId: 'owner', role: 'manage', encryptionMode: 'plain' },
    verifyMachineAdmissionCurrent: async () => true,
  };
  const handlers: RpcHandlerMap = new Map();
  const registrar = { registerHandler(method: string, handler: NonNullable<ReturnType<RpcHandlerMap['get']>>) {
    handlers.set(method, handler);
  } };
  registerDaemonMachineRebootRpcHandler(registrar, {
    machineId: target.machineId, observeExecution: operations.observeExecution,
    resolveActionExecutor: () => ({ execute: (id, input, context) => daemon.execute(id, input, {
      ...context, surface: 'ui', actionCaller: { kind: 'host' }, presentUserConfirmation: {
        actionId: id, accountId: scope.accountId, serverId: target.serverId,
        requestId: context?.actionRequestId,
        target: { kind: 'machine', machineId: target.machineId },
        inputDigest: computeActionInputApprovalDigestV1(id, input),
      },
    }) }),
  });
  const method = RPC_METHODS.MACHINES_REBOOT;
  expect(resolveMachineRpcRoutePolicy(method)).toMatchObject({
    actionSpecId: 'machines.reboot', routeClass: 'server_required', sharedMachineAccess: 'custodian_only',
  });
  let receivingIngress = ingress;
  const cli = createCliMachineResourceActionDeps({ token: 'fixture' }, {
    projectHomeId: target.serverId,
    projectHomeAdmission: async () => null,
    projectAccountAdmission: async () => null,
    assertProjectRequesterCurrent: async () => {},
    withProjectHome: operation => operation(),
    deploymentStorage: async () => { throw new Error('Unexpected deployment read'); },
    executionRunActionFailure: code => ({ ok: false, errorCode: code, error: code }),
    callMachineAction: async call => {
      expect(call).toMatchObject({ method, exactMachine: true, requireCurrentMachine: true, machineId: target.machineId });
      return await handlers.get(method)!(call.request, {
        ...receivingIngress, ...(call.requestId ? { transportRequestId: call.requestId } : {}),
      });
    },
  });
  const invoke = (input = request, actionRequestId = 'reboot-request') => cli.machineReboot!({
    input, context: { surface: 'cli', authority: 'present_user', actionRequestId },
  });
  try {
    await expect(invoke({ ...request, expectedInstallationId: 'replaced' }, 'stale-installation'))
      .resolves.toMatchObject({ ok: false, errorCode: 'plan_changed' });
    receivingIngress = { ...ingress, machineAdmission: { ...ingress.machineAdmission!, actorAccountId: 'other' } };
    await expect(invoke(request, 'foreign-account')).resolves.toMatchObject({ ok: false, errorCode: 'machine_admission_required' });
    receivingIngress = ingress;
    targetAvailable = false;
    await expect(invoke(request, 'missing-machine')).resolves.toMatchObject({
      ok: false, errorCode: 'admission_unavailable', details: { kind: 'unavailable', reason: 'admission_unavailable' },
    });
    targetAvailable = true;
    busy = true;
    const busyRefusal = await invoke(request, 'busy-machine');
    expect(busyRefusal).toMatchObject({
      ok: false, errorCode: 'machine_restart_blocked', details: { kind: 'blocked', reasons: ['setup'] },
    });
    busy = false;
    await expect(invoke(request, 'busy-machine')).resolves.toEqual(busyRefusal);
    adminPolicy = { version: 1, mode: 'ask', administratorUsername: 'fixture-admin' };
    await expect(invoke(request, 'needs-attendance')).resolves.toMatchObject({
      ok: false, errorCode: 'needs_attendance', details: { kind: 'unavailable', reason: 'needs_attendance' },
    });
    adminPolicy = { version: 1, mode: 'preauthorized' };
    expect(commands).toEqual([]);
    expect(drain.isQuiescing()).toBe(false);

    const receipt = await invoke();
    if (acknowledgement === 'acknowledgement lost') {
      expect(droppedAcknowledgements).toBe(1);
      expect(receipt).toMatchObject({ ok: false, errorCode: 'action_outcome_unknown' });
      const retained = operations.store.findByRequestIdentity(scope, 'machines.reboot', 'reboot-request');
      if (!retained) throw new Error('Missing retained reboot operation');
      expect(drain.isQuiescing()).toBe(true);
      await expect(invoke()).resolves.toMatchObject({ ok: false });
      expect(operations.store.findByRequestIdentity(scope, 'machines.reboot', 'reboot-request')?.operationId)
        .toBe(retained.operationId);
      await expect(operations.handlers.get({ operationId: retained.operationId }, ingress, 2)).resolves.toMatchObject({
        kind: 'found', operation: { state: 'running', cancellation: 'unsupported',
          domainRef: { kind: 'machineReboot', basis: { bootedAt: 1000, dispatchStarted: true } },
          observation: { kind: 'outcome_uncertain', code: 'action_outcome_unknown' },
        },
      });
      expect(commands).toEqual([['systemctl', '--no-block', 'reboot']]);
      return;
    }
    expect(receipt).toMatchObject({ kind: 'accepted', operation: { operationId: expect.any(String) }, bootedAt: 1000 });
    const result = MachineRebootResultV1Schema.parse(receipt);
    if (result.kind !== 'accepted') throw new Error('Missing accepted reboot receipt');
    const { operationId } = result.operation;
    const observation = await operations.handlers.get({ operationId }, ingress, 2);
    expect(observation).toMatchObject({ kind: 'found', operation: { state: 'succeeded', cancellation: 'unsupported',
      domainRef: { kind: 'machineReboot', machineId: target.machineId, installationId: target.installationId,
        basis: { bootedAt: 1000, dispatchStarted: true } },
      result: receipt,
    } });
    const legacy = await operations.handlers.get({ operationId }, ingress, 1);
    expect(legacy).toMatchObject({ kind: 'found', operation: { state: 'succeeded', result: receipt } });
    expect(legacy).not.toHaveProperty('operation.domainRef');
    expect(drain.isQuiescing()).toBe(true);
    await expect(invoke()).resolves.toEqual(receipt);
    expect(commands).toEqual([['systemctl', '--no-block', 'reboot']]);
  } finally {
    inventory.dispose();
  }
});
