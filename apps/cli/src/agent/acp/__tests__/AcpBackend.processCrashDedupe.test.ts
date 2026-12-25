import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { AgentMessage } from '@/agent/core';
import { createSessionTurnLifecycle } from '@/agent/runtime/session/turn/lifecycle';
import type { SessionTurnMutationV1 } from '@/api/session/mutations/sessionMutationTypes';
import type { ACPMessageData } from '@/api/session/sessionMessageTypes';
import { createTestAcpRuntime } from '@/testkit/backends/acpRuntime';
import { createApprovedPermissionHandler } from '@/testkit/backends/permissionHandler';
import { createBasicSessionClientWithOverrides } from '@/testkit/backends/sessionFixtures';
import { withTempDir } from '@/testkit/fs/tempDir';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { AcpBackend } from '../AcpBackend';
import { createAcpTestTransportHandler, writeAcpTestAgentScript } from '../testkit/subprocessHarness';

function writeCrashTestAgentScript(params: Readonly<{
  dir: string;
  mode: 'hang_on_prompt' | 'rpc_error_then_idle';
  pidFile: string;
}>): string {
  return writeAcpTestAgentScript({
    dir: params.dir,
    fileName: `crash-dedupe-${params.mode}.mjs`,
    source: `
      import { writeFileSync } from 'node:fs';
      const decoder = new TextDecoder();
      let buf = '';
      function send(obj) {
        process.stdout.write(JSON.stringify(obj) + '\\n');
      }
      function ok(id, result) {
        send({ jsonrpc: '2.0', id, result });
      }
      writeFileSync(${JSON.stringify(params.pidFile)}, String(process.pid), 'utf8');
      process.stdin.on('data', (chunk) => {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split('\\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let req;
          try { req = JSON.parse(trimmed); } catch { continue; }
          if (!req || typeof req !== 'object') continue;
          const { id, method } = req;
          if (id === undefined || id === null) continue;
          if (method === 'initialize') {
            ok(id, { protocolVersion: 1, authMethods: [] });
            continue;
          }
          if (method === 'session/new') {
            ok(id, { sessionId: 'crash-dedupe-session' });
            continue;
          }
          if (method === 'session/prompt') {
            if (${JSON.stringify(params.mode)} === 'rpc_error_then_idle') {
              send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Model unavailable' } });
              continue;
            }
            // Hold prompt RPC open while emitting a tool_call update, mirroring live agy_acp_server.par.
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'crash-dedupe-session',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tool-sleep-1',
                  title: 'sleep 60',
                  kind: 'execute',
                  status: 'in_progress',
                  rawInput: { command_line: 'sleep 60' },
                },
              },
            });
            continue;
          }
          ok(id, {});
        }
      });
    `,
  });
}

function readChildPid(backend: AcpBackend): number {
  const proc = (backend as unknown as { process: { pid?: number } | null }).process;
  if (!proc || typeof proc.pid !== 'number') {
    throw new Error('Expected spawned ACP child process PID');
  }
  return proc.pid;
}

