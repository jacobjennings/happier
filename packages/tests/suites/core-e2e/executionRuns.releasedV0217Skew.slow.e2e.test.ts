import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION,
  ExecutionRunGetResponseSchema,
  ExecutionRunSendResponseSchema,
  ExecutionRunStartResponseSchema,
  buildAccountStoredContentCompatibilityHttpHeadersV1,
  withParticipantRecipientV1,
} from '@happier-dev/protocol';
import { SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc';
import { describe, expect, it } from 'vitest';

import { createTestAuth } from '../../src/testkit/auth';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { startTestDaemon } from '../../src/testkit/daemon/daemon';
import { daemonControlPostJson } from '../../src/testkit/daemon/controlServerClient';
import { fakeClaudeFixturePath, waitForFakeClaudeUserText } from '../../src/testkit/fakeClaude';
import { fetchJson } from '../../src/testkit/http';
import { startHttpRequestRecordingProxy } from '../../src/testkit/httpRequestRecordingProxy';
import { fetchMachineIdentity } from '../../src/testkit/machineIdentity';
import { decryptLegacyBase64, encryptLegacyBase64 } from '../../src/testkit/messageCrypto';
import { enqueuePendingQueueV2, listPendingQueueV2 } from '../../src/testkit/pendingQueueV2';
import { startReleasedServerLight } from '../../src/testkit/process/releasedServerLight';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { createRunDirs } from '../../src/testkit/runDir';
import { callLegacyEncryptedSessionRpc } from '../../src/testkit/sessionRpc';
import { fetchAllMessages, fetchAllSidechainMessages } from '../../src/testkit/sessions';
import { createUserScopedSocketCollector } from '../../src/testkit/socketClient';
import { waitFor } from '../../src/testkit/timing';
import { waitForDaemonMachineIdFromCliSettings } from '../../src/testkit/uiE2e/daemonMachineId';

const run = createRunDirs({ runLabel: 'core' });
const releaseRoot = process.env.HAPPIER_E2E_RECOVERY_RELEASED_ROOT;
const release = { version: '0.2.17', commit: 'a2c45c86804b24e60ac0b76146a3ef36dfcaa15b' };

describe.skipIf(releaseRoot === undefined)('core e2e: Run recovery with stable 0.2.17 components', () => {
  it.each(['home', 'daemon'] as const)('preserves ordinary delivery with the released %s', async (released) => {
    if (!releaseRoot) throw new Error('HAPPIER_E2E_RECOVERY_RELEASED_ROOT must point to verified release assets');
    const testDir = run.testDir(`execution-runs-released-0.2.17-${released}`);
    const cliHome = join(testDir, 'cli-home');
    const workspace = join(testDir, 'workspace');
    await mkdir(workspace, { recursive: true });
    const releaseCliRoot = join(releaseRoot, `happier-v${release.version}-linux-x64`);
    const server = released === 'home'
      ? await startReleasedServerLight({
          testDir,
          release,
          archivePath: join(releaseRoot, `happier-server-v${release.version}-linux-x64.tar.gz`),
          manifestPath: join(releaseRoot, 'server-linux-x64.json'),
          expectedArchiveSha256: 'a86338ad2c35c9c0920ceb1c39ce029047336d8b8954de389e272ed951ae021e',
        })
      : await startServerLight({ testDir, dbProvider: 'sqlite' });

    const { baseUrl } = server;
    let proxy: Awaited<ReturnType<typeof startHttpRequestRecordingProxy>> | undefined;
    let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
    let ui: ReturnType<typeof createUserScopedSocketCollector> | undefined;
    try {
      const features = await fetchJson<{ capabilities?: { session?: { pendingInput?: { protocolVersion?: number } } } }>(
        `${baseUrl}/v1/features`,
      );
      expect(features.status).toBe(200);
      const pendingVersion = features.data.capabilities?.session?.pendingInput?.protocolVersion;
      if (released === 'home') {
        expect(pendingVersion).toBe(2);
        proxy = await startHttpRequestRecordingProxy({
          targetBaseUrl: baseUrl,
          captureRequestBody: request => request.method === 'POST' && request.path.startsWith('/v1/updates/'),
        });
      } else {
        expect(pendingVersion).toBeGreaterThanOrEqual(6);
      }
      const daemonUrl = proxy?.baseUrl ?? baseUrl;
      const auth = await createTestAuth(baseUrl);
      const secret = auth.accountSigningSeed;
      await seedCliAuthForTestAccount({ cliHome, serverUrl: daemonUrl, auth, mode: 'legacy' });
      const fakeClaudeLog = join(testDir, 'fake-claude.jsonl');
      const environmentVariables = {
        HAPPIER_VARIANT: released === 'daemon' ? 'stable' : 'dev',
        HAPPIER_DISABLE_CAFFEINATE: '1',
        HAPPIER_HOME_DIR: cliHome,
        HAPPIER_SERVER_URL: daemonUrl,
        // Keep Socket.IO packets visible to the observation-only HTTP proxy.
        ...(proxy ? { HAPPIER_SOCKET_TRANSPORTS: 'polling' } : {}),
        HAPPIER_WEBAPP_URL: baseUrl,
        HAPPIER_CLAUDE_PATH: fakeClaudeFixturePath(),
        HAPPIER_E2E_FAKE_CLAUDE_LOG: fakeClaudeLog,
        HAPPIER_E2E_FAKE_CLAUDE_LOG_FULL_STDIN: '1',
        HAPPIER_E2E_FAKE_CLAUDE_SCENARIO: 'permission-prompt-write',
      };
      daemon = await startTestDaemon({
        testDir,
        happyHomeDir: cliHome,
        env: { ...process.env, CI: '1', ...environmentVariables },
        ...(released === 'daemon' ? {
          cliLaunchSpec: {
            command: join(releaseCliRoot, 'happier'),
            args: [],
            cwd: releaseCliRoot,
            env: { HAPPIER_E2E_PROVIDER_USE_CLI_SOURCE_ENTRYPOINT: '0' },
          },
        } : {}),
      });
      if (released === 'daemon') {
        expect(daemon.state.startedWithCliVersion).toBe(release.version);
      }
      const spawned = await daemonControlPostJson<{ success: boolean; sessionId?: string }>({
        port: daemon.state.httpPort,
        path: '/spawn-session',
        controlToken: daemon.state.controlToken,
        body: {
          directory: workspace,
          backendTarget: { kind: 'builtInAgent', agentId: 'claude' },
          terminal: { mode: 'plain' },
          environmentVariables,
        },
        timeoutMs: 120_000,
      });
      expect(spawned).toMatchObject({ status: 200, data: { success: true } });
      const { sessionId } = spawned.data;
      if (!sessionId) throw new Error('Daemon did not return a Session ID');
      const machineId = await waitForDaemonMachineIdFromCliSettings({ cliHomeDir: cliHome });
      const machine = await fetchMachineIdentity({ baseUrl, token: auth.token, machineId });
      expect(machine.installationId).toEqual(expect.any(String));
      expect(machine.operationProtocolCapabilities ?? null).toBeNull();
      expect(machine.operationProtocolCapabilitiesRevision ?? null).toBeNull();

      const primaryId = randomUUID();
      const primaryText = 'HAPPIER_E2E_RUN_ORDINARY_primary';
      const primaryQueue = { baseUrl, token: auth.token, sessionId };
      const primaryInput = await enqueuePendingQueueV2({
        ...primaryQueue,
        localId: primaryId,
        ciphertext: encryptLegacyBase64({
          localId: primaryId,
          role: 'user',
          content: { type: 'text', text: primaryText },
          meta: { source: 'ui' },
        }, secret),
      });
      expect(primaryInput.status).toBe(200);
      await waitForFakeClaudeUserText(fakeClaudeLog, text => text.includes(primaryText), { timeoutMs: 90_000 });
      const primaryRows = (await fetchAllMessages(baseUrl, auth.token, sessionId))
        .filter(row => row.localId === primaryId);
      expect(primaryRows).toHaveLength(1);
      expect(decryptLegacyBase64(primaryRows[0]!.content.c, secret)).toMatchObject({
        role: 'user', content: { type: 'text', text: primaryText },
      });
      expect(await listPendingQueueV2(primaryQueue)).toMatchObject({ status: 200, data: { pending: [] } });
      console.info(`Released ${released}: ordinary primary input reached the provider and materialized once`);

      const headers = {
        Authorization: `Bearer ${auth.token}`,
        'Content-Type': 'application/json',
        ...buildAccountStoredContentCompatibilityHttpHeadersV1(CURRENT_ACCOUNT_STORED_CONTENT_COMPATIBILITY_DECLARATION),
      };
      const runQueueUrl = (runId: string) =>
        `${baseUrl}/v2/sessions/${sessionId}/execution-runs/${encodeURIComponent(runId)}/pending`;
      if (proxy) {
        const observed = proxy.entries();
        expect(observed.some(({ method, path, statusCode }) =>
          method === 'GET' && path === '/v1/features' && statusCode === 200)).toBe(true);
        // The pre-contract adapter omits provider delivery opt-in. Witness what
        // the current Session sent to the released Home after feature discovery.
        expect(observed.some(({ body, statusCode }) => statusCode === 200 && body?.complete
          && body.text.split('\x1e').some(packet => /^42\d*\["pending-materialize-next",\{/u.test(packet)
            && packet.includes(`"sid":${JSON.stringify(sessionId)}`)
            && packet.includes('"deliveryState":"provider"')))).toBe(true);
        const unsupported = await fetchJson<unknown>(runQueueUrl('unsupported'), { headers });
        expect(unsupported.status).toBe(404);
        console.info('Current daemon used provider Pending materialization on released Home V2. That Home has no Run-target Pending route.');
        return;
      }

      const sessionSocket = createUserScopedSocketCollector(baseUrl, auth.token, { declareCurrentAccountStoredContentCompatibility: true });
      ui = sessionSocket;
      sessionSocket.connect();
      await waitFor(() => sessionSocket.isConnected(), { timeoutMs: 20_000 });

      const startRun = (runClass: 'bounded' | 'long_lived', instructions: string) =>
        callLegacyEncryptedSessionRpc({
          ui: sessionSocket, sessionId, secret,
          method: SESSION_RPC_METHODS.EXECUTION_RUN_START,
          req: {
            intent: 'delegate', backendTarget: { kind: 'builtInAgent', agentId: 'claude' },
            instructions, permissionMode: 'read_only', retentionPolicy: 'resumable', runClass, ioMode: 'streaming',
          },
          schema: ExecutionRunStartResponseSchema, timeoutMs: 45_000,
        });

      const readRun = async (runId: string) =>
        (await callLegacyEncryptedSessionRpc({
          ui: sessionSocket, sessionId, secret,
          method: SESSION_RPC_METHODS.EXECUTION_RUN_GET, req: { runId },
          schema: ExecutionRunGetResponseSchema, timeoutMs: 10_000,
        })).run;

      const failingText = 'HAPPIER_E2E_RUN_FAIL_released';
      const failed = await startRun('bounded', failingText);
      await waitForFakeClaudeUserText(fakeClaudeLog, text => text.includes(failingText), { timeoutMs: 60_000 });
      await waitFor(async () => (await readRun(failed.runId)).status === 'failed', {
        timeoutMs: 60_000, context: 'released daemon bounded Run failed',
      });

      const pendingUrl = runQueueUrl(failed.runId);
      const pendingBefore = await fetchJson<unknown>(pendingUrl, { headers });
      expect(pendingBefore).toMatchObject({ status: 200, data: { pending: [], pendingCount: 0 } });
      const refusedId = randomUUID();
      const recipient = { kind: 'execution_run', runId: failed.runId } as const;
      const refused = await fetchJson<unknown>(pendingUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          v: 1, localId: refusedId, targetMachineId: machineId,
          requestedAction: { v: 2, kind: 'recover_execution_run' },
          content: { t: 'encrypted', c: encryptLegacyBase64({
            role: 'user', content: { type: 'text', text: 'Incompatible recovery' },
            meta: withParticipantRecipientV1({ source: 'ui' }, recipient),
          }, secret) },
        }),
      });
      expect(refused).toMatchObject({ status: 400, data: { code: 'session_input_target_update_required' } });
      const pendingAfter = await fetchJson<unknown>(pendingUrl, { headers });
      expect(pendingAfter.status).toBe(200);
      expect(pendingAfter.data).toEqual(pendingBefore.data);
      {
        using db = new DatabaseSync(join(server.dataDir, 'happier-server-light.sqlite'), { readOnly: true });
        for (const table of ['SessionPendingMessage', 'SessionMessage'] as const) {
          expect(db.prepare(`SELECT id FROM "${table}" WHERE "sessionId" = ? AND "localId" = ?`)
            .get(sessionId, refusedId)).toBeUndefined();
        }
      }
      console.info('Current Home refused guarded Run recovery before insertion for the released daemon');

      const startText = 'HAPPIER_E2E_RUN_ORDINARY_start';
      const live = await startRun('long_lived', startText);
      await waitForFakeClaudeUserText(fakeClaudeLog, text => text.includes(startText), { timeoutMs: 60_000 });
      await waitFor(async () => {
        const state = await readRun(live.runId);
        return state.status === 'running' && state.turnInFlight === false;
      }, { timeoutMs: 60_000, context: 'released daemon long-lived Run is ready for another turn' });
      const runText = 'HAPPIER_E2E_RUN_ORDINARY_released';
      const sent = await callLegacyEncryptedSessionRpc({
        ui: sessionSocket, sessionId, secret,
        method: SESSION_RPC_METHODS.EXECUTION_RUN_SEND,
        req: { runId: live.runId, message: runText, delivery: 'steer_if_supported' },
        schema: ExecutionRunSendResponseSchema, timeoutMs: 45_000,
      });
      expect(sent.ok).toBe(true);
      await waitFor(async () => {
        const rows = await fetchAllSidechainMessages({ baseUrl, token: auth.token, sessionId, sidechainId: live.sidechainId });
        return rows.some(row => row.messageRole === 'agent'
          && JSON.stringify(decryptLegacyBase64(row.content.c, secret)).includes(runText));
      }, { timeoutMs: 60_000, context: 'released ordinary Run send delivered output on its sidechain' });
      console.info('Released daemon ordinary Run send reached the intended sidechain via its existing RPC');
    } finally {
      ui?.close();
      try {
        await daemon?.stop();
      } finally {
        try {
          await proxy?.stop();
        } finally {
          await server.stop();
        }
      }
    }
  }, 480_000);
});
