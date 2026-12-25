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
import { ProviderEnforcedPermissionHandler } from '@/agent/permissions/ProviderEnforcedPermissionHandler';
import { createRuntimeOverrideSynchronizers } from '@/agent/runtime/createRuntimeOverrideSynchronizers';
import { formatProviderPromptErrorMessage } from '@/agent/runtime/formatProviderPromptErrorMessage';
import { MessageQueue2 } from '@/agent/runtime/modeMessageQueue';
import {
  combinePermissionModeQueuedPrompts,
  type PermissionModeQueuedPrompt,
} from '@/agent/runtime/permission/permissionModeQueuedPrompt';
import { ProviderPromptSubmissionRejectedBeforeEffectError } from '@/agent/runtime/providerPromptSubmission';
import { runPermissionModePromptLoop } from '@/agent/runtime/runPermissionModePromptLoop';
import type { ReplaySeedV1 } from '@/agent/runtime/replaySeed/replaySeedV1';
import { createSessionTurnLifecycle } from '@/agent/runtime/session/turn/lifecycle';
import type { SessionTurnMutationV1 } from '@/api/session/mutations/sessionMutationTypes';
import type { SessionProviderInputOutcome } from '@/api/session/sessionClient';
import type { ACPMessageData } from '@/api/session/sessionMessageTypes';
import type { Metadata, PermissionMode } from '@/api/types';
import { createVendorResumeIdMetadataPublisher } from '@/session/metadata/createVendorResumeIdMetadataPublisher';
import { createApprovedPermissionHandler } from '@/testkit/backends/permissionHandler';
import { createMutableApiSessionClientFixture } from '@/testkit/backends/sessionFixtures';
import { createTestMetadata } from '@/testkit/backends/sessionMetadata';
import { withTempDir } from '@/testkit/fs/tempDir';
import { MessageBuffer } from '@/ui/ink/messageBuffer';

type SyntheticAgyScenario =
  | 'evicted_live_reload_succeeds'
  | 'evicted_live_stored_missing_fresh_succeeds'
  | 'evicted_live_stored_missing_fresh_reloadable'
  | 'startup_stored_missing_fresh_reloadable'
  | 'evicted_live_after_update_ambiguous'
  | 'evicted_live_stored_missing_fresh_prompt_fails_before_acceptance'
  | 'evicted_live_stored_missing_fresh_prompt_ambiguous_after_update'
  | 'evicted_live_reload_hits_usage_limit'
  | 'generic_internal_error_no_recovery';

type RestartRecoveryMetadata = Metadata & {
  agySessionId?: string;
  replaySeedV1?: ReplaySeedV1;
};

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
const SECOND_FRESH_NATIVE_SESSION_ID = '22222222-3333-4444-8555-666666666666';

function createModeQueue() {
  return new MessageQueue2<{ permissionMode: PermissionMode; appendSystemPrompt?: string | null }, PermissionModeQueuedPrompt>(
    (mode) => mode.permissionMode,
    {
      batcher: (messages) => combinePermissionModeQueuedPrompts(messages),
    },
  );
}