describe('AcpBackend process crash deduplication (real process boundary)', () => {
  it('emits exactly one turn_failed transcript row and one failed turn projection when SIGKILL kills an active prompt', async () => {
    await withTempDir('happier-acp-sigkill-active-', async (dir) => {
      const pidFile = join(dir, 'child.pid');
      const scriptPath = writeCrashTestAgentScript({ dir, mode: 'hang_on_prompt', pidFile });
      const backend = new AcpBackend({
        agentName: 'agy',
        cwd: dir,
        command: process.execPath,
        args: [scriptPath],
        transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 1 }),
      });

      const rawBackendMessages: AgentMessage[] = [];
      backend.onMessage((message) => rawBackendMessages.push(message));

      const transcript: ACPMessageData[] = [];
      const mutations: SessionTurnMutationV1[] = [];
      let nextTurnId = 0;
      const lifecycle = createSessionTurnLifecycle({
        sessionId: 'sigkill-active-session',
        createId: () => `turn-${++nextTurnId}`,
        enqueueSessionTurn: async (mutation) => { mutations.push(mutation); },
      });

      const runtime = createTestAcpRuntime({
        provider: 'agy',
        directory: dir,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        ensureBackend: async () => backend,
        session: createBasicSessionClientWithOverrides({
          sessionTurnLifecycle: lifecycle,
          sendAgentMessage: (provider, body) => {
            const observed = lifecycle.observeAcpLifecycleMarker({ provider, body });
            void observed.pendingWrite;
            transcript.push(observed.body);
          },
          sendAgentMessageCommitted: async (_provider, body) => {
            transcript.push(body);
          },
        }),
      });

      try {
        await runtime.startOrLoad({});
        runtime.beginTurn();
        const promptPromise = runtime.sendPrompt('run sleep 60');

        await expect.poll(() => transcript.some((msg) => msg.type === 'tool-call')).toBe(true);

        const childPid = readChildPid(backend);
        process.kill(childPid, 'SIGKILL');

        await expect(promptPromise).rejects.toThrow();
        await runtime.flushTurn();

        // Allow both EOF prompt rejection and Node child exit callbacks to settle.
        await new Promise((resolve) => setTimeout(resolve, 150));

        const statusErrors = rawBackendMessages.filter(
          (msg) => msg.type === 'status' && msg.status === 'error',
        );
        expect(statusErrors).toHaveLength(1);

        const turnFailedRows = transcript.filter((msg) => msg.type === 'turn_failed');
        expect(turnFailedRows).toHaveLength(1);
        expect(turnFailedRows[0]).toEqual(expect.objectContaining({
          type: 'turn_failed',
          issue: expect.objectContaining({
            source: 'provider_status_error',
            code: 'provider_status_error',
            sanitizedPreview: 'Provider reported an error',
          }),
        }));
        expect(transcript.filter((msg) => msg.type === 'turn_aborted')).toEqual([]);

        const failMutations = mutations.filter((mutation) => mutation.action === 'fail');
        expect(failMutations).toHaveLength(1);
        const uniqueTurnIds = new Set(mutations.map((mutation) => mutation.turnId));
        expect(uniqueTurnIds.size).toBe(1);
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);

  it('still surfaces an idle SIGKILL crash after a live JSON-RPC prompt error', async () => {
    await withTempDir('happier-acp-rpc-then-sigkill-', async (dir) => {
      const pidFile = join(dir, 'child.pid');
      const scriptPath = writeCrashTestAgentScript({ dir, mode: 'rpc_error_then_idle', pidFile });
      const backend = new AcpBackend({
        agentName: 'agy',
        cwd: dir,
        command: process.execPath,
        args: [scriptPath],
        transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 1 }),
      });

      const rawBackendMessages: AgentMessage[] = [];
      backend.onMessage((message) => rawBackendMessages.push(message));

      const transcript: ACPMessageData[] = [];
      const mutations: SessionTurnMutationV1[] = [];
      let nextTurnId = 0;
      const lifecycle = createSessionTurnLifecycle({
        sessionId: 'rpc-then-idle-crash-session',
        createId: () => `turn-${++nextTurnId}`,
        enqueueSessionTurn: async (mutation) => { mutations.push(mutation); },
      });

      const runtime = createTestAcpRuntime({
        provider: 'agy',
        directory: dir,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        ensureBackend: async () => backend,
        session: createBasicSessionClientWithOverrides({
          sessionTurnLifecycle: lifecycle,
          sendAgentMessage: (provider, body) => {
            const observed = lifecycle.observeAcpLifecycleMarker({ provider, body });
            void observed.pendingWrite;
            transcript.push(observed.body);
          },
          sendAgentMessageCommitted: async (_provider, body) => {
            transcript.push(body);
          },
        }),
      });

      try {
        await runtime.startOrLoad({});
        runtime.beginTurn();
        await expect(runtime.sendPrompt('trigger rpc error')).rejects.toThrow();
        await runtime.flushTurn();

        await expect.poll(() => transcript.filter((msg) => msg.type === 'turn_failed')).toHaveLength(1);
        expect(mutations.filter((mutation) => mutation.action === 'fail')).toHaveLength(1);

        // Process is still alive after the JSON-RPC error; a later idle SIGKILL must still surface.
        const childPid = readChildPid(backend);
        process.kill(childPid, 'SIGKILL');

        await expect.poll(() => transcript.filter((msg) => msg.type === 'turn_failed')).toHaveLength(2);
        expect(rawBackendMessages.filter((msg) => msg.type === 'status' && msg.status === 'error')).toHaveLength(2);
        expect(mutations.filter((mutation) => mutation.action === 'fail')).toHaveLength(2);
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);

  it('emits zero provider-failure rows when SIGKILL hits during planned runtime retirement', async () => {
    await withTempDir('happier-acp-sigkill-retiring-', async (dir) => {
      const pidFile = join(dir, 'child.pid');
      const scriptPath = writeCrashTestAgentScript({ dir, mode: 'hang_on_prompt', pidFile });
      const backend = new AcpBackend({
        agentName: 'agy',
        cwd: dir,
        command: process.execPath,
        args: [scriptPath],
        transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 1 }),
      });

      const transcript: ACPMessageData[] = [];
      const mutations: SessionTurnMutationV1[] = [];
      let runtimeTerminationStarted = false;
      const lifecycle = createSessionTurnLifecycle({
        sessionId: 'sigkill-retiring-session',
        enqueueSessionTurn: async (mutation) => { mutations.push(mutation); },
      });

      const runtime = createTestAcpRuntime({
        provider: 'agy',
        directory: dir,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        ensureBackend: async () => backend,
        session: createBasicSessionClientWithOverrides({
          sessionTurnLifecycle: lifecycle,
          hasRuntimeTerminationStarted: () => runtimeTerminationStarted,
          sendAgentMessage: (provider, body) => {
            const observed = lifecycle.observeAcpLifecycleMarker({ provider, body });
            void observed.pendingWrite;
            transcript.push(observed.body);
          },
          sendAgentMessageCommitted: async (_provider, body) => {
            transcript.push(body);
          },
        }),
      });

      try {
        await runtime.startOrLoad({});
        runtime.beginTurn();
        const promptPromise = runtime.sendPrompt('run sleep 60');

        await expect.poll(() => transcript.some((msg) => msg.type === 'tool-call')).toBe(true);

        runtimeTerminationStarted = true;
        process.kill(readChildPid(backend), 'SIGKILL');

        await expect(promptPromise).rejects.toThrow();
        await runtime.cancel();
        await new Promise((resolve) => setTimeout(resolve, 150));

        expect(transcript.filter((msg) => msg.type === 'turn_failed')).toEqual([]);
        expect(mutations.filter((mutation) => mutation.action === 'fail')).toEqual([]);
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);
});
