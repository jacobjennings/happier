import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildUsageLimitIssueFingerprint, type SessionRuntimeIssueV1 } from '@happier-dev/protocol';
import { createSessionTurnLifecycle } from '@/agent/runtime/session/turn/lifecycle';
import { AGENTS_CORE } from '@happier-dev/agents';
import { writeAcpTestAgentScript } from '@/agent/acp/testkit/subprocessHarness';
import { createAgyAcpBackend } from '../acp/backend';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { createTestAcpRuntime } from '@/testkit/backends/acpRuntime';
import { createFakeAcpRuntimeBackend } from '@/testkit/backends/acpRuntimeBackend';
import { createApprovedPermissionHandler } from '@/testkit/backends/permissionHandler';
import { createBasicSessionClientWithOverrides } from '@/testkit/backends/sessionFixtures';
import {
  classifyAgyAssistantTurnFailure,
  classifyAgyRuntimeQuotaFailure,
  classifyAgyToolResultTurnFailure,
} from './classifyAgyRuntimeQuotaFailure';
import { shouldRetireAcpBackendProcessOnFailure } from '@/agent/acp/errors/acpTurnStallError';
import { getSessionUsageLimitRecoveryControlAdapter } from '@/backends/catalog';
import { classifyPrimarySessionRuntimeIssue } from '@/agent/runtime/session/errors/classifyPrimarySessionRuntimeIssue';
import type { RawSessionRecord } from '@/session/transport/http/sessionsHttp';
import { agent } from '../index';
import { resetConnectedServiceRuntimeAuthFailureReportDedupeForTests } from '@/daemon/connectedServices/runtimeAuth/reportConnectedServiceRuntimeAuthFailureToDaemon';

const daemonBoundary = vi.hoisted(() => ({ notify: vi.fn(), outboxRoot: '' }));
vi.mock('@/daemon/controlClient', () => ({ notifyDaemonConnectedServiceRuntimeAuthFailure: daemonBoundary.notify }));
// Keep daemon transport and its filesystem outbox scoped to disposable test boundaries.
vi.mock('@/configuration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/configuration')>();
  return { ...actual, configuration: Object.create(actual.configuration, { activeServerDir: { get: () => daemonBoundary.outboxRoot } }) };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); resetConnectedServiceRuntimeAuthFailureReportDedupeForTests(); daemonBoundary.notify.mockReset(); });

const diagnostic = 'Usage Limit Reached\n\nYou have reached your current quota for this period.';
const flushedToolResultQuotaError =
  'Agent execution terminated due to error. ("agent executor error: Error 429, Message: Individual quota reached., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[model:gemini-4-neon-high quotaResetDelay:2h15m30s quotaResetTimeStamp:2026-12-28T23:45:00Z uiMessage:true] reason:QUOTA_EXHAUSTED]]")';

