import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { expect, it } from 'vitest';
import { computeActionInputApprovalDigestV1 } from '@happier-dev/protocol/actions/decisionAuthority';
import { createActionExecutor, MachineRebootResultV1Schema } from '@happier-dev/protocol/actions';
import type { MachineAdminAccessV1 } from '@happier-dev/protocol/machines/adminAccessV1';
import { executeActionOperationActionV1 } from '@happier-dev/protocol/actions/executor/actionOperationActions';
import { ACTION_OPERATION_RPC_METHODS_V2 } from '@happier-dev/protocol/actions/operations/v1';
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
import { createTempDir, removeTempDir } from '@/testkit/fs/tempDir';
import { registerCapabilitiesHandlers } from './capabilities';
import { registerDaemonMachineRebootRpcHandler } from './daemonMachineReboot';

it.each(['acknowledged', 'acknowledgement lost', 'acknowledgement unreadable', 'administrator password'] as const)('dispatches one reviewed reboot when %s', async acknowledgement => {
  const target = { serverId: 'home', machineId: 'machine', installationId: 'installation', custodianAccountId: 'owner' };
  const request = { serverId: target.serverId, machineId: target.machineId, expectedInstallationId: target.installationId };
  const scope = { accountId: 'owner', machineId: target.machineId };
  const rebootCustodyDirectory = await createTempDir('happier-reboot-custody-');
  const openOperations = () => createHostActionOperationRuntime({
    machineId: target.machineId,
    custodyBinding: { serverId: target.serverId, installationId: target.installationId },
    resolveAccountId: async () => scope.accountId,
    rebootCustodyDirectory,
  });
  let operations = openOperations();
  let busy = false;
  let targetAvailable = true;
  let adminPolicy: MachineAdminAccessV1 = { version: 1, mode: 'preauthorized' };
  const openInventory = () => createManagedActivityInventory({ producers: [operations.activity, {
    read: () => ({ coverage: 'complete', items: busy
      ? [{ category: 'setup', ownerRef: 'different-operation', attribution: { kind: 'unknown' }, state: 'active' }] : [] }),
    subscribe: () => () => {},
  }] });
  let inventory = openInventory();
  let drain = createDaemonAdmissionDrain();
  const commands: string[][] = [];
  let acceptPassword = true;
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
    const privileged = async () => {
      if (launch.args.includes('-S')) {
        stderr.write('[happier-sudo-password:fixture-admin]\n');
        // The OS boundary consumes only the first frame. The real interpreter
        // receives the same stdin stream once the fake sudo authenticates.
        const password = await new Promise<string>(resolve => stdin.once('data', chunk => {
          stdin.pause();
          resolve(String(chunk));
        }));
        if (password !== 'fixture-password\n' || !acceptPassword) return 1;
      }
      return runMachineSetupEffectInternal(args, {
        stdin, stdout: effectOutput, platform: 'linux', readUid: () => 0,
        readNativeInit: async () => 'systemd\n',
        runNative: async command => {
          commands.push([command.executable, ...command.args]);
          if (acknowledgement === 'acknowledgement unreadable') {
            const dispatchFiles = await readdir(rebootCustodyDirectory);
            expect(dispatchFiles).toHaveLength(1);
            await writeFile(join(rebootCustodyDirectory, `${dispatchFiles[0]}.ack`), 'unreadable acknowledgement', { mode: 0o600 });
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      });
    };
    const settled = privileged().then(code => ({ code, signal: null })).finally(async () => {
      // The interpreter can queue its terminal record behind progress writes.
      // Drain the fake child's output before reporting its exit.
      effectOutput.end();
      try { await finished(effectOutput); }
      finally { stdout.end(); stderr.end(); }
    });
    return { stdin, stdout, stderr, settled, terminate: async () => { stdin.end(); } };
  };
  const createEffect = () => createMachineRebootAction({ target: () => targetAvailable ? target : null, inventory, admissionDrain: drain,
    nativeAdmission: createMachineNativeEffectAdmission(), readBootedAt: () => 1000, operations,
    captureElevation: () => ({
      installationId: target.installationId, installedCli: '/fixture/happier', spawn,
      readPolicy: async () => adminPolicy,
      observe: async () => ({ version: 1, observedAt: 1000, daemonUid: 1001, daemonUsername: 'fixture-daemon',
        daemonIdentity: 'nonRoot', rootEquivalentGroups: [], passwordlessSudoToRoot: 'allowed',
        managedDropIn: 'valid', tailscaledOperator: { authorization: 'unknown' } }),
    }),
  });
  let daemon = createActionExecutor({ machineReboot: createEffect() });
  const ingress: RpcHandlerContext = {
    signal: new AbortController().signal, callerAuthority: 'present_user',
    machineAdmission: { machineId: target.machineId, installationId: target.installationId,
      custodianAccountId: 'owner', actorAccountId: 'owner', role: 'manage', encryptionMode: 'e2ee' },
    verifyMachineAdmissionCurrent: async () => true,
  };
  const handlers: RpcHandlerMap = new Map();
  const registrar = { registerHandler(method: string, handler: NonNullable<ReturnType<RpcHandlerMap['get']>>) {
    handlers.set(method, handler);
  } };
  const registerReboot = () => registerDaemonMachineRebootRpcHandler(registrar, {
    machineId: target.machineId, observeExecution: operations.observeExecution,
    resolveActionExecutor: () => ({ execute: (id, input, context) => daemon.execute(id, input, {
      ...context, surface: 'ui', actionCaller: { kind: 'host' }, presentUserConfirmation: {
        // A correctly reviewed foreign request should still fail Machine admission.
        actionId: id, accountId: context?.runtimeAccountId, serverId: target.serverId,
        requestId: context?.actionRequestId,
        target: { kind: 'machine', machineId: target.machineId },
        inputDigest: computeActionInputApprovalDigestV1(id, input),
      },
    }) }),
  });
  registerReboot();
  const replaceRuntime = () => {
    inventory.dispose();
    operations = openOperations();
    inventory = openInventory();
    drain = createDaemonAdmissionDrain();
    daemon = createActionExecutor({ machineReboot: createEffect() });
    registerReboot();
  };
  registerCapabilitiesHandlers(registrar);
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
    const attended = { ...request, attendInApp: true };
    const completeAttendedReboot = async () => {
      const waitForQuestion = async (requestId: string) => {
        const observe = () => {
          const operation = operations.store.findByRequestIdentity(scope, 'machines.reboot', requestId);
          const target = operation?.domainRef;
          if (operation && target?.kind === 'machineReboot' && target.task?.prompt) return { operation, target, task: target.task };
          if (operation?.state === 'failed' || operation?.state === 'cancelled') throw new Error('Reboot settled before publishing its question');
        };
        return new Promise<NonNullable<ReturnType<typeof observe>>>((resolve, reject) => {
          const inspect = () => {
            try {
              const question = observe();
              if (question) { release(); resolve(question); }
            } catch (error) { release(); reject(error); }
          };
          const release = operations.store.subscribe(inspect);
          inspect();
        });
      };
      const answer = async (question: Awaited<ReturnType<typeof waitForQuestion>>, responseContext = ingress,
        changes: Partial<{ taskId: string; installationId: string }> = {}) =>
        executeActionOperationActionV1({
          actionId: 'action.operations.task.respond',
          input: { serverId: target.serverId, machineId: target.machineId, operationId: question.operation.operationId,
            taskId: question.task.id, prompt: question.task.prompt, installationId: question.target.installationId, answer: { password: 'fixture-password' }, ...changes },
          transport: async call => {
            if (call.method === ACTION_OPERATION_RPC_METHODS_V2.get) return operations.handlers.getV2(call.payload, ingress);
            expect(call).toMatchObject({ machineId: target.machineId, serverId: target.serverId,
              method: RPC_METHODS.CAPABILITIES_INVOKE, requireEncryptedPayload: true, expectedInstallationId: target.installationId });
            return handlers.get(call.method)!(call.payload, responseContext);
          },
        });

      receivingIngress = { ...ingress, machineAdmission: { ...ingress.machineAdmission!, encryptionMode: 'plain' } };
      await expect(invoke(attended, 'unencrypted-attendance')).resolves.toMatchObject({ ok: false, errorCode: 'needs_attendance' });
      receivingIngress = ingress;
      const cancelled = invoke(attended, 'cancelled-reboot');
      const pending = await waitForQuestion('cancelled-reboot');
      expect(pending.target).toMatchObject({ serverId: target.serverId, machineId: target.machineId, installationId: target.installationId,
        task: { prompt: { kind: 'sudo.password', adminUsername: 'fixture-admin' } } });
      expect(drain.isQuiescing()).toBe(true);
      await expect(answer(pending, ingress, { installationId: 'different-installation' })).resolves.toMatchObject({ ok: false });
      await expect(answer(pending, ingress, { taskId: 'different-task' })).resolves.toMatchObject({ ok: false });
      await expect(answer(pending, { ...ingress, machineAdmission: { ...ingress.machineAdmission!, installationId: 'different-installation' } }))
        .resolves.toMatchObject({ ok: false });
      const responseRpc = handlers.get(RPC_METHODS.CAPABILITIES_INVOKE)!;
      await expect(responseRpc({ id: 'tool.systemTasks', method: 'respond', params: {
        taskId: pending.task.id, expectedPromptKind: 'sudo.password', expectedPromptId: 'different-operation',
        answer: { password: 'fixture-password' },
      } }, ingress)).resolves.toMatchObject({ ok: false });
      await expect(answer(pending, { ...ingress, callerAuthority: 'account_automation' })).resolves.toMatchObject({ ok: false });
      expect(commands).toEqual([]);
      const verifying = Promise.withResolvers<void>();
      const continueVerification = Promise.withResolvers<void>();
      const racingAnswer = answer(pending, { ...ingress, verifyMachineAdmissionCurrent: async () => {
        verifying.resolve();
        await continueVerification.promise;
        return true;
      } });
      try {
        await Promise.race([
          verifying.promise,
          racingAnswer.then(() => { throw new Error('The answer settled before reaching Machine admission verification'); }),
        ]);
        await expect(operations.handlers.cancel({ operationId: pending.operation.operationId }, ingress)).resolves.toMatchObject({ kind: 'requested' });
      } finally { continueVerification.resolve(); }
      await expect(racingAnswer).resolves.toMatchObject({ ok: false });
      await expect(cancelled).resolves.toMatchObject({ ok: false, errorCode: 'cancelled' });
      await expect(answer(pending)).resolves.toMatchObject({ ok: false });
      expect(drain.isQuiescing()).toBe(false);

      acceptPassword = false;
      const refused = invoke(attended, 'refused-password');
      await expect(answer(await waitForQuestion('refused-password'))).resolves.toEqual({ kind: 'answered' });
      await expect(refused).resolves.toMatchObject({ ok: false, errorCode: 'denied' });
      acceptPassword = true;
      expect(commands).toEqual([]);
      expect(drain.isQuiescing()).toBe(false);

      const accepted = invoke(attended);
      await expect(answer(await waitForQuestion('reboot-request'))).resolves.toEqual({ kind: 'answered' });
      return await accepted;
    };
    const attendance = acknowledgement === 'administrator password';
    if (!attendance) adminPolicy = { version: 1, mode: 'preauthorized' };
    expect(commands).toEqual([]);
    expect(drain.isQuiescing()).toBe(false);
    const receipt = await (attendance ? completeAttendedReboot() : invoke());
    if (acknowledgement === 'acknowledgement lost' || acknowledgement === 'acknowledgement unreadable') {
      expect(droppedAcknowledgements).toBe(acknowledgement === 'acknowledgement lost' ? 1 : 0);
      expect(receipt).toMatchObject({ ok: false, errorCode: 'action_outcome_unknown' });
      const retained = operations.store.findByRequestIdentity(scope, 'machines.reboot', 'reboot-request');
      if (!retained) throw new Error('Missing retained reboot operation');
      expect(drain.isQuiescing()).toBe(true);
      await expect(invoke()).resolves.toMatchObject({ ok: false, errorCode: 'action_outcome_unknown' });
      expect(operations.store.findByRequestIdentity(scope, 'machines.reboot', 'reboot-request')?.operationId)
        .toBe(retained.operationId);
      await expect(operations.handlers.getV2({ operationId: retained.operationId }, ingress)).resolves.toMatchObject({
        kind: 'found', operation: { state: 'running', cancellation: 'unsupported',
          domainRef: { kind: 'machineReboot', basis: { bootedAt: 1000, dispatchStarted: true } },
          observation: { kind: 'outcome_uncertain', code: 'action_outcome_unknown' },
        },
      });
      replaceRuntime();
      await expect(invoke()).resolves.toEqual(receipt);
      await expect(operations.handlers.getV2({ operationId: retained.operationId }, ingress)).resolves.toMatchObject({
        kind: 'found', operation: { observation: { kind: 'outcome_uncertain', code: 'action_outcome_unknown' } },
      });
      await expect(invoke({ ...request, attendInApp: true })).resolves.toMatchObject({
        ok: false, errorCode: 'action_request_input_conflict',
      });
      expect(commands).toEqual([['systemctl', '--no-block', 'reboot']]);
      return;
    }
    expect(receipt).toMatchObject({ kind: 'accepted', operation: { operationId: expect.any(String) }, bootedAt: 1000 });
    const result = MachineRebootResultV1Schema.parse(receipt);
    if (result.kind !== 'accepted') throw new Error('Missing accepted reboot receipt');
    const { operationId } = result.operation;
    const observation = await operations.handlers.getV2({ operationId }, ingress);
    expect(observation).toMatchObject({ kind: 'found', operation: { state: 'succeeded', cancellation: 'unsupported',
      domainRef: { kind: 'machineReboot', machineId: target.machineId, installationId: target.installationId,
        basis: { bootedAt: 1000, dispatchStarted: true } },
      result: receipt,
    } });
    const legacy = await operations.handlers.get({ operationId }, ingress);
    expect(legacy).toMatchObject({ kind: 'found', operation: { state: 'succeeded', result: receipt } });
    expect(legacy).not.toHaveProperty('operation.domainRef');
    expect(drain.isQuiescing()).toBe(true);
    await expect(invoke(attendance ? attended : request)).resolves.toEqual(receipt);
    replaceRuntime();
    receivingIngress = { ...ingress, machineAdmission: { ...ingress.machineAdmission!, role: 'use' } };
    await expect(invoke(attendance ? attended : request)).resolves.toMatchObject({
      ok: false, errorCode: 'machine_admission_required',
    });
    receivingIngress = ingress;
    await expect(invoke(attendance ? attended : request)).resolves.toEqual(receipt);
    await expect(operations.handlers.getV2({ operationId }, ingress)).resolves.toMatchObject({
      kind: 'found', operation: { state: 'succeeded', result: receipt },
    });
    expect(commands).toEqual([['systemctl', '--no-block', 'reboot']]);
  } finally {
    inventory.dispose();
    await removeTempDir(rebootCustodyDirectory);
  }
});
