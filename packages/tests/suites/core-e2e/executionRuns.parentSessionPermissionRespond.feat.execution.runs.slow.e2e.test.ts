import { afterAll, describe, expect, it, onTestFailed } from 'vitest';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { ExecutionRunGetResponseSchema, ExecutionRunStartResponseSchema, SessionExecutionRunPendingEnqueueRequestV1Schema, buildAccountStoredContentCompatibilityHttpHeadersV1, CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION, withParticipantRecipientV1 } from '@happier-dev/protocol';
import { getActionSpec } from '@happier-dev/protocol/actions';
import { MACHINE_UPDATE_OPERATION_PROTOCOL_CAPABILITIES_EVENT_V1 } from '@happier-dev/protocol/machines/operationProtocolCapabilitiesV1';
import { SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc';

import { createRunDirs } from '../../src/testkit/runDir';
import { startServerLight, type StartedServer } from '../../src/testkit/process/serverLight';
import { resolveCliTestLaunchSpec } from '../../src/testkit/process/cliLaunchSpec';
import { fetchMachineIdentity } from '../../src/testkit/machineIdentity';
import { createTestAuth } from '../../src/testkit/auth';
import { createMachineScopedSocketCollector, createUserScopedSocketCollector } from '../../src/testkit/socketClient';
import { startTestDaemon, type StartedDaemon } from '../../src/testkit/daemon/daemon';
import { daemonControlPostJson } from '../../src/testkit/daemon/controlServerClient';
import { waitFor } from '../../src/testkit/timing';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { fakeClaudeFixturePath } from '../../src/testkit/fakeClaude';
import { callLegacyEncryptedSessionRpc } from '../../src/testkit/sessionRpc';
import { decryptLegacyBase64, encryptLegacyBase64 } from '../../src/testkit/messageCrypto';
import { fetchAllMessages, fetchAllSidechainMessages, fetchSessionV2 } from '../../src/testkit/sessions';
import { fetchJson } from '../../src/testkit/http';
import { listPendingQueueV2 } from '../../src/testkit/pendingQueueV2';
import { waitForDaemonMachineIdFromCliSettings } from '../../src/testkit/uiE2e/daemonMachineId';
import { startHttpRequestRecordingProxy } from '../../src/testkit/httpRequestRecordingProxy';

const run = createRunDirs({ runLabel: 'core' });
const historicalSourceRoot = process.env.HAPPIER_E2E_RECOVERY_PREDECESSOR_ROOT;
const correctedRollbackSourceRoot = process.env.HAPPIER_E2E_RECOVERY_CORRECTED_ROLLBACK_ROOT;

function readRetainedCapabilityRow(server: StartedServer, machineId: string) {
  using db = new DatabaseSync(join(server.dataDir, 'happier-server-light.sqlite'), { readOnly: true });
  return db.prepare(`SELECT "operationProtocolCapabilities", "operationProtocolCapabilitiesRevision"
    FROM "Machine" WHERE "id" = ?`).get(machineId);
}

async function readHomePendingInputVersion(baseUrl: string) {
  const features = await fetchJson<{ capabilities?: { session?: { pendingInput?: { protocolVersion?: number } } } }>(
    `${baseUrl}/v1/features`,
  );
  expect(features.status).toBe(200);
  return features.data.capabilities?.session?.pendingInput?.protocolVersion;
}

async function waitForMachineAdmission(baseUrl: string, token: string, machineId: string, versions: readonly number[]) {
  await waitFor(async () => {
    const machine = await fetchMachineIdentity({ baseUrl, token, machineId });
    if (!machine.operationProtocolCapabilitiesRevision) return false;
    expect(machine.operationProtocolCapabilities).toMatchObject({
      sessionInputAdmission: { protocolVersions: versions },
    });
    return true;
  }, { timeoutMs: 45_000 });
}

function createAnyObjectSchema<T>(): { safeParse: (input: unknown) => { success: true; data: T } | { success: false } } {
  return {
    safeParse(input: unknown) {
      return input && typeof input === 'object' ? { success: true, data: input as T } : { success: false };
    },
  };
}

function readPermissionRequestFromAgentState(agentState: unknown): Readonly<{
  requestId: string;
  responseTarget: Readonly<Record<string, unknown>> | null;
}> | null {
  if (!agentState || typeof agentState !== 'object' || Array.isArray(agentState)) return null;
  const state = agentState as Record<string, unknown>;
  const requests = state.requests;
  if (!requests || typeof requests !== 'object' || Array.isArray(requests)) return null;

  for (const [requestId, requestValue] of Object.entries(requests as Record<string, unknown>)) {
    if (!requestValue || typeof requestValue !== 'object' || Array.isArray(requestValue)) continue;
    const request = requestValue as Record<string, unknown>;
    const executionRun = request.arguments && typeof request.arguments === 'object' && !Array.isArray(request.arguments)
      ? (request.arguments as Record<string, unknown>).executionRun
      : null;
    if (!executionRun || typeof executionRun !== 'object' || Array.isArray(executionRun)) continue;
    const responseTarget = (executionRun as Record<string, unknown>).responseTarget;
    if (!responseTarget || typeof responseTarget !== 'object' || Array.isArray(responseTarget)) continue;
    if ((responseTarget as Record<string, unknown>).kind !== 'execution_run_host_bridge') continue;

    return {
      requestId,
      responseTarget: responseTarget as Readonly<Record<string, unknown>>,
    };
  }

  return null;
}

function requirePermissionRequest(
  value: Readonly<{
    requestId: string;
    responseTarget: Readonly<Record<string, unknown>> | null;
  }> | null,
): Readonly<{
  requestId: string;
  responseTarget: Readonly<Record<string, unknown>> | null;
}> {
  if (!value) {
    throw new Error('Expected execution-run permission request to be mirrored into agentState');
  }
  return value;
}

describe('core e2e: execution runs (parent-session permission response)', () => {
  let server: StartedServer | null = null;
  let daemon: StartedDaemon | null = null;
  let proxy: Awaited<ReturnType<typeof startHttpRequestRecordingProxy>> | null = null;

  afterAll(async () => {
    await daemon?.stop().catch(() => {});
    await proxy?.stop();
    await server?.stop();
  }, 60_000);

  const roundTrips: { title: string; daemonSourceRoot?: string }[] = [
    { title: 'surfaces a permission request and completes the parent-session approval round trip' },
    ...(historicalSourceRoot ? [{
      title: 'version-skew: current Home refuses recovery before insertion and delivers V1 to the predecessor daemon',
      daemonSourceRoot: historicalSourceRoot,
    }] : []),
  ];

  it.each(roundTrips)('$title', async ({ daemonSourceRoot }) => {
    let phase = 'start Home';
    onTestFailed(() => console.error(`Execution Run admission last phase: ${phase}`));
    const testDir = run.testDir(`execution-runs-parent-session-permission-${randomUUID()}`);
    server = await startServerLight({ testDir, dbProvider: 'sqlite' });
    const auth = await createTestAuth(server.baseUrl);
    let suppressedAck: { localId: string; kind: 'claim' | 'accept'; count: number } | null = null;
    proxy = daemonSourceRoot ? null : await startHttpRequestRecordingProxy({
      targetBaseUrl: server.baseUrl,
      rewriteResponseBody: {
        when: request => request.method === 'GET' && request.path.startsWith('/v1/updates/'),
        rewrite: (_request, body) => {
          const fault = suppressedAck;
          if (!fault) return body;
          const previousCount = fault.count;
          const packets = body.split('\x1e').filter(packet => {
            if (!/^43\d+\[/.test(packet) || !packet.includes(`"localId":"${fault.localId}"`)) return true;
            if (!packet.includes(fault.kind === 'claim' ? '"didMaterialize":true' : '"didResolve":true')) return true;
            fault.count++;
            return false;
          });
          // Lose the settlement response at the transport boundary and let the
          // Session reconnect and reoffer its witnessed acceptance.
          if (fault.kind === 'accept' && fault.count > previousCount) return '1';
          // An Engine.IO no-op keeps a polling reply valid when it carried only the lost ACK.
          return packets.join('\x1e') || '6';
        },
      },
    });

    const daemonHomeDir = resolve(join(testDir, 'daemon-home'));
    const workspaceDir = resolve(join(testDir, 'workspace'));
    await mkdir(daemonHomeDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const secret = auth.accountSigningSeed;
    const daemonServerUrl = proxy?.baseUrl ?? server.baseUrl;
    await seedCliAuthForTestAccount({ cliHome: daemonHomeDir, serverUrl: daemonServerUrl, auth, mode: 'legacy' });

    const fakeClaudePath = fakeClaudeFixturePath();
    const fakeClaudeLog = resolve(join(testDir, 'fake-claude.jsonl'));

    const environmentVariables = {
      HAPPIER_VARIANT: 'dev',
      HAPPIER_DISABLE_CAFFEINATE: '1',
      HAPPIER_HOME_DIR: daemonHomeDir,
      HAPPIER_SERVER_URL: daemonServerUrl,
      ...(proxy ? { HAPPIER_SOCKET_TRANSPORTS: 'polling', HAPPIER_SOCKET_FORCE_WEBSOCKET: '0' } : {}),
      HAPPIER_WEBAPP_URL: server.baseUrl,
      HAPPIER_CLAUDE_PATH: fakeClaudePath,
      HAPPIER_E2E_FAKE_CLAUDE_LOG: fakeClaudeLog,
      HAPPIER_E2E_FAKE_CLAUDE_SCENARIO: 'permission-prompt-write',
    };
    const daemonEnv = { ...process.env, CI: '1', ...environmentVariables };
    const cliLaunchSpec = daemonSourceRoot
      ? await resolveCliTestLaunchSpec({ testDir, env: daemonEnv }, {
        repoRoot: daemonSourceRoot,
        snapshotDir: resolve(testDir, 'predecessor-cli'),
        preferSourceEntrypoint: true,
      })
      : undefined;
    const bootDaemon = () => startTestDaemon({
      testDir,
      happyHomeDir: daemonHomeDir,
      env: daemonEnv,
      cliLaunchSpec,
    });
    const spawn = (runningDaemon: StartedDaemon, existingSessionId?: string) =>
      daemonControlPostJson<{ success: boolean; sessionId?: string }>({
        port: runningDaemon.state.httpPort,
        path: '/spawn-session',
        controlToken: runningDaemon.state.controlToken,
        body: {
          directory: workspaceDir,
          backendTarget: { kind: 'builtInAgent', agentId: 'claude' },
          terminal: { mode: 'plain' },
          environmentVariables,
          ...(existingSessionId ? { existingSessionId } : {}),
        },
        timeoutMs: 120_000,
      });
    phase = 'start daemon and parent Session';
    daemon = await bootDaemon();
    const spawnRes = await spawn(daemon);
    expect(spawnRes.status).toBe(200);
    expect(spawnRes.data.success).toBe(true);
    const sessionId = spawnRes.data.sessionId;
    expect(typeof sessionId).toBe('string');
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('Missing sessionId from daemon spawn-session');
    }

    const ui = createUserScopedSocketCollector(server.baseUrl, auth.token, { declareCurrentAccountStoredContentCompatibility: true });
    ui.connect();
    await waitFor(() => ui.isConnected(), { timeoutMs: 20_000 });

    try {
      phase = 'wait for parent Session permission request';
      const started = await callLegacyEncryptedSessionRpc({
        ui,
        sessionId,
        method: SESSION_RPC_METHODS.EXECUTION_RUN_START,
        req: {
          intent: 'delegate',
          backendTarget: { kind: 'builtInAgent', agentId: 'claude' },
          instructions: 'Write a file outside the workspace.',
          permissionMode: 'safe-yolo',
          retentionPolicy: 'resumable',
          runClass: 'long_lived',
          ioMode: 'streaming',
        },
        secret,
        schema: ExecutionRunStartResponseSchema,
        timeoutMs: 45_000,
      });

      expect(started.runId).toBeTypeOf('string');

      let permissionRequest: Readonly<{
        requestId: string;
        responseTarget: Readonly<Record<string, unknown>> | null;
      }> | null = null;
      await waitFor(async () => {
        const session = await fetchSessionV2(server!.baseUrl, auth.token, sessionId);
        const agentState = session.agentState ? decryptLegacyBase64(session.agentState, secret) : null;
        permissionRequest = readPermissionRequestFromAgentState(agentState);
        return Boolean(
          permissionRequest
          && permissionRequest.responseTarget?.runId === started.runId
          && permissionRequest.responseTarget?.callId === started.callId
          && permissionRequest.responseTarget?.sidechainId === started.sidechainId,
        );
      }, { timeoutMs: 120_000, intervalMs: 250 });

      expect(permissionRequest).not.toBeNull();
      const resolvedPermissionRequest = requirePermissionRequest(permissionRequest);
      expect(resolvedPermissionRequest.responseTarget).toMatchObject({
        kind: 'execution_run_host_bridge',
        sessionId,
        runId: started.runId,
        callId: started.callId,
        sidechainId: started.sidechainId,
        backendId: 'claude',
        providerRequestId: resolvedPermissionRequest.requestId,
      });

      // Exercise the actual Run-target HTTP boundary while the live Run awaits
      // permission, then remove these inputs before continuing its approval flow.
      // Target summaries must never leak into the parent Session's main queue.
      phase = 'admit explicit and omitted V1 requests';
      const targetMachineId = await waitForDaemonMachineIdFromCliSettings({ cliHomeDir: daemonHomeDir });
      const baseUrl = server.baseUrl;
      const runPendingUrl = (runId: string) =>
        `${baseUrl}/v2/sessions/${sessionId}/execution-runs/${encodeURIComponent(runId)}/pending`;
      const pendingUrl = runPendingUrl(started.runId);
      const headers = { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json',
        ...buildAccountStoredContentCompatibilityHttpHeadersV1(CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION) };
      const targetLocalIds: string[] = [];
      const assertTargetSummary = async (pendingCount: number, pendingOwnerCount: number, runId = started.runId) => {
        const target = await fetchJson<{ pending?: { localId: string; automated?: boolean; requestedAction?: unknown }[] }>(
          runPendingUrl(runId), { headers },
        );
        expect(target.status).toBe(200);
        expect(target.data).toMatchObject({
          recipient: { kind: 'execution_run', runId }, pendingCount, pendingOwnerCount,
        });
        expect(target.data.pending?.map(row => row.localId).sort()).toEqual([...targetLocalIds].sort());
        expect(await fetchSessionV2(server!.baseUrl, auth.token, sessionId)).toMatchObject({ pendingCount: 0, pendingOwnerCount: 0 });
        const mainQueue = await listPendingQueueV2({ baseUrl: server!.baseUrl, token: auth.token, sessionId });
        expect(mainQueue.status).toBe(200);
        expect(mainQueue.data.pending).toEqual([]);
        return target.data;
      };
      await assertTargetSummary(0, 0);

      const requestedAction = { v: 2, kind: 'recover_execution_run' } as const;
      const sendAction = getActionSpec('session.message.send');
      const actionInput = { sessionId, localId: randomUUID(), message: 'Recover this Run', requestedAction };
      expect(sendAction.inputSchema.safeParse(actionInput).success).toBe(false);
      expect(sendAction.inputSchema.safeParse({
        ...actionInput, recipient: { kind: 'execution_run', runId: started.runId },
      }).success).toBe(true);

      const createRunInput = (runId: string, localId: string, text: string, recovery = true) => {
        const recipient = { kind: 'execution_run', runId } as const;
        return JSON.stringify({
          v: 1, localId, targetMachineId,
          ...(recovery ? {} : { messageRole: 'user' }),
          requestedAction: recovery ? requestedAction : { v: 1, kind: 'enqueue' },
          content: { t: 'encrypted', c: encryptLegacyBase64({
            role: 'user', content: { type: 'text', text },
            meta: withParticipantRecipientV1({ source: 'ui' }, recipient),
          }, secret) },
        });
      };
      const sendRunInput = (runId: string, body: string) =>
        fetchJson<{ code?: string; pendingVersion?: number }>(runPendingUrl(runId), { method: 'POST', headers, body });
      const transcriptByLocalId = (localId: string) =>
        fetchJson(`${baseUrl}/v2/sessions/${sessionId}/messages/by-local-id/${localId}`, { headers });

      for (const automated of [true, false]) {
        const localId = randomUUID();
        const content = {
          role: 'user', content: { type: 'text', text: automated ? 'Safe automated Run follow-up' : 'Safe owner Run follow-up' },
          meta: { source: 'ui', sentFrom: 'cli', ...(automated ? { automatedSource: 'harness' } : {}) },
        };
        const body = SessionExecutionRunPendingEnqueueRequestV1Schema.parse({
          v: 1, localId, targetMachineId, automated, messageRole: 'user',
          ...(automated ? {} : { requestedAction: { v: 1, kind: 'enqueue' } }),
          content: { t: 'encrypted', c: encryptLegacyBase64(content, secret) },
        });
        const enqueued = await fetchJson(pendingUrl, { method: 'POST', headers, body: JSON.stringify(body) });
        expect(enqueued.status).toBe(200);
        targetLocalIds.push(localId);
        const target = await assertTargetSummary(targetLocalIds.length, automated ? 0 : 1);
        expect(target.pending?.find(row => row.localId === localId)).toMatchObject({
          automated, requestedAction: { v: 1, kind: 'enqueue' },
        });
      }
      for (const localId of [...targetLocalIds]) {
        const deleted = await fetchJson(`${pendingUrl}/${encodeURIComponent(localId)}`, { method: 'DELETE', headers });
        expect(deleted.status).toBe(200);
        targetLocalIds.splice(targetLocalIds.indexOf(localId), 1);
        await assertTargetSummary(targetLocalIds.length, targetLocalIds.length);
      }

      phase = 'settle the parent Session permission response';
      const approved = await callLegacyEncryptedSessionRpc({
        ui,
        sessionId,
        method: `${sessionId}:permission`,
        req: { id: resolvedPermissionRequest.requestId, approved: true },
        secret,
        schema: createAnyObjectSchema<{ ok: boolean }>(),
        timeoutMs: 45_000,
      });
      expect(approved).toMatchObject({ ok: true });

      await waitFor(async () => {
        const session = await fetchSessionV2(server!.baseUrl, auth.token, sessionId);
        const agentState = session.agentState ? decryptLegacyBase64(session.agentState, secret) : null;
        if (!agentState || typeof agentState !== 'object' || Array.isArray(agentState)) return false;
        const state = agentState as Record<string, unknown>;
        const requests = state.requests && typeof state.requests === 'object' && !Array.isArray(state.requests)
          ? state.requests as Record<string, unknown>
          : {};
        const completedRequests = state.completedRequests && typeof state.completedRequests === 'object' && !Array.isArray(state.completedRequests)
          ? state.completedRequests as Record<string, { status?: unknown }>
          : {};
        return !Object.prototype.hasOwnProperty.call(requests, resolvedPermissionRequest.requestId)
          && completedRequests[resolvedPermissionRequest.requestId]?.status === 'approved';
      }, { timeoutMs: 120_000, intervalMs: 250 });

      const finalSession = await fetchSessionV2(server.baseUrl, auth.token, sessionId);
      const finalAgentState = finalSession.agentState ? decryptLegacyBase64(finalSession.agentState, secret) : null;
      expect(finalAgentState).not.toBeNull();
      const finalState = finalAgentState as Record<string, unknown>;
      const finalCompletedRequests = finalState.completedRequests && typeof finalState.completedRequests === 'object' && !Array.isArray(finalState.completedRequests)
        ? finalState.completedRequests as Record<string, { status?: unknown }>
        : {};
      expect(finalCompletedRequests[resolvedPermissionRequest.requestId]).toMatchObject({ status: 'approved' });

      const startFailedBoundedRun = async (phase: string) => {
        const run = await callLegacyEncryptedSessionRpc({
          ui, sessionId, secret,
          method: SESSION_RPC_METHODS.EXECUTION_RUN_START,
          req: {
            intent: 'delegate', backendTarget: { kind: 'builtInAgent', agentId: 'claude' },
            instructions: `HAPPIER_E2E_RUN_FAIL_${phase}`, permissionMode: 'read_only',
            retentionPolicy: 'resumable', runClass: 'bounded', ioMode: 'streaming',
          },
          schema: ExecutionRunStartResponseSchema, timeoutMs: 45_000,
        });
        await waitFor(async () => {
          const observed = await callLegacyEncryptedSessionRpc({
            ui, sessionId, secret,
            method: SESSION_RPC_METHODS.EXECUTION_RUN_GET, req: { runId: run.runId },
            schema: ExecutionRunGetResponseSchema, timeoutMs: 10_000,
          });
          return observed.run.status === 'failed' && observed.run.lifecycle?.state === 'recoverable_with_input';
        }, { timeoutMs: 60_000, intervalMs: 250 });
        return run;
      };

      const assertRunInputDelivery = async (
        target: { runId: string; sidechainId: string },
        localId: string,
        marker: string,
      ) => {
        await waitFor(async () => {
          const rows = await fetchAllSidechainMessages({ baseUrl, token: auth.token, sessionId, sidechainId: target.sidechainId });
          const anchor = rows.find(row => row.localId === localId && row.messageRole === 'user');
          const output = rows.find(row => row.messageRole === 'agent'
            && JSON.stringify(decryptLegacyBase64(row.content.c, secret)).includes(marker));
          if (!anchor || !output) return false;
          expect(rows.filter(row => row.localId === localId)).toHaveLength(1);
          expect(output.seq).toBeGreaterThan(anchor.seq);
          return true;
        }, { timeoutMs: 60_000, intervalMs: 250 });
        const main = await fetchAllMessages(baseUrl, auth.token, sessionId);
        expect(main.some(row => row.localId === localId)).toBe(false);
      };

      if (daemonSourceRoot) {
        phase = 'check recovery refusal and V1 delivery with the predecessor daemon';
        expect(await readHomePendingInputVersion(baseUrl)).toBeGreaterThanOrEqual(6);
        await waitForMachineAdmission(baseUrl, auth.token, targetMachineId, [1, 2]);
        const failed = await startFailedBoundedRun('predecessor');
        const refusedId = randomUUID();
        const pendingBefore = await assertTargetSummary(0, 0, failed.runId);
        const refused = await sendRunInput(failed.runId, createRunInput(failed.runId, refusedId, 'Incompatible recovery'));
        expect(refused).toMatchObject({ status: 400, data: { code: 'session_input_target_update_required' } });
        expect(await assertTargetSummary(0, 0, failed.runId)).toEqual(pendingBefore);
        expect((await transcriptByLocalId(refusedId)).status).toBe(404);
        {
          using db = new DatabaseSync(join(server.dataDir, 'happier-server-light.sqlite'), { readOnly: true });
          expect(db.prepare('SELECT id FROM "SessionPendingMessage" WHERE "sessionId" = ? AND "localId" = ?')
            .get(sessionId, refusedId)).toBeUndefined();
        }

        for (const form of ['explicit', 'omitted']) {
          const localId = randomUUID();
          const marker = `HAPPIER_E2E_RUN_ORDINARY_${form}`;
          const body = JSON.parse(createRunInput(started.runId, localId, marker, false));
          if (form === 'omitted') delete body.requestedAction;
          expect((await sendRunInput(started.runId, JSON.stringify(body))).status).toBe(200);
          await assertRunInputDelivery(started, localId, marker);
        }
        console.info('version-skew: predecessor daemon published [1,2], bounded recovery refused before insertion, both V1 forms delivered');
        return;
      }

      phase = 'deliver a V1 Run request';
      const ordinaryLocalId = randomUUID();
      const ordinaryText = 'HAPPIER_E2E_RUN_ORDINARY_live';
      expect((await sendRunInput(started.runId, createRunInput(started.runId, ordinaryLocalId, ordinaryText, false))).status).toBe(200);
      await waitFor(async () => (await transcriptByLocalId(ordinaryLocalId)).status === 200,
        { timeoutMs: 45_000, intervalMs: 250 });

      const assertRecoveryDelivery = async (
        target: { runId: string; sidechainId: string },
        localId: string,
        marker: string,
        predecessorMarker = marker.replace('_RECOVER_', '_FAIL_'),
      ) => {
        await assertRunInputDelivery(target, localId, marker);
        const providerInputs = (await readFile(fakeClaudeLog, 'utf8')).split('\n')
          .filter(line => line.includes('"type":"guarded_run_input"'))
          .map(line => JSON.parse(line) as { marker: string; sessionId: string });
        const failed = providerInputs.find(input => input.marker === predecessorMarker);
        expect(failed?.sessionId).toBeTypeOf('string');
        const delivered = providerInputs.filter(input => input.marker === marker);
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.sessionId).toBe(failed?.sessionId);
      };

      phase = 'recover an online Run after a lost acknowledgement';
      const online = await startFailedBoundedRun('online');
      const onlineId = randomUUID();
      const onlineMarker = 'HAPPIER_E2E_RUN_RECOVER_online';
      const onlineBody = createRunInput(online.runId, onlineId, onlineMarker);
      const acceptanceFault = { localId: onlineId, kind: 'accept' as const, count: 0 };
      suppressedAck = acceptanceFault;
      const duplicate = await Promise.all([sendRunInput(online.runId, onlineBody), sendRunInput(online.runId, onlineBody)]);
      expect(duplicate.map(result => result.status)).toEqual([200, 200]);
      await assertRecoveryDelivery(online, onlineId, onlineMarker);
      expect(acceptanceFault.count).toBe(1);
      suppressedAck = null;
      expect((await sendRunInput(online.runId, onlineBody)).status).toBe(200);

      phase = 'admit recovery while the daemon is offline';
      const offline = await startFailedBoundedRun('offline');
      await daemon.stop();
      daemon = null;
      await waitFor(async () => !(await fetchSessionV2(baseUrl, auth.token, sessionId)).active,
        { timeoutMs: 60_000, intervalMs: 250 });

      const offlineId = randomUUID();
      const offlineMarker = 'HAPPIER_E2E_RUN_RECOVER_offline';
      const acceptedOffline = await sendRunInput(offline.runId, createRunInput(offline.runId, offlineId, offlineMarker));
      expect(acceptedOffline.status).toBe(200);
      expect((await transcriptByLocalId(offlineId)).status).toBe(404);
      const queuedOffline = await fetchJson<{ pendingVersion: number; pending: { localId: string }[] }>(
        runPendingUrl(offline.runId), { headers },
      );
      expect(queuedOffline.data.pendingVersion).toBe(acceptedOffline.data.pendingVersion);
      expect(queuedOffline.data.pending.map(row => row.localId)).toEqual([offlineId]);

      const competingId = randomUUID();
      const competingMarker = 'HAPPIER_E2E_RUN_RECOVER_competing';
      expect((await sendRunInput(offline.runId, createRunInput(offline.runId, competingId, competingMarker))).status).toBe(200);

      phase = 'reopen the Session and deliver offline recovery';
      daemon = await bootDaemon();
      const reopened = await spawn(daemon, sessionId);
      expect(reopened.data).toMatchObject({ success: true, sessionId });
      await assertRecoveryDelivery(offline, offlineId, offlineMarker);
      await waitFor(async () => {
        const target = await fetchJson<{ pending: { localId: string; deliveryState?: string; recovery?: { canSendAsNew: boolean } }[] }>(
          runPendingUrl(offline.runId), { headers },
        );
        const competing = target.data.pending.find(row => row.localId === competingId);
        if (competing?.deliveryState !== 'blocked') return false;
        expect(competing.recovery).toEqual({ canSendAsNew: false });
        return true;
      }, { timeoutMs: 45_000, intervalMs: 250 });
      expect((await transcriptByLocalId(competingId)).status).toBe(404);
      expect(await readFile(fakeClaudeLog, 'utf8')).not.toContain(competingMarker);
      const withdrawn = await fetchJson(`${runPendingUrl(offline.runId)}/${competingId}`, { method: 'DELETE', headers });
      expect(withdrawn.status).toBe(200);

      phase = 'reconcile an interrupted recovery claim';
      const interrupted = await startFailedBoundedRun('interrupted');
      const interruptedId = randomUUID();
      const interruptedMarker = 'HAPPIER_E2E_RUN_RECOVER_interrupted';
      const claimFault = { localId: interruptedId, kind: 'claim' as const, count: 0 };
      suppressedAck = claimFault;
      expect((await sendRunInput(interrupted.runId, createRunInput(interrupted.runId, interruptedId, interruptedMarker))).status).toBe(200);
      await waitFor(() => claimFault.count > 0, { timeoutMs: 45_000 });
      const readInterruptedPending = () => fetchJson<{ pending: {
        localId: string; deliveryStatus?: { status: string; reason?: string };
      }[] }>(
        runPendingUrl(interrupted.runId), { headers },
      );
      expect((await readInterruptedPending()).data.pending).toContainEqual(expect.objectContaining({
        localId: interruptedId, deliveryStatus: { status: 'delivering' },
      }));
      const tracked = await daemonControlPostJson<{ children: { happySessionId: string; startedBy: string; pid: number }[] }>({
        port: daemon.state.httpPort, path: '/list', controlToken: daemon.state.controlToken, body: {},
      });
      expect(tracked.status).toBe(200);
      const ownRunners = tracked.data.children.filter(child => child.happySessionId === sessionId && child.startedBy === 'daemon');
      expect(ownRunners).toHaveLength(1);
      const runnerPid = ownRunners[0]!.pid;
      expect(Number.isSafeInteger(runnerPid) && runnerPid > 1 && runnerPid !== daemon.state.pid).toBe(true);
      process.kill(runnerPid, 'SIGKILL');
      await daemon.stop();
      daemon = null;
      suppressedAck = null;

      daemon = await bootDaemon();
      expect((await spawn(daemon, sessionId)).data).toMatchObject({ success: true, sessionId });
      await waitFor(async () => (await readInterruptedPending()).data.pending.some(row =>
        row.localId === interruptedId
        && row.deliveryStatus?.status === 'blocked' && row.deliveryStatus.reason === 'delivery_outcome_uncertain'),
      { timeoutMs: 60_000 });
      const successorId = randomUUID();
      const successorMarker = 'HAPPIER_E2E_RUN_RECOVER_successor';
      expect((await sendRunInput(interrupted.runId, createRunInput(interrupted.runId, successorId, successorMarker))).status).toBe(200);
      await assertRecoveryDelivery(interrupted, successorId, successorMarker, 'HAPPIER_E2E_RUN_FAIL_interrupted');
      expect(await readFile(fakeClaudeLog, 'utf8')).not.toContain(interruptedMarker);
      expect((await transcriptByLocalId(interruptedId)).status).toBe(404);
      expect((await listPendingQueueV2({ baseUrl, token: auth.token, sessionId })).data.pending).toEqual([]);
      expect((await readInterruptedPending()).data.pending).toContainEqual(expect.objectContaining({
        localId: interruptedId, deliveryStatus: { status: 'blocked', reason: 'delivery_outcome_uncertain' },
      }));

      phase = 'refuse recovery with a V1 Machine capability';
      const legacyTarget = await startFailedBoundedRun('legacy');
      await daemon.stop();
      daemon = null;

      // Supply the exact persisted projection an old daemon publishes. Home
      // and all transport, admission and storage code remain real.
      const db = new DatabaseSync(join(server.dataDir, 'happier-server-light.sqlite'));
      try {
        const result = db.prepare(`UPDATE "Machine"
          SET "operationProtocolCapabilities" = json_set("operationProtocolCapabilities",
            '$.sessionInputAdmission.protocolVersions', json('[1,2]')),
              "operationProtocolCapabilitiesRevision" = "operationProtocolCapabilitiesRevision" + 1
          WHERE id = ? AND "operationProtocolCapabilitiesRevision" > 0`).run(targetMachineId);
        expect(result.changes).toBe(1);
      } finally {
        db.close();
      }
      const oldDaemonId = randomUUID();
      const refused = await sendRunInput(legacyTarget.runId, createRunInput(legacyTarget.runId, oldDaemonId, 'Incompatible recovery'));
      expect(refused).toMatchObject({ status: 400, data: { code: 'session_input_target_update_required' } });
      const refusedQueue = await fetchJson<{ pending: unknown[] }>(runPendingUrl(legacyTarget.runId), { headers });
      expect(refusedQueue.data.pending).toEqual([]);
      expect((await transcriptByLocalId(oldDaemonId)).status).toBe(404);
    } finally {
      ui.disconnect();
      await daemon?.stop().catch(() => {});
      await proxy?.stop();
      proxy = null;
      await server?.stop().catch(() => {});
      daemon = null;
      server = null;
    }
  }, 480_000);
});

if (historicalSourceRoot) {
  it('version-skew: corrected rollback Home preserves independent capabilities from a retained epoch-3 row', async () => {
    if (!correctedRollbackSourceRoot) throw new Error('Corrected rollback Home source is required for this suite');
    const testDir = run.testDir('execution-runs-machine-capability-rollback');
    let home = await startServerLight({ testDir, dbProvider: 'sqlite' });
    let daemon: StartedDaemon | undefined;

    try {
      expect(await readHomePendingInputVersion(home.baseUrl)).toBe(6);
      const auth = await createTestAuth(home.baseUrl);
      const bootCurrentDaemon = async (label: string) => {
        const cliHome = resolve(testDir, label);
        await mkdir(cliHome, { recursive: true });
        await seedCliAuthForTestAccount({ cliHome, serverUrl: home.baseUrl, auth, mode: 'legacy' });
        daemon = await startTestDaemon({
          testDir: cliHome,
          happyHomeDir: cliHome,
          env: {
            ...process.env,
            CI: '1',
            HAPPIER_HOME_DIR: cliHome,
            HAPPIER_VARIANT: 'dev',
            HAPPIER_DISABLE_CAFFEINATE: '1',
            HAPPIER_SERVER_URL: home.baseUrl,
            HAPPIER_WEBAPP_URL: home.baseUrl,
          },
        });
        return waitForDaemonMachineIdFromCliSettings({ cliHomeDir: cliHome });
      };

      const retainedId = await bootCurrentDaemon('published-before-rollback');
      await waitForMachineAdmission(home.baseUrl, auth.token, retainedId, [1, 2, 3]);
      const original = await fetchMachineIdentity({ baseUrl: home.baseUrl, token: auth.token, machineId: retainedId });
      expect(original.operationProtocolCapabilities).toMatchObject({ pluginWebhookClaim: { protocolVersions: [1] } });
      expect(original.operationProtocolCapabilitiesRevision).toBeGreaterThan(0);

      await daemon!.stop();
      daemon = undefined;
      const retained = readRetainedCapabilityRow(home, retainedId);
      expect(retained).toBeDefined();
      const { dataDir, port } = home;
      await home.stop();
      home = await startServerLight({
        testDir: resolve(testDir, 'predecessor-home'),
        dataDir,
        dbProvider: 'sqlite',
        dataDirMode: 'reuse-existing',
        port,
        sourceRoot: historicalSourceRoot,
      });
      expect(await readHomePendingInputVersion(home.baseUrl)).toBe(5);
      expect(readRetainedCapabilityRow(home, retainedId)).toEqual(retained);

      const rolledBack = await fetchMachineIdentity({ baseUrl: home.baseUrl, token: auth.token, machineId: retainedId });
      // The unmodified pre-epoch-3 reader sees the row with its writer offline.
      expect(rolledBack.operationProtocolCapabilities).toBeNull();
      expect(rolledBack.operationProtocolCapabilitiesRevision).toBeNull();
      console.info('version-skew: predecessor Home hid a valid webhook-claim leaf on the retained epoch-3 projection');

      const negotiatedId = await bootCurrentDaemon('connected-after-rollback');
      expect(negotiatedId).not.toBe(retainedId);
      await waitForMachineAdmission(home.baseUrl, auth.token, negotiatedId, [1, 2]);
      expect(readRetainedCapabilityRow(home, retainedId)).toEqual(retained);
      console.info('version-skew: current daemon published [1,2] on predecessor Home, retained epoch-3 row unchanged');

      await daemon!.stop();
      daemon = undefined;
      await home.stop();
      home = await startServerLight({
        testDir: resolve(testDir, 'corrected-rollback-home'),
        dataDir,
        dbProvider: 'sqlite',
        dataDirMode: 'reuse-existing',
        port,
        sourceRoot: correctedRollbackSourceRoot,
      });
      expect(await readHomePendingInputVersion(home.baseUrl)).toBe(5);
      const corrected = await fetchMachineIdentity({ baseUrl: home.baseUrl, token: auth.token, machineId: retainedId });
      expect(corrected.operationProtocolCapabilities).toMatchObject({ pluginWebhookClaim: { protocolVersions: [1] } });
      expect(corrected.operationProtocolCapabilities).not.toHaveProperty('sessionInputAdmission');
      expect(corrected.operationProtocolCapabilitiesRevision).toBe(original.operationProtocolCapabilitiesRevision);
      console.info('version-skew: corrected Pending V5 Home preserved webhook claim and its accepted revision, omitted epoch-3 admission');

      const socket = createMachineScopedSocketCollector(home.baseUrl, auth.token, retainedId, { autoReconnect: false });
      try {
        socket.connect();
        await waitFor(() => socket.isConnected(), { timeoutMs: 20_000 });
        const result = await socket.emitWithAck(MACHINE_UPDATE_OPERATION_PROTOCOL_CAPABILITIES_EVENT_V1, {
          machineId: retainedId,
          capabilities: { sessionInputAdmission: { protocolVersions: [1, 2, 3] } },
        });
        expect(result).toEqual({ v: 1, result: 'error', code: 'invalid_request' });
      } finally {
        socket.close();
      }
      expect(readRetainedCapabilityRow(home, retainedId)).toEqual(retained);
      console.info('version-skew: corrected Home rejected authenticated epoch-3 publication and kept the retained row');
    } finally {
      await daemon?.stop().catch(() => {});
      await home.stop();
    }
  }, 480_000);
}
