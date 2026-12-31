import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { ExecutionRunGetResponseSchema, ExecutionRunStartResponseSchema, SessionExecutionRunPendingEnqueueRequestV1Schema, buildAccountStoredContentCompatibilityHttpHeadersV1, CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION, withParticipantRecipientV1 } from '@happier-dev/protocol';
import { getActionSpec } from '@happier-dev/protocol/actions';
import { SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc';

import { createRunDirs } from '../../src/testkit/runDir';
import { startServerLight, type StartedServer } from '../../src/testkit/process/serverLight';
import { createTestAuth } from '../../src/testkit/auth';
import { createUserScopedSocketCollector } from '../../src/testkit/socketClient';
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

const run = createRunDirs({ runLabel: 'core' });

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

  afterAll(async () => {
    await daemon?.stop().catch(() => {});
    await server?.stop();
  }, 60_000);

  it('surfaces a permission request and completes the parent-session approval round trip', async () => {
    const testDir = run.testDir(`execution-runs-parent-session-permission-${randomUUID()}`);
    server = await startServerLight({ testDir, dbProvider: 'sqlite' });
    const auth = await createTestAuth(server.baseUrl);

    const daemonHomeDir = resolve(join(testDir, 'daemon-home'));
    const workspaceDir = resolve(join(testDir, 'workspace'));
    await mkdir(daemonHomeDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const secret = auth.accountSigningSeed;
    await seedCliAuthForTestAccount({ cliHome: daemonHomeDir, serverUrl: server.baseUrl, auth, mode: 'legacy' });

    const fakeClaudePath = fakeClaudeFixturePath();
    const fakeClaudeLog = resolve(join(testDir, 'fake-claude.jsonl'));

    const environmentVariables = {
      HAPPIER_VARIANT: 'dev',
      HAPPIER_DISABLE_CAFFEINATE: '1',
      HAPPIER_HOME_DIR: daemonHomeDir,
      HAPPIER_SERVER_URL: server.baseUrl,
      HAPPIER_WEBAPP_URL: server.baseUrl,
      HAPPIER_CLAUDE_PATH: fakeClaudePath,
      HAPPIER_E2E_FAKE_CLAUDE_LOG: fakeClaudeLog,
      HAPPIER_E2E_FAKE_CLAUDE_SCENARIO: 'permission-prompt-write',
    };
    const bootDaemon = () => startTestDaemon({
      testDir,
      happyHomeDir: daemonHomeDir,
      env: { ...process.env, CI: '1', ...environmentVariables },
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
      const targetMachineId = await waitForDaemonMachineIdFromCliSettings({ cliHomeDir: daemonHomeDir });
      const pendingUrl = `${server.baseUrl}/v2/sessions/${sessionId}/execution-runs/${encodeURIComponent(started.runId)}/pending`;
      const headers = { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json',
        ...buildAccountStoredContentCompatibilityHttpHeadersV1(CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION) };
      const targetLocalIds: string[] = [];
      const assertTargetSummary = async (pendingCount: number, pendingOwnerCount: number) => {
        const target = await fetchJson<{ pending?: { localId: string; automated?: boolean; requestedAction?: unknown }[] }>(pendingUrl, { headers });
        expect(target.status).toBe(200);
        expect(target.data).toMatchObject({
          recipient: { kind: 'execution_run', runId: started.runId }, pendingCount, pendingOwnerCount,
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

      const baseUrl = server.baseUrl;
      const runPendingUrl = (runId: string) =>
        `${baseUrl}/v2/sessions/${sessionId}/execution-runs/${encodeURIComponent(runId)}/pending`;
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

      const ordinaryLocalId = randomUUID();
      const ordinaryText = 'HAPPIER_E2E_RUN_ORDINARY_live';
      expect((await sendRunInput(started.runId, createRunInput(started.runId, ordinaryLocalId, ordinaryText, false))).status).toBe(200);
      await waitFor(async () => (await transcriptByLocalId(ordinaryLocalId)).status === 200,
        { timeoutMs: 45_000, intervalMs: 250 });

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

      const assertRecoveryDelivery = async (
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
        const providerInputs = (await readFile(fakeClaudeLog, 'utf8')).split('\n')
          .filter(line => line.includes('"type":"guarded_run_input"'))
          .map(line => JSON.parse(line) as { marker: string; sessionId: string });
        const failed = providerInputs.find(input => input.marker === marker.replace('_RECOVER_', '_FAIL_'));
        expect(failed?.sessionId).toBeTypeOf('string');
        const delivered = providerInputs.filter(input => input.marker === marker);
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.sessionId).toBe(failed?.sessionId);
      };

      const online = await startFailedBoundedRun('online');
      const onlineId = randomUUID();
      const onlineMarker = 'HAPPIER_E2E_RUN_RECOVER_online';
      const onlineBody = createRunInput(online.runId, onlineId, onlineMarker);
      const duplicate = await Promise.all([sendRunInput(online.runId, onlineBody), sendRunInput(online.runId, onlineBody)]);
      expect(duplicate.map(result => result.status)).toEqual([200, 200]);
      await assertRecoveryDelivery(online, onlineId, onlineMarker);
      expect((await sendRunInput(online.runId, onlineBody)).status).toBe(200);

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
      await server?.stop().catch(() => {});
      daemon = null;
      server = null;
    }
  }, 480_000);
});
