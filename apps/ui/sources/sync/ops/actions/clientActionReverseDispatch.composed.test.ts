import * as React from 'react';
import type { Socket } from 'socket.io-client';
import { SOCKET_RPC_EVENTS } from '@happier-dev/protocol/socketRpc';
import { MACHINE_PLAIN_DATA_KEY_MARKER } from '@happier-dev/protocol/machines/machineStoredContent';
import { ScopeActionOutputSchemas } from '@happier-dev/protocol/actions/scopeActionFamily';
import { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActionExecutor, type ActionExecutorDeps, RPC_METHODS, UiActionDispatchRequestV1Schema, ActionIdSchema, tryWriteServerEnabledBitInPlace } from '@happier-dev/protocol';
import { createRootLayoutFeaturesResponse } from '@/dev/testkit/fixtures/featureFixtures';
import { SessionAuthoringOpenResultV1Schema } from '@happier-dev/protocol/plugins/ui';
import { SessionResumeRequestV1Schema } from '@happier-dev/protocol/sessions/control/sessionResumeRequestV1';
import { createHomeGovernanceHarness, installHomeGovernanceBoundaries } from '@/dev/testkit/harness/homeGovernanceHarness';
import { configureConnectedServerSocketBoundary, installDisconnectedServerSocketBoundary, restoreServerAccountForTest } from '@/dev/testkit/harness/serverAccountConnectionHarness';
import { loadSyncSingletonForTests } from '@/dev/testkit/harness/syncSingletonLoader';
import { standardCleanup } from '@/dev/testkit/cleanup/standardCleanup';
import { createMachineFixture, createPlainMachineRowFixture } from '@/dev/testkit/fixtures/machineFixtures';
import { createSessionFixture, createPlainSessionCurrentProjectionRecordFixture } from '@/dev/testkit/fixtures/sessionFixtures';
import { buildSessionDetailAccessProjectionQuery } from '@/sync/api/session/sessionDetailAccessProjection';
import { SessionMetadataTuplePatchV1Schema, SessionMetadataTuplePatchSuccessV1Schema } from '@happier-dev/protocol/sessions/metadata/sessionMetadataSchemasV1';
import { voiceSettingsParse } from '@/sync/domains/settings/voiceSettings';
import { voiceSessionBindingStore } from '@/voice/binding/voiceConversationBindingStore';
import { createLocalConversationVoiceAdapter } from '@/voice/adapters/localConversation/localConversationAdapter';
import { getVoiceAdapterRegistry, registerVoiceAdapters } from '@/voice/session/voiceAdapterRegistry';
import { VOICE_AGENT_GLOBAL_SESSION_ID } from '@/voice/agent/voiceAgentGlobalSessionId';
import { renderScreen } from '@/dev/testkit/render/renderScreen';
import { API_TOKEN_FULL_GRANT_V1 } from '@happier-dev/protocol/auth/apiTokenGrant';
import { getActionSpec } from '@happier-dev/protocol/actions/actionSpecs';
import { ActionsSettingsV1Schema } from '@happier-dev/protocol/actions/actionSettings';
import type { CurrentUiContextReader } from '@/components/appShell/currentUiContext/CurrentUiContextProvider';
import type { PluginUiContributionOriginV1 } from '@/sync/domains/plugins/ui/projectionOrigins';
import { createSessionReadBatchHttpBoundary } from '@/dev/testkit/harness/sessionReadBatchHttpBoundary';
import { createSessionMetadataHttpBoundary } from '@/dev/testkit/harness/sessionMetadataHttpBoundary';
import { createEmptyAccountBootstrapHttpResponse } from '@/dev/testkit/fixtures/accountBootstrapHttpBoundary';
import type { ApprovalRequest } from '@happier-dev/protocol/approvals/approvalRequestV1';

const navigation = vi.hoisted(() => ({ push: vi.fn(), segments: [] as string[], sessionId: '' }));
// The cross-package daemon dispatcher can import Socket before the UI installs
// its transport; every consumer must retain the same canonical boundary.
vi.mock('socket.io-client', async (importOriginal) =>
  (await import('@/dev/testkit/harness/serverAccountConnectionHarness')).createSocketIoClientBoundary(importOriginal));
vi.mock('expo-router', async () => {
  const { createExpoRouterMock } = await import('@/dev/testkit/mocks/router');
  return createExpoRouterMock({ router: navigation, segments: () => navigation.segments,
    params: () => navigation.sessionId ? { id: navigation.sessionId } : {} }).module;
});

const clientSockets: Socket[] = [];
let answerDaemonRpc: (method: string, params: unknown, serverUrl: string | undefined) => unknown;
installDisconnectedServerSocketBoundary((socket, serverUrl) => {
  clientSockets.push(socket);
  // The real scoped-RPC pool can retain a socket across test Account restores.
  // This Home accepts every dial; individual daemon methods answer below.
  configureConnectedServerSocketBoundary(socket);
  socket.timeout = vi.fn<typeof socket.timeout>(() => socket);
  // Retain real Socket listeners for the reverse receiver above; only the
  // external daemon's outgoing RPC acknowledgement is synthetic.
  socket.emitWithAck = vi.fn<typeof socket.emitWithAck>(async (event, payload: unknown) => {
    if (event !== SOCKET_RPC_EVENTS.CALL) return { v: 1, ok: true, admittedSessionIds: [] };
    if (!payload || typeof payload !== 'object' || !('method' in payload)
      || typeof payload.method !== 'string' || !('params' in payload)) throw new Error('Malformed daemon RPC');
    return { ok: true, result: await answerDaemonRpc(payload.method, payload.params, serverUrl) };
  });
});
const homes = createHomeGovernanceHarness();
installHomeGovernanceBoundaries(homes);
const { storage } = await import('@/sync/domains/state/storage');
const { apiSocket } = await import('@/sync/api/session/apiSocket');
await loadSyncSingletonForTests();
const { createFindSurfaceRegistry } = await import('@/keyboard/findSurfaceRegistry');
const { registerFindActionRuntime } = await import('@/keyboard/findActionRuntime');
const { registerPendingNavigationRuntime } = await import('@/activity/source/pendingNavigationRuntime');
const { registerMountedWorkspaceAction } = await import('@/components/appShell/workspace/workspaceActionRuntime');
const { createWorkspaceState, createWorkspaceEmptyTab } = await import('@/components/appShell/workspace/workspaceState');
const { projectWorkspaceTabsList } = await import('@/components/appShell/workspace/workspaceActions');
const { createClientActionReverseDispatcher } = await import('../../../../../cli/src/session/actions/clientActionReverseDispatch');
const { listNewSessionDraftProjections } = await import('@/sync/ops/sessionDrafts/sessionDraftRepository');
const { readNewSessionDraftProjectionFromRepository } = await import('@/components/sessions/composer/newSessionDraftRepositoryAdapter');
const { createUiClientActionReverseHandler } = await import('./clientActionReverseDispatch');
const { createDefaultActionExecutor } = await import('./defaultActionExecutor');
const { clearMachineRequestReachabilityForTest } = await import('@/sync/domains/machines/reachability/machineReachability');
const releases: (() => void)[] = [];
const fixtureHomeId = 'srv_reverse';
let serverId: string;
let connection: Awaited<ReturnType<typeof restoreServerAccountForTest>> | null = null;
beforeEach(async () => {
  navigation.segments = [];
  navigation.sessionId = '';
  clientSockets.length = 0;
  answerDaemonRpc = () => { throw Object.assign(new Error('RPC method not available'), { code: 'RPC_METHOD_NOT_AVAILABLE' }); };
  await homes.reset();
  serverId = await homes.addHome({ name: 'Home', serverUrl: 'https://relay.test', serverIdentityId: fixtureHomeId, accountId: 'relay-account' });
  // Let the real Sync bootstrap settle against the same external Session facts
  // used by the tests; an unclaimed active census is not an older Home here.
  const sessions = createSessionMetadataHttpBoundary(() => Object.fromEntries(
    Object.entries(storage.getState().sessions).filter(([, session]) => session.serverId === serverId)));
  for (const path of ['/v2/sessions', '/v2/sessions/active', '/v2/session-organization']) {
    homes.answer(serverId, `GET ${path}`, { select: async () => {
      const response = sessions.handle(new URL(path, 'https://relay.test'));
      if (!response) throw new Error(`Missing Session bootstrap fixture: ${path}`);
      return { status: response.status, body: await response.json() };
    } });
  }
  homes.answer(serverId, 'GET /v2/sessions/metadata-upgrades', { select: async () => {
    const response = createEmptyAccountBootstrapHttpResponse('/v2/sessions/metadata-upgrades');
    if (!response) throw new Error('Missing metadata-upgrade bootstrap fixture');
    return { body: await response.json() };
  } });
  connection = await restoreServerAccountForTest({ serverUrl: 'https://relay.test', serverIdentityId: fixtureHomeId,
    accountId: 'relay-account', request: homes.request });
  installHomeGovernanceBoundaries(homes);
  const features = createRootLayoutFeaturesResponse();
  if (!tryWriteServerEnabledBitInPlace(features, 'sessions.following', true)) throw new Error('Following feature is undeclared');
  homes.answer(serverId, '/v1/features', { body: features });
  homes.answer(serverId, '/v1/features/authenticated', { body: features });
  const { primeServerFeaturesSnapshot } = await import('@/sync/api/capabilities/serverFeaturesClient');
  primeServerFeaturesSnapshot({ serverId, snapshot: { status: 'ready', features } });
  storage.setState({ settings: { ...storage.getState().settings, actionsSettingsV1: ActionsSettingsV1Schema.parse({ v: 1 }) } });
  // Restoring the Account withdraws its Machines' presence as module state; each test seeds its own Machines as live.
  clearMachineRequestReachabilityForTest();
});
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  standardCleanup();
  if (connection) { await connection.dispose(); connection = null; installHomeGovernanceBoundaries(homes); }
});