function enqueuePrompt(queue: ReturnType<typeof createModeQueue>, text: string, localId: string): void {
  queue.push({ text, localId }, { permissionMode: 'default' }, { userMessageLocalId: localId });
}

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
      const SECOND_FRESH_SESSION_ID = ${JSON.stringify(SECOND_FRESH_NATIVE_SESSION_ID)};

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
            const sessionId = SCENARIO === 'startup_stored_missing_fresh_reloadable'
              ? FRESH_SESSION_ID
              : [INITIAL_SESSION_ID, FRESH_SESSION_ID, SECOND_FRESH_SESSION_ID][Math.min(nextState.newCalls, 3) - 1];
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
            if (
              (SCENARIO === 'evicted_live_stored_missing_fresh_reloadable'
                || SCENARIO === 'evicted_live_stored_missing_fresh_prompt_ambiguous_after_update'
                || SCENARIO === 'startup_stored_missing_fresh_reloadable')
              && requestedId === FRESH_SESSION_ID
            ) {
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

            if (SCENARIO !== 'startup_stored_missing_fresh_reloadable' && stateAfter.promptCalls.length === 1) {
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

            if (
              SCENARIO === 'evicted_live_stored_missing_fresh_prompt_ambiguous_after_update'
              && stateAfter.promptCalls.length === 2
            ) {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: promptSessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'partial fresh output before ambiguous drop' },
                  },
                },
              });
              err(id, -32603, 'Internal error', {
                details: 'Upstream connection dropped mid-turn',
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
      let seedObservedAtFreshIdentityPublish: RestartRecoveryMetadata['replaySeedV1'] | undefined;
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

      const session = createMutableApiSessionClientFixture<RestartRecoveryMetadata>({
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
          persistBound: async (event) => {
            if (event.vendorSessionId === FRESH_NATIVE_SESSION_ID) {
              seedObservedAtFreshIdentityPublish = session.__getMetadata()?.replaySeedV1;
            }
            persistedIdentities.push(event);
          },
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
        // Pre-publication durability: replaySeedV1 was live before FRESH_NATIVE_SESSION_ID was published.
        expect(seedObservedAtFreshIdentityPublish).toEqual(expect.objectContaining({
          v: 1,
          seedText: `<native_session_recovery>Restored ${INITIAL_NATIVE_SESSION_ID}</native_session_recovery>`,
          sourceSessionId: session.sessionId,
          sourceCutoffSeqInclusive: 17,
        }));
        expect(seedObservedAtFreshIdentityPublish?.appliedToLocalId).toBeUndefined();
        // Acceptance-gated retirement: once FRESH_NATIVE_SESSION_ID accepted local-18, replaySeedV1 retired.
        expect(session.__getMetadata()?.replaySeedV1).toEqual(expect.objectContaining({
          v: 1,
          seedText: '',
          appliedToLocalId: 'local-18',
        }));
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

  it('survives interruption between fresh native identity publication and prompt acceptance, preserving reporting instructions on restart', async () => {
    await withTempDir('happier-agy-restart-safe-', async (dir) => {
      const stateFile = join(dir, 'state.json');
      const scriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile,
        scenario: 'evicted_live_stored_missing_fresh_reloadable',
      });

      const sharedSessionId = 'happier-session-restart-safe';
      let persistedMetadata: RestartRecoveryMetadata = createTestMetadata({
        permissionMode: 'default',
        permissionModeUpdatedAt: 0,
        acpSessionModeOverrideV1: { v: 1, updatedAt: 100, modeId: 'code' },
        modelOverrideV1: { v: 1, updatedAt: 100, modelId: 'gemini-2.5-flash' },
        acpConfigOptionOverridesV1: {
          v: 1,
          updatedAt: 100,
          overrides: {
            effort: { updatedAt: 100, value: 'high' },
          },
        },
      });
      const metadataWriteLog: string[] = [];

      const createSharedSession = (isTerminating: () => boolean) => {
        return createMutableApiSessionClientFixture<RestartRecoveryMetadata>({
          overrides: {
            sessionId: sharedSessionId,
            hasRuntimeTerminationStarted: isTerminating,
            getMetadataSnapshot: () => persistedMetadata,
            updateMetadata: async (updater: (current: Metadata) => Metadata) => {
              const prev = persistedMetadata;
              const next = updater(persistedMetadata) as RestartRecoveryMetadata;
              persistedMetadata = next;
              if (next.replaySeedV1 !== prev.replaySeedV1) {
                if (next.replaySeedV1?.seedText) {
                  metadataWriteLog.push('replaySeedV1:live');
                } else if (next.replaySeedV1?.appliedToLocalId) {
                  metadataWriteLog.push(`replaySeedV1:retired:${next.replaySeedV1.appliedToLocalId}`);
                }
              }
              if (next.agySessionId !== prev.agySessionId && next.agySessionId) {
                metadataWriteLog.push(`agySessionId:${next.agySessionId}`);
              }
            },
          },
        });
      };

      const recoverySeedText = [
        `<native_session_recovery>Restored ${INITIAL_NATIVE_SESSION_ID}</native_session_recovery>`,
        '<initial_task_instructions>\nReport with bd comment hap-ti5 and end with REVIEW_READY.\n</initial_task_instructions>',
      ].join('\n\n');

      // Process 1: interrupted right after fresh native identity publication and before prompt acceptance.
      let process1ShouldExit = false;
      let process1Terminating = false;
      const process1AbortController = new AbortController();
      const process1Outcomes: SessionProviderInputOutcome[] = [];
      const publishSnapshots: RestartRecoveryMetadata[] = [];

      const session1 = createSharedSession(() => process1Terminating);
      const publisher1 = createVendorResumeIdMetadataPublisher({
        agentId: 'agy',
        getMetadataSnapshot: () => session1.getMetadataSnapshot(),
        updateMetadata: (updater) => session1.updateMetadata(updater),
      });
      const runtime1 = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        happierSessionId: sharedSessionId,
        session: session1,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        recoverMissingNativeSession: async () => ({
          status: 'ready',
          recoverySeedText,
          promptPrefix: `SYSTEM_INSTRUCTIONS\n\n${recoverySeedText}`,
          sourceCutoffSeqInclusive: 19,
        }),
        sessionIdentity: {
          kind: 'persist-bound',
          persistBound: async (event) => {
            await publisher1.persistBound(event);
            if (event.vendorSessionId === FRESH_NATIVE_SESSION_ID) {
              publishSnapshots.push({ ...persistedMetadata });
              // Interrupt CLI process between fresh identity publication and prompt acceptance.
              process1Terminating = true;
              process1ShouldExit = true;
              process1AbortController.abort();
            }
          },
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

      const queue1 = createModeQueue();
      enqueuePrompt(queue1, 'finish hap-ti5', 'local-before-restart');

      try {
        await runPermissionModePromptLoop({
          providerName: 'Antigravity',
          providerId: 'agy',
          agentMessageType: 'agy',
          explicitPermissionMode: undefined,
          session: session1,
          providerInputOutcomeObserver: (outcome) => { process1Outcomes.push(outcome); },
          messageQueue: queue1,
          permissionHandler: new ProviderEnforcedPermissionHandler(session1, { logPrefix: '[agy fixture]' }),
          runtime: runtime1,
          createOverrideSynchronizer: (isStarted) => createRuntimeOverrideSynchronizers({
            session: session1,
            runtime: runtime1,
            isStarted,
          }),
          messageBuffer: new MessageBuffer(),
          shouldExit: () => process1ShouldExit,
          getAbortSignal: () => process1AbortController.signal,
          keepAlive: () => {},
          setThinking: () => {},
          sendReady: () => { process1ShouldExit = true; },
          currentPermissionModeUpdatedAt: 0,
          setCurrentPermissionMode: () => {},
          setCurrentPermissionModeUpdatedAt: () => {},
          formatPromptErrorMessage: formatProviderPromptErrorMessage,
        });
      } finally {
        await runtime1.reset();
      }

      // Verify durable ordering and state right after Process 1 interruption.
      const liveSeedIdx = metadataWriteLog.indexOf('replaySeedV1:live');
      const freshIdIdx = metadataWriteLog.indexOf(`agySessionId:${FRESH_NATIVE_SESSION_ID}`);
      expect(liveSeedIdx).toBeGreaterThanOrEqual(0);
      expect(freshIdIdx).toBeGreaterThan(liveSeedIdx);
      const metadataAtFreshIdentityPublish = publishSnapshots[0];
      expect(metadataAtFreshIdentityPublish?.agySessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(metadataAtFreshIdentityPublish?.replaySeedV1?.seedText).toContain('Report with bd comment hap-ti5 and end with REVIEW_READY.');
      expect(persistedMetadata.agySessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(persistedMetadata.replaySeedV1).toEqual(expect.objectContaining({
        v: 1,
        seedText: recoverySeedText,
        sourceSessionId: sharedSessionId,
        sourceCutoffSeqInclusive: 19,
      }));
      expect(persistedMetadata.replaySeedV1?.appliedToLocalId).toBeUndefined();
      expect(process1Outcomes.some((o) => o.kind === 'accepted')).toBe(false);

      const stateAfterInterrupt = readFixtureState(stateFile);
      expect(stateAfterInterrupt.promptCalls).toHaveLength(1);
      expect(stateAfterInterrupt.promptCalls[0]?.sessionId).toBe(INITIAL_NATIVE_SESSION_ID);

      // Process 2: restarted CLI on the SAME Happier session and persisted metadata.
      let process2ShouldExit = false;
      let process2ReadyCount = 0;
      const process2Outcomes: SessionProviderInputOutcome[] = [];
      const session2 = createSharedSession(() => false);
      const publisher2 = createVendorResumeIdMetadataPublisher({
        agentId: 'agy',
        getMetadataSnapshot: () => session2.getMetadataSnapshot(),
        updateMetadata: (updater) => session2.updateMetadata(updater),
      });
      const runtime2 = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        happierSessionId: sharedSessionId,
        session: session2,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        sessionIdentity: {
          kind: 'persist-bound',
          persistBound: publisher2.persistBound,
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

      const queue2 = createModeQueue();
      enqueuePrompt(queue2, 'continue after cli restart', 'local-after-restart-1');

      try {
        await runPermissionModePromptLoop({
          providerName: 'Antigravity',
          providerId: 'agy',
          agentMessageType: 'agy',
          explicitPermissionMode: undefined,
          session: session2,
          providerInputOutcomeObserver: (outcome) => { process2Outcomes.push(outcome); },
          messageQueue: queue2,
          permissionHandler: new ProviderEnforcedPermissionHandler(session2, { logPrefix: '[agy fixture]' }),
          runtime: runtime2,
          createOverrideSynchronizer: (isStarted) => createRuntimeOverrideSynchronizers({
            session: session2,
            runtime: runtime2,
            isStarted,
          }),
          messageBuffer: new MessageBuffer(),
          shouldExit: () => process2ShouldExit,
          getAbortSignal: () => new AbortController().signal,
          keepAlive: () => {},
          setThinking: () => {},
          sendReady: () => {
            process2ReadyCount += 1;
            if (process2ReadyCount === 1) {
              enqueuePrompt(queue2, 'follow-up after seed retired', 'local-after-restart-2');
              return;
            }
            process2ShouldExit = true;
          },
          currentPermissionModeUpdatedAt: 0,
          setCurrentPermissionMode: () => {},
          setCurrentPermissionModeUpdatedAt: () => {},
          initialResumeId: persistedMetadata.agySessionId,
          failClosedOnResumeFailure: true,
          formatPromptErrorMessage: formatProviderPromptErrorMessage,
        });
      } finally {
        await runtime2.reset();
      }

      const finalState = readFixtureState(stateFile);
      expect(finalState.newCalls).toBe(2);
      expect(finalState.loadCalls).toEqual([
        { sessionId: INITIAL_NATIVE_SESSION_ID },
        { sessionId: FRESH_NATIVE_SESSION_ID },
      ]);
      expect(finalState.promptCalls).toHaveLength(3);
      expect(finalState.promptCalls[1]?.sessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(finalState.promptCalls[1]?.text).toContain('Report with bd comment hap-ti5 and end with REVIEW_READY.');
      expect(finalState.promptCalls[1]?.text.endsWith('\n\ncontinue after cli restart')).toBe(true);
      expect(finalState.promptCalls[2]?.sessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(finalState.promptCalls[2]?.text).toBe('follow-up after seed retired');

      // Selected route controls (mode, model, config) restored on Process 2's loaded fresh session.
      const restartSpawn = finalState.promptCalls[1]?.spawn;
      expect(finalState.modeCalls.some((c) => c.spawn === restartSpawn && c.sessionId === FRESH_NATIVE_SESSION_ID && c.modeId === 'code')).toBe(true);
      expect(finalState.modelCalls.some((c) => c.spawn === restartSpawn && c.sessionId === FRESH_NATIVE_SESSION_ID && c.modelId === 'gemini-2.5-flash')).toBe(true);
      expect(finalState.configCalls.some((c) => c.spawn === restartSpawn && c.sessionId === FRESH_NATIVE_SESSION_ID && c.configId === 'effort' && c.value === 'high')).toBe(true);

      // Seed retired on confirmed acceptance of local-after-restart-1.
      expect(persistedMetadata.replaySeedV1).toEqual(expect.objectContaining({
        v: 1,
        seedText: '',
        appliedToLocalId: 'local-after-restart-1',
      }));
      expect(process2Outcomes).toEqual([
        expect.objectContaining({ kind: 'accepted', localId: 'local-after-restart-1' }),
        expect.objectContaining({ kind: 'accepted', localId: 'local-after-restart-2' }),
      ]);
    });
  }, 30_000);

  it('refuses to publish fresh native session identity when persisting replaySeedV1 fails before publication', async () => {
    await withTempDir('happier-agy-seed-fail-closed-', async (dir) => {
      const stateFile = join(dir, 'state.json');
      const scriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile,
        scenario: 'evicted_live_stored_missing_fresh_succeeds',
      });

      let metadata: RestartRecoveryMetadata = createTestMetadata();
      const persistedIdentities: AcpBoundSessionIdentity[] = [];
      const session = createMutableApiSessionClientFixture<RestartRecoveryMetadata>({
        overrides: {
          getMetadataSnapshot: () => metadata,
          updateMetadata: async (updater: (current: Metadata) => Metadata) => {
            const candidate = updater(metadata) as RestartRecoveryMetadata;
            if (candidate?.replaySeedV1?.seedText) {
              throw new Error('simulated metadata persistence failure for replaySeedV1');
            }
            metadata = candidate;
          },
        },
      });
      const publisher = createVendorResumeIdMetadataPublisher({
        agentId: 'agy',
        getMetadataSnapshot: () => session.getMetadataSnapshot(),
        updateMetadata: (updater) => session.updateMetadata(updater),
      });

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
          recoverySeedText: '<native_session_recovery>Must persist before publish</native_session_recovery>',
          promptPrefix: '<native_session_recovery>Must persist before publish</native_session_recovery>',
          sourceCutoffSeqInclusive: 12,
        }),
        sessionIdentity: {
          kind: 'persist-bound',
          persistBound: async (event) => {
            persistedIdentities.push(event);
            await publisher.persistBound(event);
          },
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
        expect(metadata.agySessionId).toBe(INITIAL_NATIVE_SESSION_ID);

        runtime.beginTurn();
        await expect(runtime.sendPromptWithMeta({
          text: 'must not publish unseeded identity',
          localId: 'local-fail-closed',
        })).rejects.toSatisfy((error: unknown) =>
          error instanceof ProviderPromptSubmissionRejectedBeforeEffectError
          && error.reason === 'provider_rejected_before_acceptance',
        );
        await runtime.flushTurn();

        expect(persistedIdentities.map((id) => id.vendorSessionId)).toEqual([INITIAL_NATIVE_SESSION_ID]);
        expect(metadata.agySessionId).toBe(INITIAL_NATIVE_SESSION_ID);
        expect(metadata.replaySeedV1).toBeUndefined();
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);

  it.each(['seed_write', 'identity_publish'] as const)(
    'recovers on a later explicit same-mode prompt without CLI restart after a one-shot %s failure during in-turn recovery',
    async (failureMode) => {
      await withTempDir(`happier-agy-in-turn-transient-${failureMode}-`, async (dir) => {
        const stateFile = join(dir, 'state.json');
        const scriptPath = writeSyntheticAntigravityAcpFixture({
          dir,
          stateFile,
          scenario: 'evicted_live_stored_missing_fresh_succeeds',
        });

        const sharedSessionId = `happier-session-in-turn-retry-${failureMode}`;
        let persistedMetadata: RestartRecoveryMetadata = createTestMetadata({
          permissionMode: 'default',
          permissionModeUpdatedAt: 0,
          acpSessionModeOverrideV1: { v: 1, updatedAt: 100, modeId: 'code' },
          modelOverrideV1: { v: 1, updatedAt: 100, modelId: 'gemini-2.5-flash' },
          acpConfigOptionOverridesV1: {
            v: 1,
            updatedAt: 100,
            overrides: {
              effort: { updatedAt: 100, value: 'high' },
            },
          },
        });

        let remainingSeedWriteFailures = failureMode === 'seed_write' ? 1 : 0;
        let remainingIdentityPublishFailures = failureMode === 'identity_publish' ? 1 : 0;
        const metadataWriteLog: string[] = [];

        const session = createMutableApiSessionClientFixture<RestartRecoveryMetadata>({
          overrides: {
            sessionId: sharedSessionId,
            getMetadataSnapshot: () => persistedMetadata,
            updateMetadata: async (updater: (current: Metadata) => Metadata) => {
              const prev = persistedMetadata;
              const next = updater(persistedMetadata) as RestartRecoveryMetadata;
              const isLiveSeedWrite = next.replaySeedV1 !== prev.replaySeedV1 && Boolean(next.replaySeedV1?.seedText);
              const isFreshIdentityWrite =
                next.agySessionId !== prev.agySessionId
                && Boolean(next.agySessionId)
                && next.agySessionId !== INITIAL_NATIVE_SESSION_ID;

              if (isLiveSeedWrite && remainingSeedWriteFailures > 0) {
                remainingSeedWriteFailures -= 1;
                metadataWriteLog.push('replaySeedV1:failed');
                throw new Error('transient metadata store failure while writing replaySeedV1');
              }
              if (isFreshIdentityWrite && remainingIdentityPublishFailures > 0) {
                remainingIdentityPublishFailures -= 1;
                metadataWriteLog.push(`agySessionId:failed:${next.agySessionId}`);
                throw new Error('transient metadata store failure while publishing fresh agySessionId');
              }

              persistedMetadata = next;
              if (isLiveSeedWrite) {
                metadataWriteLog.push('replaySeedV1:live');
              } else if (next.replaySeedV1 !== prev.replaySeedV1 && next.replaySeedV1?.appliedToLocalId) {
                metadataWriteLog.push(`replaySeedV1:retired:${next.replaySeedV1.appliedToLocalId}`);
              }
              if (next.agySessionId !== prev.agySessionId && next.agySessionId) {
                metadataWriteLog.push(`agySessionId:${next.agySessionId}`);
              }
            },
          },
        });

        const recoverySeedText = [
          `<native_session_recovery>Restored ${INITIAL_NATIVE_SESSION_ID}</native_session_recovery>`,
          '<initial_task_instructions>\nReport with bd comment hap-pfy and end with REVIEW_READY.\n</initial_task_instructions>',
        ].join('\n\n');

        const recoverMissingNativeSession: RecoverMissingNativeSessionFn = async (request) => ({
          status: 'ready',
          recoverySeedText,
          promptPrefix: request.includeFreshSessionSystemPrompt === true
            ? `SYSTEM_INSTRUCTIONS\n\n${recoverySeedText}`
            : recoverySeedText,
          sourceCutoffSeqInclusive: 19,
        });

        const publisher = createVendorResumeIdMetadataPublisher({
          agentId: 'agy',
          getMetadataSnapshot: () => session.getMetadataSnapshot(),
          updateMetadata: (updater) => session.updateMetadata(updater),
        });

        const runtime = createAcpRuntime({
          provider: 'agy',
          directory: dir,
          happierSessionId: sharedSessionId,
          session,
          messageBuffer: new MessageBuffer(),
          mcpServers: {},
          permissionHandler: createApprovedPermissionHandler(),
          onThinkingChange: () => {},
          recoverMissingNativeSession,
          sessionIdentity: {
            kind: 'persist-bound',
            persistBound: publisher.persistBound,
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

        const queue = createModeQueue();
        enqueuePrompt(queue, 'prompt during transient metadata outage', 'local-transient-1');

        let shouldExit = false;
        let readyCount = 0;
        const failureSnapshot: {
          metadata: RestartRecoveryMetadata | null;
          runtimeSessionId: string | null | undefined;
        } = {
          metadata: null,
          runtimeSessionId: undefined,
        };
        const outcomes: SessionProviderInputOutcome[] = [];

        try {
          await runPermissionModePromptLoop({
            providerName: 'Antigravity',
            providerId: 'agy',
            agentMessageType: 'agy',
            explicitPermissionMode: undefined,
            session,
            providerInputOutcomeObserver: (outcome) => { outcomes.push(outcome); },
            messageQueue: queue,
            permissionHandler: new ProviderEnforcedPermissionHandler(session, { logPrefix: '[agy fixture]' }),
            runtime,
            createOverrideSynchronizer: (isStarted) => createRuntimeOverrideSynchronizers({
              session,
              runtime,
              isStarted,
            }),
            messageBuffer: new MessageBuffer(),
            shouldExit: () => shouldExit,
            getAbortSignal: () => new AbortController().signal,
            keepAlive: () => {},
            setThinking: () => {},
            sendReady: () => {
              readyCount += 1;
              if (readyCount === 1) {
                failureSnapshot.metadata = { ...persistedMetadata };
                failureSnapshot.runtimeSessionId = runtime.getSessionId();
                enqueuePrompt(queue, 'continue after transient metadata failure', 'local-transient-2');
                return;
              }
              if (readyCount === 2) {
                enqueuePrompt(queue, 'follow-up after same-process recovery', 'local-transient-3');
                return;
              }
              shouldExit = true;
            },
            currentPermissionModeUpdatedAt: 0,
            setCurrentPermissionMode: () => {},
            setCurrentPermissionModeUpdatedAt: () => {},
            failClosedOnResumeFailure: true,
            recoverMissingNativeSession,
            resolveFreshSessionSystemPrompt: async () => 'SYSTEM_INSTRUCTIONS',
            formatPromptErrorMessage: formatProviderPromptErrorMessage,
          });
        } finally {
          await runtime.reset();
        }

        // Fail-closed after the transient failure: doomed fresh identity was never published.
        expect(failureSnapshot.runtimeSessionId).toBeNull();
        expect(failureSnapshot.metadata?.agySessionId).toBe(INITIAL_NATIVE_SESSION_ID);
        if (failureMode === 'seed_write') {
          expect(failureSnapshot.metadata?.replaySeedV1).toBeUndefined();
        } else {
          expect(failureSnapshot.metadata?.replaySeedV1?.seedText).toContain('Report with bd comment hap-pfy');
        }
        expect(metadataWriteLog).not.toContain(`agySessionId:${FRESH_NATIVE_SESSION_ID}`);

        // Fresh identity published on the later explicit prompt strictly after durable replaySeedV1.
        const publishedFreshIdx = metadataWriteLog.indexOf(`agySessionId:${SECOND_FRESH_NATIVE_SESSION_ID}`);
        const lastLiveSeedBeforePublish = metadataWriteLog.lastIndexOf('replaySeedV1:live', publishedFreshIdx);
        expect(publishedFreshIdx).toBeGreaterThan(0);
        expect(lastLiveSeedBeforePublish).toBeGreaterThanOrEqual(0);
        expect(publishedFreshIdx).toBeGreaterThan(lastLiveSeedBeforePublish);

        // Failed Prompt 1 was rejected before effect and never automatically redelivered.
        expect(outcomes).toEqual([
          { kind: 'rejected_before_effect', localId: 'local-transient-1', reason: 'provider_rejected_before_acceptance' },
          expect.objectContaining({ kind: 'accepted', localId: 'local-transient-2' }),
          expect.objectContaining({ kind: 'accepted', localId: 'local-transient-3' }),
        ]);

        const finalState = readFixtureState(stateFile);
        expect(finalState.newCalls).toBe(3);
        expect(finalState.loadCalls).toEqual([{ sessionId: INITIAL_NATIVE_SESSION_ID }]);
        expect(finalState.promptCalls).toHaveLength(3);
        expect(finalState.promptCalls[0]?.sessionId).toBe(INITIAL_NATIVE_SESSION_ID);
        expect(finalState.promptCalls[0]?.text.endsWith('prompt during transient metadata outage')).toBe(true);
        expect(finalState.promptCalls[1]?.sessionId).toBe(SECOND_FRESH_NATIVE_SESSION_ID);
        expect(finalState.promptCalls[1]?.text).toContain('SYSTEM_INSTRUCTIONS');
        expect(finalState.promptCalls[1]?.text.split('Report with bd comment hap-pfy').length - 1).toBe(1);
        expect(finalState.promptCalls[1]?.text.endsWith('\n\ncontinue after transient metadata failure')).toBe(true);
        expect(finalState.promptCalls[1]?.text).not.toContain('prompt during transient metadata outage');
        expect(finalState.promptCalls[2]).toEqual(expect.objectContaining({
          sessionId: SECOND_FRESH_NATIVE_SESSION_ID,
          text: 'follow-up after same-process recovery',
        }));

        // Selected route controls (mode, model, effort config) restored on the replacement session without restart.
        const recoveredSpawn = finalState.promptCalls[1]?.spawn;
        expect(finalState.modeCalls.some((c) => c.spawn === recoveredSpawn && c.sessionId === SECOND_FRESH_NATIVE_SESSION_ID && c.modeId === 'code')).toBe(true);
        expect(finalState.modelCalls.some((c) => c.spawn === recoveredSpawn && c.sessionId === SECOND_FRESH_NATIVE_SESSION_ID && c.modelId === 'gemini-2.5-flash')).toBe(true);
        expect(finalState.configCalls.some((c) => c.spawn === recoveredSpawn && c.sessionId === SECOND_FRESH_NATIVE_SESSION_ID && c.configId === 'effort' && c.value === 'high')).toBe(true);

        // Durable metadata ends on the replacement fresh session with replaySeedV1 retired for Prompt 2.
        expect(persistedMetadata.agySessionId).toBe(SECOND_FRESH_NATIVE_SESSION_ID);
        expect(persistedMetadata.replaySeedV1).toEqual(expect.objectContaining({
          v: 1,
          seedText: '',
          appliedToLocalId: 'local-transient-2',
        }));
      });
    },
    30_000,
  );

  it('allows direct createAcpRuntime callers to recover on a later explicit prompt after a one-shot Step B seed persistence failure', async () => {
    await withTempDir('happier-agy-direct-runtime-retry-', async (dir) => {
      const stateFile = join(dir, 'state.json');
      const scriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile,
        scenario: 'evicted_live_stored_missing_fresh_succeeds',
      });

      let failSeedOnce = true;
      let metadata: RestartRecoveryMetadata = createTestMetadata({
        acpSessionModeOverrideV1: { v: 1, updatedAt: 100, modeId: 'code' },
        modelOverrideV1: { v: 1, updatedAt: 100, modelId: 'gemini-2.5-flash' },
        acpConfigOptionOverridesV1: {
          v: 1,
          updatedAt: 100,
          overrides: {
            effort: { updatedAt: 100, value: 'high' },
          },
        },
      });
      const session = createMutableApiSessionClientFixture<RestartRecoveryMetadata>({
        overrides: {
          getMetadataSnapshot: () => metadata,
          updateMetadata: async (updater: (current: Metadata) => Metadata) => {
            const candidate = updater(metadata) as RestartRecoveryMetadata;
            if (candidate?.replaySeedV1?.seedText && failSeedOnce) {
              failSeedOnce = false;
              throw new Error('one-shot replaySeedV1 persistence failure');
            }
            metadata = candidate;
          },
        },
      });
      const publisher = createVendorResumeIdMetadataPublisher({
        agentId: 'agy',
        getMetadataSnapshot: () => session.getMetadataSnapshot(),
        updateMetadata: (updater) => session.updateMetadata(updater),
      });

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
          recoverySeedText: '<native_session_recovery>Direct runtime recovery seed</native_session_recovery>',
          promptPrefix: '<native_session_recovery>Direct runtime recovery seed</native_session_recovery>',
          sourceCutoffSeqInclusive: 15,
        }),
        sessionIdentity: {
          kind: 'persist-bound',
          persistBound: publisher.persistBound,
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
        expect(metadata.agySessionId).toBe(INITIAL_NATIVE_SESSION_ID);

        runtime.beginTurn();
        await expect(runtime.sendPromptWithMeta({
          text: 'first prompt fails closed',
          localId: 'local-direct-1',
        })).rejects.toSatisfy((error: unknown) =>
          error instanceof ProviderPromptSubmissionRejectedBeforeEffectError
          && error.reason === 'provider_rejected_before_acceptance',
        );
        await runtime.flushTurn();

        expect(runtime.getSessionId()).toBeNull();
        expect(metadata.agySessionId).toBe(INITIAL_NATIVE_SESSION_ID);
        expect(metadata.replaySeedV1).toBeUndefined();

        let accepted = false;
        runtime.beginTurn();
        await runtime.sendPromptWithMeta({
          text: 'second explicit prompt recovers directly',
          localId: 'local-direct-2',
          onProviderPromptAccepted: () => { accepted = true; },
        });
        await runtime.flushTurn();

        expect(accepted).toBe(true);
        expect(readFixtureState(stateFile).loadCalls).toEqual([{ sessionId: INITIAL_NATIVE_SESSION_ID }]);
        expect(runtime.getSessionId()).toBe(SECOND_FRESH_NATIVE_SESSION_ID);
        expect(metadata.agySessionId).toBe(SECOND_FRESH_NATIVE_SESSION_ID);
        expect(metadata.replaySeedV1).toEqual(expect.objectContaining({
          v: 1,
          seedText: '',
          appliedToLocalId: 'local-direct-2',
        }));

        const finalState = readFixtureState(stateFile);
        expect(finalState.promptCalls).toHaveLength(2);
        expect(finalState.promptCalls[1]?.sessionId).toBe(SECOND_FRESH_NATIVE_SESSION_ID);
        expect(finalState.promptCalls[1]?.text).toContain('Direct runtime recovery seed');
        expect(finalState.promptCalls[1]?.text.endsWith('\n\nsecond explicit prompt recovers directly')).toBe(true);
        const recoveredSpawn = finalState.promptCalls[1]?.spawn;
        expect(finalState.modeCalls.some((c) => c.spawn === recoveredSpawn && c.sessionId === SECOND_FRESH_NATIVE_SESSION_ID && c.modeId === 'code')).toBe(true);
        expect(finalState.modelCalls.some((c) => c.spawn === recoveredSpawn && c.sessionId === SECOND_FRESH_NATIVE_SESSION_ID && c.modelId === 'gemini-2.5-flash')).toBe(true);
        expect(finalState.configCalls.some((c) => c.spawn === recoveredSpawn && c.sessionId === SECOND_FRESH_NATIVE_SESSION_ID && c.configId === 'effort' && c.value === 'high')).toBe(true);
      } finally {
        await runtime.reset();
      }
    });
  }, 20_000);

  it('does not automatically replay prompt delivery that was already accepted or of unknown acceptance (effect_may_have_occurred)', async () => {
    await withTempDir('happier-agy-no-replay-accepted-or-unknown-', async (dir) => {
      // Subcase A: Already accepted prompt during Step B recovery retires replaySeedV1 and is not replayed on restart.
      const acceptedStateFile = join(dir, 'accepted-state.json');
      const acceptedScriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile: acceptedStateFile,
        scenario: 'evicted_live_stored_missing_fresh_reloadable',
      });
      let acceptedMetadata: RestartRecoveryMetadata = createTestMetadata({
        permissionMode: 'default',
        permissionModeUpdatedAt: 0,
      });
      const acceptedSessionId = 'happier-session-already-accepted';
      const createAcceptedSession = () => createMutableApiSessionClientFixture<RestartRecoveryMetadata>({
        overrides: {
          sessionId: acceptedSessionId,
          getMetadataSnapshot: () => acceptedMetadata,
          updateMetadata: async (updater: (current: Metadata) => Metadata) => {
            acceptedMetadata = updater(acceptedMetadata) as RestartRecoveryMetadata;
          },
        },
      });

      const acceptedOutcomes1: SessionProviderInputOutcome[] = [];
      let acceptedExit1 = false;
      const acceptedSession1 = createAcceptedSession();
      const acceptedPublisher1 = createVendorResumeIdMetadataPublisher({
        agentId: 'agy',
        getMetadataSnapshot: () => acceptedSession1.getMetadataSnapshot(),
        updateMetadata: (updater) => acceptedSession1.updateMetadata(updater),
      });
      const acceptedRuntime1 = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        happierSessionId: acceptedSessionId,
        session: acceptedSession1,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        recoverMissingNativeSession: async () => ({
          status: 'ready',
          recoverySeedText: '<native_session_recovery>Already accepted reporting context</native_session_recovery>',
          promptPrefix: '<native_session_recovery>Already accepted reporting context</native_session_recovery>',
          sourceCutoffSeqInclusive: 7,
        }),
        sessionIdentity: { kind: 'persist-bound', persistBound: acceptedPublisher1.persistBound },
        ensureBackend: async () => new AcpBackend({
          agentName: 'agy',
          missingLiveSessionPromptRejectedBeforeEffect: true,
          cwd: dir,
          command: process.execPath,
          args: [acceptedScriptPath],
          transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 5 }),
        }),
      });
      const acceptedQueue1 = createModeQueue();
      enqueuePrompt(acceptedQueue1, 'finish accepted task', 'local-accepted-1');
      try {
        await runPermissionModePromptLoop({
          providerName: 'Antigravity',
          providerId: 'agy',
          agentMessageType: 'agy',
          explicitPermissionMode: undefined,
          session: acceptedSession1,
          providerInputOutcomeObserver: (outcome) => { acceptedOutcomes1.push(outcome); },
          messageQueue: acceptedQueue1,
          permissionHandler: new ProviderEnforcedPermissionHandler(acceptedSession1, { logPrefix: '[agy fixture]' }),
          runtime: acceptedRuntime1,
          createOverrideSynchronizer: (isStarted) => createRuntimeOverrideSynchronizers({
            session: acceptedSession1,
            runtime: acceptedRuntime1,
            isStarted,
          }),
          messageBuffer: new MessageBuffer(),
          shouldExit: () => acceptedExit1,
          getAbortSignal: () => new AbortController().signal,
          keepAlive: () => {},
          setThinking: () => {},
          sendReady: () => { acceptedExit1 = true; },
          currentPermissionModeUpdatedAt: 0,
          setCurrentPermissionMode: () => {},
          setCurrentPermissionModeUpdatedAt: () => {},
          formatPromptErrorMessage: formatProviderPromptErrorMessage,
        });
      } finally {
        await acceptedRuntime1.reset();
      }

      expect(acceptedOutcomes1).toEqual([
        expect.objectContaining({ kind: 'accepted', localId: 'local-accepted-1' }),
      ]);
      expect(acceptedMetadata.agySessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(acceptedMetadata.replaySeedV1).toEqual(expect.objectContaining({
        v: 1,
        seedText: '',
        appliedToLocalId: 'local-accepted-1',
      }));

      // Restart after accepted turn: next user prompt does NOT replay the previous prompt or retired seed.
      let acceptedExit2 = false;
      const acceptedSession2 = createAcceptedSession();
      const acceptedPublisher2 = createVendorResumeIdMetadataPublisher({
        agentId: 'agy',
        getMetadataSnapshot: () => acceptedSession2.getMetadataSnapshot(),
        updateMetadata: (updater) => acceptedSession2.updateMetadata(updater),
      });
      const acceptedRuntime2 = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        happierSessionId: acceptedSessionId,
        session: acceptedSession2,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        sessionIdentity: { kind: 'persist-bound', persistBound: acceptedPublisher2.persistBound },
        ensureBackend: async () => new AcpBackend({
          agentName: 'agy',
          missingLiveSessionPromptRejectedBeforeEffect: true,
          cwd: dir,
          command: process.execPath,
          args: [acceptedScriptPath],
          transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 5 }),
        }),
      });
      const acceptedQueue2 = createModeQueue();
      enqueuePrompt(acceptedQueue2, 'next user message', 'local-after-accepted-2');
      try {
        await runPermissionModePromptLoop({
          providerName: 'Antigravity',
          providerId: 'agy',
          agentMessageType: 'agy',
          explicitPermissionMode: undefined,
          session: acceptedSession2,
          messageQueue: acceptedQueue2,
          permissionHandler: new ProviderEnforcedPermissionHandler(acceptedSession2, { logPrefix: '[agy fixture]' }),
          runtime: acceptedRuntime2,
          createOverrideSynchronizer: (isStarted) => createRuntimeOverrideSynchronizers({
            session: acceptedSession2,
            runtime: acceptedRuntime2,
            isStarted,
          }),
          messageBuffer: new MessageBuffer(),
          shouldExit: () => acceptedExit2,
          getAbortSignal: () => new AbortController().signal,
          keepAlive: () => {},
          setThinking: () => {},
          sendReady: () => { acceptedExit2 = true; },
          currentPermissionModeUpdatedAt: 0,
          setCurrentPermissionMode: () => {},
          setCurrentPermissionModeUpdatedAt: () => {},
          initialResumeId: acceptedMetadata.agySessionId,
          failClosedOnResumeFailure: true,
          formatPromptErrorMessage: formatProviderPromptErrorMessage,
        });
      } finally {
        await acceptedRuntime2.reset();
      }

      const acceptedFinalState = readFixtureState(acceptedStateFile);
      expect(acceptedFinalState.promptCalls).toHaveLength(3);
      expect(acceptedFinalState.promptCalls[2]).toEqual(expect.objectContaining({
        sessionId: FRESH_NATIVE_SESSION_ID,
        text: 'next user message',
      }));

      // Subcase B: Unknown acceptance (effect_may_have_occurred after session/update on fresh session) is NOT automatically replayed.
      const unknownStateFile = join(dir, 'unknown-state.json');
      const unknownScriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile: unknownStateFile,
        scenario: 'evicted_live_stored_missing_fresh_prompt_ambiguous_after_update',
      });
      let unknownMetadata: RestartRecoveryMetadata = createTestMetadata({
        permissionMode: 'default',
        permissionModeUpdatedAt: 0,
      });
      const unknownSessionId = 'happier-session-unknown-acceptance';
      const createUnknownSession = () => createMutableApiSessionClientFixture<RestartRecoveryMetadata>({
        overrides: {
          sessionId: unknownSessionId,
          getMetadataSnapshot: () => unknownMetadata,
          updateMetadata: async (updater: (current: Metadata) => Metadata) => {
            unknownMetadata = updater(unknownMetadata) as RestartRecoveryMetadata;
          },
        },
      });

      const unknownOutcomes1: SessionProviderInputOutcome[] = [];
      let unknownExit1 = false;
      const unknownSession1 = createUnknownSession();
      const unknownPublisher1 = createVendorResumeIdMetadataPublisher({
        agentId: 'agy',
        getMetadataSnapshot: () => unknownSession1.getMetadataSnapshot(),
        updateMetadata: (updater) => unknownSession1.updateMetadata(updater),
      });
      const unknownRuntime1 = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        happierSessionId: unknownSessionId,
        session: unknownSession1,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        recoverMissingNativeSession: async () => ({
          status: 'ready',
          recoverySeedText: '<native_session_recovery>Unknown-acceptance reporting context</native_session_recovery>',
          promptPrefix: '<native_session_recovery>Unknown-acceptance reporting context</native_session_recovery>',
          sourceCutoffSeqInclusive: 11,
        }),
        sessionIdentity: { kind: 'persist-bound', persistBound: unknownPublisher1.persistBound },
        ensureBackend: async () => new AcpBackend({
          agentName: 'agy',
          missingLiveSessionPromptRejectedBeforeEffect: true,
          cwd: dir,
          command: process.execPath,
          args: [unknownScriptPath],
          transportHandler: createAcpTestTransportHandler({ agentName: 'agy', idleTimeoutMs: 5 }),
        }),
      });
      const unknownQueue1 = createModeQueue();
      enqueuePrompt(unknownQueue1, 'do not auto-replay if uncertain', 'local-unknown-1');
      try {
        await runPermissionModePromptLoop({
          providerName: 'Antigravity',
          providerId: 'agy',
          agentMessageType: 'agy',
          explicitPermissionMode: undefined,
          session: unknownSession1,
          providerInputOutcomeObserver: (outcome) => { unknownOutcomes1.push(outcome); },
          messageQueue: unknownQueue1,
          permissionHandler: new ProviderEnforcedPermissionHandler(unknownSession1, { logPrefix: '[agy fixture]' }),
          runtime: unknownRuntime1,
          createOverrideSynchronizer: (isStarted) => createRuntimeOverrideSynchronizers({
            session: unknownSession1,
            runtime: unknownRuntime1,
            isStarted,
          }),
          messageBuffer: new MessageBuffer(),
          shouldExit: () => unknownExit1,
          getAbortSignal: () => new AbortController().signal,
          keepAlive: () => {},
          setThinking: () => {},
          sendReady: () => { unknownExit1 = true; },
          currentPermissionModeUpdatedAt: 0,
          setCurrentPermissionMode: () => {},
          setCurrentPermissionModeUpdatedAt: () => {},
          formatPromptErrorMessage: formatProviderPromptErrorMessage,
        });
      } finally {
        await unknownRuntime1.reset();
      }

      const unknownState = readFixtureState(unknownStateFile);
      expect(unknownState.promptCalls).toHaveLength(2);
      expect(unknownState.promptCalls[0]?.sessionId).toBe(INITIAL_NATIVE_SESSION_ID);
      expect(unknownState.promptCalls[1]?.sessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(unknownOutcomes1).toEqual([
        { kind: 'effect_may_have_occurred', localId: 'local-unknown-1' },
      ]);
      expect(unknownMetadata.agySessionId).toBe(FRESH_NATIVE_SESSION_ID);
      // Acceptance was never confirmed, so replaySeedV1 remains live for a later explicit turn.
      expect(unknownMetadata.replaySeedV1).toEqual(expect.objectContaining({
        v: 1,
        seedText: '<native_session_recovery>Unknown-acceptance reporting context</native_session_recovery>',
      }));
      expect(unknownMetadata.replaySeedV1?.appliedToLocalId).toBeUndefined();
    });
  }, 35_000);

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

  it('refuses to publish fresh agySessionId on a one-shot startup seed write failure, then preserves session, route, and reporting context across retry and restart', async () => {
    await withTempDir('happier-agy-startup-seed-retry-', async (dir) => {
      const stateFile = join(dir, 'state.json');
      const scriptPath = writeSyntheticAntigravityAcpFixture({
        dir,
        stateFile,
        scenario: 'startup_stored_missing_fresh_reloadable',
      });

      const sharedSessionId = 'happier-session-startup-seed-retry';
      let persistedMetadata: RestartRecoveryMetadata = {
        ...createTestMetadata({
          permissionMode: 'default',
          permissionModeUpdatedAt: 0,
          acpSessionModeOverrideV1: { v: 1, updatedAt: 100, modeId: 'code' },
          modelOverrideV1: { v: 1, updatedAt: 100, modelId: 'gemini-2.5-flash' },
          acpConfigOptionOverridesV1: {
            v: 1,
            updatedAt: 100,
            overrides: {
              effort: { updatedAt: 100, value: 'high' },
            },
          },
        }),
        agySessionId: INITIAL_NATIVE_SESSION_ID,
      };
      let remainingSeedWriteFailures = 1;
      const metadataWriteLog: string[] = [];

      const createSharedSession = (
        isTerminating: () => boolean,
        transcript?: ACPMessageData[],
      ) => {
        return createMutableApiSessionClientFixture<RestartRecoveryMetadata>({
          overrides: {
            sessionId: sharedSessionId,
            hasRuntimeTerminationStarted: isTerminating,
            getMetadataSnapshot: () => persistedMetadata,
            ...(transcript
              ? {
                  sendAgentMessage: (_provider, body) => {
                    transcript.push(body);
                  },
                  sendAgentMessageCommitted: async (_provider, body) => {
                    transcript.push(body);
                  },
                }
              : {}),
            updateMetadata: async (updater: (current: Metadata) => Metadata) => {
              const prev = persistedMetadata;
              const next = updater(persistedMetadata) as RestartRecoveryMetadata;
              if (next.replaySeedV1 !== prev.replaySeedV1 && next.replaySeedV1?.seedText && remainingSeedWriteFailures > 0) {
                remainingSeedWriteFailures -= 1;
                metadataWriteLog.push('replaySeedV1:failed');
                throw new Error('simulated one-shot startup metadata failure for replaySeedV1');
              }
              persistedMetadata = next;
              if (next.replaySeedV1 !== prev.replaySeedV1) {
                if (next.replaySeedV1?.seedText) {
                  metadataWriteLog.push('replaySeedV1:live');
                } else if (next.replaySeedV1?.appliedToLocalId) {
                  metadataWriteLog.push(`replaySeedV1:retired:${next.replaySeedV1.appliedToLocalId}`);
                }
              }
              if (next.agySessionId !== prev.agySessionId && next.agySessionId) {
                metadataWriteLog.push(`agySessionId:${next.agySessionId}`);
              }
            },
          },
        });
      };

      const recoverySeedText = [
        `<native_session_recovery>Restored ${INITIAL_NATIVE_SESSION_ID}</native_session_recovery>`,
        '<initial_task_instructions>\nReport with bd comment hap-o4k and end with REVIEW_READY.\n</initial_task_instructions>',
      ].join('\n\n');

      // Process 1: first startup recovery hits a one-shot replaySeedV1 write failure (must not publish fresh agySessionId);
      // retry in the same process persists replaySeedV1 before publishing fresh agySessionId, then exits before prompt acceptance.
      let process1ShouldExit = false;
      let process1Terminating = false;
      let process1ReadyCount = 0;
      const process1AbortController = new AbortController();
      const process1Outcomes: SessionProviderInputOutcome[] = [];
      const process1Transcript: ACPMessageData[] = [];
      const publishSnapshots: RestartRecoveryMetadata[] = [];
      let stateAfterSeedFailure: FixtureState | null = null;
      let metadataAfterSeedFailure: RestartRecoveryMetadata | null = null;
      let writeLogAfterSeedFailure: string[] = [];

      const session1 = createSharedSession(() => process1Terminating, process1Transcript);
      const publisher1 = createVendorResumeIdMetadataPublisher({
        agentId: 'agy',
        getMetadataSnapshot: () => session1.getMetadataSnapshot(),
        updateMetadata: (updater) => session1.updateMetadata(updater),
      });
      const runtime1 = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        happierSessionId: sharedSessionId,
        session: session1,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        sessionIdentity: {
          kind: 'persist-bound',
          persistBound: async (event) => {
            await publisher1.persistBound(event);
            if (event.vendorSessionId === FRESH_NATIVE_SESSION_ID) {
              publishSnapshots.push({ ...persistedMetadata });
              // Interrupt CLI process between fresh identity publication and prompt acceptance.
              process1Terminating = true;
              process1ShouldExit = true;
              process1AbortController.abort();
            }
          },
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

      const queue1 = createModeQueue();
      enqueuePrompt(queue1, 'startup attempt during transient seed failure', 'local-startup-fail-1');

      try {
        await runPermissionModePromptLoop({
          providerName: 'Antigravity',
          providerId: 'agy',
          agentMessageType: 'agy',
          explicitPermissionMode: undefined,
          session: session1,
          providerInputOutcomeObserver: (outcome) => { process1Outcomes.push(outcome); },
          messageQueue: queue1,
          permissionHandler: new ProviderEnforcedPermissionHandler(session1, { logPrefix: '[agy startup fixture]' }),
          runtime: runtime1,
          createOverrideSynchronizer: (isStarted) => createRuntimeOverrideSynchronizers({
            session: session1,
            runtime: runtime1,
            isStarted,
          }),
          messageBuffer: new MessageBuffer(),
          shouldExit: () => process1ShouldExit,
          getAbortSignal: () => process1AbortController.signal,
          keepAlive: () => {},
          setThinking: () => {},
          sendReady: () => {
            process1ReadyCount += 1;
            if (process1ReadyCount === 1) {
              stateAfterSeedFailure = readFixtureState(stateFile);
              metadataAfterSeedFailure = { ...persistedMetadata };
              writeLogAfterSeedFailure = [...metadataWriteLog];
              enqueuePrompt(queue1, 'retry startup recovery', 'local-startup-retry-2');
              return;
            }
            process1ShouldExit = true;
          },
          currentPermissionModeUpdatedAt: 0,
          setCurrentPermissionMode: () => {},
          setCurrentPermissionModeUpdatedAt: () => {},
          initialResumeId: persistedMetadata.agySessionId,
          failClosedOnResumeFailure: true,
          recoverMissingNativeSession: async () => ({
            status: 'ready',
            recoverySeedText,
            promptPrefix: recoverySeedText,
            sourceCutoffSeqInclusive: 17,
          }),
          formatPromptErrorMessage: formatProviderPromptErrorMessage,
        });
      } finally {
        await runtime1.reset();
      }

      // Verify Attempt 1 never opened a fresh session or published fresh agySessionId without durable replaySeedV1.
      expect(metadataAfterSeedFailure).toEqual(expect.objectContaining({
        agySessionId: INITIAL_NATIVE_SESSION_ID,
      }));
      expect((metadataAfterSeedFailure as RestartRecoveryMetadata | null)?.replaySeedV1).toBeUndefined();
      expect(writeLogAfterSeedFailure).toEqual(['replaySeedV1:failed']);
      expect(stateAfterSeedFailure).toEqual(expect.objectContaining({
        newCalls: 0,
        loadCalls: [{ sessionId: INITIAL_NATIVE_SESSION_ID }],
        promptCalls: [],
      }));
      expect(process1Transcript.some((msg) => msg.type === 'turn_failed')).toBe(true);

      // Verify Attempt 2 persisted replaySeedV1 strictly before publishing FRESH_NATIVE_SESSION_ID.
      expect(metadataWriteLog).toEqual([
        'replaySeedV1:failed',
        'replaySeedV1:live',
        `agySessionId:${FRESH_NATIVE_SESSION_ID}`,
      ]);
      expect(publishSnapshots).toHaveLength(1);
      expect(publishSnapshots[0]?.agySessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(publishSnapshots[0]?.replaySeedV1?.seedText).toContain('Report with bd comment hap-o4k and end with REVIEW_READY.');
      expect(persistedMetadata.agySessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(persistedMetadata.replaySeedV1).toEqual(expect.objectContaining({
        v: 1,
        seedText: recoverySeedText,
        sourceSessionId: sharedSessionId,
        sourceCutoffSeqInclusive: 17,
      }));
      expect(persistedMetadata.replaySeedV1?.appliedToLocalId).toBeUndefined();
      expect(process1Outcomes).toEqual([
        {
          kind: 'rejected_before_effect',
          localId: 'local-startup-fail-1',
          reason: 'provider_rejected_before_acceptance',
        },
      ]);

      const stateAfterInterrupt = readFixtureState(stateFile);
      expect(stateAfterInterrupt.newCalls).toBe(1);
      expect(stateAfterInterrupt.promptCalls).toHaveLength(0);

      // Process 2: restarted CLI on the SAME Happier session and persisted metadata.
      let process2ShouldExit = false;
      let process2ReadyCount = 0;
      const process2Outcomes: SessionProviderInputOutcome[] = [];
      const session2 = createSharedSession(() => false);
      const publisher2 = createVendorResumeIdMetadataPublisher({
        agentId: 'agy',
        getMetadataSnapshot: () => session2.getMetadataSnapshot(),
        updateMetadata: (updater) => session2.updateMetadata(updater),
      });
      const runtime2 = createAcpRuntime({
        provider: 'agy',
        directory: dir,
        happierSessionId: sharedSessionId,
        session: session2,
        messageBuffer: new MessageBuffer(),
        mcpServers: {},
        permissionHandler: createApprovedPermissionHandler(),
        onThinkingChange: () => {},
        sessionIdentity: {
          kind: 'persist-bound',
          persistBound: publisher2.persistBound,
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

      const queue2 = createModeQueue();
      enqueuePrompt(queue2, 'continue after startup recovery restart', 'local-startup-after-restart-1');

      try {
        await runPermissionModePromptLoop({
          providerName: 'Antigravity',
          providerId: 'agy',
          agentMessageType: 'agy',
          explicitPermissionMode: undefined,
          session: session2,
          providerInputOutcomeObserver: (outcome) => { process2Outcomes.push(outcome); },
          messageQueue: queue2,
          permissionHandler: new ProviderEnforcedPermissionHandler(session2, { logPrefix: '[agy startup fixture]' }),
          runtime: runtime2,
          createOverrideSynchronizer: (isStarted) => createRuntimeOverrideSynchronizers({
            session: session2,
            runtime: runtime2,
            isStarted,
          }),
          messageBuffer: new MessageBuffer(),
          shouldExit: () => process2ShouldExit,
          getAbortSignal: () => new AbortController().signal,
          keepAlive: () => {},
          setThinking: () => {},
          sendReady: () => {
            process2ReadyCount += 1;
            if (process2ReadyCount === 1) {
              enqueuePrompt(queue2, 'follow-up after startup seed retired', 'local-startup-after-restart-2');
              return;
            }
            process2ShouldExit = true;
          },
          currentPermissionModeUpdatedAt: 0,
          setCurrentPermissionMode: () => {},
          setCurrentPermissionModeUpdatedAt: () => {},
          initialResumeId: persistedMetadata.agySessionId,
          failClosedOnResumeFailure: true,
          formatPromptErrorMessage: formatProviderPromptErrorMessage,
        });
      } finally {
        await runtime2.reset();
      }

      const finalState = readFixtureState(stateFile);
      expect(finalState.newCalls).toBe(1);
      expect(finalState.loadCalls).toEqual([
        { sessionId: INITIAL_NATIVE_SESSION_ID },
        { sessionId: INITIAL_NATIVE_SESSION_ID },
        { sessionId: FRESH_NATIVE_SESSION_ID },
      ]);
      expect(finalState.promptCalls).toHaveLength(2);
      expect(finalState.promptCalls[0]?.sessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(finalState.promptCalls[0]?.text).toContain('Report with bd comment hap-o4k and end with REVIEW_READY.');
      expect(finalState.promptCalls[0]?.text.endsWith('\n\ncontinue after startup recovery restart')).toBe(true);
      expect(finalState.promptCalls[1]?.sessionId).toBe(FRESH_NATIVE_SESSION_ID);
      expect(finalState.promptCalls[1]?.text).toBe('follow-up after startup seed retired');

      // Selected route controls (mode, model, config) restored on Process 2's loaded fresh session.
      const restartSpawn = finalState.promptCalls[0]?.spawn;
      expect(finalState.modeCalls.some((c) => c.spawn === restartSpawn && c.sessionId === FRESH_NATIVE_SESSION_ID && c.modeId === 'code')).toBe(true);
      expect(finalState.modelCalls.some((c) => c.spawn === restartSpawn && c.sessionId === FRESH_NATIVE_SESSION_ID && c.modelId === 'gemini-2.5-flash')).toBe(true);
      expect(finalState.configCalls.some((c) => c.spawn === restartSpawn && c.sessionId === FRESH_NATIVE_SESSION_ID && c.configId === 'effort' && c.value === 'high')).toBe(true);

      // Seed retired on confirmed acceptance of local-startup-after-restart-1.
      expect(persistedMetadata.replaySeedV1).toEqual(expect.objectContaining({
        v: 1,
        seedText: '',
        appliedToLocalId: 'local-startup-after-restart-1',
      }));
      expect(process2Outcomes).toEqual([
        expect.objectContaining({ kind: 'accepted', localId: 'local-startup-after-restart-1' }),
        expect.objectContaining({ kind: 'accepted', localId: 'local-startup-after-restart-2' }),
      ]);
    });
  }, 30_000);
});