describe('Antigravity ACP quota diagnostic admission', () => {
  it('settles the failed turn and reports its exact selected pool tuple to daemon recovery', async () => {
    const outboxRoot = await mkdtemp(join(tmpdir(), 'agy-runtime-recovery-'));
    daemonBoundary.outboxRoot = outboxRoot;
    const reports: unknown[] = [];
    const sent: unknown[] = [];
    const failedIssues: SessionRuntimeIssueV1[] = [];
    const lifecycle = createSessionTurnLifecycle({ sessionId: 'agy-selected-recovery', enqueueSessionTurn: async (mutation) => {
      if (mutation.action === 'fail' && mutation.issue) failedIssues.push(mutation.issue);
    } });
    daemonBoundary.notify.mockImplementation(async (body: unknown) => {
      expect(failedIssues.length).toBeGreaterThan(0);
      reports.push(body);
      return { ok: true, result: { status: 'recovery_superseded', reason: 'source_tuple_mismatch', serviceId: 'antigravity' } };
    });
    const backend = createFakeAcpRuntimeBackend();
    const runtime = createTestAcpRuntime({ provider: 'agy', directory: '/tmp', happierSessionId: 'agy-selected-recovery',
      processEnv: { HAPPIER_CONNECTED_SERVICE_SELECTIONS_JSON: JSON.stringify([{ kind: 'group', serviceId: 'antigravity', groupId: 'selected-pool', activeProfileId: 'selected-profile', fallbackProfileId: 'fallback', generation: 7, credentialRevision: 'csr_abcdefghijklmnopqrstuv' }]) },
      session: createBasicSessionClientWithOverrides({ sessionTurnLifecycle: lifecycle, sendAgentMessage: (provider, body) => { sent.push(body); void lifecycle.observeAcpLifecycleMarker({ provider, body }).pendingWrite; } }),
      messageBuffer: new MessageBuffer(), mcpServers: {}, permissionHandler: createApprovedPermissionHandler(), onThinkingChange: () => {}, ensureBackend: async () => backend,
      hooks: await agent.getAcpRuntimeTurnHooks() });
    try {
      await runtime.startOrLoad({ resumeId: null });
      for (let occurrence = 0; occurrence < 2; occurrence += 1) {
        runtime.beginTurn();
        backend.emit({ type: 'model-output', textDelta: diagnostic });
        const error = await runtime.sendPrompt('continue').then(() => null, (error: unknown) => error);
        await runtime.failTurn(error);
        await runtime.flushTurn();
      }
      await expect.poll(() => reports.length).toBe(2);
      expect(reports.map((report) => (report as { classification: { runtimeIssueFingerprint?: string } }).classification.runtimeIssueFingerprint).sort())
        .toEqual(failedIssues.map((issue) => buildUsageLimitIssueFingerprint(issue)).sort());
      expect(reports).toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: 'agy-selected-recovery', classification: expect.objectContaining({ serviceId: 'antigravity', profileId: 'selected-profile', groupId: 'selected-pool', groupGeneration: 7, credentialRevision: 'csr_abcdefghijklmnopqrstuv' }) })]));
      expect(sent).toContainEqual(expect.objectContaining({ type: 'turn_failed', issue: expect.objectContaining({ usageLimit: expect.objectContaining({ connectedService: expect.objectContaining({ profileId: 'selected-profile', groupId: 'selected-pool' }) }) }) }));
    } finally {
      await runtime.reset();
      await rm(outboxRoot, { recursive: true, force: true });
    }
  });
  it('exposes recovery controls for the provider whose registered adapter handles the diagnostic', async () => {
    expect(AGENTS_CORE.agy.sessionCapabilities.usageLimitRecovery?.checkNow).toBe('supported');
    expect(await getSessionUsageLimitRecoveryControlAdapter('agy')).not.toBeNull();
  });
  it('admits the exact 1.3.0 diagnostic and preserves selected account provenance', () => {
    expect(classifyAgyRuntimeQuotaFailure({ target: { agentId: 'agy' }, error: new Error(diagnostic), selection: { serviceId: 'antigravity', profileId: 'selected', groupId: 'pool', generation: 4 } })).toMatchObject({ kind: 'usage_limit', serviceId: 'antigravity', profileId: 'selected', groupId: 'pool', source: 'stable_provider_message', resetsAtMs: null });
  });
  it('classifies 1.5.0 flushed tool-result QUOTA_EXHAUSTED errors with reset timestamp and delay while excluding normal shell outputs', () => {
    const nowMs = Date.parse('2026-12-28T21:29:30Z');
    const expectedResetAtMs = Date.parse('2026-12-28T23:45:00Z');
    const expectedDelayMs = (2 * 3600 + 15 * 60 + 30) * 1000;

    expect(classifyAgyRuntimeQuotaFailure({
      target: { agentId: 'agy' },
      error: flushedToolResultQuotaError,
      nowMs,
      selection: { serviceId: 'antigravity', profileId: 'selected', groupId: 'pool', generation: 9 },
    })).toMatchObject({
      kind: 'usage_limit',
      serviceId: 'antigravity',
      profileId: 'selected',
      groupId: 'pool',
      groupGeneration: 9,
      source: 'structured_provider_error',
      resetsAtMs: expectedResetAtMs,
      retryAfterMs: expectedDelayMs,
      limitCategory: 'usage_limit',
      rateLimits: {
        limitCategory: 'usage_limit',
        resetAtMs: expectedResetAtMs,
        retryAfterMs: expectedDelayMs,
        quotaScope: 'account',
      },
    });

    const failure = classifyAgyToolResultTurnFailure({
      result: flushedToolResultQuotaError,
      isError: true,
    });
    expect(failure).toBeInstanceOf(Error);
    expect(shouldRetireAcpBackendProcessOnFailure(failure)).toBe(true);

    // AcpBackend's projectToolCallUpdate wraps failed string rawOutput into { error, status: 'failed', _acp }.
    const wrappedFailure = classifyAgyToolResultTurnFailure({
      result: { error: flushedToolResultQuotaError, status: 'failed', _acp: { kind: 'execute' } },
      rawFailureOutput: { error: flushedToolResultQuotaError, stderr: flushedToolResultQuotaError },
      isError: true,
    });
    expect(wrappedFailure).toBeInstanceOf(Error);
    expect(shouldRetireAcpBackendProcessOnFailure(wrappedFailure)).toBe(true);

    // Completed tool results and shell tool outputs must never be classified as Antigravity quota failures.
    expect(classifyAgyToolResultTurnFailure({
      result: flushedToolResultQuotaError,
      isError: false,
    })).toBeNull();
    expect(classifyAgyToolResultTurnFailure({
      result: { exit_code: 1, combined_output: flushedToolResultQuotaError },
      isError: true,
    })).toBeNull();
    expect(classifyAgyToolResultTurnFailure({
      result: { stdout: flushedToolResultQuotaError, stderr: '' },
      isError: true,
    })).toBeNull();
    expect(classifyAgyRuntimeQuotaFailure({
      target: { agentId: 'agy' },
      error: { exit_code: 1, combined_output: flushedToolResultQuotaError },
    })).toBeNull();
  });
  it('retires the poisoned agy backend process after a flushed tool-result QUOTA_EXHAUSTED failure so Turn 2 cannot reuse it', async () => {
    const outboxRoot = await mkdtemp(join(tmpdir(), 'agy-tool-result-quota-'));
    daemonBoundary.outboxRoot = outboxRoot;
    const reports: unknown[] = [];
    const sent: unknown[] = [];
    const failedIssues: SessionRuntimeIssueV1[] = [];
    const lifecycle = createSessionTurnLifecycle({
      sessionId: 'agy-flushed-quota',
      enqueueSessionTurn: async (mutation) => {
        if (mutation.action === 'fail' && mutation.issue) failedIssues.push(mutation.issue);
      },
    });
    daemonBoundary.notify.mockImplementation(async (body: unknown) => {
      reports.push(body);
      return { ok: true, result: { status: 'recovery_superseded', reason: 'source_tuple_mismatch', serviceId: 'antigravity' } };
    });

    // Replay the redacted 1.5.0 flush shape recorded in jh-xm1mc and the
    // same diagnostic quoted by a shell tool through the real ACP projection.
    const script = writeAcpTestAgentScript({
      dir: outboxRoot,
      fileName: 'agy-quota-flush.cjs',
      source: `
        const readline = require('node:readline');
        const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
        readline.createInterface({ input: process.stdin }).on('line', line => {
          const { id, method, params } = JSON.parse(line);
          if (id === undefined) return;
          if (method === 'initialize') {
            send({ id, result: { protocolVersion: 1 } });
          } else if (method === 'session/new') {
            send({ id, result: { sessionId: 'agy-quota-native' } });
          } else if (method === 'session/prompt') {
            const error = ${JSON.stringify(flushedToolResultQuotaError)};
            const rawOutput = params.prompt.some(block => block.text === 'shell')
              ? { error, exitCode: 1, stdout: error }
              : { error, errorMessage: error, stderr: error };
            send({
              method: 'session/update',
              params: {
                sessionId: params.sessionId,
                update: { sessionUpdate: 'tool_call_update', toolCallId: String(id), kind: 'execute', status: 'failed', rawOutput },
              },
            });
            send({ id, result: { stopReason: 'end_turn' } });
          }
        });
      `,
    });
    const backend = createAgyAcpBackend({ cwd: outboxRoot, launch: { command: process.execPath, args: [script] } });
    const dispose = vi.spyOn(backend, 'dispose');
    const runtime = createTestAcpRuntime({
      provider: 'agy',
      directory: '/tmp',
      happierSessionId: 'agy-flushed-quota',
      processEnv: {
        HAPPIER_CONNECTED_SERVICE_SELECTIONS_JSON: JSON.stringify([{
          kind: 'group',
          serviceId: 'antigravity',
          groupId: 'selected-pool',
          activeProfileId: 'selected-profile',
          fallbackProfileId: 'fallback',
          generation: 11,
          credentialRevision: 'csr_abcdefghijklmnopqrstuv',
        }]),
      },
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
      onThinkingChange: () => {},
      ensureBackend: async () => backend,
      hooks: await agent.getAcpRuntimeTurnHooks(),
    });
    try {
      await runtime.startOrLoad({ resumeId: null });
      expect(runtime.getSessionId()).toBeTruthy();

      runtime.beginTurn();
      await runtime.sendPrompt('shell');
      await runtime.flushTurn();
      expect(sent).toContainEqual(expect.objectContaining({ type: 'task_complete' }));
      expect(dispose).not.toHaveBeenCalled();
      sent.length = 0;

      runtime.beginTurn();
      const error = await runtime.sendPrompt('quota').then(() => null, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(shouldRetireAcpBackendProcessOnFailure(error)).toBe(true);
      await runtime.failTurn(error);
      await runtime.flushTurn();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(runtime.getSessionId()).toBeNull();
      expect(sent).toContainEqual(expect.objectContaining({
        type: 'turn_failed',
        issue: expect.objectContaining({
          source: 'usage_limit',
          usageLimit: expect.objectContaining({
            resetAtMs: Date.parse('2026-12-28T23:45:00Z'),
            retryAfterMs: (2 * 3600 + 15 * 60 + 30) * 1000,
            connectedService: expect.objectContaining({
              serviceId: 'antigravity',
              profileId: 'selected-profile',
              groupId: 'selected-pool',
            }),
          }),
        }),
      }));
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'task_complete' }));
      await expect.poll(() => reports.length).toBe(1);

      // A doomed Turn 2 cannot be sent to the retired process without a fresh startOrLoad.
      runtime.beginTurn();
      await expect(runtime.sendPrompt('doomed turn 2')).rejects.toThrow(/not started/i);
      await runtime.flushTurn();
    } finally {
      await runtime.reset();
      await lifecycle.endSession();
      await rm(outboxRoot, { recursive: true, force: true });
    }
  }, 20_000);
  it.each(['The diagnostic says: '+diagnostic, '```\n'+diagnostic+'\n```', '> '+diagnostic, 'Usage Limit Reached is a phrase we should handle.', 'I cannot help with that request.', diagnostic+' Here is how to fix the code.'])('ignores ordinary discussion or refusal: %s', text => {
    expect(classifyAgyAssistantTurnFailure({ text })).toBeNull();
  });
  it.each(['none', 'tool', 'text'] as const)('admits the terminal diagnostic and retains prior output (prior segment: %s)', async priorSegment => {
    const backend = createFakeAcpRuntimeBackend();
    const sent: unknown[] = [];
    const committed: unknown[] = [];
    const runtime = createTestAcpRuntime({ provider: 'agy', directory: '/tmp', session: createBasicSessionClientWithOverrides({
      sendAgentMessage: (_provider, body) => { sent.push(body); },
      sendAgentMessageCommitted: async (_provider, body) => { committed.push(body); },
    }), messageBuffer: new MessageBuffer(), mcpServers: {}, permissionHandler: createApprovedPermissionHandler(), onThinkingChange: () => {}, ensureBackend: async () => backend,
      hooks: { classifyAssistantTurnFailure: classifyAgyAssistantTurnFailure } });
    await runtime.startOrLoad({ resumeId: null });
    runtime.beginTurn();
    if (priorSegment !== 'none') {
      backend.emit({ type: 'model-output', textDelta: 'I will inspect the repository.' });
    }
    if (priorSegment === 'tool') {
      backend.emit({ type: 'tool-call', toolName: 'read_file', args: { path: '/repo/file' }, callId: 'prior-tool' });
      backend.emit({ type: 'tool-result', toolName: 'read_file', result: 'contents', callId: 'prior-tool' });
    }
    if (priorSegment === 'text') {
      // server.py emits the complete quota diagnostic in one error-reporting chunk.
      backend.emit({ type: 'model-output', textDelta: diagnostic });
    } else {
      backend.emit({ type: 'model-output', textDelta: 'Usage Limit Rea' });
      backend.emit({ type: 'model-output', textDelta: diagnostic.slice('Usage Limit Rea'.length) });
    }
    const error = await runtime.sendPrompt('continue').then(() => null, (error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    await runtime.failTurn(error);
    await runtime.flushTurn();
    expect(JSON.stringify(committed)).toContain('Usage Limit Reached');
    expect(sent).toContainEqual(expect.objectContaining({ type: 'turn_failed', issue: expect.objectContaining({ source: 'usage_limit' }) }));
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'task_complete' }));
  });
  it.each(['completed', 'refused'] as const)('keeps ordinary %s completion and user quota quotations out of recovery', async kind => {
    const backend = createFakeAcpRuntimeBackend({ waitForResponseComplete: async () => kind === 'completed'
      ? { kind: 'completed', stopReason: 'end_turn' }
      : { kind: 'refused', stopReason: 'refusal' } });
    const runtime = createTestAcpRuntime({ provider: 'agy', directory: '/tmp', session: createBasicSessionClientWithOverrides(),
      messageBuffer: new MessageBuffer(), mcpServers: {}, permissionHandler: createApprovedPermissionHandler(), onThinkingChange: () => {}, ensureBackend: async () => backend,
      hooks: { classifyAssistantTurnFailure: classifyAgyAssistantTurnFailure } });
    await runtime.startOrLoad({ resumeId: null });
    runtime.beginTurn();
    backend.emit({ type: 'event', name: 'user_message_chunk', payload: { text: diagnostic } });
    backend.emit({ type: 'model-output', textDelta: 'I can explain quota limits.' });
    await expect(runtime.sendPrompt('explain')).resolves.toBeUndefined();
    await runtime.flushTurn();
  });
  it('routes admitted quota evidence through the registered recovery adapter with the selected group', async () => {
    const adapter = await getSessionUsageLimitRecoveryControlAdapter('agy');
    const classification = classifyAgyRuntimeQuotaFailure({ target: { agentId: 'agy' }, error: diagnostic, selection: { groupId: 'selected-pool', profileId: 'selected-profile' } });
    const issue = classifyPrimarySessionRuntimeIssue({ provider: 'agy', cause: 'session_error', error: { runtimeAuthClassification: classification }, occurredAt: 1000 });
    const rawSession: RawSessionRecord = { id: 'agy-recovery', seq: 1, createdAt: 1000, updatedAt: 1000, active: false, activeAt: 1000,
      agentState: null, agentStateVersion: 1, dataEncryptionKey: null, path: '/repo', machineId: 'machine', metadata: '{}', metadataVersion: 1,
      encryptionMode: 'plain', latestTurnStatus: 'failed', lastRuntimeIssue: issue };
    const result = await adapter?.checkNow?.({ token: 'test-token', sessionId: rawSession.id, rawSession, metadata: {}, currentMachineId: 'machine', sessionMachineId: 'machine', cwd: '/repo', ctx: { encryptionKey: new Uint8Array(32), encryptionVariant: 'legacy' }, mode: 'plain' });
    expect(result).toMatchObject({ ok: true, metadata: { sessionUsageLimitRecoveryV1: { maxAttempts: 3, selectedAuth: { kind: 'group', serviceId: 'antigravity', groupId: 'selected-pool', profileId: 'selected-profile' } } } });
  });
});
