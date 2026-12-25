import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE } from '@happier-dev/protocol';
import { AcpBackend } from '@/agent/acp/AcpBackend';
import { createAcpRuntime } from '@/agent/acp/runtime/createAcpRuntime';
import type { RecoverMissingNativeSessionFn } from '@/agent/acp/runtime/recoverMissingNativeSession';
import type { AcpBoundSessionIdentity } from '@/agent/acp/runtime/sessionIdentityBinding';
import {
  createAcpTestTransportHandler,
  writeAcpTestAgentScript,
} from '@/agent/acp/testkit/subprocessHarness';
import { createSessionTurnLifecycle } from '@/agent/runtime/session/turn/lifecycle';
import type { SessionTurnMutationV1 } from '@/api/session/mutations/sessionMutationTypes';
import type { ACPMessageData } from '@/api/session/sessionMessageTypes';
import { createApprovedPermissionHandler } from '@/testkit/backends/permissionHandler';
import { createMutableApiSessionClientFixture } from '@/testkit/backends/sessionFixtures';
import { createTestMetadata } from '@/testkit/backends/sessionMetadata';
import { withTempDir } from '@/testkit/fs/tempDir';
import { MessageBuffer } from '@/ui/ink/messageBuffer';

type SyntheticAgyScenario =
  | 'evicted_live_reload_succeeds'
  | 'evicted_live_stored_missing_fresh_succeeds'
  | 'evicted_live_after_update_ambiguous'
  | 'evicted_live_stored_missing_fresh_prompt_fails_before_acceptance'
  | 'evicted_live_reload_hits_usage_limit'
  | 'generic_internal_error_no_recovery';

type FixtureState = {
  spawns: number;
  loadCalls: Array<{ sessionId: string }>;
  newCalls: number;
  promptCalls: Array<{ sessionId: string; text: string; spawn: number }>;
  modeCalls: Array<{ sessionId: string; modeId: string; spawn: number }>;
  modelCalls: Array<{ sessionId: string; modelId: string; spawn: number }>;
  configCalls: Array<{ sessionId: string; configId: string; value: unknown; spawn: number }>;
};

const INITIAL_NATIVE_SESSION_ID = 'f8095a72-f928-4ae1-a042-c83e9527b4e8';
const FRESH_NATIVE_SESSION_ID = '11111111-2222-4333-8444-555555555555';

/**
 * Retained synthetic ACP protocol fixture mirroring the exact JSON-RPC wire frames
 * observed from `agy_acp_server.par` (antigravity-acp 1.5.0):
 * - `-32603` ("Internal error", data.details = "Session not found: <id>") on evicted live session
 * - `-32002` ("Session not found in the current GEMINI_HOME", data = { sessionId, geminiHome, expectedPath, details })
 */
