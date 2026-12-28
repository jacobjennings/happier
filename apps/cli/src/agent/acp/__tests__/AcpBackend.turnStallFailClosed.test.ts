import { describe, expect, it, vi } from 'vitest';

import { AcpBackend } from '../AcpBackend';
import {
  ACP_TURN_STALLED_ISSUE_CODE,
  readAcpTurnStallError,
  shouldRetireAcpBackendProcessOnFailure,
} from '../errors/acpTurnStallError';
import { createAcpTestTransportHandler, writeAcpTestAgentScript } from '../testkit/subprocessHarness';
import { createSessionTurnLifecycle } from '@/agent/runtime/session/turn/lifecycle';
import { createTestAcpRuntime } from '@/testkit/backends/acpRuntime';
import { createApprovedPermissionHandler } from '@/testkit/backends/permissionHandler';
import { createBasicSessionClientWithOverrides } from '@/testkit/backends/sessionFixtures';
import { withTempDir } from '@/testkit/fs/tempDir';
import { MessageBuffer } from '@/ui/ink/messageBuffer';

function writeDeadlockedAcpAgentScript(dir: string): string {
  return writeAcpTestAgentScript({
    dir,
    fileName: 'deadlocked-acp-agent.mjs',
    source: `
      let buffer = '';
      const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
      process.stdin.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.method === 'initialize') {
            send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [] } });
          } else if (req.method === 'session/new') {
            send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'deadlocked-session' } });
          } else if (req.method === 'session/prompt') {
            // Simulate a dead post-429 process: never emits session/update and never resolves session/prompt.
          } else if (req.id !== undefined) {
            send({ jsonrpc: '2.0', id: req.id, result: {} });
          }
        }
      });
    `,
  });
}

function writePausedAfterFirstEventAcpAgentScript(dir: string, pauseMs: number): string {
  return writeAcpTestAgentScript({
    dir,
    fileName: 'paused-after-event-acp-agent.mjs',
    source: `
      let buffer = '';
      const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
      process.stdin.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.method === 'initialize') {
            send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [] } });
          } else if (req.method === 'session/new') {
            send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'alive-session' } });
          } else if (req.method === 'session/prompt') {
            // Emit one provider event right away, then pause longer than firstProviderEventStallTimeoutMs.
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'alive-session',
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: 'working...' },
                },
              },
            });
            setTimeout(() => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'alive-session',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'recovered answer' },
                  },
                },
              });
              send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
            }, ${pauseMs});
          } else if (req.id !== undefined) {
            send({ jsonrpc: '2.0', id: req.id, result: {} });
          }
        }
      });
    `,
  });
}

describe('AcpBackend fail-closed zero-event turn stall detection', () => {
  it('fails closed with a typed acp_turn_stalled issue and retires the deadlocked backend when zero provider events arrive', async () => {
    await withTempDir('happier-acp-zero-event-stall-', async (dir) => {
      const scriptPath = writeDeadlockedAcpAgentScript(dir);
      const backend = new AcpBackend({
        agentName: 'agy',
        cwd: dir,
        command: process.execPath,
        args: [scriptPath],
        transportHandler: createAcpTestTransportHandler({ idleTimeoutMs: 10 }),
        firstProviderEventStallTimeoutMs: 120,
      });
      const disposeSpy = vi.spyOn(backend, 'dispose');
      const sent: unknown[] = [];
      const thinkingStates: boolean[] = [];
      const lifecycle = createSessionTurnLifecycle({
        sessionId: 'stall-fail-closed',
        enqueueSessionTurn: async () => {},
      });
      const runtime = createTestAcpRuntime({
        provider: 'agy',
        directory: dir,
        session: createBasicSessionClientWithOverrides({
          sessionTurnLifecycle: lifecycle,
          sendAgentMessage: (provider, body) => {
            sent.push(body);
            void lifecycle.observeAcpLifecycleMarker({ provider, body }).pendingWrite;
          },
        }),
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: (thinking) => {
          thinkingStates.push(thinking);
        },
        ensureBackend: async () => backend,
      });

      try {
        await runtime.startOrLoad({});
        runtime.beginTurn();
        const error = await runtime.sendPrompt('hello deadlocked process').then(() => null, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        const stallError = readAcpTurnStallError(error);
        expect(stallError).not.toBeNull();
        expect(stallError?.code).toBe(ACP_TURN_STALLED_ISSUE_CODE);
        expect(stallError?.sawProviderEvents).toBe(false);
        expect(shouldRetireAcpBackendProcessOnFailure(error)).toBe(true);

        await runtime.failTurn(error);
        await runtime.flushTurn();

        expect(sent).toContainEqual(expect.objectContaining({
          type: 'turn_failed',
          issue: expect.objectContaining({
            code: ACP_TURN_STALLED_ISSUE_CODE,
            source: 'provider_session_error',
            sanitizedPreview: 'Provider turn stalled with no provider events',
          }),
        }));
        expect(sent).not.toContainEqual(expect.objectContaining({ type: 'task_complete' }));
        expect(thinkingStates.at(-1)).toBe(false);
        expect(disposeSpy).toHaveBeenCalledTimes(1);
        expect(runtime.getSessionId()).toBeNull();
      } finally {
        lifecycle.dispose();
        await runtime.reset();
        await lifecycle.endSession();
      }
    });
  }, 20_000);

  it('does not fail closed when the provider emits an initial event and pauses longer than the zero-event threshold', async () => {
    await withTempDir('happier-acp-alive-midturn-pause-', async (dir) => {
      const scriptPath = writePausedAfterFirstEventAcpAgentScript(dir, 260);
      const backend = new AcpBackend({
        agentName: 'agy',
        cwd: dir,
        command: process.execPath,
        args: [scriptPath],
        transportHandler: createAcpTestTransportHandler({ idleTimeoutMs: 10 }),
        firstProviderEventStallTimeoutMs: 80,
      });
      const sent: unknown[] = [];
      const runtime = createTestAcpRuntime({
        provider: 'agy',
        directory: dir,
        session: createBasicSessionClientWithOverrides({
          sendAgentMessage: (_provider, body) => {
            sent.push(body);
          },
        }),
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        ensureBackend: async () => backend,
      });

      try {
        await runtime.startOrLoad({});
        runtime.beginTurn();
        await expect(runtime.sendPrompt('alive pause')).resolves.toBeUndefined();
        await runtime.flushTurn();

        expect(sent).toContainEqual(expect.objectContaining({ type: 'task_complete' }));
        expect(sent).not.toContainEqual(expect.objectContaining({ type: 'turn_failed' }));
        expect(runtime.getSessionId()).toBe('alive-session');
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);
});
