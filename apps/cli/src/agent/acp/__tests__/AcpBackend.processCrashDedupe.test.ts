import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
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
  mode: 'close_stdout_on_prompt' | 'hang_on_prompt' | 'rpc_error_then_idle';
}>): string {
  return writeAcpTestAgentScript({
    dir: params.dir,
    fileName: `crash-dedupe-${params.mode}.mjs`,
    source: `
      const decoder = new TextDecoder();
      let buf = '';
      function send(obj) {
        process.stdout.write(JSON.stringify(obj) + '\\n');
      }
      function ok(id, result) {
        send({ jsonrpc: '2.0', id, result });
      }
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
            if (${JSON.stringify(params.mode)} === 'close_stdout_on_prompt') {
              process.stdout.end();
              // Keep the child alive after EOF until the test explicitly delivers the exit.
              setInterval(() => {}, 60_000);
            }
            continue;
          }
          ok(id, {});
        }
      });
    `,
  });
}

async function killAcpChildAndWaitForExit(backend: AcpBackend): Promise<void> {
  const child = (backend as unknown as { process: ChildProcess | null }).process;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
    throw new Error('Expected a live ACP fixture child');
  }
  const exited = once(child, 'exit');
  expect(child.kill('SIGKILL')).toBe(true);
  await exited;
}

describe('AcpBackend process crash deduplication (real process boundary)', () => {
  it('emits one failed turn when prompt transport closes before the provider exits', async () => {
    await withTempDir('happier-acp-sigkill-active-', async (dir) => {
      const scriptPath = writeCrashTestAgentScript({ dir, mode: 'close_stdout_on_prompt' });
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
        const promptFailure = expect(runtime.sendPrompt('run sleep 60')).rejects.toThrow();

        await expect.poll(() => transcript.some((msg) => msg.type === 'tool-call')).toBe(true);

        await promptFailure;
        await runtime.flushTurn();
        expect(transcript.filter((msg) => msg.type === 'turn_failed')).toHaveLength(1);

        // The original bug projected a second failed turn because exit arrived after retirement.
        await killAcpChildAndWaitForExit(backend);
        await runtime.flushTurn();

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
      const scriptPath = writeCrashTestAgentScript({ dir, mode: 'rpc_error_then_idle' });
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
        await killAcpChildAndWaitForExit(backend);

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
      const scriptPath = writeCrashTestAgentScript({ dir, mode: 'hang_on_prompt' });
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
        const promptFailure = expect(runtime.sendPrompt('run sleep 60')).rejects.toThrow();

        await expect.poll(() => transcript.some((msg) => msg.type === 'tool-call')).toBe(true);

        runtimeTerminationStarted = true;
        await killAcpChildAndWaitForExit(backend);

        await promptFailure;
        await runtime.cancel();

        expect(transcript.filter((msg) => msg.type === 'turn_failed')).toEqual([]);
        expect(mutations.filter((mutation) => mutation.action === 'fail')).toEqual([]);
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);
});