describe('admitted app Actions and daemon-to-app continuations', () => {
  it('delivers the admitted Machine setup Actions to the Account App and returns typed refusals', async () => {
    const { createCliActionExecutorHarness } = await import('../../../../../cli/src/session/actions/createCliActionExecutorHarness');
    const { selectRpcTarget } = await import('../../../../../server/sources/app/api/socket/rpc/rpcTargetSelection');
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const { createManualSystemTaskRunner } = await import('@/dev/testkit/harness/manualSystemTaskRunner');
    const runnerRuntime = await import('@/components/systemTasks/systemTasksRuntime');
    const { publishLocalDaemonStatus } = await import('@/components/settings/machines/localControl/localDaemonSharedState');
    const { readLocalDaemonStatusData } = await import('@/components/settings/machines/localControl/useLocalDaemonControl');
    const { discardMachineAddFlowDraft, readMachineAddFlowDraft } = await import('@/components/machines/add/machineAddFlowStore');
    const { beginMachineAddWatch } = await import('@/components/machines/add/machineAddTaskLifetime');
    const { ManagedMachineV1Schema } = await import('@happier-dev/protocol/machines/managed/managedMachineV1');
    const { managedMachineActionEndpointPathV1 } = await import('@happier-dev/protocol/machines/managed/actionsV1');
    const { ACTION_OPERATION_RPC_METHODS_V2, ActionOperationGetV1ResponseSchema, ActionOperationSnapshotV1Schema } = await import('@happier-dev/protocol/actions/operations/v1');
    const { createBlockingApprovalCoordinator } = await import('@happier-dev/protocol/actions/blockingApprovalCoordinator');
    const { computeActionInputApprovalDigestV1 } = await import('@happier-dev/protocol/actions/decisionAuthority');
    const { resolveHomeTargetFromDescriptor } = await import('@happier-dev/cli-common/homeTarget');
    const { runManagedMachineEnrollment } = await import('../../../../../cli/src/machines/managed/enrollment');
    const { getLiveSystemTasksRunnerAdapter } = await import('../../../../../cli/src/capabilities/systemTasks/liveSystemTasksRunner');
    const { createCapabilitiesService } = await import('../../../../../cli/src/capabilities/service');
    const { createSystemTasksCapability } = await import('../../../../../cli/src/capabilities/registry/toolSystemTasks');
    const { runMachineSetupEffectInternal } = await import('../../../../../cli/src/machines/setup/effectInternal');
    const { Readable, Writable } = await import('node:stream');
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const controllerRpc = await import('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc');

    const accountId = 'relay-account';
    const homeId = fixtureHomeId;
    const controller = { machineId: 'controller', installationId: 'installation' };
    const provider = { pluginId: 'custom.provisioner', localId: 'native' };
    const resource = { contributionRef: provider, schemaVersion: 1, value: { resourceId: 'guest' } };
    const bootstrapCredentialRef = { kind: 'shared_resource', resourceId: 'ssh-fixture-key' } as const;
    const machine = ManagedMachineV1Schema.parse({ bootstrapCredentialRef, id: 'managed', homeId, custodianAccountId: accountId, controller, resource,
      launch: { provider, schemaVersion: 1, name: 'Guest', choices: {} }, allocation: 'bound', creationState: 'active',
      desired: 'start', desiredWhen: 'now', intentRevision: 1, retention: { kind: 'until-delete' }, wakeOnAcceptedMessage: false });
    homes.answer(serverId, `POST ${managedMachineActionEndpointPathV1('machines.managed.get')}`, { body: machine });
    const prompt = { kind: 'auth.approveRemoteProvisioning', message: 'Approve sign-in?' } as const;
    let snapshot = ActionOperationSnapshotV1Schema.parse({ version: 1, operationId: 'operation', revision: 1,
      actionId: 'machines.managed.bootstrap.retry', state: 'running', title: 'Install guest', createdAt: 1,
      scope: { accountId, machineId: controller.machineId }, cancellation: 'supported',
      domainRef: { kind: 'managedMachine', id: machine.id, controller, resource,
        bootstrapTask: { id: 'task', taskKind: 'remote.ssh.bootstrapMachine.v1', prompt } } });
    let installerAvailable = false;
    const installer = getLiveSystemTasksRunnerAdapter();
    const capabilities = createCapabilitiesService({
      capabilities: [createSystemTasksCapability(installer)], checklists: {}, buildContext: async () => ({ cliSnapshot: null }),
    });
    let adminTaskId = '';
    let administratorRefusalCode: string | undefined;
    let sshInstaller: typeof installer | undefined;
    let sshResponses = 0;
    const rpc = vi.spyOn(controllerRpc, 'machineRpcWithServerScope').mockImplementation(async params => {
      if (params.method === ACTION_OPERATION_RPC_METHODS_V2.get) {
        return (installerAvailable ? { kind: 'found', operation: snapshot } : { kind: 'not_found' }) as never;
      }
      if (params.method === RPC_METHODS.CAPABILITIES_INVOKE) {
        const request = params.payload as { method: 'poll' | 'respond'; params: Record<string, unknown> };
        if (request.params.taskId === adminTaskId) {
          const result = await capabilities.invoke({ id: 'tool.systemTasks', method: request.method, params: request.params });
          if (!result.ok) administratorRefusalCode = result.error.code;
          return result as never;
        }
        if (!sshInstaller) return { ok: true, result: { ok: true } } as never;
        if (request.method === 'respond') sshResponses++;
        if (request.method === 'poll') return { ok: true, result: await sshInstaller.poll(request.params) } as never;
        await sshInstaller.respond(request.params);
        return { ok: true, result: { ok: true } } as never;
      }
      throw new Error(`Unexpected controller RPC ${params.method}`);
    });
    const manual = createManualSystemTaskRunner();
    const unavailable = createManualSystemTaskRunner('unavailable');
    const runner = vi.spyOn(runnerRuntime, 'getSystemTasksRunner').mockReturnValue(unavailable.runner);
    releases.push(() => { rpc.mockRestore(); runner.mockRestore(); discardMachineAddFlowDraft(); });
    discardMachineAddFlowDraft();
    const appMachine = createMachineFixture({ id: 'setup-action-machine', activeAt: Date.now(),
      storageMode: 'plain', dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER });
    storage.setState({ machineListByServerId: { [serverId]: [] } });
    beginMachineAddWatch(serverId, 'anotherComputer');
    storage.setState(state => ({ profile: { ...state.profile!, id: accountId },
      machines: { [appMachine.id]: appMachine }, machineListByServerId: { [serverId]: [appMachine] } }));
    const status = readLocalDaemonStatusData({ protocolVersion: 1, taskId: 'status', ok: true, data: { serviceInstalled: false } });
    if (!status) throw new Error('Missing native status fixture');
    publishLocalDaemonStatus(manual.runner, status);

    const socket = clientSockets.slice().reverse().find(candidate => candidate.listeners(SOCKET_RPC_EVENTS.REQUEST).length > 0);
    if (!socket) throw new Error('Account reverse receiver absent');
    const registered = new Set<string>();
    const emit = vi.spyOn(socket, 'emit').mockImplementation((event, ...args) => {
      const payload: unknown = args[0];
      if (payload && typeof payload === 'object' && 'method' in payload && typeof payload.method === 'string') {
        if (event === SOCKET_RPC_EVENTS.REGISTER) registered.add(payload.method);
        if (event === SOCKET_RPC_EVENTS.UNREGISTER) registered.delete(payload.method);
      }
      return socket;
    });
    releases.push(() => emit.mockRestore());
    const receiver = { id: 'setup-app', timeout: () => ({ emitWithAck: async (_event: string, payload: unknown) =>
      await new Promise<unknown>(resolve => {
        for (const receive of socket.listeners(SOCKET_RPC_EVENTS.REQUEST)) receive(payload, resolve);
      }) }) };
    const reverse = createClientActionReverseDispatcher(() => ({
      hasConnectedClientRpcHandler: method => registered.has(`${appMachine.id}:${method}`),
      callConnectedClientRpc: async (method, payload, options) => {
        expect(method).toBe(RPC_METHODS.UI_ACTION_EXECUTE);
        const qualifiedMethod = `${appMachine.id}:${method}`;
        const selection = selectRpcTarget({ targets: registered.has(qualifiedMethod) ? [receiver] : [], answeringClient: options.answeringClient });
        if (selection.type !== 'target') return { ok: false, errorCode: 'RPC_CLIENT_NOT_AVAILABLE' };
        options.onIssued();
        return { ok: true, result: await selection.target.timeout(0).emitWithAck(SOCKET_RPC_EVENTS.REQUEST,
          { method: qualifiedMethod, params: JSON.parse(JSON.stringify(payload)) }) };
      },
    }));
    const approvals = createBlockingApprovalCoordinator();
    const approvalRecords: ApprovalRequest[] = [];
    const observations: unknown[] = [];
    const { executor } = createCliActionExecutorHarness({ token: 'fixture', sessionId: '', mode: 'plain', ctx: null }, {
      clientActionExecute: reverse,
      approvalsCreate: async ({ request }) => { approvalRecords.push(request); return { artifactId: 'administrator-answer' }; },
      approvalsGet: async () => approvalRecords.at(-1) ?? null,
      approvalsUpdate: async ({ request }) => { approvalRecords.push(request); return { ok: true }; },
      approvalsWaitForDecision: approvals.waitForDecision,
      isApprovalExecutionOriginCurrent: async () => true,
      observeActionExecution: observation => { observations.push(observation); },
    });
    releases.push(() => approvals.dispose());
    const context = { surface: 'mcp', authority: 'account_automation', defaultSessionId: 'background-agent-session',
      bypassApprovals: true } as const;
    const answer = { serverId, homeId, managedId: machine.id, operationId: snapshot.operationId, taskId: 'task',
      purpose: 'approve', prompt, approved: false } as const;

    await expect(executor.execute('machines.managed.bootstrap.respond', answer, context))
      .resolves.toMatchObject({ ok: false, errorCode: 'unavailable', error: 'noClient' });
    await expect(executor.execute('machines.add.local.start', { serverId }, context))
      .resolves.toMatchObject({ ok: false, errorCode: 'unavailable', error: 'noClient' });
    const runtime = await renderScreen(React.createElement(ClientActionReverseRuntime));
    try {
      expect(registered.has(`${appMachine.id}:${RPC_METHODS.UI_ACTION_EXECUTE}`)).toBe(true);
      await expect(executor.execute('machines.add.local.start', { serverId }, context))
        .resolves.toMatchObject({ ok: false, errorCode: 'machine_enroll_unavailable' });
      await expect(executor.execute('machines.managed.bootstrap.respond', answer, context))
        .resolves.toMatchObject({ ok: false, errorCode: 'no_prompt' });
      installerAvailable = true;
      await expect(executor.execute('machines.managed.bootstrap.respond', { ...answer, prompt: { ...prompt, message: 'Earlier question' } }, context))
        .resolves.toMatchObject({ ok: false, errorCode: 'no_prompt' });
      expect(rpc.mock.calls.some(([request]) => request.method === RPC_METHODS.CAPABILITIES_INVOKE)).toBe(false);
      await expect(executor.execute('machines.managed.bootstrap.respond', answer, context))
        .resolves.toEqual({ ok: true, result: { taskId: 'task' } });
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ machineId: controller.machineId, method: RPC_METHODS.CAPABILITIES_INVOKE,
        payload: { id: 'tool.systemTasks', method: 'respond', params: { taskId: 'task', expectedPromptKind: prompt.kind, answer: { approved: false } } } }));

      const password = 'one-use administrator fixture password';
      const username = 'fixture-admin';
      const nativeWrites: string[] = [];
      const published: unknown[] = [];
      const effectOutput: string[] = [];
      let accountPresent = false;
      let accountUid = 1100;
      let guestVerifier: string | undefined;
      const authRequests: string[] = [];
      const payloadRoot = await mkdtemp(join(tmpdir(), 'managed-administrator-action-'));
      const abortEnrollment = new AbortController();
      const previousPayloadRoot = process.env.HAPPIER_FIRST_PARTY_REMOTE_CLI_PAYLOAD_ROOT;
      releases.push(() => {
        if (previousPayloadRoot === undefined) delete process.env.HAPPIER_FIRST_PARTY_REMOTE_CLI_PAYLOAD_ROOT;
        else process.env.HAPPIER_FIRST_PARTY_REMOTE_CLI_PAYLOAD_ROOT = previousPayloadRoot;
      });
      try {
        await writeFile(join(payloadRoot, 'happier'), '#!/bin/sh\n');
        process.env.HAPPIER_FIRST_PARTY_REMOTE_CLI_PAYLOAD_ROOT = payloadRoot;
        const enrollmentMachine = ManagedMachineV1Schema.parse({ ...machine, enrollmentIdentity: {
          kind: 'dedicatedDaemonUser', role: 'server', username: 'happier', serviceMode: 'user',
          adminAccessAtCreation: 'ask', administrator: { username },
        } });
        const startEnrollment = (operationId: string) => runManagedMachineEnrollment({
          correlation: { homeId, managedId: machine.id, requestId: 'creation', controller, resource, expectedIntentRevision: machine.intentRevision },
          target: resolveHomeTargetFromDescriptor({ descriptor: { v: 1, homeServerIdentityId: homeId,
            canonicalServerUrl: 'https://relay.test', revision: 1, endpoints: [{ kind: 'https', url: 'https://relay.test' }] },
            authority: 'trusted_enrollment' }),
          carrier: { kind: 'native', transport: { contributionRef: provider, schemaVersion: 1 } },
          operationId, channel: 'stable', signal: abortEnrollment.signal,
          onTask: ({ taskId }) => { adminTaskId = taskId; },
          onPrompt: question => {
            snapshot = ActionOperationSnapshotV1Schema.parse({ ...snapshot, revision: snapshot.revision + 1, domainRef: {
              kind: 'managedMachine', id: machine.id, controller, resource,
              bootstrapTask: { id: adminTaskId, taskKind: 'remote.ssh.bootstrapMachine.v1', ...(question ? { prompt: question } : {}) },
            } });
            published.push(snapshot);
          },
        }, {
          readCurrentManagedRow: async () => enrollmentMachine,
          native: {
            putFile: async () => {},
            exec: async ({ command, input, signal }) => {
              if (command.startsWith('uname -s;')) return { status: 0, stdout: 'Linux\nx86_64\n/home/guest\n', stderr: '' };
              if (command.includes("'auth' 'request'")) authRequests.push(operationId);
              if (!command.includes('machine effect-internal')) return { status: 0, stdout: '', stderr: '' };
              if (!input) throw new Error('Guest effect requires its private stdin');
              expect(command).not.toContain(password);
              let stdout = '';
              const status = await runMachineSetupEffectInternal([`--operation-id=${operationId}`], {
                stdin: Readable.from([Buffer.from(input)]),
                stdout: new Writable({ write(chunk, _encoding, done) { stdout += String(chunk); done(); } }),
                platform: 'linux', readUid: () => 0, signal,
                runNative: async command => {
                  const ok = (value = '') => ({ code: 0, stdout: value, stderr: '' });
                  if (command.executable === 'getent') return accountPresent ? ok(`${username}:x:${accountUid}:${accountUid}::/home/admin:/bin/sh\n`)
                    : { code: 2, stdout: '', stderr: '' };
                  if (command.executable === 'passwd') return ok(`${username} ${guestVerifier ? 'P' : 'L'} 2026-01-01 0 99999 7 -1\n`);
                  if (command.executable === 'useradd') { nativeWrites.push('useradd'); accountPresent = true; return ok(); }
                  if (command.executable === '/usr/sbin/chpasswd') {
                    nativeWrites.push('chpasswd');
                    expect(command.args).toEqual([]);
                    expect(Buffer.from(command.inputBytes!).toString() === `${username}:${password}\n`).toBe(true);
                    // The OS stops before installing the verifier, after the real effect created the account.
                    return { code: 1, stdout: '', stderr: password };
                  }
                  throw new Error(`Unexpected guest OS command ${command.executable}`);
                },
              });
              effectOutput.push(stdout);
              return { status, stdout, stderr: '' };
            },
          },
        });
        const enrollment = startEnrollment(snapshot.operationId);
        void enrollment.catch(() => {});
        await vi.waitFor(async () => {
          expect(adminTaskId).not.toBe('');
          expect(await installer.poll({ taskId: adminTaskId, cursor: 0 })).toMatchObject({ pendingPrompt: { kind: 'administrator.establish' } });
        }, { timeout: 20_000 });
        const prompt = snapshot.domainRef?.kind === 'managedMachine' ? snapshot.domainRef.bootstrapTask?.prompt : undefined;
        if (!prompt || !('promptId' in prompt) || typeof prompt.promptId !== 'string') throw new Error('Administrator prompt identity missing');
        expect(prompt).toMatchObject({ kind: 'administrator.establish', administratorUsername: username });
        const input = { serverId, homeId, managedId: machine.id, operationId: snapshot.operationId, purpose: 'establish',
          taskId: adminTaskId, promptId: prompt.promptId, password } as const;
        await expect(executor.execute('machines.managed.bootstrap.respond', { ...input, promptId: 'stale-question' }, context))
          .resolves.toMatchObject({ ok: false, errorCode: 'no_prompt' });
        expect(administratorRefusalCode).toBe('no_prompt');
        expect(await installer.poll({ taskId: adminTaskId, cursor: 0 })).toMatchObject({
          pendingPrompt: { kind: 'administrator.establish', data: { promptId: prompt.promptId } },
        });
        expect(effectOutput).toHaveLength(1);
        expect(nativeWrites).toEqual([]);

        const pending = executor.execute('machines.managed.bootstrap.respond', input, {
          ...context, bypassApprovals: false, serverId, actionCaller: { kind: 'host' },
          actionRequestId: 'administrator-answer-request', defaultSessionMachineId: controller.machineId,
        });
        void pending.catch(() => {});
        await vi.waitFor(() => expect(approvals.getLiveWaiterCount('administrator-answer')).toBe(1));
        const request = approvalRecords.at(-1);
        if (!request) throw new Error('Administrator approval was not retained');
        expect(request.actionArgs).toMatchObject({ purpose: 'establish', promptId: prompt.promptId });
        expect(request.actionArgs).not.toHaveProperty('password');
        expect(request).toMatchObject({ requestInputDigest: computeActionInputApprovalDigestV1(
          'machines.managed.bootstrap.respond', request.actionArgs) });
        expect(nativeWrites).toEqual([]);
        await expect(approvals.resolveBlockingDecision({ artifactId: 'administrator-answer', request,
          decision: 'approve', decisionAuthority: 'present_user' })).resolves.toEqual({ resolved: true });
        await expect(pending).resolves.toEqual({ ok: true, result: { taskId: adminTaskId } });
        await expect(enrollment).rejects.toMatchObject({ code: 'action_outcome_unknown' });
        expect(accountPresent).toBe(true);
        expect(guestVerifier).toBeUndefined();
        const interruptedTask = await installer.poll({ taskId: adminTaskId, cursor: 0 });

        await expect(startEnrollment('locked-retry')).rejects.toMatchObject({ code: 'administrator_account_locked' });
        const lockedTask = await installer.poll({ taskId: adminTaskId, cursor: 0 });
        expect(published.at(-1)).not.toHaveProperty('domainRef.bootstrapTask.prompt');
        expect(nativeWrites).toEqual(['useradd', 'chpasswd']);
        expect(authRequests).toEqual([]);

        // Model the operator setting a password at the retained guest console.
        guestVerifier = 'operator-installed-verifier';
        // The fixture stops at the next auth command once the guest CHECK accepts the account.
        await expect(startEnrollment('recovered-retry')).rejects.toMatchObject({ code: 'invalid_cli_response' });
        expect(guestVerifier).toBe('operator-installed-verifier');
        const recoveredTask = await installer.poll({ taskId: adminTaskId, cursor: 0 });

        // A different local account with the same name also passes CHECK without a password write.
        accountUid = 1200;
        guestVerifier = 'pre-existing-verifier';
        await expect(startEnrollment('existing-account-retry')).rejects.toMatchObject({ code: 'invalid_cli_response' });
        expect(authRequests).toEqual(['recovered-retry', 'existing-account-retry']);
        expect(guestVerifier).toBe('pre-existing-verifier');
        expect(nativeWrites).toEqual(['useradd', 'chpasswd']);
        expect(JSON.stringify({ approvalRecords, observations, published, effectOutput, interruptedTask, lockedTask, recoveredTask,
          existingTask: await installer.poll({ taskId: adminTaskId, cursor: 0 }) }).includes(password)).toBe(false);
      } finally {
        abortEnrollment.abort();
        if (adminTaskId) await installer.wait({ taskId: adminTaskId });
        await rm(payloadRoot, { recursive: true, force: true });
      }

      // The scheduled SSH fixture uses a POSIX executable for the keyscan boundary.
      if (process.platform !== 'win32') {
        // The only simulated SSH boundary is ssh-keyscan. The real managed
        // enrollment opens each trust question and its task owns the answer.
        const { mkdir, readFile } = await import('node:fs/promises');
        const { delimiter } = await import('node:path');
        const { computeSshHostKeyFingerprint } = await import('@happier-dev/protocol/ssh/hostTrust');
        const { reloadConfiguration } = await import('../../../../../cli/src/configuration');
        const root = await mkdtemp(join(tmpdir(), 'managed-ssh-review-'));
        const previousPath = process.env.PATH;
        const previousHome = process.env.HAPPIER_HOME_DIR;
        sshInstaller = installer;
        try {
          process.env.PATH = [root, previousPath].join(delimiter);
          process.env.HAPPIER_HOME_DIR = root;
          reloadConfiguration();
          const host = 'managed-guest.test';
          const keyType = 'ssh-ed25519';
          const key = 'AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
          const oldKey = 'AAAAC3NzaC1lZDI1NTE5AAAAICCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
          const hostKey = `${host} ${keyType} ${key}`;
          const otherHostKey = `other-guest.test ${keyType} ${oldKey}`;
          const fingerprint = computeSshHostKeyFingerprint(key);
          const previousFingerprint = computeSshHostKeyFingerprint(oldKey);
          await mkdir(join(root, 'ssh'));
          await writeFile(join(root, 'ssh-keyscan'), `#!/bin/sh\nprintf '%s\\n' '${hostKey}'\n`, { mode: 0o700 });
          const knownHosts = join(root, 'ssh', 'known_hosts');
          const target = resolveHomeTargetFromDescriptor({ descriptor: { v: 1, homeServerIdentityId: homeId,
            canonicalServerUrl: 'https://relay.test', revision: 1, endpoints: [{ kind: 'https', url: 'https://relay.test' }] },
            authority: 'trusted_enrollment' });
          for (const kind of ['ssh.trustHost', 'ssh.replaceHostKey'] as const) {
            const existingFingerprint = kind === 'ssh.replaceHostKey' ? previousFingerprint : null;
            if (existingFingerprint) await writeFile(knownHosts, `${host} ${keyType} ${oldKey}\n`);
            const abort = new AbortController();
            let taskId = '';
            let retireAfterReview = false;
            const enrollment = runManagedMachineEnrollment({ target, channel: 'stable', signal: abort.signal,
              correlation: { homeId, managedId: machine.id, requestId: 'ssh-review', expectedIntentRevision: 1, controller, resource },
              carrier: { kind: 'ssh', address: host, user: 'guest', credentialRef: bootstrapCredentialRef, hostKeyEvidence: { hostKey, fingerprint } },
              onTask: task => { taskId = task.taskId; },
              onPrompt: question => {
                snapshot = ActionOperationSnapshotV1Schema.parse({ ...snapshot, revision: snapshot.revision + 1,
                  domainRef: { kind: 'managedMachine', id: machine.id, controller, resource,
                    bootstrapTask: { id: taskId, taskKind: 'remote.ssh.bootstrapMachine.v1', ...(question ? { prompt: question } : {}) } } });
              },
            }, { readCurrentManagedRow: async () => retireAfterReview ? { ...machine, intentRevision: 2 } : machine,
              materializeBootstrapCredential: async () => ({ path: join(root, 'unused-identity'), dispose: async () => {} }) });
            void enrollment.catch(() => {});
            try {
              await vi.waitFor(() => expect(snapshot.domainRef).toMatchObject({ bootstrapTask: { id: taskId, prompt: { kind } } }));
              const operationAddress = { serverId, machineId: controller.machineId, operationId: snapshot.operationId };
              const observed = await createDefaultActionExecutor().execute('action.operations.get', operationAddress, { surface: 'ui' });
              expect(observed).toMatchObject({ ok: true, result: { kind: 'found', operation: {
                domainRef: { kind: 'managedMachine', bootstrapTask: { id: taskId, prompt: { kind, host, keyType, fingerprint, existingFingerprint } } },
              } } });
              const found = ActionOperationGetV1ResponseSchema.parse(observed.ok ? observed.result : null);
              if (found.kind !== 'found' || found.operation.domainRef?.kind !== 'managedMachine') {
                throw new Error('Managed installation operation is unavailable');
              }
              const current = found.operation.domainRef.bootstrapTask?.prompt;
              const response = { ...answer, taskId, prompt: current, approved: true };
              const delivered = sshResponses;
              await expect(executor.execute('machines.managed.bootstrap.respond',
                { ...response, prompt: { ...current, fingerprint: 'SHA256:stale' } }, context))
                .resolves.toMatchObject({ ok: false, errorCode: 'no_prompt' });
              expect(sshResponses).toBe(delivered);
              await expect(sshInstaller.poll({ taskId, cursor: 0 })).resolves.toMatchObject({
                pendingPrompt: { kind, data: { promptId: taskId, fingerprint } },
              });
              // Another enrollment can save trust while this question is open.
              const savedBeforeReview = existingFingerprint ? `${host} ${keyType} ${oldKey}\n` : '';
              await writeFile(knownHosts, `${savedBeforeReview}${otherHostKey}\n`);
              // The real trust write completes, then the admission check stops the fixture before any remote install.
              retireAfterReview = true;
              await expect(executor.execute('machines.managed.bootstrap.respond', response, context))
                .resolves.toEqual({ ok: true, result: { taskId } });
              expect(sshResponses).toBe(delivered + 1);
              await expect(enrollment).rejects.toMatchObject({ code: 'enrollment_retired' });
              expect(await readFile(knownHosts, 'utf8')).toBe(`${otherHostKey}\n${hostKey}\n`);
              await expect(sshInstaller.poll({ taskId, cursor: 0 })).resolves.toMatchObject({ pendingPrompt: null });
            } finally {
              abort.abort();
              await enrollment.catch(() => {});
            }
          }
        } finally {
          if (previousPath === undefined) delete process.env.PATH;
          else process.env.PATH = previousPath;
          if (previousHome === undefined) delete process.env.HAPPIER_HOME_DIR;
          else process.env.HAPPIER_HOME_DIR = previousHome;
          reloadConfiguration();
          await rm(root, { recursive: true, force: true });
        }
      }

      runner.mockReturnValue(manual.runner);
      await expect(executor.execute('machines.add.local.start', { serverId }, context))
        .resolves.toEqual({ ok: true, result: { taskId: 'personal-home-task-1' } });
      expect(readMachineAddFlowDraft().thisComputerTask?.taskId).toBe('personal-home-task-1');
      expect(readMachineAddFlowDraft().baseline?.knownIds.has(appMachine.id)).toBe(true);
      expect(manual.bridge.start).toHaveBeenCalledWith(expect.objectContaining({ kind: 'setup.thisComputer.v1',
        params: expect.objectContaining({ activeAccountId: accountId, activeRelayUrl: 'https://relay.test' }) }));
      manual.emitResult('personal-home-task-1', { protocolVersion: 1, taskId: 'personal-home-task-1', ok: false,
        error: { code: 'fixture', message: 'Fixture settled' } });
    } finally { await runtime.unmount(); }
  });

  it.each(['cli', 'agent'] as const)('changes the answering device Administration target through the %s reverse-dispatch path', async surface => {
    const target = { serverIdentityId: 'srv_administration_destination', machineId: 'chosen-machine' };
    const sibling = { serverIdentityId: 'srv_other_destination', machineId: 'other-machine' };
    storage.setState(state => ({ settings: { ...state.settings,
      machineAdministrationTargetsLocalV1: { preserved: sibling } } }));
    const { captureActiveServerAccountScopeLifetime } = await import('@/sync/domains/scope/activeServerAccountScope');
    const lifetime = captureActiveServerAccountScopeLifetime();
    if (!lifetime) throw new Error('Restored Account lifetime is unavailable');
    const receive = createUiClientActionReverseHandler({ serverId, accountId: 'relay-account', isCurrent: lifetime.isCurrent });
    const { selectRpcTarget } = await import('../../../../../server/sources/app/api/socket/rpc/rpcTargetSelection');
    let multipleClients = true;
    let unrelatedEffects = 0;
    // Only the daemon-to-App network hop is synthetic. Placement, strict envelopes,
    // receiving Account admission and the device preference owner remain real.
    const reverse = createClientActionReverseDispatcher(() => ({
      hasConnectedClientRpcHandler: method => method === RPC_METHODS.UI_ACTION_EXECUTE,
      callConnectedClientRpc: async (method, payload, options) => {
        expect(method).toBe(RPC_METHODS.UI_ACTION_EXECUTE);
        expect(options.answeringClient).toMatchObject({ requireSingle: true });
        const target = { id: 'chosen-app', timeout: () => ({ emitWithAck: async () => await receive(JSON.parse(JSON.stringify(payload)),
          { signal: options.signal ?? new AbortController().signal }) }) };
        const unrelated = { id: 'other-app', timeout: () => ({ emitWithAck: async () => {
          unrelatedEffects++; throw new Error('Unselected client executed an Action');
        } }) };
        const selection = selectRpcTarget({ targets: multipleClients ? [target, unrelated] : [target], answeringClient: options.answeringClient });
        if (selection.type === 'ambiguous') return { ok: false, errorCode: 'RPC_CLIENT_AMBIGUOUS', answeringClients: selection.clients };
        if (selection.type !== 'target') return { ok: false, errorCode: 'RPC_CLIENT_NOT_AVAILABLE' };
        options.onIssued();
        return { ok: true, result: await selection.target.timeout(0).emitWithAck(SOCKET_RPC_EVENTS.REQUEST, payload) };
      },
    }));
    const caller = createActionExecutor({ clientActionExecute: reverse });
    const context = { surface, authority: 'account_automation',
      ...(surface === 'agent' ? { defaultSessionId: 'background-agent-session' } : {}) } as const;
    const input = { anchor: 'machines.administrationTarget', key: 'agents', value: target, clientId: 'chosen-app' };
    expect(await caller.execute('settings.get', { anchor: input.anchor, key: input.key }, context))
      .toMatchObject({ ok: false, errorCode: 'client_ambiguous', details: {
        clients: [{ id: 'chosen-app', deviceLabel: null }, { id: 'other-app', deviceLabel: null }],
        recovery: { inputField: 'clientId' },
      } });
    expect(await caller.execute('settings.set', input, context)).toEqual({ ok: true, result: { anchor: input.anchor, value: target } });
    expect(storage.getState().settings.machineAdministrationTargetsLocalV1).toEqual({ preserved: sibling, agents: target });
    expect(await caller.execute('settings.get', { anchor: input.anchor, key: input.key, clientId: input.clientId }, context))
      .toEqual({ ok: true, result: { anchor: input.anchor, value: target } });
    expect(await caller.execute('settings.set', { ...input, value: null }, context))
      .toEqual({ ok: true, result: { anchor: input.anchor, value: null } });
    expect(storage.getState().settings.machineAdministrationTargetsLocalV1).toEqual({ preserved: sibling });
    multipleClients = false;
    expect(await caller.execute('settings.get', { anchor: input.anchor, key: input.key }, context))
      .toEqual({ ok: true, result: { anchor: input.anchor, value: null } });
    expect(unrelatedEffects).toBe(0);
  });
  it('delivers unbound empty Next and All-Machines search through a connected app without an availability hint', async () => {
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const { NextPendingNavigationHost } = await import('@/components/sessions/pendingNavigation/NextPendingNavigationHost');
    const { KeyboardShortcutProvider } = await import('@/keyboard/KeyboardShortcutProvider');
    const { selectRpcTarget } = await import('../../../../../server/sources/app/api/socket/rpc/rpcTargetSelection');
    const machine = createMachineFixture({ id: 'account-action-machine', activeAt: Date.now(),
      storageMode: 'plain', dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER });
    const offline = createMachineFixture({ id: 'account-action-offline', active: false, activeAt: 1 });
    storage.setState(state => ({ profile: { ...state.profile!, id: 'relay-account' },
      machines: { [machine.id]: machine, [offline.id]: offline }, machineListByServerId: {},
      sessions: {}, sessionListRowsByServerId: {} }));
    const socket = clientSockets.slice().reverse().find(candidate => candidate.listeners(SOCKET_RPC_EVENTS.REQUEST).length > 0);
    if (!socket) throw new Error('Account reverse receiver absent');
    const registered = new Set<string>();
    const emit = vi.spyOn(socket, 'emit').mockImplementation((event, ...args) => {
      const payload: unknown = args[0];
      if (payload && typeof payload === 'object' && 'method' in payload && typeof payload.method === 'string') {
        if (event === SOCKET_RPC_EVENTS.REGISTER) registered.add(payload.method);
        if (event === SOCKET_RPC_EVENTS.UNREGISTER) registered.delete(payload.method);
      }
      return socket;
    });
    releases.push(() => emit.mockRestore());
    const receiver = { id: 'connected-app', timeout: () => ({ emitWithAck: async (_event: string, payload: unknown) =>
      await new Promise<unknown>(resolve => {
        for (const receive of socket.listeners(SOCKET_RPC_EVENTS.REQUEST)) receive(payload, resolve);
      }) }) };
    const reverse = createClientActionReverseDispatcher(() => ({
      // Drop the advertisement, not the real server registration. Only the
      // network hop is synthetic; registration, selection and both executors run.
      hasConnectedClientRpcHandler: () => false,
      callConnectedClientRpc: async (method, payload, options) => {
        const selection = selectRpcTarget({ targets: registered.has(`${machine.id}:${method}`) ? [receiver] : [],
          answeringClient: options.answeringClient });
        if (selection.type !== 'target') return { ok: false, errorCode: 'RPC_CLIENT_NOT_AVAILABLE' };
        options.onIssued();
        return { ok: true, result: await selection.target.timeout(0).emitWithAck(SOCKET_RPC_EVENTS.REQUEST,
          { method: `${machine.id}:${method}`, params: JSON.parse(JSON.stringify(payload)) }) };
      },
    }));
    const caller = createActionExecutor({ clientActionExecute: reverse } as unknown as ActionExecutorDeps);
    const context = { surface: 'mcp', authority: 'account_automation', defaultSessionId: 'cli-global' } as const;
    expect(await caller.execute('session.pending.next', {}, context))
      .toEqual({ ok: true, result: { status: 'unavailable', reason: 'noClient' } });
    const runtime = await renderScreen(React.createElement(KeyboardShortcutProvider, {},
      React.createElement(ClientActionReverseRuntime), React.createElement(NextPendingNavigationHost)));
    try {
      expect([...registered].some(method => method.includes('.session.'))).toBe(false);
      homes.answer(serverId, '/v2/sessions/lookup-by-tags', { body: { sessions: [] } });
      const backgroundAgent = { ...context, defaultSessionId: 'background-agent-session' };
      expect(await caller.execute('ui.voice_global.history.search', { refresh: true }, backgroundAgent))
        .toEqual({ ok: true, result: { sessionId: null, loadedRowCount: 0, hasMore: null, rows: [] } });
      const voice = await caller.execute('ui.voice_global.get', {}, backgroundAgent);
      expect(voice).toMatchObject({ ok: true, result: { voice: { status: 'disconnected', attemptId: null } } });
      expect(await caller.execute('session.pending.next', {}, context)).toEqual({ ok: true, result: { status: 'none' } });
      const result = await caller.execute('search.conversations', {
        query: { v: 1, query: 'owned-phrase', scope: { type: 'global' }, mode: 'deep' }, mode: 'indexed',
      }, context);
      expect(result).toMatchObject({ ok: true, result: { hits: [], machines: expect.arrayContaining([
        { machineId: machine.id, status: 'partial' }, { machineId: offline.id, status: 'offline' },
      ]) } });
      expect(await caller.execute('ui.find', { op: 'read' }, context))
        .toEqual({ ok: true, result: { status: 'noMountedSurface' } });
    } finally { await runtime.unmount(); }
    expect(await caller.execute('session.pending.next', {}, context))
      .toEqual({ ok: true, result: { status: 'unavailable', reason: 'noClient' } });
    expect(await caller.execute('ui.voice_global.history.search', {}, { ...context, defaultSessionId: 'background-agent-session' }))
      .toMatchObject({ ok: false, errorCode: 'unavailable', details: { reason: 'client_unavailable' } });
  });
  it('keeps reverse binding renders and in-flight Actions independent of executable-only AppShell publications', async () => {
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const { AppShellPluginUiProjectionValueProvider } = await import('@/components/appShell/plugins/AppShellPluginUiProjection');
    const { captureActiveServerAccountScopeLifetime } = await import('@/sync/domains/scope/activeServerAccountScope');
    const { EMPTY_PLUGIN_UI_PROJECTION } = await import('@/sync/domains/plugins/ui/projection');
    const { PluginProjectedActionV2Schema, PluginMachineExecutionOriginV1Schema } = await import('@happier-dev/protocol');
    const { PLUGIN_UI_CONTRIBUTION_ORIGIN_KEY } = await import('@/sync/domains/plugins/ui/projectionUnion');
    const { createDeferred, flushHookEffects } = await import('@/dev/testkit');
    const machine = createMachineFixture({ id: 'declaration-bound-machine', activeAt: Date.now() });
    const other = createMachineFixture({ id: 'next-declaration-machine', activeAt: Date.now() });
    await act(async () => {
      storage.setState(state => ({ profile: { ...state.profile!, id: 'relay-account' },
        machines: { [machine.id]: machine, [other.id]: other }, machineListByServerId: {} }));
    });
    const lifetime = captureActiveServerAccountScopeLifetime();
    expect(lifetime?.isCurrent()).toBe(true);
    const executionOrigin = PluginMachineExecutionOriginV1Schema.parse({ serverIdentityId: 'srv_reverse', materializationRef: { machineId: machine.id,
      pluginId: 'test.reverse', materializationId: 'reverse-installation' } });
    const action = PluginProjectedActionV2Schema.parse({ id: 'inspect', pluginId: 'test.reverse', occurrenceId: 'test-reverse-occurrence',
      title: 'Inspect', scopes: ['global'], surfaces: ['agent'], dangerLevel: 'safe', available: true,
      execution: { target: 'client', client: { artifactId: 'reverse-client', exportName: 'inspect' }, platforms: ['web'] },
      executionOrigin,
      authorization: { generation: { targetGeneration: 'test-reverse-occurrence', desiredGeneration: 'test-reverse-occurrence',
        appliedGeneration: 'test-reverse-occurrence' }, resourceSelections: [], scopedGrants: [], serviceAvailability: [], operatingSystemAuthorization: [] } });
    const origin = { machineId: machine.id, serverId, interactionEnabled: true, phase: 'current' as const,
      executionOrigin };
    let bindingRenders = 0;
    const project = (hostOrigin: PluginUiContributionOriginV1) => ({ ...EMPTY_PLUGIN_UI_PROJECTION,
      actionsById: { 'test.reverse/inspect': { ...action, executionOrigin: hostOrigin.executionOrigin ?? executionOrigin,
        get [PLUGIN_UI_CONTRIBUTION_ORIGIN_KEY]() {
        // Observe the real render's consumed input, not a mocked hook/component.
        // An ancestor Profiler misses context-only descendant updates in this renderer.
        if (new Error().stack?.includes('ClientActionReverseRuntime')) bindingRenders++;
        return hostOrigin;
      } } } });
    const projection = project(origin);
    const value = { pluginUiProjection: projection, pluginBrowserProjection: null, phase: 'current' as const,
      interactionEnabled: true, machineId: machine.id, serverId, platform: 'web' as const, accountLifetime: lifetime,
      clientExecutableActivation: { status: 'ready' as const }, reloadClientExecutables() {}, reloadConnectedAccountProjection() {} };
    const socket = clientSockets.slice().reverse().find(candidate => candidate.listeners(SOCKET_RPC_EVENTS.REQUEST).length > 0);
    if (!socket) throw new Error('Account reverse receiver absent');
    const methods = new Set<string>();
    const registrations: string[] = [];
    const emit = vi.spyOn(socket, 'emit').mockImplementation((event, ...args) => {
      const payload: unknown = args[0];
      if (payload && typeof payload === 'object' && 'method' in payload && typeof payload.method === 'string') {
        if (event === SOCKET_RPC_EVENTS.REGISTER) { methods.add(payload.method); registrations.push(payload.method); }
        if (event === SOCKET_RPC_EVENTS.UNREGISTER) methods.delete(payload.method);
      }
      return socket;
    });
    releases.push(() => emit.mockRestore());
    const registered = vi.spyOn(apiSocket, 'registerMachineScopedRpcHandler');
    releases.push(() => registered.mockRestore());
    const child = React.createElement(ClientActionReverseRuntime);
    const render = (next: React.ComponentProps<typeof AppShellPluginUiProjectionValueProvider>['value']) =>
      React.createElement(AppShellPluginUiProjectionValueProvider, { value: next, children: child });
    const screen = await renderScreen(render(value));
    const pendingNavigation = createDeferred<Readonly<{ status: 'none' }>>();
    let navigationStarted = false;
    releases.push(registerPendingNavigationRuntime(async () => { navigationStarted = true; return await pendingNavigation.promise; }));
    try {
      await flushHookEffects();
      const receive = registered.mock.calls.find(([id, method]) => id === machine.id && method === RPC_METHODS.UI_ACTION_EXECUTE)?.[2];
      if (!receive) throw new Error('Mounted Action registration absent');
      const request = { v: 1, actionId: 'session.pending.next', input: {}, context: { surface: 'agent', authority: 'account_automation' } };
      const pending = receive(request, { signal: new AbortController().signal });
      await vi.waitFor(() => expect(navigationStarted).toBe(true));
      const settledRenders = bindingRenders;
      const settledRegistrations = [...registrations];
      for (let revision = 1; revision <= 5; revision++) {
        await screen.update(render({ ...value, connectedAccountProjectionRevision: revision,
          clientExecutableActivation: { status: 'establishing' } }));
      }
      expect(bindingRenders - settledRenders).toBe(0);
      expect(registrations).toEqual(settledRegistrations);
      expect(methods.has(`${machine.id}:${RPC_METHODS.UI_CONTRIBUTED_ACTION_EXECUTE}`)).toBe(true);
      pendingNavigation.resolve({ status: 'none' });
      expect(await pending).toMatchObject({ execution: { ok: true, result: { status: 'none' } } });
      for (const unavailableOrigin of [{ ...origin, phase: 'retainedOffline' as const },
        { ...origin, interactionEnabled: false }, { ...origin, serverId: 'another-home' }]) {
        await screen.update(render(value));
        expect(methods.has(`${machine.id}:${RPC_METHODS.UI_CONTRIBUTED_ACTION_EXECUTE}`)).toBe(true);
        await screen.update(render({ ...value, pluginUiProjection: project(unavailableOrigin) }));
        expect(methods.has(`${machine.id}:${RPC_METHODS.UI_CONTRIBUTED_ACTION_EXECUTE}`)).toBe(false);
      }
      await screen.update(render({ ...value, pluginUiProjection: project({ ...origin, machineId: other.id,
        executionOrigin: { ...executionOrigin, materializationRef: { ...executionOrigin.materializationRef, machineId: other.id } } }) }));
      expect(methods.has(`${other.id}:${RPC_METHODS.UI_CONTRIBUTED_ACTION_EXECUTE}`)).toBe(true);
      expect(bindingRenders).toBeGreaterThan(settledRenders);
      await act(async () => { storage.getState().clearProfileScope(); });
      expect(lifetime?.isCurrent()).toBe(false);
      expect(methods.size).toBe(0);
      expect(await receive(request, { signal: new AbortController().signal }))
        .toMatchObject({ execution: { ok: false, errorCode: 'target_unavailable' } });
    } finally { pendingNavigation.resolve({ status: 'none' }); await screen.unmount(); }
  });
  it('keeps Agent Next, search, Find, picker and composer on the viewed Session with unrelated generic clients', async () => {
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const { renderMountedCurrentUiContext } = await import('@/dev/testkit/harness/mountedCurrentUiContext');
    const { setFocusedSessionId } = await import('@/sync/domains/session/sessionSurfaceVisibility');
    const { createFileViewerFindModel } = await import('@/components/workspaces/files/details/useFileViewerFind');
    const { registerSessionComposerPresentationTarget } = await import('@/components/sessions/presentation/sessionComposerPresentationTargets');
    const { ComposerSnapshotV1Schema } = await import('@happier-dev/protocol/plugins/ui/composer');
    const { selectRpcTarget } = await import('../../../../../server/sources/app/api/socket/rpc/rpcTargetSelection');
    const sessionId = 'viewed-session';
    navigation.segments = ['session', '[id]'];
    navigation.sessionId = sessionId;
    const machine = createMachineFixture({ id: 'viewed-machine', activeAt: Date.now(), storageMode: 'plain', dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER });
    storage.setState(state => ({ profile: { ...state.profile!, id: 'relay-account' }, machines: { [machine.id]: machine },
      sessions: { [sessionId]: createSessionFixture({ id: sessionId, serverId }) }, machineListByServerId: {} }));
    setFocusedSessionId(sessionId, serverId);
    releases.push(() => setFocusedSessionId(null));
    const socket = clientSockets.slice().reverse().find(candidate => candidate.listeners(SOCKET_RPC_EVENTS.REQUEST).length > 0);
    if (!socket) throw new Error('Account reverse receiver absent');
    const registered = new Set<string>();
    const nextReceiptOrder: string[] = [];
    const emit = vi.spyOn(socket, 'emit').mockImplementation((event, ...args) => {
      const payload: unknown = args[0];
      if (payload && typeof payload === 'object' && 'method' in payload && typeof payload.method === 'string') {
        if (event === SOCKET_RPC_EVENTS.REGISTER) registered.add(payload.method);
        if (event === SOCKET_RPC_EVENTS.UNREGISTER) {
          registered.delete(payload.method);
          if (payload.method === `${machine.id}:${RPC_METHODS.UI_ACTION_EXECUTE}.session.${encodeURIComponent(JSON.stringify(sessionId))}`) nextReceiptOrder.push('unregistered');
        }
      }
      return socket;
    });
    releases.push(() => emit.mockRestore());
    const find = createFindSurfaceRegistry();
    const model = createFileViewerFindModel(() => ({ path: 'notes.md', mode: 'file', text: 'needle\nneedle' }));
    releases.push(registerFindActionRuntime(find));
    releases.push(find.register({ surfaceId: 'file:notes', controller: model, open: model.open,
      containsFocus: () => true, isOpen: () => model.getSnapshot().open, isInputFocused: () => true }));
    let draft = ComposerSnapshotV1Schema.parse({ revision: 1, ref: { kind: 'session', sessionId }, text: 'draft', references: [], attachments: [],
      layout: 'wrap', capabilities: { text: true, references: false, attachments: false, submit: false },
      state: { focused: true, editable: true, submittable: false, submitting: false, running: false } });
    let pickerOpened = false;
    releases.push(registerSessionComposerPresentationTarget({ serverId, sessionId }, {
      readRevision: () => draft.revision, readSnapshot: () => draft, readScope: () => ({ serverId, accountId: 'relay-account' }),
      replace: () => { throw new Error('Use the revision-bound transaction'); },
      openPromptPicker: () => { pickerOpened = true; return true; },
      commitDocument: ({ expectedRevision, mutation }) => {
        if (expectedRevision !== draft.revision) return { status: 'conflict', currentRevision: draft.revision };
        draft = ComposerSnapshotV1Schema.parse({ ...draft, ...mutation, revision: draft.revision + 1 });
        return { status: 'applied', revision: draft.revision };
      },
    }));
    let foreignEffects = 0;
    let alsoViewing = false;
    const foreign = { id: 'a-foreign-client', timeout: () => ({ emitWithAck: async () => {
      foreignEffects++; return { v: 1, execution: { ok: true, result: { status: 'noMountedSurface' } } };
    } }) };
    const unrelated = { ...foreign, id: 'b-unrelated-generic-client' };
    const viewed = { id: 'z-viewed-client', timeout: () => ({ emitWithAck: async (_event: string, payload: unknown) => {
      if (!payload || typeof payload !== 'object' || !('method' in payload) || !('params' in payload)) throw new Error('Malformed Socket request');
      return await new Promise<unknown>(resolve => {
        for (const receive of socket.listeners(SOCKET_RPC_EVENTS.REQUEST)) receive(payload, (result: unknown) => {
          nextReceiptOrder.push('receipt');
          resolve(result);
        });
      });
    } }) };
    const reverse = createClientActionReverseDispatcher(() => ({
      hasConnectedClientRpcHandler: () => false,
      callConnectedClientRpc: async (method, payload, options) => {
        // Only Socket.IO is replaced. Use the real server selection owner over the
        // clients' actual method memberships, then the actual app receiver.
        // Two unrelated generic clients must neither receive nor block this call.
        const targets = [...(method === RPC_METHODS.UI_ACTION_EXECUTE ? [foreign, unrelated] : alsoViewing ? [foreign] : []),
          ...(registered.has(`${machine.id}:${method}`) ? [viewed] : [])];
        const selection = selectRpcTarget({ targets, answeringClient: options.answeringClient });
        if (selection.type === 'ambiguous') return { ok: false, errorCode: 'RPC_CLIENT_AMBIGUOUS' };
        if (selection.type !== 'target') return { ok: false, errorCode: 'RPC_CLIENT_NOT_AVAILABLE' };
        options.onIssued();
        return { ok: true, result: await selection.target.timeout(0).emitWithAck(SOCKET_RPC_EVENTS.REQUEST,
          { method: `${machine.id}:${method}`, params: JSON.parse(JSON.stringify(payload)) }) };
      },
    }));
    const caller = createActionExecutor({ clientActionExecute: reverse } as unknown as ActionExecutorDeps);
    const context = { surface: 'agent', authority: 'account_automation', defaultSessionId: sessionId } as const;
    releases.push(registerPendingNavigationRuntime(async () => {
      await act(async () => {
        navigation.sessionId = 'next-question';
        setFocusedSessionId('next-question', serverId);
      });
      return { status: 'opened' };
    }));
    const runtime = await renderMountedCurrentUiContext(React.createElement(ClientActionReverseRuntime));
    try {
      expect(await caller.execute('ui.find', { op: 'set', query: 'needle' }, context))
        .toMatchObject({ ok: true, result: { status: 'results', current: 1, total: 2 } });
      expect(await caller.execute('ui.find', { op: 'read' }, context)).toMatchObject({ ok: true, result: { current: 1, total: 2 } });
      expect(await caller.execute('ui.find', { op: 'step', direction: 1 }, context)).toMatchObject({ ok: true, result: { current: 2, total: 2 } });
      expect(await caller.execute('ui.prompts.picker.open', {}, context)).toMatchObject({ ok: true, result: { status: 'opened' } });
      expect(pickerOpened).toBe(true);
      expect(draft.text).toBe('draft');
      expect(await caller.execute('composer.transaction.apply', { scope: { serverId, accountId: 'relay-account' }, ref: draft.ref,
        transaction: { expectedRevision: draft.revision, operations: [{ kind: 'text.insert', position: { offset: 0 }, text: 'needle ' }] } }, context))
        .toEqual({ ok: true, result: { status: 'applied', revision: 2 } });
      expect(draft.text).toBe('needle draft');
      const searchInput = { query: { v: 1 as const, query: 'needle', scope: { type: 'global' as const }, mode: 'deep' as const }, mode: 'indexed' as const };
      expect(await caller.execute('search.conversations', searchInput, context))
        .toMatchObject({ ok: true, result: { hits: [], machines: [{ machineId: machine.id, status: 'partial' }] } });
      expect(foreignEffects).toBe(0);
      alsoViewing = true;
      expect(await caller.execute('ui.find', { op: 'step', direction: -1 }, context))
        .toMatchObject({ ok: false, errorCode: 'client_ambiguous' });
      expect(model.status).toMatchObject({ current: 2 });
      expect(await caller.execute('session.pending.next', {}, context))
        .toMatchObject({ ok: false, errorCode: 'client_ambiguous' });
      expect(await caller.execute('search.conversations', searchInput, context))
        .toMatchObject({ ok: false, errorCode: 'client_ambiguous' });
      expect(foreignEffects).toBe(0);
      alsoViewing = false;
      // Secure storage is an external boundary. A delivered request can fail
      // there before its mounted owner runs; retain a content-free cause in
      // the receipt instead of erasing it as a generic Action failure.
      const { TokenStorage } = await import('@/auth/storage/tokenStorage');
      const credentials = vi.spyOn(TokenStorage, 'getCredentialsForServerUrl');
      const diagnostic = { reason: 'client_execution_exception', errorClass: 'TypeError', errorCode: null, httpStatus: null };
      try {
        credentials.mockRejectedValueOnce(new TypeError('private credential-store detail'));
        expect(await caller.execute('search.conversations', { query: { v: 1, query: 'needle', scope: { type: 'global' }, mode: 'deep' }, mode: 'indexed' }, context))
          .toMatchObject({ ok: false, errorCode: 'action_failed', details: diagnostic });
        credentials.mockRejectedValueOnce(new TypeError('private credential-store detail'));
        expect(await caller.execute('composer.transaction.apply', { scope: { serverId, accountId: 'relay-account' }, ref: draft.ref,
          transaction: { expectedRevision: draft.revision, operations: [{ kind: 'text.insert', position: { offset: 0 }, text: 'unapplied ' }] } }, context))
          .toMatchObject({ ok: false, errorCode: 'outcome_uncertain', details: diagnostic });
        expect(draft.text).toBe('needle draft');
      } finally { credentials.mockRestore(); }
      nextReceiptOrder.length = 0;
      expect(await caller.execute('session.pending.next', {}, context))
        .toEqual({ ok: true, result: { status: 'opened' } });
      expect(nextReceiptOrder[0]).toBe('receipt');
      await act(async () => { setFocusedSessionId(null); });
      expect(await caller.execute('ui.find', { op: 'read' }, context))
        .toEqual({ ok: true, result: { status: 'unavailable', reason: 'noClient' } });
      expect(await caller.execute('session.pending.next', {}, context))
        .toEqual({ ok: true, result: { status: 'unavailable', reason: 'noClient' } });
      expect(await caller.execute('search.conversations', searchInput, context))
        .toMatchObject({ ok: false, errorCode: 'unavailable', error: 'noClient' });
      expect(foreignEffects).toBe(0);
    } finally { await runtime.unmount(); }
    expect(await caller.execute('ui.find', { op: 'read' }, context)).toEqual({ ok: true, result: { status: 'unavailable', reason: 'noClient' } });
    expect(foreignEffects).toBe(0);
  });
  it('keeps Usage view, period and filter switches at zero binding mounts and registrations across 46 Machines', async () => {
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const { currentUiContextCommandClientRpcMethod } = await import('@happier-dev/protocol/actions/clientDispatchV1');
    const { renderMountedCurrentUiContext } = await import('@/dev/testkit/harness/mountedCurrentUiContext');
    const { useUsageWidgetPageContext, usePublishUsageWidgetPageContext } = await import('@/components/settings/usage/useUsageWidgetPageContext');
    const { useOptionalCurrentUiContextReader } = await import('@/components/appShell/currentUiContext/CurrentUiContextProvider');
    const { captureActiveServerAccountScopeLifetime } = await import('@/sync/domains/scope/activeServerAccountScope');
    const { executeCurrentUiContextAction } = await import('@/components/appShell/currentUiContext/currentUiContextActionRuntime');
    const { getUsagePeriodDefinition } = await import('@/sync/api/account/usagePeriods');
    const { t } = await import('@/text');
    // P03-WEB-PERF observed about 46 selectable Machines in the affected Account.
    const machines = Array.from({ length: 46 }, (_, index) => createMachineFixture({
      id: `usage-command-machine-${index}`, activeAt: Date.now(), storageMode: 'plain', dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER,
    }));
    await act(async () => { storage.setState(state => ({ profile: { ...state.profile!, id: 'relay-account' },
      machines: Object.fromEntries(machines.map(machine => [machine.id, machine])), machineListByServerId: {} })); });
    const authority = captureActiveServerAccountScopeLifetime();
    let reader: CurrentUiContextReader | null = null;
    let page: ReturnType<typeof useUsageWidgetPageContext> | undefined;
    let selectView: ((view: string) => void) | undefined;
    let addFilter: (() => void) | undefined;
    let removeFilter: (() => void) | undefined;
    let latestInvocation = '';
    function UsageCommands(): React.ReactElement {
      const [layoutId, setLayoutId] = React.useState('costs');
      const [extraFilter, setExtraFilter] = React.useState(false);
      // The full-page route echoes page-owned filters back through its URL params.
      const [initialFilters, setInitialFilters] = React.useState<Parameters<typeof useUsageWidgetPageContext>[0]['initialFilters']>();
      selectView = setLayoutId;
      addFilter = () => setExtraFilter(true);
      removeFilter = () => setExtraFilter(false);
      page = useUsageWidgetPageContext({ authority, nowMs: 1_790_000_000_000, initialFilters, onFiltersChange: setInitialFilters });
      usePublishUsageWidgetPageContext({ authority, page, layoutId, costBasisOptions: ['auto', 'reported'],
        layouts: [{ id: 'costs', name: 'Costs' }, { id: 'plans', name: 'Plans' }],
        selectLayout: next => { setLayoutId(next); return true; },
        filterCommands: [{ field: 'agents', id: 'codex', title: 'Agent: Codex',
          invoke: () => { latestInvocation = layoutId; return true; } },
          ...(extraFilter ? [
            { field: 'agents', id: 'claude', title: 'Agent: Claude', invoke: () => true },
            { field: 'agents', id: 'gemini', title: 'Agent: Gemini', invoke: () => true },
          ] : [])] });
      reader = useOptionalCurrentUiContextReader();
      return React.createElement(ClientActionReverseRuntime);
    }
    const registrations = vi.spyOn(apiSocket, 'registerMachineScopedRpcHandler');
    releases.push(() => registrations.mockRestore());
    const socket = clientSockets.slice().reverse().find(candidate => candidate.listeners(SOCKET_RPC_EVENTS.REQUEST).length > 0);
    if (!socket) throw new Error('Account reverse receiver absent');
    const emissions = vi.spyOn(socket, 'emit');
    releases.push(() => emissions.mockRestore());
    const unregisteredMethods = () => emissions.mock.calls.flatMap(([event, payload]) =>
      event === SOCKET_RPC_EVENTS.UNREGISTER && payload && typeof payload === 'object'
        && 'method' in payload && typeof payload.method === 'string' && payload.method.startsWith('usage-command-machine-')
        ? [payload.method] : []);
    const runtime = await renderMountedCurrentUiContext(React.createElement(UsageCommands));
    const machineIds = new Set(machines.map(machine => machine.id));
    // Count the runtime's actual descendants, independent of component names or props.
    const bindingNodes = () => runtime.findByType(ClientActionReverseRuntime).children;
    const initialBindings = new Set(bindingNodes());
    expect(initialBindings.size, 'RPC registration must not mount React bindings').toBe(0);
    expect(new Set(registrations.mock.calls.map(([machineId]) => machineId))).toEqual(machineIds);
    const originalCommands = reader!.readCurrentUiContext()!.commands;
    const originalIds = originalCommands.map(command => command.id);
    const commandPairs = (ids: readonly string[]) => machines.flatMap(machine =>
      ids.map(id => `${machine.id}:${currentUiContextCommandClientRpcMethod(id)}`));
    expect(registrations.mock.calls.map(([machineId, method]) => `${machineId}:${method}`))
      .toEqual(expect.arrayContaining(commandPairs(originalIds)));
    const filterId = originalCommands.find(command => command.title === 'Agent: Codex')!.id;
    const originalSignal = reader!.resolveCurrentUiCommand(filterId)!.retirementSignal;
    const invoke = (commandId: string) => executeCurrentUiContextAction({ actionId: 'ui.current_context.command.invoke',
      input: { commandId }, context: { surface: 'ui' } });
    try {
      for (const switchContext of [() => selectView?.('plans'), () => page?.setPeriod('today'),
        () => page?.setScope({ agents: ['codex'] })]) {
        registrations.mockClear();
        emissions.mockClear();
        await act(async () => { switchContext(); });
        expect.soft(reader!.readCurrentUiContext()!.commands.map(command => command.id)).toEqual(originalIds);
        expect.soft(bindingNodes().filter(node => !initialBindings.has(node)), 'unchanged command set mounts no bindings').toHaveLength(0);
        expect.soft(registrations.mock.calls, 'unchanged command set registers no methods').toHaveLength(0);
        expect.soft(unregisteredMethods(), 'unchanged command set withdraws no methods').toHaveLength(0);
      }
      expect(reader!.readCurrentUiContext()!.entity?.summary).toBe(t(getUsagePeriodDefinition('today').translationKey));
      expect(originalSignal.aborted).toBe(false);
      await act(async () => { expect(await invoke(filterId)).toMatchObject({ ok: true }); });
      expect(latestInvocation).toBe('plans');
      registrations.mockClear();
      emissions.mockClear();
      await act(async () => { addFilter?.(); });
      const added = reader!.readCurrentUiContext()!.commands.filter(command => !originalIds.includes(command.id));
      expect(added).toHaveLength(2);
      const addedPairs = commandPairs(added.map(command => command.id));
      expect(registrations.mock.calls).toHaveLength(addedPairs.length);
      expect(new Set(registrations.mock.calls.map(([machineId, method]) => `${machineId}:${method}`)))
        .toEqual(new Set(addedPairs));
      expect(unregisteredMethods()).toHaveLength(0);
      expect(bindingNodes().filter(node => !initialBindings.has(node)), 'new commands reuse mounted Machine bindings').toHaveLength(0);
      registrations.mockClear();
      emissions.mockClear();
      await act(async () => { removeFilter?.(); });
      expect(registrations.mock.calls).toHaveLength(0);
      expect(unregisteredMethods()).toHaveLength(addedPairs.length);
      expect(new Set(unregisteredMethods())).toEqual(new Set(addedPairs));
      for (const command of added) expect(reader!.resolveCurrentUiCommand(command.id)).toBeNull();
      expect(reader!.resolveCurrentUiCommand(filterId)?.retirementSignal.aborted).toBe(false);
      await act(async () => { storage.getState().clearProfileScope(); });
      expect(originalSignal.aborted).toBe(true);
      expect(await invoke(filterId)).toMatchObject({ ok: false });
    } finally { await runtime.unmount(); }
  });
  it('keeps reverse registrations stable across fresh current-UI snapshots and retires replaced commands', async () => {
    const insertionUpdates: Error[] = [];
    const originalConsoleError = console.error;
    const diagnostics = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (args[0] === 'useInsertionEffect must not schedule updates.') {
        insertionUpdates.push(new Error('Current-UI subscription scheduled an insertion-phase update'));
      }
      originalConsoleError(...args);
    });
    releases.push(() => diagnostics.mockRestore());
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const { renderMountedCurrentUiContext } = await import('@/dev/testkit/harness/mountedCurrentUiContext');
    const { useOptionalCurrentUiContextReader, usePublishCurrentUiContext } = await import('@/components/appShell/currentUiContext/CurrentUiContextProvider');
    const { currentUiContextCommandClientRpcMethod, currentUiContextReadClientRpcMethod } = await import('@happier-dev/protocol/actions/clientDispatchV1');
    const machine = createMachineFixture({ id: 'stable-context-machine', activeAt: Date.now(), storageMode: 'plain', dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER });
    const offline = createMachineFixture({ id: 'offline-machine', active: false, activeAt: 1 });
    const revoked = createMachineFixture({ id: 'revoked-machine', activeAt: Date.now(), revokedAt: 1 });
    const replaced = createMachineFixture({ id: 'replaced-machine', activeAt: Date.now(), replacedByMachineId: machine.id });
    const foreign = createMachineFixture({ id: 'foreign-home-machine', activeAt: Date.now() });
    await act(async () => {
      storage.setState(state => ({ profile: { ...state.profile!, id: 'relay-account' },
        machines: { [machine.id]: machine, [offline.id]: offline, [revoked.id]: revoked, [replaced.id]: replaced },
        machineListByServerId: { 'foreign-home': [foreign] } }));
    });
    const socket = clientSockets.slice().reverse().find(candidate => candidate.listeners(SOCKET_RPC_EVENTS.REQUEST).length > 0);
    if (!socket) throw new Error('Account transport did not install its reverse receiver');
    const registered = new Set<string>();
    const registrations: string[] = [];
    const emit = vi.spyOn(socket, 'emit').mockImplementation((event, ...args) => {
      const payload: unknown = args[0];
      if (payload && typeof payload === 'object' && 'method' in payload && typeof payload.method === 'string') {
        if (event === SOCKET_RPC_EVENTS.REGISTER) { registered.add(payload.method); registrations.push(payload.method); }
        if (event === SOCKET_RPC_EVENTS.UNREGISTER) registered.delete(payload.method);
      }
      return socket;
    });
    releases.push(() => emit.mockRestore());
    let readContext: CurrentUiContextReader['readCurrentUiContext'] | undefined;
    let subscribeContext: CurrentUiContextReader['subscribe'] | undefined;
    let replaceCommand: (() => void) | undefined;
    let refreshDeclaration: (() => void) | undefined;
    function CurrentContextOwner(): React.ReactElement {
      const reader = useOptionalCurrentUiContextReader();
      readContext = reader?.readCurrentUiContext;
      subscribeContext = reader?.subscribe;
      const [version, setVersion] = React.useState(0);
      const [revision, setRevision] = React.useState(0);
      replaceCommand = () => setVersion(value => value + 1);
      refreshDeclaration = () => setRevision(value => value + 1);
      const enrichment = React.useMemo(() => ({ detail: { revision }, commands: [{ title: 'Open issue', command: {
        kind: 'openSurface' as const, destination: { pluginId: 'triage', localId: 'issues' }, input: { issueNumber: version },
      } }] }), [version, revision]);
      usePublishCurrentUiContext(enrichment);
      return React.createElement(ClientActionReverseRuntime);
    }
    const runtime = await renderMountedCurrentUiContext(React.createElement(CurrentContextOwner));
    let retirementNotified = false;
    const unsubscribe = subscribeContext?.(() => {
      if (readContext?.() === null) retirementNotified = true;
    });
    try {
      const snapshot = readContext?.();
      expect(snapshot?.commands).toHaveLength(1);
      // This is a fresh presentational DTO, not a valid external-store snapshot.
      expect(readContext?.()).not.toBe(snapshot);
      expect(readContext?.()).toEqual(snapshot);
      const command = snapshot!.commands[0]!;
      const method = (id: string) => `${machine.id}:${currentUiContextCommandClientRpcMethod(id)}`;
      expect(registered.has(`${machine.id}:${RPC_METHODS.UI_ACTION_EXECUTE}`)).toBe(true);
      expect(registered.has(`${machine.id}:${currentUiContextReadClientRpcMethod()}`)).toBe(true);
      expect(registered.has(method(command.id))).toBe(true);
      expect([...new Set([...registered].map(method => method.slice(0, method.indexOf(':'))))]).toEqual([machine.id]);
      const beforeRefresh = [...registrations];
      await act(async () => { refreshDeclaration?.(); });
      expect(readContext?.()?.commands[0]?.id).toBe(command.id);
      expect(registrations).toEqual(beforeRefresh);
      await act(async () => {
        storage.setState(state => ({ machines: { ...state.machines, [offline.id]: { ...offline, active: true, activeAt: Date.now() } } }));
      });
      expect(registered.has(`${offline.id}:${currentUiContextCommandClientRpcMethod(command.id)}`)).toBe(true);
      const stableRegistrations = registrations.filter(method => method.startsWith(`${machine.id}:`));
      await act(async () => {
        storage.setState(state => ({ machines: { ...state.machines, [offline.id]: { ...offline, revokedAt: 1 } } }));
      });
      expect([...registered].some(method => method.startsWith(`${offline.id}:`))).toBe(false);
      expect(registrations.filter(method => method.startsWith(`${machine.id}:`))).toEqual(stableRegistrations);
      await act(async () => { replaceCommand?.(); });
      const replacement = readContext?.()?.commands[0];
      expect(replacement?.id).not.toBe(command.id);
      expect(registered.has(method(command.id))).toBe(false);
      expect(registered.has(method(replacement!.id))).toBe(true);
    } finally {
      await runtime.unmount();
      unsubscribe?.();
    }
    expect(registered.size).toBe(0);
    expect(retirementNotified).toBe(true);
    expect(insertionUpdates.map(error => error.stack)).toEqual([]);
  });
  it('routes current UI context through its mounted app instead of another generic app socket', async () => {
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const { renderMountedCurrentUiContext } = await import('@/dev/testkit/harness/mountedCurrentUiContext');
    const { usePublishCurrentUiContext } = await import('@/components/appShell/currentUiContext/CurrentUiContextProvider');
    const machine = createMachineFixture({ id: 'current-ui-machine', activeAt: Date.now(), storageMode: 'plain', dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER });
    await act(async () => {
      storage.setState(state => ({ ...state, profile: { ...state.profile!, id: 'relay-account' },
        machines: { [machine.id]: machine }, machineListByServerId: {} }));
    });
    const socket = clientSockets.slice().reverse().find(candidate => candidate.listeners(SOCKET_RPC_EVENTS.REQUEST).length > 0);
    if (!socket) throw new Error('Account transport did not install its reverse receiver');
    const registered = new Set<string>();
    const emit = vi.spyOn(socket, 'emit').mockImplementation((event, ...args) => {
      const payload: unknown = args[0];
      if (payload && typeof payload === 'object' && 'method' in payload && typeof payload.method === 'string') {
        if (event === SOCKET_RPC_EVENTS.REGISTER) registered.add(payload.method);
        if (event === SOCKET_RPC_EVENTS.UNREGISTER) registered.delete(payload.method);
      }
      return socket;
    });
    let invoked = 0;
    function CurrentContextOwner(): React.ReactElement {
      const enrichment = React.useMemo(() => ({ commands: [{ title: 'Choose Studio Home', command: {
        kind: 'hostLocal' as const,
        invoke: () => { invoked++; return { ok: true as const }; },
      } }] }), []);
      usePublishCurrentUiContext(enrichment);
      return React.createElement(ClientActionReverseRuntime);
    }
    // The generic response models the earlier-sorting background App socket from
    // QA. Only the mounted provider registers the capability-specific methods.
    const reverse = createClientActionReverseDispatcher(() => ({
      hasConnectedClientRpcHandler: method => method === RPC_METHODS.UI_ACTION_EXECUTE
        || registered.has(`${machine.id}:${method}`),
      callConnectedClientRpc: async (method, payload, options) => {
        options.onIssued();
        if (method === RPC_METHODS.UI_ACTION_EXECUTE) return { ok: true, result: { v: 1, execution: {
          ok: false, errorCode: 'unsupported_action', error: 'current_ui_context_unavailable',
        } } };
        const wire = UiActionDispatchRequestV1Schema.parse(JSON.parse(JSON.stringify(payload)));
        const result = await new Promise<unknown>(resolve => {
          for (const receive of socket.listeners(SOCKET_RPC_EVENTS.REQUEST)) {
            receive({ method: `${machine.id}:${method}`, params: wire }, resolve);
          }
        });
        return { ok: true, result };
      },
    }));
    const caller = createActionExecutor({ clientActionExecute: reverse } as unknown as ActionExecutorDeps);
    const context = { surface: 'agent', authority: 'account_automation', serverId } as const;
    expect(await caller.execute('ui.current_context.read', {}, context))
      .toEqual({ ok: false, errorCode: 'unavailable', error: 'noClient' });
    const runtime = await renderMountedCurrentUiContext(React.createElement(CurrentContextOwner));
    try {
      const read = await caller.execute('ui.current_context.read', {}, context);
      expect(read).toMatchObject({ ok: true, result: { commands: [{ title: 'Choose Studio Home' }] } });
      if (!read.ok || !read.result || typeof read.result !== 'object') throw new Error('Current UI context was not returned');
      const commandId = Reflect.get(read.result, 'commands')?.[0]?.id;
      expect(typeof commandId).toBe('string');
      expect(await caller.execute('ui.current_context.command.invoke', { commandId }, context)).toMatchObject({ ok: true });
      expect(invoked).toBe(1);
    } finally {
      await runtime.unmount();
      emit.mockRestore();
    }
    expect(await caller.execute('ui.current_context.read', {}, context))
      .toEqual({ ok: false, errorCode: 'unavailable', error: 'noClient' });
  });
  it('routes Work reads to the mounted Session owner instead of another connected client', async () => {
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const { registerMountedWorkReadOwner } = await import('./mountedWorkReadAction');
    const { projectWork } = await import('@/components/sessions/work/workProjection');
    const machine = createMachineFixture({ id: 'work-machine', activeAt: Date.now(), storageMode: 'plain', dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER });
    await act(async () => {
      storage.setState(state => ({ ...state, profile: { ...state.profile!, id: 'relay-account' },
        machines: { [machine.id]: machine }, machineListByServerId: {} }));
    });
    const socket = clientSockets.slice().reverse().find(candidate => candidate.listeners(SOCKET_RPC_EVENTS.REQUEST).length > 0);
    if (!socket) throw new Error('Account transport did not install its reverse receiver');
    const registered = new Set<string>();
    const emit = vi.spyOn(socket, 'emit').mockImplementation((event, ...args) => {
      const payload: unknown = args[0];
      if (payload && typeof payload === 'object' && 'method' in payload && typeof payload.method === 'string') {
        if (event === SOCKET_RPC_EVENTS.REGISTER) registered.add(payload.method);
        if (event === SOCKET_RPC_EVENTS.UNREGISTER) registered.delete(payload.method);
      }
      return socket;
    });
    releases.push(() => emit.mockRestore());
    // Socket.IO is the only synthetic hop. An earlier-sorting connected browser
    // has the generic handler but no Work owner; exact mounted registration must win.
    const reverse = createClientActionReverseDispatcher(() => ({
      hasConnectedClientRpcHandler: method => method === RPC_METHODS.UI_ACTION_EXECUTE || registered.has(`${machine.id}:${method}`),
      callConnectedClientRpc: async (method, payload, options) => {
        options.onIssued();
        if (method === RPC_METHODS.UI_ACTION_EXECUTE) return { ok: true,
          result: { v: 1, execution: { ok: true, result: { status: 'unavailable' } } } };
        const wire = UiActionDispatchRequestV1Schema.parse(JSON.parse(JSON.stringify(payload)));
        const result = await new Promise<unknown>(resolve => {
          for (const receive of socket.listeners(SOCKET_RPC_EVENTS.REQUEST)) receive({ method: `${machine.id}:${method}`, params: wire }, resolve);
        });
        return { ok: true, result };
      },
    }));
    const caller = createActionExecutor({ clientActionExecute: reverse } as unknown as ActionExecutorDeps);
    const projection = projectWork({ sessionId: 'work-lead', reportSessions: [], agentEntries: [],
      workflowHeadlineRuns: [], managedRuns: [], ownTriggerRunIds: new Set(), describeAgentStatus: () => '', describeProgress: () => '' });
    const runtime = await renderScreen(React.createElement(ClientActionReverseRuntime));
    let remove = () => {};
    try {
      await act(async () => {
        remove = registerMountedWorkReadOwner({ scope: { serverId, accountId: 'relay-account' }, sessionId: 'work-lead',
          isCurrent: () => true, read: () => ({ projection, transcriptLoaded: true,
            managedRuns: { phase: 'loaded', refreshFailed: false } }) });
      });
      const context = { surface: 'cli', authority: 'present_user', serverId } as const;
      expect(await caller.execute('session.work.get', { sessionId: 'work-lead' }, context))
        .toMatchObject({ ok: true, result: { status: 'ready', sessionId: 'work-lead', summary: projection.summary, items: [] } });
      expect(await caller.execute('session.work.get', { sessionId: 'unmounted' }, context))
        .toEqual({ ok: true, result: { status: 'unavailable' } });
      await act(async () => { remove(); });
      expect(await caller.execute('session.work.get', { sessionId: 'work-lead' }, context))
        .toEqual({ ok: true, result: { status: 'unavailable' } });
    } finally { await act(async () => { remove(); }); await runtime.unmount(); }
  });
  it('routes driver Library Actions through the mounted client registration and strict receiver', async () => {
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const { useWorkflowLibraryView } = await import('@/components/workflows/library/useWorkflowLibraryView');
    const rows: Parameters<typeof useWorkflowLibraryView>[0] = [];
    function LibraryOwner() {
      useWorkflowLibraryView(rows, null, true);
      return null;
    }
    const machine = createMachineFixture({ id: 'driver-machine', activeAt: Date.now(), storageMode: 'plain', dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER });
    await act(async () => {
      storage.setState(state => ({ ...state, profile: { ...state.profile!, id: 'relay-account' },
        machines: { [machine.id]: machine }, machineListByServerId: {} }));
    });
    const socket = clientSockets.slice().reverse().find(candidate => candidate.listeners(SOCKET_RPC_EVENTS.REQUEST).length > 0);
    if (!socket) throw new Error('Account transport did not install its reverse receiver');
    const registered = new Set<string>();
    // Socket.IO delivery is the external boundary. Production Runtime registration,
    // ApiSocket decoding, both Action executors and the Library controller stay real.
    const emit = vi.spyOn(socket, 'emit').mockImplementation((event, ...args) => {
      const payload: unknown = args[0];
      if (payload && typeof payload === 'object' && 'method' in payload && typeof payload.method === 'string') {
        if (event === SOCKET_RPC_EVENTS.REGISTER) registered.add(payload.method);
        if (event === SOCKET_RPC_EVENTS.UNREGISTER) registered.delete(payload.method);
      }
      return socket;
    });
    releases.push(() => emit.mockRestore());
    const reverse = createClientActionReverseDispatcher(() => ({
      hasConnectedClientRpcHandler: method => registered.has(`${machine.id}:${method}`),
      callConnectedClientRpc: async (method, payload, options) => {
        const wire = UiActionDispatchRequestV1Schema.parse(JSON.parse(JSON.stringify(payload)));
        options.onIssued();
        const result = await new Promise<unknown>(resolve => {
          for (const receive of socket.listeners(SOCKET_RPC_EVENTS.REQUEST)) {
            receive({ method: `${machine.id}:${method}`, params: wire }, resolve);
          }
        });
        return { ok: true, result };
      },
    }));
    const caller = createActionExecutor({ clientActionExecute: reverse } as unknown as ActionExecutorDeps);
    const context = { surface: 'mcp' as const, authority: 'account_automation' as const,
      defaultSessionId: 'driver-session', defaultSessionMachineId: machine.id };
    const library = await renderScreen(React.createElement(LibraryOwner));
    // A mounted Library alone cannot answer a driver: its client transport must be bound.
    expect(await caller.execute('workflow.library.view.get', {}, context))
      .toMatchObject({ ok: false, errorCode: 'unavailable', error: 'noClient' });
    expect(await caller.execute('home.runtime.get', { force: true }, context))
      .toMatchObject({ ok: false, errorCode: 'unavailable', error: 'noClient' });
    const runtime = await renderScreen(React.createElement(ClientActionReverseRuntime));
    expect(await caller.execute('home.runtime.get', { force: true }, context))
      .toMatchObject({ ok: true, result: { status: 'ready' } });
    expect(await caller.execute('workflow.library.view.get', {}, context)).toEqual({ ok: true,
      result: ScopeActionOutputSchemas['workflow.library.view.get'].parse({ view: 'all', searchQuery: '', offeredViews: ['all'], visibleKeys: [] }) });
    await act(async () => {
      expect(await caller.execute('workflow.library.view.set', { searchQuery: 'QA-FIN35c' }, context))
        .toEqual({ ok: true, result: { ok: true } });
    });
    expect(await caller.execute('workflow.library.view.get', {}, context)).toMatchObject({ ok: true, result: { searchQuery: 'QA-FIN35c' } });
    await library.unmount();
    expect(await caller.execute('workflow.library.view.get', {}, context))
      .toMatchObject({ ok: false, errorCode: 'client_surface_unavailable' });
    await runtime.unmount();
    expect(await caller.execute('workflow.library.view.get', {}, context))
      .toMatchObject({ ok: false, errorCode: 'unavailable', error: 'noClient' });
  });
  it('reaches the captured Home registry owner through the public app Settings executor after focus changes', async () => {
    const { setActiveServerId } = await import('@/sync/domains/server/serverProfiles');
    const key = 'HAPPIER_API_CORS_MAX_AGE_SECONDS';
    const anchor = `homeAdministration.serverSettings.${key}`;
    const otherServerId = await homes.addHome({ name: 'Other', serverUrl: 'https://other.test', accountId: 'other-account', active: false });
    const projection = (value: number) => ({ revision: 3, startedAt: null, entries: [{ key, value,
      source: 'home', fixed: false, editable: 'home', apply: 'restart', declaration: { type: 'int', section: 'server' } }] });
    homes.answer(serverId, '/v2/account/settings', { body: { content: { t: 'plain', v: {
      actionsSettingsV1: { v: 1, approvalWaivedSurfaces: { 'home.settings.set': ['ui'] } },
    } }, version: 1 } });
    homes.answer(serverId, '/v1/home/settings/get', { select: async () => {
      await setActiveServerId(otherServerId, { scope: 'device' });
      return { body: projection(600) };
    } });
    homes.answer(serverId, '/v1/home/settings/set', { body: projection(900) });
    const result = await createDefaultActionExecutor().execute('settings.set', { anchor, value: 900 }, {
      surface: 'ui', serverId, expectedAccountId: 'relay-account',
    });
    expect(result).toEqual({ ok: true, result: { anchor, value: 900 } });
    expect(homes.requestsFor('/v1/home/settings/get').map(request => request.serverId)).toEqual([serverId]);
    expect(homes.requestsFor('/v1/home/settings/set')).toEqual([expect.objectContaining({ serverId,
      input: { expectedRevision: 3, values: { [key]: 900 } } })]);
  });
  it.each([
    { owner: 'Home', anchor: 'homeAdministration.serverSettings.HAPPIER_API_CORS_MAX_AGE_SECONDS', value: 900, actionId: 'home.settings.set' },
    { owner: 'Follow', anchor: 'coordination.autoFollowAssigned', value: true, actionId: 'follow.preferences.set' },
  ] as const)('never turns an outer Settings-only credential grant into ambient $owner administrative authority', async ({ anchor, value, actionId }) => {
    const key = 'HAPPIER_API_CORS_MAX_AGE_SECONDS';
    const projection = (value: number) => ({ revision: 3, startedAt: null, entries: [{ key, value,
      source: 'home', fixed: false, editable: 'home', apply: 'restart', declaration: { type: 'int', section: 'server' } }] });
    // A legitimate domain policy waiver must not waive the requester's credential grant.
    const actionsSettingsV1 = ActionsSettingsV1Schema.parse({ v: 1,
      approvalWaivedSurfaces: { [actionId]: ['agent'] },
    });
    storage.setState({ settings: { ...storage.getState().settings, actionsSettingsV1 } });
    homes.answer(serverId, '/v2/account/settings', { body: { content: { t: 'plain', v: {
      actionsSettingsV1,
    } }, version: 1 } });
    homes.answer(serverId, '/v1/home/settings/get', { body: projection(600) });
    homes.answer(serverId, '/v1/home/settings/set', { body: projection(900) });
    const followPath = getActionSpec('follow.preferences.get').serverTransport?.path;
    if (!followPath) throw new Error('Follow preference transport is undeclared');
    homes.answer(serverId, `GET ${followPath}`, { body: { assigned: false, direct: true, team: false, group: true } });
    homes.answer(serverId, `PUT ${followPath}`, { body: { assigned: true, direct: true, team: false, group: true } });
    // Home/Follow declarations now execute at their owning host. The strict
    // reverse-dispatch schema rejects them because they are no longer client-placed.
    const caller = createDefaultActionExecutor();
    const result = await caller.execute('settings.set', { anchor, value }, {
      surface: 'agent', authority: 'account_automation', serverId, bypassApprovals: true,
      actionRequestId: 'restricted-settings-root', externalActionCredential: {
        accountId: 'relay-account', principalId: 'limited-principal', credentialId: 'limited-credential',
        grant: { ...API_TOKEN_FULL_GRANT_V1, actions: { families: [], ids: ['settings.set'] } },
      },
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'credential_scope_denied' });
    expect(homes.requestsFor('/v1/home/settings/get')).toEqual([]);
    expect(homes.requestsFor('/v1/home/settings/set')).toEqual([]);
    expect(homes.requestsFor(followPath)).toEqual([]);
    expect(homes.artifacts(serverId).list()).toEqual([]);
  });
  it.each([
    { anchor: 'homeAdministration.serverSettings.HAPPIER_API_CORS_MAX_AGE_SECONDS', value: 900, ownerId: 'home.settings.set' },
    { anchor: 'coordination.autoFollowAssigned', value: true, ownerId: 'follow.preferences.set' },
  ] as const)('routes admitted $ownerId Settings aliases through their captured domain owner', async ({ anchor, value, ownerId }) => {
    const key = 'HAPPIER_API_CORS_MAX_AGE_SECONDS';
    const projection = (value: number) => ({ revision: 3, startedAt: null, entries: [{ key, value,
      source: 'home', fixed: false, editable: 'home', apply: 'restart', declaration: { type: 'int', section: 'server' } }] });
    homes.answer(serverId, '/v2/account/settings', { body: { content: { t: 'plain', v: {
      actionsSettingsV1: { v: 1, approvalWaivedSurfaces: { [ownerId]: ['ui'] } },
    } }, version: 1 } });
    storage.setState({ settings: { ...storage.getState().settings, actionsSettingsV1: ActionsSettingsV1Schema.parse({
      v: 1, approvalWaivedSurfaces: { [ownerId]: ['ui'] },
    }) } });
    homes.answer(serverId, '/v1/home/settings/get', { body: projection(600) });
    homes.answer(serverId, '/v1/home/settings/set', { body: projection(900) });
    const followPath = getActionSpec('follow.preferences.get').serverTransport?.path;
    if (!followPath) throw new Error('Follow preference transport is undeclared');
    homes.answer(serverId, `GET ${followPath}`, { body: { assigned: false, direct: true, team: false, group: true } });
    homes.answer(serverId, `PUT ${followPath}`, { body: { assigned: true, direct: true, team: false, group: true } });
    const caller = createDefaultActionExecutor();
    const result = await caller.execute('settings.set', { anchor, value }, {
      surface: 'ui', authority: 'present_user', serverId, bypassApprovals: true, actionRequestId: 'settings-alias-request',
    });
    expect(result).toEqual({ ok: true, result: { anchor, value } });
    const path = ownerId === 'home.settings.set' ? '/v1/home/settings/set' : followPath;
    expect(homes.requestsFor(path).every(request => request.serverId === serverId)).toBe(true);
    expect(homes.requestsFor(path)).toEqual(expect.arrayContaining([expect.objectContaining({ serverId,
      input: ownerId === 'home.settings.set' ? { expectedRevision: 3, values: { [key]: 900 } }
        : { assigned: true, direct: true, team: false, group: true },
    })]));
  });
  it('returns nested Account Home approval with original requester identity without executing the Home write', async () => {
    const key = 'HAPPIER_API_CORS_MAX_AGE_SECONDS';
    const anchor = `homeAdministration.serverSettings.${key}`;
    // UI danger writes are normally direct; this Home policy explicitly requires
    // approval and must survive the outer Settings Action's approved bypass.
    const actionsSettingsV1 = ActionsSettingsV1Schema.parse({ v: 1,
      actions: { 'home.settings.set': { approvalRequiredSurfaces: ['ui'] } },
    });
    storage.setState({ settings: { ...storage.getState().settings, actionsSettingsV1 } });
    homes.answer(serverId, '/v2/account/settings', { body: { content: { t: 'plain', v: {
      actionsSettingsV1,
    } }, version: 1 } });
    homes.answer(serverId, '/v1/home/settings/get', { body: { revision: 3, startedAt: null, entries: [{ key, value: 600,
      source: 'home', fixed: false, editable: 'home', apply: 'restart', declaration: { type: 'int', section: 'server' } }] } });
    const caller = createDefaultActionExecutor();
    expect(await caller.execute('settings.set', { anchor, value: 900 }, {
      surface: 'ui', authority: 'present_user', serverId, bypassApprovals: true, actionRequestId: 'nested-home-request',
    })).toEqual({ ok: true, result: { kind: 'approval_request_created', actionId: 'home.settings.set', artifactId: expect.any(String) } });
    expect(homes.requestsFor('/v1/home/settings/set')).toEqual([]);
    expect(homes.artifacts(serverId).list()).toHaveLength(1);
    const artifact = homes.artifacts(serverId).list()[0];
    expect(JSON.parse(homes.artifacts(serverId).readPlainBody(artifact.id)!)).toMatchObject({
      executionOriginV1: { requestId: 'nested-home-request', surface: 'ui', authority: 'present_user', caller: { kind: 'host' } },
    });
  });
  it('opens one canonical editable authoring draft through the real answering-client owner', async () => {
    const actionId = ActionIdSchema.parse('session.authoring.open');
    const scope = { serverId, accountId: 'relay-account' };
    const before = listNewSessionDraftProjections(scope).length;
    const sessionsBefore = storage.getState().sessions;
    const receive = createUiClientActionReverseHandler({ ...scope, isCurrent: () => true });
    const result = await receive({ v: 1, actionId, input: { seed: {
      prompt: 'Help me author this checkout.', profileId: 'profile-review',
      placement: { kind: 'exactTarget', serverId, machineId: 'machine-authoring', directory: '/checkout' },
    } }, context: { surface: 'agent', authority: 'account_automation' } }, { signal: new AbortController().signal });
    expect(result).toMatchObject({ v: 1, execution: { ok: true, result: { kind: 'opened', destination: 'newSession' } } });
    const execution = result.execution;
    if (!execution.ok || !('result' in execution)) throw new Error('Authoring did not open');
    const acknowledgement = SessionAuthoringOpenResultV1Schema.parse(execution.result);
    if (acknowledgement.kind !== 'opened') throw new Error('Authoring did not open');
    const draft = readNewSessionDraftProjectionFromRepository({ scope, draftId: acknowledgement.draftId });
    expect(draft?.draft).toMatchObject({
      input: 'Help me author this checkout.', selectedProfileId: 'profile-review',
      selectedMachineId: 'machine-authoring', selectedPath: '/checkout',
    });
    expect(listNewSessionDraftProjections(scope)).toHaveLength(before + 1);
    expect(navigation.push).toHaveBeenLastCalledWith({ pathname: '/new', params: { draftId: acknowledgement.draftId } });
    expect(storage.getState().sessions).toBe(sessionsBefore);
  });
  it.each(['agent', 'mcp'] as const)('executes Find, Next and workspace list through the real app executor on %s', async surface => {
    const find = createFindSurfaceRegistry();
    releases.push(registerFindActionRuntime(find));
    find.register({ surfaceId: 'chat:caller-session', containsFocus: () => true,
      open() {}, isOpen: () => true, isInputFocused: () => true, controller: {
        query: 'private corpus query', options: { regex: false, matchCase: false },
        status: { kind: 'results', current: 0, total: 2, coverage: 'loaded' }, capabilities: { regex: true, stop: true },
        setQuery() {}, setOptions() {}, step() {}, stop() {}, close() {},
      } });
    let navigatedHome: string | null | undefined;
    // The mounted navigation effect is the UI boundary; Account capture, policy,
    // schemas, Action executor and runtime registry above it remain real.
    releases.push(registerPendingNavigationRuntime(async options => {
      navigatedHome = options.expectedServerId; return { status: 'opened' };
    }));
    const state = createWorkspaceState(createWorkspaceEmptyTab('visible-tab'));
    releases.push(registerMountedWorkspaceAction(async ({ actionId }) => {
      if (actionId !== 'workspace.tabs.list') throw new Error('unexpected Action');
      return projectWorkspaceTabsList(state);
    }));
    // Only the network hop is replaced. Both dispatchers and both canonical
    // executors run, including the real credential/store/network testkit.
    const receive = createUiClientActionReverseHandler({ serverId, accountId: 'relay-account', isCurrent: () => true });
    const clientActionExecute = createClientActionReverseDispatcher(() => ({
      hasConnectedClientRpcHandler: method => method === RPC_METHODS.UI_ACTION_EXECUTE
        || method === `${RPC_METHODS.UI_ACTION_EXECUTE}.session.${encodeURIComponent(JSON.stringify('caller-session'))}`,
      callConnectedClientRpc: async (_method, payload, options) => {
        expect(UiActionDispatchRequestV1Schema.parse(payload).context).toMatchObject({ surface, authority: 'account_automation' });
        options.onIssued();
        return { ok: true, result: await receive(payload, { signal: options.signal ?? new AbortController().signal }) };
      },
    }));
    const caller = createActionExecutor({ clientActionExecute } as unknown as ActionExecutorDeps);
    const context = { surface, authority: 'account_automation' as const, defaultSessionId: 'caller-session' };
    expect(await caller.execute('ui.find', { op: 'read' }, context)).toEqual({ ok: true,
      result: { status: 'results', current: 0, total: 2, coverage: 'loaded' } });
    expect(await caller.execute('session.pending.next', {}, context)).toEqual({ ok: true, result: { status: 'opened' } });
    expect(navigatedHome).toBe(serverId);
    expect(await caller.execute('workspace.tabs.list', {}, context)).toEqual({ ok: true, result: projectWorkspaceTabsList(state) });
  });

  it.each(['ui', 'agent', 'mcp'] as const)('reuses a same-Home Voice carrier through the admitted client continuation on %s', async (surface) => {
    const previousAdapters = getVoiceAdapterRegistry().list();
    registerVoiceAdapters([createLocalConversationVoiceAdapter()]);
    releases.push(() => registerVoiceAdapters(previousAdapters));
    const rootId = 'teleport-root';
    const carrierId = 'teleport-carrier';
    const machine = createMachineFixture({ id: 'teleport-machine', activeAt: Date.now(),
      storageMode: 'plain', dataEncryptionKey: MACHINE_PLAIN_DATA_KEY_MARKER });
    const machineRow = createPlainMachineRowFixture({ id: machine.id, accountId: 'relay-account' });
    homes.answer(serverId, '/v1/machines', { body: [machineRow] });
    homes.answer(serverId, `/v1/machines/${machine.id}`, { body: { machine: machineRow } });
    const resumedCarrierIds: string[] = [];
    answerDaemonRpc = (qualifiedMethod, params, serverUrl) => {
      expect(serverUrl?.replace(/\/+$/, '')).toBe('https://relay.test');
      const separator = qualifiedMethod.indexOf(':');
      expect(qualifiedMethod.slice(0, separator)).toBe(machine.id);
      const method = qualifiedMethod.slice(separator + 1);
      if (method === RPC_METHODS.DAEMON_MERGED_CONTRIBUTION_REGISTRY_PROJECTION_DESCRIBE) {
        // This daemon has no optional installed-plugin projection. Bundled
        // Agent identity is resolved by the real canonical catalog owner.
        return { error: 'RPC method not found', errorCode: 'RPC_METHOD_NOT_FOUND' };
      }
      if (method !== RPC_METHODS.SPAWN_HAPPY_SESSION && method !== RPC_METHODS.SPAWN_HAPPY_SESSION_PROVIDER_SAFE) {
        throw new Error('Unexpected Voice daemon method: ' + method);
      }
      const resume = SessionResumeRequestV1Schema.parse(params);
      expect(resume).toMatchObject({ type: 'resume-session', sessionId: carrierId,
        directory: '/Users/tester/project', agentTarget: { kind: 'agent',
          identity: { pluginId: 'happier.agent.codex', localId: 'codex' } } });
      resumedCarrierIds.push(resume.sessionId);
      return { type: 'success', sessionId: resume.sessionId };
    };
    const voice = voiceSettingsParse({ providerId: 'local_conversation', providers: {
      local_conversation: { schemaVersion: 1, config: {
        conversationMode: 'agent', agent: { stayInVoiceHome: false, teleportEnabled: true },
      } },
    } });
    const previousVoice = storage.getState().settings.voice;
    releases.push(() => storage.setState(state => ({ settings: { ...state.settings, voice: previousVoice } })));
    storage.setState(state => ({ ...state,
      settings: { ...state.settings, voice },
      machines: { [machine.id]: machine }, machineListByServerId: { [serverId]: [machine] },
    }));
    const metadata = { path: '/Users/tester/project', homeDir: '/Users/tester',
      host: 'tester.local', machineId: machine.id, flavor: 'codex',
      codexBackendMode: 'appServer', codexSessionId: 'teleport-root-thread' };
    const carrierMetadata = { ...metadata,
      codexSessionId: 'teleport-carrier-thread',
      // Reuse requires the carrier's admitted permission to match the Voice recipe.
      permissionMode: 'read-only' as const,
      systemSessionV1: { v: 1 as const, key: 'voice_conversation', hidden: true },
      voiceConversationScopeV1: { v: 1 as const, kind: 'session_root' as const, sessionRootId: rootId },
    };
    storage.getState().applySessions([
      createSessionFixture({ id: rootId, serverId, metadata }),
      createSessionFixture({ id: carrierId, serverId, metadata: carrierMetadata }),
    ]);
    let carrier = createPlainSessionCurrentProjectionRecordFixture({ id: carrierId, metadata: carrierMetadata });
    const root = createPlainSessionCurrentProjectionRecordFixture({ id: rootId, metadata });
    homes.answer(serverId, `GET /v2/sessions/${rootId}${buildSessionDetailAccessProjectionQuery(serverId)}`, { body: { session: root } });
    const carrierPath = `/v2/sessions/${carrierId}`;
    homes.answer(serverId, `GET ${carrierPath}${buildSessionDetailAccessProjectionQuery(serverId)}`, { select: () => ({ body: { session: carrier } }) });
    const sessionBatch = createSessionReadBatchHttpBoundary(request => request.path === '/v2/sessions/read-batch' ? undefined
      : homes.request(request.url, { method: request.method, headers: request.headers, signal: request.signal }));
    homes.answer(serverId, 'POST /v2/sessions/read-batch', { select: async (body, request) => {
      const url = new URL(request.url);
      const response = await sessionBatch.handle({ url, path: url.pathname, home: serverId, accountId: 'relay-account',
        method: 'POST', headers: new Headers(request.init?.headers), signal: request.signal, body });
      if (!response) throw new Error('Expected the canonical Session batch fixture to respond');
      return { status: response.status, body: await response.json() };
    } });
    homes.answer(serverId, `PATCH ${carrierPath}`, { select: input => {
      // Only the Home's HTTP tuple storage/ACK is replaced; Sync's parser,
      // privacy projection, binding and carrier custody remain real.
      const patch = SessionMetadataTuplePatchV1Schema.parse(input);
      if (patch.mode !== 'owner') throw new Error('Expected an owner metadata tuple');
      expect(patch.sharedMetadata.expectedVersion).toBe(carrier.metadataVersion);
      expect(patch.agentState.expectedVersion).toBe(carrier.agentStateVersion);
      carrier = { ...carrier, metadata: patch.sharedMetadata.ciphertext,
        metadataVersion: carrier.metadataVersion + 1, ownerMetadata: patch.ownerMetadata,
        agentState: patch.agentState.ciphertext, agentStateVersion: carrier.agentStateVersion + 1 };
      return { body: SessionMetadataTuplePatchSuccessV1Schema.parse({ success: true,
        metadataLayoutVersion: 1, sharedMetadata: { version: carrier.metadataVersion },
        agentState: { version: carrier.agentStateVersion } }) };
    } });
    releases.push(() => voiceSessionBindingStore.getState().unbind(carrierId));
    const receive = createUiClientActionReverseHandler({ serverId, accountId: 'relay-account', isCurrent: () => true });
    const clientActionExecute = createClientActionReverseDispatcher(() => ({
      hasConnectedClientRpcHandler: method => method === RPC_METHODS.UI_ACTION_EXECUTE,
      callConnectedClientRpc: async (_method, payload, options) => {
        options.onIssued();
        return { ok: true, result: await receive(payload, { signal: options.signal ?? new AbortController().signal }) };
      },
    }));
    const caller = createActionExecutor({ clientActionExecute });
    const result = await caller.execute('ui.voice_agent.teleport', { sessionId: rootId },
      { surface, authority: surface === 'ui' ? 'present_user' : 'account_automation',
        ...(surface === 'agent' ? { defaultSessionId: rootId } : {}) });
    expect(result)
      .toEqual({ ok: true, result: { ok: true, sessionId: rootId } });
    expect(resumedCarrierIds).toEqual([carrierId]);
    expect(voiceSessionBindingStore.getState().getByControlSessionId(VOICE_AGENT_GLOBAL_SESSION_ID))
      .toMatchObject({ conversationSessionAddress: { serverId, sessionId: carrierId },
        targetSessionAddress: { serverId, sessionId: rootId } });
    expect(carrier.metadataVersion).toBeGreaterThan(1);
    expect(homes.requestsFor(carrierPath).every(request => request.serverId === serverId)).toBe(true);
    if (surface === 'agent') {
      const committedVersion = carrier.metadataVersion;
      storage.getState().applySessions([createSessionFixture({ id: 'another-root', serverId, metadata })]);
      expect(await caller.execute('ui.voice_agent.teleport', { sessionId: 'another-root' }, {
        surface, authority: 'account_automation', defaultSessionId: rootId,
      })).toMatchObject({ ok: false, errorCode: 'unsupported_action' });
      expect(homes.requests.some(request => request.path.startsWith('/v2/sessions/another-root'))).toBe(false);
      expect(carrier.metadataVersion).toBe(committedVersion);
      expect(voiceSessionBindingStore.getState().getByControlSessionId(VOICE_AGENT_GLOBAL_SESSION_ID)?.targetSessionAddress)
        .toEqual({ serverId, sessionId: rootId });
    }
  });

  it('refuses Voice teleport before carrier publication when the target, provider, binding or relay is unavailable', async () => {
    const previousVoice = storage.getState().settings.voice;
    releases.push(() => storage.setState(state => ({ settings: { ...state.settings, voice: previousVoice } })));
    const receive = createUiClientActionReverseHandler({ serverId, accountId: 'relay-account', isCurrent: () => true });
    const connected = () => ({
      hasConnectedClientRpcHandler: (method: string) => method === RPC_METHODS.UI_ACTION_EXECUTE,
      callConnectedClientRpc: async (_method: string, payload: unknown, options: { onIssued(): void; signal?: AbortSignal }) => {
        options.onIssued();
        return { ok: true as const, result: await receive(payload, { signal: options.signal ?? new AbortController().signal }) };
      },
    });
    const caller = createActionExecutor({ clientActionExecute: createClientActionReverseDispatcher(connected) });
    const context = { surface: 'ui' as const, authority: 'present_user' as const };
    expect(await caller.execute('ui.voice_agent.teleport', {}, context)).toMatchObject({ ok: false, errorCode: 'session_not_selected' });
    for (const [agent, code] of [
      [{ stayInVoiceHome: false, teleportEnabled: false }, 'VOICE_TELEPORT_DISABLED'],
      [{ stayInVoiceHome: true, teleportEnabled: true }, 'VOICE_TELEPORT_BLOCKED_BY_HOME'],
    ] as const) {
      storage.setState(state => ({ settings: { ...state.settings, voice: voiceSettingsParse({
        providerId: 'local_conversation', providers: { local_conversation: { schemaVersion: 1,
          config: { conversationMode: 'agent', agent } } },
      }) } }));
      expect(await caller.execute('ui.voice_agent.teleport', { sessionId: 'unbound-root' }, context))
        .toMatchObject({ ok: false, errorCode: code });
    }
    const previousAdapters = getVoiceAdapterRegistry().list();
    registerVoiceAdapters([]);
    releases.push(() => registerVoiceAdapters(previousAdapters));
    storage.setState(state => ({ settings: { ...state.settings, voice: voiceSettingsParse({
      providerId: 'local_conversation', providers: { local_conversation: { schemaVersion: 1,
        config: { conversationMode: 'agent', agent: { stayInVoiceHome: false, teleportEnabled: true } } } },
    }) } }));
    expect(await caller.execute('ui.voice_agent.teleport', { sessionId: 'unbound-root' }, context))
      .toMatchObject({ ok: false, errorCode: 'VOICE_TELEPORT_UNAVAILABLE' });
    storage.setState(state => ({ settings: { ...state.settings, voice: voiceSettingsParse({ providerId: 'off' }) } }));
    expect(await caller.execute('ui.voice_agent.teleport', { sessionId: 'unbound-root' }, context))
      .toMatchObject({ ok: false, errorCode: 'VOICE_TELEPORT_UNAVAILABLE' });
    const unavailable = createActionExecutor({ clientActionExecute: createClientActionReverseDispatcher(() => null) });
    expect(await unavailable.execute('ui.voice_agent.teleport', { sessionId: 'unbound-root' }, context))
      .toMatchObject({ ok: false, errorCode: 'machine_transport_unavailable' });
    expect(homes.requests.some(request => request.path.startsWith('/v2/sessions/unbound-root'))).toBe(false);
  });

  it('does not create a second approval at the trusted continuation', async () => {
    homes.answer(serverId, '/v2/account/settings', { body: { content: { t: 'plain', v: {
      actionsSettingsV1: { v: 1, actions: { 'ui.find': { approvalRequiredSurfaces: ['mcp'] } } },
    } }, version: 1 } });
    const receive = createUiClientActionReverseHandler({ serverId, accountId: 'relay-account', isCurrent: () => true });
    expect(await receive({ v: 1, actionId: 'ui.find', input: { op: 'read' }, context: { surface: 'mcp', authority: 'account_automation' } },
      { signal: new AbortController().signal })).toEqual({ v: 1, execution: { ok: true, result: { status: 'noMountedSurface' } } });
    expect(homes.artifacts(serverId).list()).toEqual([]);
  });

  it('refuses a caller-authored bypass or another Account before disclosure', async () => {
    const receive = createUiClientActionReverseHandler({ serverId, accountId: 'another-account', isCurrent: () => true });
    const request = { v: 1, actionId: 'ui.find', input: { op: 'read' }, context: { surface: 'agent', authority: 'account_automation' } };
    expect(await receive({ ...request, context: { ...request.context, bypassApprovals: true } }, { signal: new AbortController().signal }))
      .toMatchObject({ execution: { ok: false, errorCode: 'invalid_action_input' } });
    expect(await receive(request, { signal: new AbortController().signal }))
      .toMatchObject({ execution: { ok: false, errorCode: 'action_account_scope_changed' } });
  });

  it('withholds a retired Account read without claiming that an effect may have happened', async () => {
    let current = true;
    const state = createWorkspaceState(createWorkspaceEmptyTab('private-tab'));
    releases.push(registerMountedWorkspaceAction(async ({ actionId }) => {
      if (actionId !== 'workspace.tabs.list') throw new Error('Unexpected Action');
      current = false;
      return projectWorkspaceTabsList(state);
    }));
    const receive = createUiClientActionReverseHandler({ serverId, accountId: 'relay-account', isCurrent: () => current });
    expect(await receive({ v: 1, actionId: 'workspace.tabs.list', input: {},
      context: { surface: 'agent', authority: 'account_automation' } }, { signal: new AbortController().signal }))
      .toEqual({ v: 1, execution: { ok: false, errorCode: 'action_account_scope_changed', error: 'action_account_scope_changed' } });
  });

  it('keeps a content-free cause when an issued client effect loses its Account before its receipt', async () => {
    let current = true;
    releases.push(registerPendingNavigationRuntime(async () => {
      current = false;
      return { status: 'none' };
    }));
    const receive = createUiClientActionReverseHandler({ serverId, accountId: 'relay-account', isCurrent: () => current });
    expect(await receive({ v: 1, actionId: 'session.pending.next', input: {},
      context: { surface: 'agent', authority: 'account_automation' } }, { signal: new AbortController().signal }))
      .toEqual({ v: 1, execution: { ok: false, errorCode: 'outcome_uncertain', error: 'outcome_uncertain',
        details: { reason: 'client_account_scope_changed' } } });
  });

  it('keeps a mounted Machine continuation current when another Machine appears, and retires it on unmount', async () => {
    const { ClientActionReverseRuntime } = await import('@/components/appShell/runtime/ClientActionReverseRuntime');
    const machine = createMachineFixture({ id: 'machine-one', activeAt: Date.now() });
    const another = createMachineFixture({ id: 'machine-two', activeAt: Date.now() });
    await act(async () => {
      storage.setState(state => ({ ...state, profile: { ...(state.profile ?? {}), id: 'relay-account' },
        machines: { [machine.id]: machine }, machineListByServerId: {} }));
    });
    // Observe the real registry, not a replacement for its retirement behavior.
    const registered = vi.spyOn(apiSocket, 'registerMachineScopedRpcHandler');
    releases.push(() => registered.mockRestore());
    const screen = await renderScreen(React.createElement(ClientActionReverseRuntime));
    const initial = registered.mock.calls.find(([id, method]) => id === machine.id && method === RPC_METHODS.UI_ACTION_EXECUTE);
    if (!initial) throw new Error('Mounted client did not register its Action handler');
    const receive = initial[2];
    const request = { v: 1, actionId: 'ui.find', input: { op: 'read' }, context: { surface: 'agent', authority: 'account_automation' } };
    expect(await receive(request, { signal: new AbortController().signal }))
      .toEqual({ v: 1, execution: { ok: true, result: { status: 'noMountedSurface' } } });
    await act(async () => {
      storage.setState(state => ({ ...state, machines: { [machine.id]: machine, [another.id]: another } }));
    });
    expect(await receive(request, { signal: new AbortController().signal }))
      .toMatchObject({ execution: { ok: true, result: { status: 'noMountedSurface' } } });
    await screen.unmount();
    expect(await receive(request, { signal: new AbortController().signal }))
      .toMatchObject({ execution: { ok: false, errorCode: 'target_unavailable' } });
  });
});