function writeSyntheticAntigravityAcpFixture(params: Readonly<{
  dir: string;
  stateFile: string;
  scenario: SyntheticAgyScenario;
}>): string {
  return writeAcpTestAgentScript({
    dir: params.dir,
    fileName: `synthetic-agy-acp-${params.scenario}.mjs`,
    source: `
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';

      const STATE_FILE = ${JSON.stringify(params.stateFile)};
      const SCENARIO = ${JSON.stringify(params.scenario)};
      const INITIAL_SESSION_ID = ${JSON.stringify(INITIAL_NATIVE_SESSION_ID)};
      const FRESH_SESSION_ID = ${JSON.stringify(FRESH_NATIVE_SESSION_ID)};

      function readState() {
        if (!existsSync(STATE_FILE)) {
          return {
            spawns: 0,
            loadCalls: [],
            newCalls: 0,
            promptCalls: [],
            modeCalls: [],
            modelCalls: [],
            configCalls: [],
          };
        }
        return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      }

      function updateState(fn) {
        const state = readState();
        fn(state);
        writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8');
        return state;
      }

      const initialState = updateState((s) => { s.spawns += 1; });
      const currentSpawn = initialState.spawns;

      function send(obj) {
        process.stdout.write(JSON.stringify(obj) + '\\n');
      }
      function ok(id, result) {
        send({ jsonrpc: '2.0', id, result });
      }
      function err(id, code, message, data) {
        send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
      }

      function buildSessionControlState() {
        return {
          modes: {
            currentModeId: 'plan',
            availableModes: [
              { id: 'plan', name: 'Plan' },
              { id: 'code', name: 'Code' },
            ],
          },
          models: {
            currentModelId: 'gemini-2.5-pro',
            availableModels: [
              { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
              { modelId: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
            ],
          },
          configOptions: [
            {
              id: 'effort',
              name: 'Effort',
              type: 'select',
              currentValue: 'medium',
              options: [
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        };
      }

      const decoder = new TextDecoder();
      let buf = '';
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
          const { id, method, params: reqParams } = req;
          if (id === undefined || id === null) continue;

          if (method === 'initialize') {
            ok(id, {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              agentInfo: { name: 'antigravity-acp', title: 'Google Antigravity', version: '1.5.0' },
              authMethods: [],
            });
            continue;
          }

          if (method === 'session/new') {
            const nextState = updateState((s) => { s.newCalls += 1; });
            const sessionId = nextState.newCalls === 1 ? INITIAL_SESSION_ID : FRESH_SESSION_ID;
            ok(id, { sessionId, ...buildSessionControlState() });
            continue;
          }

          if (method === 'session/load') {
            const requestedId = String(reqParams?.sessionId ?? '');
            updateState((s) => { s.loadCalls.push({ sessionId: requestedId }); });
            if (SCENARIO === 'evicted_live_reload_succeeds') {
              ok(id, { sessionId: requestedId, ...buildSessionControlState() });
              continue;
            }
            if (SCENARIO === 'evicted_live_reload_hits_usage_limit') {
              err(id, -32603, 'Usage Limit Reached', {
                details: 'Usage Limit Reached. Your limit will reset in 3 hours.',
              });
              continue;
            }
            err(id, -32002, 'Session not found in the current GEMINI_HOME', {
              sessionId: requestedId,
              geminiHome: '/private/local/gemini-home',
              expectedPath: '/private/local/gemini-home/antigravity-acp/conversations/' + requestedId + '.db',
              details: "No session with this ID exists under GEMINI_HOME ('/private/local/gemini-home'). If you recently changed GEMINI_HOME, point it back to the directory where the session was created.",
            });
            continue;
          }

          if (method === 'session/set_mode') {
            updateState((s) => {
              s.modeCalls.push({
                sessionId: String(reqParams?.sessionId ?? ''),
                modeId: String(reqParams?.modeId ?? ''),
                spawn: currentSpawn,
              });
            });
            ok(id, {});
            continue;
          }

          if (method === 'session/set_model') {
            updateState((s) => {
              s.modelCalls.push({
                sessionId: String(reqParams?.sessionId ?? ''),
                modelId: String(reqParams?.modelId ?? ''),
                spawn: currentSpawn,
              });
            });
            ok(id, {});
            continue;
          }

          if (method === 'session/set_config_option') {
            updateState((s) => {
              s.configCalls.push({
                sessionId: String(reqParams?.sessionId ?? ''),
                configId: String(reqParams?.configId ?? ''),
                value: reqParams?.value,
                spawn: currentSpawn,
              });
            });
            ok(id, {
              configOptions: [
                {
                  id: String(reqParams?.configId ?? 'effort'),
                  name: 'Effort',
                  type: 'select',
                  currentValue: reqParams?.value,
                  options: [
                    { value: 'medium', name: 'Medium' },
                    { value: 'high', name: 'High' },
                  ],
                },
              ],
            });
            continue;
          }

          if (method === 'session/prompt') {
            const promptSessionId = String(reqParams?.sessionId ?? '');
            const promptText = Array.isArray(reqParams?.prompt)
              ? reqParams.prompt.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('')
              : '';
            const stateAfter = updateState((s) => {
              s.promptCalls.push({ sessionId: promptSessionId, text: promptText, spawn: currentSpawn });
            });

            if (SCENARIO === 'generic_internal_error_no_recovery') {
              err(id, -32603, 'Internal error', { details: 'Model backend temporary failure' });
              continue;
            }

            if (stateAfter.promptCalls.length === 1) {
              if (SCENARIO === 'evicted_live_after_update_ambiguous') {
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: promptSessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'partial progress before eviction' },
                    },
                  },
                });
              }
              err(id, -32603, 'Internal error', {
                details: 'Session not found: ' + promptSessionId,
              });
              continue;
            }

            if (SCENARIO === 'evicted_live_stored_missing_fresh_prompt_fails_before_acceptance') {
              err(id, -32603, 'Internal error', {
                details: 'Session not found: ' + promptSessionId,
              });
              continue;
            }

            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: promptSessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Recovered reply on ' + promptSessionId },
                },
              },
            });
            ok(id, { stopReason: 'end_turn' });
            continue;
          }

          ok(id, {});
        }
      });
    `,
  });
}

function readFixtureState(stateFile: string): FixtureState {
  if (!existsSync(stateFile)) {
    throw new Error(`Expected fixture state file at ${stateFile}`);
  }
  return JSON.parse(readFileSync(stateFile, 'utf8')) as FixtureState;
}

describe('createAcpRuntime missing native session recovery (synthetic Antigravity ACP fixture)', () => {
  it('Step A: reloads an evicted live native session on a fresh ACP process and reapplies mode, model, and config overrides without failing the turn', async () => {
    await withTempDir('happier-agy-recover-step-a-', async (dir) => {
      const stateFile = join(dir, 'state.json');
      const scriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile,
        scenario: 'evicted_live_reload_succeeds',
      });

      const transcript: ACPMessageData[] = [];
      const sessionEvents: unknown[] = [];
      const persistedIdentities: AcpBoundSessionIdentity[] = [];
      const mutations: SessionTurnMutationV1[] = [];
      let nextTurnId = 0;
      const lifecycle = createSessionTurnLifecycle({
        sessionId: 'happier-task-step-a',
        createId: () => `turn-${++nextTurnId}`,
        enqueueSessionTurn: async (mutation) => { mutations.push(mutation); },
      });

      const session = createMutableApiSessionClientFixture({
        overrides: {
          sessionTurnLifecycle: lifecycle,
          sendSessionEvent: (event) => { sessionEvents.push(event); },
          sendAgentMessage: (provider, body) => {
            const observed = lifecycle.observeAcpLifecycleMarker({ provider, body });
            void observed.pendingWrite;
            transcript.push(observed.body);
          },
          sendAgentMessageCommitted: async (_provider, body) => {
            transcript.push(body);
          },
        },
      });
      session.__setMetadata(createTestMetadata({
        acpSessionModeOverrideV1: { v: 1, updatedAt: 100, modeId: 'code' },
        modelOverrideV1: { v: 1, updatedAt: 100, modelId: 'gemini-2.5-flash' },
        acpConfigOptionOverridesV1: {
          v: 1,
          updatedAt: 100,
          overrides: {
            effort: { updatedAt: 100, value: 'high' },
          },
        },
      }));

      const runtime = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        session,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        sessionIdentity: {
          kind: 'persist-bound',
          persistBound: async (event) => { persistedIdentities.push(event); },
        },
        ensureBackend: async () => new AcpBackend({
          agentName: 'agy',
          missingLiveSessionPromptRejectedBeforeEffect: true,
          cwd: dir,
          command: process.execPath,
          args: [scriptPath],
          transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 5 }),
        }),
      });

      try {
        const startedId = await runtime.startOrLoad({});
        expect(startedId).toBe(INITIAL_NATIVE_SESSION_ID);

        runtime.beginTurn();
        await runtime.sendPrompt('continue task hap-evv');
        await runtime.flushTurn();

        const state = readFixtureState(stateFile);
        expect(state.spawns).toBe(2);
        expect(state.loadCalls).toEqual([{ sessionId: INITIAL_NATIVE_SESSION_ID }]);
        expect(state.newCalls).toBe(1);
        expect(state.promptCalls).toHaveLength(2);
        expect(state.promptCalls[1]).toEqual({
          sessionId: INITIAL_NATIVE_SESSION_ID,
          text: 'continue task hap-evv',
          spawn: 2,
        });
        expect(state.modeCalls.some((call) => call.spawn === 2 && call.modeId === 'code')).toBe(true);
        expect(state.modelCalls.some((call) => call.spawn === 2 && call.modelId === 'gemini-2.5-flash')).toBe(true);
        expect(state.configCalls.some((call) => call.spawn === 2 && call.configId === 'effort' && call.value === 'high')).toBe(true);

        expect(runtime.getSessionId()).toBe(INITIAL_NATIVE_SESSION_ID);
        expect(persistedIdentities).toHaveLength(1);
        expect(transcript.filter((msg) => msg.type === 'turn_failed')).toEqual([]);
        expect(mutations.filter((m) => m.action === 'fail')).toEqual([]);
        expect(sessionEvents).toEqual(expect.arrayContaining([
          expect.objectContaining({
            type: 'message',
            message: expect.stringContaining('Recovered missing provider native session by reloading'),
          }),
        ]));
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);

  it.each([false, true])('carries reporting context on fresh recovery and honors cancellation during hydration (cancelled=%s)', async (cancelled) => {
    await withTempDir('happier-agy-recover-step-b-', async (dir) => {
      const stateFile = join(dir, 'state.json');
      const scriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile,
        scenario: 'evicted_live_stored_missing_fresh_succeeds',
      });

      const transcript: ACPMessageData[] = [];
      const persistedIdentities: AcpBoundSessionIdentity[] = [];
      const buildRecoveryContext = async (request: { missingNativeSessionId: string }) => ({
        status: 'ready' as const,
        recoverySeedText: `<native_session_recovery>Restored ${request.missingNativeSessionId}</native_session_recovery>`,
        promptPrefix: `SYSTEM_INSTRUCTIONS\n\n<native_session_recovery>Restored ${request.missingNativeSessionId}\nReport with bd comment hap-evv and end with REVIEW_READY.</native_session_recovery>`,
        sourceCutoffSeqInclusive: 17,
      });
      const recoverMissingNativeSession = vi.fn<RecoverMissingNativeSessionFn>(async (request) => {
        if (cancelled) await runtime.cancel();
        return buildRecoveryContext(request);
      });

      const session = createMutableApiSessionClientFixture({
        overrides: {
          sendAgentMessage: (_provider, body) => { transcript.push(body); },
          sendAgentMessageCommitted: async (_provider, body) => { transcript.push(body); },
        },
      });
      session.__setMetadata(createTestMetadata({
        acpSessionModeOverrideV1: { v: 1, updatedAt: 100, modeId: 'code' },
        modelOverrideV1: { v: 1, updatedAt: 100, modelId: 'gemini-2.5-flash' },
        acpConfigOptionOverridesV1: {
          v: 1,
          updatedAt: 100,
          overrides: {
            effort: { updatedAt: 100, value: 'high' },
          },
        },
      }));

      const runtime = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        session,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        recoverMissingNativeSession,
        sessionIdentity: {
          kind: 'persist-bound',
          persistBound: async (event) => { persistedIdentities.push(event); },
        },
        ensureBackend: async () => new AcpBackend({
          agentName: 'agy',
          missingLiveSessionPromptRejectedBeforeEffect: true,
          cwd: dir,
          command: process.execPath,
          args: [scriptPath],
          transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 5 }),
        }),
      });

      try {
        await runtime.startOrLoad({});
        runtime.beginTurn();
        const prompt = runtime.sendPromptWithMeta({
          text: 'finish the task',
          localId: 'local-18',
        });
        if (cancelled) {
          await expect(prompt).rejects.toMatchObject({ name: 'AbortError' });
          const state = readFixtureState(stateFile);
          expect(state.newCalls).toBe(1);
          expect(state.promptCalls).toHaveLength(1);
          return;
        }
        await prompt;
        await runtime.flushTurn();

        const state = readFixtureState(stateFile);
        expect(state.spawns).toBe(3);
        expect(state.loadCalls).toEqual([{ sessionId: INITIAL_NATIVE_SESSION_ID }]);
        expect(state.newCalls).toBe(2);
        expect(recoverMissingNativeSession).toHaveBeenCalledWith(expect.objectContaining({
          missingNativeSessionId: INITIAL_NATIVE_SESSION_ID,
          currentPromptLocalId: 'local-18',
          includeFreshSessionSystemPrompt: true,
        }));
        expect(state.promptCalls).toHaveLength(2);
        expect(state.promptCalls[1]?.sessionId).toBe(FRESH_NATIVE_SESSION_ID);
        expect(state.promptCalls[1]?.text).toContain('SYSTEM_INSTRUCTIONS');
        expect(state.promptCalls[1]?.text).toContain('Report with bd comment hap-evv and end with REVIEW_READY.');
        expect(state.promptCalls[1]?.text.endsWith('\n\nfinish the task')).toBe(true);
        expect(state.modeCalls.some((call) => call.spawn === 3 && call.modeId === 'code')).toBe(true);
        expect(state.modelCalls.some((call) => call.spawn === 3 && call.modelId === 'gemini-2.5-flash')).toBe(true);
        expect(state.configCalls.some((call) => call.spawn === 3 && call.configId === 'effort' && call.value === 'high')).toBe(true);

        expect(runtime.getSessionId()).toBe(FRESH_NATIVE_SESSION_ID);
        expect(persistedIdentities.map((id) => id.vendorSessionId)).toEqual([
          INITIAL_NATIVE_SESSION_ID,
          FRESH_NATIVE_SESSION_ID,
        ]);
        expect(transcript.filter((msg) => msg.type === 'turn_failed')).toEqual([]);
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);

  it('refuses prompt replay after ambiguous provider acceptance (session/update observed before -32603) and surfaces exact provider_native_session_not_found', async () => {
    await withTempDir('happier-agy-ambiguous-', async (dir) => {
      const stateFile = join(dir, 'state.json');
      const scriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile,
        scenario: 'evicted_live_after_update_ambiguous',
      });

      const transcript: ACPMessageData[] = [];
      const recoverMissingNativeSession = vi.fn();
      const session = createMutableApiSessionClientFixture({
        overrides: {
          sendAgentMessage: (_provider, body) => { transcript.push(body); },
          sendAgentMessageCommitted: async (_provider, body) => { transcript.push(body); },
        },
      });

      const runtime = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        session,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        recoverMissingNativeSession,
        sessionIdentity: { kind: 'external-owner' },
        ensureBackend: async () => new AcpBackend({
          agentName: 'agy',
          missingLiveSessionPromptRejectedBeforeEffect: true,
          cwd: dir,
          command: process.execPath,
          args: [scriptPath],
          transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 5 }),
        }),
      });

      try {
        await runtime.startOrLoad({});
        runtime.beginTurn();
        await expect(runtime.sendPrompt('do not replay after partial output')).rejects.toThrow();
        await runtime.flushTurn();

        const state = readFixtureState(stateFile);
        expect(state.spawns).toBe(1);
        expect(state.loadCalls).toEqual([]);
        expect(state.promptCalls).toHaveLength(1);
        expect(recoverMissingNativeSession).not.toHaveBeenCalled();

        const turnFailedRows = transcript.filter((msg) => msg.type === 'turn_failed');
        expect(turnFailedRows).toHaveLength(1);
        expect(turnFailedRows[0]).toEqual(expect.objectContaining({
          type: 'turn_failed',
          issue: expect.objectContaining({
            code: PROVIDER_NATIVE_SESSION_NOT_FOUND_ISSUE_CODE,
            source: 'provider_session_error',
            sanitizedPreview: `Provider native session not found: ${INITIAL_NATIVE_SESSION_ID}`,
          }),
        }));
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);

  it('persists replaySeedV1 when Step B fresh-session prompt redispatch fails before provider acceptance', async () => {
    await withTempDir('happier-agy-step-b-seed-persist-', async (dir) => {
      const stateFile = join(dir, 'state.json');
      const scriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile,
        scenario: 'evicted_live_stored_missing_fresh_prompt_fails_before_acceptance',
      });

      const session = createMutableApiSessionClientFixture();
      session.__setMetadata(createTestMetadata());
      const runtime = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        session,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        recoverMissingNativeSession: async () => ({
          status: 'ready',
          recoverySeedText: '<native_session_recovery>Keep reporting obligation</native_session_recovery>',
          promptPrefix: '<native_session_recovery>Keep reporting obligation</native_session_recovery>',
          sourceCutoffSeqInclusive: 21,
        }),
        sessionIdentity: { kind: 'external-owner' },
        ensureBackend: async () => new AcpBackend({
          agentName: 'agy',
          missingLiveSessionPromptRejectedBeforeEffect: true,
          cwd: dir,
          command: process.execPath,
          args: [scriptPath],
          transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 5 }),
        }),
      });

      try {
        await runtime.startOrLoad({});
        runtime.beginTurn();
        await expect(runtime.sendPrompt('retry later')).rejects.toThrow();
        await runtime.flushTurn();

        const metadata = session.__getMetadata() as Record<string, any>;
        expect(metadata.replaySeedV1).toEqual(expect.objectContaining({
          v: 1,
          seedText: '<native_session_recovery>Keep reporting obligation</native_session_recovery>',
          sourceSessionId: session.sessionId,
          sourceCutoffSeqInclusive: 21,
        }));
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);

  it('keeps usage-limit reload failures and generic -32603 errors distinct from provider_native_session_not_found', async () => {
    await withTempDir('happier-agy-distinct-failures-', async (dir) => {
      // 1) Reload hits Usage Limit Reached -> surfaces usage_limit, not provider_native_session_not_found
      const usageStateFile = join(dir, 'usage-state.json');
      const usageScriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile: usageStateFile,
        scenario: 'evicted_live_reload_hits_usage_limit',
      });
      const usageTranscript: ACPMessageData[] = [];
      const usageSession = createMutableApiSessionClientFixture({
        overrides: {
          sendAgentMessage: (_provider, body) => { usageTranscript.push(body); },
          sendAgentMessageCommitted: async (_provider, body) => { usageTranscript.push(body); },
        },
      });
      const usageRuntime = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        session: usageSession,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        sessionIdentity: { kind: 'external-owner' },
        ensureBackend: async () => new AcpBackend({
          agentName: 'agy',
          missingLiveSessionPromptRejectedBeforeEffect: true,
          cwd: dir,
          command: process.execPath,
          args: [usageScriptPath],
          transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 5 }),
        }),
      });

      try {
        await usageRuntime.startOrLoad({});
        usageRuntime.beginTurn();
        await expect(usageRuntime.sendPrompt('prompt during quota reload')).rejects.toThrow();
        await usageRuntime.flushTurn();

        const usageFailed = usageTranscript.filter((msg) => msg.type === 'turn_failed');
        expect(usageFailed).toHaveLength(1);
        expect(usageFailed[0]).toEqual(expect.objectContaining({
          type: 'turn_failed',
          issue: expect.objectContaining({
            source: 'usage_limit',
          }),
        }));
      } finally {
        await usageRuntime.reset();
      }

      // 2) Generic -32603 -> does not trigger reload recovery and stays provider_status_error
      const genericStateFile = join(dir, 'generic-state.json');
      const genericScriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile: genericStateFile,
        scenario: 'generic_internal_error_no_recovery',
      });
      const genericTranscript: ACPMessageData[] = [];
      const genericSession = createMutableApiSessionClientFixture({
        overrides: {
          sendAgentMessage: (_provider, body) => { genericTranscript.push(body); },
          sendAgentMessageCommitted: async (_provider, body) => { genericTranscript.push(body); },
        },
      });
      const genericRuntime = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        session: genericSession,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        sessionIdentity: { kind: 'external-owner' },
        ensureBackend: async () => new AcpBackend({
          agentName: 'agy',
          missingLiveSessionPromptRejectedBeforeEffect: true,
          cwd: dir,
          command: process.execPath,
          args: [genericScriptPath],
          transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 5 }),
        }),
      });

      try {
        await genericRuntime.startOrLoad({});
        genericRuntime.beginTurn();
        await expect(genericRuntime.sendPrompt('generic rpc error')).rejects.toThrow();
        await genericRuntime.flushTurn();

        const genericState = readFixtureState(genericStateFile);
        expect(genericState.spawns).toBe(1);
        expect(genericState.loadCalls).toEqual([]);
        const genericFailed = genericTranscript.filter((msg) => msg.type === 'turn_failed');
        expect(genericFailed).toHaveLength(1);
        expect(genericFailed[0]).toEqual(expect.objectContaining({
          type: 'turn_failed',
          issue: expect.objectContaining({
            source: 'provider_status_error',
            code: 'provider_status_error',
          }),
        }));
      } finally {
        await genericRuntime.reset();
      }
    });
  }, 25_000);
});
